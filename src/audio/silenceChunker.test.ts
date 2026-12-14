import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_WAV_MAX_SAMPLE_RATE,
  DEFAULT_MAX_CHUNK_SEC,
  DEFAULT_MIN_CHUNK_SEC,
  downsampleMonoSamplesLinear,
  findSilenceSplitPoints,
  LONG_MEDIA_CHUNK_THRESHOLD_SEC,
  splitMonoSamplesIntoWavChunks,
} from './silenceChunker';

test('splitMonoSamplesIntoWavChunks linearly downsamples >12kHz mono slices to 12000 Hz WAV header & compact size', async () => {
  assert.equal(LONG_MEDIA_CHUNK_THRESHOLD_SEC, 40);
  assert.equal(DEFAULT_MIN_CHUNK_SEC, 25);
  assert.equal(DEFAULT_MAX_CHUNK_SEC, 35);
  assert.equal(CHUNK_WAV_MAX_SAMPLE_RATE, 12000);

  const sourceRate = 16000;
  const totalSec = 62;
  const samples = new Float32Array(sourceRate * totalSec);
  for (let i = 0; i < samples.length; i++) {
    const t = i / sourceRate;
    samples[i] = t >= 30 && t <= 32 ? 0 : Math.sin((2 * Math.PI * 300 * i) / sourceRate) * 0.3;
  }

  const chunks = splitMonoSamplesIntoWavChunks(samples, sourceRate);
  assert.equal(chunks.length, 2);

  for (const chunk of chunks) {
    assert.equal(chunk.sampleRate, 12000);
    // Verify RIFF/WAVE header sampleRate field at byte offset 24 is exactly 12000
    const ab = await chunk.wavBlob.arrayBuffer();
    const view = new DataView(ab);
    assert.equal(view.getUint32(24, true), 12000);
    // 12kHz 16-bit mono is ~24,000 bytes/sec (~25% smaller than 16kHz 32,000 bytes/sec)
    const expectedDataBytes = Math.round(chunk.durationSeconds * 12000) * 2;
    assert.ok(Math.abs(chunk.sizeBytes - (44 + expectedDataBytes)) <= 4096);
  }

  // Verify downsampleMonoSamplesLinear passes through <=12000 Hz without resizing
  const samples12k = new Float32Array([0.1, 0.2, 0.3, 0.4]);
  assert.equal(downsampleMonoSamplesLinear(samples12k, 12000, 12000), samples12k);
  const downsampled = downsampleMonoSamplesLinear(new Float32Array(16000), 16000, 12000);
  assert.equal(downsampled.length, 12000);
});

test('findSilenceSplitPoints splits 42s, 45s, and 50s audio cleanly without inverting search bounds', () => {
  const sampleRate = 8000;
  const cases = [
    { totalSec: 42, silenceAt: 21 }, // Triggers remainingSec < minChunkSec + round(maxChunkSec * 0.5)
    { totalSec: 45, silenceAt: 27 }, // Normal [25, 35] window with minTailSec = 10
    { totalSec: 50, silenceAt: 26 }, // Normal [25, 35] window
  ];

  for (const { totalSec, silenceAt } of cases) {
    const samples = new Float32Array(sampleRate * totalSec);
    for (let i = 0; i < samples.length; i++) {
      const t = i / sampleRate;
      samples[i] =
        t >= silenceAt - 0.8 && t <= silenceAt + 0.8
          ? 0
          : Math.sin((2 * Math.PI * 240 * i) / sampleRate) * 0.25;
    }

    const splits = findSilenceSplitPoints(samples, sampleRate);
    assert.equal(splits.length, 1, `Expected 1 split for ${totalSec}s audio`);
    assert.ok(
      splits[0] >= silenceAt - 1.5 && splits[0] <= silenceAt + 1.5,
      `Expected split near ${silenceAt}s for ${totalSec}s audio, got ${splits[0]}s`
    );

    const chunks = splitMonoSamplesIntoWavChunks(samples, sampleRate);
    assert.equal(chunks.length, 2);
    assert.ok(chunks[0].durationSeconds >= 15 && chunks[0].durationSeconds <= 35);
    assert.ok(chunks[1].durationSeconds >= 15 && chunks[1].durationSeconds <= 35);
  }
});
