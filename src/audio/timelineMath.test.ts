import test from 'node:test';
import assert from 'node:assert/strict';
import { computeMixTimeline, computeVideoSyncedTimeline } from './timelineMath';

test('computeMixTimeline schedules before/after SFX, speed-scaled voice, and pauses accurately', () => {
  const result = computeMixTimeline(
    [
      {
        id: 'line_1',
        voiceDurationSec: 2.0,
        sfxBeforeId: 'sfx_doorbell',
        sfxBeforeDurationSec: 1.0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
      },
      {
        id: 'line_2',
        voiceDurationSec: 2.0,
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'sfx_ting',
        sfxAfterDurationSec: 0.7,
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
  assert.equal(result.sfxEvents.length, 2);

  // Before SFX starts at leadIn (0.5)
  assert.equal(result.sfxEvents[0].startSec, 0.5);
  assert.equal(result.sfxEvents[0].position, 'before');

  // Voice 1 starts after 72% of before SFX (0.5 + 0.72 = 1.22), duration = 2.0 / 1.25 = 1.6
  assert.equal(result.voiceEvents[0].startSec, 1.22);
  assert.equal(result.voiceEvents[0].durationSec, 1.6);

  // Voice 2 starts after Voice 1 end (2.82) + pause (0.6) = 3.42
  assert.equal(result.voiceEvents[1].startSec, 3.42);

  // After SFX triggers right after Voice 2 ends (5.02 + 0.08 = 5.1)
  assert.equal(result.sfxEvents[1].startSec, 5.1);
  assert.equal(result.sfxEvents[1].position, 'after');
});

test('computeMixTimeline applies Auto-Ducking during speech and Fade-In/Out at edges', () => {
  const result = computeMixTimeline(
    [
      {
        id: 'line_1',
        voiceDurationSec: 3.0,
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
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
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
      },
      {
        id: 'v2',
        voiceDurationSec: 2.0,
        targetStartSec: 10.0,
        targetEndSec: 12.5,
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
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

test('computeVideoSyncedTimeline auto-fits playbackRate up to 1.3x and prevents overlap with >= 0.08s gap', () => {
  const result = computeVideoSyncedTimeline(
    [
      {
        // Slot is 2.0s (nextStart 4.1 - 2.0 - 0.1 = 2.0s), speech is 2.4s -> needs 1.2x
        id: 'fit_ok',
        voiceDurationSec: 2.4,
        targetStartSec: 2.0,
        targetEndSec: 4.0,
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
      },
      {
        // Slot is 1.5s, speech is 3.0s -> caps safely at 1.3x -> ends at 4.1 + 2.3077 = 6.4077s
        id: 'overflow_cap',
        voiceDurationSec: 3.0,
        targetStartSec: 4.1,
        targetEndSec: 5.6,
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
      },
      {
        // Target start 5.8s would overlap previous line ending at 6.4077s -> must be nudged >= 0.08s after
        id: 'nudged_next',
        voiceDurationSec: 1.0,
        targetStartSec: 5.8,
        targetEndSec: 7.5,
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
      },
    ],
    {
      playbackSpeed: 1.0,
      autoFitToSlot: true,
      maxAutoFitRate: 1.35,
      minGapSec: 0.08,
      videoDurationSec: 6.0,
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

  // Line 2 starts right on time at 4.1s, capped safely at 1.3x (anti-distortion)
  assert.equal(result.voiceEvents[1].startSec, 4.1);
  assert.equal(result.voiceEvents[1].playbackRate, 1.3);

  // Line 3 is pushed so there is zero overlap and at least 0.08s gap
  assert.equal(result.voiceEvents[2].wasPushed, true);
  assert.ok(result.voiceEvents[2].startSec >= result.voiceEvents[1].endSec + 0.079);

  // Total duration extends past short videoDurationSec (6.0s) to >= lastVoiceEnd + 0.5s
  assert.ok(result.totalDurationSec >= result.voiceEvents[2].endSec + 0.49);
});

test('computeVideoSyncedTimeline compresses final Khmer line within <= 1.25x so FFmpeg -shortest never chops its ending', () => {
  const result = computeVideoSyncedTimeline(
    [
      {
        // Starts at 6.0s in a 10.0s video, speech is 4.7s (overflows by 0.7s) with no targetEndSec
        id: 'final_line',
        voiceDurationSec: 4.7,
        targetStartSec: 6.0,
        targetEndSec: null,
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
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

  const ev = result.voiceEvents[0];
  assert.ok(ev.playbackRate > 1.0 && ev.playbackRate <= 1.25);
  assert.ok(ev.endSec <= 10.0);
});

test('computeVideoSyncedTimeline starts BGM already ducked at 00:00.0 when speech begins immediately (no pop)', () => {
  const result = computeVideoSyncedTimeline(
    [
      {
        id: 'immediate_line',
        voiceDurationSec: 2.0,
        targetStartSec: 0,
        targetEndSec: 2.2,
        sfxBeforeId: 'none',
        sfxBeforeDurationSec: 0,
        sfxAfterId: 'none',
        sfxAfterDurationSec: 0,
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

