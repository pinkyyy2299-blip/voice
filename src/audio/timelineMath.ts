export interface TimelineSegmentInput {
  id: string;
  voiceDurationSec: number;
}

export interface ScheduledVoiceEvent {
  id: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  playbackRate: number;
  wasPushed?: boolean;
}

export interface GainKeyframe {
  timeSec: number;
  gain: number;
}

export interface ComputedTimeline {
  voiceEvents: ScheduledVoiceEvent[];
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
 * Places Voice (speed-adjusted) -> Pause for each line,
 * and computes smooth ducking + fade-in/fade-out BGM gain curves.
 */
export const MIN_SAFE_TTS_PLAYBACK_RATE = 0.85;
export const NORMAL_AUTO_FIT_MAX_RATE = 1.35;
export const ANTI_DOMINO_MAX_RATE = 1.5;
export const ANTI_DOMINO_MIN_GAP_SEC = 0.04;
export const DRIFT_RECOVERY_THRESHOLD_SEC = 0.35;
export const DRIFT_RECOVERY_GAP_THRESHOLD_SEC = 0.3;
export const MAX_SAFE_TTS_PLAYBACK_RATE = 1.5;
export const LAST_LINE_VIDEO_FIT_MAX_RATE = 1.4;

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

  let cursor = leadInSec;

  segments.forEach((seg, idx) => {
    // 1. Voice clip scaled by playback speed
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

    // 2. Inter-line pause (except after last line)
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
  maxAutoFitRate?: number; // normal auto-fit cap (default 1.35x)
  antiDominoMaxRate?: number; // emergency pitch-preserving WSOLA cap when about to push next line (default 1.50x)
  minGapSec?: number; // standard anti-overlap minimum gap (default 0.08s)
  antiDominoMinGapSec?: number; // tightened anti-domino gap when locking next line to targetStartSec (default 0.04s)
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
 * 2. Normally auto-fits overflow speech via WSOLA up to `1.35x`.
 * 3. Anti-domino lock: if a line would push the next line past its original `targetStartSec`
 *    (`wasPushed`), allows pitch-preserving WSOLA up to `1.50x` and/or tightens `minGapSec` down
 *    to `0.04s` so the next line locks onto its exact lip-sync onset.
 * 4. Drift recovery: if cumulative delay exceeds `0.35s`, disables Smart Gap Borrowing and compresses
 *    into the next silence (`gap > 0.3s`) so accumulated drift is recovered cleanly instead of cascading.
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
    Math.min(MAX_SAFE_TTS_PLAYBACK_RATE, config.maxAutoFitRate ?? NORMAL_AUTO_FIT_MAX_RATE)
  );
  const antiDominoMaxRate = Math.max(
    maxRate,
    Math.min(
      MAX_SAFE_TTS_PLAYBACK_RATE,
      config.antiDominoMaxRate ??
        (config.maxAutoFitRate === undefined ? ANTI_DOMINO_MAX_RATE : maxRate)
    )
  );
  const minGapSec = Math.max(0.02, config.minGapSec ?? 0.08);
  const antiDominoMinGapSec = Math.max(
    0.02,
    Math.min(
      minGapSec,
      config.antiDominoMinGapSec ??
        (config.minGapSec === undefined ? ANTI_DOMINO_MIN_GAP_SEC : minGapSec)
    )
  );
  const slotSafetyMargin = Math.max(0.02, config.slotSafetyMarginSec ?? 0.1);
  const videoDurationSec = Math.max(0, config.videoDurationSec ?? 0);

  const voiceEvents: ScheduledVoiceEvent[] = [];

  let prevEndSec = 0;
  let maxEventEndSec = 0;

  const desiredStarts: number[] = [];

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
    desiredStarts.push(desiredStart);

    // Anti-overlap guard with anti-domino gap tightening:
    // If keeping full `minGapSec` (0.08s) would push this line late past `desiredStart`,
    // allow tightening separation down to `antiDominoMinGapSec` (0.04s) to lock onto lip-sync onset.
    const normalMinStart = i === 0 ? 0 : prevEndSec + minGapSec;
    const tightMinStart = i === 0 ? 0 : prevEndSec + antiDominoMinGapSec;
    const minAllowedStart =
      i > 0 && normalMinStart > desiredStart + 0.001 ? tightMinStart : normalMinStart;
    const actualStart = Math.max(desiredStart, minAllowedStart);
    const currentDriftSec = i > 0 ? Math.max(0, actualStart - desiredStart) : 0;
    const wasPushed = currentDriftSec > 0.001;

    // Compute available time slot `maxSlot` with Smart Gap Borrowing
    const hasNextTarget =
      nextSeg !== null &&
      nextSeg.targetStartSec !== null &&
      Number.isFinite(nextSeg.targetStartSec);
    const hasNextStart = hasNextTarget && nextSeg!.targetStartSec! > actualStart;
    const gapToNextSlot = hasNextStart
      ? nextSeg!.targetStartSec! - actualStart - slotSafetyMargin
      : null;

    const origSlotDur =
      seg.targetEndSec !== null &&
      Number.isFinite(seg.targetEndSec) &&
      seg.targetEndSec > desiredStart
        ? seg.targetEndSec - desiredStart
        : null;

    const declaredSlot =
      seg.targetEndSec !== null &&
      Number.isFinite(seg.targetEndSec) &&
      seg.targetEndSec > actualStart
        ? seg.targetEndSec - actualStart
        : null;

    const naturalSilenceAfterSec =
      hasNextStart &&
      seg.targetEndSec !== null &&
      Number.isFinite(seg.targetEndSec) &&
      nextSeg!.targetStartSec! > seg.targetEndSec
        ? nextSeg!.targetStartSec! - seg.targetEndSec
        : 0;

    // Early drift guard (>0.10s): disable Smart Gap Borrowing (+0.6s) immediately so delay is absorbed
    // at the earliest upcoming rest instead of waiting until 0.35s cumulative drift.
    const disableSmartGapBorrowing = currentDriftSec > 0.1;
    // Drift recovery mode: when cumulative drift exceeds 0.35s, use the next silent gap (> 0.3s)
    // to absorb accumulated delay and snap the following line right back to its exact `targetStartSec`.
    const isRecoveringDrift = currentDriftSec > DRIFT_RECOVERY_THRESHOLD_SEC;
    const canRecoverAtUpcomingGap =
      isRecoveringDrift &&
      hasNextStart &&
      naturalSilenceAfterSec > DRIFT_RECOVERY_GAP_THRESHOLD_SEC;

    let maxSlot: number | null = null;
    let usedOrigSlotFallback = false;
    if (gapToNextSlot !== null && declaredSlot !== null) {
      if (disableSmartGapBorrowing || isRecoveringDrift) {
        // Prioritize finishing cleanly before nextSeg.targetStartSec to eliminate drift immediately
        maxSlot = gapToNextSlot;
      } else {
        // Smart Gap Borrowing: when silence follows this line, allow borrowing up to +0.6s
        // so speech flows naturally without unnecessary speedup followed by dead air.
        maxSlot =
          gapToNextSlot > declaredSlot
            ? Math.min(gapToNextSlot, declaredSlot + 0.6)
            : Math.min(gapToNextSlot, declaredSlot);
      }
    } else if (gapToNextSlot !== null) {
      maxSlot = gapToNextSlot;
    } else if (declaredSlot !== null) {
      maxSlot = declaredSlot;
    } else if (origSlotDur !== null && origSlotDur > 0.15) {
      // Drifted past `targetEndSec` with no upcoming slot: fall back to original slot duration
      // instead of dropping compression back to 1.0x.
      maxSlot = origSlotDur;
      usedOrigSlotFallback = true;
    }

    let rate = baseSpeed;
    const baseDuration = seg.voiceDurationSec / baseSpeed;
    if (config.autoFitToSlot && maxSlot !== null && maxSlot > 0.15 && baseDuration > maxSlot) {
      const neededRate = seg.voiceDurationSec / maxSlot;
      const effectiveCap =
        usedOrigSlotFallback && currentDriftSec > 0.15 ? antiDominoMaxRate : maxRate;
      rate = Math.min(Math.max(baseSpeed, neededRate), effectiveCap);
    }

    // Anti-domino compression (up to 1.50x) & drift recovery:
    // 1) If `actualStart` has already drifted past (or within <= 0.15s of) `nextSeg.targetStartSec`,
    //    MUST lock `rate >= antiDominoMaxRate` (1.50x) to catch up to picture — NEVER fall back to 1.0x.
    // 2) Otherwise, if the normal-fitted line would push `nextSeg` past its original `targetStartSec`
    //    (or we are recovering >0.35s cumulative drift into an upcoming >0.3s gap), boost WSOLA
    //    rate up to `antiDominoMaxRate` (1.50x), optionally tightening gap down to `0.04s`.
    if (config.autoFitToSlot && hasNextTarget && antiDominoMaxRate > rate) {
      const nextTargetStart = nextSeg!.targetStartSec!;
      if (nextTargetStart <= actualStart + antiDominoMinGapSec + 0.15) {
        rate = Math.max(rate, antiDominoMaxRate);
      } else if (hasNextStart) {
        const projectedEnd = actualStart + seg.voiceDurationSec / rate;
        const wouldPushNextWithNormalGap = projectedEnd + minGapSec > nextTargetStart + 0.001;
        if (wouldPushNextWithNormalGap || canRecoverAtUpcomingGap) {
          const availNormalGap = nextTargetStart - actualStart - minGapSec;
          const availTightGap = nextTargetStart - actualStart - antiDominoMinGapSec;
          if (availNormalGap > 0.15 && seg.voiceDurationSec / availNormalGap <= antiDominoMaxRate) {
            rate = Math.max(rate, seg.voiceDurationSec / availNormalGap);
          } else if (availTightGap > 0.15) {
            const neededTightRate = seg.voiceDurationSec / availTightGap;
            rate = Math.max(rate, Math.min(antiDominoMaxRate, neededTightRate));
          } else {
            rate = Math.max(rate, antiDominoMaxRate);
          }
        }
      }
    }

    // Last-line video-end protection: prevent FFmpeg `-shortest` from abruptly chopping the final
    // Khmer sentence mid-word when speech extends slightly past `videoDurationSec - 0.05s`.
    if (isLastSegment && videoDurationSec > 0 && actualStart < videoDurationSec - 0.15) {
      const currentEnd = actualStart + seg.voiceDurationSec / rate;
      const availableTailSlot = videoDurationSec - 0.05 - actualStart;
      if (currentEnd > videoDurationSec - 0.05 && availableTailSlot > 0.15) {
        const tailNeededRate = seg.voiceDurationSec / availableTailSlot;
        const tailMaxRate = Math.min(
          MAX_SAFE_TTS_PLAYBACK_RATE,
          Math.max(maxRate, baseSpeed, LAST_LINE_VIDEO_FIT_MAX_RATE)
        );
        rate = Math.max(rate, Math.min(tailNeededRate, tailMaxRate));
      }
    }

    const fittedDuration = seg.voiceDurationSec / rate;
    const actualEnd = actualStart + fittedDuration;

    voiceEvents.push({
      id: seg.id,
      startSec: round4(actualStart),
      endSec: round4(actualEnd),
      durationSec: round4(fittedDuration),
      playbackRate: round4(rate),
      wasPushed,
    });

    prevEndSec = actualEnd;
    maxEventEndSec = Math.max(maxEventEndSec, actualEnd);
  }

  // Post-pass: End-of-video anti-truncation protection across the last 1–2 lines so FFmpeg
  // `-shortest` never clips the closing sentence mid-word (completes <= videoDurationSec - 0.05s).
  const tailTargetEndSec = videoDurationSec > 0 ? videoDurationSec - 0.05 : 0;
  if (
    videoDurationSec > 0 &&
    voiceEvents.length > 0 &&
    voiceEvents[voiceEvents.length - 1].endSec > tailTargetEndSec
  ) {
    const tailMaxRate = Math.min(
      MAX_SAFE_TTS_PLAYBACK_RATE,
      Math.max(maxRate, baseSpeed, LAST_LINE_VIDEO_FIT_MAX_RATE)
    );
    const tailMinGapSec = 0.05;
    const lastIdx = voiceEvents.length - 1;
    const lastEv = voiceEvents[lastIdx];
    const lastSeg = segments[lastIdx];

    const recomputeEvent = (idx: number, startSec: number, rate: number) => {
      const clampedStart = Math.max(0, startSec);
      const clampedRate = Math.max(baseSpeed, Math.min(tailMaxRate, rate));
      const dur = segments[idx].voiceDurationSec / clampedRate;
      voiceEvents[idx] = {
        ...voiceEvents[idx],
        startSec: round4(clampedStart),
        endSec: round4(clampedStart + dur),
        durationSec: round4(dur),
        playbackRate: round4(clampedRate),
        wasPushed: idx > 0 && clampedStart > desiredStarts[idx] + 0.001,
      };
    };

    // Step 1: Try pulling the last line slightly earlier if it was pushed or has slack > 0.06s,
    // and/or gently raising its rate up to 1.4x (still keeping >= 0.05s separation from previous line).
    const prevIdx = lastIdx - 1;
    const prevEndForLast = prevIdx >= 0 ? voiceEvents[prevIdx].endSec : 0;
    const earliestLastStart = prevIdx >= 0 ? prevEndForLast + tailMinGapSec : 0;
    const canPullLast =
      lastEv.wasPushed || (prevIdx >= 0 && lastEv.startSec - prevEndForLast > 0.06);

    if (lastEv.startSec < tailTargetEndSec - 0.15) {
      const neededAtCurrentStart = lastSeg.voiceDurationSec / (tailTargetEndSec - lastEv.startSec);
      if (neededAtCurrentStart <= tailMaxRate) {
        recomputeEvent(lastIdx, lastEv.startSec, Math.max(lastEv.playbackRate, neededAtCurrentStart));
      } else {
        // Compress last line to tailMaxRate and pull start earlier if allowed
        recomputeEvent(lastIdx, lastEv.startSec, tailMaxRate);
        if (voiceEvents[lastIdx].endSec > tailTargetEndSec && canPullLast) {
          const overflow = voiceEvents[lastIdx].endSec - tailTargetEndSec;
          const maxPull = Math.max(0, voiceEvents[lastIdx].startSec - earliestLastStart);
          const pull = Math.min(overflow, maxPull);
          if (pull > 0.001) {
            const pulledStart = voiceEvents[lastIdx].startSec - pull;
            const avail = tailTargetEndSec - pulledStart;
            const optRate =
              avail > 0.15 ? Math.min(tailMaxRate, Math.max(baseSpeed, lastSeg.voiceDurationSec / avail)) : tailMaxRate;
            recomputeEvent(lastIdx, pulledStart, optRate);
          }
        }
      }
    } else if (canPullLast && earliestLastStart < tailTargetEndSec - 0.15) {
      const avail = tailTargetEndSec - earliestLastStart;
      const neededRate = lastSeg.voiceDurationSec / avail;
      const rateToUse = Math.min(tailMaxRate, Math.max(baseSpeed, neededRate));
      const durAtRate = lastSeg.voiceDurationSec / rateToUse;
      const targetStart = Math.max(earliestLastStart, tailTargetEndSec - durAtRate);
      if (targetStart < lastEv.startSec) {
        recomputeEvent(lastIdx, targetStart, rateToUse);
      }
    }

    // Step 2: If still overflowing and there are >= 2 lines, evenly compress the last 2 lines
    // (up to 1.4x) and tighten their boundary gap (down to >= 0.05s) so both complete cleanly before video end.
    if (voiceEvents[lastIdx].endSec > tailTargetEndSec && voiceEvents.length >= 2) {
      const penIdx = lastIdx - 1;
      const penEv = voiceEvents[penIdx];
      const penSeg = segments[penIdx];
      const prePenEnd = penIdx > 0 ? voiceEvents[penIdx - 1].endSec : 0;
      const earliestPenStart = penIdx > 0 ? prePenEnd + tailMinGapSec : 0;
      const canPullPen =
        penEv.wasPushed || (penIdx > 0 && penEv.startSec - prePenEnd > 0.06);

      let penStart = penEv.startSec;
      const totalTwoVoiceDur = penSeg.voiceDurationSec + lastSeg.voiceDurationSec;
      let availableTwoSpan = tailTargetEndSec - penStart - tailMinGapSec;

      if (availableTwoSpan > 0.3) {
        let sharedRate = totalTwoVoiceDur / availableTwoSpan;
        if (sharedRate > tailMaxRate && canPullPen && earliestPenStart < penStart) {
          const minNeededSpan = totalTwoVoiceDur / tailMaxRate;
          const maxPullPen = penStart - earliestPenStart;
          const pullPen = Math.min(maxPullPen, Math.max(0, minNeededSpan - availableTwoSpan));
          penStart -= pullPen;
          availableTwoSpan = tailTargetEndSec - penStart - tailMinGapSec;
          sharedRate = totalTwoVoiceDur / Math.max(0.3, availableTwoSpan);
        }

        const appliedPenRate = Math.min(tailMaxRate, Math.max(penEv.playbackRate, baseSpeed, sharedRate));
        recomputeEvent(penIdx, penStart, appliedPenRate);

        const minLastStartAfterPen = voiceEvents[penIdx].endSec + tailMinGapSec;
        const maxLastStartForFit =
          tailTargetEndSec - lastSeg.voiceDurationSec / Math.min(tailMaxRate, Math.max(baseSpeed, sharedRate));
        // Keep last line close to its natural start when possible, only pulling back as needed to fit before video end
        const idealLastStart = Math.max(
          minLastStartAfterPen,
          Math.min(desiredStarts[lastIdx], maxLastStartForFit)
        );
        const lastAvail = tailTargetEndSec - idealLastStart;
        const appliedLastRate =
          lastAvail > 0.15
            ? Math.min(tailMaxRate, Math.max(baseSpeed, lastSeg.voiceDurationSec / lastAvail))
            : tailMaxRate;
        recomputeEvent(lastIdx, idealLastStart, appliedLastRate);
      }
    }

    maxEventEndSec = voiceEvents.reduce((acc, ev) => Math.max(acc, ev.endSec), 0);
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
