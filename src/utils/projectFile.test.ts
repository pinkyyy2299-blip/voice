import test from 'node:test';
import assert from 'node:assert/strict';
import type { CharacterProfile, DialogueLine, MixerSettings } from '../types';
import {
  buildProjectDownloadFilename,
  buildProjectFileJson,
  parseProjectFileJson,
  PROJECT_FILE_SCHEMA_VERSION,
} from './projectFile';

const FALLBACK_MIXER: MixerSettings = {
  bgmSelection: 'none',
  bgmVolume: 35,
  fadeInOut: true,
  autoDucking: true,
  playbackSpeed: 1.0,
  linePauseSec: 0.5,
  synthesisMode: 'seamless',
  ttsModel: 'auto',
  videoTimeSync: false,
  autoFitToSlot: true,
  keepOriginalVideoAudio: true,
  originalAudioVolume: 90,
  originalSpeechDuckLevel: 25,
};

const SAMPLE_CHARACTERS: CharacterProfile[] = [
  {
    id: 'char_host_1',
    name: 'MC Minh',
    voiceId: 'Fenrir',
    gender: 'Nam',
    ageGroup: 'Thanh niên',
    defaultTone: 'Ấm áp',
    actingDirection: 'Đọc tự nhiên',
    previewGreetingKhmer: 'សួស្តី',
    previewGreetingVi: 'Xin chào',
  },
];

const SAMPLE_LINES: DialogueLine[] = [
  {
    id: 'line_1',
    characterId: 'char_host_1',
    characterName: 'MC Minh',
    khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា',
    vietnameseMeaning: 'Xin chào mọi người',
    emotion: 'Vui vẻ',
    actingNote: 'Nhấn giọng',
    startTime: '00:00.5',
    endTime: '00:03.0',
  },
];

test('buildProjectFileJson & parseProjectFileJson round-trip cleanly and never include sensitive fields', () => {
  const dirtyInput = {
    scriptTitle: 'Review Spa Phnom Penh',
    contextSummary: 'Quảng cáo spa làm đẹp',
    relationshipSummary: 'MC nói với khán giả',
    voiceMode: 'single' as const,
    characters: [
      {
        ...SAMPLE_CHARACTERS[0],
        apiKey: 'AIzaSySECRET_SHOULD_NEVER_EXPORT_123456',
      } as CharacterProfile,
    ],
    lines: SAMPLE_LINES,
    mixerSettings: {
      ...FALLBACK_MIXER,
      bgmSelection: 'warm_rhodes_story',
      bgmVolume: 42,
      videoTimeSync: true,
    },
    exportedAt: '2026-12-15T12:00:00.000Z',
    // Simulate accidental sensitive fields attached to input object
    sessionToken: 'secret-token-xyz',
    apiKeys: ['AIzaSySECRET_SHOULD_NEVER_EXPORT_999999'],
  };

  const json = buildProjectFileJson(dirtyInput);
  assert.equal(json.includes('AIzaSy'), false);
  assert.equal(json.includes('sessionToken'), false);
  assert.equal(json.includes('secret-token-xyz'), false);
  assert.equal(json.includes('apiKeys'), false);

  const parsed = parseProjectFileJson(json, FALLBACK_MIXER);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.project.schemaVersion, PROJECT_FILE_SCHEMA_VERSION);
    assert.equal(parsed.project.scriptTitle, 'Review Spa Phnom Penh');
    assert.equal(parsed.project.voiceMode, 'single');
    assert.equal(parsed.project.characters.length, 1);
    assert.equal(parsed.project.characters[0].voiceId, 'Fenrir');
    assert.equal(parsed.project.lines.length, 1);
    assert.equal(parsed.project.lines[0].startTime, '00:00.5');
    assert.equal(parsed.project.mixerSettings.bgmSelection, 'warm_rhodes_story');
    assert.equal(parsed.project.mixerSettings.bgmVolume, 42);
    assert.equal(parsed.project.mixerSettings.videoTimeSync, true);
  }
});

test('parseProjectFileJson rejects malformed JSON, wrong schema versions, missing lines/characters, and clamps unsafe values', () => {
  assert.equal(parseProjectFileJson('', FALLBACK_MIXER).ok, false);
  assert.equal(parseProjectFileJson('{broken', FALLBACK_MIXER).ok, false);
  assert.equal(parseProjectFileJson('[]', FALLBACK_MIXER).ok, false);
  assert.equal(
    parseProjectFileJson(
      JSON.stringify({ schemaVersion: 99, characters: [], lines: [] }),
      FALLBACK_MIXER
    ).ok,
    false
  );
  assert.equal(
    parseProjectFileJson(
      JSON.stringify({ schemaVersion: 1, characters: [], lines: [] }),
      FALLBACK_MIXER
    ).ok,
    false
  );

  // Clamping & legacy normalization test
  const untrustedPayload = JSON.stringify({
    schemaVersion: 1,
    scriptTitle: 'Dự án test clamp',
    voiceMode: 'single',
    characters: [
      {
        id: 'c1',
        name: 'A',
        voiceId: 'INVALID_VOICE',
        gender: 'Nam',
      },
    ],
    lines: [
      {
        id: 'l1',
        characterId: 'missing_char',
        khmerText: 'សួស្តី',
        vietnameseMeaning: 'Xin chào',
        emotion: 'Không tồn tại',
        voiceOverride: 'INVALID_VOICE',
      },
    ],
    mixerSettings: {
      bgmSelection: 'bgm_khmer_lofi',
      bgmVolume: 999,
      playbackSpeed: 0.1,
      linePauseSec: -5,
      synthesisMode: 'segmented',
    },
  });

  const parsed = parseProjectFileJson(untrustedPayload, FALLBACK_MIXER);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.project.lines[0].characterId, 'c1');
    assert.equal(parsed.project.lines[0].emotion, 'Tự nhiên');
    assert.equal(parsed.project.lines[0].voiceOverride, undefined);
    assert.equal(parsed.project.mixerSettings.bgmSelection, 'warm_rhodes_story');
    assert.equal(parsed.project.mixerSettings.bgmVolume, 100);
    assert.equal(parsed.project.mixerSettings.playbackSpeed, 0.85);
    assert.equal(parsed.project.mixerSettings.linePauseSec, 0);
    assert.equal(parsed.project.mixerSettings.synthesisMode, 'segmented');
  }
});

test('buildProjectDownloadFilename generates clean .khmerproj.json filenames', () => {
  assert.equal(
    buildProjectDownloadFilename('Kịch bản bán hàng #01'),
    'kich_ban_ban_hang_01.khmerproj.json'
  );
  assert.equal(
    buildProjectDownloadFilename(''),
    'khmer_studio_project.khmerproj.json'
  );
});

test('buildProjectFileJson & parseProjectFileJson preserve and sanitize per-segment subtitleStyleOverride', () => {
  const linesWithOverride: DialogueLine[] = [
    {
      ...SAMPLE_LINES[0],
      subtitleStyleOverride: {
        preset: 'solid_black',
        posX: 0.48,
        posY: 0.72,
        maxWidthPercent: 86,
        boxHeightPercent: 22,
        bgOpacity: 1,
        showVietnamese: true,
      },
    },
  ];

  const json = buildProjectFileJson({
    scriptTitle: 'Hardsub Override Project',
    contextSummary: 'Test per-segment override',
    voiceMode: 'single',
    characters: SAMPLE_CHARACTERS,
    lines: linesWithOverride,
    mixerSettings: FALLBACK_MIXER,
  });

  const parsed = parseProjectFileJson(json, FALLBACK_MIXER);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.project.lines[0].subtitleStyleOverride, {
      preset: 'solid_black',
      posX: 0.48,
      posY: 0.72,
      maxWidthPercent: 86,
      boxHeightPercent: 22,
      bgOpacity: 1,
      showVietnamese: true,
    });
  }

  // Clamps out-of-range numeric override values and drops unknown keys
  const untrustedJson = JSON.stringify({
    schemaVersion: 1,
    scriptTitle: 'Clamp Override',
    voiceMode: 'single',
    characters: SAMPLE_CHARACTERS,
    lines: [
      {
        ...SAMPLE_LINES[0],
        subtitleStyleOverride: {
          posX: 999,
          posY: -50,
          bgOpacity: 5,
          maliciousField: 'drop_me',
        },
      },
    ],
    mixerSettings: FALLBACK_MIXER,
  });
  const clamped = parseProjectFileJson(untrustedJson, FALLBACK_MIXER);
  assert.equal(clamped.ok, true);
  if (clamped.ok) {
    const ov = clamped.project.lines[0].subtitleStyleOverride;
    assert.ok(ov);
    assert.ok((ov.posX ?? 0) <= 0.95);
    assert.ok((ov.posY ?? 0) >= 0.05);
    assert.equal(ov.bgOpacity, 1);
    assert.equal('maliciousField' in ov, false);
  }
});

