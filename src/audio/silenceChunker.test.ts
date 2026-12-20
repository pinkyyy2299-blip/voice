import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySingleSpeakerDominanceGuard,
  applyVocalBandpassFilter,
  CHUNK_WAV_MAX_SAMPLE_RATE,
  DEFAULT_MAX_CHUNK_SEC,
  DEFAULT_MIN_CHUNK_SEC,
  downsampleMonoSamplesLinear,
  findSilenceSplitPoints,
  LONG_MEDIA_CHUNK_THRESHOLD_SEC,
  mergeChunkedMediaResponses,
  snapSegmentsToSpeechOnset,
  splitMonoSamplesIntoWavChunks,
} from './silenceChunker';

test('splitMonoSamplesIntoWavChunks linearly downsamples >12kHz mono slices to 12000 Hz WAV header & compact size', async () => {
  assert.equal(LONG_MEDIA_CHUNK_THRESHOLD_SEC, 60);
  assert.equal(DEFAULT_MIN_CHUNK_SEC, 18);
  assert.equal(DEFAULT_MAX_CHUNK_SEC, 24);
  assert.equal(CHUNK_WAV_MAX_SAMPLE_RATE, 12000);

  const sourceRate = 16000;
  const totalSec = 59;
  const samples = new Float32Array(sourceRate * totalSec);
  for (let i = 0; i < samples.length; i++) {
    const t = i / sourceRate;
    const inSilence1 = t >= 19.5 && t <= 20.5;
    const inSilence2 = t >= 39.5 && t <= 40.5;
    samples[i] = inSilence1 || inSilence2 ? 0 : Math.sin((2 * Math.PI * 300 * i) / sourceRate) * 0.3;
  }

  const chunks = splitMonoSamplesIntoWavChunks(samples, sourceRate);
  assert.equal(chunks.length, 3);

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

test('findSilenceSplitPoints splits 34s, 42s, and 50s audio cleanly under 18-24s bounds without inverting search bounds', () => {
  const sampleRate = 8000;
  const cases = [
    { totalSec: 34, silenceAt: 18, expectedSplits: 1 },
    { totalSec: 42, silenceAt: 21, expectedSplits: 1 },
    { totalSec: 50, silenceAt: 20, expectedSplits: 2 },
  ];

  for (const { totalSec, silenceAt, expectedSplits } of cases) {
    const samples = new Float32Array(sampleRate * totalSec);
    for (let i = 0; i < samples.length; i++) {
      const t = i / sampleRate;
      const inSil1 = t >= silenceAt - 0.8 && t <= silenceAt + 0.8;
      const inSil2 = expectedSplits === 2 && t >= 38.2 && t <= 39.8;
      samples[i] =
        inSil1 || inSil2
          ? 0
          : Math.sin((2 * Math.PI * 240 * i) / sampleRate) * 0.25;
    }

    const splits = findSilenceSplitPoints(samples, sampleRate);
    assert.equal(splits.length, expectedSplits, `Expected ${expectedSplits} split(s) for ${totalSec}s audio`);
    assert.ok(
      splits[0] >= silenceAt - 1.5 && splits[0] <= silenceAt + 1.5,
      `Expected first split near ${silenceAt}s for ${totalSec}s audio, got ${splits[0]}s`
    );

    const chunks = splitMonoSamplesIntoWavChunks(samples, sampleRate);
    assert.equal(chunks.length, expectedSplits + 1);
    for (const ch of chunks) {
      assert.ok(
        ch.durationSeconds >= 10 && ch.durationSeconds <= 25,
        `Unexpected chunk duration ${ch.durationSeconds}s for ${totalSec}s audio`
      );
    }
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
  // After 0.1s MM:SS.d formatting, span is >= 0.2s
  assert.ok(seg2End >= seg2Start + 0.19, `Expected seg2 span >= 0.20s, got ${(seg2End - seg2Start).toFixed(3)}s`);
});

test('mergeChunkedMediaResponses proportionally rescales drifted local timestamps instead of crushing trailing lines', () => {
  const parseSec = (mmss: string): number => {
    const [m, s] = mmss.split(':').map(Number);
    return m * 60 + s;
  };

  // Chunk is 20.0s long, but LLM drifted linearly up to 24.0s (scale = 20 / 24 = 0.8333)
  const merged = mergeChunkedMediaResponses([
    {
      offsetSeconds: 20,
      durationSeconds: 20,
      response: {
        detectedMode: 'single',
        speakerCount: 1,
        title: 'Drift Rescale Test',
        characters: [{ id: 'spk_1', name: 'MC', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' }],
        segments: [
          {
            speakerId: 'spk_1',
            startTime: '00:00.0',
            endTime: '00:12.0',
            khmerText: 'សួស្តីបងប្អូនទាំងអស់គ្នា។',
            vietnameseText: 'Xin chào mọi người.',
          },
          {
            speakerId: 'spk_1',
            startTime: '00:18.0',
            endTime: '00:24.0',
            khmerText: 'អរគុណដែលបានទស្សនាវីដេអូនេះ។',
            vietnameseText: 'Cảm ơn đã xem video này.',
          },
        ],
      },
    },
  ]);

  assert.equal(merged.segments?.length, 2);
  const seg0End = parseSec(merged.segments![0].endTime!);
  const seg1Start = parseSec(merged.segments![1].startTime!);
  const seg1End = parseSec(merged.segments![1].endTime!);

  // 12.0 * (20/24) = 10.0 -> global 30.0s
  assert.ok(Math.abs(seg0End - 30.0) <= 0.15, `Expected seg0End ~30.0s, got ${seg0End}`);
  // 18.0 * (20/24) = 15.0 -> global 35.0s; 24.0 * (20/24) = 20.0 -> global 40.0s (full 5s span preserved, NOT crushed!)
  assert.ok(Math.abs(seg1Start - 35.0) <= 0.15, `Expected seg1Start ~35.0s, got ${seg1Start}`);
  assert.ok(Math.abs(seg1End - 40.0) <= 0.15, `Expected seg1End ~40.0s, got ${seg1End}`);
  assert.ok(seg1End - seg1Start >= 4.5);
});

test('snapSegmentsToSpeechOnset snaps silent startTime to nearest real VAD speech onset without overlapping neighbors', () => {
  const sr = 16000;
  const totalSec = 10.0;
  const mono = new Float32Array(sr * totalSec);

  // Real speech bursts at [1.60s, 3.00s] and [4.50s, 6.20s]
  for (let i = 0; i < mono.length; i++) {
    const t = i / sr;
    const inBurst1 = t >= 1.6 && t <= 3.0;
    const inBurst2 = t >= 4.5 && t <= 6.2;
    if (inBurst1 || inBurst2) {
      mono[i] = 0.28 * Math.sin(2 * Math.PI * 520 * t);
    }
  }

  const parseSec = (mmss: string): number => {
    const [m, s] = mmss.split(':').map(Number);
    return m * 60 + s;
  };

  // Segment 1 reported 0.8s too early (00:00.8 in pure silence) -> should snap near 00:01.6
  // Segment 2 already starts on active speech (00:04.6) -> should stay untouched at 00:04.6
  const snapped = snapSegmentsToSpeechOnset(
    [
      { startTime: '00:00.8', endTime: '00:02.2', khmerText: 'សួស្តីបង។' },
      { startTime: '00:04.6', endTime: '00:06.1', khmerText: 'អរគុណច្រើន។' },
    ],
    mono,
    sr
  );

  assert.equal(snapped.length, 2);
  const s0Start = parseSec(snapped[0].startTime!);
  const s0End = parseSec(snapped[0].endTime!);
  const s1Start = parseSec(snapped[1].startTime!);

  assert.ok(
    Math.abs(s0Start - 1.6) <= 0.1,
    `Expected seg0 start snapped near 1.60s, got ${s0Start}`
  );
  assert.ok(s0End <= s1Start - 0.05, `Expected non-overlap: s0End=${s0End}, s1Start=${s1Start}`);
  assert.equal(snapped[1].startTime, '00:04.6');
});

test('snapSegmentsToSpeechOnset uses 300-3200Hz vocal band-pass and local BGM floor to snap speech onset despite loud BGM', () => {
  const sr = 16000;
  const totalSec = 8.0;
  const mono = new Float32Array(sr * totalSec);

  // Continuous background music (80Hz bass + 600Hz soft pad with RMS ~0.045) throughout the entire clip,
  // plus real human speech formant burst (900Hz + 1500Hz, amplitude 0.30) starting at t = 2.40s.
  for (let i = 0; i < mono.length; i++) {
    const t = i / sr;
    const bassBgm = 0.08 * Math.sin(2 * Math.PI * 80 * t);
    const padBgm = 0.035 * Math.sin(2 * Math.PI * 600 * t);
    const speech =
      t >= 2.4 && t <= 4.0
        ? 0.28 * Math.sin(2 * Math.PI * 950 * t) + 0.14 * Math.sin(2 * Math.PI * 1600 * t)
        : 0;
    mono[i] = bassBgm + padBgm + speech;
  }

  // Verify 300-3200Hz band-pass heavily attenuates 80Hz sub-bass while passing 950Hz speech
  const pureBass = new Float32Array(sr);
  const pureSpeech = new Float32Array(sr);
  for (let i = 0; i < sr; i++) {
    pureBass[i] = 0.5 * Math.sin((2 * Math.PI * 80 * i) / sr);
    pureSpeech[i] = 0.5 * Math.sin((2 * Math.PI * 950 * i) / sr);
  }
  const filteredBass = applyVocalBandpassFilter(pureBass, sr);
  const filteredSpeech = applyVocalBandpassFilter(pureSpeech, sr);
  const rms = (arr: Float32Array) => {
    let sum = 0;
    for (let i = Math.floor(arr.length * 0.2); i < arr.length; i++) sum += arr[i] * arr[i];
    return Math.sqrt(sum / (arr.length * 0.8));
  };
  assert.ok(rms(filteredBass) < rms(pureBass) * 0.15, '80Hz BGM bass should be strongly attenuated');
  assert.ok(rms(filteredSpeech) > rms(pureSpeech) * 0.85, '950Hz vocal band should pass cleanly');

  // Gemini reported 00:01.6 (0.8s too early, right in the BGM intro) -> must snap near 2.40s!
  const snapped = snapSegmentsToSpeechOnset(
    [{ startTime: '00:01.6', endTime: '00:03.2', khmerText: 'សួស្តីបងប្អូន!' }],
    mono,
    sr
  );
  const [m, s] = snapped[0].startTime!.split(':').map(Number);
  const snappedSec = m * 60 + s;
  assert.ok(
    Math.abs(snappedSec - 2.4) <= 0.12,
    `Expected BGM-resistant onset snap near 2.40s, got ${snappedSec}s`
  );
});

test('mergeChunkedMediaResponses Single-Speaker Dominance Guard collapses 10 male + 1 stray female line to single male, preserves genuine 5v5 duo, and obeys forcedSpeakerMode single', () => {
  // Case 1: 10 male spk_1 lines across 2 chunks + 1 stray hallucinated female spk_2 line (< 15%, <= 2 lines)
  const chunk0MaleSegments = Array.from({ length: 6 }, (_, i) => ({
    speakerId: 'spk_1',
    characterName: 'Người review',
    startTime: `00:${String(i * 4).padStart(2, '0')}.0`,
    endTime: `00:${String(i * 4 + 3).padStart(2, '0')}.5`,
    khmerText: `បាទ ប្រយោគទី ${i + 1}។`,
    vietnameseText: `Câu số ${i + 1}`,
  }));
  const chunk1WithStrayFemale = [
    ...Array.from({ length: 4 }, (_, i) => ({
      speakerId: 'spk_1',
      characterName: 'Người review',
      startTime: `00:${String(i * 4).padStart(2, '0')}.0`,
      endTime: `00:${String(i * 4 + 3).padStart(2, '0')}.5`,
      khmerText: `បាទ ប្រយោគបន្តទី ${i + 1}។`,
      vietnameseText: `Câu tiếp ${i + 1}`,
    })),
    {
      speakerId: 'spk_2',
      characterName: 'Cô gái minh họa',
      startTime: '00:18.0',
      endTime: '00:20.0',
      khmerText: 'ចាស៎ សួស្តី!',
      vietnameseText: 'Câu lạc giọng nữ',
    },
  ];

  const collapsed = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      durationSeconds: 25,
      response: {
        detectedMode: 'single',
        characters: [{ id: 'spk_1', name: 'Người review', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' }],
        segments: chunk0MaleSegments,
      },
    },
    {
      offsetSeconds: 25,
      durationSeconds: 25,
      response: {
        detectedMode: 'duo',
        characters: [
          { id: 'spk_1', name: 'Người review', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
          { id: 'spk_2', name: 'Cô gái minh họa', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
        ],
        segments: chunk1WithStrayFemale,
      },
    },
  ]);

  assert.equal(collapsed.detectedMode, 'single');
  assert.equal(collapsed.speakerCount, 1);
  assert.equal(collapsed.characters?.length, 1);
  assert.equal(collapsed.characters?.[0].gender, 'male');
  assert.equal(collapsed.segments?.length, 11);
  assert.ok(
    collapsed.segments?.every((s) => s.speakerId === 'spk_1'),
    'All 11 segments must be collapsed onto dominant male spk_1'
  );

  // Case 2: Genuine 5 male / 5 female alternating dialogue MUST remain duo
  const alternatingSegments = Array.from({ length: 10 }, (_, i) => ({
    speakerId: i % 2 === 0 ? 'spk_1' : 'spk_2',
    characterName: i % 2 === 0 ? 'Anh Nam' : 'Chị Nữ',
    startTime: `00:${String(i * 3).padStart(2, '0')}.0`,
    endTime: `00:${String(i * 3 + 2).padStart(2, '0')}.5`,
    khmerText: i % 2 === 0 ? 'បាទ សួស្តី!' : 'ចាស៎ សួស្តី!',
    vietnameseText: `Lời thoại ${i + 1}`,
  }));

  const preservedDuo = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      durationSeconds: 32,
      response: {
        detectedMode: 'duo',
        characters: [
          { id: 'spk_1', name: 'Anh Nam', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
          { id: 'spk_2', name: 'Chị Nữ', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
        ],
        segments: alternatingSegments,
      },
    },
  ]);

  assert.equal(preservedDuo.detectedMode, 'duo');
  assert.equal(preservedDuo.speakerCount, 2);
  assert.equal(preservedDuo.characters?.length, 2);
  assert.equal(new Set(preservedDuo.segments?.map((s) => s.speakerId)).size, 2);

  // Case 3: forcedSpeakerMode: 'single' hard-strips spk_2 even in 5v5 alternating output
  const hardLockedSingle = mergeChunkedMediaResponses(
    [
      {
        offsetSeconds: 0,
        durationSeconds: 32,
        response: {
          detectedMode: 'duo',
          characters: [
            { id: 'spk_1', name: 'Anh Nam', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
            { id: 'spk_2', name: 'Chị Nữ', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
          ],
          segments: alternatingSegments,
        },
      },
    ],
    { forcedSpeakerMode: 'single' }
  );

  assert.equal(hardLockedSingle.detectedMode, 'single');
  assert.equal(hardLockedSingle.speakerCount, 1);
  assert.equal(hardLockedSingle.characters?.length, 1);
  assert.equal(hardLockedSingle.characters?.[0].gender, 'male');
  assert.ok(hardLockedSingle.segments?.every((s) => s.speakerId === 'spk_1'));
});

test('mergeChunkedMediaResponses adopts opposite-gender single-speaker monologue in later chunk as spk_2', () => {
  const chunk0MaleSegments = Array.from({ length: 5 }, (_, i) => ({
    speakerId: 'spk_1',
    characterName: 'Anh Nam',
    startTime: `00:${String(i * 4).padStart(2, '0')}.0`,
    endTime: `00:${String(i * 4 + 3).padStart(2, '0')}.0`,
    khmerText: `បាទ សួស្តី ប្រយោគប្រុស ${i + 1}`,
    vietnameseText: `Lời thoại nam ${i + 1}`,
  }));

  const chunk1FemaleMonologueSegments = Array.from({ length: 5 }, (_, i) => ({
    speakerId: 'spk_1',
    characterName: 'Chị Nữ',
    startTime: `00:${String(i * 4).padStart(2, '0')}.0`,
    endTime: `00:${String(i * 4 + 3).padStart(2, '0')}.0`,
    khmerText: `ចាស៎ បង ប្រយោគស្រី ${i + 1}`,
    vietnameseText: `Lời thoại nữ ${i + 1}`,
  }));

  const merged = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      durationSeconds: 22,
      response: {
        detectedMode: 'single',
        characters: [
          { id: 'spk_1', name: 'Anh Nam', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
        ],
        segments: chunk0MaleSegments,
      },
    },
    {
      offsetSeconds: 22,
      durationSeconds: 22,
      response: {
        detectedMode: 'single',
        characters: [
          { id: 'spk_1', name: 'Chị Nữ', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
        ],
        segments: chunk1FemaleMonologueSegments,
      },
    },
  ]);

  assert.equal(merged.detectedMode, 'duo');
  assert.equal(merged.speakerCount, 2);
  assert.equal(merged.characters?.length, 2);
  assert.equal(merged.characters?.[0].id, 'spk_1');
  assert.equal(merged.characters?.[0].gender, 'male');
  assert.equal(merged.characters?.[1].id, 'spk_2');
  assert.equal(merged.characters?.[1].gender, 'female');
  assert.equal(merged.segments?.length, 10);

  const maleLines = merged.segments?.filter((s) => s.speakerId === 'spk_1') || [];
  const femaleLines = merged.segments?.filter((s) => s.speakerId === 'spk_2') || [];
  assert.equal(maleLines.length, 5);
  assert.equal(femaleLines.length, 5);
  assert.ok(femaleLines.every((s) => s.khmerText.includes('ចាស៎')));
});

test('mergeChunkedMediaResponses normalizes same-gender Chunk 0 (Nam + Nam) when later chunks contain real Female lines', () => {
  const chunk0TwoMales = Array.from({ length: 6 }, (_, i) => ({
    speakerId: i % 2 === 0 ? 'spk_1' : 'spk_2',
    characterName: i % 2 === 0 ? 'Người dẫn chuyện' : 'Anh Bạn',
    startTime: `00:${String(i * 3).padStart(2, '0')}.0`,
    endTime: `00:${String(i * 3 + 2).padStart(2, '0')}.5`,
    khmerText: `បាទ ប្រយោគប្រុស ${i + 1}`,
    vietnameseText: `Thoại nam ${i + 1}`,
  }));

  const chunk1Female = Array.from({ length: 3 }, (_, i) => ({
    speakerId: 'spk_1',
    characterName: 'Cô Gái',
    startTime: `00:${String(i * 4).padStart(2, '0')}.0`,
    endTime: `00:${String(i * 4 + 3).padStart(2, '0')}.0`,
    khmerText: `ចាស៎ អូននិយាយ ${i + 1}`,
    vietnameseText: `Thoại nữ đoạn 2 câu ${i + 1}`,
  }));

  const chunk2Female = Array.from({ length: 3 }, (_, i) => ({
    speakerId: 'spk_2',
    characterName: 'Cô Gái',
    startTime: `00:${String(i * 4).padStart(2, '0')}.0`,
    endTime: `00:${String(i * 4 + 3).padStart(2, '0')}.0`,
    khmerText: `ចាស អូនយល់ហើយ ${i + 1}`,
    vietnameseText: `Thoại nữ đoạn 3 câu ${i + 1}`,
  }));

  const merged = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      durationSeconds: 20,
      response: {
        detectedMode: 'duo',
        characters: [
          { id: 'spk_1', name: 'Người dẫn chuyện', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
          { id: 'spk_2', name: 'Anh Bạn', gender: 'male', ageGroup: 'middle', voiceId: 'Puck' },
        ],
        segments: chunk0TwoMales,
      },
    },
    {
      offsetSeconds: 20,
      durationSeconds: 15,
      response: {
        detectedMode: 'single',
        characters: [
          { id: 'spk_1', name: 'Cô Gái', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
        ],
        segments: chunk1Female,
      },
    },
    {
      offsetSeconds: 35,
      durationSeconds: 15,
      response: {
        detectedMode: 'duo',
        characters: [
          { id: 'spk_1', name: 'Người dẫn chuyện', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
          { id: 'spk_2', name: 'Cô Gái', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
        ],
        segments: chunk2Female,
      },
    },
  ]);

  assert.equal(merged.detectedMode, 'duo');
  assert.equal(merged.speakerCount, 2);
  assert.equal(merged.characters?.length, 2);
  assert.equal(merged.characters?.[0].id, 'spk_1');
  assert.equal(merged.characters?.[0].gender, 'male');
  assert.equal(merged.characters?.[1].id, 'spk_2');
  assert.equal(merged.characters?.[1].gender, 'female');
  assert.equal(merged.segments?.length, 12);

  const spk1Lines = merged.segments?.filter((s) => s.speakerId === 'spk_1') || [];
  const spk2Lines = merged.segments?.filter((s) => s.speakerId === 'spk_2') || [];
  assert.equal(spk1Lines.length, 6);
  assert.equal(spk2Lines.length, 6);
  assert.ok(spk1Lines.every((s) => s.khmerText.includes('បាទ')));
  assert.ok(spk2Lines.every((s) => s.khmerText.includes('ចាស')));
});

test('mergeChunkedMediaResponses updates speakersSummary and relationship when Chunk 0 is single Male and Chunk 1 is single Female monologue', () => {
  const merged = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      durationSeconds: 20,
      response: {
        detectedMode: 'single',
        speakerCount: 1,
        speakersSummary: 'Nam (Anh Chủ)',
        relationship: '',
        characters: [
          { id: 'spk_1', name: 'Anh Chủ', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
        ],
        segments: [
          {
            speakerId: 'spk_1',
            characterName: 'Anh Chủ',
            startTime: '00:01',
            endTime: '00:08',
            khmerText: 'សួស្តីបាទ',
            vietnameseText: 'Xin chào anh em',
          },
          {
            speakerId: 'spk_1',
            characterName: 'Anh Chủ',
            startTime: '00:09',
            endTime: '00:18',
            khmerText: 'ថ្ងៃនេះលក់ដាច់ណាស់បាទ',
            vietnameseText: 'Hôm nay bán đắt lắm',
          },
        ],
      },
    },
    {
      offsetSeconds: 20,
      durationSeconds: 20,
      response: {
        detectedMode: 'single',
        speakerCount: 1,
        speakersSummary: 'Nữ (Chị Khách)',
        relationship: 'Khách hàng và chủ tiệm (Em - Anh)',
        characters: [
          { id: 'spk_1', name: 'Chị Khách', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
        ],
        segments: [
          {
            speakerId: 'spk_1',
            characterName: 'Chị Khách',
            startTime: '00:01',
            endTime: '00:09',
            khmerText: 'ចាស៎ អរគុណបង',
            vietnameseText: 'Dạ cảm ơn anh',
          },
          {
            speakerId: 'spk_1',
            characterName: 'Chị Khách',
            startTime: '00:10',
            endTime: '00:18',
            khmerText: 'យកមួយនេះចាស៎',
            vietnameseText: 'Lấy cái này nha anh',
          },
        ],
      },
    },
  ]);

  assert.equal(merged.detectedMode, 'duo');
  assert.equal(merged.speakerCount, 2);
  assert.ok(
    merged.speakersSummary?.includes('Nam') && merged.speakersSummary?.includes('Anh Chủ'),
    `Expected male character in speakersSummary, got: ${merged.speakersSummary}`
  );
  assert.ok(
    merged.speakersSummary?.includes('Nữ') && merged.speakersSummary?.includes('Chị Khách'),
    `Expected female character in speakersSummary, got: ${merged.speakersSummary}`
  );
  assert.equal(merged.relationship, 'Khách hàng và chủ tiệm (Em - Anh)');
});

test('applySingleSpeakerDominanceGuard preserves genuine 3-speaker conversations when minor speakers have >= 2 lines', () => {
  const chars = [
    { id: 'spk_1', name: 'MC', gender: 'male' },
    { id: 'spk_2', name: 'Khách A', gender: 'female' },
    { id: 'spk_3', name: 'Khách B', gender: 'male' },
  ];
  const segments = [
    ...Array.from({ length: 6 }, (_, i) => ({
      speakerId: 'spk_1',
      characterName: 'MC',
      startTime: `00:${String(i * 2).padStart(2, '0')}.0`,
      endTime: `00:${String(i * 2 + 1).padStart(2, '0')}.5`,
      khmerText: `បាទ Câu dẫn ${i + 1}`,
    })),
    { speakerId: 'spk_2', characterName: 'Khách A', startTime: '00:13.0', endTime: '00:15.0', khmerText: 'ចាស៎ អរគុណ!' },
    { speakerId: 'spk_3', characterName: 'Khách B', startTime: '00:15.2', endTime: '00:17.5', khmerText: 'បាទ ពិតមែន!' },
  ];

  const guarded = applySingleSpeakerDominanceGuard({ characters: chars, segments });
  assert.equal(guarded.collapsedToSingle, false);
  assert.equal(guarded.characters.length, 3);
});

test('mergeChunkedMediaResponses adopts and preserves up to 4 distinct speakers across chunks', () => {
  const merged = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      durationSeconds: 20,
      response: {
        detectedMode: 'duo',
        speakersSummary: 'Anh Nam & Chị Hoa',
        characters: [
          { id: 'spk_1', name: 'Anh Nam', gender: 'male', ageGroup: 'young', voiceId: 'Puck' },
          { id: 'spk_2', name: 'Chị Hoa', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
        ],
        segments: [
          { speakerId: 'spk_1', characterName: 'Anh Nam', startTime: '00:01.0', endTime: '00:05.0', khmerText: 'សួស្តីអូន!' },
          { speakerId: 'spk_2', characterName: 'Chị Hoa', startTime: '00:06.0', endTime: '00:10.0', khmerText: 'ចាស៎ សួស្តីបង!' },
        ],
      },
    },
    {
      offsetSeconds: 20,
      durationSeconds: 20,
      response: {
        detectedMode: 'duo',
        characters: [
          { id: 'spk_1', name: 'Chú Bảy', gender: 'male', ageGroup: 'elder', voiceId: 'Charon' },
          { id: 'spk_2', name: 'Cô Lan', gender: 'female', ageGroup: 'middle', voiceId: 'Kore' },
        ],
        segments: [
          { speakerId: 'spk_1', characterName: 'Chú Bảy', startTime: '00:01.0', endTime: '00:06.0', khmerText: 'សួស្តីក្មួយៗ!' },
          { speakerId: 'spk_2', characterName: 'Cô Lan', startTime: '00:07.0', endTime: '00:12.0', khmerText: 'ចាស៎ ពូអញ្ជើញអង្គុយ!' },
        ],
      },
    },
  ]);

  assert.equal(merged.detectedMode, 'duo');
  assert.equal(merged.speakerCount, 4);
  assert.equal(merged.characters?.length, 4);
  assert.deepEqual(
    merged.characters?.map((c) => c.name),
    ['Anh Nam', 'Chị Hoa', 'Chú Bảy', 'Cô Lan']
  );
  assert.equal(merged.segments?.[2].speakerId, 'spk_3');
  assert.equal(merged.segments?.[3].speakerId, 'spk_4');
  assert.match(merged.speakersSummary || '', /Anh Nam.*Chị Hoa.*Chú Bảy.*Cô Lan/);
});

