import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatAiDetectionBadgeLabel,
  mapDetectedModeToVoiceMode,
  mapVoiceModeToDetectedMode,
  normalizeDetectedSpeakerMode,
  normalizeSpeakerDetectionResult,
  sanitizeServerSpeakerDetectionJson,
} from './speakerDetection';
import {
  buildCastAndLinesFromMediaAnalysis,
  buildCharactersFromSpeakerDetection,
  getVisibleCharactersForMode,
  syncLinesForVoiceMode,
} from './scriptHelpers';
import { INITIAL_CHARACTERS, INITIAL_LINES } from '../data/presets';

test('normalizeDetectedSpeakerMode strictly classifies single vs duo including aliases and 3+ speakers', () => {
  assert.equal(normalizeDetectedSpeakerMode('single', 1), 'single');
  assert.equal(normalizeDetectedSpeakerMode('SINGLE', 1), 'single');
  assert.equal(normalizeDetectedSpeakerMode('duo', 2), 'duo');
  assert.equal(normalizeDetectedSpeakerMode('dual', 2), 'duo');
  assert.equal(normalizeDetectedSpeakerMode('duo', 4), 'duo');
  assert.equal(normalizeDetectedSpeakerMode(undefined, 3), 'duo');
  assert.equal(normalizeDetectedSpeakerMode(undefined, 1), 'single');
  assert.equal(mapDetectedModeToVoiceMode('single'), 'single');
  assert.equal(mapDetectedModeToVoiceMode('duo'), 'dual');
  assert.equal(mapVoiceModeToDetectedMode('dual'), 'duo');
  assert.equal(mapVoiceModeToDetectedMode('single'), 'single');
});

test('normalizeSpeakerDetectionResult preserves 3+ speakerCount while mapping detectedMode to duo and building clean badge metadata', () => {
  const res = normalizeSpeakerDetectionResult(
    {
      detectedMode: 'duo',
      speakerCount: 3,
      speakersSummary: '2 người: Nam trung niên & Nữ lớn tuổi',
      reason: 'Có 3 giọng trao đổi trong khung hình, gom về 2 vai chính xuyên suốt.',
      speakers: [
        { name: 'Chú Năm', gender: 'Nam', ageGroup: 'Trung niên', voiceName: 'Charon' },
        { name: 'Cô Ba', gender: 'Nữ', ageGroup: 'Lớn tuổi', voiceName: 'Leda' },
      ],
    },
    'quick_scan'
  );

  assert.equal(res.detectedMode, 'duo');
  assert.equal(res.voiceMode, 'dual');
  assert.equal(res.speakerCount, 3);
  assert.equal(res.badge.source, 'quick_scan');
  assert.equal(
    formatAiDetectionBadgeLabel(res.badge),
    'AI tự nhận diện: 2 Người nói (Nam trung niên & Nữ lớn tuổi)'
  );
});

test('buildCharactersFromSpeakerDetection updates Step 2 cast accurately without wiping Step 3 lines', () => {
  const quickSingle = buildCharactersFromSpeakerDetection(
    {
      detectedMode: 'single',
      speakerCount: 1,
      speakersSummary: '1 giọng nữ kể chuyện',
      reason: 'Xuyên suốt video chỉ có 1 giọng nữ thuyết minh chính, bỏ qua tiếng nhạc nền.',
      speakers: [
        {
          name: 'Người kể chuyện',
          gender: 'Nữ',
          ageGroup: 'Thanh niên',
          voiceName: 'Aoede',
        },
      ],
    },
    INITIAL_CHARACTERS
  );

  assert.equal(quickSingle.voiceMode, 'single');
  assert.equal(quickSingle.detectionBadge.voiceMode, 'single');
  const visibleSingle = getVisibleCharactersForMode(quickSingle.characters, quickSingle.voiceMode);
  assert.equal(visibleSingle.length, 1);
  assert.equal(visibleSingle[0].name, 'Người kể chuyện');
  assert.equal(visibleSingle[0].gender, 'Nữ');
  // Young female narrator resolves to young female voice (Zephyr) rather than elder-female Aoede
  assert.equal(visibleSingle[0].voiceId, 'Zephyr');

  // Existing lines remain intact (count preserved, never wiped) and bound cleanly to visible character ID
  const syncedLines = syncLinesForVoiceMode(INITIAL_LINES, quickSingle.voiceMode, visibleSingle);
  assert.equal(syncedLines.length, INITIAL_LINES.length);
  assert.ok(syncedLines.every((l) => l.characterId === visibleSingle[0].id));
  assert.equal(syncedLines[0].khmerText, INITIAL_LINES[0].khmerText);
});

test('buildCastAndLinesFromMediaAnalysis strictly honors detectedMode="single" and returns full_analysis badge', () => {
  const built = buildCastAndLinesFromMediaAnalysis({
    detectedMode: 'single',
    speakerMode: 'single',
    speakerCount: 1,
    speakersSummary: '1 giọng nam review',
    reason: 'Chỉ có 1 giọng nam dẫn chuyện xuyên suốt, tiếng cười nền được bỏ qua.',
    title: 'Review quán bún cá',
    detectedLanguage: 'Tiếng Việt',
    contextSummary: 'Giọng review gần gũi.',
    characters: [
      {
        name: 'Reviewer Nam',
        gender: 'Nam',
        ageGroup: 'Thanh niên',
        voiceName: 'Puck',
      },
    ],
    lines: [
      {
        characterName: 'Reviewer Nam',
        startTime: '00:00.5',
        endTime: '00:04.2',
        khmerText: 'សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះមកសាកបាញ់កាញ់ឆ្ងាញ់ហ្មង!',
        vietnameseMeaning: 'Chào cả nhà, hôm nay đi thử bánh canh ngon tuyệt!',
        emotion: 'Hào hứng',
      },
      {
        characterName: 'Người dẫn', // Slight label drift must still bind to single character ID
        startTime: '00:04.5',
        endTime: '00:08.0',
        khmerText: 'ទឹកស៊ុបផ្អែមធម្មជាតិណាស់ណា។',
        vietnameseMeaning: 'Nước dùng ngọt thanh tự nhiên lắm nha.',
        emotion: 'Vui vẻ',
      },
    ],
  });

  assert.equal(built.voiceMode, 'single');
  assert.equal(built.characters.length, 1);
  assert.equal(built.lines.length, 2);
  assert.ok(built.lines.every((l) => l.characterId === built.characters[0].id));
  assert.equal(built.detectionBadge.source, 'full_analysis');
  assert.equal(built.detectionBadge.detectedMode, 'single');
  assert.equal(built.detectionBadge.speakerCount, 1);
  assert.equal(
    formatAiDetectionBadgeLabel(built.detectionBadge),
    'AI tự nhận diện: 1 Người nói (1 giọng nam review)'
  );
});

test('sanitizeServerSpeakerDetectionJson guarantees clean detectedMode, speakerCount, speakersSummary, and reason', () => {
  const cleaned = sanitizeServerSpeakerDetectionJson({
    detectedMode: 'dual',
    speakerCount: 0,
    speakersSummary: '',
    reason: '',
    speakers: [
      { gender: 'Nam', ageGroup: 'Trung niên' },
      { gender: 'Nữ', ageGroup: 'Thanh niên' },
    ],
  });

  assert.equal(cleaned.detectedMode, 'duo');
  assert.equal(cleaned.speakerMode, 'duo');
  assert.equal(cleaned.speakerCount, 2);
  assert.equal(typeof cleaned.speakersSummary, 'string');
  assert.ok((cleaned.speakersSummary as string).length > 0);
  assert.equal(typeof cleaned.reason, 'string');
  assert.ok((cleaned.reason as string).length > 0);
});
