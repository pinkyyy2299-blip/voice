import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStereoMidSideVocalCancel,
  clearInstrumentalTrackCache,
  detectSpeechOnlyTrack,
  encodeBufferForVocalApi,
  expandSpeechMasksWithVad,
  extractInstrumentalTrack,
  getCachedInstrumentalTrack,
  isTrustedDemucsDeliveryUrl,
  isTrueStereo,
  MAX_VERCEL_BINARY_UPLOAD_BYTES,
  resetVocalApiSessionState,
  trimDemucsMp3PrimingDelay,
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

  const centerVocal = makeAudioBuffer(
    sr,
    durationSec,
    (_ch, _i, t) => 0.5 * Math.sin(2 * Math.PI * 1000 * t),
    2
  );
  const cancelledCenter = applyStereoMidSideVocalCancel(centerVocal);
  const skip = Math.round(sr * 0.1);
  const inputRms = computeRms(centerVocal.getChannelData(0), skip);
  const outputRms = computeRms(cancelledCenter.getChannelData(0), skip);
  const reductionRatio = 1 - outputRms / inputRms;
  assert.ok(
    reductionRatio > 0.8,
    `Expected > 80% reduction of center 1000Hz vocal, got ${(reductionRatio * 100).toFixed(1)}%`
  );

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

test('encodeBufferForVocalApi keeps WAV uploads strictly <= 4.0 MB for both long Mono and long True Stereo videos', () => {
  // 140s Mono @ 44.1kHz -> should step down to Mono 12000Hz (~3.36 MB <= 4.0 MB)
  const longMono = makeAudioBuffer(16000, 140, () => 0.1, 1);
  const monoWav = encodeBufferForVocalApi(longMono);
  const monoView = new DataView(monoWav);
  assert.ok(
    monoWav.byteLength <= MAX_VERCEL_BINARY_UPLOAD_BYTES,
    `Expected <= 4.0 MB, got ${monoWav.byteLength}`
  );
  assert.equal(monoView.getUint16(22, true), 1); // 1 channel Mono
  assert.equal(monoView.getUint32(24, true), 12000); // stepped down from 16k -> 12k

  // 75s True Stereo @ 16kHz (~4.8 MB @ 16k stereo) -> should step down to Stereo 12000Hz (~3.6 MB <= 4.0 MB)
  const medStereo = makeAudioBuffer(
    16000,
    75,
    (ch, i) => (ch === 0 ? 0.2 : -0.2) * (i % 2 === 0 ? 1 : -1),
    2
  );
  const stereoWav = encodeBufferForVocalApi(medStereo);
  const stereoView = new DataView(stereoWav);
  assert.ok(stereoWav.byteLength <= MAX_VERCEL_BINARY_UPLOAD_BYTES);
  assert.equal(stereoView.getUint16(22, true), 2);
  assert.equal(stereoView.getUint32(24, true), 12000);

  // 110s True Stereo -> even Stereo 12kHz is > 4.0 MB, so it falls back to Mono 16000Hz (~3.52 MB <= 4.0 MB)
  const longStereo = makeAudioBuffer(
    16000,
    110,
    (ch, i) => (ch === 0 ? 0.2 : -0.2) * (i % 2 === 0 ? 1 : -1),
    2
  );
  const longStereoWav = encodeBufferForVocalApi(longStereo);
  const longStereoView = new DataView(longStereoWav);
  assert.ok(longStereoWav.byteLength <= MAX_VERCEL_BINARY_UPLOAD_BYTES);
  assert.equal(longStereoView.getUint16(22, true), 1);
  assert.equal(longStereoView.getUint32(24, true), 16000);
});

test('expandSpeechMasksWithVad uses defaults maxExpandSec=2.0 & mergeGapSec=1.1 and stops at <160Hz bass-dominant music', () => {
  const sr = 16000;
  const durationSec = 14.0;

  // - Segment A: shifted speech [1.20s, 4.40s] vs Gemini [2.0, 3.0] (+1.40s tail shift, within 2.0s!)
  // - Gap of 0.85s ([4.40s, 5.25s], < 1.1s mergeGapSec) -> MUST merge with Segment B [5.25s, 6.20s]
  // - Pure bass-dominant speaker demo music (<160Hz, 75Hz strong kick/bass) right after Segment B [6.25s, 9.00s]
  //   -> expansion MUST stop before swallowing the bass music!
  // - Segment C: isolated speech [11.00s, 11.80s] (gap > 1.1s -> stays separate)
  const speechBuf = makeAudioBuffer(
    sr,
    durationSec,
    (_ch, _i, t) => {
      const inA = t >= 1.2 && t <= 4.4;
      const inB = t >= 5.25 && t <= 6.2;
      const inBassMusic = t >= 6.25 && t <= 9.0;
      const inC = t >= 11.0 && t <= 11.8;
      if (inA || inB || inC) {
        return (
          0.35 * Math.sin(2 * Math.PI * 950 * t) +
          0.18 * Math.sin(2 * Math.PI * 1800 * t)
        );
      }
      if (inBassMusic) {
        // Strong 75Hz bass + light 600Hz melody so bass (<160Hz) dominates speech band
        return (
          0.55 * Math.sin(2 * Math.PI * 75 * t) +
          0.08 * Math.sin(2 * Math.PI * 600 * t)
        );
      }
      return 0;
    },
    1
  );

  const expanded = expandSpeechMasksWithVad(speechBuf, [
    { start: 2.0, end: 3.0 }, // 0.8s early head & 1.4s late tail!
    { start: 5.3, end: 6.1 }, // 0.85s after A (< 1.1s -> merges with A), right before bass music
    { start: 11.05, end: 11.75 }, // isolated speech
  ]);

  assert.equal(expanded.length, 2, `Expected 2 merged masks, got ${JSON.stringify(expanded)}`);
  assert.ok(
    expanded[0].start <= 1.22,
    `Expected head expansion to cover 1.20s, got ${expanded[0].start}`
  );
  assert.ok(
    expanded[0].end >= 6.18 && expanded[0].end <= 6.45,
    `Expected tail expansion to cover 6.20s and STOP at <160Hz bass music, got ${expanded[0].end}`
  );
  assert.ok(expanded[1].start <= 11.02 && expanded[1].end >= 11.78);
});

test('extractInstrumentalTrack falls back gracefully on 501, records fallbackReason, caches session 501 flag & WeakMap', async () => {
  clearInstrumentalTrackCache();
  resetVocalApiSessionState();
  const prevFetch = globalThis.fetch;
  let fetchCalls = 0;

  globalThis.fetch = (async () => {
    fetchCalls++;
    return new Response(
      JSON.stringify({
        ok: false,
        code: 'VOCAL_API_NOT_CONFIGURED',
        error: 'REPLICATE_API_TOKEN chưa được cấu hình.',
      }),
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

    // hasVocalRemovalApi: undefined MUST still probe /api/remove-vocals
    const first = await extractInstrumentalTrack(fakeStereoFile, stereoBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: undefined,
    });
    assert.equal(first.mode, 'stereo_cancel');
    assert.match(first.fallbackReason || '', /501/);
    assert.equal(fetchCalls, 1);

    // Second call with the same File hits WeakMap RAM cache in 0ms without calling fetch again
    const second = await extractInstrumentalTrack(fakeStereoFile, stereoBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: undefined,
    });
    assert.equal(second, first);
    assert.equal(fetchCalls, 1);
    assert.equal(getCachedInstrumentalTrack(fakeStereoFile), first);

    // A DIFFERENT file in the same session respects the 501 session flag and does NOT re-call fetch
    const anotherFile = { name: 'second_mono_clip.mp4', size: 512 } as unknown as File;
    const monoBuf = makeAudioBuffer(
      16000,
      0.5,
      (_ch, _i, t) => 0.3 * Math.sin(2 * Math.PI * 1000 * t),
      1
    );
    const monoResult = await extractInstrumentalTrack(anotherFile, monoBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: undefined,
    });
    assert.equal(monoResult.mode, 'vad_mute');
    assert.equal(monoResult.buffer, monoBuf);
    assert.match(monoResult.fallbackReason || '', /501/);
    assert.equal(fetchCalls, 1);

    clearInstrumentalTrackCache(fakeStereoFile);
    assert.equal(getCachedInstrumentalTrack(fakeStereoFile), null);
  } finally {
    globalThis.fetch = prevFetch;
    clearInstrumentalTrackCache();
    resetVocalApiSessionState();
  }
});

test('extractInstrumentalTrack sends raw binary Content-Type: audio/wav and uses Tier 1 AI Demucs when /api/remove-vocals returns 200', async () => {
  clearInstrumentalTrackCache();
  resetVocalApiSessionState();
  const prevFetch = globalThis.fetch;

  const returnedSamples = new Float32Array(8000).fill(0.25);
  const wavBuf = encodeWav16BitPcm([returnedSamples, returnedSamples], 16000);
  const wavBase64 = Buffer.from(wavBuf).toString('base64');

  let capturedContentType = '';
  let capturedBodyIsArrayBuffer = false;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const hdrs = init?.headers as Record<string, string> | undefined;
    capturedContentType = hdrs?.['Content-Type'] || '';
    capturedBodyIsArrayBuffer = init?.body instanceof ArrayBuffer;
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
    assert.equal(capturedContentType, 'audio/wav');
    assert.equal(capturedBodyIsArrayBuffer, true);
    assert.equal(result.mode, 'demucs');
    assert.equal(result.fallbackReason, undefined);
    assert.equal(result.buffer.numberOfChannels, 2);
    assert.equal(result.buffer.sampleRate, 16000);
    assert.ok(Math.abs(result.buffer.getChannelData(0)[100] - 0.25) < 0.01);
  } finally {
    globalThis.fetch = prevFetch;
    clearInstrumentalTrackCache();
    resetVocalApiSessionState();
  }
});

test('extractInstrumentalTrack sends Accept: audio/mpeg and decodes direct binary audio/* response without JSON Base64 overhead', async () => {
  clearInstrumentalTrackCache();
  resetVocalApiSessionState();
  const prevFetch = globalThis.fetch;

  const returnedSamples = new Float32Array(8000).fill(0.35);
  const wavBuf = encodeWav16BitPcm([returnedSamples, returnedSamples], 16000);

  let capturedAccept = '';

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const hdrs = init?.headers as Record<string, string> | undefined;
    capturedAccept = hdrs?.['Accept'] || '';
    return new Response(wavBuf, {
      status: 200,
      headers: {
        'Content-Type': 'audio/wav',
        'X-Vocal-Removal-Engine': 'demucs',
      },
    });
  }) as typeof fetch;

  try {
    const fakeFile = { name: 'demucs_binary.mp4', size: 2048 } as unknown as File;
    const origBuf = makeAudioBuffer(16000, 0.5, () => 0.5, 2);
    const result = await extractInstrumentalTrack(fakeFile, origBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: true,
    });
    assert.match(capturedAccept, /audio\/mpeg/i);
    assert.equal(result.mode, 'demucs');
    assert.equal(result.buffer.numberOfChannels, 2);
    assert.equal(result.buffer.sampleRate, 16000);
    assert.ok(Math.abs(result.buffer.getChannelData(0)[100] - 0.35) < 0.01);
  } finally {
    globalThis.fetch = prevFetch;
    clearInstrumentalTrackCache();
    resetVocalApiSessionState();
  }
});

test('isTrustedDemucsDeliveryUrl strictly allows HTTPS replicate.delivery hosts only', () => {
  assert.equal(isTrustedDemucsDeliveryUrl('https://replicate.delivery/pbxt/abc/no_vocals.mp3'), true);
  assert.equal(isTrustedDemucsDeliveryUrl('https://pbxt.replicate.delivery/track.mp3'), true);
  assert.equal(isTrustedDemucsDeliveryUrl('http://replicate.delivery/track.mp3'), false);
  assert.equal(isTrustedDemucsDeliveryUrl('https://replicate.delivery.evil.com/track.mp3'), false);
  assert.equal(isTrustedDemucsDeliveryUrl('https://user:pass@replicate.delivery/track.mp3'), false);
  assert.equal(isTrustedDemucsDeliveryUrl('https://127.0.0.1/track.mp3'), false);
});

test('extractInstrumentalTrack downloads directly from trusted Replicate audioUrl JSON response and rejects untrusted URLs', async () => {
  clearInstrumentalTrackCache();
  resetVocalApiSessionState();
  const prevFetch = globalThis.fetch;

  const returnedSamples = new Float32Array(8000).fill(0.42);
  const wavBuf = encodeWav16BitPcm([returnedSamples, returnedSamples], 16000);
  const trustedUrl = 'https://replicate.delivery/pbxt/long_video_no_vocals.wav';
  const fetchedUrls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    fetchedUrls.push(url);
    if (url === '/api/remove-vocals') {
      return new Response(
        JSON.stringify({
          ok: true,
          audioUrl: trustedUrl,
          mimeType: 'audio/wav',
          engine: 'demucs',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === trustedUrl) {
      return new Response(wavBuf, {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const fakeFile = { name: 'long_demucs.mp4', size: 8192 } as unknown as File;
    const origBuf = makeAudioBuffer(16000, 0.5, () => 0.5, 2);
    const result = await extractInstrumentalTrack(fakeFile, origBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: true,
    });
    assert.deepEqual(fetchedUrls, ['/api/remove-vocals', trustedUrl]);
    assert.equal(result.mode, 'demucs');
    assert.ok(Math.abs(result.buffer.getChannelData(0)[100] - 0.42) < 0.01);

    // Untrusted audioUrl MUST NOT be fetched and MUST fall back cleanly to Tier 2
    fetchedUrls.length = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === '/api/remove-vocals') {
        return new Response(
          JSON.stringify({
            ok: true,
            audioUrl: 'https://evil.example.com/steal.mp3',
            mimeType: 'audio/mpeg',
            engine: 'demucs',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Should never fetch untrusted URL: ${url}`);
    }) as typeof fetch;

    const fakeFile2 = { name: 'untrusted_demucs.mp4', size: 4096 } as unknown as File;
    const fallbackRes = await extractInstrumentalTrack(fakeFile2, origBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: true,
    });
    assert.deepEqual(fetchedUrls, ['/api/remove-vocals']);
    assert.notEqual(fallbackRes.mode, 'demucs');
    assert.match(fallbackRes.fallbackReason || '', /Replicate/i);
  } finally {
    globalThis.fetch = prevFetch;
    clearInstrumentalTrackCache();
    resetVocalApiSessionState();
  }
});

test('detectSpeechOnlyTrack identifies pure speech tracks vs tracks with background music (including out-of-phase stereo)', () => {
  const sr = 16000;

  // 1. Pure speech inside [1.0s, 3.0s] with quiet room floor outside -> true
  const pureSpeech = makeAudioBuffer(
    sr,
    5.0,
    (_ch, _i, t) => {
      if (t >= 1.0 && t <= 3.0) {
        return 0.4 * Math.sin(2 * Math.PI * 800 * t);
      }
      return 0.002 * Math.sin(2 * Math.PI * 60 * t);
    },
    2
  );
  assert.equal(detectSpeechOnlyTrack(pureSpeech, [{ start: 1.0, end: 3.0 }]), true);

  // 2. Speech inside [1.0s, 3.0s] + continuous BGM across entire track -> false
  const speechWithBgm = makeAudioBuffer(
    sr,
    5.0,
    (_ch, _i, t) => {
      const bgm = 0.08 * Math.sin(2 * Math.PI * 220 * t);
      const speech = t >= 1.0 && t <= 3.0 ? 0.35 * Math.sin(2 * Math.PI * 800 * t) : 0;
      return bgm + speech;
    },
    2
  );
  assert.equal(detectSpeechOnlyTrack(speechWithBgm, [{ start: 1.0, end: 3.0 }]), false);

  // 3. Out-of-phase stereo BGM (L = -R) outside speech masks MUST NOT be falsely skipped -> false
  const outOfPhaseBgm = makeAudioBuffer(
    sr,
    5.0,
    (ch, _i, t) => {
      const sideBgm = (ch === 0 ? 0.07 : -0.07) * Math.sin(2 * Math.PI * 330 * t);
      const speech = t >= 1.0 && t <= 3.0 ? 0.35 * Math.sin(2 * Math.PI * 900 * t) : 0;
      return sideBgm + speech;
    },
    2
  );
  assert.equal(detectSpeechOnlyTrack(outOfPhaseBgm, [{ start: 1.0, end: 3.0 }]), false);

  // 4. Without explicit speechMasks: intermittent pure speech with natural pauses -> true, continuous music -> false
  assert.equal(detectSpeechOnlyTrack(pureSpeech, []), true);
  assert.equal(detectSpeechOnlyTrack(speechWithBgm, []), false);
});

test('extractInstrumentalTrack supports 3-mode selector (auto smart skip, forced demucs, browser) and sends X-Audio-Duration-Sec', async () => {
  clearInstrumentalTrackCache();
  resetVocalApiSessionState();
  const prevFetch = globalThis.fetch;

  const returnedSamples = new Float32Array(8000).fill(0.2);
  const wavBuf = encodeWav16BitPcm([returnedSamples, returnedSamples], 16000);
  const capturedDurations: string[] = [];

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const hdrs = (init?.headers || {}) as Record<string, string>;
    capturedDurations.push(hdrs['X-Audio-Duration-Sec'] || '');
    return new Response(wavBuf, {
      status: 200,
      headers: {
        'Content-Type': 'audio/wav',
        'X-Vocal-Removal-Engine': 'demucs',
      },
    });
  }) as typeof fetch;

  try {
    const speechOnlyBuf = makeAudioBuffer(
      16000,
      4.0,
      (_ch, _i, t) => (t >= 1.0 && t <= 2.5 ? 0.4 * Math.sin(2 * Math.PI * 800 * t) : 0.001),
      2
    );
    const speechFile = { name: 'talking_head.mp4', size: 1024 } as unknown as File;

    // 1. Auto mode on pure speech skips /api/remove-vocals (0đ GPU) and switches to vad_mute
    const autoRes = await extractInstrumentalTrack(speechFile, speechOnlyBuf, {
      vocalRemovalMode: 'auto',
      speechMasks: [{ start: 1.0, end: 2.5 }],
      hasVocalRemovalApi: true,
    });
    assert.equal(autoRes.mode, 'vad_mute');
    assert.equal(autoRes.speechOnlySkipped, true);
    assert.equal(capturedDurations.length, 0);

    // 2. Forced 'demucs' mode on the SAME file bypasses smart skip and calls /api/remove-vocals with X-Audio-Duration-Sec
    const demucsRes = await extractInstrumentalTrack(speechFile, speechOnlyBuf, {
      vocalRemovalMode: 'demucs',
      speechMasks: [{ start: 1.0, end: 2.5 }],
      hasVocalRemovalApi: true,
    });
    assert.equal(demucsRes.mode, 'demucs');
    assert.equal(capturedDurations.length, 1);
    assert.equal(capturedDurations[0], '4');

    // 3. 'browser' mode never calls /api/remove-vocals even when strong BGM exists
    const bgmFile = { name: 'music_clip.mp4', size: 2048 } as unknown as File;
    const bgmBuf = makeAudioBuffer(
      16000,
      3.5,
      (ch, _i, t) => (ch === 0 ? 0.3 : -0.3) * Math.sin(2 * Math.PI * 440 * t),
      2
    );
    const browserRes = await extractInstrumentalTrack(bgmFile, bgmBuf, {
      vocalRemovalMode: 'browser',
      hasVocalRemovalApi: true,
    });
    assert.equal(browserRes.mode, 'stereo_cancel');
    assert.equal(capturedDurations.length, 1);

    // 4. Auto mode on BGM track DOES call /api/remove-vocals with X-Audio-Duration-Sec: 3.5
    const autoBgmRes = await extractInstrumentalTrack(bgmFile, bgmBuf, {
      vocalRemovalMode: 'auto',
      hasVocalRemovalApi: true,
    });
    assert.equal(autoBgmRes.mode, 'demucs');
    assert.equal(capturedDurations.length, 2);
    assert.equal(capturedDurations[1], '3.5');
  } finally {
    globalThis.fetch = prevFetch;
    clearInstrumentalTrackCache();
    resetVocalApiSessionState();
  }
});

test('trimDemucsMp3PrimingDelay trims leading MP3 priming silence without ever clipping sample-0 transients', () => {
  const sr = 16000;

  // 1. Demucs MP3 decoded output is 2.038s vs original 2.000s (+38ms priming silence at start)
  const primingSec = 0.038;
  const demucsWithPriming = makeAudioBuffer(
    sr,
    2.0 + primingSec,
    (_ch, _i, t) => (t < primingSec ? 0.001 : 0.35 * Math.sin(2 * Math.PI * 440 * (t - primingSec))),
    2
  );
  const aligned = trimDemucsMp3PrimingDelay(demucsWithPriming, 2.0);
  assert.ok(
    Math.abs(aligned.duration - 2.0) <= 0.005,
    `Expected trimmed duration ~2.000s, got ${aligned.duration.toFixed(4)}s`
  );
  assert.ok(
    Math.abs(aligned.getChannelData(0)[10]) > 0.05,
    'Expected active waveform right after priming trim'
  );

  // 2. Audible audio right at sample 0 MUST NOT be clipped even if buffer is slightly longer
  const loudAtZero = makeAudioBuffer(sr, 2.04, () => 0.4, 2);
  const untouchedLoud = trimDemucsMp3PrimingDelay(loudAtZero, 2.0);
  assert.equal(untouchedLoud, loudAtZero);

  // 3. Matching duration (<= +15ms) passes through untouched
  const matching = makeAudioBuffer(sr, 2.008, (_ch, _i, t) => (t < 0.008 ? 0 : 0.3), 2);
  assert.equal(trimDemucsMp3PrimingDelay(matching, 2.0), matching);
});

test('extractInstrumentalTrack automatically polls GET /api/remove-vocals?token=<pollToken> when POST returns 202 processing', async () => {
  clearInstrumentalTrackCache();
  resetVocalApiSessionState();
  const prevFetch = globalThis.fetch;

  const returnedSamples = new Float32Array(8000).fill(0.31);
  const wavBuf = encodeWav16BitPcm([returnedSamples, returnedSamples], 16000);
  const mockPollToken = 'pred_long_12345.1893456000000.sig_abc+def/123=';
  const expectedPollUrl = `/api/remove-vocals?token=${encodeURIComponent(mockPollToken)}`;
  const requests: Array<{ method: string; url: string }> = [];
  let getPollCount = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    requests.push({ method, url });

    if (method === 'POST' && url === '/api/remove-vocals') {
      return new Response(
        JSON.stringify({
          ok: true,
          status: 'processing',
          predictionId: 'pred_long_12345',
          pollToken: mockPollToken,
        }),
        { status: 202, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (method === 'GET' && url === expectedPollUrl) {
      getPollCount += 1;
      if (getPollCount === 1) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'processing',
            predictionId: 'pred_long_12345',
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(wavBuf, {
        status: 200,
        headers: {
          'Content-Type': 'audio/wav',
          'X-Vocal-Removal-Engine': 'demucs',
        },
      });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const fakeFile = { name: 'long_async_demucs.mp4', size: 4096 } as unknown as File;
    const origBuf = makeAudioBuffer(16000, 0.5, () => 0.4, 2);
    const result = await extractInstrumentalTrack(fakeFile, origBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: true,
      pollIntervalMs: 15,
      maxAsyncPollMs: 5_000,
    });

    assert.equal(result.mode, 'demucs');
    assert.equal(result.fallbackReason, undefined);
    assert.ok(Math.abs(result.buffer.getChannelData(0)[100] - 0.31) < 0.01);
    assert.deepEqual(requests, [
      { method: 'POST', url: '/api/remove-vocals' },
      { method: 'GET', url: expectedPollUrl },
      { method: 'GET', url: expectedPollUrl },
    ]);

    // Missing pollToken on POST 202 must never fall back to polling ?id=
    const missingTokenRequests: Array<{ method: string; url: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      missingTokenRequests.push({ method, url });
      return new Response(
        JSON.stringify({ ok: true, status: 'processing', predictionId: 'pred_no_token' }),
        { status: 202, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const fakeFile2 = { name: 'missing_token_demucs.mp4', size: 4096 } as unknown as File;
    const fallbackRes = await extractInstrumentalTrack(fakeFile2, origBuf, {
      preferAiDemucs: true,
      hasVocalRemovalApi: true,
      pollIntervalMs: 15,
      maxAsyncPollMs: 1_000,
    });
    assert.notEqual(fallbackRes.mode, 'demucs');
    assert.match(fallbackRes.fallbackReason || '', /pollToken/i);
    assert.deepEqual(missingTokenRequests, [{ method: 'POST', url: '/api/remove-vocals' }]);
  } finally {
    globalThis.fetch = prevFetch;
    clearInstrumentalTrackCache();
    resetVocalApiSessionState();
  }
});




