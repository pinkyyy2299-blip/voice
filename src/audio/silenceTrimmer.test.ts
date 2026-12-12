import test from 'node:test';
import assert from 'node:assert/strict';
import { findSpeechTrimBounds } from './silenceTrimmer';

test('findSpeechTrimBounds strips leading and trailing silence below threshold while keeping natural padding', () => {
  const sampleRate = 1000;
  // 2.0 seconds total: 0.5s silence, 1.0s active speech (amp 0.35), 0.5s silence
  const mono = new Float32Array(2000);
  for (let i = 500; i < 1500; i++) {
    mono[i] = 0.35 * Math.sin(i * 0.2);
  }
  // Inject quiet noise floor below 0.01 threshold
  mono[100] = 0.004;
  mono[1850] = -0.005;

  const bounds = findSpeechTrimBounds([mono], sampleRate, {
    threshold: 0.01,
    padStartSec: 0.02,
    padEndSec: 0.03,
    minDurationSec: 0.1,
  });

  // First loud sample is at index 500 -> padded start 480 (0.48s trimmed)
  // Last loud sample is near 1499 -> padded end ~1530 (0.47s trimmed)
  assert.ok(bounds.startFrame >= 475 && bounds.startFrame <= 485);
  assert.ok(bounds.endFrame >= 1520 && bounds.endFrame <= 1535);
  assert.ok(bounds.trimmedLeadingSec >= 0.47);
  assert.ok(bounds.trimmedTrailingSec >= 0.46);
  assert.ok(bounds.trimmedFrames < 1100 && bounds.trimmedFrames > 1000);
});

test('findSpeechTrimBounds checks all stereo channels and keeps speech on right channel', () => {
  const sampleRate = 1000;
  const left = new Float32Array(1000);
  const right = new Float32Array(1000);
  for (let i = 300; i < 700; i++) {
    right[i] = 0.2;
  }

  const bounds = findSpeechTrimBounds([left, right], sampleRate, {
    threshold: 0.01,
    padStartSec: 0.01,
    padEndSec: 0.02,
  });

  assert.equal(bounds.startFrame, 290);
  assert.equal(bounds.endFrame, 720);
});

test('findSpeechTrimBounds preserves entire buffer safely when completely silent', () => {
  const sampleRate = 1000;
  const silent = new Float32Array(800);
  const bounds = findSpeechTrimBounds([silent], sampleRate);

  assert.equal(bounds.startFrame, 0);
  assert.equal(bounds.endFrame, 800);
  assert.equal(bounds.trimmedFrames, 800);
  assert.equal(bounds.trimmedLeadingSec, 0);
  assert.equal(bounds.trimmedTrailingSec, 0);
});

test('findSpeechTrimBounds preserves minDurationSec even when loud speech starts near buffer tail', () => {
  const sampleRate = 1000;
  const mono = new Float32Array(500);
  // Short syllable right at the very end [480..495]
  for (let i = 480; i < 495; i++) {
    mono[i] = 0.5;
  }

  const bounds = findSpeechTrimBounds([mono], sampleRate, {
    threshold: 0.01,
    padStartSec: 0.01,
    padEndSec: 0.01,
    minDurationSec: 0.12, // 120 frames
  });

  assert.equal(bounds.endFrame, 500);
  assert.equal(bounds.trimmedFrames, 120);
  assert.equal(bounds.startFrame, 380);
});

