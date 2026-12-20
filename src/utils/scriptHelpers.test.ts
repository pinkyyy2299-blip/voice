import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCastAndLinesFromTranslation,
  buildCombinedMasterAudioCacheKey,
  buildCombinedSingleSpeakerStyle,
  buildLineAudioCacheKey,
  buildSpeechStylePrompt,
  computeLineSlotDurationSec,
  estimateTtsApiCalls,
  formatSecondsToTimestamp,
  formatTimecode,
  getCharacterInitial,
  getVisibleCharactersForMode,
  normalizeTimestampValue,
  parseTimestampToSeconds,
  reorderList,
  resolveCharacterLiveActingPrompt,
  resolveCharacterPreviewGreeting,
  resolveLineEffectiveVoice,
  selectTtsDispatchStrategy,
  syncLinesForVoiceMode,
} from './scriptHelpers';
import { INITIAL_CHARACTERS, INITIAL_LINES } from '../data/presets';

test('buildCastAndLinesFromTranslation deduplicates characters and preserves existing voice profiles in dual mode', () => {
  const result = buildCastAndLinesFromTranslation(
    [
      {
        characterName: 'Bong Dara',
        khmerText: 'សួស្តីអូន!',
        vietnameseMeaning: 'Chào em!',
        emotion: 'Thân thiện',
        actingNote: 'Nhẹ nhàng',
      },
      {
        characterName: 'Oun Sreyneang',
        khmerText: 'ចាស៎ សួស្តីបង!',
        vietnameseMeaning: 'Dạ chào anh!',
        emotion: 'Vui vẻ',
      },
      {
        characterName: 'Bong Dara',
        khmerText: 'ថ្ងៃនេះលក់ដាច់អត់ហ្នឹង?',
        vietnameseMeaning: 'Hôm nay bán đắt không nè?',
        emotion: 'Hài hước',
      },
    ],
    INITIAL_CHARACTERS,
    'dual'
  );

  assert.equal(result.characters.length, 2);
  assert.equal(result.characters[0].voiceId, 'Fenrir');
  assert.equal(result.characters[1].voiceId, 'Zephyr');
  assert.equal(result.lines.length, 3);
  assert.equal(result.lines[0].characterId, result.lines[2].characterId);
});

test('buildCastAndLinesFromTranslation applies strict Gender+Age+Role profile resolution when AI returns characters and relationship', () => {
  const result = buildCastAndLinesFromTranslation(
    [
      {
        characterName: 'Chú Sovan',
        khmerText: 'ក្មួយអើយ កាហ្វេមួយកែវប៉ុន្មានដែរ?',
        vietnameseMeaning: 'Cháu ơi, một ly cà phê bao nhiêu vậy?',
        emotion: 'Thân thiện',
      },
      {
        characterName: 'Cô bán hàng',
        khmerText: 'ចាស៎ លោកពូ ៥០០០រៀលចាស៎!',
        vietnameseMeaning: 'Dạ chú 5000 riel ạ!',
        emotion: 'Vui vẻ',
      },
    ],
    [],
    'dual',
    [
      {
        name: 'Chú Sovan',
        gender: 'male',
        ageGroup: 'elder',
        ageRange: '55–65 tuổi',
        socialRole: 'Chú lớn tuổi (Khách hàng)',
        toneStyle: 'Trầm chậm, hiền hậu, ấm áp',
        analysisReason: 'Xưng chú - gọi cháu trong lời thoại gốc.',
        voiceId: 'Kore', // Wrong gender on purpose -> must be hard-locked to male Charon
      },
      {
        name: 'Cô bán hàng',
        gender: 'female',
        ageGroup: 'young',
        ageRange: '22–28 tuổi',
        socialRole: 'Cô nhân viên bán hàng',
        toneStyle: 'Tươi sáng, lễ phép, niềm nở',
        analysisReason: 'Dùng từ lễ phép và xưng cháu/em với chú lớn tuổi.',
        voiceId: 'Puck', // Wrong gender on purpose -> must be hard-locked to female Zephyr
      },
    ],
    'Chú lớn tuổi (bề trên) trò chuyện với Cô bán hàng trẻ (lễ phép)'
  );

  assert.equal(result.characters[0].gender, 'Nam');
  assert.equal(result.characters[0].ageGroup, 'Lớn tuổi');
  assert.equal(result.characters[0].voiceId, 'Charon');
  assert.equal(result.characters[0].ageRange, '55–65 tuổi');
  assert.equal(result.characters[1].gender, 'Nữ');
  assert.equal(result.characters[1].voiceId, 'Zephyr');
  assert.match(result.relationshipSummary || '', /Chú lớn tuổi/);
  assert.ok(result.characters[0].ttsActingPrompt);
});

test('buildCastAndLinesFromTranslation enforces 1 main character across all segments in single mode', () => {
  const result = buildCastAndLinesFromTranslation(
    [
      {
        characterName: 'Người kể chuyện',
        khmerText: 'សួស្តីបងប្អូនទាំងអស់គ្នា!',
        vietnameseMeaning: 'Chào cả nhà nha!',
        emotion: 'Vui vẻ',
      },
      {
        characterName: 'Nhân vật lạ bị lọt',
        khmerText: 'ថ្ងៃនេះខ្ញុំចង់ណែនាំហាងគុយទាវឆ្ងាញ់មួយ។',
        vietnameseMeaning: 'Hôm nay mình giới thiệu một quán hủ tiếu ngon.',
        emotion: 'Hào hứng',
      },
    ],
    INITIAL_CHARACTERS,
    'single'
  );

  assert.equal(result.lines.length, 2);
  assert.equal(result.lines[0].characterId, result.lines[1].characterId);
  assert.equal(result.lines[0].characterName, 'Người kể chuyện');
  assert.equal(result.lines[1].characterName, 'Người kể chuyện');
  assert.equal(result.characters.length, 2);
});

test('getVisibleCharactersForMode returns 1 char in single mode and exact 2 chars in dual mode', () => {
  const singleCast = getVisibleCharactersForMode(INITIAL_CHARACTERS, 'single');
  assert.equal(singleCast.length, 1);
  assert.equal(singleCast[0].name, 'Bong Dara');

  const dualFromOne = getVisibleCharactersForMode([INITIAL_CHARACTERS[0]], 'dual');
  assert.equal(dualFromOne.length, 2);
  assert.notEqual(dualFromOne[0].id, dualFromOne[1].id);
});

test('syncLinesForVoiceMode binds all lines to main char in single mode and restores 2-speaker assignments in dual mode', () => {
  const singleCast = getVisibleCharactersForMode(INITIAL_CHARACTERS, 'single');
  const singleLines = syncLinesForVoiceMode(INITIAL_LINES, 'single', singleCast);
  assert.ok(singleLines.every((l) => l.characterId === singleCast[0].id));

  const dualCast = getVisibleCharactersForMode(INITIAL_CHARACTERS, 'dual');
  const restoredDual = syncLinesForVoiceMode(singleLines, 'dual', dualCast);
  assert.equal(restoredDual[0].characterId, dualCast[0].id);
  assert.equal(restoredDual[1].characterId, dualCast[1].id);
  assert.equal(restoredDual[2].characterId, dualCast[0].id);
});

test('resolveLineEffectiveVoice honors voiceOverride in single mode and character voice in dual mode', () => {
  const singleCast = getVisibleCharactersForMode(INITIAL_CHARACTERS, 'single');
  const lineWithOverride = { ...INITIAL_LINES[0], voiceOverride: 'Aoede' as const };
  const resolvedOverride = resolveLineEffectiveVoice(lineWithOverride, 'single', singleCast);
  assert.equal(resolvedOverride.voiceId, 'Aoede');
  assert.equal(resolvedOverride.isOverride, true);

  const lineDefault = { ...INITIAL_LINES[0], voiceOverride: '' as const };
  const resolvedDefault = resolveLineEffectiveVoice(lineDefault, 'single', singleCast);
  assert.equal(resolvedDefault.voiceId, 'Fenrir');
  assert.equal(resolvedDefault.isOverride, false);

  const resolvedDual2 = resolveLineEffectiveVoice(INITIAL_LINES[1], 'dual', INITIAL_CHARACTERS);
  assert.equal(resolvedDual2.voiceId, 'Zephyr');
  assert.equal(resolvedDual2.character.name, 'Oun Sreyneang');
});

test('selectTtsDispatchStrategy & estimateTtsApiCalls default to 1-request combined mode unless split, overridden, or Video Time-Sync', () => {
  const singleCast = getVisibleCharactersForMode(INITIAL_CHARACTERS, 'single');

  // Default seamless mode in 2-speaker mode uses exact 1 request
  const dualEstimate = estimateTtsApiCalls({
    voiceMode: 'dual',
    synthesisMode: 'seamless',
    validLines: INITIAL_LINES,
    visibleCharacters: INITIAL_CHARACTERS,
  });
  assert.equal(dualEstimate.strategy, 'dual_multispeaker');
  assert.equal(dualEstimate.requestCount, 1);

  // Explicit split mode uses N requests
  const splitEstimate = estimateTtsApiCalls({
    voiceMode: 'dual',
    synthesisMode: 'segmented',
    validLines: INITIAL_LINES,
    visibleCharacters: INITIAL_CHARACTERS,
  });
  assert.equal(splitEstimate.strategy, 'segmented');
  assert.equal(splitEstimate.requestCount, 3);

  // Video Time-Sync mode switches to segmented and discounts cached lines to 0 extra API calls
  const cachedKeys = new Set(
    INITIAL_LINES.slice(0, 2).map((line) => {
      const resolved = resolveLineEffectiveVoice(line, 'dual', INITIAL_CHARACTERS);
      return buildLineAudioCacheKey({
        khmerText: line.khmerText,
        voiceId: resolved.voiceId,
        emotion: line.emotion,
        actingNote: line.actingNote,
        ttsModel: 'gemini-2.5-flash-preview-tts',
        voiceProfileStyle: resolveCharacterLiveActingPrompt(resolved.character),
      });
    })
  );
  const timeSyncEstimate = estimateTtsApiCalls({
    voiceMode: 'dual',
    synthesisMode: 'seamless',
    validLines: INITIAL_LINES,
    visibleCharacters: INITIAL_CHARACTERS,
    videoTimeSync: true,
    cachedKeys,
    ttsModel: 'gemini-2.5-flash-preview-tts',
  });
  assert.equal(timeSyncEstimate.strategy, 'segmented');
  assert.equal(timeSyncEstimate.isVideoTimeSync, true);
  assert.equal(timeSyncEstimate.cachedLineCount, 2);
  assert.equal(timeSyncEstimate.requestCount, 1);

  // 1-speaker combined without override -> 1 request
  const singleLines = INITIAL_LINES.map((l) => ({
    ...l,
    characterId: singleCast[0].id,
    voiceOverride: '' as const,
  }));
  assert.equal(
    selectTtsDispatchStrategy({
      voiceMode: 'single',
      synthesisMode: 'seamless',
      validLines: singleLines,
      visibleCharacters: singleCast,
    }),
    'single_combined'
  );

  // 1-speaker with per-segment voice override -> segmented (N requests)
  const overridden = [
    { ...singleLines[0], voiceOverride: 'Aoede' as const },
    singleLines[1],
  ];
  const overrideEstimate = estimateTtsApiCalls({
    voiceMode: 'single',
    synthesisMode: 'seamless',
    validLines: overridden,
    visibleCharacters: singleCast,
  });
  assert.equal(overrideEstimate.strategy, 'segmented');
  assert.equal(overrideEstimate.requestCount, 2);
  assert.equal(overrideEstimate.hasSingleModeOverride, true);
});

test('parseTimestampToSeconds, normalizeTimestampValue, and computeLineSlotDurationSec handle decimal timestamps accurately', () => {
  assert.equal(parseTimestampToSeconds('00:02.4'), 2.4);
  assert.equal(parseTimestampToSeconds('01:05.8'), 65.8);
  assert.equal(parseTimestampToSeconds('01:02:03.5'), 3723.5);
  assert.equal(parseTimestampToSeconds('12,4s'), 12.4);
  assert.equal(parseTimestampToSeconds('invalid'), null);

  assert.equal(formatSecondsToTimestamp(2.4), '00:02.4');
  assert.equal(formatSecondsToTimestamp(65.8), '01:05.8');
  assert.equal(formatSecondsToTimestamp(59.99), '01:00.0');
  assert.equal(formatSecondsToTimestamp(3599.96), '01:00:00.0');
  assert.equal(normalizeTimestampValue('2.4'), '00:02.4');
  assert.equal(normalizeTimestampValue('00:05'), '00:05.0');

  assert.equal(computeLineSlotDurationSec('00:02.4', '00:05.8'), 3.4);
  assert.equal(computeLineSlotDurationSec('00:06.0', '00:05.0'), null);
});

test('getCharacterInitial picks meaningful initial letter for avatar badge', () => {
  assert.equal(getCharacterInitial('Bong Dara'), 'D');
  assert.equal(getCharacterInitial('Oun Sreyneang'), 'S');
  assert.equal(getCharacterInitial('Reviewer'), 'R');
  assert.equal(getCharacterInitial('   '), '?');
});

test('reorderList swaps positions without mutating original array', () => {
  const src = ['a', 'b', 'c'];
  const moved = reorderList(src, 0, 2);
  assert.deepEqual(moved, ['b', 'c', 'a']);
  assert.deepEqual(src, ['a', 'b', 'c']);
});

test('buildSpeechStylePrompt & buildCombinedSingleSpeakerStyle include natural Khmer cues', () => {
  const prompt = buildSpeechStylePrompt(INITIAL_CHARACTERS[0], 'Vui vẻ', 'Cười nhẹ');
  assert.match(prompt, /Spoken Cambodian Khmer/i);
  assert.match(prompt, /Vui vẻ/);

  const combined = buildCombinedSingleSpeakerStyle(INITIAL_CHARACTERS[0], INITIAL_LINES);
  assert.match(combined, /Part 1: Thân thiện/);
  assert.match(combined, /Part 2: Vui vẻ/);
});

test('formatTimecode renders zero-padded mm:ss.t', () => {
  assert.equal(formatTimecode(0), '00:00.0');
  assert.equal(formatTimecode(65.47), '01:05.4');
});

test('resolveCharacterPreviewGreeting returns custom greeting or gender-matched Khmer honorific fallback', () => {
  assert.equal(
    resolveCharacterPreviewGreeting({
      gender: 'Nam',
      previewGreetingKhmer: 'សួស្តីក្មួយ!',
    }),
    'សួស្តីក្មួយ!'
  );
  assert.match(
    resolveCharacterPreviewGreeting({
      gender: 'Nam',
      previewGreetingKhmer: '   ',
    }),
    /^បាទ/
  );
  assert.match(
    resolveCharacterPreviewGreeting({
      gender: 'Nữ',
      previewGreetingKhmer: '',
    }),
    /^ចាស៎/
  );
});

test('estimateTtsApiCalls reports 0 API calls when seamless single or dual master audio is cached', () => {
  const singleCast = getVisibleCharactersForMode(INITIAL_CHARACTERS, 'single');
  const singleLines = syncLinesForVoiceMode(INITIAL_LINES, 'single', singleCast);
  const singleMasterKey = buildCombinedMasterAudioCacheKey({
    strategy: 'single_combined',
    voiceMode: 'single',
    validLines: singleLines,
    visibleCharacters: singleCast,
    ttsModel: 'gemini-3.8-flash-lite-tts',
  });
  const cachedSingle = estimateTtsApiCalls({
    voiceMode: 'single',
    synthesisMode: 'seamless',
    validLines: singleLines,
    visibleCharacters: singleCast,
    ttsModel: 'gemini-3.8-flash-lite-tts',
    cachedKeys: new Set([singleMasterKey]),
  });
  assert.equal(cachedSingle.strategy, 'single_combined');
  assert.equal(cachedSingle.requestCount, 0);
  assert.equal(cachedSingle.cachedLineCount, singleLines.length);

  const dualCast = getVisibleCharactersForMode(INITIAL_CHARACTERS, 'dual');
  const dualMasterKey = buildCombinedMasterAudioCacheKey({
    strategy: 'dual_multispeaker',
    voiceMode: 'dual',
    validLines: INITIAL_LINES,
    visibleCharacters: dualCast,
    ttsModel: 'gemini-3.8-flash-tts',
  });
  const cachedDual = estimateTtsApiCalls({
    voiceMode: 'dual',
    synthesisMode: 'seamless',
    validLines: INITIAL_LINES,
    visibleCharacters: dualCast,
    ttsModel: 'gemini-3.8-flash-tts',
    cachedKeys: new Set([dualMasterKey]),
  });
  assert.equal(cachedDual.strategy, 'dual_multispeaker');
  assert.equal(cachedDual.requestCount, 0);
  assert.equal(cachedDual.cachedLineCount, INITIAL_LINES.length);
});

test('estimateTtsApiCalls reflects Smart Batch TTS speaker batch count when mergeAdjacentTtsEnabled is true', () => {
  const dualCast = getVisibleCharactersForMode(INITIAL_CHARACTERS, 'dual');
  // 14 alternating lines (7 speaker A -> 4+3 = 2 batches, 7 speaker B -> 4+3 = 2 batches) => 4 speaker batches under MAX_BATCH_LINES=4
  const fourteenLines = Array.from({ length: 14 }, (_, idx) => {
    const ch = dualCast[idx % 2];
    return {
      ...INITIAL_LINES[0],
      id: `batch_est_${idx + 1}`,
      characterId: ch.id,
      characterName: ch.name,
      khmerText: `សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះយើងមានផលិតផលល្អណាស់ លេខ ${idx + 1}`,
    };
  });

  const batched = estimateTtsApiCalls({
    voiceMode: 'dual',
    synthesisMode: 'segmented',
    validLines: fourteenLines,
    visibleCharacters: dualCast,
    videoTimeSync: true,
    mergeAdjacentTtsEnabled: true,
  });
  assert.equal(batched.strategy, 'segmented');
  assert.equal(batched.requestCount, 4);

  const unbatched = estimateTtsApiCalls({
    voiceMode: 'dual',
    synthesisMode: 'segmented',
    validLines: fourteenLines,
    visibleCharacters: dualCast,
    videoTimeSync: true,
    mergeAdjacentTtsEnabled: false,
  });
  assert.equal(unbatched.requestCount, 14);
});

test('3–4 character dialogue workflows preserve all 4 roles, distinct voices, line sync, and force segmented TTS strategy', () => {
  const fourCharTranslation = buildCastAndLinesFromTranslation(
    [
      { characterName: 'Bố', khmerText: 'កូនៗញ៉ាំបាយនៅ?', vietnameseMeaning: 'Các con ăn cơm chưa?' },
      { characterName: 'Mẹ', khmerText: 'ចាស៎ បាយឆ្អិនហើយ។', vietnameseMeaning: 'Dạ cơm chín rồi.' },
      { characterName: 'Anh Hai', khmerText: 'បាទ កូនមកដល់ហើយប៉ា!', vietnameseMeaning: 'Dạ con tới rồi bố!' },
      { characterName: 'Em Út', khmerText: 'ចាស៎ ម៉ាក់ អូនឃ្លានណាស់!', vietnameseMeaning: 'Dạ mẹ con đói quá!' },
      { characterName: 'Hàng xóm thứ 5', khmerText: 'សួស្តីអ្នកជិតខាង!', vietnameseMeaning: 'Chào hàng xóm!' },
    ],
    [],
    'dual',
    [
      { name: 'Bố', gender: 'male', ageGroup: 'elder', voiceId: 'Charon' },
      { name: 'Mẹ', gender: 'female', ageGroup: 'elder', voiceId: 'Aoede' },
      { name: 'Anh Hai', gender: 'male', ageGroup: 'young', voiceId: 'Puck' },
      { name: 'Em Út', gender: 'female', ageGroup: 'child', voiceId: 'Leda' },
    ],
    'Gia đình 4 người ăn cơm tối'
  );

  // Max 4 characters enforced; 5th clamped cleanly
  assert.equal(fourCharTranslation.characters.length, 4);
  assert.equal(new Set(fourCharTranslation.characters.map((c) => c.voiceId)).size, 4);

  const visible = getVisibleCharactersForMode(fourCharTranslation.characters, 'dual');
  assert.equal(visible.length, 4);

  // Sync preserves all 4 character assignments without collapsing char 3 & 4 into char 1
  const synced = syncLinesForVoiceMode(fourCharTranslation.lines, 'dual', visible);
  assert.equal(synced[0].characterId, visible[0].id);
  assert.equal(synced[1].characterId, visible[1].id);
  assert.equal(synced[2].characterId, visible[2].id);
  assert.equal(synced[3].characterId, visible[3].id);

  // resolveLineEffectiveVoice returns exact voice for char 3 & char 4
  assert.equal(resolveLineEffectiveVoice(synced[2], 'dual', visible).voiceId, visible[2].voiceId);
  assert.equal(resolveLineEffectiveVoice(synced[3], 'dual', visible).voiceId, visible[3].voiceId);

  // 3–4 active speakers MUST use 'segmented' strategy (Gemini Multi-Speaker API only supports 2)
  assert.equal(
    selectTtsDispatchStrategy({
      voiceMode: 'dual',
      synthesisMode: 'seamless',
      validLines: synced,
      visibleCharacters: visible,
    }),
    'segmented'
  );
});


