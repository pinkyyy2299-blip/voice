import type {
  AgeGroupCode,
  CharacterAgeGroup,
  CharacterGender,
  CharacterProfile,
  GeminiVoiceId,
  GenderCode,
} from '../types';
import { AGE_GROUP_OPTIONS, GEMINI_VOICES, type VoiceOptionMeta } from '../data/presets';

export const MALE_VOICES: readonly GeminiVoiceId[] = ['Puck', 'Fenrir', 'Charon', 'Orus'];
export const FEMALE_VOICES: readonly GeminiVoiceId[] = ['Leda', 'Zephyr', 'Kore', 'Aoede'];

const MALE_VOICE_SET = new Set<string>(MALE_VOICES);
const FEMALE_VOICE_SET = new Set<string>(FEMALE_VOICES);
const ALL_VOICE_SET = new Set<string>([...MALE_VOICES, ...FEMALE_VOICES]);

export interface VoiceProfileInput {
  name?: string;
  gender?: string;
  ageGroup?: string;
  ageRange?: string;
  socialRole?: string;
  relationship?: string;
  toneStyle?: string;
  defaultTone?: string;
  actingDirection?: string;
  analysisReason?: string;
  voiceId?: string;
  voiceName?: string;
}

export interface ResolveVoiceProfileOptions {
  /**
   * When true (e.g. user manually changed gender/ageGroup or AI profile scoring is enforced),
   * always pick the optimal voice from the strict matrix instead of keeping a stale voiceId.
   */
  forceReselectVoice?: boolean;
  /**
   * When true, also refresh toneStyle/defaultTone to a crisp recommendation for the new gender/ageGroup.
   */
  refreshSuggestedTone?: boolean;
}

export interface ResolvedCharacterVoiceProfile {
  genderCode: GenderCode;
  gender: CharacterGender;
  ageGroupCode: AgeGroupCode;
  ageGroup: CharacterAgeGroup;
  ageRange: string;
  socialRole: string;
  toneStyle: string;
  voiceId: GeminiVoiceId;
  wasGenderCorrected: boolean;
  wasVoiceAdjusted: boolean;
  ttsActingPrompt: string;
}

export function normalizeGenderCode(raw: string | undefined): GenderCode {
  if (!raw || typeof raw !== 'string') return 'female';
  const cleaned = raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');

  if (
    cleaned === 'male' ||
    cleaned === 'nam' ||
    cleaned === 'm' ||
    cleaned === 'man' ||
    cleaned === 'boy' ||
    /\b(nam|male|man|boy|ong|chu|bac|anh|chau trai|cau|bo|cha)\b/.test(cleaned)
  ) {
    // Guard against phrases like "ban hang nam" or "khong phai nam" vs explicit female words
    if (/\b(nu|female|woman|girl|ba|co|di|me|chi|em gai|chau gai)\b/.test(cleaned)) {
      return cleaned.startsWith('nam') || cleaned.startsWith('male') ? 'male' : 'female';
    }
    return 'male';
  }
  if (
    cleaned === 'female' ||
    cleaned === 'nu' ||
    cleaned === 'f' ||
    cleaned === 'woman' ||
    cleaned === 'girl'
  ) {
    return 'female';
  }
  return 'female';
}

export function genderCodeToVietnamese(code: GenderCode): CharacterGender {
  return code === 'male' ? 'Nam' : 'Nữ';
}

export function extractMidpointAgeFromRange(ageRange: string | undefined): number | null {
  if (!ageRange || typeof ageRange !== 'string') return null;
  const trimmed = ageRange.trim();
  if (!trimmed) return null;

  const rangeMatch = trimmed.match(/(\d{1,2})\s*(?:-|–|—|~|to|đến)\s*(\d{1,2})/i);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 1 && b <= 110) {
      return (a + b) / 2;
    }
  }

  const plusMatch = trimmed.match(/(\d{1,2})\s*\+/);
  if (plusMatch) {
    const base = Number(plusMatch[1]);
    if (Number.isFinite(base) && base >= 1 && base <= 110) {
      return base + 6;
    }
  }

  const singleMatch = trimmed.match(/\b(\d{1,2})\b/);
  if (singleMatch) {
    const val = Number(singleMatch[1]);
    if (Number.isFinite(val) && val >= 2 && val <= 105) {
      return val;
    }
  }
  return null;
}

export function inferAgeGroupCodeFromAgeNumber(age: number): AgeGroupCode {
  if (age <= 14) return 'child';
  if (age <= 30) return 'young';
  if (age <= 55) return 'middle';
  return 'elder';
}

export function normalizeAgeGroupCode(
  rawAgeGroup: string | undefined,
  ageRange?: string,
  socialRole?: string
): AgeGroupCode {
  if (rawAgeGroup && typeof rawAgeGroup === 'string') {
    const cleaned = rawAgeGroup
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd');

    if (
      cleaned === 'child' ||
      cleaned === 'kid' ||
      cleaned.includes('tre em') ||
      cleaned.includes('thieu nhi') ||
      cleaned.includes('nhi') ||
      cleaned.includes('5-14') ||
      cleaned.includes('5–14')
    ) {
      return 'child';
    }
    if (
      cleaned === 'elder' ||
      cleaned === 'senior' ||
      cleaned === 'old' ||
      cleaned.includes('lon tuoi') ||
      cleaned.includes('cao tuoi') ||
      cleaned.includes('gia') ||
      cleaned.includes('56+')
    ) {
      return 'elder';
    }
    if (
      cleaned === 'middle' ||
      cleaned === 'middle_aged' ||
      cleaned === 'adult' ||
      cleaned.includes('trung nien') ||
      cleaned.includes('31-55') ||
      cleaned.includes('31–55')
    ) {
      return 'middle';
    }
    if (
      cleaned === 'young' ||
      cleaned === 'youth' ||
      cleaned === 'teen' ||
      cleaned.includes('thanh nien') ||
      cleaned.includes('tre') ||
      cleaned.includes('15-30') ||
      cleaned.includes('15–30')
    ) {
      return 'young';
    }
  }

  const midpoint = extractMidpointAgeFromRange(ageRange);
  if (midpoint !== null) {
    return inferAgeGroupCodeFromAgeNumber(midpoint);
  }

  if (socialRole) {
    const roleNorm = socialRole
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd');
    if (/\b(be|tre em|nhoc|thieu nhi|con nit|chau nho)\b/.test(roleNorm)) return 'child';
    if (/\b(ong|ba|cu|lao|lon tuoi|cao tuoi)\b/.test(roleNorm)) return 'elder';
    if (/\b(chu|bac|co|di|me|cha|bo|ma|trung nien)\b/.test(roleNorm)) return 'middle';
  }

  return 'young';
}

export function ageGroupCodeToVietnamese(code: AgeGroupCode): CharacterAgeGroup {
  switch (code) {
    case 'child':
      return 'Trẻ em';
    case 'young':
      return 'Thanh niên';
    case 'middle':
      return 'Trung niên';
    case 'elder':
      return 'Lớn tuổi';
  }
}

export function getDefaultAgeRangeForGroup(code: AgeGroupCode): string {
  const found = AGE_GROUP_OPTIONS.find((opt) => opt.code === code);
  return found?.defaultAgeRange ?? '22–28 tuổi';
}

export function getAgeGroupDisplayLabel(ageGroup: CharacterAgeGroup): string {
  const found = AGE_GROUP_OPTIONS.find((opt) => opt.value === ageGroup);
  return found?.label ?? ageGroup;
}

export function isVoiceMatchingGender(voiceId: string | undefined, genderCode: GenderCode): boolean {
  if (!voiceId) return false;
  return genderCode === 'male' ? MALE_VOICE_SET.has(voiceId) : FEMALE_VOICE_SET.has(voiceId);
}

export function getSuggestedToneForProfile(
  genderCode: GenderCode,
  ageGroupCode: AgeGroupCode,
  socialRole?: string
): string {
  const roleNorm = (socialRole || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');

  if (genderCode === 'male') {
    if (ageGroupCode === 'child') return 'Hào hứng, trong sáng, nhanh nhẹn';
    if (ageGroupCode === 'young') {
      if (/\b(ban hang|nhan vien|tu van|giai thich|mc)\b/.test(roleNorm)) {
        return 'Rõ ràng, dứt khoát, thân thiện';
      }
      return 'Sáng, năng động, gần gũi';
    }
    if (ageGroupCode === 'middle') {
      if (/\b(bac si|chuyen gia|giam doc|nghiem)\b/.test(roleNorm)) {
        return 'Chững chạc, rõ nét, uy tín';
      }
      return 'Trầm ấm, điềm đạm, từng trải';
    }
    // elder male
    if (/\b(bac si|chuyen gia|nghiem|be tren|ong chu)\b/.test(roleNorm)) {
      return 'Sâu, chững chạc, uy tín, chậm rãi';
    }
    return 'Trầm ấm, hiền hậu, nhịp hơi chậm rãi';
  }

  // Female
  if (ageGroupCode === 'child') return 'Ngọt ngào, mềm mại, nhí nhảnh';
  if (ageGroupCode === 'young') {
    if (/\b(ban hang|nhan vien|tu van|chu quan|review|mc)\b/.test(roleNorm)) {
      return 'Tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa';
    }
    if (/\b(chau|em gai|khach hang tre)\b/.test(roleNorm)) {
      return 'Mềm mại, ngọt ngào, dễ thương';
    }
    return 'Tươi sáng, niềm nở, tự nhiên';
  }
  if (ageGroupCode === 'middle') {
    if (/\b(me|ma|co|di|bac gai)\b/.test(roleNorm)) {
      return 'Ấm áp, dịu dàng, truyền cảm';
    }
    return 'Rõ nét, đĩnh đạc, đáng tin cậy';
  }
  return 'Ấm áp, dịu dàng, truyền cảm, chậm rãi';
}

const MALE_HIGH_CONTRAST_PARTNER: Record<string, GeminiVoiceId> = {
  Puck: 'Charon',
  Charon: 'Puck',
  Orus: 'Puck',
  Fenrir: 'Charon',
};

const FEMALE_HIGH_CONTRAST_PARTNER: Record<string, GeminiVoiceId> = {
  Zephyr: 'Kore',
  Kore: 'Zephyr',
  Leda: 'Aoede',
  Aoede: 'Zephyr',
};

interface VoiceMatrixSpec {
  id: GeminiVoiceId;
  idealAgeGroups: readonly AgeGroupCode[];
  secondaryAgeGroups: readonly AgeGroupCode[];
  idealMinAge: number;
  idealMaxAge: number;
  idealCenterAge: number;
}

const MALE_VOICE_SPECS: readonly VoiceMatrixSpec[] = [
  {
    id: 'Puck',
    idealAgeGroups: ['child', 'young'],
    secondaryAgeGroups: [],
    idealMinAge: 5,
    idealMaxAge: 28,
    idealCenterAge: 19,
  },
  {
    id: 'Fenrir',
    idealAgeGroups: ['young', 'middle'],
    secondaryAgeGroups: [],
    idealMinAge: 25,
    idealMaxAge: 45,
    idealCenterAge: 34,
  },
  {
    id: 'Charon',
    idealAgeGroups: ['middle', 'elder'],
    secondaryAgeGroups: [],
    idealMinAge: 40,
    idealMaxAge: 65,
    idealCenterAge: 55,
  },
  {
    id: 'Orus',
    idealAgeGroups: ['elder'],
    secondaryAgeGroups: ['middle'],
    idealMinAge: 50,
    idealMaxAge: 85,
    idealCenterAge: 66,
  },
];

const FEMALE_VOICE_SPECS: readonly VoiceMatrixSpec[] = [
  {
    id: 'Leda',
    idealAgeGroups: ['child', 'young'],
    secondaryAgeGroups: [],
    idealMinAge: 5,
    idealMaxAge: 24,
    idealCenterAge: 16,
  },
  {
    id: 'Zephyr',
    idealAgeGroups: ['young'],
    secondaryAgeGroups: ['child'],
    idealMinAge: 18,
    idealMaxAge: 32,
    idealCenterAge: 25,
  },
  {
    id: 'Kore',
    idealAgeGroups: ['middle'],
    secondaryAgeGroups: ['young'],
    idealMinAge: 28,
    idealMaxAge: 48,
    idealCenterAge: 38,
  },
  {
    id: 'Aoede',
    idealAgeGroups: ['elder'],
    secondaryAgeGroups: ['middle'],
    idealMinAge: 45,
    idealMaxAge: 85,
    idealCenterAge: 60,
  },
];

/**
 * 3-Dimensional Voice Selection Matrix (+ High-Contrast Same-Gender Dual Bonus):
 * - Dim 1 (Hard Gender Lock): strictly restricts candidate pool to MALE_VOICES or FEMALE_VOICES.
 * - Dim 2 (Age Group & Midpoint Age Fit): scores each voice against its acoustic age band.
 * - Dim 3 (Energy & Social Role Fit): matches sales/review, expert/authority, warm storyteller, or youthful cues.
 * - Dim 4 (Same-Gender High-Contrast Bonus): when `excludedVoiceIds` already uses a same-gender voice,
 *   elevates an acoustically contrasting partner (e.g. Puck <-> Charon, Zephyr <-> Kore, Leda <-> Aoede).
 */
function rankVoicesForProfile(params: {
  genderCode: GenderCode;
  ageGroupCode: AgeGroupCode;
  midpointAge: number | null;
  socialRole: string;
  toneStyle: string;
  name: string;
  excludedVoiceIds?: ReadonlySet<string>;
}): GeminiVoiceId[] {
  const { genderCode, ageGroupCode, midpointAge, socialRole, toneStyle, name, excludedVoiceIds } = params;
  const combinedText = `${name} ${socialRole} ${toneStyle}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');

  // Dim 1: Hard Gender Lock
  const specs = genderCode === 'male' ? MALE_VOICE_SPECS : FEMALE_VOICE_SPECS;
  const scores = new Map<GeminiVoiceId, number>();

  for (const spec of specs) {
    let score = 0;

    // Dim 2: Age Group & Midpoint Age Band Fit
    if (spec.idealAgeGroups.includes(ageGroupCode)) {
      score += 40;
    } else if (spec.secondaryAgeGroups.includes(ageGroupCode)) {
      score += 20;
    }

    if (midpointAge !== null) {
      if (midpointAge >= spec.idealMinAge && midpointAge <= spec.idealMaxAge) {
        const dist = Math.abs(midpointAge - spec.idealCenterAge);
        score += Math.max(8, 26 - dist * 0.8);
      } else {
        const outDist =
          midpointAge < spec.idealMinAge
            ? spec.idealMinAge - midpointAge
            : midpointAge - spec.idealMaxAge;
        score -= Math.min(28, outDist * 1.1);
      }
    }

    scores.set(spec.id, score);
  }

  const add = (id: GeminiVoiceId, delta: number) => {
    scores.set(id, (scores.get(id) ?? 0) + delta);
  };

  // Dim 3: Energy & Social Role Fit
  if (genderCode === 'male') {
    const hasWarmGentleUncleCue =
      /\b(hien|hien hau|tram am|khan am|diem dam|chu|bac|cha|bo|ba|ke chuyen|tung trai|gan gui|am ap|than tinh)\b/.test(
        combinedText
      );
    const hasAuthorityDeepCue =
      /\b(ong|cu|lao|nghiem|nghiem nghi|uy tin|bac si|chuyen gia|giam doc|sau|chung chac|be tren|giao su)\b/.test(
        combinedText
      );
    const hasStrictAuthorityCue = /\b(nghiem|nghiem nghi|bac si|chuyen gia|giam doc|giao su|uy tin)\b/.test(
      combinedText
    );
    const hasAssertiveAdultCue =
      /\b(tu van|nhan vien|giai thich|dut khoat|ro rang|ro chu|chuyen nghiep|anh|mc|huong dan|quan ly|chu quan)\b/.test(
        combinedText
      );
    const hasYouthLivelyCue =
      /\b(ban be|ban than|chau|chau trai|em trai|soi noi|nang dong|review|hai huoc|nhi nhanh|tre trung|sang|hoc sinh|sinh vien|ban hang)\b/.test(
        combinedText
      );

    if (ageGroupCode === 'child') {
      add('Puck', 35);
      add('Fenrir', 6);
    } else if (ageGroupCode === 'young') {
      add('Puck', 12);
      if (hasYouthLivelyCue) add('Puck', 24);
      if (hasAssertiveAdultCue && !hasYouthLivelyCue) add('Fenrir', 26);
      if (midpointAge !== null && midpointAge >= 27 && !hasYouthLivelyCue) add('Fenrir', 18);
    } else if (ageGroupCode === 'middle') {
      if (hasWarmGentleUncleCue) add('Charon', 28);
      if (hasAuthorityDeepCue && !hasWarmGentleUncleCue) add('Orus', 24);
      if (hasStrictAuthorityCue) add('Orus', 16);
      if (hasAssertiveAdultCue && (midpointAge === null || midpointAge <= 43)) add('Fenrir', 22);
      if (midpointAge !== null && midpointAge >= 48 && hasAuthorityDeepCue && !hasWarmGentleUncleCue) {
        add('Orus', 18);
      }
      if (midpointAge !== null && midpointAge <= 39 && !hasWarmGentleUncleCue) add('Fenrir', 14);
      add('Charon', 6);
    } else {
      // elder (56+)
      if (hasWarmGentleUncleCue && !hasStrictAuthorityCue) {
        add('Charon', 30);
        if (midpointAge !== null && midpointAge >= 70 && /\b(ong|cu|lao)\b/.test(combinedText)) {
          add('Orus', 38);
        }
      } else if (hasAuthorityDeepCue || hasStrictAuthorityCue) {
        add('Orus', 34);
      } else if (midpointAge !== null && midpointAge <= 63) {
        add('Charon', 18);
      } else {
        add('Orus', 16);
      }
    }
  } else {
    // Female voices: Leda (5–24), Zephyr (18–32), Kore (28–48), Aoede (45+)
    const hasSalesBrightCue =
      /\b(ban hang|nhan vien|tu van|review|tuoi sang|nhanh nhen|niem no|le phep|nang luong|chu quan|mc|chao moi|soi noi|vui tuoi)\b/.test(
        combinedText
      );
    const hasSweetYoungCue =
      /\b(chau|chau gai|em gai|be|ngot ngao|de thuong|mem|nhi nhanh|khach hang tre|hoc sinh|sinh vien|tre em)\b/.test(
        combinedText
      );
    const hasMatureClearCue =
      /\b(chi|co giao|huong dan|ro net|dinh dac|dang tin|chuyen nghiep|quan ly|bien tap|tin cay|bac si|chuyen gia)\b/.test(
        combinedText
      );
    const hasWarmElderCue =
      /\b(me|ma|ba|co|di|bac gai|am ap|diu dang|truyen cam|hien|lon tuoi|cao tuoi|ke chuyen|trung nien)\b/.test(
        combinedText
      );

    if (ageGroupCode === 'child') {
      add('Leda', 38);
      add('Zephyr', 8);
    } else if (ageGroupCode === 'young') {
      add('Zephyr', 14);
      if (hasSalesBrightCue) add('Zephyr', 28);
      if (hasSweetYoungCue && (midpointAge === null || midpointAge <= 24)) add('Leda', 28);
      if (hasMatureClearCue && midpointAge !== null && midpointAge >= 27) add('Kore', 30);
      if (midpointAge !== null && midpointAge <= 20 && !hasSalesBrightCue) add('Leda', 20);
    } else if (ageGroupCode === 'middle') {
      add('Kore', 14);
      if (hasMatureClearCue) add('Kore', 24);
      if (hasWarmElderCue && !hasMatureClearCue) add('Aoede', 28);
      if (midpointAge !== null && midpointAge >= 47 && !hasMatureClearCue) add('Aoede', 22);
    } else {
      // elder (56+)
      add('Aoede', 36);
      if (hasMatureClearCue && !hasWarmElderCue) add('Kore', 12);
    }
  }

  // Dim 4: Same-Gender High-Contrast Dual Bonus (maximizes vocal separation when 2 speakers share gender)
  if (excludedVoiceIds && excludedVoiceIds.size > 0) {
    const contrastMap = genderCode === 'male' ? MALE_HIGH_CONTRAST_PARTNER : FEMALE_HIGH_CONTRAST_PARTNER;
    for (const usedVoice of excludedVoiceIds) {
      if (isVoiceMatchingGender(usedVoice, genderCode)) {
        const contrastPartner = contrastMap[usedVoice];
        if (contrastPartner && !excludedVoiceIds.has(contrastPartner)) {
          add(contrastPartner, 62);
        }
      }
    }
  }

  // Deterministic tie-breaker preserving spec order
  return [...specs]
    .sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0))
    .map((s) => s.id);
}

/**
 * Generates a concise, natural TTS acting directive combining gender, ageRange, socialRole,
 * timbre, pace, and attitude so Gemini TTS renders age, status, and vocal cadence authentically in Khmer.
 */
export function buildTtsActingPrompt(params: {
  genderCode: GenderCode;
  ageGroupCode: AgeGroupCode;
  ageRange?: string;
  socialRole?: string;
  toneStyle?: string;
}): string {
  const genderWord = params.genderCode === 'male' ? 'nam' : 'nữ';
  const ageText =
    (params.ageRange || '').trim() || getDefaultAgeRangeForGroup(params.ageGroupCode);
  const roleText = (params.socialRole || '').trim();
  const toneText =
    (params.toneStyle || '').trim() ||
    getSuggestedToneForProfile(params.genderCode, params.ageGroupCode, roleText);

  const normalizedHints = `${roleText} ${toneText}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');

  // Synthesize natural pacing cue if toneStyle doesn't already specify speed/cadence
  const alreadyMentionsPace = /\b(cham|nhanh|nhip|toc do|thong tha|dut khoat)\b/.test(normalizedHints);
  let pacingCue = '';
  if (!alreadyMentionsPace) {
    if (params.ageGroupCode === 'elder') {
      pacingCue = 'nhịp thong thả trầm tĩnh';
    } else if (/\b(ban hang|review|chao moi|mc|soi noi|nang dong|hao hung)\b/.test(normalizedHints)) {
      pacingCue = 'nhịp nhanh vừa giàu năng lượng';
    } else if (/\b(bac si|chuyen gia|giam doc|co giao|huong dan|tu van)\b/.test(normalizedHints)) {
      pacingCue = 'nhịp rõ chữ, điềm tĩnh đáng tin cậy';
    } else if (params.ageGroupCode === 'child') {
      pacingCue = 'nhịp tươi vui, trong trẻo';
    }
  }

  const clauses = [`Đọc bằng giọng ${genderWord} khoảng ${ageText}`];
  if (roleText) {
    clauses.push(`vai ${roleText}`);
  }
  if (toneText) {
    const cleanTone = toneText.replace(/\.+$/, '');
    const lowerFirst =
      cleanTone.length > 1
        ? cleanTone.charAt(0).toLowerCase() + cleanTone.slice(1)
        : cleanTone.toLowerCase();
    clauses.push(pacingCue ? `${lowerFirst}, ${pacingCue} và tự nhiên` : `${lowerFirst} và tự nhiên`);
  } else if (pacingCue) {
    clauses.push(`${pacingCue} và tự nhiên`);
  }
  return clauses.join(', ');
}

/**
 * Strict Profile-to-Voice Engine:
 * 1. Hard-locks gender (male -> Puck/Fenrir/Charon/Orus; female -> Leda/Zephyr/Kore/Aoede).
 * 2. Selects optimal Voice ID by ageGroup + ageRange + socialRole + toneStyle.
 * 3. Guarantees zero voice collision in dual-speaker mode via excludeVoiceIds.
 * 4. Auto-generates `ttsActingPrompt` ready to pass directly into Gemini TTS.
 */
export function resolveCharacterVoiceProfile(
  character: VoiceProfileInput,
  excludeVoiceIds: Iterable<string> = [],
  options: ResolveVoiceProfileOptions = {}
): ResolvedCharacterVoiceProfile {
  const excluded = new Set<string>();
  for (const id of excludeVoiceIds) {
    if (id && ALL_VOICE_SET.has(id)) {
      excluded.add(id);
    }
  }

  const genderCode = normalizeGenderCode(character.gender);
  const gender = genderCodeToVietnamese(genderCode);
  const ageGroupCode = normalizeAgeGroupCode(
    character.ageGroup,
    character.ageRange,
    character.socialRole
  );
  const ageGroup = ageGroupCodeToVietnamese(ageGroupCode);
  const ageRange =
    (character.ageRange || '').trim() || getDefaultAgeRangeForGroup(ageGroupCode);
  const midpointAge = extractMidpointAgeFromRange(ageRange);
  const socialRole = (character.socialRole || '').trim();
  const rawTone = (character.toneStyle || character.defaultTone || '').trim();
  const toneStyle =
    options.refreshSuggestedTone || !rawTone
      ? getSuggestedToneForProfile(genderCode, ageGroupCode, socialRole)
      : rawTone;

  const rankedVoices = rankVoicesForProfile({
    genderCode,
    ageGroupCode,
    midpointAge,
    socialRole,
    toneStyle: options.refreshSuggestedTone ? '' : rawTone,
    name: (character.name || '').trim(),
    excludedVoiceIds: excluded,
  });

  const proposedVoiceRaw = (character.voiceId || character.voiceName || '').trim();
  const proposedIsValidVoice = ALL_VOICE_SET.has(proposedVoiceRaw);
  const proposedMatchesGender =
    proposedIsValidVoice && isVoiceMatchingGender(proposedVoiceRaw, genderCode);
  const wasGenderCorrected = proposedIsValidVoice && !proposedMatchesGender;

  const availableRanked = rankedVoices.filter((v) => !excluded.has(v));
  const bestVoice = availableRanked[0] ?? rankedVoices[0];

  let chosenVoice: GeminiVoiceId = bestVoice;

  const hasSameGenderExclusion = [...excluded].some((v) => isVoiceMatchingGender(v, genderCode));

  // If AI provided a same-gender, non-excluded voice that is already among the top-2 best fits
  // for this age/role AND forceReselectVoice is not requested (and no same-gender high-contrast override needed), keep it.
  if (
    !options.forceReselectVoice &&
    proposedMatchesGender &&
    !excluded.has(proposedVoiceRaw)
  ) {
    const proposedId = proposedVoiceRaw as GeminiVoiceId;
    const rankIdx = rankedVoices.indexOf(proposedId);
    const hasRichProfileSignals = Boolean(
      (character.ageRange && character.ageRange.trim()) ||
        (character.socialRole && character.socialRole.trim()) ||
        (character.toneStyle && character.toneStyle.trim())
    );
    if (hasSameGenderExclusion) {
      if (proposedId === bestVoice) {
        chosenVoice = proposedId;
      }
    } else if (!hasRichProfileSignals) {
      // Minimal profile without rich signals: still keep top-2 same-gender voices so age tier stays sensible
      if (rankIdx >= 0 && rankIdx <= 1) {
        chosenVoice = proposedId;
      }
    } else if (rankIdx === 0) {
      chosenVoice = proposedId;
    }
  }

  const wasVoiceAdjusted = !proposedIsValidVoice || chosenVoice !== proposedVoiceRaw;
  const ttsActingPrompt = buildTtsActingPrompt({
    genderCode,
    ageGroupCode,
    ageRange,
    socialRole,
    toneStyle,
  });

  return {
    genderCode,
    gender,
    ageGroupCode,
    ageGroup,
    ageRange,
    socialRole,
    toneStyle,
    voiceId: chosenVoice,
    wasGenderCorrected,
    wasVoiceAdjusted,
    ttsActingPrompt,
  };
}

/**
 * Groups Gemini voices into Male and Female arrays, placing the character's matching gender group FIRST.
 */
export function getGroupedGeminiVoices(gender: CharacterGender): Array<{
  groupLabel: string;
  gender: CharacterGender;
  voices: VoiceOptionMeta[];
}> {
  const maleVoices = GEMINI_VOICES.filter((v) => v.genderCode === 'male');
  const femaleVoices = GEMINI_VOICES.filter((v) => v.genderCode === 'female');

  if (gender === 'Nam') {
    return [
      { groupLabel: 'Giọng Nam (Khớp giới tính)', gender: 'Nam', voices: maleVoices },
      { groupLabel: 'Giọng Nữ', gender: 'Nữ', voices: femaleVoices },
    ];
  }
  return [
    { groupLabel: 'Giọng Nữ (Khớp giới tính)', gender: 'Nữ', voices: femaleVoices },
    { groupLabel: 'Giọng Nam', gender: 'Nam', voices: maleVoices },
  ];
}

function formatCompactCharacterRoleTag(char: CharacterProfile): string {
  const ageGroupCode = normalizeAgeGroupCode(char.ageGroup, char.ageRange, char.socialRole);
  const ageText =
    (char.ageRange || '').trim() || getDefaultAgeRangeForGroup(ageGroupCode);
  const roleOrName = (char.socialRole || '').trim() || char.name.trim();
  return `${char.gender} ${ageText}${roleOrName ? ` (${roleOrName})` : ''}`;
}

/**
 * Formats the concise 1-line Relationship summary shown above the 2 character cards in Step 2 (dual mode).
 * Example: "Nam 55–65 tuổi (Chú lớn tuổi) ↔ Nữ 22–28 tuổi (Cô bán hàng lễ phép)"
 */
export function buildRelationshipSummaryLine(
  characters: CharacterProfile[],
  explicitRelationship?: string
): string {
  if (characters.length < 2) return '';
  const left = formatCompactCharacterRoleTag(characters[0]);
  const right = formatCompactCharacterRoleTag(characters[1]);
  const relNote =
    (explicitRelationship || '').trim() ||
    (characters[0].relationship || '').trim() ||
    (characters[1].relationship || '').trim();

  if (relNote) {
    return `${left} ↔ ${right} · ${relNote}`;
  }
  return `${left} ↔ ${right}`;
}
