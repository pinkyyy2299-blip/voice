import type { BuiltinBgmId, CustomAudioAsset, MixerSettings } from '../types';
import {
  audioBufferToWavBlob,
  base64ToUint8Array,
  computeWaveformPeaks,
  parseGeminiAudioBytes,
} from './wavEncoder';
import { ensureWavBytes } from '../utils/ttsHelpers';
import { getBuiltinBgmBuffer } from './synthLibrary';
import { normalizeLegacyBgmId } from '../data/presets';
import {
  computeMixTimeline,
  computeVideoSyncedTimeline,
  type ScheduledVoiceEvent,
  type TimelineSegmentInput,
  type VideoSyncedSegmentInput,
} from './timelineMath';
import { trimAudioBufferSilence } from './silenceTrimmer';
import {
  audioBufferToWavBlobAsync,
  timeStretchAudioBufferAsync,
} from './dspWorkerClient';
import {
  expandSpeechMasksWithVad,
  type InstrumentalMode,
} from './vocalRemover';

const MIX_SAMPLE_RATE = 44100;

function allocateAudioBuffer(
  numChannels: number,
  frameCount: number,
  sampleRate: number
): AudioBuffer {
  if (typeof AudioBuffer === 'function') {
    try {
      return new AudioBuffer({
        numberOfChannels: numChannels,
        length: frameCount,
        sampleRate,
      });
    } catch {
      const ctx = new OfflineAudioContext(numChannels, frameCount, sampleRate);
      return ctx.createBuffer(numChannels, frameCount, sampleRate);
    }
  }
  const ctx = new OfflineAudioContext(numChannels, frameCount, sampleRate);
  return ctx.createBuffer(numChannels, frameCount, sampleRate);
}

/**
 * Generates a clean silent AudioBuffer of the requested duration (clamped 0.25s..12s).
 * Used when a line has no pronounceable text or as a non-fatal per-line batch fallback.
 */
export function createSilentAudioBuffer(
  durationSec = 1.0,
  sampleRate = 24000
): AudioBuffer {
  const safeDuration = Math.max(0.25, Math.min(12, Number.isFinite(durationSec) ? durationSec : 1.0));
  const frameCount = Math.max(1, Math.round(safeDuration * sampleRate));
  return allocateAudioBuffer(1, frameCount, sampleRate);
}

/**
 * Converts Gemini TTS Base64 output (either RIFF WAV or raw 16-bit L16 PCM)
 * into a guaranteed-playable WAV Blob (wrapping a 44-byte RIFF header when raw PCM).
 */
export function base64GeminiAudioToWavBlob(
  base64: string,
  mimeType?: string,
  defaultSampleRate = 24000
): Blob {
  const bytes = base64ToUint8Array(base64);
  const ensured = ensureWavBytes(bytes, mimeType, defaultSampleRate);
  const copy = new Uint8Array(ensured.wavBytes.byteLength);
  copy.set(ensured.wavBytes);
  return new Blob([copy.buffer], { type: ensured.mimeType });
}

/**
 * Decodes Gemini TTS Base64 output (either RIFF WAV or raw 16-bit L16 PCM)
 * directly into a Web Audio AudioBuffer without external fetches.
 */
export function decodeArrayBufferGeminiAudio(
  buffer: ArrayBuffer,
  defaultSampleRate = 24000
): AudioBuffer {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < 2) {
    throw new Error('Dữ liệu âm thanh trong cache bị rỗng hoặc quá ngắn.');
  }
  const parsed = parseGeminiAudioBytes(bytes, defaultSampleRate);
  const numChannels = Math.max(1, parsed.channels.length);
  const frameCount = parsed.channels[0]?.length ?? 0;
  if (frameCount === 0) {
    throw new Error('Không thể giải mã khung âm thanh PCM từ cache.');
  }
  const audioBuffer = allocateAudioBuffer(numChannels, frameCount, parsed.sampleRate);
  for (let ch = 0; ch < numChannels; ch++) {
    audioBuffer.getChannelData(ch).set(parsed.channels[ch]);
  }
  return audioBuffer;
}

export function decodeBase64GeminiAudio(
  base64: string,
  defaultSampleRate = 24000
): AudioBuffer {
  const bytes = base64ToUint8Array(base64);
  if (bytes.byteLength < 2) {
    throw new Error('Dữ liệu âm thanh trả về từ Gemini bị rỗng hoặc quá ngắn.');
  }
  const parsed = parseGeminiAudioBytes(bytes, defaultSampleRate);
  const numChannels = Math.max(1, parsed.channels.length);
  const frameCount = parsed.channels[0]?.length ?? 0;
  if (frameCount === 0) {
    throw new Error('Không thể giải mã khung âm thanh PCM từ dữ liệu Gemini.');
  }

  const audioBuffer = allocateAudioBuffer(numChannels, frameCount, parsed.sampleRate);
  for (let ch = 0; ch < numChannels; ch++) {
    audioBuffer.getChannelData(ch).set(parsed.channels[ch]);
  }
  return audioBuffer;
}

const MAX_DECODED_AUDIO_CACHE = 6;
const decodedAudioFileCache = new Map<string, AudioBuffer>();

export function buildAudioFileCacheKey(file: Pick<File, 'name' | 'size' | 'lastModified'>): string {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

export function getDecodedAudioCacheSize(): number {
  return decodedAudioFileCache.size;
}

export function clearDecodedAudioCache(
  file?: Pick<File, 'name' | 'size' | 'lastModified'> | null
): void {
  if (file) {
    decodedAudioFileCache.delete(buildAudioFileCacheKey(file));
    return;
  }
  decodedAudioFileCache.clear();
}

/**
 * Stores an already-decoded AudioBuffer (e.g. from Step 1 Audio-First extraction)
 * into the session RAM cache so subsequent previews/mixes reuse it in 0ms.
 */
export function seedDecodedAudioCache(
  file: Pick<File, 'name' | 'size' | 'lastModified'>,
  buffer: AudioBuffer
): void {
  const cacheKey = buildAudioFileCacheKey(file);
  if (decodedAudioFileCache.has(cacheKey)) {
    decodedAudioFileCache.delete(cacheKey);
  } else if (decodedAudioFileCache.size >= MAX_DECODED_AUDIO_CACHE) {
    const oldest = decodedAudioFileCache.keys().next().value;
    if (oldest) decodedAudioFileCache.delete(oldest);
  }
  decodedAudioFileCache.set(cacheKey, buffer);
}

/**
 * Returns a decoded AudioBuffer for the uploaded media file, reusing the 0ms RAM cache
 * populated by Step 1 (`seedDecodedAudioCache`) or decoding via Web Audio on demand.
 */
export async function getOrDecodeCachedAudioBuffer(file: File): Promise<AudioBuffer> {
  const cacheKey = buildAudioFileCacheKey(file);
  const cached = decodedAudioFileCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    decodedAudioFileCache.delete(cacheKey);
    decodedAudioFileCache.set(cacheKey, cached);
    return cached;
  }

  const arrayBuffer = await file.arrayBuffer();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    if (decodedAudioFileCache.size >= MAX_DECODED_AUDIO_CACHE) {
      const oldest = decodedAudioFileCache.keys().next().value;
      if (oldest) decodedAudioFileCache.delete(oldest);
    }
    decodedAudioFileCache.set(cacheKey, decoded);
    return decoded;
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * Decodes a user-uploaded MP3/WAV/Video file into an AudioBuffer with in-session RAM caching
 * so subsequent previews, re-mixes, and exports reuse the decoded buffer in 0ms.
 */
export async function decodeUploadedAudioFile(file: File): Promise<AudioBuffer> {
  return getOrDecodeCachedAudioBuffer(file);
}

export interface MixVoiceSegment {
  id: string;
  buffer: AudioBuffer;
  targetStartSec?: number | null;
  targetEndSec?: number | null;
  alreadyTrimmed?: boolean;
}

export interface SpeechMaskInterval {
  start: number;
  end: number;
}

export interface EnvelopePoint {
  timeSec: number;
  value: number;
}

export interface RenderMixOutput {
  mixedBlob: Blob;
  voiceOnlyBlob: Blob;
  mixedPeaks: number[];
  voicePeaks: number[];
  durationSec: number;
  voiceEvents: ScheduledVoiceEvent[];
  trimmedDurationById: Record<string, number>;
  rawDurationById: Record<string, number>;
  hasOriginalVideoAudioMixed: boolean;
  instrumentalMode?: InstrumentalMode;
  bgmUsed: boolean;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Number.isFinite(val) ? val : min));
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Computes Union Speech Masks covering both the original speech timestamp window
 * (`[targetStartSec, targetEndSec]`) and the placed Khmer voice window (`[ev.startSec, ev.endSec]`),
 * expanding by `-0.06s` / `+0.08s` and merging adjacent masks separated by `< 0.35s` so the
 * original video audio never pumps or leaks original vocal tails between consecutive lines.
 */
export function computeUnionSpeechMasks(params: {
  voiceEvents: ScheduledVoiceEvent[];
  segmentTargetsById?:
    | Map<string, { targetStartSec?: number | null; targetEndSec?: number | null }>
    | Record<string, { targetStartSec?: number | null; targetEndSec?: number | null }>;
  totalDurationSec?: number;
  padBeforeSec?: number;
  padAfterSec?: number;
  mergeGapSec?: number;
}): SpeechMaskInterval[] {
  const {
    voiceEvents,
    segmentTargetsById,
    totalDurationSec,
    padBeforeSec = 0.06,
    padAfterSec = 0.08,
    mergeGapSec = 0.35,
  } = params;

  if (!voiceEvents.length) return [];

  const getTarget = (id: string) => {
    if (!segmentTargetsById) return undefined;
    return segmentTargetsById instanceof Map
      ? segmentTargetsById.get(id)
      : segmentTargetsById[id];
  };

  const maxDur =
    typeof totalDurationSec === 'number' && Number.isFinite(totalDurationSec) && totalDurationSec > 0
      ? totalDurationSec
      : null;

  const rawIntervals: SpeechMaskInterval[] = [];
  for (const ev of voiceEvents) {
    const target = getTarget(ev.id);
    const targetStart =
      typeof target?.targetStartSec === 'number' &&
      Number.isFinite(target.targetStartSec) &&
      target.targetStartSec >= 0
        ? target.targetStartSec
        : null;
    const targetEnd =
      typeof target?.targetEndSec === 'number' &&
      Number.isFinite(target.targetEndSec) &&
      target.targetEndSec >= 0
        ? target.targetEndSec
        : null;

    let rawStart = Math.max(0, Math.min(targetStart ?? ev.startSec, ev.startSec) - padBeforeSec);
    let rawEnd = Math.max(targetEnd ?? ev.endSec, ev.endSec) + padAfterSec;

    if (maxDur !== null) {
      rawStart = Math.min(rawStart, maxDur);
      rawEnd = Math.min(rawEnd, maxDur);
    }
    if (rawEnd > rawStart) {
      rawIntervals.push({ start: round4(rawStart), end: round4(rawEnd) });
    }
  }

  rawIntervals.sort((a, b) => a.start - b.start);

  const merged: SpeechMaskInterval[] = [];
  for (const interval of rawIntervals) {
    if (merged.length === 0) {
      merged.push({ ...interval });
      continue;
    }
    const prev = merged[merged.length - 1];
    if (interval.start - prev.end < mergeGapSec) {
      prev.end = round4(Math.max(prev.end, interval.end));
    } else {
      merged.push({ ...interval });
    }
  }

  return merged;
}

/**
 * Builds a piecewise-linear automation envelope over `[0, totalDurationSec]` that holds
 * `outsideValue` during non-speech regions and smoothly transitions to `insideValue` across
 * every Union Speech Mask (fade-out `0.07s` before `mask.start`, fade-in `0.10s` after `mask.end`).
 */
export function buildMaskTransitionEnvelope(params: {
  masks: SpeechMaskInterval[];
  totalDurationSec: number;
  outsideValue: number;
  insideValue: number;
  fadeOutSec?: number;
  fadeInSec?: number;
}): EnvelopePoint[] {
  const {
    masks,
    totalDurationSec,
    outsideValue,
    insideValue,
    fadeOutSec = 0.07,
    fadeInSec = 0.1,
  } = params;

  const dur = Math.max(0, totalDurationSec);
  const outVal = round4(outsideValue);
  const inVal = round4(insideValue);

  if (dur <= 0 || masks.length === 0) {
    return [
      { timeSec: 0, value: outVal },
      { timeSec: round4(dur), value: outVal },
    ];
  }

  const points: EnvelopePoint[] = [];
  const pushPoint = (timeSec: number, value: number) => {
    const t = round4(clamp(timeSec, 0, dur));
    const v = round4(value);
    const last = points[points.length - 1];
    if (last && Math.abs(last.timeSec - t) < 0.0005) {
      last.value = v;
      return;
    }
    if (last && t < last.timeSec) {
      return;
    }
    points.push({ timeSec: t, value: v });
  };

  const firstMask = masks[0];
  if (firstMask.start <= 0.0005) {
    pushPoint(0, inVal);
  } else {
    pushPoint(0, outVal);
  }

  for (let i = 0; i < masks.length; i++) {
    const mask = masks[i];
    const start = clamp(mask.start, 0, dur);
    const end = clamp(mask.end, start, dur);

    if (start > 0.0005) {
      const prevEnd = i > 0 ? clamp(masks[i - 1].end, 0, dur) : 0;
      const earliestFadeStart = i > 0 ? Math.min(start, prevEnd + fadeInSec) : 0;
      const fadeStart = Math.max(earliestFadeStart, start - fadeOutSec);
      pushPoint(fadeStart, outVal);
      pushPoint(start, inVal);
    } else {
      pushPoint(0, inVal);
    }

    pushPoint(end, inVal);

    if (end < dur - 0.0005) {
      const nextMask = i < masks.length - 1 ? masks[i + 1] : null;
      const nextFadeStart = nextMask ? Math.max(end, nextMask.start - fadeOutSec) : dur;
      const fadeEnd = Math.min(dur, nextFadeStart, end + fadeInSec);
      if (fadeEnd > end + 0.0005) {
        pushPoint(fadeEnd, outVal);
      }
    }
  }

  const lastMask = masks[masks.length - 1];
  const finalValue = lastMask.end >= dur - 0.0005 ? inVal : outVal;
  pushPoint(dur, finalValue);

  return points;
}

/**
 * Computes the original/instrumental gain envelope using unified commercial volume math:
 * - `baseGain = clamp(originalAudioVolume / 100, 0, 1)` (default `0.90`)
 * - `speechGain = baseGain * clamp(originalSpeechDuckLevel / 100, 0, 0.5)` (default `0.90 * 0.25 = 0.225`)
 * - `'demucs'`: Holds `baseGain` outside speech and smoothly ducks to `speechGain` during Khmer speech.
 * - `'stereo_cancel'`: Holds `baseGain` outside speech and smoothly ducks to `speechGain` inside VAD-expanded masks.
 * - `'vad_mute'`: ALWAYS forces exact `0.0` inside VAD-expanded speech masks (even when `originalSpeechDuckLevel = 25`)
 *   so zero original mono dialogue bleeds underneath Khmer voiceover.
 */
export function computeInstrumentalGainEnvelope(params: {
  mode: InstrumentalMode;
  masks: SpeechMaskInterval[];
  totalDurationSec: number;
  originalAudioVolume: number; // 0..100 (default 90)
  originalSpeechDuckLevel: number; // 0..50 (default 25)
}): EnvelopePoint[] {
  const baseGain = clamp(params.originalAudioVolume / 100, 0, 1);
  const duckRatio = clamp(params.originalSpeechDuckLevel / 100, 0, 0.5);
  const speechGain = baseGain * duckRatio;

  if (params.mode === 'demucs') {
    return buildMaskTransitionEnvelope({
      masks: params.masks,
      totalDurationSec: params.totalDurationSec,
      outsideValue: baseGain,
      insideValue: speechGain,
      fadeOutSec: 0.08,
      fadeInSec: 0.14,
    });
  }

  if (params.mode === 'stereo_cancel') {
    return buildMaskTransitionEnvelope({
      masks: params.masks,
      totalDurationSec: params.totalDurationSec,
      outsideValue: baseGain,
      insideValue: speechGain,
      fadeOutSec: 0.06,
      fadeInSec: 0.09,
    });
  }

  // 'vad_mute': strictly force 0.0 inside VAD-expanded speech masks to eliminate mono original voice bleed
  return buildMaskTransitionEnvelope({
    masks: params.masks,
    totalDurationSec: params.totalDurationSec,
    outsideValue: baseGain,
    insideValue: 0,
    fadeOutSec: 0.06,
    fadeInSec: 0.09,
  });
}

/**
 * Legacy helper retained for backward-compatible callers/tests inspecting raw gain curves.
 */
export function computeOriginalAudioGainEnvelope(params: {
  masks: SpeechMaskInterval[];
  totalDurationSec: number;
  originalAudioVolume: number; // 0..100
  originalSpeechDuckLevel: number; // 0..50
  fadeOutSec?: number;
  fadeInSec?: number;
}): EnvelopePoint[] {
  const baseGain = clamp(params.originalAudioVolume / 100, 0, 1);
  const speechGain = baseGain * clamp(params.originalSpeechDuckLevel / 100, 0, 0.5);
  return buildMaskTransitionEnvelope({
    masks: params.masks,
    totalDurationSec: params.totalDurationSec,
    outsideValue: baseGain,
    insideValue: speechGain,
    fadeOutSec: params.fadeOutSec ?? 0.06,
    fadeInSec: params.fadeInSec ?? 0.09,
  });
}

/**
 * Legacy envelope helper kept exported for compatibility.
 */
export function computeVocalCutFilterEnvelope(params: {
  masks: SpeechMaskInterval[];
  totalDurationSec: number;
  cutDb?: number;
  fadeOutSec?: number;
  fadeInSec?: number;
}): EnvelopePoint[] {
  return buildMaskTransitionEnvelope({
    masks: params.masks,
    totalDurationSec: params.totalDurationSec,
    outsideValue: 0,
    insideValue: params.cutDb ?? -16,
    fadeOutSec: params.fadeOutSec ?? 0.06,
    fadeInSec: params.fadeInSec ?? 0.09,
  });
}

/**
 * Evaluates a piecewise-linear envelope at any timestamp `t` (seconds).
 */
export function sampleEnvelopeAtTime(points: EnvelopePoint[], t: number): number {
  if (points.length === 0) return 0;
  if (t <= points[0].timeSec) return points[0].value;
  if (t >= points[points.length - 1].timeSec) return points[points.length - 1].value;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (t >= a.timeSec && t <= b.timeSec) {
      const span = b.timeSec - a.timeSec;
      if (span <= 0.0001) return b.value;
      const ratio = (t - a.timeSec) / span;
      return a.value + (b.value - a.value) * ratio;
    }
  }
  return points[points.length - 1].value;
}

function applyAudioParamEnvelope(param: AudioParam, points: EnvelopePoint[]): void {
  if (points.length === 0) return;
  let lastTime = Math.max(0, points[0].timeSec);
  param.setValueAtTime(points[0].value, lastTime);
  for (let i = 1; i < points.length; i++) {
    const nextTime = Math.max(lastTime, points[i].timeSec);
    if (nextTime <= lastTime + 0.0001) {
      param.setValueAtTime(points[i].value, nextTime);
    } else {
      param.linearRampToValueAtTime(points[i].value, nextTime);
    }
    lastTime = nextTime;
  }
}

export async function resolveBgmBuffer(
  id: string,
  customBgmList: CustomAudioAsset[]
): Promise<AudioBuffer | null> {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!trimmed || trimmed === 'none') return null;
  const custom = customBgmList.find((item) => item.id === trimmed);
  if (custom) return custom.buffer;
  const normalized = normalizeLegacyBgmId(trimmed);
  if (normalized === 'none' || normalized.startsWith('custom_bgm_')) return null;
  return getBuiltinBgmBuffer(normalized as BuiltinBgmId);
}

/**
 * Mixes Voices + optional Original Video Audio (ducked/replaced cleanly on speech masks)
 * + optional user-selected BGM (with Auto-Ducking & Fade-in/out)
 * via OfflineAudioContext, producing both the Master Mix WAV and clean Voice-Only WAV.
 * Supports both classic sequential flow AND millisecond-accurate Video Time-Sync placement.
 */
export async function renderStudioMix(params: {
  voiceSegments: MixVoiceSegment[];
  settings: MixerSettings;
  customBgmList: CustomAudioAsset[];
  videoDurationSec?: number;
  originalVideoAudioBuffer?: AudioBuffer | null;
  instrumentalMode?: InstrumentalMode;
  rawOriginalAudioBufferForVad?: AudioBuffer | null;
}): Promise<RenderMixOutput> {
  const {
    voiceSegments,
    settings,
    customBgmList,
    videoDurationSec,
    originalVideoAudioBuffer = null,
    instrumentalMode = 'vad_mute',
    rawOriginalAudioBufferForVad = null,
  } = params;

  const normalizedBgmId = normalizeLegacyBgmId(settings.bgmSelection);
  const bgmBuffer =
    normalizedBgmId === 'none'
      ? null
      : await resolveBgmBuffer(settings.bgmSelection, customBgmList);

  const shouldMixOriginalAudio = Boolean(
    originalVideoAudioBuffer && settings.keepOriginalVideoAudio === true
  );

  // In Video Time-Sync mode, strip leading/trailing TTS silence (~0.01 threshold) so speech hits exact timestamps
  const rawDurationById: Record<string, number> = {};
  const trimmedDurationById: Record<string, number> = {};
  const preparedSegments = voiceSegments.map((seg) => {
    rawDurationById[seg.id] = seg.buffer.duration;
    const processedBuffer =
      settings.videoTimeSync && !seg.alreadyTrimmed
        ? trimAudioBufferSilence(seg.buffer, { threshold: 0.01 })
        : seg.buffer;
    trimmedDurationById[seg.id] = processedBuffer.duration;
    return {
      ...seg,
      buffer: processedBuffer,
    };
  });

  const bgmBaseGain = bgmBuffer ? (settings.bgmVolume / 100) * 0.72 : 0;
  const effectiveTargetVideoDuration = Math.max(
    videoDurationSec ?? 0,
    shouldMixOriginalAudio && originalVideoAudioBuffer ? originalVideoAudioBuffer.duration : 0
  );

  const timeline = settings.videoTimeSync
    ? computeVideoSyncedTimeline(
        preparedSegments.map(
          (seg): VideoSyncedSegmentInput => ({
            id: seg.id,
            voiceDurationSec: seg.buffer.duration,
            targetStartSec: seg.targetStartSec ?? null,
            targetEndSec: seg.targetEndSec ?? null,
          })
        ),
        {
          playbackSpeed: settings.playbackSpeed,
          autoFitToSlot: settings.autoFitToSlot,
          maxAutoFitRate: 1.35,
          antiDominoMaxRate: 1.5,
          minGapSec: 0.08,
          antiDominoMinGapSec: 0.04,
          slotSafetyMarginSec: 0.1,
          videoDurationSec: effectiveTargetVideoDuration,
          bgmBaseGain,
          autoDucking: settings.autoDucking,
          fadeInOut: settings.fadeInOut,
          hasBgm: Boolean(bgmBuffer && bgmBaseGain > 0),
        }
      )
    : computeMixTimeline(
        preparedSegments.map(
          (seg): TimelineSegmentInput => ({
            id: seg.id,
            voiceDurationSec: seg.buffer.duration,
          })
        ),
        {
          playbackSpeed: settings.playbackSpeed,
          linePauseSec: settings.linePauseSec,
          bgmBaseGain,
          autoDucking: settings.autoDucking,
          fadeInOut: settings.fadeInOut,
          hasBgm: Boolean(bgmBuffer && bgmBaseGain > 0),
        }
      );

  const lastVoiceEndSec =
    timeline.voiceEvents.length > 0
      ? timeline.voiceEvents[timeline.voiceEvents.length - 1].endSec
      : 0;

  const totalDurationSec = round4(
    Math.max(
      timeline.totalDurationSec,
      typeof videoDurationSec === 'number' && Number.isFinite(videoDurationSec) && videoDurationSec > 0
        ? videoDurationSec
        : 0,
      shouldMixOriginalAudio && originalVideoAudioBuffer
        ? originalVideoAudioBuffer.duration
        : 0,
      lastVoiceEndSec
    )
  );

  const originalAudioVolumePct = clamp(settings.originalAudioVolume ?? 90, 0, 100);
  const originalBaseGain = originalAudioVolumePct / 100;
  const originalSpeechDuckPct = clamp(settings.originalSpeechDuckLevel ?? 25, 0, 50);
  const hasOriginalVideoAudioMixed = Boolean(shouldMixOriginalAudio && originalVideoAudioBuffer);
  const appliedInstrumentalMode: InstrumentalMode | undefined = hasOriginalVideoAudioMixed
    ? instrumentalMode
    : undefined;
  const hasAudibleOriginalTrack = Boolean(
    hasOriginalVideoAudioMixed && originalVideoAudioBuffer && originalBaseGain > 0.0001
  );
  const bgmUsed = Boolean(bgmBuffer && bgmBaseGain > 0.001);

  // Track C: Pre-stretch Khmer Voice lines off-main-thread via WSOLA DSP Web Worker
  const voiceById = new Map(preparedSegments.map((s) => [s.id, s]));
  const stretchedVoiceById = new Map<string, AudioBuffer>();
  const uniqueVoiceEvents: ScheduledVoiceEvent[] = [];
  const seenVoiceEventIds = new Set<string>();
  for (const vEv of timeline.voiceEvents) {
    if (!seenVoiceEventIds.has(vEv.id)) {
      seenVoiceEventIds.add(vEv.id);
      uniqueVoiceEvents.push(vEv);
    }
  }

  await Promise.all(
    uniqueVoiceEvents.map(async (vEv) => {
      const seg = voiceById.get(vEv.id);
      if (!seg) return;
      const processed =
        Math.abs(vEv.playbackRate - 1) > 0.02
          ? await timeStretchAudioBufferAsync(seg.buffer, vEv.playbackRate)
          : seg.buffer;
      stretchedVoiceById.set(vEv.id, processed);
    })
  );

  const getPitchPreservedVoiceBuffer = (vEv: ScheduledVoiceEvent, rawBuf: AudioBuffer): AudioBuffer => {
    return stretchedVoiceById.get(vEv.id) ?? rawBuf;
  };

  const VOICE_ONLY_SAMPLE_RATE = MIX_SAMPLE_RATE; // Standardized 44.1kHz for universal MP4/AAC sync
  const voiceTotalSamples = Math.max(1, Math.ceil(totalDurationSec * VOICE_ONLY_SAMPLE_RATE));

  const createVoiceOnlyContext = (): OfflineAudioContext => {
    const ctx = new OfflineAudioContext(1, voiceTotalSamples, VOICE_ONLY_SAMPLE_RATE);
    for (const vEv of timeline.voiceEvents) {
      const seg = voiceById.get(vEv.id);
      if (!seg) continue;
      const src = ctx.createBufferSource();
      src.buffer = getPitchPreservedVoiceBuffer(vEv, seg.buffer);
      src.playbackRate.value = 1.0;
      src.connect(ctx.destination);
      src.start(vEv.startSec);
    }
    return ctx;
  };

  // Single-pass fast path: when neither original video audio nor BGM is active,
  // avoid a redundant 44.1kHz stereo OfflineAudioContext render & duplicate WAV encoding (50% less CPU/RAM).
  if (!hasAudibleOriginalTrack && !bgmUsed) {
    const voiceCtx = createVoiceOnlyContext();
    const voiceOnlyBuffer = await voiceCtx.startRendering();
    const voiceOnlyBlob = await audioBufferToWavBlobAsync(voiceOnlyBuffer);
    const voicePeaks = computeWaveformPeaks(voiceOnlyBuffer.getChannelData(0), 100);

    return {
      mixedBlob: voiceOnlyBlob,
      voiceOnlyBlob,
      mixedPeaks: voicePeaks,
      voicePeaks,
      durationSec: totalDurationSec,
      voiceEvents: timeline.voiceEvents,
      trimmedDurationById,
      rawDurationById,
      hasOriginalVideoAudioMixed,
      instrumentalMode: appliedInstrumentalMode,
      bgmUsed: false,
    };
  }

  const totalSamples = Math.max(1, Math.ceil(totalDurationSec * MIX_SAMPLE_RATE));

  // Render Pass 1: Master Mix (Voices + Optional Original Video Audio + Optional User-Selected BGM)
  const masterCtx = new OfflineAudioContext(2, totalSamples, MIX_SAMPLE_RATE);

  // Soft studio limiter/compressor on master bus to keep vocals crisp & prevent clipping when layers combine
  const masterCompressor = masterCtx.createDynamicsCompressor();
  masterCompressor.threshold.value = -4;
  masterCompressor.knee.value = 8;
  masterCompressor.ratio.value = 3.5;
  masterCompressor.attack.value = 0.005;
  masterCompressor.release.value = 0.12;
  masterCompressor.connect(masterCtx.destination);

  // Track A (Optional): Original/Instrumental Video Audio using 2-Tier Vocal Separation
  // Unified gain math: baseGain = originalAudioVolume / 100 (default 0.90),
  // speechGain = baseGain * clamp(originalSpeechDuckLevel / 100, 0, 0.5) (default 0.90 * 0.25 = 0.225).
  // - 'demucs': holds baseGain outside speech, ducks smoothly to speechGain during Khmer speech.
  // - 'stereo_cancel': uses speechGain directly with VAD-expanded masks.
  // - 'vad_mute': strictly forces exact 0.0 inside VAD-expanded masks (zero original voice bleed, no weak EQ filters).
  if (hasAudibleOriginalTrack && originalVideoAudioBuffer) {
    const segmentTargetsById = new Map(
      preparedSegments.map((seg) => [
        seg.id,
        { targetStartSec: seg.targetStartSec ?? null, targetEndSec: seg.targetEndSec ?? null },
      ])
    );
    const baseSpeechMasks = computeUnionSpeechMasks({
      voiceEvents: timeline.voiceEvents,
      segmentTargetsById,
      totalDurationSec,
    });

    const effectiveSpeechMasks =
      instrumentalMode === 'demucs'
        ? baseSpeechMasks
        : expandSpeechMasksWithVad(
            rawOriginalAudioBufferForVad ?? originalVideoAudioBuffer,
            baseSpeechMasks
          );

    const originalGainEnvelope = computeInstrumentalGainEnvelope({
      mode: instrumentalMode,
      masks: effectiveSpeechMasks,
      totalDurationSec,
      originalAudioVolume: originalAudioVolumePct,
      originalSpeechDuckLevel: originalSpeechDuckPct,
    });

    const originalSource = masterCtx.createBufferSource();
    originalSource.buffer = originalVideoAudioBuffer;

    const originalGain = masterCtx.createGain();
    applyAudioParamEnvelope(originalGain.gain, originalGainEnvelope);

    originalSource.connect(originalGain).connect(masterCompressor);
    originalSource.start(0);
  }

  // Track B (Optional): User-selected BGM track with looping + Auto-Ducking + Fade-in/out envelope
  if (bgmBuffer && bgmBaseGain > 0.001) {
    const bgmSource = masterCtx.createBufferSource();
    bgmSource.buffer = bgmBuffer;
    bgmSource.loop = true;

    const bgmGainNode = masterCtx.createGain();
    const env = timeline.bgmGainEnvelope;
    if (env.length > 0) {
      let lastTime = Math.max(0, env[0].timeSec);
      bgmGainNode.gain.setValueAtTime(Math.max(0, env[0].gain), lastTime);
      for (let i = 1; i < env.length; i++) {
        const nextTime = Math.max(lastTime, env[i].timeSec);
        bgmGainNode.gain.linearRampToValueAtTime(Math.max(0, env[i].gain), nextTime);
        lastTime = nextTime;
      }
    }

    bgmSource.connect(bgmGainNode).connect(masterCompressor);
    bgmSource.start(0);
    bgmSource.stop(totalDurationSec);
  }

  for (const vEv of timeline.voiceEvents) {
    const seg = voiceById.get(vEv.id);
    if (!seg) continue;
    const src = masterCtx.createBufferSource();
    src.buffer = getPitchPreservedVoiceBuffer(vEv, seg.buffer);
    src.playbackRate.value = 1.0;

    const voiceGain = masterCtx.createGain();
    voiceGain.gain.value = 1.05;

    src.connect(voiceGain).connect(masterCompressor);
    src.start(vEv.startSec);
  }

  // Render Pass 2: Clean Voice-Only track at 24kHz Mono (100% pure Khmer voice, no original audio / no BGM)
  const voiceCtx = createVoiceOnlyContext();

  // Execute both OfflineAudioContext renders concurrently for near-instant multi-track output
  const [mixedBuffer, voiceOnlyBuffer] = await Promise.all([
    masterCtx.startRendering(),
    voiceCtx.startRendering(),
  ]);

  // Offload heavy 16-bit PCM WAV encoding for both tracks to the DSP Web Worker
  const [mixedBlob, voiceOnlyBlob] = await Promise.all([
    audioBufferToWavBlobAsync(mixedBuffer),
    audioBufferToWavBlobAsync(voiceOnlyBuffer),
  ]);

  return {
    mixedBlob,
    voiceOnlyBlob,
    mixedPeaks: computeWaveformPeaks(mixedBuffer.getChannelData(0), 100),
    voicePeaks: computeWaveformPeaks(voiceOnlyBuffer.getChannelData(0), 100),
    durationSec: totalDurationSec,
    voiceEvents: timeline.voiceEvents,
    trimmedDurationById,
    rawDurationById,
    hasOriginalVideoAudioMixed,
    instrumentalMode: appliedInstrumentalMode,
    bgmUsed,
  };
}
