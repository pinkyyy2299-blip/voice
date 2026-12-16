/**
 * Dedicated off-main-thread Audio DSP Web Worker.
 * Runs heavy CPU-bound audio operations (`timeStretchChannelArrays`,
 * `applyStereoMidSideVocalCancelChannels`, `encodeWav16BitPcm`) using
 * zero-copy Transferable ArrayBuffers so the React UI stays 60fps on long videos.
 */

import { timeStretchChannelArrays } from './timeStretcher';
import { applyStereoMidSideVocalCancelChannels } from './stereoVocalCancelKernel';
import { encodeWav16BitPcm } from './wavEncoder';

export type DspWorkerRequest =
  | {
      id: number;
      op: 'timeStretch';
      channels: ArrayBuffer[];
      sampleRate: number;
      rate: number;
    }
  | {
      id: number;
      op: 'stereoVocalCancel';
      left: ArrayBuffer;
      right: ArrayBuffer;
      sampleRate: number;
    }
  | {
      id: number;
      op: 'encodeWav';
      channels: ArrayBuffer[];
      sampleRate: number;
    };

export type DspWorkerResponse =
  | {
      id: number;
      ok: true;
      op: 'timeStretch';
      channels: ArrayBuffer[];
      sampleRate: number;
    }
  | {
      id: number;
      ok: true;
      op: 'stereoVocalCancel';
      left: ArrayBuffer;
      right: ArrayBuffer;
      sampleRate: number;
    }
  | {
      id: number;
      ok: true;
      op: 'encodeWav';
      wavBuffer: ArrayBuffer;
    }
  | {
      id: number;
      ok: false;
      error: string;
    };

/**
 * Pure request dispatcher exported for deterministic Node unit testing
 * as well as direct execution inside the browser Web Worker global scope.
 */
export function executeDspWorkerRequest(request: DspWorkerRequest): {
  response: DspWorkerResponse;
  transferables: ArrayBuffer[];
} {
  try {
    if (request.op === 'timeStretch') {
      const floatChannels = request.channels.map((ab) => new Float32Array(ab));
      const stretched = timeStretchChannelArrays(
        floatChannels,
        request.sampleRate,
        request.rate
      );
      const outBuffers = stretched.map((ch) =>
        ch.byteOffset === 0 && ch.byteLength === ch.buffer.byteLength
          ? (ch.buffer as ArrayBuffer)
          : ch.slice().buffer
      );
      return {
        response: {
          id: request.id,
          ok: true,
          op: 'timeStretch',
          channels: outBuffers,
          sampleRate: request.sampleRate,
        },
        transferables: outBuffers,
      };
    }

    if (request.op === 'stereoVocalCancel') {
      const left = new Float32Array(request.left);
      const right = new Float32Array(request.right);
      const [outL, outR] = applyStereoMidSideVocalCancelChannels(
        left,
        right,
        request.sampleRate
      );
      const outLeftBuf = outL.buffer as ArrayBuffer;
      const outRightBuf = outR.buffer as ArrayBuffer;
      return {
        response: {
          id: request.id,
          ok: true,
          op: 'stereoVocalCancel',
          left: outLeftBuf,
          right: outRightBuf,
          sampleRate: request.sampleRate,
        },
        transferables: [outLeftBuf, outRightBuf],
      };
    }

    if (request.op === 'encodeWav') {
      const floatChannels = request.channels.map((ab) => new Float32Array(ab));
      const wavBuffer = encodeWav16BitPcm(floatChannels, request.sampleRate);
      return {
        response: {
          id: request.id,
          ok: true,
          op: 'encodeWav',
          wavBuffer,
        },
        transferables: [wavBuffer],
      };
    }

    return {
      response: {
        id: (request as { id: number }).id,
        ok: false,
        error: 'Unknown DSP worker operation.',
      },
      transferables: [],
    };
  } catch (err) {
    return {
      response: {
        id: request.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      transferables: [],
    };
  }
}

interface WorkerGlobalScopeLike {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<DspWorkerRequest>) => void) | null;
}

// Register listener strictly when running inside a real Web Worker context
if (
  typeof self !== 'undefined' &&
  typeof (self as unknown as { document?: unknown }).document === 'undefined' &&
  typeof (self as unknown as WorkerGlobalScopeLike).postMessage === 'function'
) {
  const workerSelf = self as unknown as WorkerGlobalScopeLike;
  workerSelf.onmessage = (event: MessageEvent<DspWorkerRequest>) => {
    const { response, transferables } = executeDspWorkerRequest(event.data);
    workerSelf.postMessage(response, transferables);
  };
}
