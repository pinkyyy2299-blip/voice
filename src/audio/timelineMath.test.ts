import test from 'node:test';
import assert from 'node:assert/strict';
import { computeMixTimeline, computeVideoSyncedTimeline } from './timelineMath';

test('computeMixTimeline schedules speed-scaled voice and pauses accurately', () => {
  const result = computeMixTimeline(
    [
      {
        id: 'line_1',
        voiceDurationSec: 2.0,
      },
      {
        id: 'line_2',
        voiceDurationSec: 2.0,
      },
    ],
    {
      playbackSpeed: 1.25,
      linePauseSec: 0.6,
      bgmBaseGain: 0.4,
      autoDucking: true,
      fadeInOut: true,
      hasBgm: true,
      leadInSec: 0.5,
      tailOutSec: 1.0,
    }
  );

  assert.equal(result.voiceEvents.length, 2);

  // Voice 1 starts right at leadIn (0.5), duration = 2.0 / 1.25 = 1.6
  assert.equal(result.voiceEvents[0].startSec, 0.5);
  assert.equal(result.voiceEvents[0].durationSec, 1.6);
  assert.equal(result.voiceEvents[0].endSec, 2.1);

  // Voice 2 starts after Voice 1 end (2.1) + pause (0.6) = 2.7
  assert.equal(result.voiceEvents[1].startSec, 2.7);
  assert.equal(result.voiceEvents[1].endSec, 4.3);
  assert.equal(result.totalDurationSec, 5.3);
});

test('computeMixTimeline applies Auto-Ducking during speech and Fade-In/Out at edges', () => {
  const result = computeMixTimeline(
    [
      {
        id: 'line_1',
        voiceDurationSec: 3.0,
      },
    ],
    {
      playbackSpeed: 1.0,
      linePauseSec: 0.5,
      bgmBaseGain: 0.5,
      autoDucking: true,
      fadeInOut: true,
      hasBgm: true,
      leadInSec: 1.5,
      tailOutSec: 2.0,
    }
  );

  const env = result.bgmGainEnvelope;
  assert.ok(env.length >= 6);
  // Starts at 0 and ends at 0 due to fadeInOut
  assert.equal(env[0].gain, 0);
  assert.equal(env[env.length - 1].gain, 0);

  // During voice window [1.5, 4.5], gain should be ducked below 0.15 (0.5 * 0.24 = 0.12)
  const duringSpeech = env.filter((k) => k.timeSec >= 1.5 && k.timeSec <= 4.5);
  assert.ok(duringSpeech.length > 0);
  assert.ok(duringSpeech.every((k) => k.gain <= 0.13));
});

test('computeVideoSyncedTimeline places lines at exact video timestamps, keeps silent gaps, and matches videoDurationSec', () => {
  const result = computeVideoSyncedTimeline(
    [
      {
        id: 'v1',
        voiceDurationSec: 2.8,
        targetStartSec: 2.4,
        targetEndSec: 5.8,
      },
      {
        id: 'v2',
        voiceDurationSec: 2.0,
        targetStartSec: 10.0,
        targetEndSec: 12.5,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      videoDurationSec: 18.5,
      bgmBaseGain: 0.4,
      autoDucking: true,
      fadeInOut: false,
      hasBgm: true,
    }
  );

  assert.equal(result.voiceEvents[0].startSec, 2.4);
  assert.equal(result.voiceEvents[0].playbackRate, 1.0);
  assert.equal(result.voiceEvents[0].wasPushed, false);

  assert.equal(result.voiceEvents[1].startSec, 10.0);
  assert.equal(result.voiceEvents[1].playbackRate, 1.0);
  assert.equal(result.voiceEvents[1].wasPushed, false);

  // Total duration honors original videoDurationSec = 18.5s
  assert.equal(result.totalDurationSec, 18.5);

  // BGM swells back to base gain (0.4) in the long silent gap between 5.2s and 10.0s
  const midGap = result.bgmGainEnvelope.find((k) => k.timeSec > 5.5 && k.timeSec < 9.5);
  assert.ok(midGap && midGap.gain === 0.4);
});

test('computeVideoSyncedTimeline auto-fits playbackRate up to 1.4x and prevents overlap with >= 0.08s gap', () => {
  const result = computeVideoSyncedTimeline(
    [
      {
        // Slot is 2.0s (nextStart 4.1 - 2.0 - 0.1 = 2.0s), speech is 2.4s -> needs 1.2x
        id: 'fit_ok',
        voiceDurationSec: 2.4,
        targetStartSec: 2.0,
        targetEndSec: 4.0,
      },
      {
        // Slot is 1.5s, gapToNext = 1.6s (borrows +0.1s), speech is 3.0s -> caps safely at maxAutoFitRate 1.35x -> ends at 4.1 + 2.2222 = 6.3222s
        id: 'overflow_cap',
        voiceDurationSec: 3.0,
        targetStartSec: 4.1,
        targetEndSec: 5.6,
      },
      {
        // Target start 5.8s would overlap previous line ending at 6.3222s -> must be nudged >= 0.08s after
        id: 'nudged_next',
        voiceDurationSec: 1.0,
        targetStartSec: 5.8,
        targetEndSec: 7.5,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      maxAutoFitRate: 1.35,
      minGapSec: 0.08,
      videoDurationSec: 12.0,
      bgmBaseGain: 0.25,
      autoDucking: true,
      fadeInOut: true,
      hasBgm: false,
    }
  );

  // Line 1 sped up smoothly to 1.2x so it fits right before line 2
  assert.equal(result.voiceEvents[0].startSec, 2.0);
  assert.equal(result.voiceEvents[0].playbackRate, 1.2);
  assert.equal(result.voiceEvents[0].endSec, 4.0);

  // Line 2 starts right on time at 4.1s, capped safely at 1.35x (within 1.4x WSOLA limit)
  assert.equal(result.voiceEvents[1].startSec, 4.1);
  assert.equal(result.voiceEvents[1].playbackRate, 1.35);

  // Line 3 is pushed so there is zero overlap and at least 0.08s gap
  assert.equal(result.voiceEvents[2].wasPushed, true);
  assert.ok(result.voiceEvents[2].startSec >= result.voiceEvents[1].endSec + 0.079);

  // Total duration honors videoDurationSec (12.0s)
  assert.equal(result.totalDurationSec, 12.0);
});

test('computeVideoSyncedTimeline applies Smart Gap Borrowing (+0.6s) when silence follows a line to avoid unnecessary speedup', () => {
  const result = computeVideoSyncedTimeline(
    [
      {
        // Declared slot is 2.0s (1.0 -> 3.0), but next line does not start until 5.0s (gapToNext = 3.9s).
        // Smart Gap Borrowing allows up to 2.0 + 0.6 = 2.6s -> 2.5s speech plays naturally at 1.0x!
        id: 'borrow_line',
        voiceDurationSec: 2.5,
        targetStartSec: 1.0,
        targetEndSec: 3.0,
      },
      {
        id: 'later_line',
        voiceDurationSec: 1.5,
        targetStartSec: 5.0,
        targetEndSec: 6.5,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      videoDurationSec: 10.0,
      bgmBaseGain: 0,
      autoDucking: false,
      fadeInOut: false,
      hasBgm: false,
    }
  );

  assert.equal(result.voiceEvents[0].playbackRate, 1.0);
  assert.equal(result.voiceEvents[0].endSec, 3.5);
  assert.equal(result.voiceEvents[1].startSec, 5.0);
  assert.equal(result.voiceEvents[1].wasPushed, false);
});

test('computeVideoSyncedTimeline compresses final 1-2 Khmer lines up to 1.4x so FFmpeg -shortest never chops the ending', () => {
  const singleResult = computeVideoSyncedTimeline(
    [
      {
        // Starts at 6.0s in a 10.0s video, speech is 4.7s -> fits before 9.95s at ~1.19x
        id: 'final_line',
        voiceDurationSec: 4.7,
        targetStartSec: 6.0,
        targetEndSec: null,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      videoDurationSec: 10.0,
      bgmBaseGain: 0,
      autoDucking: false,
      fadeInOut: false,
      hasBgm: false,
    }
  );

  const ev = singleResult.voiceEvents[0];
  assert.ok(ev.playbackRate > 1.0 && ev.playbackRate <= 1.4);
  assert.ok(ev.endSec <= 9.951, `Expected endSec <= 9.95s, got ${ev.endSec}`);

  // 2-line end-of-video overflow scenario (like video_1.mp4 59.13s):
  // Penultimate + final line overflow 59.13s -> post-pass evenly compresses last 2 lines (<= 1.4x)
  // and keeps >= 0.05s gap so final sentence completes <= 59.08s!
  const twoLineResult = computeVideoSyncedTimeline(
    [
      {
        id: 'penultimate',
        voiceDurationSec: 3.1,
        targetStartSec: 53.5,
        targetEndSec: 56.6,
      },
      {
        id: 'closing',
        voiceDurationSec: 3.4,
        targetStartSec: 56.7,
        targetEndSec: 59.1,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      videoDurationSec: 59.13,
      bgmBaseGain: 0,
      autoDucking: false,
      fadeInOut: false,
      hasBgm: false,
    }
  );

  const pen = twoLineResult.voiceEvents[0];
  const last = twoLineResult.voiceEvents[1];
  assert.ok(pen.playbackRate <= 1.4, `penultimate rate exceeded 1.4: ${pen.playbackRate}`);
  assert.ok(last.playbackRate <= 1.4, `closing rate exceeded 1.4: ${last.playbackRate}`);
  assert.ok(
    last.startSec >= pen.endSec + 0.049,
    `Expected >= 0.05s gap between last 2 lines: penEnd=${pen.endSec}, lastStart=${last.startSec}`
  );
  assert.ok(
    last.endSec <= 59.13 - 0.049,
    `Expected final line to finish before 59.08s, got ${last.endSec}`
  );
});

test('computeVideoSyncedTimeline starts BGM already ducked at 00:00.0 when speech begins immediately (no pop)', () => {
  const result = computeVideoSyncedTimeline(
    [
      {
        id: 'immediate_line',
        voiceDurationSec: 2.0,
        targetStartSec: 0,
        targetEndSec: 2.2,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      videoDurationSec: 5.0,
      bgmBaseGain: 0.5,
      autoDucking: true,
      fadeInOut: false,
      hasBgm: true,
    }
  );

  // At t=0, gain must already be ducked (0.5 * 0.24 = 0.12), never spiking to 0.5
  assert.equal(result.bgmGainEnvelope[0].timeSec, 0);
  assert.equal(result.bgmGainEnvelope[0].gain, 0.12);
  // After speech ends (2.0s + 0.36s release), BGM swells back to base 0.5
  const afterRelease = result.bgmGainEnvelope.find((k) => k.timeSec >= 2.35);
  assert.ok(afterRelease && afterRelease.gain === 0.5);
});

test('computeVideoSyncedTimeline engages anti-domino 1.50x WSOLA & 0.04s gap to lock next line onto exact targetStartSec', () => {
  // Fast continuous dialogue: slot is 2.0s [0.0 -> 2.0], speech is 2.88s.
  // At 1.35x it would take 2.133s -> pushing line 2 past 2.0s!
  // Anti-domino boosts WSOLA up to 1.50x + 0.04s gap (avail 1.96s -> 2.88 / 1.96 = 1.469x <= 1.50x)
  // so line 2 locks at EXACT 2.000s with wasPushed === false!
  const result = computeVideoSyncedTimeline(
    [
      {
        id: 'fast_1',
        voiceDurationSec: 2.88,
        targetStartSec: 0.0,
        targetEndSec: 1.95,
      },
      {
        id: 'fast_2',
        voiceDurationSec: 1.5,
        targetStartSec: 2.0,
        targetEndSec: 3.6,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      videoDurationSec: 6.0,
      bgmBaseGain: 0,
      autoDucking: false,
      fadeInOut: false,
      hasBgm: false,
    }
  );

  assert.ok(
    result.voiceEvents[0].playbackRate > 1.35 && result.voiceEvents[0].playbackRate <= 1.5,
    `Expected anti-domino rate in (1.35, 1.50], got ${result.voiceEvents[0].playbackRate}`
  );
  assert.equal(result.voiceEvents[1].startSec, 2.0);
  assert.equal(result.voiceEvents[1].wasPushed, false);
  assert.ok(
    result.voiceEvents[1].startSec >= result.voiceEvents[0].endSec + 0.039,
    `Expected >= 0.04s separation, got ${(result.voiceEvents[1].startSec - result.voiceEvents[0].endSec).toFixed(4)}s`
  );
});

test('computeVideoSyncedTimeline recovers cumulative drift > 0.35s at the next silent gap (> 0.3s) instead of dragging delay', () => {
  // Line 1 is very long (3.9s in a 2.0s slot) -> even at 1.50x it finishes at 2.60s, pushing Line 2 from 2.0s to 2.64s (drift = 0.64s > 0.35s).
  // After Line 2 [2.0 -> 3.2], there is a 0.8s silent gap before Line 3 at 4.0s.
  // Drift recovery must absorb the 0.64s delay during that silent gap so Line 3 starts RIGHT ON TIME at 4.0s!
  const result = computeVideoSyncedTimeline(
    [
      {
        id: 'd1',
        voiceDurationSec: 3.9,
        targetStartSec: 0.0,
        targetEndSec: 1.9,
      },
      {
        id: 'd2',
        voiceDurationSec: 1.8,
        targetStartSec: 2.0,
        targetEndSec: 3.2,
      },
      {
        id: 'd3_recovered',
        voiceDurationSec: 1.4,
        targetStartSec: 4.0,
        targetEndSec: 5.5,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      videoDurationSec: 8.0,
      bgmBaseGain: 0,
      autoDucking: false,
      fadeInOut: false,
      hasBgm: false,
    }
  );

  // Line 2 experienced >0.35s drift due to extreme Line 1 overflow
  assert.equal(result.voiceEvents[1].wasPushed, true);
  assert.ok(result.voiceEvents[1].startSec - 2.0 > 0.35);

  // Line 3 completely recovers drift at the silent gap and locks onto targetStartSec = 4.0s!
  assert.equal(result.voiceEvents[2].startSec, 4.0);
  assert.equal(result.voiceEvents[2].wasPushed, false);
});

test('computeVideoSyncedTimeline keeps 1.50x anti-domino compression even after >1.5s drift past nextSeg.targetStartSec and recovers at silence gap', () => {
  // 5 consecutive overflowing lines (each 1.2s original slot, 2.7s voice for lines 1–4, 2.2s for line 5)
  // push actualStart >1.5s past targetStartSec (even past nextSeg.targetStartSec!),
  // followed by a 2.8s silent gap before line 6 at 9.0s.
  const result = computeVideoSyncedTimeline(
    [
      { id: 'c1', voiceDurationSec: 2.7, targetStartSec: 0.0, targetEndSec: 1.2 },
      { id: 'c2', voiceDurationSec: 2.7, targetStartSec: 1.25, targetEndSec: 2.45 },
      { id: 'c3', voiceDurationSec: 2.7, targetStartSec: 2.5, targetEndSec: 3.7 },
      { id: 'c4', voiceDurationSec: 2.7, targetStartSec: 3.75, targetEndSec: 4.95 },
      { id: 'c5', voiceDurationSec: 2.2, targetStartSec: 5.0, targetEndSec: 6.2 },
      { id: 'c6_after_gap', voiceDurationSec: 1.4, targetStartSec: 9.0, targetEndSec: 11.0 },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      videoDurationSec: 14.0,
      bgmBaseGain: 0,
      autoDucking: false,
      fadeInOut: false,
      hasBgm: false,
    }
  );

  // Confirm severe drift > 1.5s occurred on c4 (where actualStart > c5.targetStartSec = 5.0s)
  const ev3 = result.voiceEvents[2];
  const ev4 = result.voiceEvents[3];
  const ev5 = result.voiceEvents[4];
  const ev6 = result.voiceEvents[5];

  assert.ok(ev4.startSec - 3.75 > 1.5, `Expected >1.5s drift on c4, got ${(ev4.startSec - 3.75).toFixed(3)}s`);
  assert.ok(ev4.startSec > 5.0, `Expected c4 actualStart (${ev4.startSec}) to exceed c5.targetStartSec (5.0)`);

  // CRITICAL: None of the severely drifted lines may EVER drop back to 1.0x!
  assert.equal(ev3.playbackRate, 1.5, `Expected c3 to hold 1.5x, got ${ev3.playbackRate}`);
  assert.equal(ev4.playbackRate, 1.5, `Expected c4 to hold 1.5x despite overtaking c5.targetStartSec, got ${ev4.playbackRate}`);
  assert.ok(ev5.playbackRate >= 1.35 && ev5.playbackRate <= 1.5, `Expected c5 to stay compressed in [1.35x, 1.50x] while absorbing drift, got ${ev5.playbackRate}`);

  // Once the silent gap arrives before 9.0s, line 6 snaps right back onto exact 9.0s!
  assert.equal(ev6.startSec, 9.0);
  assert.equal(ev6.wasPushed, false);
  assert.equal(ev6.playbackRate, 1.0);
});



