import type {
  DialogueLine,
  LineTimingMetrics,
  SubtitleFormat,
  SubtitleLanguageMode,
} from '../types';
import { parseTimestampToSeconds } from './scriptHelpers';
import { estimateKhmerSpeechDurationSec } from './studioUiHelpers';

export interface ResolvedSubtitleCue {
  index: number;
  lineId: string;
  startSec: number;
  endSec: number;
  text: string;
}

export interface SubtitleExportResult {
  content: string;
  cueCount: number;
  mimeType: string;
  extension: '.srt' | '.vtt';
  cues: ResolvedSubtitleCue[];
}

const MIN_CUE_DURATION_SEC = 0.35;
const FALLBACK_MIN_LINE_DURATION_SEC = 1.2;

function splitSecondsToParts(rawSeconds: number): {
  hours: number;
  minutes: number;
  seconds: number;
  millis: number;
} {
  const safe = Number.isFinite(rawSeconds) && rawSeconds > 0 ? rawSeconds : 0;
  const totalMs = Math.round(safe * 1000);
  const millis = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const seconds = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const minutes = totalMin % 60;
  const hours = Math.floor(totalMin / 60);
  return { hours, minutes, seconds, millis };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

/**
 * Formats seconds into standard SubRip (.srt) timestamp: `HH:MM:SS,mmm`.
 */
export function formatSrtTimestamp(seconds: number): string {
  const { hours, minutes, seconds: secs, millis } = splitSecondsToParts(seconds);
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(secs)},${pad3(millis)}`;
}

/**
 * Formats seconds into standard WebVTT (.vtt) timestamp: `HH:MM:SS.mmm`.
 */
export function formatVttTimestamp(seconds: number): string {
  const { hours, minutes, seconds: secs, millis } = splitSecondsToParts(seconds);
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(secs)}.${pad3(millis)}`;
}

function sanitizeSubtitleTextLine(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/-->/g, '—>')
    .split('\n')
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function buildCueTextForMode(
  line: Pick<DialogueLine, 'khmerText' | 'vietnameseMeaning'>,
  languageMode: SubtitleLanguageMode
): string {
  const khmer = sanitizeSubtitleTextLine(line.khmerText || '');
  const vi = sanitizeSubtitleTextLine(line.vietnameseMeaning || '');

  if (languageMode === 'khmer') {
    return khmer;
  }
  if (languageMode === 'vietnamese') {
    return vi;
  }
  if (khmer && vi) {
    return `${khmer}\n${vi}`;
  }
  return khmer || vi;
}

/**
 * Resolves monotonic, non-overlapping subtitle cue timings from:
 * 1) Actual mixed timing metrics (`lineTimingMetrics[line.id]`), if present and valid.
 * 2) Explicit line `startTime` / `endTime` timestamps, if present and valid.
 * 3) Deterministic sequential fallback estimated from Khmer/Vietnamese speech length.
 */
export function resolveSubtitleCues(params: {
  lines: DialogueLine[];
  languageMode: SubtitleLanguageMode;
  lineTimingMetrics?: Record<string, LineTimingMetrics>;
  defaultPauseSec?: number;
}): ResolvedSubtitleCue[] {
  const { lines, languageMode, lineTimingMetrics, defaultPauseSec = 0.45 } = params;
  const safePause =
    Number.isFinite(defaultPauseSec) && defaultPauseSec >= 0 ? defaultPauseSec : 0.45;

  const cues: ResolvedSubtitleCue[] = [];
  let cursorSec = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const metric = lineTimingMetrics?.[line.id];

    let startSec: number;
    let endSec: number;

    const hasValidMetric =
      metric &&
      Number.isFinite(metric.actualStartSec) &&
      Number.isFinite(metric.actualEndSec) &&
      metric.actualStartSec >= 0 &&
      metric.actualEndSec > metric.actualStartSec;

    if (hasValidMetric && metric) {
      startSec = metric.actualStartSec;
      endSec = metric.actualEndSec;
    } else {
      const parsedStart = parseTimestampToSeconds(line.startTime);
      const parsedEnd = parseTimestampToSeconds(line.endTime);
      const estimatedDur = Math.max(
        FALLBACK_MIN_LINE_DURATION_SEC,
        estimateKhmerSpeechDurationSec(line.khmerText || line.vietnameseMeaning || '')
      );

      if (parsedStart !== null && parsedStart >= 0) {
        startSec = parsedStart;
        if (parsedEnd !== null && parsedEnd > parsedStart) {
          endSec = parsedEnd;
        } else {
          endSec = parsedStart + estimatedDur;
        }
      } else {
        startSec = i === 0 ? 0 : cursorSec + safePause;
        endSec = startSec + estimatedDur;
      }
    }

    if (startSec < cursorSec) {
      startSec = cursorSec;
    }
    if (endSec < startSec + MIN_CUE_DURATION_SEC) {
      endSec = startSec + MIN_CUE_DURATION_SEC;
    }

    cursorSec = endSec;

    const text = buildCueTextForMode(line, languageMode);
    if (!text) continue;

    cues.push({
      index: cues.length + 1,
      lineId: line.id,
      startSec,
      endSec,
      text,
    });
  }

  return cues;
}

/**
 * Pure 0-API-cost subtitle exporter for `.SRT` and `.VTT` formats.
 */
export function exportSubtitles(params: {
  lines: DialogueLine[];
  format: SubtitleFormat;
  languageMode: SubtitleLanguageMode;
  lineTimingMetrics?: Record<string, LineTimingMetrics>;
  defaultPauseSec?: number;
}): SubtitleExportResult {
  const { lines, format, languageMode, lineTimingMetrics, defaultPauseSec } = params;
  const cues = resolveSubtitleCues({
    lines,
    languageMode,
    lineTimingMetrics,
    defaultPauseSec,
  });

  if (format === 'vtt') {
    const blocks = cues.map(
      (cue) =>
        `${formatVttTimestamp(cue.startSec)} --> ${formatVttTimestamp(cue.endSec)}\n${cue.text}`
    );
    const content = blocks.length > 0 ? `WEBVTT\n\n${blocks.join('\n\n')}\n` : 'WEBVTT\n';
    return {
      content,
      cueCount: cues.length,
      mimeType: 'text/vtt;charset=utf-8',
      extension: '.vtt',
      cues,
    };
  }

  const blocks = cues.map(
    (cue) =>
      `${cue.index}\n${formatSrtTimestamp(cue.startSec)} --> ${formatSrtTimestamp(cue.endSec)}\n${cue.text}`
  );
  const content = blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
  return {
    content,
    cueCount: cues.length,
    mimeType: 'application/x-subrip;charset=utf-8',
    extension: '.srt',
    cues,
  };
}

export function buildSubtitleFilename(
  scriptTitle: string,
  format: SubtitleFormat,
  languageMode: SubtitleLanguageMode
): string {
  const baseSlug = (scriptTitle || 'khmer_studio_subtitles')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);

  const safeBase = baseSlug || 'khmer_studio_subtitles';
  const langSuffix =
    languageMode === 'khmer'
      ? 'km'
      : languageMode === 'vietnamese'
        ? 'vi'
        : 'km_vi';
  const ext = format === 'vtt' ? 'vtt' : 'srt';
  return `${safeBase}_${langSuffix}.${ext}`;
}
