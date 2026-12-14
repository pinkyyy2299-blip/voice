import type { DialogueLine } from '../types';
import { parseTimestampToSeconds } from './scriptHelpers';
import { hasPronounceableContent, sanitizeTtsText } from './ttsHelpers';

export const MERGE_ADJACENT_MAX_GAP_SEC = 0.7;
export const MERGE_ADJACENT_MAX_DURATION_SEC = 12.0;
export const MERGE_ADJACENT_MAX_CHARS = 260;

export const SINGLE_SPEAKER_MERGE_MAX_GAP_SEC = 1.0;
export const SINGLE_SPEAKER_MERGE_MAX_DURATION_SEC = 15.0;
export const SINGLE_SPEAKER_MERGE_MAX_CHARS = 340;

export interface MergedTtsGroup {
  id: string;
  sourceLineIds: string[];
  primaryLine: DialogueLine;
  mergedKhmerText: string;
  speakerKey: string;
  targetStartSec: number | null;
  targetEndSec: number | null;
  sfxBefore: string;
  sfxAfter: string;
  isSkippedEmpty: boolean;
}

export interface MergeAdjacentTtsStats {
  originalLineCount: number;
  pronounceableLineCount: number;
  mergedGroupCount: number;
  skippedEmptyCount: number;
  savedByMergeCount: number;
  totalApiCallsSavedByPrep: number;
}

export interface MergeAdjacentTtsResult {
  groups: MergedTtsGroup[];
  stats: MergeAdjacentTtsStats;
}

/**
 * Returns true if a line contains ONLY whitespace, punctuation, ellipsis, or sound-effect/stage tags
 * like `[nhạc]`, `[cười]`, `(music)`, `...` — skipping it saves a wasted TTS API call cleanly.
 */
export function isSkippableTtsLine(khmerText: string): boolean {
  const sanitized = sanitizeTtsText(khmerText || '');
  return !hasPronounceableContent(sanitized);
}

const TRAILING_SENTENCE_PUNCT_RE = /[។.!?,;:!?…]$/;

/**
 * Joins two consecutive Khmer lines cleanly with natural pause punctuation
 * (inserts `, ` or `។ ` when the preceding line does not end with `។`, `.`, `!`, `?`, or `,`).
 */
export function joinMergedKhmerLines(
  prevText: string,
  nextText: string,
  gapSec?: number | null
): string {
  const left = (prevText || '').trim();
  const right = (nextText || '').trim();
  if (!left) return right;
  if (!right) return left;
  if (TRAILING_SENTENCE_PUNCT_RE.test(left)) {
    return `${left} ${right}`;
  }
  const sep = typeof gapSec === 'number' && gapSec >= 0.45 ? '។ ' : ', ';
  return `${left}${sep}${right}`;
}

function estimateSpeechDurationSec(text: string): number {
  const clean = (text || '').trim();
  if (!clean) return 0;
  // Approximate ~13 Khmer/Latin characters per second for natural conversational speech
  return Math.max(0.8, Math.min(15, clean.length / 13));
}

function hasActiveSfx(sfxId?: string): boolean {
  return Boolean(sfxId && sfxId !== 'none');
}

/**
 * Smart Adjacent Line Merger for Step 2 TTS:
 * - Skips empty / punctuation-only / stage-tag-only lines (`[nhạc]`, `[cười]`, `...`) with 0 API calls.
 * - When `enabled` is true (default), merges consecutive lines of the SAME character/voice
 *   (and no mid-group SFX interrupts the boundary):
 *   • Dual-speaker dialogues: gap `< 0.7s`, span `<= 12.0s`, length `<= 260 chars`
 *   • Single-speaker scripts (`isSingleSpeaker: true`): gap `< 1.0s`, span `<= 15.0s`, length `<= 340 chars`
 * - Automatically inserts natural Khmer cadence punctuation (`, ` or `។ `) when missing at merge boundaries.
 */
export function mergeAdjacentLinesForTts(
  lines: DialogueLine[],
  resolveSpeakerKey: (line: DialogueLine) => string,
  options?: {
    enabled?: boolean;
    isSingleSpeaker?: boolean;
    maxGapSec?: number;
    maxMergedDurationSec?: number;
    maxMergedChars?: number;
  }
): MergeAdjacentTtsResult {
  const enabled = options?.enabled !== false;
  const isSingleSpeaker = Boolean(options?.isSingleSpeaker);
  const maxGapSec =
    options?.maxGapSec ??
    (isSingleSpeaker ? SINGLE_SPEAKER_MERGE_MAX_GAP_SEC : MERGE_ADJACENT_MAX_GAP_SEC);
  const maxMergedDurationSec =
    options?.maxMergedDurationSec ??
    (isSingleSpeaker ? SINGLE_SPEAKER_MERGE_MAX_DURATION_SEC : MERGE_ADJACENT_MAX_DURATION_SEC);
  const maxMergedChars =
    options?.maxMergedChars ??
    (isSingleSpeaker ? SINGLE_SPEAKER_MERGE_MAX_CHARS : MERGE_ADJACENT_MAX_CHARS);

  const groups: MergedTtsGroup[] = [];
  let pronounceableLineCount = 0;
  let skippedEmptyCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const startSec = parseTimestampToSeconds(line.startTime);
    const endSec = parseTimestampToSeconds(line.endTime);
    const speakerKey = resolveSpeakerKey(line);

    if (isSkippableTtsLine(line.khmerText)) {
      skippedEmptyCount += 1;
      groups.push({
        id: line.id,
        sourceLineIds: [line.id],
        primaryLine: line,
        mergedKhmerText: '',
        speakerKey,
        targetStartSec: startSec,
        targetEndSec: endSec,
        sfxBefore: line.sfxBefore,
        sfxAfter: line.sfxAfter,
        isSkippedEmpty: true,
      });
      continue;
    }

    pronounceableLineCount += 1;
    const cleanText = line.khmerText.trim();
    const prev = groups.length > 0 ? groups[groups.length - 1] : null;

    let canMerge = false;
    let computedGapSec: number | null = null;
    let candidateCombinedText = '';
    if (
      enabled &&
      prev &&
      !prev.isSkippedEmpty &&
      prev.speakerKey === speakerKey &&
      !hasActiveSfx(prev.sfxAfter) &&
      !hasActiveSfx(line.sfxBefore)
    ) {
      if (
        prev.targetStartSec !== null &&
        prev.targetEndSec !== null &&
        startSec !== null &&
        endSec !== null
      ) {
        computedGapSec = startSec - prev.targetEndSec;
      }
      candidateCombinedText = joinMergedKhmerLines(prev.mergedKhmerText, cleanText, computedGapSec);
      if (candidateCombinedText.length <= maxMergedChars) {
        if (
          prev.targetStartSec !== null &&
          prev.targetEndSec !== null &&
          startSec !== null &&
          endSec !== null
        ) {
          const gapSec = computedGapSec ?? 0;
          const combinedSpanSec = Math.max(endSec, prev.targetEndSec) - prev.targetStartSec;
          if (gapSec >= -0.25 && gapSec < maxGapSec && combinedSpanSec <= maxMergedDurationSec) {
            canMerge = true;
          }
        } else if (
          prev.targetStartSec === null &&
          prev.targetEndSec === null &&
          startSec === null &&
          endSec === null
        ) {
          // Non-timestamped script: merge consecutive same-speaker lines up to duration cap
          const estDur = estimateSpeechDurationSec(candidateCombinedText);
          if (estDur <= maxMergedDurationSec) {
            canMerge = true;
          }
        }
      }
    }

    if (canMerge && prev) {
      prev.sourceLineIds.push(line.id);
      prev.mergedKhmerText = candidateCombinedText;
      if (endSec !== null) {
        prev.targetEndSec =
          prev.targetEndSec !== null ? Math.max(prev.targetEndSec, endSec) : endSec;
      }
      prev.sfxAfter = line.sfxAfter;
    } else {
      groups.push({
        id: line.id,
        sourceLineIds: [line.id],
        primaryLine: line,
        mergedKhmerText: cleanText,
        speakerKey,
        targetStartSec: startSec,
        targetEndSec: endSec,
        sfxBefore: line.sfxBefore,
        sfxAfter: line.sfxAfter,
        isSkippedEmpty: false,
      });
    }
  }

  const activeGroups = groups.filter((g) => !g.isSkippedEmpty);
  const mergedGroupCount = activeGroups.length;
  const savedByMergeCount = Math.max(0, pronounceableLineCount - mergedGroupCount);

  return {
    groups,
    stats: {
      originalLineCount: lines.length,
      pronounceableLineCount,
      mergedGroupCount,
      skippedEmptyCount,
      savedByMergeCount,
      totalApiCallsSavedByPrep: savedByMergeCount + skippedEmptyCount,
    },
  };
}
