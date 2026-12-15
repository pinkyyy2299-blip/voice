import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStereoMidSideVocalCancel,
  clearInstrumentalTrackCache,
  expandSpeechMasksWithVad,
  extractInstrumentalTrack,
  getCachedInstrumentalTrack,
  isTrueStereo,
} from './vocalRemover';
import { encodeWav16BitPcm } from './wavEncoder';

function makeAudioBuffer(
  sampleRate: number,
  durationSec: number,
  fillFn: (ch: number, frameIdx: number, timeSec: number) => number,
  channels = 2
): AudioBuffer {
  const length = Math.max(1, Math.round(sampleRate * durationSec));
  const data = Array.from({ length: channels }, (_, ch) => {
    const arr = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      arr[i] = fillFn(ch, i, i / sampleRate);
    }
    return arr;
  });

  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: channels,
    getChannelData: (ch: number) => data[Math.min(ch, data.length - 1)],
    copyFromChannel: (dest: Float32Array, ch: number, startInChannel = 0) => {
      dest.set(
        data[Math.min(ch, data.length - 1)].subarray(startInChannel, startInChannel + dest.length)
      );
    },
    copyToChannel: (src: Float32Array, ch: number, startInChannel = 0) => {
      data[Math.min(ch, data.length - 1)].set(src, startInChannel);
    },
  } as unknown as AudioBuffer;
}

function computeRms(data: Float32Array, startFrame = 0, endFrame = data.length): number {
  const start = Math.max(0, startFrame);
  const end = Math.min(data.length, endFrame);
  if (end <= start) return 0;
  let sumSq = 0;
  for (let i = start; i < end; i++) {
    sumSq += data[i] * data[i];
  }
  return Math.sqrt(sumSq / (end - start));
}

test('isTrueStereo returns true for Stereo (L !== R) and false for 1-channel Mono or Dual-Mono (L === R)', () => {
  const mono1Ch = makeAudioBuffer(
    44100,
    1.0,
    (_ch, _i, t) => 0.4 * Math.sin(2 * Math.PI * 1000 * t),
    1
  );
  assert.equal(isTrueStereo(mono1Ch), false);

  const dualMono2Ch = makeAudioBuffer(
    44100,
    1.0,
    (_ch, _i, t) => 0.4 * Math.sin(2 * Math.PI * 1000 * t),
    2
  );
  assert.equal(isTrueStereo(dualMono2Ch), false);

  const trueStereo2Ch = makeAudioBuffer(
    44100,
    1.0,
    (ch, _i, t) =>
      ch === 0
        ? 0.4 * Math.sin(2 * Math.PI * 1000 * t)
        : -0.4 * Math.sin(2 * Math.PI * 1000 * t),
    2
  );
  assert.equal(isTrueStereo(trueStereo2Ch), true);
});

test('applyStereoMidSideVocalCancel attenuates center-panned 1000Hz vocal by > 80% while preserving side signal (L = -R) and <160Hz bass', () => {
  const sr = 44100;
  const durationSec = 1.0;

  // 1. Center-panned 1000Hz vocal (L === R)
  const centerVocal = makeAudioBuffer(
    sr,
    durationSec,
    (_ch, _i, t) => 0.5 * Math.sin(2 * Math.PI * 1000 * t),
    2
  );
  const cancelledCenter = applyStereoMidSideVocalCancel(centerVocal);
  // Skip first 100ms filter settle transient
  const skip = Math.round(sr * 0.1);
  const inputRms = computeRms(centerVocal.getChannelData(0), skip);
  const outputRms = computeRms(cancelledCenter.getChannelData(0), skip);
  const reductionRatio = 1 - outputRms / inputRms;
  assert.ok(
    reductionRatio > 0.8,
    `Expected > 80% reduction of center 1000Hz vocal, got ${(reductionRatio * 100).toFixed(1)}%`
  );

  // 2. Side-panned 1000Hz instrumental signal (L = -R) MUST be preserved cleanly
  const sideSignal = makeAudioBuffer(
    sr,
    durationSec,
    (ch, _i, t) => {
      const wave = 0.35 * Math.sin(2 * Math.PI * 1000 * t);
      return ch === 0 ? wave : -wave;
    },
    2
  );
  const cancelledSide = applyStereoMidSideVocalCancel(sideSignal);
  const sideInRms = computeRms(sideSignal.getChannelData(0), skip);
  const sideOutL = computeRms(cancelledSide.getChannelData(0), skip);
  const sideOutR = computeRms(cancelledSide.getChannelData(1), skip);
  assert.ok(
    sideOutL > sideInRms * 0.85 && sideOutR > sideInRms * 0.85,
    `Expected side signal (L = -R) to stay strong; in=${sideInRms.toFixed(3)}, outL=${sideOutL.toFixed(3)}, outR=${sideOutR.toFixed(3)}`
  );

  // 3. Low-frequency bass (< 160Hz, e.g. 80Hz center kick/bass) MUST be preserved
  const bassCenter = makeAudioBuffer(
    sr,
    durationSec,
    (_ch, _i, t) => 0.4 * Math.sin(2 * Math.PI * 80 * t),
    2
  );
  const cancelledBass = applyStereoMidSideVocalCancel(bassCenter);
  const bassInRms = computeRms(bassCenter.getChannelData(0), skip);
  const bassOutRms = computeRms(cancelledBass.getChannelData(0), skip);
  assert.ok(
    bassOutRms > bassInRms * 0.75,
    `Expected 80Hz bass preservation > 75%, got ${((bassOutRms / bassInRms) * 100).toFixed(1)}%`
  );
});

test('expandSpeechMasksWithVad expands outward to cover 0.3s shifted head & tail and merges gaps < 0.45s', () => {
  const sr = 16000;
  const durationSec = 10.0;

  // Real spoken dialogue occupies:
  // - Segment A: [1.70s, 3.30s] (shifted 0.30s earlier at head AND 0.30s later at tail vs Gemini [2.0, 3.0])
  // - Segment B: [3.65s, 4.60s] (gap after expanded Segment A is ~0.33s < 0.45s -> MUST merge!)
  // - Segment C: [7.00s, 7.80s] (far away -> remains separate mask)
  const speechBuf = makeAudioBuffer(
    sr,
    durationSec,
    (_ch, _i, t) => {
      const inA = t >= 1.7 && t <= 3.3;
      const inB = t >= 3.65 && t <= 4.6;
      const inC = t >= 7.0 && t <= 7.8;
      if (inA || inB || inC) {
        return (
          0.35 * Math.sin(2 * Math.PI * 950 * t) +
          0.18 * Math.sin(2 * Math.PI * 1800 * t)
        );
      }
      return 0;
    },
    1
  );

  const expanded = expandSpeechMasksWithVad(speechBuf, [
    { start: 2.0, end: 3.0 }, // shifted head (1.70) & tail (3.30) by 0.30s!
    { start: 3.8, end: 4.5 }, // close enough after expansion to merge with A (< 0.45s gap)
    { start: 7.05, end: 7.75 }, // separate mask
  ]);

  assert.equal(expanded.length, 2, `Expected 2 merged masks, got ${JSON.stringify(expanded)}`);
  // First merged mask covers shifted head <= 1.70s through end of Segment B >= 4.60s
  assert.ok(
    expanded[0].start <= 1.71,
    `Expected head expansion to cover 1.70s, got ${expanded[0].start}`
  );
  assert.ok(
    expanded[0].end >= 4.6,
    `Expected tail + merge to cover 4.60s, got ${expanded[0].end}`
  );
  // Second mask remains isolated around [7.00, 7.80]
  assert.ok(expanded[1].start <= 7.01 && expanded[1].end >= 7.8);
});

test('extractInstrumentalTrack falls back gracefully on 501 to stereo_cancel or vad_mute and caches in WeakMap', async () => {
  clearInstrumentalTrackCache();
  const prevFetch = globalThis.fetch;
  let fetchCalls = 0;

  globalThis.fetch = (async () => {
    fetchCalls++;
    return new Response(
      JSON.stringify({ ok: false, code: 'VOCAL_API_NOT_CONFIGURED' }),
      { status: 501, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const fakeStereoFile = { name: 'stereo_clip.mp4', size: 1024 } as unknown as File;
    const stereoBuf = makeAudioBuffer(
      16000,
      0.5,
      (ch, _i, t) =>
        (ch === 0 ? 0.3 : -0.3) * Math.sin(2 * Math.PI * 1000 * t),
      2
    );

    const first = await extractInstrumentalTrack(fakeStereoFile, stereoBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: true,
    });
    assert.equal(first.mode, 'stereo_cancel');
    assert.equal(fetchCalls, 1);

    // Second call with the same File hits WeakMap RAM cache in 0ms without calling fetch again
    const second = await extractInstrumentalTrack(fakeStereoFile, stereoBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: true,
    });
    assert.equal(second, first);
    assert.equal(fetchCalls, 1);
    assert.equal(getCachedInstrumentalTrack(fakeStereoFile), first);

    // Clearing the specific file removes it from cache
    clearInstrumentalTrackCache(fakeStereoFile);
    assert.equal(getCachedInstrumentalTrack(fakeStereoFile), null);

    // Mono buffer with hasVocalRemovalApi: false skips fetch completely and returns vad_mute
    const fakeMonoFile = { name: 'mono_clip.mp4', size: 512 } as unknown as File;
    const monoBuf = makeAudioBuffer(
      16000,
      0.5,
      (_ch, _i, t) => 0.3 * Math.sin(2 * Math.PI * 1000 * t),
      1
    );
    const monoResult = await extractInstrumentalTrack(fakeMonoFile, monoBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: false,
    });
    assert.equal(monoResult.mode, 'vad_mute');
    assert.equal(monoResult.buffer, monoBuf);
    assert.equal(fetchCalls, 1);
  } finally {
    globalThis.fetch = prevFetch;
    clearInstrumentalTrackCache();
  }
});

test('extractInstrumentalTrack uses Tier 1 AI Demucs when /api/remove-vocals returns 200 WAV', async () => {
  clearInstrumentalTrackCache();
  const prevFetch = globalThis.fetch;

  const returnedSamples = new Float32Array(8000).fill(0.25);
  const wavBuf = encodeWav16BitPcm([returnedSamples, returnedSamples], 16000);
  const wavBase64 = Buffer.from(wavBuf).toString('base64');

  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        ok: true,
        audioBase64: wavBase64,
        mimeType: 'audio/wav',
        engine: 'demucs',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const fakeFile = { name: 'demucs_demo.mp4', size: 2048 } as unknown as File;
    const origBuf = makeAudioBuffer(16000, 0.5, () => 0.5, 2);
    const result = await extractInstrumentalTrack(fakeFile, origBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: true,
    });
    assert.equal(result.mode, 'demucs');
    assert.equal(result.buffer.numberOfChannels, 2);
    assert.equal(result.buffer.sampleRate, 16000);
    assert.ok(Math.abs(result.buffer.getChannelData(0)[100] - 0.25) < 0.01);
  } finally {
    globalThis.fetch = prevFetch;
    clearInstrumentalTrackCache();
  }
});
