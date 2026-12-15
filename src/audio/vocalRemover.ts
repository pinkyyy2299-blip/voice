/**
 * 2-Tier Automatic Vocal Separation & Speech-Band VAD Module:
 * - Tier 1: Server-side AI Vocal Separation via Demucs (/api/remove-vocals)
 * - Tier 2: Zero-cost Browser Stereo Mid-Side Vocal Cancellation (<160Hz bass preserved,
 *           >=160Hz center vocal cancelled with tanh soft-clipping) + Speech-Band VAD (300–3200Hz).
 */

import {
  base64ToUint8Array,
  encodeWav16BitPcm,
  parseGeminiAudioBytes,
} from './wavEncoder';
import { addDiagnosticLog } from '../utils/diagnosticsLog';

export type InstrumentalMode = 'demucs' | 'stereo_cancel' | 'vad_mute';

export interface InstrumentalExtractionResult {
  buffer: AudioBuffer;
  mode: InstrumentalMode;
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

export interface ExtractInstrumentalOptions {
  preferAiDemucs?: boolean;
  hasVocalRemovalApi?: boolean;
  signal?: AbortSignal;
  apiEndpoint?: string;
}

const MAX_RAW_WAV_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB threshold before downsampling to 22050Hz
const MAX_SERVER_UPLOAD_BYTES = 19 * 1024 * 1024; // Keep under 20 MB server cap
const DEMUCS_DOWNSAMPLE_RATE = 22050;
const STEREO_DIFF_RMS_THRESHOLD = 0.008;
const CROSSOVER_FREQ_HZ = 160;
const VAD_LOW_FREQ_HZ = 300;
const VAD_HIGH_FREQ_HZ = 3200;

let instrumentalTrackCache = new WeakMap<File, InstrumentalExtractionResult>();

export function clearInstrumentalTrackCache(file?: File | null): void {
  if (file) {
    instrumentalTrackCache.delete(file);
    return;
  }
  instrumentalTrackCache = new WeakMap<File, InstrumentalExtractionResult>();
}

export function getCachedInstrumentalTrack(
  file: File | null | undefined
): InstrumentalExtractionResult | null {
  if (!file) return null;
  return instrumentalTrackCache.get(file) ?? null;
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

function makeButterworthLowPassCoeffs(cutoffHz: number, sampleRate: number): BiquadCoeffs {
  const nyquist = sampleRate * 0.5;
  const freq = Math.max(10, Math.min(cutoffHz, nyquist * 0.9));
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / Math.SQRT2; // Butterworth Q = 1/sqrt(2)
  const a0 = 1 + alpha;
  return {
    b0: (1 - cosW0) / 2 / a0,
    b1: (1 - cosW0) / a0,
    b2: (1 - cosW0) / 2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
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

  const length = buffer.length;
  const sampleRate = buffer.sampleRate;
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);

  const out = allocateCompatibleAudioBuffer(2, length, sampleRate);
  const outL = out.getChannelData(0);
  const outR = out.getChannelData(1);

  const lp = makeButterworthLowPassCoeffs(CROSSOVER_FREQ_HZ, sampleRate);

  // Direct Form II Transposed biquad state for Left & Right 160Hz LPF
  let z1L = 0;
  let z2L = 0;
  let z1R = 0;
  let z2R = 0;

  for (let i = 0; i < length; i++) {
    const xL = left[i];
    const xR = right[i];

    const lowL = lp.b0 * xL + z1L;
    z1L = lp.b1 * xL - lp.a1 * lowL + z2L;
    z2L = lp.b2 * xL - lp.a2 * lowL;

    const lowR = lp.b0 * xR + z1R;
    z1R = lp.b1 * xR - lp.a1 * lowR + z2R;
    z2R = lp.b2 * xR - lp.a2 * lowR;

    const highL = xL - lowL;
    const highR = xR - lowR;

    const bass = (lowL + lowR) * 0.5;
    const sideL = (highL - highR) * 0.75;
    const sideR = (highR - highL) * 0.75;

    outL[i] = Math.tanh(bass + sideL);
    outR[i] = Math.tanh(bass + sideR);
  }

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
 * Filters the original audio through a lightweight IIR bandpass (300Hz–3200Hz),
 * computes 20ms frame RMS energy, expands each Gemini speech mask outward up to
 * `0.45s` on both ends until speech energy drops below the silence threshold,
 * and merges intervals separated by `< 0.45s`.
 */
export function expandSpeechMasksWithVad(
  originalBuffer: AudioBuffer,
  baseMasks: SpeechMaskRange[],
  options: VadExpandOptions = {}
): SpeechMaskRange[] {
  if (!baseMasks || baseMasks.length === 0) return [];

  const frameMs = Math.max(5, Math.min(50, options.frameMs ?? 20));
  const maxExpandSec = Math.max(0, options.maxExpandSec ?? 0.45);
  const mergeGapSec = Math.max(0, options.mergeGapSec ?? 0.45);

  const length = originalBuffer?.length ?? 0;
  const sampleRate = originalBuffer?.sampleRate ?? 0;
  if (!originalBuffer || length === 0 || sampleRate <= 0) {
    return mergeSpeechMasks(baseMasks, mergeGapSec);
  }

  const totalDurationSec = length / sampleRate;
  const frameSize = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const frameDurationSec = frameSize / sampleRate;
  const numFrames = Math.max(1, Math.ceil(length / frameSize));
  const frameRms = new Float32Array(numFrames);

  const numChannels = originalBuffer.numberOfChannels;
  const ch0 = originalBuffer.getChannelData(0);
  const ch1 = numChannels > 1 ? originalBuffer.getChannelData(1) : null;

  // Lightweight cascaded 2nd-order Butterworth IIR bandpass (300Hz–3200Hz)
  const hp = makeButterworthHighPassCoeffs(VAD_LOW_FREQ_HZ, sampleRate);
  const lp = makeButterworthLowPassCoeffs(
    Math.min(VAD_HIGH_FREQ_HZ, sampleRate * 0.44),
    sampleRate
  );

  let hpZ1 = 0;
  let hpZ2 = 0;
  let lpZ1 = 0;
  let lpZ2 = 0;

  for (let f = 0; f < numFrames; f++) {
    const startIdx = f * frameSize;
    const endIdx = Math.min(length, startIdx + frameSize);
    let sumSq = 0;
    const count = endIdx - startIdx;

    for (let i = startIdx; i < endIdx; i++) {
      const mono = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];

      const yHp = hp.b0 * mono + hpZ1;
      hpZ1 = hp.b1 * mono - hp.a1 * yHp + hpZ2;
      hpZ2 = hp.b2 * mono - hp.a2 * yHp;

      const yBp = lp.b0 * yHp + lpZ1;
      lpZ1 = lp.b1 * yHp - lp.a1 * yBp + lpZ2;
      lpZ2 = lp.b2 * yHp - lp.a2 * yBp;

      sumSq += yBp * yBp;
    }

    frameRms[f] = count > 0 ? Math.sqrt(sumSq / count) : 0;
  }

  const globalNoiseFloor = computePercentile(frameRms, 0.15);
  const maxExpandFrames = Math.ceil(maxExpandSec / frameDurationSec);
  const maxQuietGapFrames = 2; // Bridge brief 40ms plosive pauses without including silence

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
      if (frameRms[f] > localPeakRms) localPeakRms = frameRms[f];
    }

    const threshold =
      typeof options.silenceThreshold === 'number' && Number.isFinite(options.silenceThreshold)
        ? Math.max(0.001, options.silenceThreshold)
        : Math.max(0.012, globalNoiseFloor * 2.2, localPeakRms * 0.12);

    // Walk backward from mask start up to maxExpandSec
    let expandedStartFrame = baseStartFrame;
    let quietRun = 0;
    const minStartFrame = Math.max(0, baseStartFrame - maxExpandFrames);
    for (let f = baseStartFrame - 1; f >= minStartFrame; f--) {
      if (frameRms[f] > threshold) {
        expandedStartFrame = f;
        quietRun = 0;
      } else {
        quietRun++;
        if (quietRun > maxQuietGapFrames) break;
      }
    }

    // Walk forward from mask end up to maxExpandSec
    let expandedEndFrame = baseEndFrame;
    quietRun = 0;
    const maxEndFrame = Math.min(numFrames - 1, baseEndFrame + maxExpandFrames);
    for (let f = baseEndFrame + 1; f <= maxEndFrame; f++) {
      if (frameRms[f] > threshold) {
        expandedEndFrame = f;
        quietRun = 0;
      } else {
        quietRun++;
        if (quietRun > maxQuietGapFrames) break;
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

function encodeBufferForVocalApi(buffer: AudioBuffer): ArrayBuffer {
  const numChannels = Math.min(2, Math.max(1, buffer.numberOfChannels));
  const estimatedRawBytes = 44 + buffer.length * numChannels * 2;
  const shouldDownsample =
    estimatedRawBytes > MAX_RAW_WAV_UPLOAD_BYTES && buffer.sampleRate > DEMUCS_DOWNSAMPLE_RATE;

  const targetRate = shouldDownsample ? DEMUCS_DOWNSAMPLE_RATE : buffer.sampleRate;
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    const raw = buffer.getChannelData(ch);
    channels.push(
      shouldDownsample ? resampleChannelLinear(raw, buffer.sampleRate, targetRate) : raw
    );
  }
  return encodeWav16BitPcm(channels, targetRate);
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof btoa !== 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    let binary = '';
    for (let j = 0; j < slice.length; j++) {
      binary += String.fromCharCode(slice[j]);
    }
    parts.push(binary);
  }
  return btoa(parts.join(''));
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

/**
 * Extracts a vocal-free instrumental track using the 2-tier automatic architecture:
 * - Cache hit (WeakMap<File>): instant 0ms return on re-mixes.
 * - Tier 1: AI Demucs via `POST /api/remove-vocals` when configured on the server.
 * - Tier 2: Browser zero-cost Stereo Mid-Side Cancellation (`stereo_cancel`) for True Stereo
 *           or Speech-Band VAD Mute (`vad_mute`) for Mono clips.
 */
export async function extractInstrumentalTrack(
  file: File | null,
  originalBuffer: AudioBuffer,
  options: ExtractInstrumentalOptions = {}
): Promise<InstrumentalExtractionResult> {
  if (file) {
    const cached = instrumentalTrackCache.get(file);
    if (cached) {
      return cached;
    }
  }

  const preferAiDemucs = options.preferAiDemucs !== false;
  const apiLikelyConfigured = options.hasVocalRemovalApi !== false;
  const endpoint = options.apiEndpoint ?? '/api/remove-vocals';

  // Tier 1: Server-side AI Vocal Separation (Demucs)
  if (preferAiDemucs && apiLikelyConfigured && typeof fetch === 'function') {
    try {
      const wavArrayBuffer = encodeBufferForVocalApi(originalBuffer);
      if (wavArrayBuffer.byteLength <= MAX_SERVER_UPLOAD_BYTES) {
        const audioBase64 = uint8ArrayToBase64(new Uint8Array(wavArrayBuffer));
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audioBase64,
            mimeType: 'audio/wav',
          }),
          signal: options.signal,
        });

        if (res.ok) {
          const payload = (await res.json()) as {
            ok?: boolean;
            audioBase64?: string;
            mimeType?: string;
          };
          if (payload?.ok && typeof payload.audioBase64 === 'string' && payload.audioBase64) {
            const bytes = base64ToUint8Array(payload.audioBase64);
            const noVocalsBuffer = await decodeReturnedInstrumentalBytes(
              bytes,
              payload.mimeType || 'audio/wav'
            );
            const result: InstrumentalExtractionResult = {
              buffer: noVocalsBuffer,
              mode: 'demucs',
            };
            if (file) {
              instrumentalTrackCache.set(file, result);
            }
            return result;
          }
        } else if (res.status === 501 || res.status === 404) {
          addDiagnosticLog({
            level: 'warn',
            category: 'media',
            message:
              'API tách giọng AI Demucs chưa kích hoạt (HTTP ' +
              res.status +
              ') — tự động chuyển sang Tầng 2 (Lọc thoại trình duyệt VAD + Stereo).',
          });
        } else {
          addDiagnosticLog({
            level: 'warn',
            category: 'media',
            message:
              'Tách giọng AI Demucs tạm lỗi (HTTP ' +
              res.status +
              ') — tự động chuyển sang Tầng 2 (Lọc thoại trình duyệt VAD + Stereo).',
          });
        }
      } else {
        addDiagnosticLog({
          level: 'warn',
          category: 'media',
          message:
            'Âm thanh video vượt ngưỡng 19MB cho AI Demucs — tự động chuyển sang Tầng 2 (Lọc thoại trình duyệt VAD + Stereo).',
        });
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      addDiagnosticLog({
        level: 'warn',
        category: 'media',
        message:
          'Không kết nối được API tách giọng AI Demucs — tự động chuyển sang Tầng 2 (Lọc thoại trình duyệt VAD + Stereo).',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Tier 2: Browser Zero-Cost Fallback (Stereo Mid-Side Cancellation or Speech-Band VAD Mute)
  let fallbackResult: InstrumentalExtractionResult;
  if (isTrueStereo(originalBuffer)) {
    const cancelledBuffer = applyStereoMidSideVocalCancel(originalBuffer);
    fallbackResult = {
      buffer: cancelledBuffer,
      mode: 'stereo_cancel',
    };
  } else {
    fallbackResult = {
      buffer: originalBuffer,
      mode: 'vad_mute',
    };
  }

  if (file) {
    instrumentalTrackCache.set(file, fallbackResult);
  }
  return fallbackResult;
}
