import type {
  CharacterProfile,
  DialogueLine,
  GeminiVoiceId,
  KhmerStudioProjectFile,
  MixerSettings,
  SynthesisMode,
  TtsModelId,
  VocalRemovalMode,
  VoiceMode,
} from '../types';
import { GEMINI_VOICES, normalizeLegacyBgmId } from '../data/presets';
import {
  getVisibleCharactersForMode,
  normalizeAgeGroup,
  normalizeEmotion,
  normalizeGender,
  normalizeVoiceId,
} from './scriptHelpers';
import { sanitizeSubtitleStyleOverride } from './khmerSubtitleRenderer';

export const PROJECT_FILE_SCHEMA_VERSION = 1 as const;
export const PROJECT_FILE_EXTENSION = '.khmerproj.json';
export const MAX_PROJECT_FILE_BYTES = 2 * 1024 * 1024; // 2 MB safety limit
const MAX_PROJECT_LINES = 500;
const MAX_PROJECT_CHARACTERS = 20;

const VALID_VOICE_IDS = new Set<string>(GEMINI_VOICES.map((v) => v.id));
const VALID_SYNTHESIS_MODES = new Set<SynthesisMode>(['seamless', 'segmented']);
const VALID_TTS_MODELS = new Set<TtsModelId>([
  'auto',
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-pro-preview-tts',
]);
const VALID_VOCAL_REMOVAL_MODES = new Set<VocalRemovalMode>([
  'auto',
  'demucs',
  'browser',
]);

export interface BuildProjectFileInput {
  scriptTitle: string;
  contextSummary: string;
  relationshipSummary?: string;
  voiceMode: VoiceMode;
  characters: CharacterProfile[];
  lines: DialogueLine[];
  mixerSettings: MixerSettings;
  exportedAt?: string;
}

export type ParseProjectFileResult =
  | {
      ok: true;
      project: KhmerStudioProjectFile;
    }
  | {
      ok: false;
      error: string;
    };

function clampNumber(
  raw: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function cleanString(raw: unknown, maxLen: number, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  return raw.slice(0, maxLen);
}

function sanitizeCharacterForProject(
  raw: unknown,
  index: number
): CharacterProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const name = cleanString(rec.name, 120).trim() || `Nhân vật ${index + 1}`;
  const id =
    cleanString(rec.id, 80).trim() || `char_${index + 1}`;
  const voiceId = normalizeVoiceId(
    typeof rec.voiceId === 'string' ? rec.voiceId.trim() : undefined,
    index
  );
  const gender = normalizeGender(
    typeof rec.gender === 'string' ? rec.gender : undefined
  );
  const ageRange = cleanString(rec.ageRange, 40).trim() || undefined;
  const socialRole = cleanString(rec.socialRole, 80).trim() || undefined;
  const ageGroup = normalizeAgeGroup(
    typeof rec.ageGroup === 'string' ? rec.ageGroup : undefined,
    ageRange,
    socialRole
  );
  const toneStyle =
    cleanString(rec.toneStyle, 140).trim() ||
    cleanString(rec.defaultTone, 140).trim() ||
    'Tự nhiên, gần gũi';
  const defaultTone =
    cleanString(rec.defaultTone, 140).trim() || toneStyle;

  return {
    id,
    name,
    voiceId,
    gender,
    ageGroup,
    ...(ageRange ? { ageRange } : {}),
    ...(socialRole ? { socialRole } : {}),
    ...(cleanString(rec.relationship, 140).trim()
      ? { relationship: cleanString(rec.relationship, 140).trim() }
      : {}),
    toneStyle,
    ...(cleanString(rec.analysisReason, 300).trim()
      ? { analysisReason: cleanString(rec.analysisReason, 300).trim() }
      : {}),
    ...(cleanString(rec.ttsActingPrompt, 400).trim()
      ? { ttsActingPrompt: cleanString(rec.ttsActingPrompt, 400).trim() }
      : {}),
    defaultTone,
    actingDirection:
      cleanString(rec.actingDirection, 300).trim() ||
      'Đọc tiếng Khmer khẩu ngữ tự nhiên, đúng nhịp đời thường',
    previewGreetingKhmer: cleanString(rec.previewGreetingKhmer, 400).trim(),
    previewGreetingVi: cleanString(rec.previewGreetingVi, 400).trim(),
  };
}

function sanitizeLineForProject(
  raw: unknown,
  index: number,
  characters: CharacterProfile[]
): DialogueLine | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const khmerText = cleanString(rec.khmerText, 4000).trim();
  const vietnameseMeaning = cleanString(rec.vietnameseMeaning, 4000).trim();
  if (!khmerText && !vietnameseMeaning) return null;

  const fallbackChar = characters[0];
  const rawCharId = cleanString(rec.characterId, 80).trim();
  const matchedChar =
    characters.find((c) => c.id === rawCharId) || fallbackChar;

  const rawVoiceOverride =
    typeof rec.voiceOverride === 'string' ? rec.voiceOverride.trim() : '';
  const voiceOverride: GeminiVoiceId | '' =
    rawVoiceOverride && VALID_VOICE_IDS.has(rawVoiceOverride)
      ? (rawVoiceOverride as GeminiVoiceId)
      : '';

  const startTime = cleanString(rec.startTime, 24).trim() || undefined;
  const endTime = cleanString(rec.endTime, 24).trim() || undefined;
  const subtitleStyleOverride = sanitizeSubtitleStyleOverride(
    rec.subtitleStyleOverride
  );

  return {
    id: cleanString(rec.id, 80).trim() || `line_${index + 1}`,
    characterId: matchedChar ? matchedChar.id : rawCharId || 'char_1',
    characterName:
      matchedChar?.name ||
      cleanString(rec.characterName, 120).trim() ||
      'Nhân vật 1',
    khmerText,
    vietnameseMeaning,
    emotion: normalizeEmotion(
      typeof rec.emotion === 'string' ? rec.emotion : undefined
    ),
    actingNote: cleanString(rec.actingNote, 300).trim(),
    ...(voiceOverride ? { voiceOverride } : {}),
    ...(subtitleStyleOverride ? { subtitleStyleOverride } : {}),
    ...(startTime ? { startTime } : {}),
    ...(endTime ? { endTime } : {}),
  };
}

function sanitizeMixerSettingsForProject(
  raw: unknown,
  fallback: MixerSettings
): MixerSettings {
  const rec =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const rawBgm =
    typeof rec.bgmSelection === 'string'
      ? normalizeLegacyBgmId(rec.bgmSelection)
      : fallback.bgmSelection;

  const rawSynthMode =
    typeof rec.synthesisMode === 'string' &&
    VALID_SYNTHESIS_MODES.has(rec.synthesisMode as SynthesisMode)
      ? (rec.synthesisMode as SynthesisMode)
      : fallback.synthesisMode;

  const rawTtsModel =
    typeof rec.ttsModel === 'string' &&
    VALID_TTS_MODELS.has(rec.ttsModel as TtsModelId)
      ? (rec.ttsModel as TtsModelId)
      : fallback.ttsModel;

  return {
    bgmSelection: rawBgm,
    bgmVolume: Math.round(clampNumber(rec.bgmVolume, 0, 100, fallback.bgmVolume)),
    fadeInOut:
      typeof rec.fadeInOut === 'boolean' ? rec.fadeInOut : fallback.fadeInOut,
    autoDucking:
      typeof rec.autoDucking === 'boolean'
        ? rec.autoDucking
        : fallback.autoDucking,
    playbackSpeed: Number(
      clampNumber(rec.playbackSpeed, 0.85, 1.4, fallback.playbackSpeed).toFixed(2)
    ),
    linePauseSec: Number(
      clampNumber(rec.linePauseSec, 0, 3, fallback.linePauseSec).toFixed(2)
    ),
    synthesisMode: rawSynthMode,
    ttsModel: rawTtsModel,
    videoTimeSync:
      typeof rec.videoTimeSync === 'boolean'
        ? rec.videoTimeSync
        : fallback.videoTimeSync,
    autoFitToSlot:
      typeof rec.autoFitToSlot === 'boolean'
        ? rec.autoFitToSlot
        : fallback.autoFitToSlot,
    keepOriginalVideoAudio:
      typeof rec.keepOriginalVideoAudio === 'boolean'
        ? rec.keepOriginalVideoAudio
        : fallback.keepOriginalVideoAudio,
    originalAudioVolume: Math.round(
      clampNumber(
        rec.originalAudioVolume,
        0,
        100,
        fallback.originalAudioVolume
      )
    ),
    originalSpeechDuckLevel: Math.round(
      clampNumber(
        rec.originalSpeechDuckLevel,
        0,
        100,
        fallback.originalSpeechDuckLevel
      )
    ),
    vocalRemovalMode:
      typeof rec.vocalRemovalMode === 'string' &&
      VALID_VOCAL_REMOVAL_MODES.has(rec.vocalRemovalMode as VocalRemovalMode)
        ? (rec.vocalRemovalMode as VocalRemovalMode)
        : (fallback.vocalRemovalMode ?? 'auto'),
  };
}

/**
 * Strictly serializes ONLY safe project content into `.khmerproj.json`.
 * Never exports API keys, session tokens, credentials, user emails, or arbitrary extra fields.
 */
export function buildProjectFileJson(input: BuildProjectFileInput): string {
  const safeVoiceMode: VoiceMode = input.voiceMode === 'single' ? 'single' : 'dual';
  const sanitizedChars = input.characters
    .slice(0, MAX_PROJECT_CHARACTERS)
    .map((ch, idx) => sanitizeCharacterForProject(ch, idx))
    .filter((ch): ch is CharacterProfile => ch !== null);
  const finalChars = getVisibleCharactersForMode(sanitizedChars, safeVoiceMode);

  const sanitizedLines = input.lines
    .slice(0, MAX_PROJECT_LINES)
    .map((line, idx) => sanitizeLineForProject(line, idx, finalChars))
    .filter((line): line is DialogueLine => line !== null);

  const safeMixer = sanitizeMixerSettingsForProject(
    input.mixerSettings,
    input.mixerSettings
  );

  const payload: KhmerStudioProjectFile = {
    schemaVersion: PROJECT_FILE_SCHEMA_VERSION,
    app: 'Khmer AI Voice Studio Pro',
    exportedAt: input.exportedAt || new Date().toISOString(),
    scriptTitle: cleanString(input.scriptTitle, 200).trim() || 'Dự án Khmer Studio',
    contextSummary: cleanString(input.contextSummary, 1000).trim(),
    ...(cleanString(input.relationshipSummary, 300).trim()
      ? { relationshipSummary: cleanString(input.relationshipSummary, 300).trim() }
      : {}),
    voiceMode: safeVoiceMode,
    characters: finalChars,
    lines: sanitizedLines,
    mixerSettings: safeMixer,
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * Safely parses and schema-validates an untrusted `.khmerproj.json` file.
 */
export function parseProjectFileJson(
  rawJson: string,
  fallbackMixerSettings: MixerSettings
): ParseProjectFileResult {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ok: false, error: 'Tệp dự án trống hoặc không có nội dung hợp lệ.' };
  }

  if (rawJson.length > MAX_PROJECT_FILE_BYTES) {
    return {
      ok: false,
      error: 'Tệp dự án quá lớn (vượt quá giới hạn 2 MB).',
    };
  }

  const cleaned = rawJson.replace(/^\uFEFF/, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return {
      ok: false,
      error: 'Tệp dự án bị lỗi định dạng JSON và không thể đọc được.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'Cấu trúc tệp dự án không hợp lệ (cần đối tượng JSON chuẩn).',
    };
  }

  const obj = parsed as Record<string, unknown>;

  if (
    obj.schemaVersion !== undefined &&
    obj.schemaVersion !== PROJECT_FILE_SCHEMA_VERSION
  ) {
    return {
      ok: false,
      error: `Phiên bản tệp dự án (v${String(obj.schemaVersion)}) chưa được hỗ trợ.`,
    };
  }

  if (!Array.isArray(obj.lines)) {
    return {
      ok: false,
      error: 'Tệp dự án thiếu danh sách câu thoại (`lines`).',
    };
  }

  if (!Array.isArray(obj.characters)) {
    return {
      ok: false,
      error: 'Tệp dự án thiếu danh sách nhân vật (`characters`).',
    };
  }

  const voiceMode: VoiceMode =
    obj.voiceMode === 'single'
      ? 'single'
      : obj.voiceMode === 'dual'
        ? 'dual'
        : obj.characters.length <= 1
          ? 'single'
          : 'dual';

  const sanitizedChars = obj.characters
    .slice(0, MAX_PROJECT_CHARACTERS)
    .map((ch, idx) => sanitizeCharacterForProject(ch, idx))
    .filter((ch): ch is CharacterProfile => ch !== null);

  const finalChars = getVisibleCharactersForMode(sanitizedChars, voiceMode);

  const sanitizedLines = obj.lines
    .slice(0, MAX_PROJECT_LINES)
    .map((line, idx) => sanitizeLineForProject(line, idx, finalChars))
    .filter((line): line is DialogueLine => line !== null);

  if (sanitizedLines.length === 0) {
    return {
      ok: false,
      error: 'Tệp dự án không có câu thoại hợp lệ nào để mở lại.',
    };
  }

  const mixerSettings = sanitizeMixerSettingsForProject(
    obj.mixerSettings,
    fallbackMixerSettings
  );

  const scriptTitle =
    cleanString(obj.scriptTitle, 200).trim() || 'Dự án Khmer Studio';
  const contextSummary = cleanString(obj.contextSummary, 1000).trim();
  const relationshipSummary =
    cleanString(obj.relationshipSummary, 300).trim() || undefined;
  const exportedAt =
    typeof obj.exportedAt === 'string' && obj.exportedAt.trim()
      ? obj.exportedAt.trim().slice(0, 64)
      : new Date().toISOString();

  return {
    ok: true,
    project: {
      schemaVersion: PROJECT_FILE_SCHEMA_VERSION,
      app: 'Khmer AI Voice Studio Pro',
      exportedAt,
      scriptTitle,
      contextSummary,
      ...(relationshipSummary ? { relationshipSummary } : {}),
      voiceMode,
      characters: finalChars,
      lines: sanitizedLines,
      mixerSettings,
    },
  };
}

export function buildProjectDownloadFilename(scriptTitle: string): string {
  const baseSlug = (scriptTitle || 'khmer_studio_project')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);

  return `${baseSlug || 'khmer_studio_project'}${PROJECT_FILE_EXTENSION}`;
}
