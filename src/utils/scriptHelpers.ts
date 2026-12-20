import type {
  AiSpeakerDetectionBadge,
  AnalyzedMediaCharacter,
  CharacterAgeGroup,
  CharacterGender,
  CharacterProfile,
  DialogueLine,
  GeminiVoiceId,
  LineEmotion,
  MediaAnalysisApiResponse,
  SpeakerDetectionApiResponse,
  SynthesisMode,
  VoiceMode,
} from '../types';
import { GEMINI_VOICES, LINE_EMOTIONS } from '../data/presets';
import { normalizeSpeakerDetectionResult } from './speakerDetection';
import { normalizeMediaAnalysisPayload } from './mediaResponseParser';
import { buildTtsSegmentCacheKey } from './ttsSegmentCache';
import { isShortTtsExclamation } from './geminiModelSelector';
import { buildSpeakerBatchPlans } from '../audio/ttsBatchSplitter';
import { applySingleSpeakerDominanceGuard } from '../audio/silenceChunker';
import { hasPronounceableContent, sanitizeTtsText } from './ttsHelpers';
import {
  ageGroupCodeToVietnamese,
  buildTtsActingPrompt,
  genderCodeToVietnamese,
  normalizeAgeGroupCode,
  normalizeGenderCode,
  resolveCharacterVoiceProfile,
} from './voiceProfileEngine';

export const MAX_DIALOGUE_CHARACTERS = 4;

const VALID_VOICE_IDS = new Set<string>(GEMINI_VOICES.map((v) => v.id));
const VALID_EMOTIONS = new Set<string>(LINE_EMOTIONS);

export function normalizeVoiceId(voice: string | undefined, index: number): GeminiVoiceId {
  if (voice && VALID_VOICE_IDS.has(voice)) {
    return voice as GeminiVoiceId;
  }
  const fallbackOrder: GeminiVoiceId[] = ['Fenrir', 'Zephyr', 'Puck', 'Kore', 'Charon', 'Leda', 'Orus', 'Aoede'];
  return fallbackOrder[index % fallbackOrder.length];
}

export function normalizeEmotion(emotion: string | undefined): LineEmotion {
  if (emotion && VALID_EMOTIONS.has(emotion)) {
    return emotion as LineEmotion;
  }
  return 'Tự nhiên';
}

export function normalizeAgeGroup(
  age: string | undefined,
  ageRange?: string,
  socialRole?: string
): CharacterAgeGroup {
  return ageGroupCodeToVietnamese(normalizeAgeGroupCode(age, ageRange, socialRole));
}

export function normalizeGender(gender: string | undefined): CharacterGender {
  return genderCodeToVietnamese(normalizeGenderCode(gender));
}

export function slugifyCharacterId(name: string, index: number): string {
  const cleaned = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  return cleaned ? `char_${cleaned}` : `char_${index + 1}`;
}

export function createDefaultCharacter(index: number, nameOverride?: string): CharacterProfile {
  const defaultVoice = normalizeVoiceId(undefined, index);
  const voiceMeta = GEMINI_VOICES.find((v) => v.id === defaultVoice);
  const inferredGender: CharacterGender = voiceMeta?.suggestedGender ?? (index % 2 === 0 ? 'Nam' : 'Nữ');
  const name = nameOverride || (index === 0 ? 'Người dẫn chuyện' : `Nhân vật ${index + 1}`);
  const resolved = resolveCharacterVoiceProfile(
    {
      name,
      gender: inferredGender,
      ageGroup: 'young',
      voiceId: defaultVoice,
      socialRole: index === 0 ? 'Người nói chính' : 'Nhân vật đối đáp',
    },
    []
  );
  return {
    id: `${slugifyCharacterId(name, index)}_${index + 1}`,
    name,
    voiceId: resolved.voiceId,
    gender: resolved.gender,
    ageGroup: resolved.ageGroup,
    ageRange: resolved.ageRange,
    socialRole: resolved.socialRole,
    toneStyle: resolved.toneStyle,
    ttsActingPrompt: resolved.ttsActingPrompt,
    defaultTone: resolved.toneStyle,
    actingDirection: 'Đọc tiếng Khmer khẩu ngữ tự nhiên, đúng nhịp đời thường',
    previewGreetingKhmer:
      resolved.gender === 'Nam'
        ? 'បាទ សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះសុខសប្បាយអត់ហ្នឹង?'
        : 'ចាស៎ សួស្តីអ្នកទាំងអស់គ្នា សុខសប្បាយជាទេហ្នឹង?',
    previewGreetingVi:
      resolved.gender === 'Nam'
        ? 'Dạ chào anh chị em cả nhà, hôm nay khỏe không nè?'
        : 'Dạ chào mọi người, hôm nay mọi người khỏe không nè?',
  };
}

/**
 * Ensures the character roster always matches the active VoiceMode:
 * - 'single': exact 1 main character
 * - 'dual': 2 to MAX_DIALOGUE_CHARACTERS (4) characters with distinct default voices
 */
export function getVisibleCharactersForMode(
  characters: CharacterProfile[],
  voiceMode: VoiceMode
): CharacterProfile[] {
  const first = characters[0] ?? createDefaultCharacter(0, 'Nhân vật 1');
  if (voiceMode === 'single') {
    return [first];
  }
  if (characters.length >= 2) {
    return characters.slice(0, MAX_DIALOGUE_CHARACTERS);
  }
  let second = createDefaultCharacter(
    1,
    first.name === 'Nhân vật 2' ? 'Nhân vật đối đáp' : 'Nhân vật 2'
  );
  if (second.voiceId === first.voiceId) {
    const altVoice = GEMINI_VOICES.find((v) => v.id !== first.voiceId)?.id ?? 'Kore';
    second = { ...second, voiceId: altVoice };
  }
  return [first, second];
}

/**
 * Synchronizes dialogue lines whenever the user switches between single (Độc thoại)
 * and dual (Đối thoại 2–4 nhân vật) mode, preserving all 2–4 character assignments.
 */
export function syncLinesForVoiceMode(
  lines: DialogueLine[],
  voiceMode: VoiceMode,
  visibleCharacters: CharacterProfile[]
): DialogueLine[] {
  const primary = visibleCharacters[0];
  if (!primary) return lines;

  if (voiceMode === 'single') {
    return lines.map((line) => ({
      ...line,
      characterId: primary.id,
      characterName: primary.name,
      voiceOverride: line.voiceOverride ?? '',
    }));
  }

  const secondary = visibleCharacters[1] ?? primary;
  const charById = new Map(visibleCharacters.map((c) => [c.id, c]));
  const allCurrentlySame =
    lines.length > 1 &&
    lines.every((l) => l.characterId === primary.id || !charById.has(l.characterId));

  return lines.map((line, idx) => {
    if (allCurrentlySame) {
      const target = idx % 2 === 0 ? primary : secondary;
      return {
        ...line,
        characterId: target.id,
        characterName: target.name,
        voiceOverride: '',
      };
    }
    const assigned = charById.get(line.characterId) ?? primary;
    return {
      ...line,
      characterId: assigned.id,
      characterName: assigned.name,
      voiceOverride: '',
    };
  });
}

export interface RawTranslatedLine {
  characterName: string;
  khmerText: string;
  vietnameseMeaning: string;
  emotion?: string;
  actingNote?: string;
}

function buildProfileFromRawAiCharacter(params: {
  raw?: AnalyzedMediaCharacter;
  fallbackName: string;
  index: number;
  existing?: CharacterProfile;
  usedVoices: Set<GeminiVoiceId>;
  sharedRelationship?: string;
}): CharacterProfile {
  const { raw, fallbackName, index, existing, usedVoices, sharedRelationship } = params;
  const cleanName = (raw?.name || '').trim() || fallbackName;
  const fallbackGender = existing?.gender ?? (index % 2 === 0 ? 'Nam' : 'Nữ');
  const rawTone = (raw?.toneStyle || raw?.defaultTone || '').trim();
  const resolved = resolveCharacterVoiceProfile(
    {
      name: cleanName,
      gender: raw?.gender || fallbackGender,
      ageGroup: raw?.ageGroup || existing?.ageGroup || 'young',
      ageRange: raw?.ageRange,
      socialRole: raw?.socialRole || existing?.socialRole,
      relationship: raw?.relationship || sharedRelationship,
      toneStyle: rawTone || existing?.toneStyle || existing?.defaultTone,
      voiceId: raw?.voiceId || raw?.voiceName || existing?.voiceId,
    },
    usedVoices
  );
  usedVoices.add(resolved.voiceId);

  const id = existing?.id || `${slugifyCharacterId(cleanName, index)}_${index + 1}`;
  const greetingKhmer =
    (raw?.previewGreetingKhmer || '').trim() ||
    (resolved.gender === 'Nam'
      ? 'បាទ សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះសុខសប្បាយអត់ហ្នឹង?'
      : 'ចាស៎ សួស្តីអ្នកទាំងអស់គ្នា សុខសប្បាយជាទេហ្នឹង?');
  const greetingVi =
    (raw?.previewGreetingVi || '').trim() ||
    (resolved.gender === 'Nam'
      ? 'Dạ chào anh chị em cả nhà, hôm nay khỏe không nè?'
      : 'Dạ chào mọi người, hôm nay mọi người khỏe không nè?');

  return {
    id,
    name: cleanName,
    voiceId: resolved.voiceId,
    gender: resolved.gender,
    ageGroup: resolved.ageGroup,
    ageRange: resolved.ageRange,
    socialRole: resolved.socialRole || undefined,
    relationship: (raw?.relationship || sharedRelationship || '').trim() || undefined,
    toneStyle: resolved.toneStyle,
    analysisReason: (raw?.analysisReason || '').trim() || undefined,
    ttsActingPrompt: resolved.ttsActingPrompt,
    defaultTone: resolved.toneStyle,
    actingDirection:
      (raw?.actingDirection || '').trim() ||
      existing?.actingDirection ||
      'Đọc tiếng Khmer khẩu ngữ tự nhiên, đúng vai vế và nhịp hội thoại đời thường',
    previewGreetingKhmer: greetingKhmer,
    previewGreetingVi: greetingVi,
  };
}

/**
 * Builds synchronized CharacterProfile[] and DialogueLine[] from translated API output,
 * enforcing the exact character count for the active VoiceMode ('single' -> 1, 'dual' -> 2)
 * and applying the Strict Profile-to-Voice Engine whenever AI character profiles are returned.
 */
export function buildCastAndLinesFromTranslation(
  rawLines: RawTranslatedLine[],
  existingCharacters: CharacterProfile[] = [],
  voiceMode: VoiceMode = 'dual',
  rawCharacters?: AnalyzedMediaCharacter[],
  relationship?: string
): { characters: CharacterProfile[]; lines: DialogueLine[]; relationshipSummary?: string } {
  const existingByName = new Map<string, CharacterProfile>();
  for (const ch of existingCharacters) {
    existingByName.set(ch.name.trim().toLowerCase(), ch);
  }

  const aiChars = Array.isArray(rawCharacters) ? rawCharacters : [];
  const findAiChar = (name: string, idx: number): AnalyzedMediaCharacter | undefined => {
    const lower = name.trim().toLowerCase();
    return (
      aiChars.find((c) => (c.name || '').trim().toLowerCase() === lower) ??
      aiChars.find(
        (c) =>
          lower &&
          (c.name || '').trim().length > 0 &&
          ((c.name || '').toLowerCase().includes(lower) ||
            lower.includes((c.name || '').toLowerCase()))
      ) ??
      aiChars[idx]
    );
  };

  const sharedRelationship =
    (relationship || '').trim() ||
    aiChars.map((c) => (c.relationship || '').trim()).find(Boolean) ||
    undefined;

  const usedVoices = new Set<GeminiVoiceId>();

  if (voiceMode === 'single') {
    const firstRawName = (rawLines[0]?.characterName || aiChars[0]?.name || '').trim();
    const preserved =
      existingByName.get(firstRawName.toLowerCase()) ?? existingCharacters[0];
    const matchedAi = findAiChar(firstRawName, 0);

    const mainChar: CharacterProfile = matchedAi
      ? buildProfileFromRawAiCharacter({
          raw: matchedAi,
          fallbackName: firstRawName || preserved?.name || 'Người dẫn chuyện',
          index: 0,
          existing: preserved,
          usedVoices,
          sharedRelationship,
        })
      : preserved
        ? {
            ...preserved,
            name: firstRawName || preserved.name,
          }
        : createDefaultCharacter(0, firstRawName || 'Người dẫn chuyện');

    const lines: DialogueLine[] = rawLines.map((raw, idx) => ({
      id: `line_${Date.now()}_${idx}`,
      characterId: mainChar.id,
      characterName: mainChar.name,
      khmerText: (raw.khmerText || '').trim(),
      vietnameseMeaning: (raw.vietnameseMeaning || '').trim(),
      emotion: normalizeEmotion(raw.emotion),
      actingNote: (raw.actingNote || '').trim(),
      voiceOverride: '',
    }));

    // Preserve any existing extra characters in the backing array so toggling back to dual keeps them
    const backedChars =
      existingCharacters.length > 1 ? [mainChar, ...existingCharacters.slice(1)] : [mainChar];
    return { characters: backedChars, lines, relationshipSummary: sharedRelationship };
  }

  // Dialogue mode: extract up to MAX_DIALOGUE_CHARACTERS (4) unique speakers; pad to 2 if only 1 appeared
  const charMap = new Map<string, CharacterProfile>();
  const characters: CharacterProfile[] = [];
  const lines: DialogueLine[] = [];

  rawLines.forEach((raw, idx) => {
    const cleanName = (raw.characterName || `Nhân vật ${(idx % 2) + 1}`).trim();
    const key = cleanName.toLowerCase();

    let profile = charMap.get(key);
    if (!profile) {
      if (characters.length < MAX_DIALOGUE_CHARACTERS) {
        const slotIndex = characters.length;
        const preserved =
          existingByName.get(key) ?? existingCharacters[slotIndex];
        const safePreserved =
          preserved && !characters.some((c) => c.id === preserved.id) ? preserved : undefined;
        const matchedAi = findAiChar(cleanName, slotIndex);

        if (matchedAi) {
          profile = buildProfileFromRawAiCharacter({
            raw: matchedAi,
            fallbackName: cleanName,
            index: slotIndex,
            existing: safePreserved,
            usedVoices,
            sharedRelationship,
          });
        } else if (safePreserved) {
          profile = { ...safePreserved, name: cleanName };
          if (usedVoices.has(profile.voiceId)) {
            const resolved = resolveCharacterVoiceProfile(profile, usedVoices, {
              forceReselectVoice: true,
            });
            profile = {
              ...profile,
              voiceId: resolved.voiceId,
              ttsActingPrompt: resolved.ttsActingPrompt,
            };
          }
          usedVoices.add(profile.voiceId);
        } else {
          profile = createDefaultCharacter(slotIndex, cleanName);
          if (usedVoices.has(profile.voiceId)) {
            const resolved = resolveCharacterVoiceProfile(profile, usedVoices, {
              forceReselectVoice: true,
            });
            profile = {
              ...profile,
              voiceId: resolved.voiceId,
              ttsActingPrompt: resolved.ttsActingPrompt,
            };
          }
          usedVoices.add(profile.voiceId);
        }
        charMap.set(key, profile);
        characters.push(profile);
      } else {
        // Clamp any unexpected 5th+ speaker cleanly into the last active character
        profile = characters[characters.length - 1];
      }
    }

    lines.push({
      id: `line_${Date.now()}_${idx}`,
      characterId: profile.id,
      characterName: profile.name,
      khmerText: (raw.khmerText || '').trim(),
      vietnameseMeaning: (raw.vietnameseMeaning || '').trim(),
      emotion: normalizeEmotion(raw.emotion),
      actingNote: (raw.actingNote || '').trim(),
      voiceOverride: '',
    });
  });

  if (characters.length === 1) {
    const matchedSecondAi = aiChars[1];
    if (matchedSecondAi) {
      characters.push(
        buildProfileFromRawAiCharacter({
          raw: matchedSecondAi,
          fallbackName: matchedSecondAi.name || 'Nhân vật 2',
          index: 1,
          existing:
            existingCharacters[1]?.id !== characters[0].id ? existingCharacters[1] : undefined,
          usedVoices,
          sharedRelationship,
        })
      );
    } else {
      const second = existingCharacters[1] ?? createDefaultCharacter(1, 'Nhân vật 2');
      const safeSecond =
        second.id === characters[0].id ? createDefaultCharacter(1, 'Nhân vật 2') : second;
      if (usedVoices.has(safeSecond.voiceId)) {
        const resolved = resolveCharacterVoiceProfile(safeSecond, usedVoices, {
          forceReselectVoice: true,
        });
        characters.push({
          ...safeSecond,
          voiceId: resolved.voiceId,
          ttsActingPrompt: resolved.ttsActingPrompt,
        });
      } else {
        characters.push(safeSecond);
      }
    }
  }

  return { characters, lines, relationshipSummary: sharedRelationship };
}

export interface EffectiveLineVoice {
  voiceId: GeminiVoiceId;
  character: CharacterProfile;
  isOverride: boolean;
}

export function resolveLineEffectiveVoice(
  line: DialogueLine,
  voiceMode: VoiceMode,
  visibleCharacters: CharacterProfile[]
): EffectiveLineVoice {
  const primary = visibleCharacters[0] ?? createDefaultCharacter(0, 'Nhân vật 1');
  if (voiceMode === 'single') {
    const override =
      line.voiceOverride && VALID_VOICE_IDS.has(line.voiceOverride)
        ? (line.voiceOverride as GeminiVoiceId)
        : null;
    return {
      voiceId: override ?? primary.voiceId,
      character: primary,
      isOverride: Boolean(override && override !== primary.voiceId),
    };
  }

  const lowerLineName = (line.characterName || '').trim().toLowerCase();
  const matched =
    visibleCharacters.find((c) => c.id === line.characterId) ??
    (lowerLineName
      ? visibleCharacters.find((c) => c.name.trim().toLowerCase() === lowerLineName)
      : undefined) ??
    primary;
  return {
    voiceId: matched.voiceId,
    character: matched,
    isOverride: false,
  };
}

export type TtsDispatchStrategy =
  | 'single_combined'
  | 'dual_multispeaker'
  | 'segmented';

/**
 * Determines the safest, quota-saving Gemini TTS strategy:
 * - Default ('seamless'): 1 script = 1 API request!
 *   - 'single_combined' (1-speaker without per-segment voiceOverride) -> speechConfig.voiceConfig
 *   - 'dual_multispeaker' (2-speaker with both speakers active) -> speechConfig.multiSpeakerVoiceConfig
 * - 'segmented': Only when user explicitly enables "Tách từng câu để chèn SFX giữa đoạn"
 *   (synthesisMode === 'segmented') OR uses per-segment voiceOverride in 1-speaker mode.
 */
export function selectTtsDispatchStrategy(params: {
  voiceMode: VoiceMode;
  synthesisMode: SynthesisMode;
  validLines: DialogueLine[];
  visibleCharacters: CharacterProfile[];
  videoTimeSync?: boolean;
}): TtsDispatchStrategy {
  const { voiceMode, synthesisMode, validLines, visibleCharacters, videoTimeSync } = params;
  // Video Time-Sync always synthesizes per line so each line can be trimmed & placed at exact startTime
  if (videoTimeSync || synthesisMode === 'segmented' || validLines.length === 0) {
    return 'segmented';
  }

  if (voiceMode === 'single') {
    const hasOverride = validLines.some((l) => {
      const resolved = resolveLineEffectiveVoice(l, 'single', visibleCharacters);
      return resolved.isOverride;
    });
    return hasOverride ? 'segmented' : 'single_combined';
  }

  // Dialogue mode combined: Gemini Multi-Speaker API supports up to 2 speakers;
  // 3–4 active speakers MUST route to 'segmented' so every character keeps its own distinct voice.
  const activeSpeakerIds = new Set(
    validLines.map((l) => resolveLineEffectiveVoice(l, 'dual', visibleCharacters).character.id)
  );
  if (activeSpeakerIds.size > 2) {
    return 'segmented';
  }
  if (visibleCharacters.length >= 2 && activeSpeakerIds.size === 2) {
    return 'dual_multispeaker';
  }
  return 'single_combined';
}

export interface TtsApiCallEstimate {
  requestCount: number;
  cachedLineCount: number;
  strategy: TtsDispatchStrategy;
  hasSingleModeOverride: boolean;
  isVideoTimeSync: boolean;
}

export function buildLineAudioCacheKey(params: {
  khmerText: string;
  voiceId: string;
  emotion: string;
  actingNote?: string;
  ttsModel?: string;
  voiceProfileStyle?: string;
}): string {
  return [
    params.khmerText.trim(),
    params.voiceId,
    params.emotion,
    (params.actingNote || '').trim(),
    params.ttsModel || 'auto',
    (params.voiceProfileStyle || '').trim(),
  ].join('::');
}

export function resolveCharacterPreviewGreeting(
  character: Pick<CharacterProfile, 'previewGreetingKhmer' | 'gender'>
): string {
  const custom = (character.previewGreetingKhmer || '').trim();
  if (custom) return custom;
  return character.gender === 'Nam'
    ? 'បាទ សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះសុខសប្បាយអត់ហ្នឹង?'
    : 'ចាស៎ សួស្តីអ្នកទាំងអស់គ្នា សុខសប្បាយជាទេហ្នឹង?';
}

export function buildCombinedMasterAudioCacheKey(params: {
  strategy: 'single_combined' | 'dual_multispeaker';
  voiceMode: VoiceMode;
  validLines: DialogueLine[];
  visibleCharacters: CharacterProfile[];
  ttsModel?: string;
}): string {
  const { strategy, voiceMode, validLines, visibleCharacters, ttsModel } = params;
  const lineSignatures = validLines.map((line) => {
    const resolved = resolveLineEffectiveVoice(line, voiceMode, visibleCharacters);
    return [
      resolved.character.id,
      resolved.voiceId,
      resolveCharacterLiveActingPrompt(resolved.character),
      line.khmerText.trim(),
      line.emotion,
      (line.actingNote || '').trim(),
    ].join('|');
  });
  return [
    `master:${strategy}`,
    ttsModel || 'auto',
    ...lineSignatures,
  ].join('||');
}

export function estimateTtsApiCalls(params: {
  voiceMode: VoiceMode;
  synthesisMode: SynthesisMode;
  validLines: DialogueLine[];
  visibleCharacters: CharacterProfile[];
  videoTimeSync?: boolean;
  cachedKeys?: Set<string>;
  ttsModel?: string;
  speakingRate?: number;
  mergeAdjacentTtsEnabled?: boolean;
}): TtsApiCallEstimate {
  const {
    voiceMode,
    synthesisMode,
    validLines,
    visibleCharacters,
    videoTimeSync,
    cachedKeys,
    ttsModel,
    speakingRate,
    mergeAdjacentTtsEnabled,
  } = params;
  const strategy = selectTtsDispatchStrategy({
    voiceMode,
    synthesisMode,
    validLines,
    visibleCharacters,
    videoTimeSync,
  });
  const hasSingleModeOverride =
    voiceMode === 'single' &&
    validLines.some(
      (l) => resolveLineEffectiveVoice(l, 'single', visibleCharacters).isOverride
    );

  let cachedLineCount = 0;
  let isMasterCached = false;
  const uncachedBatchInputs: Array<{
    lineId: string;
    speakerKey: string;
    khmerText: string;
    isShortExclamation: boolean;
  }> = [];

  if (strategy === 'segmented') {
    for (const line of validLines) {
      const resolved = resolveLineEffectiveVoice(line, voiceMode, visibleCharacters);
      const voiceProfileStyle = resolveCharacterLiveActingPrompt(resolved.character);
      const isShort = isShortTtsExclamation(line.khmerText);

      let isCached = false;
      if (cachedKeys && cachedKeys.size > 0) {
        const segmentKey = buildTtsSegmentCacheKey({
          khmerText: line.khmerText,
          voiceName: resolved.voiceId,
          speakingRate,
          ttsModel,
          emotion: line.emotion,
          actingNote: line.actingNote,
          voiceProfileStyle,
        });
        const legacyKey = buildLineAudioCacheKey({
          khmerText: line.khmerText,
          voiceId: resolved.voiceId,
          emotion: line.emotion,
          actingNote: line.actingNote,
          ttsModel,
          voiceProfileStyle,
        });
        if (cachedKeys.has(segmentKey) || cachedKeys.has(legacyKey)) {
          cachedLineCount++;
          isCached = true;
        }
      }

      if (
        !isCached &&
        mergeAdjacentTtsEnabled &&
        hasPronounceableContent(sanitizeTtsText(line.khmerText))
      ) {
        uncachedBatchInputs.push({
          lineId: line.id,
          speakerKey: `${resolved.character.id}::${resolved.voiceId}`,
          khmerText: line.khmerText.trim(),
          isShortExclamation: isShort,
        });
      }
    }
  } else if (
    (strategy === 'single_combined' || strategy === 'dual_multispeaker') &&
    validLines.length > 0 &&
    cachedKeys &&
    cachedKeys.size > 0
  ) {
    const masterKey = buildCombinedMasterAudioCacheKey({
      strategy,
      voiceMode,
      validLines,
      visibleCharacters,
      ttsModel,
    });
    if (cachedKeys.has(masterKey)) {
      isMasterCached = true;
      cachedLineCount = validLines.length;
    }
  }

  let requestCount = 0;
  if (validLines.length === 0) {
    requestCount = 0;
  } else if (strategy === 'segmented') {
    if (mergeAdjacentTtsEnabled) {
      requestCount = buildSpeakerBatchPlans(uncachedBatchInputs).length;
    } else {
      requestCount = Math.max(0, validLines.length - cachedLineCount);
    }
  } else {
    requestCount = isMasterCached ? 0 : 1;
  }

  return {
    requestCount,
    cachedLineCount,
    strategy,
    hasSingleModeOverride,
    isVideoTimeSync: Boolean(videoTimeSync),
  };
}

export function getCharacterInitial(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return '?';
  const words = cleaned.split(/\s+/).filter(Boolean);
  // Prefer the last meaningful name word (e.g. "Bong Dara" -> "D", "Oun Sreyneang" -> "S")
  const target = words.length > 1 ? words[words.length - 1] : words[0];
  return target.charAt(0).toUpperCase();
}

export function reorderList<T>(items: T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length ||
    fromIndex === toIndex
  ) {
    return items;
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function resolveCharacterLiveActingPrompt(character: CharacterProfile): string {
  if (character.ttsActingPrompt && character.ttsActingPrompt.trim()) {
    return character.ttsActingPrompt.trim();
  }
  const genderCode = normalizeGenderCode(character.gender);
  const ageGroupCode = normalizeAgeGroupCode(
    character.ageGroup,
    character.ageRange,
    character.socialRole
  );
  return buildTtsActingPrompt({
    genderCode,
    ageGroupCode,
    ageRange: character.ageRange,
    socialRole: character.socialRole,
    toneStyle: character.toneStyle || character.defaultTone,
  });
}

export function buildSpeechStylePrompt(
  character: CharacterProfile,
  emotion: LineEmotion,
  actingNote?: string
): string {
  const liveActingPrompt = resolveCharacterLiveActingPrompt(character);
  const toneSummary = (character.toneStyle || character.defaultTone || '').trim();
  const personaBits = [
    character.gender,
    character.ageRange ? `${character.ageGroup} (${character.ageRange})` : character.ageGroup,
    character.socialRole ? `vai ${character.socialRole}` : '',
    toneSummary,
  ].filter(Boolean);

  const parts = [
    `Spoken Cambodian Khmer (natural colloquial Phnom Penh accent, authentic conversational rhythm, never robotic)`,
    `Acting style directive: ${liveActingPrompt}`,
    `Speaker persona: ${personaBits.join(', ')}`,
    character.actingDirection ? `Character direction: ${character.actingDirection}` : '',
    `Line emotion: ${emotion}`,
    actingNote ? `Delivery note: ${actingNote}` : '',
  ].filter(Boolean);
  return parts.join('. ');
}

export function buildCombinedSingleSpeakerStyle(
  character: CharacterProfile,
  lines: DialogueLine[]
): string {
  const liveActingPrompt = resolveCharacterLiveActingPrompt(character);
  const toneSummary = (character.toneStyle || character.defaultTone || '').trim();
  const personaBits = [
    character.gender,
    character.ageRange ? `${character.ageGroup} (${character.ageRange})` : character.ageGroup,
    character.socialRole ? `vai ${character.socialRole}` : '',
    toneSummary,
  ].filter(Boolean);

  const emotionFlow = lines
    .map((l, idx) => `Part ${idx + 1}: ${l.emotion}${l.actingNote ? ` (${l.actingNote})` : ''}`)
    .join('; ');
  return [
    `Spoken Cambodian Khmer monologue (natural colloquial Phnom Penh accent, smooth pacing and authentic intonation)`,
    `Acting style directive: ${liveActingPrompt}`,
    `Speaker persona: ${personaBits.join(', ')}`,
    character.actingDirection ? `Character direction: ${character.actingDirection}` : '',
    emotionFlow ? `Emotional arc across paragraphs: ${emotionFlow}` : '',
  ]
    .filter(Boolean)
    .join('. ');
}

export function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const tenths = Math.floor((safe - Math.floor(safe)) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

/**
 * Parses flexible timestamp strings into exact seconds:
 * - "00:02.4" -> 2.4
 * - "01:15.8" -> 75.8
 * - "01:02:03.5" -> 3723.5
 * - "12.4" or "12,4" or "12.4s" -> 12.4
 */
export function parseTimestampToSeconds(raw: string | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(',', '.');
  if (!trimmed) return null;

  const colonMatch = trimmed.match(/^(\d{1,2}):(\d{1,2}(?:\.\d+)?)(?::(\d{1,2}(?:\.\d+)?))?$/);
  if (colonMatch) {
    if (colonMatch[3] !== undefined) {
      const hh = Number(colonMatch[1]);
      const mm = Number(colonMatch[2]);
      const ss = Number(colonMatch[3]);
      if (Number.isFinite(hh) && Number.isFinite(mm) && Number.isFinite(ss)) {
        return Math.round((hh * 3600 + mm * 60 + ss) * 1000) / 1000;
      }
      return null;
    }
    const mm = Number(colonMatch[1]);
    const ss = Number(colonMatch[2]);
    if (Number.isFinite(mm) && Number.isFinite(ss)) {
      return Math.round((mm * 60 + ss) * 1000) / 1000;
    }
    return null;
  }

  const secMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*s?$/i);
  if (secMatch) {
    const val = Number(secMatch[1]);
    if (Number.isFinite(val) && val >= 0) {
      return Math.round(val * 1000) / 1000;
    }
  }

  return null;
}

/**
 * Formats seconds cleanly into editable `MM:SS.s` (or `HH:MM:SS.s` for >= 1 hour).
 */
export function formatSecondsToTimestamp(seconds: number): string {
  const totalTenths =
    Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 10) : 0;
  const tenths = totalTenths % 10;
  const totalSecs = Math.floor(totalTenths / 10);
  const hrs = Math.floor(totalSecs / 3600);
  const remAfterHrs = totalSecs % 3600;
  const mins = Math.floor(remAfterHrs / 60);
  const secsWhole = remAfterHrs % 60;

  const mmss = `${String(mins).padStart(2, '0')}:${String(secsWhole).padStart(2, '0')}.${tenths}`;
  return hrs > 0 ? `${String(hrs).padStart(2, '0')}:${mmss}` : mmss;
}

/**
 * Normalizes timestamps returned by Gemini media analysis into crisp MM:SS.s or HH:MM:SS.s format
 * while preserving fractional-second precision for millisecond-accurate video dubbing.
 */
export function normalizeTimestampValue(raw: string | undefined): string | undefined {
  const seconds = parseTimestampToSeconds(raw);
  if (seconds === null) return undefined;
  return formatSecondsToTimestamp(seconds);
}

/**
 * Computes allowed slot duration in seconds for a line (`endTime - startTime`), or null if invalid.
 */
export function computeLineSlotDurationSec(
  startTime?: string,
  endTime?: string
): number | null {
  const start = parseTimestampToSeconds(startTime);
  const end = parseTimestampToSeconds(endTime);
  if (start === null || end === null || end <= start) return null;
  return Math.round((end - start) * 100) / 100;
}

export interface MediaAnalysisBuildResult {
  voiceMode: VoiceMode;
  characters: CharacterProfile[];
  lines: DialogueLine[];
  title: string;
  contextSummary: string;
  relationshipSummary?: string;
  detectedLanguage: string;
  detectionBadge: AiSpeakerDetectionBadge;
}

export interface QuickSpeakerScanBuildResult {
  voiceMode: VoiceMode;
  characters: CharacterProfile[];
  relationshipSummary?: string;
  detectionBadge: AiSpeakerDetectionBadge;
}

/**
 * Applies quick speaker-detection results (when Auto-Analyze is OFF) to Step 2 cast profiles
 * WITHOUT touching or wiping the user's Step 3 dialogue cards.
 * Enforces the Strict Profile-to-Voice Engine (hard gender lock + age/role/tone match + anti-collision).
 */
export function buildCharactersFromSpeakerDetection(
  response: SpeakerDetectionApiResponse,
  existingCharacters: CharacterProfile[] = []
): QuickSpeakerScanBuildResult {
  const normalized = normalizeSpeakerDetectionResult(response, 'quick_scan');
  const targetCount =
    normalized.voiceMode === 'single'
      ? 1
      : Math.min(
          MAX_DIALOGUE_CHARACTERS,
          Math.max(2, normalized.speakers.length, normalized.speakerCount)
        );
  const usedVoices = new Set<GeminiVoiceId>();
  const builtVisible: CharacterProfile[] = [];
  const sharedRelationship =
    (response.relationship || '').trim() ||
    normalized.speakers.map((s) => (s.relationship || '').trim()).find(Boolean) ||
    undefined;

  for (let i = 0; i < targetCount; i++) {
    const detected = normalized.speakers[i];
    const existing = existingCharacters[i];
    const defaultName =
      i === 0
        ? normalized.voiceMode === 'single'
          ? 'Người nói chính'
          : 'Nhân vật 1'
        : `Nhân vật ${i + 1}`;
    const cleanName = (detected?.name || '').trim() || existing?.name || defaultName;
    const rawGender = detected?.gender || existing?.gender || (i % 2 === 0 ? 'Nam' : 'Nữ');
    const rawAgeGroup = detected?.ageGroup || existing?.ageGroup || 'young';
    const rawTone = (detected?.toneStyle || '').trim();

    const resolved = resolveCharacterVoiceProfile(
      {
        name: cleanName,
        gender: rawGender,
        ageGroup: rawAgeGroup,
        ageRange: detected?.ageRange,
        socialRole: detected?.socialRole,
        relationship: detected?.relationship || sharedRelationship,
        toneStyle: rawTone || existing?.toneStyle || existing?.defaultTone,
        voiceId: detected?.voiceId || detected?.voiceName || existing?.voiceId,
      },
      usedVoices
    );
    usedVoices.add(resolved.voiceId);

    const id = existing?.id || `${slugifyCharacterId(cleanName, i)}_${i + 1}`;

    builtVisible.push({
      id,
      name: cleanName,
      voiceId: resolved.voiceId,
      gender: resolved.gender,
      ageGroup: resolved.ageGroup,
      ageRange: resolved.ageRange,
      socialRole: resolved.socialRole || undefined,
      relationship: (detected?.relationship || sharedRelationship || '').trim() || undefined,
      toneStyle: resolved.toneStyle,
      analysisReason: (detected?.analysisReason || '').trim() || undefined,
      ttsActingPrompt: resolved.ttsActingPrompt,
      defaultTone: resolved.toneStyle,
      actingDirection:
        existing?.actingDirection ||
        'Đọc tiếng Khmer khẩu ngữ tự nhiên theo đúng vai vế và nhịp gốc trong video/âm thanh',
      previewGreetingKhmer:
        existing?.previewGreetingKhmer ||
        (resolved.gender === 'Nam'
          ? 'បាទ សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះសុខសប្បាយអត់ហ្នឹង?'
          : 'ចាស៎ សួស្តីអ្នកទាំងអស់គ្នា សុខសប្បាយជាទេហ្នឹង?'),
      previewGreetingVi:
        existing?.previewGreetingVi ||
        (resolved.gender === 'Nam'
          ? 'Dạ chào anh chị em cả nhà, hôm nay khỏe không nè?'
          : 'Dạ chào mọi người, hôm nay mọi người khỏe không nè?'),
    });
  }

  // Keep existing extra profiles in backing array when switching to single so manual toggle back stays smooth
  const characters =
    normalized.voiceMode === 'single' && existingCharacters.length > 1
      ? [builtVisible[0], ...existingCharacters.slice(1)]
      : builtVisible;

  return {
    voiceMode: normalized.voiceMode,
    characters,
    relationshipSummary: sharedRelationship,
    detectionBadge: normalized.badge,
  };
}

/**
 * Converts structured Gemini media-analysis JSON (unified `segments`/`characters` OR legacy `lines`/`dialogues`/`transcript`)
 * into ready-to-edit Studio state:
 * - Honors normalized detectedMode ('single' -> 1 character, 'duo' -> 2 distinct-voice characters)
 * - Runs every character through Strict Profile-to-Voice Engine (hard gender lock + age/role/tone scoring + anti-collision)
 * - Preserves ageRange, socialRole, relationship, toneStyle, analysisReason, and auto-generated ttsActingPrompt
 * - Never drops valid segments due to missing optional fields (fills safe defaults for emotion & timestamps)
 */
export function buildCastAndLinesFromMediaAnalysis(
  response: MediaAnalysisApiResponse,
  options?: {
    forcedSpeakerMode?: 'single' | 'duo';
  }
): MediaAnalysisBuildResult {
  const canonical = normalizeMediaAnalysisPayload(response);
  const forcedSpeakerMode = options?.forcedSpeakerMode;

  const guarded = applySingleSpeakerDominanceGuard({
    characters: canonical.characters,
    segments: canonical.segments,
    forcedSpeakerMode,
  });

  const rawChars = guarded.characters;
  const rawSegments = guarded.segments;

  const hasExplicitMode = Boolean(response.detectedMode || response.speakerMode);
  const uniqueLineSpeakers = new Set(
    rawSegments.map((s) => (s.characterName || s.speakerId || '').trim().toLowerCase()).filter(Boolean)
  );

  const resolvedDetectedMode =
    forcedSpeakerMode === 'single' || guarded.collapsedToSingle
      ? 'single'
      : forcedSpeakerMode === 'duo'
        ? 'duo'
        : hasExplicitMode
          ? (response.detectedMode ?? response.speakerMode)
          : rawChars.length >= 2 || uniqueLineSpeakers.size >= 2
            ? 'duo'
            : 'single';

  const normalized = normalizeSpeakerDetectionResult(
    {
      ...response,
      detectedMode: resolvedDetectedMode,
      speakerCount: resolvedDetectedMode === 'single' ? 1 : Math.max(2, rawChars.length),
      relationship: resolvedDetectedMode === 'single' ? '' : response.relationship,
      characters: rawChars.map((c) => ({
        name: c.name,
        gender: c.gender,
        ageGroup: c.ageGroup,
        ageRange: c.ageRange,
        socialRole: c.socialRole,
        relationship: resolvedDetectedMode === 'single' ? '' : c.relationship,
        toneStyle: c.toneStyle,
        analysisReason: c.analysisReason,
        voiceId: c.voiceId || c.voiceName,
        voiceName: c.voiceId || c.voiceName,
      })),
    },
    'full_analysis'
  );

  const voiceMode: VoiceMode =
    resolvedDetectedMode === 'single' ? 'single' : normalized.voiceMode;
  const targetCount =
    voiceMode === 'single'
      ? 1
      : Math.min(MAX_DIALOGUE_CHARACTERS, Math.max(2, rawChars.length));
  const characters: CharacterProfile[] = [];
  const usedVoices = new Set<GeminiVoiceId>();
  const bySourceId = new Map<string, CharacterProfile>();
  const sharedRelationship =
    voiceMode === 'single'
      ? undefined
      : (response.relationship || canonical.relationship || '').trim() ||
        rawChars.map((c) => (c.relationship || '').trim()).find(Boolean) ||
        undefined;

  for (let i = 0; i < targetCount; i++) {
    const raw = rawChars[i];
    const fallbackName =
      i === 0
        ? (rawSegments[0]?.characterName || '').trim() || 'Người nói chính'
        : rawSegments
            .map((s) => (s.characterName || '').trim())
            .find(
              (n) =>
                n &&
                !characters.some((c) => c.name.toLowerCase() === n.toLowerCase())
            ) || `Nhân vật ${i + 1}`;

    const cleanName = (raw?.name || '').trim() || fallbackName;
    const resolved = resolveCharacterVoiceProfile(
      {
        name: cleanName,
        gender: raw?.gender || (i % 2 === 0 ? 'female' : 'male'),
        ageGroup: raw?.ageGroup || 'young',
        ageRange: raw?.ageRange,
        socialRole: raw?.socialRole,
        relationship: raw?.relationship || sharedRelationship,
        toneStyle: raw?.toneStyle || raw?.defaultTone,
        voiceId: raw?.voiceId || raw?.voiceName,
      },
      usedVoices
    );
    usedVoices.add(resolved.voiceId);

    const builtChar: CharacterProfile = {
      id: `${slugifyCharacterId(cleanName, i)}_${i + 1}`,
      name: cleanName,
      voiceId: resolved.voiceId,
      gender: resolved.gender,
      ageGroup: resolved.ageGroup,
      ageRange: resolved.ageRange,
      socialRole: resolved.socialRole || undefined,
      relationship: (raw?.relationship || sharedRelationship || '').trim() || undefined,
      toneStyle: resolved.toneStyle,
      analysisReason: (raw?.analysisReason || '').trim() || undefined,
      ttsActingPrompt: resolved.ttsActingPrompt,
      defaultTone: resolved.toneStyle,
      actingDirection:
        (raw?.actingDirection || '').trim() ||
        'Đọc tiếng Khmer khẩu ngữ tự nhiên theo đúng vai vế và nhịp gốc trong video/âm thanh',
      previewGreetingKhmer:
        (raw?.previewGreetingKhmer || '').trim() ||
        (resolved.gender === 'Nam'
          ? 'បាទ សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះសុខសប្បាយអត់ហ្នឹង?'
          : 'ចាស៎ សួស្តីអ្នកទាំងអស់គ្នា សុខសប្បាយជាទេហ្នឹង?'),
      previewGreetingVi:
        (raw?.previewGreetingVi || '').trim() ||
        (resolved.gender === 'Nam'
          ? 'Dạ chào anh chị em cả nhà, hôm nay khỏe không nè?'
          : 'Dạ chào mọi người, hôm nay mọi người khỏe không nè?'),
    };
    characters.push(builtChar);
    if (raw?.id) {
      bySourceId.set(raw.id.trim().toLowerCase(), builtChar);
    }
  }

  const byLowerName = new Map<string, CharacterProfile>();
  characters.forEach((ch) => byLowerName.set(ch.name.trim().toLowerCase(), ch));

  const maleCharacters = characters.filter((c) => c.gender === 'Nam');
  const femaleCharacters = characters.filter((c) => c.gender === 'Nữ');
  const pairMaleChar =
    voiceMode === 'dual' && maleCharacters.length === 1 && femaleCharacters.length === 1
      ? maleCharacters[0]
      : null;
  const pairFemaleChar =
    voiceMode === 'dual' && maleCharacters.length === 1 && femaleCharacters.length === 1
      ? femaleCharacters[0]
      : null;
  const femalePoliteParticleRe = /(^|[\s,!.?។])(ចាស៎|ចាស)(?=[\s,!.?។]|$)/;
  const malePoliteParticleRe = /(^|[\s,!.?។])បាទ(?=[\s,!.?។]|$)/;

  const now = Date.now();
  const lines: DialogueLine[] = rawSegments
    .filter((item) =>
      Boolean(
        (item.khmerText || item.vietnameseText || item.vietnameseMeaning || '').trim()
      )
    )
    .map((item, idx) => {
      const cleanSpeakerId = (item.speakerId || '').trim().toLowerCase();
      const cleanSpeakerName = (item.characterName || '').trim().toLowerCase();
      let matched =
        (cleanSpeakerId ? bySourceId.get(cleanSpeakerId) : undefined) ??
        (cleanSpeakerName ? byLowerName.get(cleanSpeakerName) : undefined);

      if (!matched) {
        if (voiceMode === 'single') {
          matched = characters[0];
        } else {
          const probe = cleanSpeakerName || cleanSpeakerId;
          matched =
            characters.find(
              (c) =>
                probe &&
                (c.name.toLowerCase().includes(probe) ||
                  probe.includes(c.name.toLowerCase()))
            ) ?? characters[idx % characters.length];
        }
      }

      const fallbackStartSec = idx * 3.5;
      const startTime =
        normalizeTimestampValue(item.startTime) || formatTimecode(fallbackStartSec);
      const endTime =
        normalizeTimestampValue(item.endTime) || formatTimecode(fallbackStartSec + 3.2);
      const effectiveKhmerText = (
        item.khmerText ||
        item.vietnameseText ||
        item.vietnameseMeaning ||
        ''
      ).trim();

      // Post-check Khmer polite gender particles in 2-speaker Male/Female scripts
      if (pairMaleChar && pairFemaleChar && effectiveKhmerText) {
        if (
          matched.id === pairMaleChar.id &&
          !effectiveKhmerText.includes('បាទ') &&
          femalePoliteParticleRe.test(effectiveKhmerText)
        ) {
          matched = pairFemaleChar;
        } else if (
          matched.id === pairFemaleChar.id &&
          !effectiveKhmerText.includes('ចាស') &&
          malePoliteParticleRe.test(effectiveKhmerText)
        ) {
          matched = pairMaleChar;
        }
      }

      return {
        id: `media_line_${now}_${idx}`,
        characterId: matched.id,
        characterName: matched.name,
        khmerText: effectiveKhmerText,
        vietnameseMeaning: (item.vietnameseText || item.vietnameseMeaning || '').trim(),
        emotion: normalizeEmotion(item.emotion),
        actingNote: (item.actingNote || '').trim(),
        startTime,
        endTime,
        voiceOverride: '',
      };
    });

  return {
    voiceMode,
    characters,
    lines,
    title: (response.title || canonical.title || '').trim() || 'Kịch bản tách từ Video/Âm thanh',
    contextSummary:
      (response.contextSummary || canonical.contextSummary || '').trim() ||
      `Đã tự động nghe${response.detectedLanguage ? ` (${response.detectedLanguage})` : ''}, phân biệt ${
        voiceMode === 'single' ? 'Độc thoại' : `Đối thoại ${characters.length} nhân vật`
      } và chuyển thể khẩu ngữ tiếng Khmer.`,
    relationshipSummary: sharedRelationship,
    detectedLanguage:
      (response.detectedLanguage || canonical.detectedLanguage || '').trim() ||
      'Tự động nhận diện',
    detectionBadge: normalized.badge,
  };
}

