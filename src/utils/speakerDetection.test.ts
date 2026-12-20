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
    'AI tự nhận diện: Đối thoại · 3 nhân vật (Nam trung niên & Nữ lớn tuổi)'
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
    'AI tự nhận diện: Độc thoại (1 giọng nam review)'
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

test('formatAiDetectionBadgeLabel renders Độc thoại and Đối thoại (2–4 nhân vật) cleanly', () => {
  assert.equal(
    formatAiDetectionBadgeLabel({
      voiceMode: 'single',
      detectedMode: 'single',
      speakerCount: 1,
      speakersSummary: '',
      reason: '',
      source: 'quick_scan',
    }),
    'AI tự nhận diện: Độc thoại'
  );
  assert.equal(
    formatAiDetectionBadgeLabel({
      voiceMode: 'dual',
      detectedMode: 'duo',
      speakerCount: 4,
      speakersSummary: '',
      reason: '',
      source: 'full_analysis',
    }),
    'AI tự nhận diện: Đối thoại (4 nhân vật)'
  );
  assert.equal(
    formatAiDetectionBadgeLabel({
      voiceMode: 'dual',
      detectedMode: 'duo',
      speakerCount: 4,
      speakersSummary: 'Đối thoại: Bố & Mẹ & Con trai & Con gái',
      reason: '',
      source: 'full_analysis',
    }),
    'AI tự nhận diện: Đối thoại · 4 nhân vật (Bố & Mẹ & Con trai & Con gái)'
  );
});

test('buildCharactersFromSpeakerDetection and buildCastAndLinesFromMediaAnalysis preserve 3–4 speakers with unique voices and clamp 5+ to 4', () => {
  const quickFour = buildCharactersFromSpeakerDetection({
    detectedMode: 'duo',
    speakerCount: 4,
    speakersSummary: 'Bố & Mẹ & Con trai & Con gái',
    relationship: 'Gia đình 4 người trò chuyện bữa tối',
    reason: 'Nghe rõ 4 tông giọng gia đình đối đáp.',
    speakers: [
      { name: 'Bố', gender: 'male', ageGroup: 'elder', voiceName: 'Charon' },
      { name: 'Mẹ', gender: 'female', ageGroup: 'elder', voiceName: 'Aoede' },
      { name: 'Con trai', gender: 'male', ageGroup: 'young', voiceName: 'Puck' },
      { name: 'Con gái', gender: 'female', ageGroup: 'child', voiceName: 'Leda' },
    ],
  });
  assert.equal(quickFour.voiceMode, 'dual');
  assert.equal(quickFour.characters.length, 4);
  assert.equal(new Set(quickFour.characters.map((c) => c.voiceId)).size, 4);

  const builtFive = buildCastAndLinesFromMediaAnalysis({
    detectedMode: 'duo',
    speakerCount: 5,
    characters: [
      { id: 'spk_1', name: 'NV1', gender: 'male', ageGroup: 'young', voiceId: 'Puck' },
      { id: 'spk_2', name: 'NV2', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
      { id: 'spk_3', name: 'NV3', gender: 'male', ageGroup: 'elder', voiceId: 'Charon' },
      { id: 'spk_4', name: 'NV4', gender: 'female', ageGroup: 'middle', voiceId: 'Kore' },
      { id: 'spk_5', name: 'NV5', gender: 'male', ageGroup: 'middle', voiceId: 'Fenrir' },
    ],
    segments: [
      { speakerId: 'spk_1', characterName: 'NV1', startTime: '00:00.0', endTime: '00:02.0', khmerText: 'សួស្តីបាទ!' },
      { speakerId: 'spk_2', characterName: 'NV2', startTime: '00:02.1', endTime: '00:04.0', khmerText: 'ចាស៎ សួស្តី!' },
      { speakerId: 'spk_3', characterName: 'NV3', startTime: '00:04.1', endTime: '00:06.0', khmerText: 'ក្មួយអើយ!' },
      { speakerId: 'spk_4', characterName: 'NV4', startTime: '00:06.1', endTime: '00:08.0', khmerText: 'ចាស៎ បង!' },
      { speakerId: 'spk_5', characterName: 'NV5', startTime: '00:08.1', endTime: '00:10.0', khmerText: 'បាទ!' },
    ],
  });
  assert.equal(builtFive.voiceMode, 'dual');
  assert.equal(builtFive.characters.length, 4);
  assert.equal(new Set(builtFive.characters.map((c) => c.voiceId)).size, 4);
  assert.equal(builtFive.lines.length, 5);
});
