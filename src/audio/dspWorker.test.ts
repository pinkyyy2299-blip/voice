import test from 'node:test';
import assert from 'node:assert/strict';
import { executeDspWorkerRequest } from './dspWorker';
import {
  DSP_WORKER_JOB_TIMEOUT_MS,
  applyStereoMidSideVocalCancelAsync,
  audioBufferToWavBlobAsync,
  encodeWav16BitPcmAsync,
  resetDspWorkerStateForTesting,
  setDspWorkerJobTimeoutMsForTesting,
  timeStretchAudioBufferAsync,
} from './dspWorkerClient';
import { timeStretchAudioBuffer, timeStretchChannelArrays } from './timeStretcher';
import { applyStereoMidSideVocalCancelChannels } from './stereoVocalCancelKernel';
import { encodeWav16BitPcm } from './wavEncoder';
import { stripRecordingBlobs } from '../utils/recordingHistoryDb';
import type { StoredRecordingRecord } from '../types';

function createMockAudioBuffer(channels: Float32Array[], sampleRate: number): AudioBuffer {
  const length = channels[0]?.length ?? 0;
  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: channels.length,
    getChannelData: (ch: number) => channels[ch],
    copyFromChannel: (dest: Float32Array, ch: number, startInChannel = 0) => {
      dest.set(channels[ch].subarray(startInChannel, startInChannel + dest.length));
    },
    copyToChannel: (src: Float32Array, ch: number, startInChannel = 0) => {
      channels[ch].set(src, startInChannel);
    },
  } as unknown as AudioBuffer;
}

test('executeDspWorkerRequest handles timeStretch, stereoVocalCancel, and encodeWav with Transferable ArrayBuffers', () => {
  const sr = 24000;
  const len = sr; // 1.0s
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const vocal = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / sr);
    const side = 0.25 * Math.sin((2 * Math.PI * 600 * i) / sr);
    left[i] = vocal + side;
    right[i] = vocal - side;
  }

  // 1. timeStretch via worker dispatcher matches pure kernel bit-for-bit
  const expectedStretched = timeStretchChannelArrays([left], sr, 1.25);
  const stretchRes = executeDspWorkerRequest({
    id: 1,
    op: 'timeStretch',
    channels: [new Float32Array(left).buffer],
    sampleRate: sr,
    rate: 1.25,
  });
  assert.equal(stretchRes.response.ok, true);
  assert.equal(stretchRes.transferables.length, 1);
  if (stretchRes.response.ok && stretchRes.response.op === 'timeStretch') {
    assert.deepEqual(new Float32Array(stretchRes.response.channels[0]), expectedStretched[0]);
  }

  // 2. stereoVocalCancel via worker dispatcher matches pure kernel bit-for-bit
  const [expectedL, expectedR] = applyStereoMidSideVocalCancelChannels(left, right, sr);
  const vocalRes = executeDspWorkerRequest({
    id: 2,
    op: 'stereoVocalCancel',
    left: new Float32Array(left).buffer,
    right: new Float32Array(right).buffer,
    sampleRate: sr,
  });
  assert.equal(vocalRes.response.ok, true);
  assert.equal(vocalRes.transferables.length, 2);
  if (vocalRes.response.ok && vocalRes.response.op === 'stereoVocalCancel') {
    assert.deepEqual(new Float32Array(vocalRes.response.left), expectedL);
    assert.deepEqual(new Float32Array(vocalRes.response.right), expectedR);
  }

  // 3. encodeWav via worker dispatcher matches encodeWav16BitPcm bit-for-bit
  const expectedWav = encodeWav16BitPcm([left, right], sr);
  const wavRes = executeDspWorkerRequest({
    id: 3,
    op: 'encodeWav',
    channels: [new Float32Array(left).buffer, new Float32Array(right).buffer],
    sampleRate: sr,
  });
  assert.equal(wavRes.response.ok, true);
  assert.equal(wavRes.transferables.length, 1);
  if (wavRes.response.ok && wavRes.response.op === 'encodeWav') {
    assert.deepEqual(new Uint8Array(wavRes.response.wavBuffer), new Uint8Array(expectedWav));
  }
});

test('dspWorkerClient async helpers fall back cleanly in Node and match sync outputs', async () => {
  const sr = 24000;
  const ch0 = new Float32Array(sr / 2);
  const ch1 = new Float32Array(sr / 2);
  for (let i = 0; i < ch0.length; i++) {
    ch0[i] = 0.4 * Math.sin((2 * Math.PI * 220 * i) / sr);
    ch1[i] = -0.4 * Math.sin((2 * Math.PI * 220 * i) / sr);
  }
  const buf = createMockAudioBuffer([ch0, ch1], sr);

  const syncStretched = timeStretchAudioBuffer(buf, 1.2);
  const asyncStretched = await timeStretchAudioBufferAsync(buf, 1.2);
  assert.deepEqual(asyncStretched.getChannelData(0), syncStretched.getChannelData(0));

  const asyncCancelled = await applyStereoMidSideVocalCancelAsync(buf);
  assert.equal(asyncCancelled.numberOfChannels, 2);
  assert.equal(asyncCancelled.length, buf.length);

  const asyncWavAb = await encodeWav16BitPcmAsync([ch0], sr);
  assert.deepEqual(new Uint8Array(asyncWavAb), new Uint8Array(encodeWav16BitPcm([ch0], sr)));

  const wavBlob = await audioBufferToWavBlobAsync(buf);
  assert.equal(wavBlob.type, 'audio/wav');
  assert.ok(wavBlob.size > 44);
});

test('stripRecordingBlobs drops heavy audioBlob/voiceOnlyBlob from React history state while preserving metadata & hasVoiceOnlyAudio', () => {
  const fullRecord: StoredRecordingRecord = {
    id: 'take_1',
    userId: 'user_1',
    title: 'Demo Take',
    createdAt: '10:00 · 15/12/2026',
    createdAtMs: 1_700_000_000_000,
    duration: '00:12',
    durationSec: 12,
    voiceMode: 'single',
    lineCount: 2,
    mode: 'seamless',
    bgmLabel: 'Không nhạc nền',
    audioBlob: new Blob([new Uint8Array(1024)], { type: 'audio/wav' }),
    voiceOnlyBlob: new Blob([new Uint8Array(512)], { type: 'audio/wav' }),
    mixedPeaks: [0.2, 0.5, 0.8],
    voicePeaks: [0.1, 0.4, 0.7],
    scriptSnapshot: {
      voiceMode: 'single',
      scriptTitle: 'Demo',
      contextSummary: '',
      characters: [],
      lines: [],
    },
  };

  const meta = stripRecordingBlobs(fullRecord);
  assert.equal(meta.id, 'take_1');
  assert.equal(meta.hasVoiceOnlyAudio, true);
  assert.deepEqual(meta.mixedPeaks, [0.2, 0.5, 0.8]);
  assert.equal('audioBlob' in meta, false);
  assert.equal('voiceOnlyBlob' in meta, false);
});

test('dspWorkerClient enforces 30s default timeout, terminates hung worker, and falls back synchronously', async () => {
  assert.equal(DSP_WORKER_JOB_TIMEOUT_MS, 30_000);

  const prevWorker = globalThis.Worker;
  let terminateCalled = 0;

  class HungMockWorker {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    postMessage(): void {
      // Intentionally never replies to simulate a frozen DSP worker
    }
    terminate(): void {
      terminateCalled += 1;
    }
  }

  (globalThis as unknown as { Worker: unknown }).Worker = HungMockWorker;
  resetDspWorkerStateForTesting();
  setDspWorkerJobTimeoutMsForTesting(30);

  try {
    const ch0 = new Float32Array(256).fill(0.15);
    const wavAb = await encodeWav16BitPcmAsync([ch0], 16000);
    assert.equal(terminateCalled, 1);
    assert.deepEqual(new Uint8Array(wavAb), new Uint8Array(encodeWav16BitPcm([ch0], 16000)));
  } finally {
    resetDspWorkerStateForTesting();
    (globalThis as unknown as { Worker: unknown }).Worker = prevWorker;
  }
});

