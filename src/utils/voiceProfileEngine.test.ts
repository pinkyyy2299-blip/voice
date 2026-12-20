import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRelationshipSummaryLine,
  buildTtsActingPrompt,
  FEMALE_VOICES,
  getGroupedGeminiVoices,
  MALE_VOICES,
  normalizeAgeGroupCode,
  normalizeGenderCode,
  resolveCharacterVoiceProfile,
} from './voiceProfileEngine';
import {
  buildCombinedSingleSpeakerStyle,
  buildSpeechStylePrompt,
} from './scriptHelpers';
import { INITIAL_CHARACTERS, INITIAL_LINES } from '../data/presets';

test('hard gender lock: male character NEVER receives a female voice even if AI suggests Kore/Zephyr', () => {
  const res = resolveCharacterVoiceProfile({
    name: 'Chú Sovan',
    gender: 'male',
    ageGroup: 'elder',
    ageRange: '55–65 tuổi',
    socialRole: 'Chú lớn tuổi (Khách hàng)',
    toneStyle: 'Trầm ấm, hiền hậu, nhịp hơi chậm rãi',
    voiceId: 'Kore',
  });

  assert.equal(res.gender, 'Nam');
  assert.equal(res.genderCode, 'male');
  assert.equal(res.wasGenderCorrected, true);
  assert.ok(MALE_VOICES.includes(res.voiceId), `Expected male voice, got ${res.voiceId}`);
  assert.equal(res.voiceId, 'Charon');
});

test('hard gender lock: female character NEVER receives a male voice even if AI suggests Charon/Puck', () => {
  const res = resolveCharacterVoiceProfile({
    name: 'Cô bán hàng',
    gender: 'female',
    ageGroup: 'young',
    ageRange: '22–28 tuổi',
    socialRole: 'Cô nhân viên bán hàng',
    toneStyle: 'Tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa',
    voiceId: 'Charon',
  });

  assert.equal(res.gender, 'Nữ');
  assert.equal(res.genderCode, 'female');
  assert.equal(res.wasGenderCorrected, true);
  assert.ok(FEMALE_VOICES.includes(res.voiceId), `Expected female voice, got ${res.voiceId}`);
  assert.equal(res.voiceId, 'Zephyr');
});

test('strict voice matrix picks exact optimal voices across all 8 Gemini roles', () => {
  const cases: Array<{
    label: string;
    input: Parameters<typeof resolveCharacterVoiceProfile>[0];
    expected: string;
  }> = [
    {
      label: 'child male -> Puck',
      input: {
        gender: 'male',
        ageGroup: 'child',
        ageRange: '8–12 tuổi',
        socialRole: 'Cháu trai',
        toneStyle: 'Hào hứng, năng động',
      },
      expected: 'Puck',
    },
    {
      label: 'adult male consultant -> Fenrir',
      input: {
        gender: 'male',
        ageGroup: 'young',
        ageRange: '28–35 tuổi',
        socialRole: 'Nhân viên tư vấn',
        toneStyle: 'Rõ ràng, dứt khoát',
      },
      expected: 'Fenrir',
    },
    {
      label: 'elder gentle uncle 55–65 -> Charon',
      input: {
        gender: 'male',
        ageGroup: 'elder',
        ageRange: '55–65 tuổi',
        socialRole: 'Chú lớn tuổi (Khách hàng)',
        toneStyle: 'Trầm chậm, hiền hậu, hơi khàn ấm',
      },
      expected: 'Charon',
    },
    {
      label: 'elder authoritative doctor/grandpa -> Orus',
      input: {
        gender: 'male',
        ageGroup: 'elder',
        ageRange: '60–70 tuổi',
        socialRole: 'Ông bác sĩ chuyên gia nghiêm nghị',
        toneStyle: 'Sâu, chững chạc, uy tín',
      },
      expected: 'Orus',
    },
    {
      label: 'child/teen female niece -> Leda',
      input: {
        gender: 'female',
        ageGroup: 'child',
        ageRange: '9–13 tuổi',
        socialRole: 'Cháu gái',
        toneStyle: 'Ngọt ngào, dễ thương',
      },
      expected: 'Leda',
    },
    {
      label: 'young female sales 22–28 -> Zephyr',
      input: {
        gender: 'female',
        ageGroup: 'young',
        ageRange: '22–28 tuổi',
        socialRole: 'Cô nhân viên bán hàng',
        toneStyle: 'Tươi sáng, lễ phép, niềm nở',
      },
      expected: 'Zephyr',
    },
    {
      label: 'mature female teacher 34–42 -> Kore',
      input: {
        gender: 'female',
        ageGroup: 'middle',
        ageRange: '34–42 tuổi',
        socialRole: 'Cô giáo hướng dẫn',
        toneStyle: 'Rõ nét, đĩnh đạc, đáng tin cậy',
      },
      expected: 'Kore',
    },
    {
      label: 'elder female mother/grandma 56+ -> Aoede',
      input: {
        gender: 'female',
        ageGroup: 'elder',
        ageRange: '58–66 tuổi',
        socialRole: 'Bà nội / Mẹ lớn tuổi',
        toneStyle: 'Ấm áp, dịu dàng, truyền cảm',
      },
      expected: 'Aoede',
    },
  ];

  for (const tc of cases) {
    const res = resolveCharacterVoiceProfile(tc.input);
    assert.equal(res.voiceId, tc.expected, `Failed case: ${tc.label}`);
  }
});

test('dual-speaker same-gender anti-collision selects next best voice of the SAME gender', () => {
  const first = resolveCharacterVoiceProfile({
    name: 'Bạn nữ 1',
    gender: 'female',
    ageGroup: 'young',
    ageRange: '22–26 tuổi',
    socialRole: 'Cô bán hàng',
  });
  const second = resolveCharacterVoiceProfile(
    {
      name: 'Bạn nữ 2',
      gender: 'female',
      ageGroup: 'young',
      ageRange: '22–26 tuổi',
      socialRole: 'Cô bán hàng',
    },
    [first.voiceId]
  );

  assert.equal(first.voiceId, 'Zephyr');
  assert.equal(second.voiceId, 'Kore');
  assert.ok(FEMALE_VOICES.includes(second.voiceId), 'Second voice must still be female');

  // Two young/energetic males should get high-contrast Puck <-> Charon
  const male1 = resolveCharacterVoiceProfile({
    name: 'Nam reviewer 1',
    gender: 'male',
    ageGroup: 'young',
    ageRange: '18–24 tuổi',
    socialRole: 'Reviewer hào hứng',
    toneStyle: 'Nhanh nhẹn, năng động, sôi nổi',
  });
  const male2 = resolveCharacterVoiceProfile(
    {
      name: 'Nam reviewer 2',
      gender: 'male',
      ageGroup: 'young',
      ageRange: '20–26 tuổi',
      socialRole: 'Bạn đồng hành',
      toneStyle: 'Năng động, thân thiện',
    },
    [male1.voiceId]
  );
  assert.equal(male1.voiceId, 'Puck');
  assert.equal(male2.voiceId, 'Charon');
  assert.ok(MALE_VOICES.includes(male2.voiceId), 'Second male voice must still be male');
});

test('ttsActingPrompt is generated cleanly with natural pacing cues and injected into Gemini TTS style prompts', () => {
  const prompt = buildTtsActingPrompt({
    genderCode: 'male',
    ageGroupCode: 'elder',
    ageRange: '55–65 tuổi',
    socialRole: 'Chú lớn tuổi',
    toneStyle: 'Trầm ấm, hiền hậu, nhịp hơi chậm rãi',
  });

  assert.match(prompt, /giọng nam khoảng 55–65 tuổi/i);
  assert.match(prompt, /Chú lớn tuổi/i);
  assert.match(prompt, /trầm ấm, hiền hậu/i);
  assert.match(prompt, /nhịp hơi chậm rãi/i);

  const elderAutoPacePrompt = buildTtsActingPrompt({
    genderCode: 'male',
    ageGroupCode: 'elder',
    ageRange: '60–68 tuổi',
    socialRole: 'Ông nội',
    toneStyle: 'Trầm ấm, hiền hậu',
  });
  assert.match(elderAutoPacePrompt, /nhịp thong thả trầm tĩnh/i);

  const salesPrompt = buildTtsActingPrompt({
    genderCode: 'female',
    ageGroupCode: 'young',
    ageRange: '22–28 tuổi',
    socialRole: 'Cô nhân viên bán hàng',
    toneStyle: 'Tươi sáng, nhiệt tình',
  });
  assert.match(salesPrompt, /nhịp nhanh vừa giàu năng lượng/i);

  const lineStyle = buildSpeechStylePrompt(INITIAL_CHARACTERS[0], 'Thân thiện', 'Cười nhẹ');
  assert.match(lineStyle, /Acting style directive:/);
  assert.match(lineStyle, /26–32 tuổi/);

  const monoStyle = buildCombinedSingleSpeakerStyle(INITIAL_CHARACTERS[1], INITIAL_LINES);
  assert.match(monoStyle, /Acting style directive:/);
  assert.match(monoStyle, /20–26 tuổi/);
});

test('getGroupedGeminiVoices places matching gender group first', () => {
  const maleGroups = getGroupedGeminiVoices('Nam');
  assert.equal(maleGroups[0].gender, 'Nam');
  assert.equal(maleGroups[1].gender, 'Nữ');
  assert.deepEqual(
    maleGroups[0].voices.map((v) => v.id),
    ['Puck', 'Fenrir', 'Charon', 'Orus']
  );

  const femaleGroups = getGroupedGeminiVoices('Nữ');
  assert.equal(femaleGroups[0].gender, 'Nữ');
  assert.equal(femaleGroups[1].gender, 'Nam');
  assert.deepEqual(
    femaleGroups[0].voices.map((v) => v.id),
    ['Leda', 'Zephyr', 'Kore', 'Aoede']
  );
});

test('normalize helpers handle both English codes and Vietnamese labels + relationship summary line', () => {
  assert.equal(normalizeGenderCode('male'), 'male');
  assert.equal(normalizeGenderCode('Nam'), 'male');
  assert.equal(normalizeGenderCode('female'), 'female');
  assert.equal(normalizeGenderCode('Nữ'), 'female');

  assert.equal(normalizeAgeGroupCode('elder'), 'elder');
  assert.equal(normalizeAgeGroupCode('Lớn tuổi'), 'elder');
  assert.equal(normalizeAgeGroupCode(undefined, '58–64 tuổi'), 'elder');
  assert.equal(normalizeAgeGroupCode(undefined, '9–12 tuổi'), 'child');

  const summary = buildRelationshipSummaryLine(
    INITIAL_CHARACTERS,
    'Anh khách quen trò chuyện với em gái bán cà phê'
  );
  assert.match(summary, /Nam 26–32 tuổi/);
  assert.match(summary, /Nữ 20–26 tuổi/);
  assert.match(summary, /↔/);
});

test('buildRelationshipSummaryLine supports 3–4 characters and 4 same-gender characters get 4 distinct voices', () => {
  const usedFemale = new Set<string>();
  const femaleProfiles = ['Bé gái', 'Cô bán hàng', 'Cô giáo', 'Bà ngoại'].map((name, i) => {
    const ageGroup = (['child', 'young', 'middle', 'elder'] as const)[i];
    const resolved = resolveCharacterVoiceProfile(
      { name, gender: 'female', ageGroup },
      usedFemale
    );
    usedFemale.add(resolved.voiceId);
    return {
      ...INITIAL_CHARACTERS[1],
      id: `f_${i + 1}`,
      name,
      gender: resolved.gender,
      ageGroup: resolved.ageGroup,
      ageRange: resolved.ageRange,
      socialRole: name,
      voiceId: resolved.voiceId,
    };
  });

  assert.equal(usedFemale.size, 4);
  for (const v of usedFemale) {
    assert.ok(FEMALE_VOICES.includes(v as (typeof FEMALE_VOICES)[number]));
  }

  const summary4 = buildRelationshipSummaryLine(femaleProfiles, 'Gia đình 4 thế hệ');
  assert.equal(summary4.split('↔').length, 4);
  assert.match(summary4, /Gia đình 4 thế hệ/);
});

