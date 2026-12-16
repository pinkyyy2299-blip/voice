/**
 * Pure TypedArray Stereo Mid-Side Vocal Cancellation DSP kernel (zero DOM/Browser deps).
 * Shared identically by both `src/audio/vocalRemover.ts` (sync fallback & Node tests)
 * and `src/audio/dspWorker.ts` (off-main-thread Web Worker with Transferable ArrayBuffers).
 */

export const STEREO_CROSSOVER_FREQ_HZ = 160;

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export function makeButterworthLowPassCoeffs(
  cutoffHz: number,
  sampleRate: number
): BiquadCoeffs {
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

/**
 * Splits Left/Right channels at 160Hz using a 2nd-order Butterworth crossover:
 * - Bass (< 160Hz): preserved via `(lowL + lowR) * 0.5`
 * - Mid/High (>= 160Hz): cancels center-panned vocal (`Mid`) via `(highL - highR) * 0.75`
 *   on Left and `(highR - highL) * 0.75` on Right
 * - Applies `Math.tanh` soft-clipping to prevent digital distortion.
 */
export function applyStereoMidSideVocalCancelChannels(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number
): [Float32Array, Float32Array] {
  const length = Math.min(left.length, right.length);
  const outL = new Float32Array(length);
  const outR = new Float32Array(length);

  if (length === 0) {
    return [outL, outR];
  }

  const lp = makeButterworthLowPassCoeffs(STEREO_CROSSOVER_FREQ_HZ, sampleRate);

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

  return [outL, outR];
}
