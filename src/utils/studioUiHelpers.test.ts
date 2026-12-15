import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GEMINI_VOICES } from '../data/presets';
import type { CharacterProfile, DialogueLine } from '../types';
import {
  buildNleTimelineBlocks,
  buildTimeRulerTicks,
  filterVoiceGallery,
  findActiveLineIdAtTime,
  isVoiceRecommendedForCharacter,
} from './studioUiHelpers';

describe('studioUiHelpers', () => {
  it('preserves all 8 real Gemini voices and filters by gender/category/search', () => {
    const all = filterVoiceGallery(GEMINI_VOICES, '', 'all');
    assert.equal(all.length, 8);
    assert.deepEqual(
      all.map((v) => v.voice.id),
      ['Puck', 'Fenrir', 'Charon', 'Orus', 'Leda', 'Zephyr', 'Kore', 'Aoede']
    );

    const maleOnly = filterVoiceGallery(GEMINI_VOICES, '', 'male');
    assert.equal(maleOnly.length, 4);
    assert.ok(maleOnly.every((v) => v.voice.genderCode === 'male'));

    const femaleOnly = filterVoiceGallery(GEMINI_VOICES, '', 'female');
    assert.equal(femaleOnly.length, 4);
    assert.ok(femaleOnly.every((v) => v.voice.genderCode === 'female'));

    const searchCharon = filterVoiceGallery(GEMINI_VOICES, 'charon', 'all');
    assert.equal(searchCharon.length, 1);
    assert.equal(searchCharon[0].voice.id, 'Charon');
  });

  it('recommends matching gender & age Gemini voices for a character', () => {
    const youngFemale: CharacterProfile = {
      id: 'char_b',
      name: 'Nữ chính',
      socialRole: 'Người mua',
      gender: 'Nữ',
      ageGroup: 'Thanh niên',
      ageRange: '18-28 tuổi',
      voiceId: 'Zephyr',
      defaultTone: 'Tự nhiên',
      actingDirection: 'Nhẹ nhàng',
      previewGreetingKhmer: 'សួស្តី',
      previewGreetingVi: 'Xin chào',
    };
    const zephyr = GEMINI_VOICES.find((v) => v.id === 'Zephyr')!;
    const fenrir = GEMINI_VOICES.find((v) => v.id === 'Fenrir')!;

    assert.equal(isVoiceRecommendedForCharacter(zephyr, youngFemale), true);
    assert.equal(isVoiceRecommendedForCharacter(fenrir, youngFemale), false);
  });

  it('computes NLE timeline blocks accurately and resolves active cue by playhead time', () => {
    const chars: CharacterProfile[] = [
      {
        id: 'char_a',
        name: 'Spk_1',
        socialRole: 'Người dẫn',
        gender: 'Nam',
        ageGroup: 'Thanh niên',
        voiceId: 'Fenrir',
        defaultTone: 'Tự nhiên',
        actingDirection: 'Rõ ràng',
        previewGreetingKhmer: 'សួស្តី',
        previewGreetingVi: 'Xin chào',
      },
      {
        id: 'char_b',
        name: 'Spk_2',
        socialRole: 'Khách',
        gender: 'Nữ',
        ageGroup: 'Thanh niên',
        voiceId: 'Zephyr',
        defaultTone: 'Thân thiện',
        actingDirection: 'Vui vẻ',
        previewGreetingKhmer: 'សួស្តី',
        previewGreetingVi: 'Xin chào',
      },
    ];
    const lines: DialogueLine[] = [
      {
        id: 'l1',
        characterId: 'char_a',
        characterName: 'Spk_1',
        khmerText: 'សួស្តីបងប្អូន',
        vietnameseMeaning: 'Xin chào anh chị',
        emotion: 'Tự nhiên',
        actingNote: '',
        startTime: '00:00',
        endTime: '00:05',
      },
      {
        id: 'l2',
        characterId: 'char_b',
        characterName: 'Spk_2',
        khmerText: 'អរគុណច្រើន',
        vietnameseMeaning: 'Cảm ơn nhiều',
        emotion: 'Vui vẻ',
        actingNote: '',
        startTime: '00:06',
        endTime: '00:10',
      },
    ];

    const blocks = buildNleTimelineBlocks(lines, chars, 20, 'dual');
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].speakerSlot, 1);
    assert.equal(blocks[0].leftPercent, 0);
    assert.equal(blocks[0].widthPercent, 25);
    assert.equal(blocks[1].speakerSlot, 2);
    assert.equal(blocks[1].leftPercent, 30);
    assert.equal(blocks[1].widthPercent, 20);

    assert.equal(findActiveLineIdAtTime(blocks, 2.5), 'l1');
    assert.equal(findActiveLineIdAtTime(blocks, 5.5), null);
    assert.equal(findActiveLineIdAtTime(blocks, 7.2), 'l2');

    const ticks = buildTimeRulerTicks(30);
    assert.deepEqual(ticks, [0, 5, 10, 15, 20, 25, 30]);
  });
});
