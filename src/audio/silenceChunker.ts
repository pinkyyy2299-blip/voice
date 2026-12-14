import type { MediaAnalysisApiResponse } from '../types';
import { encodeWav16BitPcm } from './wavEncoder';
import { normalizeMediaAnalysisPayload } from '../utils/mediaResponseParser';

export const LONG_MEDIA_CHUNK_THRESHOLD_SEC = 120; // Auto-split videos > 2 minutes
export const DEFAULT_MIN_CHUNK_SEC = 90;
export const DEFAULT_MAX_CHUNK_SEC = 120;

export interface AudioChunkSlice {
  chunkIndex: number;
  totalChunks: number;
  offsetSeconds: number;
  durationSeconds: number;
  wavBlob: Blob;
  sizeBytes: number;
  mimeType: 'audio/wav';
  sampleRate: number;
}

/**
 * Scans mono PCM samples with 50ms RMS energy frames to locate natural silence boundaries
 * inside each [minChunkSec, maxChunkSec] window (default 90–120 seconds) so long videos
 * split cleanly without cutting mid-sentence.
 */
export function findSilenceSplitPoints(
  samples: Float32Array,
  sampleRate: number,
  options?: {
    minChunkSec?: number;
    maxChunkSec?: number;
    frameMs?: number;
    silenceRmsThreshold?: number;
  }
): number[] {
  if (!samples || samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return [];
  }

  const totalSec = samples.length / sampleRate;
  const minChunkSec = Math.max(20, options?.minChunkSec ?? DEFAULT_MIN_CHUNK_SEC);
  const maxChunkSec = Math.max(minChunkSec + 5, options?.maxChunkSec ?? DEFAULT_MAX_CHUNK_SEC);

  if (totalSec <= maxChunkSec) {
    return [];
  }

  const frameSamples = Math.max(
    64,
    Math.floor(((options?.frameMs ?? 50) / 1000) * sampleRate)
  );
  const silenceThreshold = options?.silenceRmsThreshold ?? 0.015;

  const computeFrameRms = (frameStartSample: number): number => {
    const end = Math.min(samples.length, frameStartSample + frameSamples);
    if (end <= frameStartSample) return 0;
    let sumSq = 0;
    for (let i = frameStartSample; i < end; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / (end - frameStartSample));
  };

  const splitPointsSec: number[] = [];
  let cursorSec = 0;

  while (totalSec - cursorSec > maxChunkSec) {
    // Avoid creating a tiny trailing tail (< 20s) by balancing slightly earlier if near the end
    const remainingSec = totalSec - cursorSec;
    let searchStartSec = cursorSec + minChunkSec;
    let searchEndSec = Math.min(totalSec - 15, cursorSec + maxChunkSec);

    if (remainingSec < minChunkSec + 30) {
      // Split roughly in half when remaining audio is just slightly over maxChunkSec
      searchStartSec = cursorSec + Math.max(30, remainingSec * 0.42);
      searchEndSec = cursorSec + Math.min(remainingSec - 20, remainingSec * 0.58);
    }

    const startSample = Math.max(0, Math.floor(searchStartSec * sampleRate));
    const endSample = Math.min(samples.length - frameSamples, Math.floor(searchEndSec * sampleRate));

    let bestSample = Math.floor(((searchStartSec + searchEndSec) / 2) * sampleRate);
    let bestRms = Number.POSITIVE_INFINITY;
    let bestSilentMidSample: number | null = null;
    let longestSilentRunFrames = 0;
    let currentRunStart = -1;
    let currentRunLen = 0;

    for (let s = startSample; s <= endSample; s += frameSamples) {
      const rms = computeFrameRms(s);
      if (rms < bestRms) {
        bestRms = rms;
        bestSample = s + Math.floor(frameSamples / 2);
      }

      if (rms <= silenceThreshold) {
        if (currentRunStart === -1) {
          currentRunStart = s;
          currentRunLen = 1;
        } else {
          currentRunLen += 1;
        }
        if (currentRunLen > longestSilentRunFrames) {
          longestSilentRunFrames = currentRunLen;
          bestSilentMidSample =
            currentRunStart + Math.floor((currentRunLen * frameSamples) / 2);
        }
      } else {
        currentRunStart = -1;
        currentRunLen = 0;
      }
    }

    const chosenSample = bestSilentMidSample ?? bestSample;
    const chosenSec = Math.max(
      cursorSec + 10,
      Math.min(totalSec - 5, chosenSample / sampleRate)
    );

    if (chosenSec <= cursorSec + 1) break;
    splitPointsSec.push(Number(chosenSec.toFixed(2)));
    cursorSec = chosenSec;
  }

  return splitPointsSec;
}

/**
 * Splits a mono PCM Float32Array at RMS silence boundaries (90–120s per chunk)
 * and encodes each slice into a compact 16-bit PCM WAV Blob ready for inlineData.
 */
export function splitMonoSamplesIntoWavChunks(
  samples: Float32Array,
  sampleRate: number,
  options?: {
    minChunkSec?: number;
    maxChunkSec?: number;
  }
): AudioChunkSlice[] {
  const totalSec = samples.length / sampleRate;
  const splitSecs = findSilenceSplitPoints(samples, sampleRate, options);
  const boundaries: number[] = [0, ...splitSecs, totalSec];
  const totalChunks = boundaries.length - 1;
  const chunks: AudioChunkSlice[] = [];

  for (let i = 0; i < totalChunks; i++) {
    const startSec = boundaries[i];
    const endSec = boundaries[i + 1];
    const startSample = Math.max(0, Math.floor(startSec * sampleRate));
    const endSample = Math.min(samples.length, Math.ceil(endSec * sampleRate));
    if (endSample <= startSample) continue;

    const slice = samples.subarray(startSample, endSample);
    const wavAb = encodeWav16BitPcm([slice], sampleRate);
    const wavBlob = new Blob([wavAb], { type: 'audio/wav' });

    chunks.push({
      chunkIndex: i,
      totalChunks,
      offsetSeconds: startSec,
      durationSeconds: Math.max(0.1, endSec - startSec),
      wavBlob,
      sizeBytes: wavBlob.size,
      mimeType: 'audio/wav',
      sampleRate,
    });
  }

  return chunks;
}

function parseFlexibleTimecodeToSeconds(raw?: string): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(',', '.').replace(/[^0-9:.]/g, '');
  if (!cleaned) return null;
  const parts = cleaned.split(':');
  if (parts.length === 1) {
    const v = Number(parts[0]);
    return Number.isFinite(v) && v >= 0 ? v : null;
  }
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    return Number.isFinite(m) && Number.isFinite(s) && m >= 0 && s >= 0 ? m * 60 + s : null;
  }
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    return Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)
      ? h * 3600 + m * 60 + s
      : null;
  }
  return null;
}

export function formatSecondsToTimecode(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export function shiftTimecodeByOffset(
  timecode: string | undefined,
  offsetSeconds: number
): string | undefined {
  if (!timecode) return undefined;
  const baseSec = parseFlexibleTimecodeToSeconds(timecode);
  if (baseSec === null) return timecode;
  return formatSecondsToTimecode(baseSec + offsetSeconds);
}

/**
 * Merges chunked parallel media analysis results in chronological order:
 * - Shifts every chunk segment's `startTime`/`endTime` by `offsetSeconds`.
 * - Preserves unified speaker roster & pronoun/relationship context established in earlier chunks.
 */
export function mergeChunkedMediaResponses(
  chunkResults: Array<{ offsetSeconds: number; response: MediaAnalysisApiResponse }>
): MediaAnalysisApiResponse {
  if (chunkResults.length === 0) {
    return {
      detectedMode: 'single',
      speakerMode: 'single',
      speakerCount: 1,
      characters: [],
      segments: [],
      lines: [],
    };
  }

  const ordered = [...chunkResults].sort((a, b) => a.offsetSeconds - b.offsetSeconds);
  const firstNorm = normalizeMediaAnalysisPayload(ordered[0].response);
  const canonicalChars = [...firstNorm.characters];
  const mergedSegments: NonNullable<MediaAnalysisApiResponse['segments']> = [];

  for (const item of ordered) {
    const norm = normalizeMediaAnalysisPayload(item.response);
    // Adopt second speaker if chunk 2+ introduces a second voice not present in chunk 1
    if (canonicalChars.length < 2 && norm.characters.length > canonicalChars.length) {
      for (const ch of norm.characters) {
        if (
          canonicalChars.length < 2 &&
          !canonicalChars.some(
            (existing) =>
              existing.id.toLowerCase() === ch.id.toLowerCase() ||
              existing.name.toLowerCase() === ch.name.toLowerCase()
          )
        ) {
          canonicalChars.push(ch);
        }
      }
    }

    for (const seg of norm.segments) {
      // Map chunk speaker cleanly onto canonical character roster
      let matched = canonicalChars.find(
        (c) =>
          c.id.toLowerCase() === seg.speakerId.toLowerCase() ||
          c.name.toLowerCase() === seg.characterName.toLowerCase()
      );
      if (!matched && canonicalChars.length > 0) {
        const spkNumMatch = seg.speakerId.match(/(\d+)/);
        const idx = spkNumMatch ? Math.max(0, Number(spkNumMatch[1]) - 1) : 0;
        matched = canonicalChars[Math.min(idx, canonicalChars.length - 1)];
      }

      const shiftedStart =
        shiftTimecodeByOffset(seg.startTime, item.offsetSeconds) ??
        formatSecondsToTimecode(item.offsetSeconds);
      const shiftedEnd =
        shiftTimecodeByOffset(seg.endTime, item.offsetSeconds) ??
        formatSecondsToTimecode(item.offsetSeconds + 3.0);

      mergedSegments.push({
        speakerId: matched?.id ?? seg.speakerId,
        characterName: matched?.name ?? seg.characterName,
        startTime: shiftedStart,
        endTime: shiftedEnd,
        khmerText: seg.khmerText,
        vietnameseText: seg.vietnameseText,
        vietnameseMeaning: seg.vietnameseMeaning || seg.vietnameseText,
        emotion: seg.emotion,
        actingNote: seg.actingNote,
      });
    }
  }

  const uniqueSpeakers = new Set(mergedSegments.map((s) => s.speakerId));
  const detectedMode: 'single' | 'duo' =
    canonicalChars.length >= 2 || uniqueSpeakers.size >= 2 ? 'duo' : 'single';

  return {
    detectedMode,
    speakerMode: detectedMode,
    speakerCount: detectedMode === 'duo' ? Math.max(2, canonicalChars.length) : 1,
    speakersSummary: firstNorm.speakersSummary,
    relationship: firstNorm.relationship,
    reason: firstNorm.reason,
    title: firstNorm.title,
    detectedLanguage: firstNorm.detectedLanguage,
    contextSummary: firstNorm.contextSummary,
    characters: canonicalChars,
    segments: mergedSegments,
    lines: mergedSegments.map((s) => ({
      speakerId: s.speakerId,
      characterName: s.characterName || 'Nhân vật 1',
      startTime: s.startTime,
      endTime: s.endTime,
      khmerText: s.khmerText,
      vietnameseText: s.vietnameseText,
      vietnameseMeaning: s.vietnameseMeaning || s.vietnameseText || '',
      emotion: s.emotion,
      actingNote: s.actingNote,
    })),
    modelUsed: ordered[0].response.modelUsed,
    autoFallbackUsed: ordered.some((o) => Boolean(o.response.autoFallbackUsed)),
  };
}
