export interface TimelineSegmentInput {
  id: string;
  voiceDurationSec: number;
  sfxBeforeId: string;
  sfxBeforeDurationSec: number;
  sfxAfterId: string;
  sfxAfterDurationSec: number;
}

export interface ScheduledVoiceEvent {
  id: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  playbackRate: number;
  wasPushed?: boolean;
}

export interface ScheduledSfxEvent {
  sfxId: string;
  startSec: number;
  durationSec: number;
  position: 'before' | 'after';
  lineId: string;
}

export interface GainKeyframe {
  timeSec: number;
  gain: number;
}

export interface ComputedTimeline {
  voiceEvents: ScheduledVoiceEvent[];
  sfxEvents: ScheduledSfxEvent[];
  totalDurationSec: number;
  bgmGainEnvelope: GainKeyframe[];
}

export interface TimelineConfig {
  playbackSpeed: number; // 0.85 - 1.25
  linePauseSec: number;  // 0.2 - 1.5
  bgmBaseGain: number;   // 0 - 1
  autoDucking: boolean;
  fadeInOut: boolean;
  hasBgm: boolean;
  leadInSec?: number;
  tailOutSec?: number;
}

/**
 * Pure deterministic timeline layout & Auto-Ducking automation planner.
 * Places Before-SFX -> Voice (speed-adjusted) -> After-SFX -> Pause for each line,
 * and computes smooth ducking + fade-in/fade-out BGM gain curves.
 */
export const MIN_SAFE_TTS_PLAYBACK_RATE = 0.85;
export const MAX_SAFE_TTS_PLAYBACK_RATE = 1.3;
export const LAST_LINE_VIDEO_FIT_MAX_RATE = 1.25;

export function computeMixTimeline(
  segments: TimelineSegmentInput[],
  config: TimelineConfig
): ComputedTimeline {
  const speed = Math.max(
    MIN_SAFE_TTS_PLAYBACK_RATE,
    Math.min(MAX_SAFE_TTS_PLAYBACK_RATE, config.playbackSpeed || 1)
  );
  const pauseSec = Math.max(0, config.linePauseSec ?? 0.5);
  const leadInSec = config.leadInSec ?? (config.hasBgm ? 0.65 : 0.15);
  const tailOutSec = config.tailOutSec ?? (config.hasBgm ? 1.45 : 0.35);

  const voiceEvents: ScheduledVoiceEvent[] = [];
  const sfxEvents: ScheduledSfxEvent[] = [];

  let cursor = leadInSec;

  segments.forEach((seg, idx) => {
    // 1. Optional SFX before the line
    if (seg.sfxBeforeId && seg.sfxBeforeId !== 'none' && seg.sfxBeforeDurationSec > 0) {
      sfxEvents.push({
        sfxId: seg.sfxBeforeId,
        startSec: round4(cursor),
        durationSec: seg.sfxBeforeDurationSec,
        position: 'before',
        lineId: seg.id,
      });
      // Slight natural overlap of the tail of SFX into the start of speech
      cursor += Math.max(0.18, seg.sfxBeforeDurationSec * 0.72);
    }

    // 2. Voice clip scaled by playback speed
    const effectiveVoiceDuration = seg.voiceDurationSec / speed;
    const voiceStart = cursor;
    const voiceEnd = voiceStart + effectiveVoiceDuration;
    voiceEvents.push({
      id: seg.id,
      startSec: round4(voiceStart),
      endSec: round4(voiceEnd),
      durationSec: round4(effectiveVoiceDuration),
      playbackRate: speed,
    });
    cursor = voiceEnd;

    // 3. Optional SFX after the line
    if (seg.sfxAfterId && seg.sfxAfterId !== 'none' && seg.sfxAfterDurationSec > 0) {
      const sfxStart = cursor + 0.08;
      sfxEvents.push({
        sfxId: seg.sfxAfterId,
        startSec: round4(sfxStart),
        durationSec: seg.sfxAfterDurationSec,
        position: 'after',
        lineId: seg.id,
      });
      cursor = sfxStart + Math.max(0.2, seg.sfxAfterDurationSec * 0.78);
    }

    // 4. Inter-line pause (except after last line)
    if (idx < segments.length - 1) {
      cursor += pauseSec;
    }
  });

  const totalDurationSec = round4(Math.max(1.0, cursor + tailOutSec));
  const bgmGainEnvelope = computeBgmGainEnvelope(
    voiceEvents,
    totalDurationSec,
    config.bgmBaseGain,
    config.autoDucking,
    config.fadeInOut
  );

  return {
    voiceEvents,
    sfxEvents,
    totalDurationSec,
    bgmGainEnvelope,
  };
}

export interface VideoSyncedSegmentInput extends TimelineSegmentInput {
  targetStartSec: number | null;
  targetEndSec: number | null;
}

export interface VideoSyncedTimelineConfig {
  playbackSpeed: number; // user baseline speed (typically 1.0)
  autoFitToSlot: boolean;
  maxAutoFitRate?: number; // default 1.35x
  minGapSec?: number; // anti-overlap minimum gap (default 0.08s)
  slotSafetyMarginSec?: number; // margin before next line start (default 0.1s)
  videoDurationSec?: number; // actual original video duration
  bgmBaseGain: number; // 0 - 1
  autoDucking: boolean;
  fadeInOut: boolean;
  hasBgm: boolean;
}

/**
 * Exact Video Time-Sync Timeline Scheduler:
 * 1. Places each trimmed line at its exact targetStartSec from the source video.
 * 2. Computes available slot `maxSlot = nextStart - currentStart - 0.1s` (or `endTime - startTime`
 *    when the next line starts further away).
 * 3. When `autoFitToSlot` is enabled and speech exceeds `maxSlot`, smoothly speeds up
 *    `playbackRate = Math.min(voiceDuration / maxSlot, 1.35)`.
 * 4. Anti-overlap guard: if line `i-1` still finishes too close to line `i`, nudges line `i`
 *    forward so there is always at least `0.08s` separation and voices NEVER overlap.
 * 5. Guarantees `totalDurationSec = Math.max(videoDurationSec, lastVoiceEnd + 0.5)`.
 */
export function computeVideoSyncedTimeline(
  segments: VideoSyncedSegmentInput[],
  config: VideoSyncedTimelineConfig
): ComputedTimeline {
  const baseSpeed = Math.max(
    MIN_SAFE_TTS_PLAYBACK_RATE,
    Math.min(MAX_SAFE_TTS_PLAYBACK_RATE, config.playbackSpeed || 1.0)
  );
  const maxRate = Math.max(
    baseSpeed,
    Math.min(MAX_SAFE_TTS_PLAYBACK_RATE, config.maxAutoFitRate ?? MAX_SAFE_TTS_PLAYBACK_RATE)
  );
  const minGapSec = Math.max(0.02, config.minGapSec ?? 0.08);
  const slotSafetyMargin = Math.max(0.02, config.slotSafetyMarginSec ?? 0.1);
  const videoDurationSec = Math.max(0, config.videoDurationSec ?? 0);

  const voiceEvents: ScheduledVoiceEvent[] = [];
  const sfxEvents: ScheduledSfxEvent[] = [];

  let prevEndSec = 0;
  let maxEventEndSec = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const nextSeg = i < segments.length - 1 ? segments[i + 1] : null;
    const isLastSegment = i === segments.length - 1;

    // Resolve desired start timestamp (fallback cleanly if a manual line lacks startTime)
    const desiredStart =
      seg.targetStartSec !== null && Number.isFinite(seg.targetStartSec) && seg.targetStartSec >= 0
        ? seg.targetStartSec
        : i === 0
          ? 0
          : prevEndSec + minGapSec;

    // Anti-overlap guard: never allow two speakers to talk over each other
    const minAllowedStart = i === 0 ? 0 : prevEndSec + minGapSec;
    const actualStart = Math.max(desiredStart, minAllowedStart);
    const wasPushed = i > 0 && actualStart > desiredStart + 0.001;

    // Compute available time slot `maxSlot`
    const hasNextStart =
      nextSeg !== null &&
      nextSeg.targetStartSec !== null &&
      Number.isFinite(nextSeg.targetStartSec) &&
      nextSeg.targetStartSec > actualStart;
    const gapToNextSlot = hasNextStart
      ? nextSeg!.targetStartSec! - actualStart - slotSafetyMargin
      : null;

    const declaredSlot =
      seg.targetEndSec !== null &&
      Number.isFinite(seg.targetEndSec) &&
      seg.targetEndSec > actualStart
        ? seg.targetEndSec - actualStart
        : null;

    let maxSlot: number | null = null;
    if (gapToNextSlot !== null && declaredSlot !== null) {
      // Use endTime - startTime if the next line is further away; otherwise clamp to gap before next line
      maxSlot = Math.min(gapToNextSlot, declaredSlot);
    } else if (gapToNextSlot !== null) {
      maxSlot = gapToNextSlot;
    } else if (declaredSlot !== null) {
      maxSlot = declaredSlot;
    }

    let rate = baseSpeed;
    const baseDuration = seg.voiceDurationSec / baseSpeed;
    if (config.autoFitToSlot && maxSlot !== null && maxSlot > 0.15 && baseDuration > maxSlot) {
      const neededRate = seg.voiceDurationSec / maxSlot;
      rate = Math.min(Math.max(baseSpeed, neededRate), maxRate);
    }

    // Last-line video-end protection: prevent FFmpeg `-shortest` from abruptly chopping the final
    // Khmer sentence mid-word when speech extends slightly past `videoDurationSec`.
    if (isLastSegment && videoDurationSec > 0 && actualStart < videoDurationSec - 0.15) {
      const currentEnd = actualStart + seg.voiceDurationSec / rate;
      const availableTailSlot = videoDurationSec - actualStart - 0.04;
      if (currentEnd > videoDurationSec && availableTailSlot > 0.15) {
        const tailNeededRate = seg.voiceDurationSec / availableTailSlot;
        const tailMaxRate = Math.min(maxRate, Math.max(baseSpeed, LAST_LINE_VIDEO_FIT_MAX_RATE));
        rate = Math.max(rate, Math.min(tailNeededRate, tailMaxRate));
      }
    }

    const fittedDuration = seg.voiceDurationSec / rate;
    const actualEnd = actualStart + fittedDuration;

    // Schedule Before-SFX leading cleanly into exact voice start without pushing voice start!
    if (seg.sfxBeforeId && seg.sfxBeforeId !== 'none' && seg.sfxBeforeDurationSec > 0) {
      const sfxStart = Math.max(0, actualStart - seg.sfxBeforeDurationSec * 0.72);
      sfxEvents.push({
        sfxId: seg.sfxBeforeId,
        startSec: round4(sfxStart),
        durationSec: seg.sfxBeforeDurationSec,
        position: 'before',
        lineId: seg.id,
      });
      maxEventEndSec = Math.max(maxEventEndSec, sfxStart + seg.sfxBeforeDurationSec);
    }

    voiceEvents.push({
      id: seg.id,
      startSec: round4(actualStart),
      endSec: round4(actualEnd),
      durationSec: round4(fittedDuration),
      playbackRate: round4(rate),
      wasPushed,
    });

    // Schedule After-SFX right after voice finishes
    if (seg.sfxAfterId && seg.sfxAfterId !== 'none' && seg.sfxAfterDurationSec > 0) {
      const sfxStart = actualEnd + 0.05;
      sfxEvents.push({
        sfxId: seg.sfxAfterId,
        startSec: round4(sfxStart),
        durationSec: seg.sfxAfterDurationSec,
        position: 'after',
        lineId: seg.id,
      });
      maxEventEndSec = Math.max(maxEventEndSec, sfxStart + seg.sfxAfterDurationSec);
    }

    prevEndSec = actualEnd;
    maxEventEndSec = Math.max(maxEventEndSec, actualEnd);
  }

  const lastVoiceEnd = voiceEvents.length > 0 ? voiceEvents[voiceEvents.length - 1].endSec : 0;
  const totalDurationSec = round4(
    Math.max(videoDurationSec, lastVoiceEnd + 0.5, maxEventEndSec + 0.15, 1.0)
  );

  const bgmGainEnvelope = computeBgmGainEnvelope(
    voiceEvents,
    totalDurationSec,
    config.bgmBaseGain,
    config.autoDucking,
    config.fadeInOut
  );

  return {
    voiceEvents,
    sfxEvents,
    totalDurationSec,
    bgmGainEnvelope,
  };
}

export function computeBgmGainEnvelope(
  voiceEvents: ScheduledVoiceEvent[],
  totalDurationSec: number,
  bgmBaseGain: number,
  autoDucking: boolean,
  fadeInOut: boolean
): GainKeyframe[] {
  const base = Math.max(0, Math.min(1, bgmBaseGain));
  if (base <= 0.0001) {
    return [
      { timeSec: 0, gain: 0 },
      { timeSec: totalDurationSec, gain: 0 },
    ];
  }

  const duckGain = round4(base * 0.24);
  const attackSec = 0.14;
  const releaseSec = 0.36;
  const mergeGapThreshold = 0.48;

  // Merge adjacent voice windows if the silence between them is too short to swell cleanly
  const mergedWindows: Array<{ start: number; end: number }> = [];
  for (const ev of voiceEvents) {
    if (mergedWindows.length === 0) {
      mergedWindows.push({ start: ev.startSec, end: ev.endSec });
    } else {
      const prev = mergedWindows[mergedWindows.length - 1];
      if (ev.startSec - prev.end < mergeGapThreshold) {
        prev.end = Math.max(prev.end, ev.endSec);
      } else {
        mergedWindows.push({ start: ev.startSec, end: ev.endSec });
      }
    }
  }

  // Build piecewise ducking points (before applying fade-in/out multiplier)
  const startsSpeakingImmediately =
    autoDucking && mergedWindows.length > 0 && mergedWindows[0].start <= 0.02;
  const rawPoints: GainKeyframe[] = [
    { timeSec: 0, gain: startsSpeakingImmediately ? duckGain : base },
  ];

  if (autoDucking && mergedWindows.length > 0) {
    for (const win of mergedWindows) {
      const duckReleaseStart = Math.min(totalDurationSec - 0.02, win.end);
      const duckReleaseEnd = Math.min(totalDurationSec - 0.01, win.end + releaseSec);

      if (win.start > 0.02) {
        const duckStart = Math.max(0.02, win.start - attackSec);
        const duckHoldStart = Math.max(duckStart + 0.01, win.start);
        rawPoints.push({ timeSec: round4(duckStart), gain: base });
        rawPoints.push({ timeSec: round4(duckHoldStart), gain: duckGain });
      }
      rawPoints.push({ timeSec: round4(duckReleaseStart), gain: duckGain });
      rawPoints.push({ timeSec: round4(duckReleaseEnd), gain: base });
    }
  }

  rawPoints.push({ timeSec: totalDurationSec, gain: base });

  // Deduplicate & sort strictly by time
  const sorted = rawPoints
    .sort((a, b) => a.timeSec - b.timeSec)
    .reduce<GainKeyframe[]>((acc, pt) => {
      const last = acc[acc.length - 1];
      if (last && Math.abs(last.timeSec - pt.timeSec) < 0.005) {
        last.gain = Math.min(last.gain, pt.gain);
      } else {
        acc.push({ ...pt });
      }
      return acc;
    }, []);

  if (!fadeInOut) {
    return sorted;
  }

  const fadeInDur = Math.min(1.2, totalDurationSec * 0.22);
  const fadeOutDur = Math.min(1.6, totalDurationSec * 0.25);
  const fadeOutStart = Math.max(fadeInDur + 0.05, totalDurationSec - fadeOutDur);

  // Sample fade anchor timestamps so both ducking and fades are smooth
  const extraTimes = [0, fadeInDur, fadeOutStart, totalDurationSec];
  const allTimes = Array.from(
    new Set([...sorted.map((p) => p.timeSec), ...extraTimes.map(round4)])
  ).sort((a, b) => a - b);

  return allTimes.map((t) => {
    const duckVal = samplePiecewise(sorted, t);
    let fadeMult = 1;
    if (fadeInDur > 0 && t < fadeInDur) {
      fadeMult = t / fadeInDur;
    }
    if (fadeOutDur > 0 && t > fadeOutStart) {
      fadeMult = Math.min(fadeMult, Math.max(0, (totalDurationSec - t) / fadeOutDur));
    }
    return {
      timeSec: round4(t),
      gain: round4(duckVal * fadeMult),
    };
  });
}

function samplePiecewise(points: GainKeyframe[], t: number): number {
  if (points.length === 0) return 0;
  if (t <= points[0].timeSec) return points[0].gain;
  if (t >= points[points.length - 1].timeSec) return points[points.length - 1].gain;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (t >= a.timeSec && t <= b.timeSec) {
      const span = b.timeSec - a.timeSec;
      if (span <= 0.0001) return b.gain;
      const ratio = (t - a.timeSec) / span;
      return a.gain + (b.gain - a.gain) * ratio;
    }
  }
  return points[points.length - 1].gain;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
