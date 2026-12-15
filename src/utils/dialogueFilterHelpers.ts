import type { DialogueLine, LineTimingMetrics } from '../types';

export type DialogueFilterMode = 'all' | 'needs_pacing' | `char:${string}`;

export interface FilteredDialogueItem {
  line: DialogueLine;
  originalIndex: number;
}

/**
 * Strips Vietnamese diacritics for forgiving Vietnamese search while keeping Khmer Unicode intact.
 */
export function normalizeSearchText(input: string): string {
  return (input || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

/**
 * Returns true when a rendered line needed >1.05x speedup or was pushed later to avoid overlap.
 */
export function isLineNeedingPacingReview(metric?: LineTimingMetrics | null): boolean {
  if (!metric) return false;
  return metric.playbackRate > 1.05 || Boolean(metric.wasPushed);
}

export function countLinesNeedingPacingReview(
  lines: DialogueLine[],
  lineTimingMetrics: Record<string, LineTimingMetrics>
): number {
  let count = 0;
  for (const line of lines) {
    if (isLineNeedingPacingReview(lineTimingMetrics[line.id])) {
      count += 1;
    }
  }
  return count;
}

export function filterDialogueLines(params: {
  lines: DialogueLine[];
  query: string;
  filter: DialogueFilterMode;
  lineTimingMetrics: Record<string, LineTimingMetrics>;
}): FilteredDialogueItem[] {
  const { lines, query, filter, lineTimingMetrics } = params;
  const rawQuery = (query || '').trim().toLowerCase();
  const normalizedQuery = normalizeSearchText(query);

  const results: FilteredDialogueItem[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (filter === 'needs_pacing') {
      if (!isLineNeedingPacingReview(lineTimingMetrics[line.id])) {
        continue;
      }
    } else if (filter.startsWith('char:')) {
      const targetCharId = filter.slice('char:'.length);
      if (line.characterId !== targetCharId) {
        continue;
      }
    }

    if (rawQuery) {
      const rawHaystack = `${line.khmerText || ''}\n${line.vietnameseMeaning || ''}\n${line.actingNote || ''}`.toLowerCase();
      const matchesRaw = rawHaystack.includes(rawQuery);
      const matchesNormalized =
        !matchesRaw &&
        normalizedQuery.length > 0 &&
        normalizeSearchText(rawHaystack).includes(normalizedQuery);
      if (!matchesRaw && !matchesNormalized) {
        continue;
      }
    }

    results.push({ line, originalIndex: i });
  }

  return results;
}
