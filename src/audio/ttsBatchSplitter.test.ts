import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSpeakerBatchPlans,
  ensureBatchLineEndPunctuation,
  MAX_BATCH_CHARS,
  MAX_BATCH_LINES,
  MAX_SPLIT_VALLEY_ENERGY,
  MIN_SPLIT_VALLEY_DURATION_SEC,
  splitBatchAudioBufferIntoLineBuffers,
  type BatchableTtsTask,
} from './ttsBatchSplitter';

/**
 * Lightweight AudioBuffer polyfill for Node.js unit tests so `trimAudioBufferSilence`
 * and `splitBatchAudioBufferIntoLineBuffers` exercise the real Web Audio code path.
 */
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
    this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(this.length));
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

function buildSineBatchAudio(params: {
  sampleRate: number;
  leadingSilenceSec?: number;
  trailingSilenceSec?: number;
  segments: Array<{
    durationSec: number;
    freqHz: number;
    amplitude?: number;
    internalPause?: { offsetSec: number; durationSec: number };
  }>;
  interSegmentSilenceSec: number;
}): AudioBuffer {
  const {
    sampleRate,
    leadingSilenceSec = 0.25,
    trailingSilenceSec = 0.25,
    segments,
    interSegmentSilenceSec,
  } = params;

  const totalSec =
    leadingSilenceSec +
    trailingSilenceSec +
    segments.reduce((acc, s) => acc + s.durationSec, 0) +
    Math.max(0, segments.length - 1) * interSegmentSilenceSec;
  const totalSamples = Math.round(totalSec * sampleRate);
  const buffer = new MockAudioBuffer({
    numberOfChannels: 1,
    length: totalSamples,
    sampleRate,
  });
  const ch0 = buffer.getChannelData(0);

  let cursor = Math.round(leadingSilenceSec * sampleRate);
  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    const segSamples = Math.round(seg.durationSec * sampleRate);
    const amp = seg.amplitude ?? 0.38;
    const pauseStart = seg.internalPause
      ? Math.round(seg.internalPause.offsetSec * sampleRate)
      : -1;
    const pauseEnd = seg.internalPause
      ? pauseStart + Math.round(seg.internalPause.durationSec * sampleRate)
      : -1;

    for (let s = 0; s < segSamples && cursor + s < totalSamples; s++) {
      if (pauseStart >= 0 && s >= pauseStart && s < pauseEnd) {
        ch0[cursor + s] = 0;
      } else {
        ch0[cursor + s] = amp * Math.sin((2 * Math.PI * seg.freqHz * s) / sampleRate);
      }
    }
    cursor += segSamples;
    if (idx < segments.length - 1) {
      cursor += Math.round(interSegmentSilenceSec * sampleRate);
    }
  }

  return buffer as unknown as AudioBuffer;
}

test('buildSpeakerBatchPlans groups 14 alternating 2-speaker lines cleanly under 4-line / 340-char caps while preserving speaker order', () => {
  assert.equal(MAX_BATCH_LINES, 4);
  assert.equal(MAX_BATCH_CHARS, 340);
  assert.equal(MAX_SPLIT_VALLEY_ENERGY, 0.10);
  assert.equal(MIN_SPLIT_VALLEY_DURATION_SEC, 0.12);

  // 14 alternating lines: 9 from Speaker A (splits into 4 + 4 + 1) and 5 from Speaker B (splits into 4 + 1)
  const tasks: BatchableTtsTask[] = [];
  let countA = 0;
  let countB = 0;
  const pattern = ['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B', 'A', 'B', 'A', 'A', 'A', 'A'];
  for (let i = 0; i < pattern.length; i++) {
    const sp = pattern[i];
    if (sp === 'A') {
      countA += 1;
      tasks.push({
        lineId: `a_${countA}`,
        speakerKey: 'char_a::Fenrir',
        khmerText: `សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះយើងមានផលិតផលល្អណាស់ លេខ ${countA}`,
      });
    } else {
      countB += 1;
      tasks.push({
        lineId: `b_${countB}`,
        speakerKey: 'char_b::Zephyr',
        khmerText: `ចាស៎បង ផលិតផលនេះពិតជាល្អមែនទែន ប្រើហើយពេញចិត្តលេខ ${countB}`,
      });
    }
  }

  const plans = buildSpeakerBatchPlans(tasks);

  // Speaker A (9 lines) -> 3 batches (4 + 4 + 1); Speaker B (5 lines) -> 2 batches (4 + 1) => 5 batches total
  assert.equal(plans.length, 5);

  assert.equal(plans[0].speakerKey, 'char_a::Fenrir');
  assert.deepEqual(
    plans[0].tasks.map((t) => t.lineId),
    ['a_1', 'a_2', 'a_3', 'a_4']
  );
  assert.equal(plans[0].savedCallsCount, 3);
  assert.equal(plans[0].isAllShortExclamations, false);
  // Every member line normalized with Khmer sentence-end punctuation and joined by \n\n
  assert.equal(plans[0].mergedBatchText.split('\n\n').length, 4);
  assert.ok(plans[0].mergedBatchText.split('\n\n').every((line) => /[។.!?៕]$/.test(line)));

  assert.equal(plans[1].speakerKey, 'char_a::Fenrir');
  assert.deepEqual(
    plans[1].tasks.map((t) => t.lineId),
    ['a_5', 'a_6', 'a_7', 'a_8']
  );
  assert.equal(plans[1].savedCallsCount, 3);

  assert.equal(plans[2].speakerKey, 'char_a::Fenrir');
  assert.deepEqual(
    plans[2].tasks.map((t) => t.lineId),
    ['a_9']
  );
  assert.equal(plans[2].savedCallsCount, 0);

  assert.equal(plans[3].speakerKey, 'char_b::Zephyr');
  assert.deepEqual(
    plans[3].tasks.map((t) => t.lineId),
    ['b_1', 'b_2', 'b_3', 'b_4']
  );
  assert.equal(plans[3].savedCallsCount, 3);

  assert.equal(plans[4].speakerKey, 'char_b::Zephyr');
  assert.deepEqual(
    plans[4].tasks.map((t) => t.lineId),
    ['b_5']
  );
  assert.equal(plans[4].savedCallsCount, 0);

  // Verify 340-char cap splits long lines cleanly even when line count <= 4
  const longLines: BatchableTtsTask[] = Array.from({ length: 4 }, (_, idx) => ({
    lineId: `long_${idx + 1}`,
    speakerKey: 'char_a::Fenrir',
    khmerText: `សួស្តីបងប្អូនទាំងអស់គ្នា `.repeat(6) + `ផ្នែកទី ${idx + 1}`,
  }));
  const longPlans = buildSpeakerBatchPlans(longLines);
  assert.ok(longPlans.length >= 2);
  assert.ok(longPlans.every((p) => p.mergedBatchText.length <= MAX_BATCH_CHARS));
  assert.deepEqual(
    longPlans.flatMap((p) => p.tasks.map((t) => t.lineId)),
    ['long_1', 'long_2', 'long_3', 'long_4']
  );

  // Short exclamations (<= 4 words) are never mixed with normal sentences so Flash TTS priority is preserved
  const mixedShortAndNormal: BatchableTtsTask[] = [
    {
      lineId: 'n1',
      speakerKey: 'char_a::Fenrir',
      khmerText: 'សួស្តី បងប្អូន ទាំងអស់គ្នា ថ្ងៃនេះ យើង មក ណែនាំ ផលិតផល ថ្មី',
    },
    {
      lineId: 's1',
      speakerKey: 'char_a::Fenrir',
      khmerText: 'ចាស៎ អរគុណបង!',
    },
    {
      lineId: 'n2',
      speakerKey: 'char_a::Fenrir',
      khmerText: 'ផលិតផល នេះ ជួយ ថែរក្សា ស្បែក មុខ ឱ្យ ភ្លឺ ថ្លា រលោង ស្អាត',
    },
    {
      lineId: 's2',
      speakerKey: 'char_a::Fenrir',
      khmerText: 'បាទ ល្អណាស់!',
    },
  ];
  const mixedPlans = buildSpeakerBatchPlans(mixedShortAndNormal);
  assert.equal(mixedPlans.length, 2);
  assert.equal(mixedPlans[0].isAllShortExclamations, false);
  assert.deepEqual(
    mixedPlans[0].tasks.map((t) => t.lineId),
    ['n1', 'n2']
  );
  assert.equal(mixedPlans[1].isAllShortExclamations, true);
  assert.deepEqual(
    mixedPlans[1].tasks.map((t) => t.lineId),
    ['s1', 's2']
  );

  // Verify punctuation helper
  assert.equal(ensureBatchLineEndPunctuation('សួស្តីបង'), 'សួស្តីបង។');
  assert.equal(ensureBatchLineEndPunctuation('សួស្តីបង!'), 'សួស្តីបង!');
  assert.equal(ensureBatchLineEndPunctuation('Hello world'), 'Hello world.');
});

test('splitBatchAudioBufferIntoLineBuffers splits 4 sine segments separated by 0.45s silences accurately and ignores an internal 0.08s micro-pause', () => {
  withMockAudioBuffer(() => {
    const sampleRate = 16000;
    const expectedDurations = [1.4, 1.8, 1.1, 1.6];

    // Inject an internal 0.08s micro-pause inside segment 1 (close to its end) AND inside segment 2
    // to verify the 150ms context RMS window never mis-splits on short intra-sentence pauses.
    const batchAudio = buildSineBatchAudio({
      sampleRate,
      leadingSilenceSec: 0.3,
      trailingSilenceSec: 0.3,
      interSegmentSilenceSec: 0.45,
      segments: [
        {
          durationSec: expectedDurations[0],
          freqHz: 260,
          internalPause: { offsetSec: 0.95, durationSec: 0.08 },
        },
        {
          durationSec: expectedDurations[1],
          freqHz: 330,
          internalPause: { offsetSec: 0.85, durationSec: 0.08 },
        },
        { durationSec: expectedDurations[2], freqHz: 392 },
        { durationSec: expectedDurations[3], freqHz: 440 },
      ],
    });

    // Character lengths roughly proportional to speech durations (with realistic slight mismatch)
    const lineTexts = [
      'ក'.repeat(28) + '។',
      'ខ'.repeat(36) + '។',
      'គ'.repeat(22) + '។',
      'ឃ'.repeat(32) + '។',
    ];

    const result = splitBatchAudioBufferIntoLineBuffers(batchAudio, lineTexts);
    assert.equal(result.splitValid, true, `Expected valid split, got reason=${result.reason}`);
    assert.equal(result.buffers.length, 4);
    assert.equal(result.splitPointsSec.length, 3);

    // Split points must be strictly increasing
    assert.ok(result.splitPointsSec[0] < result.splitPointsSec[1]);
    assert.ok(result.splitPointsSec[1] < result.splitPointsSec[2]);

    // Each trimmed output AudioBuffer duration must closely match its true sine segment duration (+/- 0.09s)
    for (let i = 0; i < 4; i++) {
      const actualDur = result.buffers[i].duration;
      const expectedDur = expectedDurations[i];
      assert.ok(
        Math.abs(actualDur - expectedDur) <= 0.09,
        `Segment ${i} expected ~${expectedDur}s, got ${actualDur.toFixed(3)}s`
      );
    }
  });
});

test('splitBatchAudioBufferIntoLineBuffers returns splitValid=false when batch audio is too short or silent for safe fallback', () => {
  withMockAudioBuffer(() => {
    const sampleRate = 16000;
    const silent = new MockAudioBuffer({
      numberOfChannels: 1,
      length: sampleRate * 2,
      sampleRate,
    }) as unknown as AudioBuffer;

    const silentResult = splitBatchAudioBufferIntoLineBuffers(silent, [
      'សួស្តីបងប្អូន។',
      'អរគុណច្រើន។',
      'ជម្រាបលា។',
    ]);
    assert.equal(silentResult.splitValid, false);
    assert.equal(silentResult.buffers.length, 0);

    const singleValid = buildSineBatchAudio({
      sampleRate,
      leadingSilenceSec: 0.05,
      trailingSilenceSec: 0.05,
      interSegmentSilenceSec: 0,
      segments: [{ durationSec: 0.8, freqHz: 300 }],
    });
    const singlePass = splitBatchAudioBufferIntoLineBuffers(singleValid, ['សួស្តីបងប្អូន។']);
    assert.equal(singlePass.splitValid, true);
    assert.equal(singlePass.buffers.length, 1);
    assert.equal(singlePass.buffers[0], singleValid);

    // Abnormal skew: one segment eats >85% of total speech while a long text line gets <0.18s -> MUST return splitValid=false
    const skewedBatch = buildSineBatchAudio({
      sampleRate,
      leadingSilenceSec: 0.1,
      trailingSilenceSec: 0.1,
      interSegmentSilenceSec: 0.35,
      segments: [
        { durationSec: 4.5, freqHz: 280 },
        { durationSec: 0.12, freqHz: 340 },
      ],
    });
    const skewedRes = splitBatchAudioBufferIntoLineBuffers(skewedBatch, [
      'ក'.repeat(30) + '។',
      'ខ'.repeat(25) + '។',
    ]);
    assert.equal(skewedRes.splitValid, false);
    assert.equal(skewedRes.buffers.length, 0);

    // Continuous speech with ZERO silence valley between sentences -> MUST reject with 'split_inside_active_speech'
    const continuousSpeech = buildSineBatchAudio({
      sampleRate,
      leadingSilenceSec: 0.15,
      trailingSilenceSec: 0.15,
      interSegmentSilenceSec: 0,
      segments: [
        { durationSec: 1.8, freqHz: 260, amplitude: 0.42 },
        { durationSec: 1.8, freqHz: 320, amplitude: 0.42 },
      ],
    });
    const noValleyRes = splitBatchAudioBufferIntoLineBuffers(continuousSpeech, [
      'ក'.repeat(24) + '។',
      'ខ'.repeat(24) + '។',
    ]);
    assert.equal(noValleyRes.splitValid, false);
    assert.equal(noValleyRes.reason, 'split_inside_active_speech');
    assert.equal(noValleyRes.buffers.length, 0);

    // Moderate weight-ratio mismatch: 2 equal-length 25-char sentences where line 2 gets < 30% of its 0.50 weight (< 15% total)
    const ratioMismatchBatch = buildSineBatchAudio({
      sampleRate,
      leadingSilenceSec: 0.1,
      trailingSilenceSec: 0.1,
      interSegmentSilenceSec: 0.4,
      segments: [
        { durationSec: 3.4, freqHz: 260 },
        { durationSec: 0.42, freqHz: 320 },
      ],
    });
    const ratioMismatchRes = splitBatchAudioBufferIntoLineBuffers(ratioMismatchBatch, [
      'ក'.repeat(25) + '។',
      'ខ'.repeat(25) + '។',
    ]);
    assert.equal(ratioMismatchRes.splitValid, false);
    assert.equal(ratioMismatchRes.buffers.length, 0);

    // Short <120ms pause between sentences (e.g., 70ms breath gap) MUST return splitValid=false so caller falls back to per-line TTS
    const tinyGapBatch = buildSineBatchAudio({
      sampleRate,
      leadingSilenceSec: 0.15,
      trailingSilenceSec: 0.15,
      interSegmentSilenceSec: 0.07,
      segments: [
        { durationSec: 1.5, freqHz: 260, amplitude: 0.42 },
        { durationSec: 1.5, freqHz: 320, amplitude: 0.42 },
      ],
    });
    const tinyGapRes = splitBatchAudioBufferIntoLineBuffers(tinyGapBatch, [
      'ក'.repeat(24) + '។',
      'ខ'.repeat(24) + '។',
    ]);
    assert.equal(tinyGapRes.splitValid, false);
    assert.equal(tinyGapRes.buffers.length, 0);
  });
});

