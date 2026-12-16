/**
 * Pure TypeScript WSOLA (Waveform Similarity Overlap-Add) Pitch-Preserving Time-Stretcher.
 *
 * Compresses or expands speech AudioBuffer duration (0.85x .. 1.45x) while preserving
 * 100% of the speaker's original vocal pitch and timbre — completely eliminating the
 * chipmunk / high-pitch distortion caused by raw `AudioBufferSourceNode.playbackRate`.
 *
 * Speech-tuned parameters:
 * - Hann analysis/synthesis window: 28ms
 * - Synthesis hop (50% overlap): 14ms
 * - Waveform similarity search radius: +/- 8ms around target analysis offset
 * - Phase-locked across all channels (Mono & Stereo) using a mono reference correlation.
 */

export const TIME_STRETCH_MIN_RATE = 0.85;
export const TIME_STRETCH_MAX_RATE = 1.45;
export const TIME_STRETCH_PASSTHROUGH_EPSILON = 0.02;

const WSOLA_WINDOW_MS = 28;
const WSOLA_SEARCH_RADIUS_MS = 8;

function allocateOutputAudioBuffer(
  numChannels: number,
  length: number,
  sampleRate: number
): AudioBuffer {
  const safeChannels = Math.max(1, numChannels);
  const safeLength = Math.max(1, Math.floor(length));

  if (typeof AudioBuffer === 'function') {
    try {
      return new AudioBuffer({
        numberOfChannels: safeChannels,
        length: safeLength,
        sampleRate,
      });
    } catch {
      // Fall through to OfflineAudioContext or pure fallback
    }
  }
  if (typeof OfflineAudioContext === 'function') {
    const ctx = new OfflineAudioContext(safeChannels, safeLength, sampleRate);
    return ctx.createBuffer(safeChannels, safeLength, sampleRate);
  }

  const channelArrays = Array.from(
    { length: safeChannels },
    () => new Float32Array(safeLength)
  );
  return {
    sampleRate,
    length: safeLength,
    duration: safeLength / sampleRate,
    numberOfChannels: safeChannels,
    getChannelData: (ch: number) => channelArrays[ch],
    copyFromChannel: (dest: Float32Array, ch: number, startInChannel = 0) => {
      dest.set(channelArrays[ch].subarray(startInChannel, startInChannel + dest.length));
    },
    copyToChannel: (src: Float32Array, ch: number, startInChannel = 0) => {
      channelArrays[ch].set(src, startInChannel);
    },
  } as unknown as AudioBuffer;
}

function buildPeriodicHannWindow(winSize: number): Float32Array {
  const win = new Float32Array(winSize);
  const scale = (2 * Math.PI) / winSize;
  for (let i = 0; i < winSize; i++) {
    win[i] = 0.5 * (1 - Math.cos(scale * i));
  }
  return win;
}

/**
 * Finds the offset `candPos` within `[minPos, maxPos]` whose signal best matches the
 * natural continuation `naturalPos` of the previously synthesized WSOLA frame using
 * two-stage (coarse stride-4 -> fine ±4 sample) normalized cross-correlation.
 */
function findBestWsolaOffset(
  monoRef: Float32Array,
  naturalPos: number,
  targetPos: number,
  searchRadius: number,
  corrLen: number,
  maxStartPos: number
): number {
  const clampedTarget = Math.max(0, Math.min(maxStartPos, targetPos));
  if (naturalPos < 0 || naturalPos + corrLen > monoRef.length) {
    return clampedTarget;
  }

  // Compute reference template energy over [naturalPos, naturalPos + corrLen)
  let natEnergy = 0;
  for (let i = 0; i < corrLen; i += 2) {
    const v = monoRef[naturalPos + i];
    natEnergy += v * v;
  }
  // In pure silence regions, skip search and lock straight to targetPos
  if (natEnergy < 1e-8) {
    return clampedTarget;
  }

  const searchLo = Math.max(0, clampedTarget - searchRadius);
  const searchHi = Math.min(maxStartPos, clampedTarget + searchRadius);
  if (searchHi <= searchLo) {
    return clampedTarget;
  }

  const scoreCandidate = (candPos: number, step: number): number => {
    let dot = 0;
    let candEnergy = 0;
    for (let i = 0; i < corrLen; i += step) {
      const a = monoRef[naturalPos + i];
      const b = monoRef[candPos + i];
      dot += a * b;
      candEnergy += b * b;
    }
    if (candEnergy < 1e-10) return -1;
    // Normalized cross-correlation in [-1, 1]
    return dot / Math.sqrt(candEnergy);
  };

  // Stage 1: Coarse scan (stride 4) across full +/-8ms window
  let bestCoarsePos = clampedTarget;
  let bestCoarseScore = Number.NEGATIVE_INFINITY;
  const coarseStep = 4;
  for (let pos = searchLo; pos <= searchHi; pos += coarseStep) {
    const score = scoreCandidate(pos, 2);
    if (score > bestCoarseScore) {
      bestCoarseScore = score;
      bestCoarsePos = pos;
    }
  }
  // Also always test exact searchHi if missed by stride
  if ((searchHi - searchLo) % coarseStep !== 0) {
    const hiScore = scoreCandidate(searchHi, 2);
    if (hiScore > bestCoarseScore) {
      bestCoarseScore = hiScore;
      bestCoarsePos = searchHi;
    }
  }

  // Stage 2: Exact sample-level refinement around coarse peak
  const fineLo = Math.max(searchLo, bestCoarsePos - coarseStep);
  const fineHi = Math.min(searchHi, bestCoarsePos + coarseStep);
  let bestPos = bestCoarsePos;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let pos = fineLo; pos <= fineHi; pos++) {
    const score = scoreCandidate(pos, 1);
    if (score > bestScore) {
      bestScore = score;
      bestPos = pos;
    }
  }

  return bestPos;
}

/**
 * Pure TypedArray WSOLA time-stretcher (zero AudioBuffer/WebAudio dependency).
 * Used directly inside the DSP Web Worker and wrapped by `timeStretchAudioBuffer`.
 */
export function timeStretchChannelArrays(
  channels: Float32Array[],
  sampleRate: number,
  rate: number
): Float32Array[] {
  const numChannels = channels.length;
  const inLen = channels[0]?.length ?? 0;
  if (numChannels === 0 || inLen === 0 || !Number.isFinite(rate) || rate <= 0) {
    return channels.map((ch) => new Float32Array(ch));
  }

  if (Math.abs(rate - 1) <= TIME_STRETCH_PASSTHROUGH_EPSILON) {
    return channels.map((ch) => new Float32Array(ch));
  }

  const clampedRate = Math.max(TIME_STRETCH_MIN_RATE, Math.min(TIME_STRETCH_MAX_RATE, rate));
  if (Math.abs(clampedRate - 1) <= TIME_STRETCH_PASSTHROUGH_EPSILON) {
    return channels.map((ch) => new Float32Array(ch));
  }

  const outLen = Math.max(1, Math.round(inLen / clampedRate));

  // Window size: 28ms (forced even so synthesisHop = winSize / 2 is exact 50% COLA)
  let winSize = Math.max(64, Math.round((sampleRate * WSOLA_WINDOW_MS) / 1000));
  if (winSize % 2 !== 0) winSize += 1;
  const synthesisHop = winSize / 2;
  const searchRadius = Math.max(16, Math.round((sampleRate * WSOLA_SEARCH_RADIUS_MS) / 1000));

  // Very short clips shorter than 1.5 windows: linear boundary-safe trim/pad fallback
  if (inLen < winSize + synthesisHop) {
    const outChannels = Array.from({ length: numChannels }, () => new Float32Array(outLen));
    for (let ch = 0; ch < numChannels; ch++) {
      const src = channels[ch];
      const dst = outChannels[ch];
      const copyLen = Math.min(inLen, outLen);
      dst.set(src.subarray(0, copyLen));
      // Gentle 4ms fade-out if truncated
      const fadeSamples = Math.min(Math.round(sampleRate * 0.004), Math.floor(copyLen / 4));
      for (let i = 0; i < fadeSamples; i++) {
        dst[copyLen - 1 - i] *= i / fadeSamples;
      }
    }
    return outChannels;
  }

  // Build mono reference signal for phase-locked Stereo/Multi-channel correlation
  let monoRef: Float32Array;
  if (numChannels === 1) {
    monoRef = channels[0];
  } else {
    monoRef = new Float32Array(inLen);
    const invCh = 1 / numChannels;
    for (let i = 0; i < inLen; i++) {
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sum += channels[ch][i];
      }
      monoRef[i] = sum * invCh;
    }
  }

  const hann = buildPeriodicHannWindow(winSize);
  const accChannels = Array.from({ length: numChannels }, () => new Float32Array(outLen));
  const normWeights = new Float32Array(outLen);
  const maxStartPos = inLen - winSize;

  let prevInPos = 0;

  for (let outPos = 0, frameIdx = 0; outPos < outLen; outPos += synthesisHop, frameIdx++) {
    let inPos: number;
    if (frameIdx === 0) {
      inPos = 0;
    } else {
      const targetAnalysisPos = Math.round(outPos * clampedRate);
      const naturalPos = prevInPos + synthesisHop;
      inPos = findBestWsolaOffset(
        monoRef,
        naturalPos,
        targetAnalysisPos,
        searchRadius,
        synthesisHop,
        maxStartPos
      );
    }

    const writeLimit = Math.min(winSize, outLen - outPos);
    for (let n = 0; n < writeLimit; n++) {
      const w = hann[n];
      const outIdx = outPos + n;
      const inIdx = inPos + n;
      normWeights[outIdx] += w;
      for (let ch = 0; ch < numChannels; ch++) {
        accChannels[ch][outIdx] += channels[ch][inIdx] * w;
      }
    }

    prevInPos = inPos;
  }

  for (let ch = 0; ch < numChannels; ch++) {
    const src = channels[ch];
    const acc = accChannels[ch];
    for (let i = 0; i < outLen; i++) {
      const w = normWeights[i];
      let sample: number;
      if (w > 1e-4) {
        sample = acc[i] / w;
      } else {
        // Exact boundary sample fallback at i=0 where hann[0] === 0
        const mappedIdx = Math.min(inLen - 1, Math.max(0, Math.round(i * clampedRate)));
        sample = src[mappedIdx];
      }
      if (!Number.isFinite(sample)) {
        sample = 0;
      } else if (sample > 1) {
        sample = 1;
      } else if (sample < -1) {
        sample = -1;
      }
      acc[i] = sample;
    }
  }

  return accChannels;
}

/**
 * Time-stretches an AudioBuffer by `rate` (0.85..1.45) using WSOLA while preserving pitch.
 * - `rate > 1.0`: speeds up / compresses duration (`outDuration ~= inDuration / rate`).
 * - `rate < 1.0`: slows down / expands duration (`outDuration ~= inDuration / rate`).
 * - `Math.abs(rate - 1) <= 0.02`: returns original `buffer` unchanged with 0ms overhead.
 */
export function timeStretchAudioBuffer(buffer: AudioBuffer, rate: number): AudioBuffer {
  if (!buffer || buffer.length === 0 || !Number.isFinite(rate) || rate <= 0) {
    return buffer;
  }

  if (Math.abs(rate - 1) <= TIME_STRETCH_PASSTHROUGH_EPSILON) {
    return buffer;
  }

  const clampedRate = Math.max(TIME_STRETCH_MIN_RATE, Math.min(TIME_STRETCH_MAX_RATE, rate));
  if (Math.abs(clampedRate - 1) <= TIME_STRETCH_PASSTHROUGH_EPSILON) {
    return buffer;
  }

  const numChannels = Math.max(1, buffer.numberOfChannels);
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }

  const stretched = timeStretchChannelArrays(channels, buffer.sampleRate, clampedRate);
  const outLen = stretched[0]?.length ?? Math.max(1, Math.round(buffer.length / clampedRate));
  const outBuffer = allocateOutputAudioBuffer(numChannels, outLen, buffer.sampleRate);
  for (let ch = 0; ch < numChannels; ch++) {
    outBuffer.getChannelData(ch).set(stretched[ch]);
  }
  return outBuffer;
}

