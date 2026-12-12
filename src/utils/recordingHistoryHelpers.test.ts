import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cloneScriptSnapshot,
  enforceHistoryLimit,
  formatRecordingDurationMMSS,
  formatRecordingTimestamp,
  generateRecordingAutoTitle,
  MAX_RECORDING_HISTORY,
  sanitizeWavDownloadFilename,
} from './recordingHistoryHelpers';
import type { DialogueLine, RecordingScriptSnapshot } from '../types';

function makeLine(overrides: Partial<DialogueLine> = {}): DialogueLine {
  return {
    id: 'line_1',
    characterId: 'char_1',
    characterName: 'Nhân vật 1',
    khmerText: 'សួស្តីបង ថ្ងៃនេះសុខសប្បាយអត់ហ្នឹង?',
    vietnameseMeaning: 'Chào anh hôm nay anh có khỏe không vậy?',
    emotion: 'Tự nhiên',
    actingNote: '',
    voiceOverride: '',
    sfxBefore: 'none',
    sfxAfter: 'none',
    ...overrides,
  };
}

test('formatRecordingTimestamp formats strictly as HH:mm · DD/MM/YYYY', () => {
  const sampleDate = new Date(2026, 4, 7, 9, 5, 33); // 07/05/2026 09:05
  assert.equal(formatRecordingTimestamp(sampleDate), '09:05 · 07/05/2026');
  assert.equal(formatRecordingTimestamp(sampleDate.getTime()), '09:05 · 07/05/2026');

  const evening = new Date(2026, 11, 25, 22, 48, 0);
  assert.equal(formatRecordingTimestamp(evening), '22:48 · 25/12/2026');
});

test('formatRecordingDurationMMSS formats durations into MM:SS safely', () => {
  assert.equal(formatRecordingDurationMMSS(0), '00:00');
  assert.equal(formatRecordingDurationMMSS(-5), '00:00');
  assert.equal(formatRecordingDurationMMSS(Number.NaN), '00:00');
  assert.equal(formatRecordingDurationMMSS(8.4), '00:08');
  assert.equal(formatRecordingDurationMMSS(65.2), '01:05');
  assert.equal(formatRecordingDurationMMSS(125.9), '02:06');
});

test('generateRecordingAutoTitle prefers media filename, then first 5-6 script words, then fallback', () => {
  // 1. Uploaded video/audio filename cleaned up
  assert.equal(
    generateRecordingAutoTitle({
      mediaFileName: 'review_pho_bo_phnom_penh_final_v2.mp4',
      lines: [makeLine()],
      scriptTitle: 'Quán cà phê sáng',
    }),
    'review pho bo phnom penh final'
  );

  // 2. First 6 words from Vietnamese meaning when no media file
  assert.equal(
    generateRecordingAutoTitle({
      mediaFileName: null,
      lines: [
        makeLine({
          vietnameseMeaning:
            'Chào anh hôm nay trời đẹp quá mình đi uống cà phê nhé',
        }),
      ],
      scriptTitle: 'Quán cà phê sáng',
    }),
    'Chào anh hôm nay trời đẹp'
  );

  // 3. Falls back to scriptTitle when meanings are empty
  assert.equal(
    generateRecordingAutoTitle({
      lines: [makeLine({ vietnameseMeaning: '' })],
      scriptTitle: 'Quán cà phê sáng Phnom Penh cùng bạn bè',
    }),
    'Quán cà phê sáng Phnom Penh'
  );

  // 4. Falls back to Khmer text if both meaning and scriptTitle are empty
  assert.equal(
    generateRecordingAutoTitle({
      lines: [
        makeLine({
          vietnameseMeaning: '',
          khmerText: 'សួស្តី បង ថ្ងៃ នេះ សុខ សប្បាយ អត់',
        }),
      ],
      scriptTitle: '',
    }),
    'សួស្តី បង ថ្ងៃ នេះ សុខ'
  );

  // 5. Safe default when everything is blank
  assert.equal(
    generateRecordingAutoTitle({
      lines: [],
      scriptTitle: '',
    }),
    'Bản thu Khmer mới'
  );
});

test('enforceHistoryLimit keeps newest 10 records and evicts #11+ oldest IDs', () => {
  assert.equal(MAX_RECORDING_HISTORY, 10);

  const items = Array.from({ length: 12 }, (_, idx) => ({
    id: `take_${idx + 1}`,
    createdAtMs: 1_700_000_000_000 + (idx + 1) * 1000,
  }));

  // Shuffle order to verify sorting newest-first
  const shuffled = [items[4], items[11], items[0], items[9], items[2], items[10], items[1], items[7], items[6], items[5], items[8], items[3]];
  const { kept, evictedIds } = enforceHistoryLimit(shuffled, MAX_RECORDING_HISTORY);

  assert.equal(kept.length, 10);
  assert.equal(kept[0].id, 'take_12');
  assert.equal(kept[9].id, 'take_3');
  assert.deepEqual(evictedIds, ['take_2', 'take_1']);
});

test('cloneScriptSnapshot isolates characters and lines from subsequent mutations', () => {
  const original: RecordingScriptSnapshot = {
    voiceMode: 'dual',
    scriptTitle: 'Hội thoại chợ sáng',
    contextSummary: 'Thân mật',
    relationshipSummary: 'Chú lớn tuổi ↔ Cô bán hàng trẻ lễ phép',
    videoTimeSync: true,
    characters: [
      {
        id: 'char_1',
        name: 'Anh Sok',
        gender: 'Nam',
        ageGroup: 'Thanh niên',
        ageRange: '24–30 tuổi',
        socialRole: 'Khách hàng',
        toneStyle: 'Ấm áp, tự nhiên',
        ttsActingPrompt: 'Đọc bằng giọng nam khoảng 24–30 tuổi, vai Khách hàng, ấm áp, tự nhiên',
        voiceId: 'Fenrir',
        defaultTone: 'Ấm áp',
        actingDirection: '',
        previewGreetingKhmer: 'សួស្តី',
        previewGreetingVi: 'Chào',
      },
    ],
    lines: [makeLine()],
  };

  const cloned = cloneScriptSnapshot(original);
  cloned.characters[0].name = 'Đã đổi tên';
  cloned.lines[0].khmerText = 'Đã sửa thoại';

  assert.equal(original.characters[0].name, 'Anh Sok');
  assert.equal(
    original.lines[0].khmerText,
    'សួស្តីបង ថ្ងៃនេះសុខសប្បាយអត់ហ្នឹង?'
  );
  assert.equal(cloned.relationshipSummary, 'Chú lớn tuổi ↔ Cô bán hàng trẻ lễ phép');
  assert.equal(cloned.characters[0].ageRange, '24–30 tuổi');
  assert.equal(cloned.characters[0].socialRole, 'Khách hàng');
  assert.equal(cloned.videoTimeSync, true);
  assert.equal(cloned.voiceMode, 'dual');
});

test('sanitizeWavDownloadFilename strips Vietnamese diacritics and adds variant suffix', () => {
  assert.equal(
    sanitizeWavDownloadFilename('Quán cà phê sáng Đồng Khởi!', 'mix'),
    'quan-ca-phe-sang-dong-khoi-mix-16bit.wav'
  );
  assert.equal(
    sanitizeWavDownloadFilename('Quán cà phê sáng Đồng Khởi!', 'voice'),
    'quan-ca-phe-sang-dong-khoi-voice-only.wav'
  );
  assert.equal(
    sanitizeWavDownloadFilename('សួស្តីបង', 'mix'),
    'khmer-voice-studio-mix-16bit.wav'
  );
});
