/**
 * 2-Tier Automatic Vocal Separation & Speech-Band VAD Module:
 * - Tier 1: Server-side AI Vocal Separation via Demucs (/api/remove-vocals)
 *           using raw binary audio/wav uploads strictly <= 4.0 MB (safe under Vercel 4.5 MB limit).
 * - Tier 2: Zero-cost Browser Stereo Mid-Side Vocal Cancellation (<160Hz bass preserved,
 *           >=160Hz center vocal cancelled with tanh soft-clipping) + Speech-Band VAD (300–3200Hz)
 *           with bass-dominant music detection (<160Hz) and wide expansion/merge tolerances.
 */

import {
  base64ToUint8Array,
  encodeWav16BitPcm,
  parseGeminiAudioBytes,
} from './wavEncoder';
import {
  applyStereoMidSideVocalCancelChannels,
  makeButterworthLowPassCoeffs,
} from './stereoVocalCancelKernel';
import {
  applyStereoMidSideVocalCancelAsync,
  encodeWav16BitPcmAsync,
} from './dspWorkerClient';
import { addDiagnosticLog } from '../utils/diagnosticsLog';
import { getSupabaseClient } from '../services/supabaseClient';
import { getStoredSessionToken } from '../services/commercialService';

import type { VocalRemovalMode } from '../types';

export type InstrumentalMode = 'demucs' | 'stereo_cancel' | 'vad_mute';

export interface InstrumentalExtractionResult {
  buffer: AudioBuffer;
  mode: InstrumentalMode;
  fallbackReason?: string;
  /** True when Smart Speech-Only Skip detected pure speech (no BGM) and skipped Demucs (0 GPU cost). */
  speechOnlySkipped?: boolean;
  /** True when /api/remove-vocals returned HTTP 429 (daily AI Demucs quota exhausted) and seamlessly fell back to browser fast mode. */
  demucsRateLimited?: boolean;
}

export interface SpeechMaskRange {
  start: number;
  end: number;
}

export interface VadExpandOptions {
  frameMs?: number;
  maxExpandSec?: number;
  mergeGapSec?: number;
  silenceThreshold?: number;
}

export interface SpeechOnlyDetectOptions {
  /** RMS threshold below which non-speech background is considered silent/speech-only. Default: 0.015 (~-36.5 dBFS). */
  bgRmsThreshold?: number;
  /** Safety margin around each speech mask (seconds) to avoid counting trailing speech decay as BGM. Default: 0.12s. */
  marginSec?: number;
  /** Minimum total duration outside speech masks (seconds) required to use outside-mask RMS directly. Default: 0.3s. */
  minOutsideSec?: number;
}

export interface ExtractInstrumentalOptions {
  preferAiDemucs?: boolean;
  vocalRemovalMode?: VocalRemovalMode;
  speechMasks?: SpeechMaskRange[];
  hasVocalRemovalApi?: boolean;
  signal?: AbortSignal;
  apiEndpoint?: string;
  /** Interval between async Demucs poll requests when server returns HTTP 202. Defaults to adaptive 1200ms (<15s) / 2000ms (>=15s). */
  pollIntervalMs?: number;
  /** Maximum total wait time for async Demucs polling. Default: 75000ms. */
  maxAsyncPollMs?: number;
}

export const MAX_VERCEL_BINARY_UPLOAD_BYTES = 4 * 1024 * 1024; // Strict <= 4.0 MB ceiling for Vercel 4.5 MB limit
export const DEMUCS_ASYNC_POLL_INTERVAL_MS = 2_500;
export const DEMUCS_ASYNC_POLL_MAX_MS = 75_000;
export const SPEECH_ONLY_BG_RMS_THRESHOLD = 0.015;
const STEREO_DIFF_RMS_THRESHOLD = 0.008;
const CROSSOVER_FREQ_HZ = 160;
const VAD_LOW_FREQ_HZ = 300;
const VAD_HIGH_FREQ_HZ = 3200;
const VAD_SILENCE_STOP_MS = 240; // 12 frames @ 20ms
const VAD_BASS_DOMINANT_RATIO = 1.45; // <160Hz bass outweighs 300–3200Hz speech band (pure music / speaker bass test)
const VAD_BASS_DOMINANT_MIN_RMS = 0.03;

let instrumentalTrackCache = new WeakMap<
  File,
  Partial<Record<VocalRemovalMode, InstrumentalExtractionResult>>
>();
let vocalApiDisabledBy501InSession = false;

export function resetVocalApiSessionState(): void {
  vocalApiDisabledBy501InSession = false;
}

export function clearInstrumentalTrackCache(file?: File | null): void {
  if (file) {
    instrumentalTrackCache.delete(file);
    return;
  }
  instrumentalTrackCache = new WeakMap<
    File,
    Partial<Record<VocalRemovalMode, InstrumentalExtractionResult>>
  >();
  vocalApiDisabledBy501InSession = false;
}

export function getCachedInstrumentalTrack(
  file: File | null | undefined,
  mode: VocalRemovalMode = 'auto'
): InstrumentalExtractionResult | null {
  if (!file) return null;
  const entry = instrumentalTrackCache.get(file);
  if (!entry) return null;
  if (entry[mode]) return entry[mode] ?? null;
  if (mode === 'auto' && entry.demucs) return entry.demucs;
  return null;
}

function setCachedInstrumentalTrack(
  file: File | null | undefined,
  mode: VocalRemovalMode,
  result: InstrumentalExtractionResult
): void {
  if (!file) return;
  const existing = instrumentalTrackCache.get(file) ?? {};
  existing[mode] = result;
  if (result.mode === 'demucs') {
    existing.demucs = result;
    existing.auto = result;
  }
  instrumentalTrackCache.set(file, existing);
}

function allocateCompatibleAudioBuffer(
  numChannels: number,
  frameCount: number,
  sampleRate: number
): AudioBuffer {
  const safeChannels = Math.max(1, numChannels);
  const safeLength = Math.max(1, frameCount);
  const safeSr = Math.max(8000, Math.round(sampleRate));

  if (typeof AudioBuffer === 'function') {
    try {
      return new AudioBuffer({
        numberOfChannels: safeChannels,
        length: safeLength,
        sampleRate: safeSr,
      });
    } catch {
      // Fallback below
    }
  }

  if (typeof OfflineAudioContext === 'function') {
    try {
      const ctx = new OfflineAudioContext(safeChannels, safeLength, safeSr);
      return ctx.createBuffer(safeChannels, safeLength, safeSr);
    } catch {
      // Fallback below
    }
  }

  // Pure JS AudioBuffer-compatible object for Node test environments
  const channelArrays = Array.from(
    { length: safeChannels },
    () => new Float32Array(safeLength)
  );
  return {
    sampleRate: safeSr,
    length: safeLength,
    duration: safeLength / safeSr,
    numberOfChannels: safeChannels,
    getChannelData: (ch: number) =>
      channelArrays[Math.max(0, Math.min(ch, channelArrays.length - 1))],
    copyFromChannel: (dest: Float32Array, ch: number, startInChannel = 0) => {
      const src = channelArrays[Math.max(0, Math.min(ch, channelArrays.length - 1))];
      dest.set(src.subarray(startInChannel, startInChannel + dest.length));
    },
    copyToChannel: (src: Float32Array, ch: number, startInChannel = 0) => {
      const dst = channelArrays[Math.max(0, Math.min(ch, channelArrays.length - 1))];
      dst.set(src, startInChannel);
    },
  } as unknown as AudioBuffer;
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function makeButterworthHighPassCoeffs(cutoffHz: number, sampleRate: number): BiquadCoeffs {
  const nyquist = sampleRate * 0.5;
  const freq = Math.max(10, Math.min(cutoffHz, nyquist * 0.9));
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / Math.SQRT2;
  const a0 = 1 + alpha;
  return {
    b0: (1 + cosW0) / 2 / a0,
    b1: -(1 + cosW0) / a0,
    b2: (1 + cosW0) / 2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

/**
 * Checks whether an AudioBuffer has genuine Stereo separation (`>= 2` channels and
 * RMS of `|L - R| > 0.008`). Dual-mono clips (`L === R`) or 1-channel clips return `false`.
 */
export function isTrueStereo(
  buffer: AudioBuffer,
  threshold = STEREO_DIFF_RMS_THRESHOLD
): boolean {
  if (!buffer || buffer.numberOfChannels < 2 || buffer.length === 0) {
    return false;
  }
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const length = Math.min(left.length, right.length);
  if (length === 0) return false;

  // Stride on very long files to stay under ~2ms while inspecting full files <= 200k samples
  const stride = Math.max(1, Math.floor(length / 200_000));
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < length; i += stride) {
    const diff = left[i] - right[i];
    sumSq += diff * diff;
    count++;
  }
  if (count === 0) return false;
  const rms = Math.sqrt(sumSq / count);
  return rms > threshold;
}

/**
 * Pure Smart Speech-Only detector:
 * Measures stereo-energy RMS (`0.5 * (L^2 + R^2)`) outside the given `speechMasks`
 * (expanded by a small safety margin so trailing syllables don't trigger false BGM).
 * When background energy outside speech regions is extremely low (`< 0.015`, ~-36.5 dBFS),
 * returns `true` so Auto mode can skip Demucs GPU (0đ cost) and use clean `vad_mute` directly.
 */
export function detectSpeechOnlyTrack(
  buffer: AudioBuffer,
  speechMasks: SpeechMaskRange[] = [],
  options: SpeechOnlyDetectOptions = {}
): boolean {
  if (!buffer || buffer.length === 0 || !Number.isFinite(buffer.sampleRate) || buffer.sampleRate <= 0) {
    return false;
  }

  const bgRmsThreshold =
    typeof options.bgRmsThreshold === 'number' && Number.isFinite(options.bgRmsThreshold) && options.bgRmsThreshold > 0
      ? options.bgRmsThreshold
      : SPEECH_ONLY_BG_RMS_THRESHOLD;
  const marginSec =
    typeof options.marginSec === 'number' && Number.isFinite(options.marginSec) && options.marginSec >= 0
      ? options.marginSec
      : 0.12;
  const minOutsideSec =
    typeof options.minOutsideSec === 'number' && Number.isFinite(options.minOutsideSec) && options.minOutsideSec > 0
      ? options.minOutsideSec
      : 0.3;

  const sampleRate = buffer.sampleRate;
  const length = buffer.length;
  const totalDurationSec = length / sampleRate;
  const frameDurationSec = 0.02; // 20ms analysis frames
  const frameSize = Math.max(1, Math.round(sampleRate * frameDurationSec));
  const numFrames = Math.max(1, Math.ceil(length / frameSize));

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;

  // Build sorted, merged speech intervals with safety margin
  const paddedMasks: SpeechMaskRange[] = [];
  for (const m of speechMasks) {
    if (!m || !Number.isFinite(m.start) || !Number.isFinite(m.end) || m.end <= m.start) continue;
    paddedMasks.push({
      start: Math.max(0, m.start - marginSec),
      end: Math.min(totalDurationSec, m.end + marginSec),
    });
  }
  const mergedMasks = mergeSpeechMasks(paddedMasks, 0.04);

  const frameRms = new Float32Array(numFrames);
  let outsideSumSq = 0;
  let outsideSampleCount = 0;
  let maskCursor = 0;

  for (let f = 0; f < numFrames; f++) {
    const startIdx = f * frameSize;
    const endIdx = Math.min(length, startIdx + frameSize);
    const count = endIdx - startIdx;
    if (count <= 0) continue;

    let frameEnergySum = 0;
    if (ch1) {
      for (let i = startIdx; i < endIdx; i++) {
        const l = ch0[i];
        const r = ch1[i];
        // Average stereo channel power so out-of-phase stereo music is accurately measured
        frameEnergySum += (l * l + r * r) * 0.5;
      }
    } else {
      for (let i = startIdx; i < endIdx; i++) {
        const s = ch0[i];
        frameEnergySum += s * s;
      }
    }

    frameRms[f] = Math.sqrt(frameEnergySum / count);

    if (mergedMasks.length > 0) {
      const frameCenterSec = (startIdx + count * 0.5) / sampleRate;
      while (maskCursor < mergedMasks.length && mergedMasks[maskCursor].end < frameCenterSec) {
        maskCursor++;
      }
      const inSpeech =
        maskCursor < mergedMasks.length &&
        frameCenterSec >= mergedMasks[maskCursor].start &&
        frameCenterSec <= mergedMasks[maskCursor].end;

      if (!inSpeech) {
        outsideSumSq += frameEnergySum;
        outsideSampleCount += count;
      }
    }
  }

  const minOutsideSamples = Math.round(minOutsideSec * sampleRate);
  if (mergedMasks.length > 0 && outsideSampleCount >= minOutsideSamples) {
    const outsideRms = Math.sqrt(outsideSumSq / outsideSampleCount);
    return outsideRms < bgRmsThreshold;
  }

  // Fallback when no masks were supplied or speech fills almost the entire clip:
  // inspect the 20th-percentile quiet floor across 20ms frames.
  const quietFloorRms = computePercentile(frameRms, 0.2);
  return quietFloorRms < bgRmsThreshold * 0.7;
}

/**
 * Tier 2A (Browser 0-cost Stereo Mid-Side Vocal Cancellation):
 * Splits each channel at 160Hz using a 2nd-order Butterworth crossover:
 * - Bass (< 160Hz): preserved via `(lowL + lowR) * 0.5`
 * - Mid/High (>= 160Hz): cancels center-panned vocal (`Mid`) via `(highL - highR) * 0.75`
 *   on Left and `(highR - highL) * 0.75` on Right
 * - Applies `Math.tanh` soft-clipping to prevent digital distortion.
 */
export function applyStereoMidSideVocalCancel(buffer: AudioBuffer): AudioBuffer {
  if (!buffer || buffer.numberOfChannels < 2 || buffer.length === 0) {
    return buffer;
  }

  const [outL, outR] = applyStereoMidSideVocalCancelChannels(
    buffer.getChannelData(0),
    buffer.getChannelData(1),
    buffer.sampleRate
  );
  const out = allocateCompatibleAudioBuffer(2, buffer.length, buffer.sampleRate);
  out.getChannelData(0).set(outL);
  out.getChannelData(1).set(outR);
  return out;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

function computePercentile(values: Float32Array, p: number): number {
  if (values.length === 0) return 0;
  const sorted = Float32Array.from(values).sort();
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * p)));
  return sorted[idx];
}

/**
 * Tier 2B (Speech-Band VAD Mask Expansion):
 * Filters the original audio through a lightweight IIR speech bandpass (300Hz–3200Hz)
 * alongside a <160Hz bass energy detector, computes 20ms frame RMS energy, expands each
 * Gemini speech mask outward up to `2.0s` on both ends until hitting true silence
 * (`>= 240ms` / 12 frames) or bass-dominant pure music/speaker-test frames (`<160Hz`),
 * and merges intervals separated by `< 1.1s`.
 */
export function expandSpeechMasksWithVad(
  originalBuffer: AudioBuffer,
  baseMasks: SpeechMaskRange[],
  options: VadExpandOptions = {}
): SpeechMaskRange[] {
  if (!baseMasks || baseMasks.length === 0) return [];

  const frameMs = Math.max(5, Math.min(50, options.frameMs ?? 20));
  const maxExpandSec = Math.max(0, options.maxExpandSec ?? 2.0);
  const mergeGapSec = Math.max(0, options.mergeGapSec ?? 1.1);

  const length = originalBuffer?.length ?? 0;
  const sampleRate = originalBuffer?.sampleRate ?? 0;
  if (!originalBuffer || length === 0 || sampleRate <= 0) {
    return mergeSpeechMasks(baseMasks, mergeGapSec);
  }

  const totalDurationSec = length / sampleRate;
  const frameSize = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const frameDurationSec = frameSize / sampleRate;
  const numFrames = Math.max(1, Math.ceil(length / frameSize));
  const frameSpeechRms = new Float32Array(numFrames);
  const frameBassRms = new Float32Array(numFrames);

  const numChannels = originalBuffer.numberOfChannels;
  const ch0 = originalBuffer.getChannelData(0);
  const ch1 = numChannels > 1 ? originalBuffer.getChannelData(1) : null;

  // Lightweight cascaded 2nd-order Butterworth IIR bandpass (300Hz–3200Hz) for speech
  const hp = makeButterworthHighPassCoeffs(VAD_LOW_FREQ_HZ, sampleRate);
  const lp = makeButterworthLowPassCoeffs(
    Math.min(VAD_HIGH_FREQ_HZ, sampleRate * 0.44),
    sampleRate
  );
  // Dedicated 2nd-order Butterworth low-pass (<160Hz) to detect bass-heavy music / speaker tests
  const bassLp = makeButterworthLowPassCoeffs(CROSSOVER_FREQ_HZ, sampleRate);

  let hpZ1 = 0;
  let hpZ2 = 0;
  let lpZ1 = 0;
  let lpZ2 = 0;
  let bassZ1 = 0;
  let bassZ2 = 0;

  for (let f = 0; f < numFrames; f++) {
    const startIdx = f * frameSize;
    const endIdx = Math.min(length, startIdx + frameSize);
    let speechSumSq = 0;
    let bassSumSq = 0;
    const count = endIdx - startIdx;

    for (let i = startIdx; i < endIdx; i++) {
      const mono = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];

      const yHp = hp.b0 * mono + hpZ1;
      hpZ1 = hp.b1 * mono - hp.a1 * yHp + hpZ2;
      hpZ2 = hp.b2 * mono - hp.a2 * yHp;

      const yBp = lp.b0 * yHp + lpZ1;
      lpZ1 = lp.b1 * yHp - lp.a1 * yBp + lpZ2;
      lpZ2 = lp.b2 * yHp - lp.a2 * yBp;

      const yBass = bassLp.b0 * mono + bassZ1;
      bassZ1 = bassLp.b1 * mono - bassLp.a1 * yBass + bassZ2;
      bassZ2 = bassLp.b2 * mono - bassLp.a2 * yBass;

      speechSumSq += yBp * yBp;
      bassSumSq += yBass * yBass;
    }

    frameSpeechRms[f] = count > 0 ? Math.sqrt(speechSumSq / count) : 0;
    frameBassRms[f] = count > 0 ? Math.sqrt(bassSumSq / count) : 0;
  }

  const globalNoiseFloor = computePercentile(frameSpeechRms, 0.15);
  const maxExpandFrames = Math.ceil(maxExpandSec / frameDurationSec);
  const silenceStopFrames = Math.max(1, Math.round(VAD_SILENCE_STOP_MS / frameMs)); // 12 frames @ 20ms = 240ms
  const bassMusicStopFrames = 2; // 40ms of sustained <160Hz bass-dominant music stops expansion cleanly

  const isBassDominantMusicFrame = (f: number): boolean => {
    const bass = frameBassRms[f];
    const speech = frameSpeechRms[f];
    return bass >= VAD_BASS_DOMINANT_MIN_RMS && bass > speech * VAD_BASS_DOMINANT_RATIO;
  };

  const expanded: SpeechMaskRange[] = [];

  for (const mask of baseMasks) {
    const rawStart = Math.max(0, Math.min(totalDurationSec, mask.start));
    const rawEnd = Math.max(rawStart, Math.min(totalDurationSec, mask.end));
    if (rawEnd <= rawStart) continue;

    const baseStartFrame = Math.max(
      0,
      Math.min(numFrames - 1, Math.floor(rawStart / frameDurationSec))
    );
    const baseEndFrame = Math.max(
      baseStartFrame,
      Math.min(numFrames - 1, Math.ceil(rawEnd / frameDurationSec) - 1)
    );

    // Measure peak speech energy inside mask + search margin so shifted speech still calibrates threshold
    const scanLo = Math.max(0, baseStartFrame - maxExpandFrames);
    const scanHi = Math.min(numFrames - 1, baseEndFrame + maxExpandFrames);
    let localPeakRms = 0;
    for (let f = scanLo; f <= scanHi; f++) {
      if (!isBassDominantMusicFrame(f) && frameSpeechRms[f] > localPeakRms) {
        localPeakRms = frameSpeechRms[f];
      }
    }

    const threshold =
      typeof options.silenceThreshold === 'number' && Number.isFinite(options.silenceThreshold)
        ? Math.max(0.001, options.silenceThreshold)
        : Math.max(0.012, globalNoiseFloor * 2.2, localPeakRms * 0.12);

    // Walk backward from mask start up to maxExpandSec
    let expandedStartFrame = baseStartFrame;
    let quietRun = 0;
    let bassMusicRun = 0;
    const minStartFrame = Math.max(0, baseStartFrame - maxExpandFrames);
    for (let f = baseStartFrame - 1; f >= minStartFrame; f--) {
      if (isBassDominantMusicFrame(f)) {
        bassMusicRun++;
        if (bassMusicRun >= bassMusicStopFrames) break;
        continue;
      }
      bassMusicRun = 0;

      if (frameSpeechRms[f] > threshold) {
        expandedStartFrame = f;
        quietRun = 0;
      } else {
        quietRun++;
        if (quietRun >= silenceStopFrames) break;
      }
    }

    // Walk forward from mask end up to maxExpandSec
    let expandedEndFrame = baseEndFrame;
    quietRun = 0;
    bassMusicRun = 0;
    const maxEndFrame = Math.min(numFrames - 1, baseEndFrame + maxExpandFrames);
    for (let f = baseEndFrame + 1; f <= maxEndFrame; f++) {
      if (isBassDominantMusicFrame(f)) {
        bassMusicRun++;
        if (bassMusicRun >= bassMusicStopFrames) break;
        continue;
      }
      bassMusicRun = 0;

      if (frameSpeechRms[f] > threshold) {
        expandedEndFrame = f;
        quietRun = 0;
      } else {
        quietRun++;
        if (quietRun >= silenceStopFrames) break;
      }
    }

    // Add 1-frame (20ms) edge cushion only on sides that actually expanded due to active speech
    const newStartSec =
      expandedStartFrame < baseStartFrame
        ? Math.max(0, rawStart - maxExpandSec, (expandedStartFrame - 1) * frameDurationSec)
        : rawStart;
    const newEndSec =
      expandedEndFrame > baseEndFrame
        ? Math.min(
            totalDurationSec,
            rawEnd + maxExpandSec,
            (expandedEndFrame + 2) * frameDurationSec
          )
        : rawEnd;

    expanded.push({
      start: round4(Math.min(rawStart, newStartSec)),
      end: round4(Math.max(rawEnd, newEndSec)),
    });
  }

  return mergeSpeechMasks(expanded, mergeGapSec);
}

function mergeSpeechMasks(
  intervals: SpeechMaskRange[],
  mergeGapSec: number
): SpeechMaskRange[] {
  if (intervals.length === 0) return [];
  const sorted = intervals
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .map((iv) => ({ start: round4(iv.start), end: round4(iv.end) }))
    .sort((a, b) => a.start - b.start);

  const merged: SpeechMaskRange[] = [];
  for (const iv of sorted) {
    if (merged.length === 0) {
      merged.push({ ...iv });
      continue;
    }
    const prev = merged[merged.length - 1];
    if (iv.start - prev.end < mergeGapSec) {
      prev.end = round4(Math.max(prev.end, iv.end));
    } else {
      merged.push({ ...iv });
    }
  }
  return merged;
}

function resampleChannelLinear(
  input: Float32Array,
  fromRate: number,
  toRate: number
): Float32Array {
  if (fromRate === toRate || input.length === 0) {
    return input;
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(input.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    out[i] = input[idx0] + (input[idx1] - input[idx0]) * frac;
  }
  return out;
}

function mixBufferToMono(buffer: AudioBuffer): Float32Array {
  if (buffer.numberOfChannels <= 1) {
    return buffer.getChannelData(0);
  }
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const len = Math.min(left.length, right.length);
  const mono = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    mono[i] = (left[i] + right[i]) * 0.5;
  }
  return mono;
}

function estimateWavBytes(
  sourceLength: number,
  sourceRate: number,
  targetRate: number,
  channels: number
): number {
  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.round(sourceLength / ratio));
  return 44 + outLength * channels * 2;
}

/**
 * Encodes an AudioBuffer to 16-bit PCM WAV strictly optimized to stay <= 4.0 MB
 * (safe under Vercel Serverless's 4.5 MB request body limit):
 * - Mono / Dual-Mono (`!isTrueStereo`): Mono 16000 Hz -> 12000 Hz -> 8000 Hz.
 * - True Stereo (`isTrueStereo`): Stereo 16000 Hz -> Stereo 12000 Hz -> Mono 16000 Hz -> 12000 Hz -> 8000 Hz.
 */
export function encodeBufferForVocalApi(
  buffer: AudioBuffer,
  maxBytes = MAX_VERCEL_BINARY_UPLOAD_BYTES
): ArrayBuffer {
  const srcRate = Math.max(8000, buffer.sampleRate || 44100);
  const srcLen = buffer.length;
  const stereo = isTrueStereo(buffer);

  const candidates: Array<{ channels: 1 | 2; targetRate: number }> = stereo
    ? [
        { channels: 2, targetRate: Math.min(16000, srcRate) },
        { channels: 2, targetRate: Math.min(12000, srcRate) },
        { channels: 1, targetRate: Math.min(16000, srcRate) },
        { channels: 1, targetRate: Math.min(12000, srcRate) },
        { channels: 1, targetRate: Math.min(8000, srcRate) },
      ]
    : [
        { channels: 1, targetRate: Math.min(16000, srcRate) },
        { channels: 1, targetRate: Math.min(12000, srcRate) },
        { channels: 1, targetRate: Math.min(8000, srcRate) },
      ];

  let chosen = candidates[candidates.length - 1];
  for (const cand of candidates) {
    if (estimateWavBytes(srcLen, srcRate, cand.targetRate, cand.channels) <= maxBytes) {
      chosen = cand;
      break;
    }
  }

  if (chosen.channels === 2) {
    const ch0 = resampleChannelLinear(buffer.getChannelData(0), srcRate, chosen.targetRate);
    const ch1 = resampleChannelLinear(buffer.getChannelData(1), srcRate, chosen.targetRate);
    return encodeWav16BitPcm([ch0, ch1], chosen.targetRate);
  }

  const mono = mixBufferToMono(buffer);
  const resampledMono = resampleChannelLinear(mono, srcRate, chosen.targetRate);
  return encodeWav16BitPcm([resampledMono], chosen.targetRate);
}

async function encodeBufferForVocalApiAsync(
  buffer: AudioBuffer,
  maxBytes = MAX_VERCEL_BINARY_UPLOAD_BYTES
): Promise<ArrayBuffer> {
  const srcRate = Math.max(8000, buffer.sampleRate);
  const srcLen = buffer.length;
  const stereo = isTrueStereo(buffer);

  const candidates: Array<{ channels: 1 | 2; targetRate: number }> = stereo
    ? [
        { channels: 2, targetRate: Math.min(22050, srcRate) },
        { channels: 2, targetRate: Math.min(16000, srcRate) },
        { channels: 2, targetRate: Math.min(12000, srcRate) },
        { channels: 1, targetRate: Math.min(16000, srcRate) },
        { channels: 1, targetRate: Math.min(12000, srcRate) },
        { channels: 1, targetRate: Math.min(8000, srcRate) },
      ]
    : [
        { channels: 1, targetRate: Math.min(16000, srcRate) },
        { channels: 1, targetRate: Math.min(12000, srcRate) },
        { channels: 1, targetRate: Math.min(8000, srcRate) },
      ];

  let chosen = candidates[candidates.length - 1];
  for (const cand of candidates) {
    if (estimateWavBytes(srcLen, srcRate, cand.targetRate, cand.channels) <= maxBytes) {
      chosen = cand;
      break;
    }
  }

  if (chosen.channels === 2) {
    const ch0 = resampleChannelLinear(buffer.getChannelData(0), srcRate, chosen.targetRate);
    const ch1 = resampleChannelLinear(buffer.getChannelData(1), srcRate, chosen.targetRate);
    return encodeWav16BitPcmAsync([ch0, ch1], chosen.targetRate, { transferInputs: true });
  }

  const mono = mixBufferToMono(buffer);
  const resampledMono = resampleChannelLinear(mono, srcRate, chosen.targetRate);
  return encodeWav16BitPcmAsync([resampledMono], chosen.targetRate, { transferInputs: true });
}

async function decodeReturnedInstrumentalBytes(
  bytes: Uint8Array,
  mimeType: string
): Promise<AudioBuffer> {
  const isRiffWav =
    bytes.byteLength >= 44 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46;

  if (isRiffWav) {
    const parsed = parseGeminiAudioBytes(bytes, 44100);
    const numChannels = Math.max(1, parsed.channels.length);
    const frameCount = parsed.channels[0]?.length ?? 0;
    if (frameCount > 0) {
      const audioBuffer = allocateCompatibleAudioBuffer(
        numChannels,
        frameCount,
        parsed.sampleRate
      );
      for (let ch = 0; ch < numChannels; ch++) {
        audioBuffer.getChannelData(ch).set(parsed.channels[ch]);
      }
      return audioBuffer;
    }
  }

  // Fallback to browser Web Audio decodeAudioData for MP3/FLAC/OGG Demucs outputs
  if (typeof window !== 'undefined') {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      try {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return await ctx.decodeAudioData(copy.buffer);
      } finally {
        await ctx.close().catch(() => {});
      }
    }
  }

  throw new Error(`Không thể giải mã tệp instrumental (${mimeType || 'unknown'}).`);
}

export const DEMUCS_MP3_PRIMING_EXCESS_THRESHOLD_SEC = 0.015;
export const DEMUCS_MP3_MAX_PRIMING_TRIM_SEC = 0.045;
const DEMUCS_PRIMING_SILENCE_AMP = 0.01;

/**
 * Compensates for MP3 encoder priming delay (~25–45ms of leading silence) added when
 * Replicate Demucs encodes its `no_vocals` stem as MP3.
 * Only trims leading samples strictly below `0.01` amplitude and never exceeds
 * `min(0.045s, demucsBuffer.duration - targetDurationSec)` so real audio transients
 * at t=0 are never clipped.
 */
export function trimDemucsMp3PrimingDelay(
  demucsBuffer: AudioBuffer,
  targetDurationSec: number
): AudioBuffer {
  if (
    !demucsBuffer ||
    demucsBuffer.length <= 1 ||
    !Number.isFinite(demucsBuffer.sampleRate) ||
    demucsBuffer.sampleRate <= 0 ||
    !Number.isFinite(targetDurationSec) ||
    targetDurationSec <= 0
  ) {
    return demucsBuffer;
  }

  const excessSec = demucsBuffer.duration - targetDurationSec;
  if (excessSec <= DEMUCS_MP3_PRIMING_EXCESS_THRESHOLD_SEC) {
    return demucsBuffer;
  }

  const maxTrimSec = Math.min(DEMUCS_MP3_MAX_PRIMING_TRIM_SEC, excessSec);
  const maxTrimSamples = Math.min(
    demucsBuffer.length - 1,
    Math.round(maxTrimSec * demucsBuffer.sampleRate)
  );
  if (maxTrimSamples <= 0) {
    return demucsBuffer;
  }

  const numChannels = Math.max(1, demucsBuffer.numberOfChannels);
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(demucsBuffer.getChannelData(ch));
  }

  // Stop trimming immediately if any channel reaches audible signal (> 0.01)
  let trimSamples = maxTrimSamples;
  for (let i = 0; i < maxTrimSamples; i++) {
    let loud = false;
    for (let ch = 0; ch < numChannels; ch++) {
      if (Math.abs(channels[ch][i]) > DEMUCS_PRIMING_SILENCE_AMP) {
        loud = true;
        break;
      }
    }
    if (loud) {
      trimSamples = i;
      break;
    }
  }

  if (trimSamples <= 0) {
    return demucsBuffer;
  }

  const outLength = demucsBuffer.length - trimSamples;
  if (outLength <= 0) {
    return demucsBuffer;
  }

  const aligned = allocateCompatibleAudioBuffer(
    numChannels,
    outLength,
    demucsBuffer.sampleRate
  );
  for (let ch = 0; ch < numChannels; ch++) {
    aligned.getChannelData(ch).set(channels[ch].subarray(trimSamples));
  }
  return aligned;
}

async function readServerErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { error?: unknown; code?: unknown };
      if (typeof parsed?.error === 'string' && parsed.error.trim()) {
        return `HTTP ${res.status}: ${parsed.error.trim().slice(0, 280)}`;
      }
      if (typeof parsed?.code === 'string' && parsed.code.trim()) {
        return `HTTP ${res.status}: ${parsed.code.trim()}`;
      }
    } catch {
      // Non-JSON error body (e.g. Vercel HTML/plain error)
    }
    return `HTTP ${res.status}: ${text.replace(/\s+/g, ' ').trim().slice(0, 280)}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/**
 * Extracts a vocal-free instrumental track using the 2-tier automatic architecture:
 * - Cache hit (WeakMap<File>): instant 0ms return on re-mixes.
 * - Tier 1: AI Demucs via `POST /api/remove-vocals` (raw binary `audio/wav` <= 4.0 MB).
 * - Tier 2: Browser zero-cost Stereo Mid-Side Cancellation (`stereo_cancel`) for True Stereo
 *           or Speech-Band VAD Mute (`vad_mute`) for Mono clips, preserving `fallbackReason` for Admin diagnostics.
 */
export function isTrustedDemucsDeliveryUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'replicate.delivery' || host.endsWith('.replicate.delivery');
  } catch {
    return false;
  }
}

export async function extractInstrumentalTrack(
  file: File | null,
  originalBuffer: AudioBuffer,
  options: ExtractInstrumentalOptions = {}
): Promise<InstrumentalExtractionResult> {
  const effectiveMode: VocalRemovalMode =
    options.vocalRemovalMode ?? (options.preferAiDemucs === false ? 'browser' : 'auto');

  if (file) {
    const cached = getCachedInstrumentalTrack(file, effectiveMode);
    if (cached) {
      return cached;
    }
  }

  const preferAiDemucs = effectiveMode !== 'browser' && options.preferAiDemucs !== false;
  const apiExplicitlyDisabled = options.hasVocalRemovalApi === false;
  const endpoint = options.apiEndpoint ?? '/api/remove-vocals';

  // Smart Speech-Only Skip (only in 'auto' mode):
  // If audio outside speech masks has ultra-low background energy (pure speech, no music),
  // bypass Replicate Demucs completely (0 GPU cost) and use clean VAD mute directly.
  if (effectiveMode === 'auto' && detectSpeechOnlyTrack(originalBuffer, options.speechMasks)) {
    const speechOnlyResult: InstrumentalExtractionResult = {
      buffer: originalBuffer,
      mode: 'vad_mute',
      speechOnlySkipped: true,
      fallbackReason:
        'Phát hiện video thuần giọng nói (không có nhạc nền) — tự động bỏ qua AI Demucs (tiết kiệm 100% GPU) và dùng lọc VAD sạch.',
    };
    setCachedInstrumentalTrack(file, effectiveMode, speechOnlyResult);
    return speechOnlyResult;
  }

  let fallbackReason: string | undefined;
  let demucsRateLimited = false;

  if (!preferAiDemucs) {
    fallbackReason =
      effectiveMode === 'browser'
        ? 'Đang chọn chế độ Nhanh trình duyệt (bỏ qua GPU AI Demucs).'
        : 'Tách giọng AI Demucs đang tắt theo tùy chọn.';
  } else if (apiExplicitlyDisabled) {
    fallbackReason = 'Máy chủ báo chưa cấu hình REPLICATE_API_TOKEN (/api/health).';
  } else if (vocalApiDisabledBy501InSession) {
    fallbackReason =
      'HTTP 501: REPLICATE_API_TOKEN chưa được cấu hình trên máy chủ (đã bỏ qua trong phiên).';
  } else if (typeof fetch === 'function') {
    // Tier 1: Server-side AI Vocal Separation (Demucs) via raw binary audio/wav (encoded in DSP Worker)
    try {
      const wavArrayBuffer = await encodeBufferForVocalApiAsync(
        originalBuffer,
        MAX_VERCEL_BINARY_UPLOAD_BYTES
      );
      if (wavArrayBuffer.byteLength <= MAX_VERCEL_BINARY_UPLOAD_BYTES) {
        const requestHeaders: Record<string, string> = {
          'Content-Type': 'audio/wav',
          Accept: 'audio/mpeg, application/json',
        };
        if (
          typeof originalBuffer.duration === 'number' &&
          Number.isFinite(originalBuffer.duration) &&
          originalBuffer.duration > 0
        ) {
          requestHeaders['X-Audio-Duration-Sec'] = String(
            Math.round(originalBuffer.duration * 10) / 10
          );
        }
        const supabase = getSupabaseClient();
        if (supabase) {
          try {
            const { data } = await supabase.auth.getSession();
            const accessToken = data?.session?.access_token?.trim();
            if (accessToken) {
              requestHeaders['Authorization'] = `Bearer ${accessToken}`;
            }
          } catch {
            // Proceed without Bearer header so server rejects cleanly with 401
          }
          try {
            const sessionToken = getStoredSessionToken();
            if (sessionToken) {
              requestHeaders['x-session-token'] = sessionToken;
            }
          } catch {
            // Ignore restricted storage errors
          }
        } else {
          requestHeaders['x-local-demo-user'] = '1';
        }

        const waitWithAbort = (ms: number, signal?: AbortSignal): Promise<void> =>
          new Promise((resolve, reject) => {
            if (signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            const timer = setTimeout(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            }, ms);
            const onAbort = () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            };
            signal?.addEventListener('abort', onAbort, { once: true });
          });

        const decodeDemucsHttpResponse = async (
          httpRes: Response
        ): Promise<
          | { kind: 'done'; result: InstrumentalExtractionResult }
          | { kind: 'pending'; predictionId: string; pollToken: string }
          | { kind: 'error'; reason: string }
        > => {
          const resContentType = (httpRes.headers.get('content-type') || '').toLowerCase();
          if (httpRes.status !== 202 && resContentType.startsWith('audio/')) {
            const binaryArrayBuf = await httpRes.arrayBuffer();
            if (binaryArrayBuf.byteLength > 0) {
              const rawNoVocalsBuffer = await decodeReturnedInstrumentalBytes(
                new Uint8Array(binaryArrayBuf),
                resContentType.split(';')[0].trim() || 'audio/mpeg'
              );
              const noVocalsBuffer = trimDemucsMp3PrimingDelay(
                rawNoVocalsBuffer,
                originalBuffer.duration
              );
              return {
                kind: 'done',
                result: {
                  buffer: noVocalsBuffer,
                  mode: 'demucs',
                },
              };
            }
            return { kind: 'error', reason: 'Phản hồi âm thanh nhị phân Demucs rỗng.' };
          }

          const payload = (await httpRes.json()) as {
            ok?: boolean;
            status?: string;
            predictionId?: string;
            pollToken?: string;
            audioBase64?: string;
            audioUrl?: string;
            mimeType?: string;
            error?: string;
          };

          if (httpRes.status === 202 || payload?.status === 'processing') {
            const pollToken =
              typeof payload?.pollToken === 'string' ? payload.pollToken.trim() : '';
            const predictionId =
              typeof payload?.predictionId === 'string' ? payload.predictionId.trim() : '';
            if (pollToken || predictionId) {
              return { kind: 'pending', predictionId, pollToken };
            }
          }

          if (payload?.ok && typeof payload.audioUrl === 'string' && payload.audioUrl.trim()) {
            const directUrl = payload.audioUrl.trim();
            if (!isTrustedDemucsDeliveryUrl(directUrl)) {
              return {
                kind: 'error',
                reason:
                  'Đường dẫn tải tệp nhạc nền Demucs không thuộc tên miền Replicate hợp lệ.',
              };
            }
            const directRes = await fetch(directUrl, {
              method: 'GET',
              signal: options.signal,
            });
            if (!directRes.ok) {
              return {
                kind: 'error',
                reason: `Không thể tải tệp nhạc nền Demucs trực tiếp (HTTP ${directRes.status}).`,
              };
            }
            const directBuf = await directRes.arrayBuffer();
            if (directBuf.byteLength === 0) {
              return { kind: 'error', reason: 'Tệp nhạc nền tải từ Replicate Delivery rỗng.' };
            }
            const directMime =
              payload.mimeType ||
              (directRes.headers.get('content-type') || '').split(';')[0].trim() ||
              'audio/mpeg';
            const rawNoVocalsBuffer = await decodeReturnedInstrumentalBytes(
              new Uint8Array(directBuf),
              directMime
            );
            const noVocalsBuffer = trimDemucsMp3PrimingDelay(
              rawNoVocalsBuffer,
              originalBuffer.duration
            );
            return {
              kind: 'done',
              result: {
                buffer: noVocalsBuffer,
                mode: 'demucs',
              },
            };
          }

          if (payload?.ok && typeof payload.audioBase64 === 'string' && payload.audioBase64) {
            const bytes = base64ToUint8Array(payload.audioBase64);
            const rawNoVocalsBuffer = await decodeReturnedInstrumentalBytes(
              bytes,
              payload.mimeType || 'audio/mpeg'
            );
            const noVocalsBuffer = trimDemucsMp3PrimingDelay(
              rawNoVocalsBuffer,
              originalBuffer.duration
            );
            return {
              kind: 'done',
              result: {
                buffer: noVocalsBuffer,
                mode: 'demucs',
              },
            };
          }

          return {
            kind: 'error',
            reason:
              typeof payload?.error === 'string' && payload.error.trim()
                ? payload.error.trim()
                : 'Phản hồi Demucs thiếu dữ liệu âm thanh no_vocals.',
          };
        };

        const res = await fetch(endpoint, {
          method: 'POST',
          headers: requestHeaders,
          body: wavArrayBuffer,
          signal: options.signal,
        });

        if (res.ok || res.status === 202) {
          let outcome = await decodeDemucsHttpResponse(res);

          if (outcome.kind === 'pending') {
            if (!outcome.pollToken) {
              outcome = {
                kind: 'error',
                reason: 'Phản hồi Demucs thiếu mã xác thực theo dõi tiến trình (pollToken).',
              };
            } else {
              const explicitPollIntervalMs =
                typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs)
                  ? Math.max(10, options.pollIntervalMs)
                  : null;
              const maxAsyncPollMs = Math.max(
                explicitPollIntervalMs ?? 1_200,
                options.maxAsyncPollMs ?? DEMUCS_ASYNC_POLL_MAX_MS
              );
              const pollStartedAt = Date.now();
              const pollHeaders: Record<string, string> = {
                Accept: 'audio/mpeg, application/json',
              };
              if (requestHeaders['Authorization']) {
                pollHeaders['Authorization'] = requestHeaders['Authorization'];
              }
              if (requestHeaders['x-session-token']) {
                pollHeaders['x-session-token'] = requestHeaders['x-session-token'];
              }
              if (requestHeaders['x-local-demo-user']) {
                pollHeaders['x-local-demo-user'] = requestHeaders['x-local-demo-user'];
              }

              const pollSeparator = endpoint.includes('?') ? '&' : '?';
              let activePollToken = outcome.pollToken;

              while (outcome.kind === 'pending') {
                const elapsedMs = Date.now() - pollStartedAt;
                if (elapsedMs >= maxAsyncPollMs) {
                  outcome = {
                    kind: 'error',
                    reason: `Tách giọng AI Demucs vượt quá thời gian chờ (${Math.round(maxAsyncPollMs / 1000)} giây).`,
                  };
                  break;
                }
                const currentPollIntervalMs =
                  explicitPollIntervalMs !== null
                    ? explicitPollIntervalMs
                    : elapsedMs < 15_000
                      ? 1_200
                      : 2_000;
                await waitWithAbort(currentPollIntervalMs, options.signal);
                const pollUrl = `${endpoint}${pollSeparator}token=${encodeURIComponent(activePollToken)}`;
                const pollRes = await fetch(pollUrl, {
                  method: 'GET',
                  headers: pollHeaders,
                  signal: options.signal,
                });
                if (!pollRes.ok && pollRes.status !== 202) {
                  const detail = await readServerErrorDetail(pollRes);
                  outcome = { kind: 'error', reason: detail };
                  break;
                }
                outcome = await decodeDemucsHttpResponse(pollRes);
                if (outcome.kind === 'pending' && outcome.pollToken) {
                  activePollToken = outcome.pollToken;
                }
              }
            }
          }

          if (outcome.kind === 'done') {
            setCachedInstrumentalTrack(file, effectiveMode, outcome.result);
            return outcome.result;
          }
          fallbackReason = outcome.reason;
        } else {
          const detail = await readServerErrorDetail(res);
          if (res.status === 429) {
            demucsRateLimited = true;
            fallbackReason =
              'Đã dùng hết lượt tách giọng AI Demucs hôm nay — hệ thống tự động chuyển sang chế độ Nhanh trình duyệt để xử lý mượt mà.';
          } else {
            fallbackReason = detail;
          }
          if (res.status === 501) {
            vocalApiDisabledBy501InSession = true;
          }
          addDiagnosticLog({
            level: res.status === 429 ? 'info' : 'warn',
            category: 'media',
            message:
              res.status === 429
                ? `Đã chạm hạn mức AI Demucs trong ngày (${detail}) — tự động chuyển sang chế độ Nhanh trình duyệt (VAD + Stereo).`
                : res.status === 501 || res.status === 404
                  ? `API tách giọng AI Demucs chưa kích hoạt (${detail}) — tự động chuyển sang Tầng 2 (Lọc thoại trình duyệt VAD + Stereo).`
                  : `Tách giọng AI Demucs gặp lỗi (${detail}) — tự động chuyển sang Tầng 2 (Lọc thoại trình duyệt VAD + Stereo).`,
          });
        }
      } else {
        const sizeMb = (wavArrayBuffer.byteLength / (1024 * 1024)).toFixed(2);
        fallbackReason = `Âm thanh sau nén (${sizeMb} MB) vẫn vượt trần 4.0 MB của Vercel Serverless — chuyển sang Tầng 2.`;
        addDiagnosticLog({
          level: 'warn',
          category: 'media',
          message: fallbackReason,
        });
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      fallbackReason = `Không kết nối được /api/remove-vocals: ${errMsg}`;
      addDiagnosticLog({
        level: 'warn',
        category: 'media',
        message:
          'Không kết nối được API tách giọng AI Demucs — tự động chuyển sang Tầng 2 (Lọc thoại trình duyệt VAD + Stereo).',
        detail: errMsg,
      });
    }
  } else {
    fallbackReason = 'Môi trường không hỗ trợ fetch cho API Demucs.';
  }

  // Tier 2: Browser Zero-Cost Fallback (Stereo Mid-Side Cancellation or Speech-Band VAD Mute)
  let fallbackResult: InstrumentalExtractionResult;
  if (isTrueStereo(originalBuffer)) {
    const cancelledBuffer = await applyStereoMidSideVocalCancelAsync(originalBuffer);
    fallbackResult = {
      buffer: cancelledBuffer,
      mode: 'stereo_cancel',
      fallbackReason,
      ...(demucsRateLimited ? { demucsRateLimited: true } : {}),
    };
  } else {
    fallbackResult = {
      buffer: originalBuffer,
      mode: 'vad_mute',
      fallbackReason,
      ...(demucsRateLimited ? { demucsRateLimited: true } : {}),
    };
  }

  setCachedInstrumentalTrack(file, effectiveMode, fallbackResult);
  return fallbackResult;
}
