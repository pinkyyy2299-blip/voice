/**
 * Main-thread client for the Audio DSP Web Worker (`src/audio/dspWorker.ts`).
 * Transfers channel Float32Array buffers using zero-copy Transferable ArrayBuffers
 * and falls back gracefully to synchronous execution in Node/SSR/restricted contexts.
 */

import {
  TIME_STRETCH_MAX_RATE,
  TIME_STRETCH_MIN_RATE,
  TIME_STRETCH_PASSTHROUGH_EPSILON,
  timeStretchAudioBuffer,
} from './timeStretcher';
import { applyStereoMidSideVocalCancelChannels } from './stereoVocalCancelKernel';
import { encodeWav16BitPcm } from './wavEncoder';
import type { DspWorkerRequest, DspWorkerResponse } from './dspWorker';

export const DSP_WORKER_JOB_TIMEOUT_MS = 30_000;

interface PendingJob {
  resolve: (response: DspWorkerResponse) => void;
  reject: (err: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

let workerInstance: Worker | null = null;
let workerDisabled = false;
let nextRequestId = 1;
let dspWorkerJobTimeoutMs = DSP_WORKER_JOB_TIMEOUT_MS;
const pendingJobs = new Map<number, PendingJob>();

export function setDspWorkerJobTimeoutMsForTesting(timeoutMs: number): void {
  dspWorkerJobTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DSP_WORKER_JOB_TIMEOUT_MS;
}

export function resetDspWorkerStateForTesting(): void {
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // Ignore terminate errors in test doubles
    }
    workerInstance = null;
  }
  workerDisabled = false;
  dspWorkerJobTimeoutMs = DSP_WORKER_JOB_TIMEOUT_MS;
  rejectAllPending(new Error('DSP Worker reset for testing.'));
}

function allocateAudioBuffer(
  numChannels: number,
  length: number,
  sampleRate: number
): AudioBuffer {
  const safeChannels = Math.max(1, numChannels);
  const safeLength = Math.max(1, Math.floor(length));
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

function rejectAllPending(reason: Error): void {
  const jobs = Array.from(pendingJobs.values());
  pendingJobs.clear();
  for (const job of jobs) {
    clearTimeout(job.timeoutId);
    job.reject(reason);
  }
}

function getOrCreateDspWorker(): Worker | null {
  if (workerDisabled || typeof Worker === 'undefined') {
    return null;
  }
  if (workerInstance) {
    return workerInstance;
  }
  try {
    const worker = new Worker(new URL('./dspWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<DspWorkerResponse>) => {
      const data = event.data;
      if (!data || typeof data.id !== 'number') return;
      const pending = pendingJobs.get(data.id);
      if (!pending) return;
      clearTimeout(pending.timeoutId);
      pendingJobs.delete(data.id);
      if (data.ok === false) {
        pending.reject(new Error(data.error || 'DSP Worker job failed'));
      } else {
        pending.resolve(data);
      }
    };
    worker.onerror = () => {
      workerDisabled = true;
      workerInstance = null;
      rejectAllPending(new Error('DSP Worker encountered a runtime error.'));
    };
    workerInstance = worker;
    return workerInstance;
  } catch {
    workerDisabled = true;
    return null;
  }
}

export function terminateDspWorker(): void {
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
  rejectAllPending(new Error('DSP Worker terminated.'));
}

function postDspWorkerJob(
  request: DspWorkerRequest,
  transferables: Transferable[]
): Promise<DspWorkerResponse> {
  const worker = getOrCreateDspWorker();
  if (!worker) {
    return Promise.reject(new Error('DSP_WORKER_UNAVAILABLE'));
  }
  return new Promise<DspWorkerResponse>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      const stuckJob = pendingJobs.get(request.id);
      if (!stuckJob) return;
      pendingJobs.delete(request.id);
      if (workerInstance === worker) {
        try {
          workerInstance.terminate();
        } catch {
          // Ignore worker terminate errors
        }
        workerInstance = null;
      }
      const timeoutErr = new Error(
        `DSP Worker job #${request.id} timed out after ${dspWorkerJobTimeoutMs}ms.`
      );
      stuckJob.reject(timeoutErr);
      // Reject any other queued jobs on the terminated worker so they fall back cleanly to sync DSP
      rejectAllPending(timeoutErr);
    }, dspWorkerJobTimeoutMs);

    pendingJobs.set(request.id, { resolve, reject, timeoutId });
    try {
      worker.postMessage(request, transferables);
    } catch (err) {
      clearTimeout(timeoutId);
      pendingJobs.delete(request.id);
      workerDisabled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function toTransferableFloatArrayBuffer(
  src: Float32Array,
  transferInput = false
): ArrayBuffer {
  if (
    transferInput &&
    src.byteOffset === 0 &&
    src.byteLength === src.buffer.byteLength &&
    src.buffer instanceof ArrayBuffer
  ) {
    return src.buffer;
  }
  // Clone into a fresh owned ArrayBuffer so transferring never detaches cached AudioBuffers
  const copy = new Float32Array(src.length);
  copy.set(src);
  return copy.buffer;
}

/**
 * Off-main-thread WSOLA pitch-preserving time-stretch using Transferable ArrayBuffers.
 * Passes through immediately in 0ms when |rate - 1| <= 0.02.
 */
export async function timeStretchAudioBufferAsync(
  buffer: AudioBuffer,
  rate: number
): Promise<AudioBuffer> {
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

  const worker = getOrCreateDspWorker();
  if (!worker) {
    return timeStretchAudioBuffer(buffer, clampedRate);
  }

  try {
    const numChannels = Math.max(1, buffer.numberOfChannels);
    const channelBuffers: ArrayBuffer[] = [];
    for (let ch = 0; ch < numChannels; ch++) {
      channelBuffers.push(toTransferableFloatArrayBuffer(buffer.getChannelData(ch), false));
    }

    const id = nextRequestId++;
    const res = await postDspWorkerJob(
      {
        id,
        op: 'timeStretch',
        channels: channelBuffers,
        sampleRate: buffer.sampleRate,
        rate: clampedRate,
      },
      channelBuffers
    );

    if (res.ok && res.op === 'timeStretch' && res.channels.length > 0) {
      const floatOut = res.channels.map((ab) => new Float32Array(ab));
      const outLen = floatOut[0].length;
      const outAudio = allocateAudioBuffer(floatOut.length, outLen, res.sampleRate);
      for (let ch = 0; ch < floatOut.length; ch++) {
        outAudio.getChannelData(ch).set(floatOut[ch]);
      }
      return outAudio;
    }
  } catch {
    // Graceful synchronous fallback if Worker fails
  }

  return timeStretchAudioBuffer(buffer, clampedRate);
}

/**
 * Off-main-thread Stereo Mid-Side Vocal Cancellation using Transferable ArrayBuffers.
 */
export async function applyStereoMidSideVocalCancelAsync(
  buffer: AudioBuffer
): Promise<AudioBuffer> {
  if (!buffer || buffer.numberOfChannels < 2 || buffer.length === 0) {
    return buffer;
  }

  const worker = getOrCreateDspWorker();
  if (!worker) {
    const [outL, outR] = applyStereoMidSideVocalCancelChannels(
      buffer.getChannelData(0),
      buffer.getChannelData(1),
      buffer.sampleRate
    );
    const out = allocateAudioBuffer(2, buffer.length, buffer.sampleRate);
    out.getChannelData(0).set(outL);
    out.getChannelData(1).set(outR);
    return out;
  }

  try {
    const leftBuf = toTransferableFloatArrayBuffer(buffer.getChannelData(0), false);
    const rightBuf = toTransferableFloatArrayBuffer(buffer.getChannelData(1), false);
    const id = nextRequestId++;
    const res = await postDspWorkerJob(
      {
        id,
        op: 'stereoVocalCancel',
        left: leftBuf,
        right: rightBuf,
        sampleRate: buffer.sampleRate,
      },
      [leftBuf, rightBuf]
    );

    if (res.ok && res.op === 'stereoVocalCancel') {
      const outL = new Float32Array(res.left);
      const outR = new Float32Array(res.right);
      const out = allocateAudioBuffer(2, outL.length, res.sampleRate);
      out.getChannelData(0).set(outL);
      out.getChannelData(1).set(outR);
      return out;
    }
  } catch {
    // Graceful synchronous fallback
  }

  const [outL, outR] = applyStereoMidSideVocalCancelChannels(
    buffer.getChannelData(0),
    buffer.getChannelData(1),
    buffer.sampleRate
  );
  const out = allocateAudioBuffer(2, buffer.length, buffer.sampleRate);
  out.getChannelData(0).set(outL);
  out.getChannelData(1).set(outR);
  return out;
}

/**
 * Off-main-thread 16-bit PCM WAV encoder using Transferable ArrayBuffers.
 */
export async function encodeWav16BitPcmAsync(
  channels: Float32Array[],
  sampleRate: number,
  options?: { transferInputs?: boolean }
): Promise<ArrayBuffer> {
  const worker = getOrCreateDspWorker();
  if (!worker) {
    return encodeWav16BitPcm(channels, sampleRate);
  }

  try {
    const transferInputs = Boolean(options?.transferInputs);
    const channelBuffers = channels.map((ch) =>
      toTransferableFloatArrayBuffer(ch, transferInputs)
    );
    const id = nextRequestId++;
    const res = await postDspWorkerJob(
      {
        id,
        op: 'encodeWav',
        channels: channelBuffers,
        sampleRate,
      },
      channelBuffers
    );

    if (res.ok && res.op === 'encodeWav') {
      return res.wavBuffer;
    }
  } catch {
    // Graceful synchronous fallback
  }

  return encodeWav16BitPcm(channels, sampleRate);
}

/**
 * Off-main-thread AudioBuffer -> WAV Blob encoder.
 */
export async function audioBufferToWavBlobAsync(buffer: AudioBuffer): Promise<Blob> {
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }
  const wavArrayBuffer = await encodeWav16BitPcmAsync(channels, buffer.sampleRate);
  return new Blob([wavArrayBuffer], { type: 'audio/wav' });
}
