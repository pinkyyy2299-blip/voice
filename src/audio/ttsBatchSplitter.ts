/**
 * Smart Batch TTS + Guided RMS Silence Auto-Split
 *
 * Groups uncached TTS dialogue lines by speaker (`characterId::voiceId`) into
 * batches of up to 8 lines / 550 characters, inserts natural sentence-break
 * punctuation joined by `\n\n` so Gemini TTS inserts 350ms–700ms pauses, and
 * splits the synthesized batch `AudioBuffer` back into individual trimmed
 * per-line `AudioBuffer`s using guided 10ms RMS valley detection + dynamic
 * programming.
 */

import { findSpeechTrimBounds, trimAudioBufferSilence } from './silenceTrimmer';
import { isShortTtsExclamation } from '../utils/geminiModelSelector';
import { hasPronounceableContent, sanitizeTtsText } from '../utils/ttsHelpers';

export const MAX_BATCH_LINES = 4;
export const MAX_BATCH_CHARS = 340;
export const MAX_SPLIT_VALLEY_ENERGY = 0.10;
export const MIN_SPLIT_VALLEY_DURATION_SEC = 0.12;

export const MIN_SPLIT_SEGMENT_SEC = 0.22;
export const MIN_VALID_SLICE_DURATION_SEC = 0.15;
export const MIN_LONG_TEXT_SLICE_DURATION_SEC = 0.18;
export const LONG_TEXT_CHAR_THRESHOLD = 10;
export const MAX_SINGLE_SLICE_DURATION_SHARE = 0.85;
export const SPLIT_EDGE_FADE_SEC = 0.008;
export const RMS_FRAME_SEC = 0.01; // 10ms frame resolution
export const RMS_CONTEXT_HALF_FRAMES = 7; // 150ms total context window (ignores ~80ms intra-sentence micro-pauses)
export const SILENCE_TRIM_THRESHOLD = 0.01;
export const GUIDED_DISTANCE_WEIGHT = 0.08;

export interface BatchableTtsTask {
  lineId: string;
  speakerKey: string;
  khmerText: string;
  isShortExclamation?: boolean;
}

export interface BuildSpeakerBatchOptions {
  maxBatchLines?: number;
  maxBatchChars?: number;
  /** When true, only merges consecutive lines of the same speaker (never groups across speaker switches). Default: false. */
  adjacentOnly?: boolean;
}

export interface SpeakerBatchPlan<T extends BatchableTtsTask = BatchableTtsTask> {
  batchId: string;
  speakerKey: string;
  tasks: T[];
  lineTexts: string[];
  mergedBatchText: string;
  isAllShortExclamations: boolean;
  savedCallsCount: number;
}

export interface BatchSplitResult {
  buffers: AudioBuffer[];
  splitValid: boolean;
  splitPointsSec: number[];
  reason?: string;
}

const SENTENCE_END_PUNCT_RE = /[។.!?៕]$/;
const TRAILING_WEAK_PUNCT_RE = /[,;:…]+$/;
const KHMER_CHAR_RE = /[\u1780-\u17FF]/;
const PRONOUNCEABLE_CHAR_GLOBAL_RE = /[\p{L}\p{N}\u1780-\u17FF]/gu;

/**
 * Ensures a line ends with strong sentence-ending punctuation (`។`, `.`, `!`, `?`)
 * so Gemini TTS reliably inserts a 350ms–700ms natural pause between lines joined by `\n\n`.
 */
export function ensureBatchLineEndPunctuation(rawText: string): string {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return '';
  if (SENTENCE_END_PUNCT_RE.test(trimmed)) {
    return trimmed;
  }
  const stripped = trimmed.replace(TRAILING_WEAK_PUNCT_RE, '').trim();
  const base = stripped || trimmed;
  if (SENTENCE_END_PUNCT_RE.test(base)) {
    return base;
  }
  const punct = KHMER_CHAR_RE.test(base) ? '។' : '.';
  return `${base}${punct}`;
}

/**
 * Groups uncached pronounceable TTS tasks by `speakerKey` (preserving each
 * speaker's original order of appearance) into batches up to `MAX_BATCH_LINES` (8)
 * and `MAX_BATCH_CHARS` (550).
 *
 * Very short exclamations (`<= 4 words`) are only batched together with other
 * short exclamations of the same speaker so they preserve Flash TTS routing priority.
 */
export function buildSpeakerBatchPlans<T extends BatchableTtsTask>(
  uncachedTasks: T[],
  options: BuildSpeakerBatchOptions = {}
): SpeakerBatchPlan<T>[] {
  const maxBatchLines = Math.max(1, Math.floor(options.maxBatchLines ?? MAX_BATCH_LINES));
  const maxBatchChars = Math.max(40, Math.floor(options.maxBatchChars ?? MAX_BATCH_CHARS));
  const adjacentOnly = Boolean(options.adjacentOnly);

  const plans: SpeakerBatchPlan<T>[] = [];
  let batchSeq = 0;

  const packIntoBatches = (
    speakerKey: string,
    tasks: T[],
    isAllShortExclamations: boolean
  ) => {
    if (tasks.length === 0) return;

    let currentTasks: T[] = [];
    let currentLineTexts: string[] = [];
    let currentMerged = '';

    const flush = () => {
      if (currentTasks.length === 0) return;
      batchSeq += 1;
      plans.push({
        batchId: `tts_batch_${batchSeq}_${currentTasks[0].lineId}`,
        speakerKey,
        tasks: currentTasks,
        lineTexts: currentLineTexts,
        mergedBatchText: currentMerged,
        isAllShortExclamations,
        savedCallsCount: Math.max(0, currentTasks.length - 1),
      });
      currentTasks = [];
      currentLineTexts = [];
      currentMerged = '';
    };

    for (const task of tasks) {
      const normalizedLine = ensureBatchLineEndPunctuation(task.khmerText);
      const candidateMerged =
        currentMerged.length === 0
          ? normalizedLine
          : `${currentMerged}\n\n${normalizedLine}`;

      const exceedsLineCap = currentTasks.length >= maxBatchLines;
      const exceedsCharCap =
        currentTasks.length > 0 && candidateMerged.length > maxBatchChars;

      if (exceedsLineCap || exceedsCharCap) {
        flush();
        currentTasks = [task];
        currentLineTexts = [normalizedLine];
        currentMerged = normalizedLine;
      } else {
        currentTasks.push(task);
        currentLineTexts.push(normalizedLine);
        currentMerged = candidateMerged;
      }
    }

    flush();
  };

  if (adjacentOnly) {
    let runKey = '';
    let runIsShort = false;
    let runTasks: T[] = [];

    const flushRun = () => {
      if (runTasks.length === 0) return;
      packIntoBatches(runKey, runTasks, runIsShort);
      runTasks = [];
    };

    for (const task of uncachedTasks) {
      const sanitized = sanitizeTtsText(task.khmerText || '');
      if (!hasPronounceableContent(sanitized)) {
        continue;
      }
      const key = task.speakerKey || 'default';
      const isShort =
        typeof task.isShortExclamation === 'boolean'
          ? task.isShortExclamation
          : isShortTtsExclamation(sanitized);

      if (runTasks.length > 0 && (key !== runKey || isShort !== runIsShort)) {
        flushRun();
      }
      runKey = key;
      runIsShort = isShort;
      runTasks.push(task);
    }
    flushRun();
    return plans;
  }

  // Preserve speaker appearance order, keeping normal lines and short exclamations in separate buckets per speaker
  const speakerOrder: string[] = [];
  const speakerBuckets = new Map<string, { normal: T[]; short: T[] }>();

  for (const task of uncachedTasks) {
    const sanitized = sanitizeTtsText(task.khmerText || '');
    if (!hasPronounceableContent(sanitized)) {
      continue;
    }
    const key = task.speakerKey || 'default';
    let bucket = speakerBuckets.get(key);
    if (!bucket) {
      bucket = { normal: [], short: [] };
      speakerBuckets.set(key, bucket);
      speakerOrder.push(key);
    }
    const isShort =
      typeof task.isShortExclamation === 'boolean'
        ? task.isShortExclamation
        : isShortTtsExclamation(sanitized);
    if (isShort) {
      bucket.short.push(task);
    } else {
      bucket.normal.push(task);
    }
  }

  for (const speakerKey of speakerOrder) {
    const bucket = speakerBuckets.get(speakerKey);
    if (!bucket) continue;
    packIntoBatches(speakerKey, bucket.normal, false);
    packIntoBatches(speakerKey, bucket.short, true);
  }

  return plans;
}

function createSliceAudioBuffer(
  numChannels: number,
  length: number,
  sampleRate: number
): AudioBuffer {
  if (typeof AudioBuffer === 'function') {
    try {
      return new AudioBuffer({
        numberOfChannels: numChannels,
        length,
        sampleRate,
      });
    } catch {
      // Fall through to OfflineAudioContext
    }
  }
  if (typeof OfflineAudioContext === 'function') {
    const outCtx = new OfflineAudioContext(numChannels, length, sampleRate);
    return outCtx.createBuffer(numChannels, length, sampleRate);
  }
  // Pure fallback for headless Node.js environments without Web Audio globals
  const channelArrays = Array.from({ length: numChannels }, () => new Float32Array(length));
  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: numChannels,
    getChannelData: (ch: number) => channelArrays[ch],
    copyFromChannel: (dest: Float32Array, ch: number, startInChannel = 0) => {
      dest.set(channelArrays[ch].subarray(startInChannel, startInChannel + dest.length));
    },
    copyToChannel: (src: Float32Array, ch: number, startInChannel = 0) => {
      channelArrays[ch].set(src, startInChannel);
    },
  } as unknown as AudioBuffer;
}

/**
 * Computes normalized speech duration weights for each line based on meaningful
 * pronounceable characters (`sanitizeTtsText` + Unicode letters/digits/Khmer).
 */
export function computeLinePronunciationWeights(lineTexts: string[]): number[] {
  if (lineTexts.length === 0) return [];
  const rawWeights = lineTexts.map((text) => {
    const sanitized = sanitizeTtsText(text || '');
    if (!hasPronounceableContent(sanitized)) return 1;
    const matches = sanitized.match(PRONOUNCEABLE_CHAR_GLOBAL_RE);
    return Math.max(1, matches ? matches.length : sanitized.length);
  });
  const total = rawWeights.reduce((acc, w) => acc + w, 0);
  if (total <= 0) {
    return lineTexts.map(() => 1 / lineTexts.length);
  }
  return rawWeights.map((w) => w / total);
}

function computePercentile(values: Float32Array, percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = Float32Array.from(values).sort();
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * percentile))
  );
  return sorted[idx];
}

function getPeakAmplitude(buffer: AudioBuffer): number {
  let peak = 0;
  const numChannels = Math.max(1, buffer.numberOfChannels);
  for (let ch = 0; ch < numChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      const a = Math.abs(data[i]);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

/**
 * Splits a multi-line synthesized batch `AudioBuffer` back into `K` individual
 * per-line `AudioBuffer`s using Guided RMS Silence Auto-Split:
 * 1. Trims leading/trailing silence (threshold `0.01`).
 * 2. Estimates expected split times `E_m` from normalized pronounceable character weights.
 * 3. Scans 10ms RMS energy frames and 150ms context windows so short intra-sentence
 *    pauses (~80ms) do not trigger false splits while real inter-sentence pauses
 *    (350ms–700ms) score near zero.
 * 4. Solves optimal strictly increasing split points (`t_1 < ... < t_{K-1}`,
 *    min segment `>= 0.22s`) via exact DP minimizing `rms(t) + 0.08 * |t - E_m| / T_speech`.
 * 5. Slices with an 8ms edge fade-in/out and trims each slice with `trimAudioBufferSilence`.
 * 6. Returns `splitValid: false` if any slice is empty, silent, or `< 0.15s`.
 */
export function splitBatchAudioBufferIntoLineBuffers(
  batchBuffer: AudioBuffer,
  lineTexts: string[]
): BatchSplitResult {
  const K = lineTexts.length;
  if (K === 0) {
    return { buffers: [], splitValid: true, splitPointsSec: [] };
  }
  if (K === 1) {
    if (!batchBuffer || batchBuffer.length === 0 || batchBuffer.duration < MIN_VALID_SLICE_DURATION_SEC) {
      return {
        buffers: batchBuffer ? [batchBuffer] : [],
        splitValid: false,
        splitPointsSec: [],
        reason: 'single_buffer_too_short',
      };
    }
    return {
      buffers: [batchBuffer],
      splitValid: true,
      splitPointsSec: [],
    };
  }

  const sampleRate = batchBuffer.sampleRate;
  const numChannels = Math.max(1, batchBuffer.numberOfChannels);
  if (sampleRate <= 0 || batchBuffer.length === 0) {
    return {
      buffers: [],
      splitValid: false,
      splitPointsSec: [],
      reason: 'empty_batch_buffer',
    };
  }

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(batchBuffer.getChannelData(ch));
  }

  // 1. Trim outer silence bounds (threshold 0.01)
  const outerBounds = findSpeechTrimBounds(channels, sampleRate, {
    threshold: SILENCE_TRIM_THRESHOLD,
    padStartSec: 0.015,
    padEndSec: 0.03,
    minDurationSec: MIN_VALID_SLICE_DURATION_SEC,
  });

  const speechStartFrame = outerBounds.startFrame;
  const speechEndFrame = outerBounds.endFrame;
  const speechSampleCount = speechEndFrame - speechStartFrame;
  const speechDurationSec = speechSampleCount / sampleRate;

  if (speechSampleCount <= 0 || speechDurationSec < K * MIN_SPLIT_SEGMENT_SEC) {
    return {
      buffers: [],
      splitValid: false,
      splitPointsSec: [],
      reason: 'batch_speech_too_short',
    };
  }

  // 2. Compute expected cumulative split times E_m (m = 1 .. K-1)
  const weights = computeLinePronunciationWeights(lineTexts);
  const expectedSplitsSec: number[] = [];
  let cumulativeWeight = 0;
  for (let m = 0; m < K - 1; m++) {
    cumulativeWeight += weights[m];
    expectedSplitsSec.push(speechDurationSec * cumulativeWeight);
  }

  // 3. Scan 10ms RMS frames on channel 0 across active speech span
  const samplesPerRmsFrame = Math.max(1, Math.round(sampleRate * RMS_FRAME_SEC));
  const numRmsFrames = Math.floor(speechSampleCount / samplesPerRmsFrame);
  const minGapFrames = Math.max(1, Math.ceil(MIN_SPLIT_SEGMENT_SEC / RMS_FRAME_SEC));

  if (numRmsFrames < K * minGapFrames) {
    return {
      buffers: [],
      splitValid: false,
      splitPointsSec: [],
      reason: 'insufficient_rms_frames',
    };
  }

  const mono = channels[0];
  const frameRms = new Float32Array(numRmsFrames);
  const frameSqPrefix = new Float64Array(numRmsFrames + 1);

  for (let f = 0; f < numRmsFrames; f++) {
    const start = speechStartFrame + f * samplesPerRmsFrame;
    const end = Math.min(speechEndFrame, start + samplesPerRmsFrame);
    let sumSq = 0;
    for (let s = start; s < end; s++) {
      const v = mono[s];
      sumSq += v * v;
    }
    const meanSq = sumSq / Math.max(1, end - start);
    frameRms[f] = Math.sqrt(meanSq);
    frameSqPrefix[f + 1] = frameSqPrefix[f] + meanSq;
  }

  // Reference speech RMS (75th percentile) for scale-invariant energy scoring
  const refRms = Math.max(0.02, computePercentile(frameRms, 0.75));
  const energyScore = new Float32Array(numRmsFrames);

  for (let f = 0; f < numRmsFrames; f++) {
    // Context RMS over +/-70ms (150ms window): stays ~0 inside real 350-700ms pauses,
    // stays high (~0.65+) inside short 80ms intra-sentence micro-pauses!
    const winStart = Math.max(0, f - RMS_CONTEXT_HALF_FRAMES);
    const winEnd = Math.min(numRmsFrames, f + RMS_CONTEXT_HALF_FRAMES + 1);
    const winMeanSq = (frameSqPrefix[winEnd] - frameSqPrefix[winStart]) / Math.max(1, winEnd - winStart);
    const winRms = Math.sqrt(Math.max(0, winMeanSq));

    const normInstant = Math.min(1.2, frameRms[f] / refRms);
    const normContext = Math.min(1.2, winRms / refRms);
    energyScore[f] = 0.25 * normInstant + 0.75 * normContext;
  }

  // 4. Solve optimal strictly increasing split frame indices via exact DP
  const boundaryCount = K - 1;
  const searchWindows: Array<{ lo: number; hi: number }> = [];

  for (let m = 0; m < boundaryCount; m++) {
    const hardLo = (m + 1) * minGapFrames;
    const hardHi = numRmsFrames - (K - 1 - m) * minGapFrames;
    const expSec = expectedSplitsSec[m];
    const leftExpDur = m === 0 ? expSec : expSec - expectedSplitsSec[m - 1];
    const rightExpDur =
      m === boundaryCount - 1
        ? speechDurationSec - expSec
        : expectedSplitsSec[m + 1] - expSec;
    const radiusSec = Math.max(
      0.75,
      Math.min(2.6, Math.max(0.24 * speechDurationSec, 0.85 * Math.max(leftExpDur, rightExpDur)))
    );
    const desiredLo = Math.floor((expSec - radiusSec) / RMS_FRAME_SEC);
    const desiredHi = Math.ceil((expSec + radiusSec) / RMS_FRAME_SEC);
    const lo = Math.max(hardLo, Math.min(hardHi, desiredLo));
    const hi = Math.min(hardHi, Math.max(lo, desiredHi));
    searchWindows.push({ lo, hi });
  }

  const INF = Number.POSITIVE_INFINITY;
  const dp: Float64Array[] = Array.from({ length: boundaryCount }, () =>
    new Float64Array(numRmsFrames).fill(INF)
  );
  const prevIdx: Int32Array[] = Array.from({ length: boundaryCount }, () =>
    new Int32Array(numRmsFrames).fill(-1)
  );

  for (let m = 0; m < boundaryCount; m++) {
    const { lo, hi } = searchWindows[m];
    const expSec = expectedSplitsSec[m];

    if (m === 0) {
      for (let f = lo; f <= hi; f++) {
        const tSec = f * RMS_FRAME_SEC;
        dp[0][f] =
          energyScore[f] +
          (GUIDED_DISTANCE_WEIGHT * Math.abs(tSec - expSec)) / speechDurationSec;
      }
      continue;
    }

    // Build prefix-min over previous boundary's DP table for O(1) transition per frame
    const prevDp = dp[m - 1];
    const bestPrevCost = new Float64Array(numRmsFrames).fill(INF);
    const bestPrevFrame = new Int32Array(numRmsFrames).fill(-1);
    let runCost = INF;
    let runFrame = -1;
    for (let f = 0; f < numRmsFrames; f++) {
      if (prevDp[f] < runCost) {
        runCost = prevDp[f];
        runFrame = f;
      }
      bestPrevCost[f] = runCost;
      bestPrevFrame[f] = runFrame;
    }

    for (let f = lo; f <= hi; f++) {
      const maxPrev = f - minGapFrames;
      if (maxPrev < 0 || !Number.isFinite(bestPrevCost[maxPrev])) continue;
      const tSec = f * RMS_FRAME_SEC;
      const localCost =
        energyScore[f] +
        (GUIDED_DISTANCE_WEIGHT * Math.abs(tSec - expSec)) / speechDurationSec;
      dp[m][f] = bestPrevCost[maxPrev] + localCost;
      prevIdx[m][f] = bestPrevFrame[maxPrev];
    }
  }

  // Backtrack best split frames
  const lastWin = searchWindows[boundaryCount - 1];
  let bestLastFrame = -1;
  let bestTotalCost = INF;
  for (let f = lastWin.lo; f <= lastWin.hi; f++) {
    if (dp[boundaryCount - 1][f] < bestTotalCost) {
      bestTotalCost = dp[boundaryCount - 1][f];
      bestLastFrame = f;
    }
  }

  if (bestLastFrame === -1 || !Number.isFinite(bestTotalCost)) {
    return {
      buffers: [],
      splitValid: false,
      splitPointsSec: [],
      reason: 'no_valid_split_path',
    };
  }

  const chosenFrames = new Array<number>(boundaryCount);
  let cursor = bestLastFrame;
  for (let m = boundaryCount - 1; m >= 0; m--) {
    chosenFrames[m] = cursor;
    cursor = prevIdx[m][cursor];
  }

  // Enforce strict ascending sanity
  for (let m = 1; m < boundaryCount; m++) {
    if (chosenFrames[m] <= chosenFrames[m - 1]) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec: [],
        reason: 'non_monotonic_split_points',
      };
    }
  }

  // Enforce strict real silence valley check: NEVER slice inside active speech or micro-pauses (< 120ms)
  const minValleyFrames = Math.max(1, Math.ceil(MIN_SPLIT_VALLEY_DURATION_SEC / RMS_FRAME_SEC));
  for (let m = 0; m < boundaryCount; m++) {
    const splitFrame = chosenFrames[m];
    if (energyScore[splitFrame] > MAX_SPLIT_VALLEY_ENERGY) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec: [],
        reason: 'split_inside_active_speech',
      };
    }

    // Measure contiguous silence valley width around the chosen split frame (must span >= 120ms)
    if (frameRms[splitFrame] / refRms > MAX_SPLIT_VALLEY_ENERGY) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec: [],
        reason: 'insufficient_silence_valley',
      };
    }
    let left = splitFrame - 1;
    while (left >= 0 && frameRms[left] / refRms <= MAX_SPLIT_VALLEY_ENERGY) {
      left -= 1;
    }
    let right = splitFrame + 1;
    while (right < numRmsFrames && frameRms[right] / refRms <= MAX_SPLIT_VALLEY_ENERGY) {
      right += 1;
    }
    const valleyFrames = right - left - 1;
    if (valleyFrames < minValleyFrames) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec: [],
        reason: 'insufficient_silence_valley',
      };
    }
  }

  // 5. Slice batchBuffer into K AudioBuffers with 8ms edge fade + silence trim
  const sampleBoundaries: number[] = [speechStartFrame];
  const splitPointsSec: number[] = [];
  for (let m = 0; m < boundaryCount; m++) {
    const splitSample = Math.min(
      speechEndFrame,
      speechStartFrame + chosenFrames[m] * samplesPerRmsFrame
    );
    sampleBoundaries.push(splitSample);
    splitPointsSec.push(Number((splitSample / sampleRate).toFixed(4)));
  }
  sampleBoundaries.push(speechEndFrame);

  const outputBuffers: AudioBuffer[] = [];

  for (let i = 0; i < K; i++) {
    const startSample = sampleBoundaries[i];
    const endSample = sampleBoundaries[i + 1];
    const sliceLen = endSample - startSample;

    if (sliceLen <= 0) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec,
        reason: `empty_slice_${i}`,
      };
    }

    const rawSlice = createSliceAudioBuffer(numChannels, sliceLen, sampleRate);
    const fadeSamples = Math.min(
      Math.round(sampleRate * SPLIT_EDGE_FADE_SEC),
      Math.floor(sliceLen / 4)
    );

    for (let ch = 0; ch < numChannels; ch++) {
      const dest = rawSlice.getChannelData(ch);
      dest.set(channels[ch].subarray(startSample, endSample));
      for (let s = 0; s < fadeSamples; s++) {
        const gain = s / fadeSamples;
        dest[s] *= gain;
        dest[sliceLen - 1 - s] *= gain;
      }
    }

    const trimmedSlice = trimAudioBufferSilence(rawSlice, {
      threshold: SILENCE_TRIM_THRESHOLD,
      padStartSec: 0.015,
      padEndSec: 0.03,
      minDurationSec: 0.12,
    });

    // Safety guard: reject empty, too-short (< 0.15s), or silent slices
    if (
      !trimmedSlice ||
      trimmedSlice.length === 0 ||
      trimmedSlice.duration < MIN_VALID_SLICE_DURATION_SEC ||
      getPeakAmplitude(trimmedSlice) < SILENCE_TRIM_THRESHOLD
    ) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec,
        reason: `invalid_slice_${i}_dur_${(trimmedSlice?.duration ?? 0).toFixed(3)}s`,
      };
    }

    outputBuffers.push(trimmedSlice);
  }

  // 6. Ratio anomaly guard: reject badly skewed splits relative to pronounceable character weights
  //    so one sentence can never swallow a neighboring line in a 2–4 line batch.
  const totalTrimmedDuration = outputBuffers.reduce((acc, buf) => acc + buf.duration, 0);
  const pronounceableCharCounts = lineTexts.map((text) => {
    const sanitized = sanitizeTtsText(text || '');
    const matches = sanitized.match(PRONOUNCEABLE_CHAR_GLOBAL_RE);
    return matches ? matches.length : sanitized.length;
  });

  for (let i = 0; i < K; i++) {
    const sliceDur = outputBuffers[i].duration;
    const actualShare = totalTrimmedDuration > 0 ? sliceDur / totalTrimmedDuration : 0;
    const expectedWeight = weights[i] ?? 1 / K;
    const charCount = pronounceableCharCounts[i];

    if (actualShare > Math.max(MAX_SINGLE_SLICE_DURATION_SHARE, expectedWeight * 2.5)) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec,
        reason: `abnormal_slice_share_${i}_${Math.round(actualShare * 100)}pct`,
      };
    }

    if (charCount >= 8 && actualShare < expectedWeight * 0.3) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec,
        reason: `abnormal_underweight_slice_${i}_${Math.round(actualShare * 100)}pct`,
      };
    }

    if (
      sliceDur < MIN_LONG_TEXT_SLICE_DURATION_SEC &&
      charCount >= LONG_TEXT_CHAR_THRESHOLD
    ) {
      return {
        buffers: [],
        splitValid: false,
        splitPointsSec,
        reason: `abnormal_short_slice_${i}_${sliceDur.toFixed(3)}s_${charCount}chars`,
      };
    }
  }

  return {
    buffers: outputBuffers,
    splitValid: true,
    splitPointsSec,
  };
}
