import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearDecodedAudioCache,
  computeInstrumentalGainEnvelope,
  computeOriginalAudioGainEnvelope,
  computeUnionSpeechMasks,
  computeVocalCutFilterEnvelope,
  getDecodedAudioCacheSize,
  getOrDecodeCachedAudioBuffer,
  renderStudioMix,
  resolveBgmBuffer,
  sampleEnvelopeAtTime,
  seedDecodedAudioCache,
} from './mixer';
import { BUILTIN_BGM_LIST, normalizeLegacyBgmId } from '../data/presets';
import type { MixerSettings } from '../types';

function makeFakeAudioBuffer(
  sampleRate: number,
  durationSec: number,
  fillFn: (frameIdx: number, timeSec: number) => number,
  channels = 1
): AudioBuffer {
  const length = Math.max(1, Math.round(sampleRate * durationSec));
  const data = Array.from({ length: channels }, () => {
    const arr = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      arr[i] = fillFn(i, i / sampleRate);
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
      dest.set(data[Math.min(ch, data.length - 1)].subarray(startInChannel, startInChannel + dest.length));
    },
    copyToChannel: (src: Float32Array, ch: number, startInChannel = 0) => {
      data[Math.min(ch, data.length - 1)].set(src, startInChannel);
    },
  } as unknown as AudioBuffer;
}

interface ParamEvent {
  type: 'set' | 'linear';
  value: number;
  time: number;
}

class MockAudioParam {
  public value: number;
  public events: ParamEvent[] = [];

  constructor(initial: number) {
    this.value = initial;
  }

  setValueAtTime(value: number, startTime: number): this {
    this.events.push({ type: 'set', value, time: startTime });
    return this;
  }

  linearRampToValueAtTime(value: number, endTime: number): this {
    this.events.push({ type: 'linear', value, time: endTime });
    return this;
  }

  evaluateAt(t: number): number {
    if (this.events.length === 0) return this.value;
    if (t <= this.events[0].time) return this.events[0].value;
    for (let i = 0; i < this.events.length - 1; i++) {
      const a = this.events[i];
      const b = this.events[i + 1];
      if (t >= a.time && t <= b.time) {
        if (b.type === 'linear' && b.time > a.time) {
          const ratio = (t - a.time) / (b.time - a.time);
          return a.value + (b.value - a.value) * ratio;
        }
        return a.value;
      }
    }
    return this.events[this.events.length - 1].value;
  }
}

class MockNode {
  public downstream: MockNode[] = [];
  connect<T extends MockNode>(dest: T): T {
    this.downstream.push(dest);
    return dest;
  }
}

class MockGainNode extends MockNode {
  public gain = new MockAudioParam(1);
}

class MockBiquadFilterNode extends MockNode {
  public type: BiquadFilterType = 'peaking';
  public frequency = new MockAudioParam(350);
  public Q = new MockAudioParam(1);
  public gain = new MockAudioParam(0);
}

class MockCompressorNode extends MockNode {
  public threshold = new MockAudioParam(-24);
  public knee = new MockAudioParam(30);
  public ratio = new MockAudioParam(12);
  public attack = new MockAudioParam(0.003);
  public release = new MockAudioParam(0.25);
}

class MockBufferSourceNode extends MockNode {
  public buffer: AudioBuffer | null = null;
  public loop = false;
  public playbackRate = new MockAudioParam(1);
  public startedAt: number | null = null;
  public stoppedAt: number | null = null;

  start(when = 0): void {
    this.startedAt = when;
  }

  stop(when?: number): void {
    this.stoppedAt = when ?? null;
  }
}

/**
 * Deterministic software OfflineAudioContext mock that evaluates scheduled sources and
 * gain envelopes sample-by-sample so renderStudioMix can be verified end-to-end in Node.
 */
function installMockOfflineAudioContext() {
  const createdContexts: Array<{
    channels: number;
    length: number;
    sampleRate: number;
    sources: MockBufferSourceNode[];
    biquadFilters: MockBiquadFilterNode[];
  }> = [];

  class MockOfflineAudioContext {
    public destination = new MockNode();
    public sources: MockBufferSourceNode[] = [];
    public biquadFilters: MockBiquadFilterNode[] = [];

    constructor(
      public numberOfChannels: number,
      public length: number,
      public sampleRate: number
    ) {
      createdContexts.push({
        channels: numberOfChannels,
        length,
        sampleRate,
        sources: this.sources,
        biquadFilters: this.biquadFilters,
      });
    }

    createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
      return makeFakeAudioBuffer(sampleRate, length / sampleRate, () => 0, channels);
    }

    createDynamicsCompressor(): MockCompressorNode {
      return new MockCompressorNode();
    }

    createGain(): MockGainNode {
      return new MockGainNode();
    }

    createBiquadFilter(): MockBiquadFilterNode {
      const node = new MockBiquadFilterNode();
      this.biquadFilters.push(node);
      return node;
    }

    createBufferSource(): MockBufferSourceNode {
      const node = new MockBufferSourceNode();
      this.sources.push(node);
      return node;
    }

    async startRendering(): Promise<AudioBuffer> {
      const outChannels = Array.from(
        { length: this.numberOfChannels },
        () => new Float32Array(this.length)
      );

      for (const src of this.sources) {
        if (!src.buffer || src.startedAt === null) continue;
        // Collect gain nodes along path from source to destination
        const gainNodes: MockGainNode[] = [];
        let cursor: MockNode | undefined = src;
        const visited = new Set<MockNode>();
        while (cursor && !visited.has(cursor)) {
          visited.add(cursor);
          if (cursor instanceof MockGainNode) gainNodes.push(cursor);
          cursor = cursor.downstream[0];
        }

        const startFrame = Math.max(0, Math.round(src.startedAt * this.sampleRate));
        const stopFrame =
          src.stoppedAt !== null
            ? Math.min(this.length, Math.round(src.stoppedAt * this.sampleRate))
            : this.length;
        const rate = src.playbackRate.value || 1;
        const srcData = src.buffer.getChannelData(0);
        const srcSr = src.buffer.sampleRate;

        for (let frame = startFrame; frame < stopFrame; frame++) {
          const outTime = frame / this.sampleRate;
          const elapsedSrcSec = (outTime - src.startedAt) * rate;
          const srcIdx = Math.floor(elapsedSrcSec * srcSr);
          if (srcIdx < 0) continue;
          if (!src.loop && srcIdx >= srcData.length) break;
          const wrappedIdx = src.loop ? srcIdx % srcData.length : srcIdx;

          let sample = srcData[wrappedIdx];
          for (const g of gainNodes) {
            sample *= g.gain.evaluateAt(outTime);
          }
          for (let ch = 0; ch < this.numberOfChannels; ch++) {
            outChannels[ch][frame] += sample;
          }
        }
      }

      return {
        sampleRate: this.sampleRate,
        length: this.length,
        duration: this.length / this.sampleRate,
        numberOfChannels: this.numberOfChannels,
        getChannelData: (ch: number) => outChannels[Math.min(ch, outChannels.length - 1)],
        copyFromChannel: (dest: Float32Array, ch: number, startInChannel = 0) => {
          dest.set(
            outChannels[Math.min(ch, outChannels.length - 1)].subarray(
              startInChannel,
              startInChannel + dest.length
            )
          );
        },
        copyToChannel: (src: Float32Array, ch: number, startInChannel = 0) => {
          outChannels[Math.min(ch, outChannels.length - 1)].set(src, startInChannel);
        },
      } as unknown as AudioBuffer;
    }
  }

  const prevOffline = (globalThis as Record<string, unknown>).OfflineAudioContext;
  (globalThis as Record<string, unknown>).OfflineAudioContext = MockOfflineAudioContext;

  return {
    createdContexts,
    restore: () => {
      if (prevOffline === undefined) {
        delete (globalThis as Record<string, unknown>).OfflineAudioContext;
      } else {
        (globalThis as Record<string, unknown>).OfflineAudioContext = prevOffline;
      }
    },
  };
}

const BASE_MIXER_SETTINGS: MixerSettings = {
  bgmSelection: 'none',
  bgmVolume: 35,
  fadeInOut: true,
  autoDucking: true,
  playbackSpeed: 1.0,
  linePauseSec: 0.5,
  synthesisMode: 'segmented',
  ttsModel: 'auto',
  videoTimeSync: true,
  autoFitToSlot: true,
  keepOriginalVideoAudio: true,
  originalAudioVolume: 100,
  originalSpeechDuckLevel: 0,
};

test('normalizeLegacyBgmId strictly returns "none" for none, empty, undefined, and unknown IDs while preserving the 10 built-in tracks', () => {
  assert.equal(normalizeLegacyBgmId('none'), 'none');
  assert.equal(normalizeLegacyBgmId(''), 'none');
  assert.equal(normalizeLegacyBgmId('   '), 'none');
  assert.equal(normalizeLegacyBgmId(undefined), 'none');
  assert.equal(normalizeLegacyBgmId('non_existent_bgm_track'), 'none');

  // Legacy & custom IDs still work
  assert.equal(normalizeLegacyBgmId('bgm_khmer_lofi'), 'warm_rhodes_story');
  assert.equal(normalizeLegacyBgmId('custom_bgm_123'), 'custom_bgm_123');

  // All 10 built-in sales BGM tracks remain available when explicitly chosen
  const selectableTracks = BUILTIN_BGM_LIST.filter((b) => b.id !== 'none');
  assert.equal(selectableTracks.length, 10);
  for (const track of selectableTracks) {
    assert.equal(normalizeLegacyBgmId(track.id), track.id);
  }
});

test('resolveBgmBuffer returns null for bgmSelection "none", empty, or unrecognized IDs', async () => {
  assert.equal(await resolveBgmBuffer('none', []), null);
  assert.equal(await resolveBgmBuffer('', []), null);
  assert.equal(await resolveBgmBuffer('unknown_bgm_id', []), null);
  assert.equal(await resolveBgmBuffer('custom_bgm_missing', []), null);
});

test('computeUnionSpeechMasks covers both [targetStartSec, targetEndSec] and [ev.startSec, ev.endSec] and merges gaps < 0.35s', () => {
  const masks = computeUnionSpeechMasks({
    voiceEvents: [
      // Event starts at 2.0, ends at 3.2, while original target was [1.8, 3.5] -> union [1.74, 3.58]
      { id: 'line_1', startSec: 2.0, endSec: 3.2, durationSec: 1.2, playbackRate: 1.0 },
      // Event starts at 3.85 (rawStart = 3.79; gap from 3.58 is 0.21s < 0.35s) -> MUST merge with line_1!
      { id: 'line_2', startSec: 3.85, endSec: 4.8, durationSec: 0.95, playbackRate: 1.0 },
      // Event starts at 6.5 (rawStart = 6.44; gap from 4.88 is 1.56s >= 0.35s) -> separate mask [6.44, 7.58]
      { id: 'line_3', startSec: 6.5, endSec: 7.5, durationSec: 1.0, playbackRate: 1.0 },
    ],
    segmentTargetsById: {
      line_1: { targetStartSec: 1.8, targetEndSec: 3.5 },
      line_2: { targetStartSec: 3.9, targetEndSec: 4.7 },
      line_3: { targetStartSec: 6.5, targetEndSec: 7.2 },
    },
    totalDurationSec: 10.0,
  });

  assert.equal(masks.length, 2);
  // Merged mask 1 covers union of line_1 & line_2 with -0.06s / +0.08s padding
  assert.equal(masks[0].start, 1.74);
  assert.equal(masks[0].end, 4.88);
  // Mask 2 covers line_3 with -0.06s / +0.08s padding
  assert.equal(masks[1].start, 6.44);
  assert.equal(masks[1].end, 7.58);
});

test('computeOriginalAudioGainEnvelope drops amplitude to 0 inside speech masks and preserves 100% outside', () => {
  const masks = [
    { start: 2.0, end: 4.0 },
    { start: 6.0, end: 7.5 },
  ];

  const env = computeOriginalAudioGainEnvelope({
    masks,
    totalDurationSec: 10.0,
    originalAudioVolume: 100,
    originalSpeechDuckLevel: 0,
  });

  // Non-speech regions remain at 100% (1.0)
  assert.equal(sampleEnvelopeAtTime(env, 0.0), 1.0);
  assert.equal(sampleEnvelopeAtTime(env, 1.5), 1.0);
  assert.equal(sampleEnvelopeAtTime(env, 5.0), 1.0);
  assert.equal(sampleEnvelopeAtTime(env, 9.0), 1.0);

  // Smooth fade-out 0.06s before mask.start (midpoint at 1.97s ≈ 0.5)
  const midFadeOut = sampleEnvelopeAtTime(env, 1.97);
  assert.ok(midFadeOut > 0.45 && midFadeOut < 0.55);

  // Inside speech masks: exact 0.0 (zero original voice bleed)
  assert.equal(sampleEnvelopeAtTime(env, 2.0), 0.0);
  assert.equal(sampleEnvelopeAtTime(env, 3.0), 0.0);
  assert.equal(sampleEnvelopeAtTime(env, 4.0), 0.0);
  assert.equal(sampleEnvelopeAtTime(env, 6.0), 0.0);
  assert.equal(sampleEnvelopeAtTime(env, 7.0), 0.0);
  assert.equal(sampleEnvelopeAtTime(env, 7.5), 0.0);

  // Smooth fade-in 0.09s after mask.end (midpoint at 4.045s ≈ 0.5, full 1.0 at 4.09s)
  const midFadeIn = sampleEnvelopeAtTime(env, 4.045);
  assert.ok(midFadeIn > 0.45 && midFadeIn < 0.55);
  assert.equal(sampleEnvelopeAtTime(env, 4.09), 1.0);
});

test('computeVocalCutFilterEnvelope cuts -16dB during speech masks and stays 0dB outside', () => {
  const eqEnv = computeVocalCutFilterEnvelope({
    masks: [{ start: 2.0, end: 3.5 }],
    totalDurationSec: 6.0,
    cutDb: -16,
  });

  assert.equal(sampleEnvelopeAtTime(eqEnv, 0.5), 0);
  assert.equal(sampleEnvelopeAtTime(eqEnv, 2.0), -16);
  assert.equal(sampleEnvelopeAtTime(eqEnv, 2.8), -16);
  assert.equal(sampleEnvelopeAtTime(eqEnv, 3.5), -16);
  assert.equal(sampleEnvelopeAtTime(eqEnv, 3.65), 0);
});

test('renderStudioMix skips BGM completely when bgmSelection is "none"', async () => {
  const mock = installMockOfflineAudioContext();
  try {
    const voiceBuf = makeFakeAudioBuffer(24000, 1.0, () => 0.4);
    const result = await renderStudioMix({
      voiceSegments: [
        {
          id: 'line_1',
          buffer: voiceBuf,
          targetStartSec: 2.0,
          targetEndSec: 3.0,
          alreadyTrimmed: true,
        },
      ],
      settings: {
        ...BASE_MIXER_SETTINGS,
        bgmSelection: 'none',
        keepOriginalVideoAudio: false,
      },
      customBgmList: [],
      videoDurationSec: 5.0,
    });

    assert.equal(result.bgmUsed, false);
    assert.equal(result.hasOriginalVideoAudioMixed, false);
    // Master context should only schedule the 1 voice segment — zero BGM BufferSourceNode!
    const masterCtxRecord = mock.createdContexts[0];
    assert.equal(masterCtxRecord.sources.length, 1);
  } finally {
    mock.restore();
  }
});

test('renderStudioMix preserves 100% original video audio outside speech masks, zeroes it during speech, and keeps voiceOnly clean', async () => {
  const mock = installMockOfflineAudioContext();
  try {
    // Original video has constant +0.5 ambient signal for 8.0 seconds
    const origBuf = makeFakeAudioBuffer(44100, 8.0, () => 0.5, 2);
    // Khmer voice is silent (0.0) in this probe so we can measure exact original audio amplitude in the mix
    const silentVoiceProbe = makeFakeAudioBuffer(24000, 1.5, () => 0.0, 1);

    const result = await renderStudioMix({
      voiceSegments: [
        {
          id: 'line_1',
          buffer: silentVoiceProbe,
          targetStartSec: 2.0,
          targetEndSec: 3.8,
          alreadyTrimmed: true,
        },
      ],
      settings: {
        ...BASE_MIXER_SETTINGS,
        bgmSelection: 'none',
        keepOriginalVideoAudio: true,
        originalAudioVolume: 100,
        originalSpeechDuckLevel: 0,
      },
      customBgmList: [],
      videoDurationSec: 6.0,
      originalVideoAudioBuffer: origBuf,
    });

    assert.equal(result.bgmUsed, false);
    assert.equal(result.hasOriginalVideoAudioMixed, true);
    // Total duration honors originalVideoAudioBuffer.duration (8.0s > videoDurationSec 6.0s)
    assert.ok(result.durationSec >= 8.0);

    // Inspect mixed WAV PCM samples directly
    const mixedWav = new Uint8Array(await result.mixedBlob.arrayBuffer());
    const view = new DataView(mixedWav.buffer);
    const sampleRate = view.getUint32(24, true);
    const numChannels = view.getUint16(22, true);
    const readSampleAtSec = (sec: number): number => {
      const frame = Math.floor(sec * sampleRate);
      const byteOffset = 44 + frame * numChannels * 2;
      return view.getInt16(byteOffset, true) / 32768;
    };

    // Outside speech mask (t = 1.0s and t = 6.5s): original +0.5 signal preserved at ~100%
    assert.ok(Math.abs(readSampleAtSec(1.0) - 0.5) < 0.01);
    assert.ok(Math.abs(readSampleAtSec(6.5) - 0.5) < 0.01);

    // Inside Union Speech Mask ([1.94, 3.88]): original audio drops to exact 0.0
    assert.ok(Math.abs(readSampleAtSec(2.1)) < 0.001);
    assert.ok(Math.abs(readSampleAtSec(3.0)) < 0.001);
    assert.ok(Math.abs(readSampleAtSec(3.7)) < 0.001);

    // Voice-only context must ONLY have the voice track (no original video audio)
    const voiceOnlyCtxRecord = mock.createdContexts[1];
    assert.equal(voiceOnlyCtxRecord.sources.length, 1);
  } finally {
    mock.restore();
  }
});

test('renderStudioMix runs a single OfflineAudioContext pass and reuses voiceOnlyBlob when no original audio or BGM is active', async () => {
  const mock = installMockOfflineAudioContext();
  try {
    const voiceBuf = makeFakeAudioBuffer(24000, 1.0, (_i, t) => 0.3 * Math.sin(2 * Math.PI * 440 * t), 1);

    const result = await renderStudioMix({
      voiceSegments: [
        {
          id: 'line_solo',
          buffer: voiceBuf,
          alreadyTrimmed: true,
        },
      ],
      settings: {
        ...BASE_MIXER_SETTINGS,
        bgmSelection: 'none',
        keepOriginalVideoAudio: false,
      },
      customBgmList: [],
    });

    assert.equal(mock.createdContexts.length, 1);
    assert.equal(result.mixedBlob, result.voiceOnlyBlob);
    assert.equal(result.mixedPeaks, result.voicePeaks);
    assert.equal(result.bgmUsed, false);
    assert.equal(result.hasOriginalVideoAudioMixed, false);
  } finally {
    mock.restore();
  }
});

test('renderStudioMix in demucs mode uses unified 90%/25% gains (baseGain=0.90, speechGain=0.225) without hard-muting', async () => {
  const mock = installMockOfflineAudioContext();
  try {
    // Demucs no_vocals stem has steady +0.6 instrumental energy across the full 6s video
    const demucsStem = makeFakeAudioBuffer(44100, 6.0, () => 0.6, 2);
    const silentVoiceProbe = makeFakeAudioBuffer(24000, 1.2, () => 0.0, 1);

    const result = await renderStudioMix({
      voiceSegments: [
        {
          id: 'line_1',
          buffer: silentVoiceProbe,
          targetStartSec: 2.0,
          targetEndSec: 3.2,
          alreadyTrimmed: true,
        },
      ],
      settings: {
        ...BASE_MIXER_SETTINGS,
        keepOriginalVideoAudio: true,
        originalAudioVolume: 90,
        originalSpeechDuckLevel: 25,
      },
      customBgmList: [],
      videoDurationSec: 6.0,
      originalVideoAudioBuffer: demucsStem,
      instrumentalMode: 'demucs',
    });

    assert.equal(result.hasOriginalVideoAudioMixed, true);
    assert.equal(result.instrumentalMode, 'demucs');
    // Demucs stem is already vocal-free so no speech-band peaking filter is needed
    const masterCtxRecord = mock.createdContexts[0];
    assert.equal(masterCtxRecord.biquadFilters.length, 0);

    const mixedWav = new Uint8Array(await result.mixedBlob.arrayBuffer());
    const view = new DataView(mixedWav.buffer);
    const sampleRate = view.getUint32(24, true);
    const numChannels = view.getUint16(22, true);
    const readSampleAtSec = (sec: number): number => {
      const frame = Math.floor(sec * sampleRate);
      const byteOffset = 44 + frame * numChannels * 2;
      return view.getInt16(byteOffset, true) / 32768;
    };

    // Outside speech (1.0s & 5.0s): 0.60 * 0.90 = 0.54
    assert.ok(Math.abs(readSampleAtSec(1.0) - 0.54) < 0.015);
    assert.ok(Math.abs(readSampleAtSec(5.0) - 0.54) < 0.015);

    // Inside speech (2.6s): 0.60 * (0.90 * 0.25) = 0.135
    const insideAmp = readSampleAtSec(2.6);
    assert.ok(
      Math.abs(insideAmp - 0.135) < 0.015,
      `Expected Demucs ducked amplitude ~0.135 (90% * 25% of 0.6), got ${insideAmp}`
    );
  } finally {
    mock.restore();
  }
});

test('renderStudioMix in vad_mute mode expands speech mask via VAD and forces exact 0.0 when originalSpeechDuckLevel === 0', async () => {
  const mock = installMockOfflineAudioContext();
  try {
    // Speech (1000Hz) extends 0.25s PAST Gemini targetEndSec (3.0 -> 3.25s) and 0.25s BEFORE targetStartSec (2.0 -> 1.75s)
    const origBuf = makeFakeAudioBuffer(
      44100,
      6.0,
      (_i, t) => {
        if (t >= 1.75 && t <= 3.25) {
          return 0.45 * Math.sin(2 * Math.PI * 1000 * t);
        }
        return 0.4; // outside speech: ambient sound
      },
      1
    );
    const silentVoiceProbe = makeFakeAudioBuffer(24000, 1.0, () => 0.0, 1);

    const result = await renderStudioMix({
      voiceSegments: [
        {
          id: 'line_1',
          buffer: silentVoiceProbe,
          targetStartSec: 2.0,
          targetEndSec: 3.0,
          alreadyTrimmed: true,
        },
      ],
      settings: {
        ...BASE_MIXER_SETTINGS,
        keepOriginalVideoAudio: true,
        originalAudioVolume: 90,
        originalSpeechDuckLevel: 0,
      },
      customBgmList: [],
      videoDurationSec: 6.0,
      originalVideoAudioBuffer: origBuf,
      instrumentalMode: 'vad_mute',
    });

    assert.equal(result.hasOriginalVideoAudioMixed, true);
    assert.equal(result.instrumentalMode, 'vad_mute');
    assert.equal(mock.createdContexts[0].biquadFilters.length, 0);

    const mixedWav = new Uint8Array(await result.mixedBlob.arrayBuffer());
    const view = new DataView(mixedWav.buffer);
    const sampleRate = view.getUint32(24, true);
    const numChannels = view.getUint16(22, true);
    const readSampleAtSec = (sec: number): number => {
      const frame = Math.floor(sec * sampleRate);
      const byteOffset = 44 + frame * numChannels * 2;
      return view.getInt16(byteOffset, true) / 32768;
    };

    // Outside speech (0.8s & 5.0s): ambient 0.4 * 0.90 = 0.36 preserved
    assert.ok(Math.abs(readSampleAtSec(0.8) - 0.36) < 0.015);
    assert.ok(Math.abs(readSampleAtSec(5.0) - 0.36) < 0.015);

    // Inside shifted speech head (1.80s), middle (2.50s), AND shifted tail (3.20s): forced to exact 0.0!
    assert.ok(Math.abs(readSampleAtSec(1.8)) < 0.002, `Head bleed at 1.8s: ${readSampleAtSec(1.8)}`);
    assert.ok(Math.abs(readSampleAtSec(2.5)) < 0.002, `Mid bleed at 2.5s: ${readSampleAtSec(2.5)}`);
    assert.ok(Math.abs(readSampleAtSec(3.2)) < 0.002, `Tail bleed at 3.2s: ${readSampleAtSec(3.2)}`);
  } finally {
    mock.restore();
  }
});

test('renderStudioMix in vad_mute mode strictly forces exact 0.0 inside VAD masks with zero EQ filters even when originalSpeechDuckLevel = 25', async () => {
  const mock = installMockOfflineAudioContext();
  try {
    const origBuf = makeFakeAudioBuffer(44100, 6.0, () => 0.4, 1);
    const silentVoiceProbe = makeFakeAudioBuffer(24000, 1.0, () => 0.0, 1);

    const result = await renderStudioMix({
      voiceSegments: [
        {
          id: 'line_1',
          buffer: silentVoiceProbe,
          targetStartSec: 2.0,
          targetEndSec: 3.0,
          alreadyTrimmed: true,
        },
      ],
      settings: {
        ...BASE_MIXER_SETTINGS,
        keepOriginalVideoAudio: true,
        originalAudioVolume: 90,
        originalSpeechDuckLevel: 25,
      },
      customBgmList: [],
      videoDurationSec: 6.0,
      originalVideoAudioBuffer: origBuf,
      instrumentalMode: 'vad_mute',
    });

    assert.equal(result.instrumentalMode, 'vad_mute');
    assert.equal(mock.createdContexts[0].biquadFilters.length, 0);

    const mixedWav = new Uint8Array(await result.mixedBlob.arrayBuffer());
    const view = new DataView(mixedWav.buffer);
    const sampleRate = view.getUint32(24, true);
    const numChannels = view.getUint16(22, true);
    const readSampleAtSec = (sec: number): number => {
      const frame = Math.floor(sec * sampleRate);
      const byteOffset = 44 + frame * numChannels * 2;
      return view.getInt16(byteOffset, true) / 32768;
    };

    // Outside speech: 0.4 * 0.90 = 0.36; inside speech: strictly 0.0 (zero mono vocal bleed!)
    assert.ok(Math.abs(readSampleAtSec(0.5) - 0.36) < 0.015);
    assert.ok(Math.abs(readSampleAtSec(2.5)) < 0.002);
    assert.ok(Math.abs(readSampleAtSec(5.0) - 0.36) < 0.015);
  } finally {
    mock.restore();
  }
});

test('computeInstrumentalGainEnvelope uses 90%/25% for demucs & stereo_cancel while forcing exact 0.0 for vad_mute', () => {
  const demucsEnv = computeInstrumentalGainEnvelope({
    mode: 'demucs',
    masks: [{ start: 2.0, end: 3.5 }],
    totalDurationSec: 6.0,
    originalAudioVolume: 90,
    originalSpeechDuckLevel: 25,
  });
  assert.ok(Math.abs(sampleEnvelopeAtTime(demucsEnv, 0.5) - 0.9) < 0.0001);
  assert.ok(Math.abs(sampleEnvelopeAtTime(demucsEnv, 2.5) - 0.225) < 0.0001);

  const stereoEnv = computeInstrumentalGainEnvelope({
    mode: 'stereo_cancel',
    masks: [{ start: 2.0, end: 3.5 }],
    totalDurationSec: 6.0,
    originalAudioVolume: 90,
    originalSpeechDuckLevel: 25,
  });
  assert.ok(Math.abs(sampleEnvelopeAtTime(stereoEnv, 0.5) - 0.9) < 0.0001);
  assert.ok(Math.abs(sampleEnvelopeAtTime(stereoEnv, 2.5) - 0.225) < 0.0001);
  assert.ok(Math.abs(sampleEnvelopeAtTime(stereoEnv, 5.0) - 0.9) < 0.0001);

  const vadEnv = computeInstrumentalGainEnvelope({
    mode: 'vad_mute',
    masks: [{ start: 2.0, end: 3.5 }],
    totalDurationSec: 6.0,
    originalAudioVolume: 90,
    originalSpeechDuckLevel: 25,
  });
  assert.ok(Math.abs(sampleEnvelopeAtTime(vadEnv, 0.5) - 0.9) < 0.0001);
  assert.equal(sampleEnvelopeAtTime(vadEnv, 2.5), 0);
  assert.ok(Math.abs(sampleEnvelopeAtTime(vadEnv, 5.0) - 0.9) < 0.0001);
});

test('getOrDecodeCachedAudioBuffer returns seeded buffer in 0ms without re-decoding and clearDecodedAudioCache(file) evicts only that file', async () => {
  clearDecodedAudioCache();
  const fakeFileA = {
    name: 'demo_clip_a.mp4',
    size: 4096,
    lastModified: 1700000000000,
    arrayBuffer: async () => {
      throw new Error('Should not call arrayBuffer when cache is seeded');
    },
  } as unknown as File;
  const fakeFileB = {
    name: 'demo_clip_b.mp4',
    size: 8192,
    lastModified: 1700000005000,
    arrayBuffer: async () => {
      throw new Error('Should not call arrayBuffer when cache is seeded');
    },
  } as unknown as File;

  const seededA = makeFakeAudioBuffer(44100, 2.5, () => 0.1, 2);
  const seededB = makeFakeAudioBuffer(44100, 3.0, () => 0.2, 2);
  seedDecodedAudioCache(fakeFileA, seededA);
  seedDecodedAudioCache(fakeFileB, seededB);
  assert.equal(getDecodedAudioCacheSize(), 2);

  const retrievedA = await getOrDecodeCachedAudioBuffer(fakeFileA);
  assert.equal(retrievedA, seededA);

  // Evict ONLY file A — file B MUST remain cached
  clearDecodedAudioCache(fakeFileA);
  assert.equal(getDecodedAudioCacheSize(), 1);
  const retrievedB = await getOrDecodeCachedAudioBuffer(fakeFileB);
  assert.equal(retrievedB, seededB);

  // Calling without arguments clears everything
  clearDecodedAudioCache();
  assert.equal(getDecodedAudioCacheSize(), 0);
});

test('renderStudioMix single-pass voice-only path outputs 44.1kHz WAV and preserves full videoDurationSec', async () => {
  const mock = installMockOfflineAudioContext();
  try {
    const voiceBuf = makeFakeAudioBuffer(24000, 1.2, (_i, t) => 0.35 * Math.sin(2 * Math.PI * 330 * t), 1);

    const result = await renderStudioMix({
      voiceSegments: [
        {
          id: 'line_short',
          buffer: voiceBuf,
          targetStartSec: 0.5,
          targetEndSec: 1.7,
          alreadyTrimmed: true,
        },
      ],
      settings: {
        ...BASE_MIXER_SETTINGS,
        bgmSelection: 'none',
        keepOriginalVideoAudio: false,
      },
      customBgmList: [],
      videoDurationSec: 7.5,
    });

    assert.equal(mock.createdContexts.length, 1);
    assert.equal(mock.createdContexts[0].sampleRate, 44100);
    assert.ok(result.durationSec >= 7.5, `Expected duration >= 7.5s, got ${result.durationSec}`);

    const wavBytes = new Uint8Array(await result.mixedBlob.arrayBuffer());
    const view = new DataView(wavBytes.buffer);
    assert.equal(view.getUint32(24, true), 44100);
  } finally {
    mock.restore();
  }
});
