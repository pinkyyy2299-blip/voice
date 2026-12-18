import test from 'node:test';
import assert from 'node:assert/strict';
import { TIME_STRETCH_MAX_RATE, timeStretchAudioBuffer } from './timeStretcher';

class MockAudioBuffer {
  readonly sampleRate: number;
  readonly length: number;
  readonly duration: number;
  readonly numberOfChannels: number;
  private readonly channels: Float32Array[];

  constructor(options: { numberOfChannels?: number; length: number; sampleRate: number }) {
    this.numberOfChannels = Math.max(1, options.numberOfChannels ?? 1);
    this.length = Math.max(0, Math.floor(options.length));
    this.sampleRate = options.sampleRate;
    this.duration = this.length / this.sampleRate;
    this.channels = Array.from(
      { length: this.numberOfChannels },
      () => new Float32Array(this.length)
    );
  }

  getChannelData(channel: number): Float32Array {
    return this.channels[channel];
  }

  copyFromChannel(destination: Float32Array, channelNumber: number, startInChannel = 0): void {
    destination.set(
      this.channels[channelNumber].subarray(startInChannel, startInChannel + destination.length)
    );
  }

  copyToChannel(source: Float32Array, channelNumber: number, startInChannel = 0): void {
    this.channels[channelNumber].set(source, startInChannel);
  }
}

function withMockAudioBuffer<T>(fn: () => T): T {
  const g = globalThis as unknown as { AudioBuffer?: unknown };
  const prev = g.AudioBuffer;
  g.AudioBuffer = MockAudioBuffer;
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete g.AudioBuffer;
    } else {
      g.AudioBuffer = prev;
    }
  }
}

function createSineBuffer(params: {
  sampleRate: number;
  durationSec: number;
  freqHz: number;
  channels?: number;
  amplitude?: number;
}): AudioBuffer {
  const { sampleRate, durationSec, freqHz, channels = 1, amplitude = 0.45 } = params;
  const length = Math.round(sampleRate * durationSec);
  const buf = new MockAudioBuffer({ numberOfChannels: channels, length, sampleRate });
  for (let ch = 0; ch < channels; ch++) {
    const data = buf.getChannelData(ch);
    const phaseOffset = ch * 0.4;
    for (let i = 0; i < length; i++) {
      data[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate + phaseOffset);
    }
  }
  return buf as unknown as AudioBuffer;
}

/**
 * Estimates fundamental frequency in Hz over the middle 60% of a signal via zero-crossing rate.
 */
function estimatePitchHzByZeroCrossings(samples: Float32Array, sampleRate: number): number {
  const start = Math.floor(samples.length * 0.2);
  const end = Math.floor(samples.length * 0.8);
  let risingCrossings = 0;
  for (let i = start + 1; i < end; i++) {
    if (samples[i - 1] <= 0 && samples[i] > 0) {
      risingCrossings++;
    }
  }
  const spanSec = (end - start) / sampleRate;
  return spanSec > 0 ? risingCrossings / spanSec : 0;
}

test('timeStretchAudioBuffer passes through unchanged when |rate - 1| <= 0.02', () => {
  withMockAudioBuffer(() => {
    const src = createSineBuffer({ sampleRate: 24000, durationSec: 1.0, freqHz: 200 });
    assert.equal(timeStretchAudioBuffer(src, 1.0), src);
    assert.equal(timeStretchAudioBuffer(src, 1.015), src);
    assert.equal(timeStretchAudioBuffer(src, 0.985), src);
  });
});

test('timeStretchAudioBuffer compresses 2s 200Hz sine at 1.3x while preserving pitch (~200Hz, no chipmunk shift) and clean amplitude', () => {
  withMockAudioBuffer(() => {
    const sampleRate = 24000;
    const src = createSineBuffer({ sampleRate, durationSec: 2.0, freqHz: 200, amplitude: 0.5 });
    const stretched = timeStretchAudioBuffer(src, 1.3);

    assert.notEqual(stretched, src);
    const expectedDuration = 2.0 / 1.3;
    assert.ok(
      Math.abs(stretched.duration - expectedDuration) <= 0.03,
      `Expected duration ~${expectedDuration.toFixed(3)}s, got ${stretched.duration.toFixed(3)}s`
    );

    const out = stretched.getChannelData(0);
    let peak = 0;
    let hasInvalid = false;
    for (let i = 0; i < out.length; i++) {
      const v = out[i];
      if (!Number.isFinite(v)) {
        hasInvalid = true;
        break;
      }
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    assert.equal(hasInvalid, false, 'Output must not contain NaN or Infinity');
    assert.ok(peak >= 0.35 && peak <= 0.99, `Expected clean amplitude without clipping, got peak=${peak.toFixed(3)}`);

    // Pitch must stay close to 200Hz (naive resampling at 1.3x would shift pitch up to 260Hz!)
    const estimatedHz = estimatePitchHzByZeroCrossings(out, sampleRate);
    assert.ok(
      Math.abs(estimatedHz - 200) <= 10,
      `Expected preserved pitch ~200Hz, got ${estimatedHz.toFixed(1)}Hz`
    );
  });
});

test('timeStretchAudioBuffer expands 1.5s 220Hz stereo buffer at 0.85x with phase-locked stereo channels and preserved pitch', () => {
  withMockAudioBuffer(() => {
    const sampleRate = 24000;
    const src = createSineBuffer({
      sampleRate,
      durationSec: 1.5,
      freqHz: 220,
      channels: 2,
      amplitude: 0.4,
    });
    const stretched = timeStretchAudioBuffer(src, 0.85);

    assert.equal(stretched.numberOfChannels, 2);
    const expectedDuration = 1.5 / 0.85;
    assert.ok(
      Math.abs(stretched.duration - expectedDuration) <= 0.035,
      `Expected duration ~${expectedDuration.toFixed(3)}s, got ${stretched.duration.toFixed(3)}s`
    );

    for (let ch = 0; ch < 2; ch++) {
      const data = stretched.getChannelData(ch);
      const hz = estimatePitchHzByZeroCrossings(data, sampleRate);
      assert.ok(
        Math.abs(hz - 220) <= 10,
        `Channel ${ch} pitch drifted: expected ~220Hz, got ${hz.toFixed(1)}Hz`
      );
      assert.ok(data.every((v) => Number.isFinite(v) && Math.abs(v) <= 1.0));
    }
  });
});

test('timeStretchAudioBuffer supports anti-domino 1.50x compression while preserving vocal pitch', () => {
  assert.equal(TIME_STRETCH_MAX_RATE, 1.5);
  withMockAudioBuffer(() => {
    const sampleRate = 24000;
    const src = createSineBuffer({ sampleRate, durationSec: 2.0, freqHz: 200, amplitude: 0.45 });
    const stretched = timeStretchAudioBuffer(src, 1.5);

    const expectedDuration = 2.0 / 1.5;
    assert.ok(
      Math.abs(stretched.duration - expectedDuration) <= 0.035,
      `Expected duration ~${expectedDuration.toFixed(3)}s, got ${stretched.duration.toFixed(3)}s`
    );
    const out = stretched.getChannelData(0);
    const hz = estimatePitchHzByZeroCrossings(out, sampleRate);
    assert.ok(
      Math.abs(hz - 200) <= 12,
      `Expected preserved pitch ~200Hz at 1.50x compression, got ${hz.toFixed(1)}Hz`
    );
  });
});

