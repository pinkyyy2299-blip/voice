import test from 'node:test';
import assert from 'node:assert/strict';
import type { DialogueLine, LineTimingMetrics } from '../types';
import {
  countLinesNeedingPacingReview,
  filterDialogueLines,
  isLineNeedingPacingReview,
} from './dialogueFilterHelpers';

const SAMPLE_LINES: DialogueLine[] = [
  {
    id: 'l1',
    characterId: 'char_1',
    characterName: 'MC Nam',
    khmerText: 'សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះមានប្រូម៉ូសិនពិសេស',
    vietnameseMeaning: 'Xin chào mọi người hôm nay có khuyến mãi đặc biệt',
    emotion: 'Hào hứng',
    actingNote: 'Mở đầu tươi vui',
  },
  {
    id: 'l2',
    characterId: 'char_2',
    characterName: 'Khách Nữ',
    khmerText: 'ចាស៎បង ផលិតផលនេះប្រើល្អមែនទែន',
    vietnameseMeaning: 'Dạ anh sản phẩm này dùng tốt lắm luôn',
    emotion: 'Thân thiện',
    actingNote: 'Nhấn chữ tốt lắm',
  },
  {
    id: 'l3',
    characterId: 'char_1',
    characterName: 'MC Nam',
    khmerText: 'តម្លៃសមរម្យ ដឹកជញ្ជូនដល់ផ្ទះ',
    vietnameseMeaning: 'Giá phải chăng giao hàng tận nhà',
    emotion: 'Tự nhiên',
    actingNote: '',
  },
  {
    id: 'l4',
    characterId: 'char_2',
    characterName: 'Khách Nữ',
    khmerText: 'អរគុណច្រើនបង ខ្ញុំកម្ម៉ង់ពីរឈុត',
    vietnameseMeaning: 'Cảm ơn nhiều anh em đặt hai bộ',
    emotion: 'Hào hứng',
    actingNote: '',
  },
];

const METRICS: Record<string, LineTimingMetrics> = {
  l1: {
    rawDurationSec: 2.0,
    trimmedDurationSec: 1.9,
    fittedDurationSec: 1.9,
    playbackRate: 1.0,
    actualStartSec: 0,
    actualEndSec: 1.9,
    wasPushed: false,
  },
  l2: {
    rawDurationSec: 2.8,
    trimmedDurationSec: 2.6,
    fittedDurationSec: 2.1,
    playbackRate: 1.24,
    actualStartSec: 2.0,
    actualEndSec: 4.1,
    wasPushed: false,
  },
  l3: {
    rawDurationSec: 2.2,
    trimmedDurationSec: 2.0,
    fittedDurationSec: 2.0,
    playbackRate: 1.0,
    actualStartSec: 4.2,
    actualEndSec: 6.2,
    wasPushed: true,
  },
};

test('isLineNeedingPacingReview flags playbackRate > 1.05 or wasPushed === true', () => {
  assert.equal(isLineNeedingPacingReview(undefined), false);
  assert.equal(isLineNeedingPacingReview(METRICS.l1), false);
  assert.equal(isLineNeedingPacingReview(METRICS.l2), true);
  assert.equal(isLineNeedingPacingReview(METRICS.l3), true);
  assert.equal(countLinesNeedingPacingReview(SAMPLE_LINES, METRICS), 2);
});

test('filterDialogueLines filters by Khmer script, accented/unaccented Vietnamese, speaker, and pacing review while preserving originalIndex', () => {
  // Search Khmer substring
  const khmerRes = filterDialogueLines({
    lines: SAMPLE_LINES,
    query: 'ផលិតផល',
    filter: 'all',
    lineTimingMetrics: METRICS,
  });
  assert.deepEqual(
    khmerRes.map((r) => ({ id: r.line.id, idx: r.originalIndex })),
    [{ id: 'l2', idx: 1 }]
  );

  // Search unaccented Vietnamese matching accented vietnameseMeaning
  const viRes = filterDialogueLines({
    lines: SAMPLE_LINES,
    query: 'khuyen mai',
    filter: 'all',
    lineTimingMetrics: METRICS,
  });
  assert.deepEqual(
    viRes.map((r) => ({ id: r.line.id, idx: r.originalIndex })),
    [{ id: 'l1', idx: 0 }]
  );

  // Filter by speaker 2
  const char2Res = filterDialogueLines({
    lines: SAMPLE_LINES,
    query: '',
    filter: 'char:char_2',
    lineTimingMetrics: METRICS,
  });
  assert.deepEqual(
    char2Res.map((r) => ({ id: r.line.id, idx: r.originalIndex })),
    [
      { id: 'l2', idx: 1 },
      { id: 'l4', idx: 3 },
    ]
  );

  // Filter by needs_pacing
  const pacingRes = filterDialogueLines({
    lines: SAMPLE_LINES,
    query: '',
    filter: 'needs_pacing',
    lineTimingMetrics: METRICS,
  });
  assert.deepEqual(
    pacingRes.map((r) => ({ id: r.line.id, idx: r.originalIndex })),
    [
      { id: 'l2', idx: 1 },
      { id: 'l3', idx: 2 },
    ]
  );
});
