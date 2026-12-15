import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_WAV_MAX_SAMPLE_RATE,
  DEFAULT_MAX_CHUNK_SEC,
  DEFAULT_MIN_CHUNK_SEC,
  downsampleMonoSamplesLinear,
  findSilenceSplitPoints,
  LONG_MEDIA_CHUNK_THRESHOLD_SEC,
  mergeChunkedMediaResponses,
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

test('mergeChunkedMediaResponses clamps hallucinated chunk timestamps to durationSeconds and prevents cross-chunk overlap', () => {
  const parseSec = (mmss: string): number => {
    const [m, s] = mmss.split(':').map(Number);
    return m * 60 + s;
  };

  const merged = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      durationSeconds: 30,
      response: {
        detectedMode: 'single',
        speakerCount: 1,
        title: 'Chunk Clamp Test',
        characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' }],
        segments: [
          {
            speakerId: 'spk_1',
            startTime: '00:28.5',
            // Hallucinated +4s past chunk end (30s)
            endTime: '00:34.0',
            khmerText: 'សួស្តីបងប្អូន!',
            vietnameseText: 'Xin chào mọi người!',
          },
        ],
      },
    },
    {
      offsetSeconds: 30,
      durationSeconds: 28,
      response: {
        detectedMode: 'single',
        speakerCount: 1,
        characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' }],
        segments: [
          {
            speakerId: 'spk_1',
            startTime: '00:00.0',
            endTime: '00:02.5',
            khmerText: 'ថ្ងៃនេះយើងមានផលិតផលថ្មី។',
            vietnameseText: 'Hôm nay chúng ta có sản phẩm mới.',
          },
          {
            speakerId: 'spk_1',
            // Hallucinated start/end beyond chunk 2 duration (30 + 28 = 58s)
            startTime: '00:29.5',
            endTime: '00:35.0',
            khmerText: 'អរគុណច្រើន!',
            vietnameseText: 'Cảm ơn nhiều!',
          },
        ],
      },
    },
  ]);

  assert.equal(merged.segments?.length, 3);
  const seg0Start = parseSec(merged.segments![0].startTime!);
  const seg0End = parseSec(merged.segments![0].endTime!);
  const seg1Start = parseSec(merged.segments![1].startTime!);
  const seg1End = parseSec(merged.segments![1].endTime!);
  const seg2Start = parseSec(merged.segments![2].startTime!);
  const seg2End = parseSec(merged.segments![2].endTime!);

  // Chunk 1 segment end clamped <= 30.15s (and smoothed cleanly against Chunk 2 start at 30.0s)
  assert.ok(seg0End <= 30.2, `Expected seg0End <= 30.2s, got ${seg0End}`);
  assert.ok(seg0End >= seg0Start + 0.25);
  // Zero overlap across Chunk 1 -> Chunk 2 boundary
  assert.ok(seg1Start >= seg0End - 0.01, `Expected non-overlapping boundary: seg0End=${seg0End}, seg1Start=${seg1Start}`);
  assert.ok(seg1End >= seg1Start + 0.25);
  // Chunk 2 tail segment clamped near 30 + 28 + 0.15 = 58.15s with >= 0.25s span
  assert.ok(seg2Start <= 58.2, `Expected seg2Start <= 58.2s, got ${seg2Start}`);
  assert.ok(seg2End <= 58.5, `Expected seg2End <= 58.5s, got ${seg2End}`);
  // After 0.1s MM:SS.d formatting (57.90 -> 57.9, 58.15 -> 58.1), span is >= 0.2s
  assert.ok(seg2End >= seg2Start + 0.19, `Expected seg2 span >= 0.20s, got ${(seg2End - seg2Start).toFixed(3)}s`);
});
