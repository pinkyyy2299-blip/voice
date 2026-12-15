import type { CharacterProfile, DialogueLine, VoiceMode } from '../types';
import type { VoiceOptionMeta } from '../data/presets';
import { normalizeGenderCode, normalizeAgeGroupCode } from './voiceProfileEngine';
import { parseTimestampToSeconds } from './scriptHelpers';

export type VoiceGalleryFilterId =
  | 'all'
  | 'male'
  | 'female'
  | 'narrator'
  | 'dialogue'
  | 'expressive';

export interface VoiceGalleryCardMeta {
  voice: VoiceOptionMeta;
  styleTags: string[];
  timbreLabel: string;
  categories: VoiceGalleryFilterId[];
  waveformBars: number[];
}

export const VOICE_GALLERY_FILTERS: Array<{
  id: VoiceGalleryFilterId;
  label: string;
}> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'male', label: 'Nam' },
  { id: 'female', label: 'Nữ' },
  { id: 'narrator', label: 'Thuyết minh' },
  { id: 'dialogue', label: 'Hội thoại' },
  { id: 'expressive', label: 'Truyền cảm' },
];

const VOICE_ENRICHMENT: Record<
  string,
  {
    styleTags: string[];
    timbreLabel: string;
    categories: VoiceGalleryFilterId[];
    waveformBars: number[];
  }
> = {
  Puck: {
    styleTags: ['Hội thoại', 'Năng động', 'Bán hàng'],
    timbreLabel: 'Giọng Nam Trẻ',
    categories: ['male', 'dialogue', 'expressive'],
    waveformBars: [38, 72, 54, 92, 68, 45, 86, 62, 48, 76, 40, 58],
  },
  Fenrir: {
    styleTags: ['Thuyết minh', 'Review', 'Đĩnh đạc'],
    timbreLabel: 'Giọng Nam Trung',
    categories: ['male', 'narrator', 'dialogue'],
    waveformBars: [52, 68, 84, 70, 90, 64, 58, 82, 74, 50, 66, 46],
  },
  Charon: {
    styleTags: ['Thuyết minh', 'Truyền cảm', 'Tin tức'],
    timbreLabel: 'Giọng Nam Trầm',
    categories: ['male', 'narrator', 'expressive'],
    waveformBars: [44, 58, 76, 88, 62, 72, 84, 54, 66, 78, 48, 56],
  },
  Orus: {
    styleTags: ['Thuyết minh', 'Tự sự', 'Chuyên gia'],
    timbreLabel: 'Giọng Nam Già dặn',
    categories: ['male', 'narrator', 'expressive'],
    waveformBars: [36, 52, 64, 78, 70, 56, 82, 60, 48, 68, 42, 50],
  },
  Leda: {
    styleTags: ['Hội thoại', 'Trẻ trung', 'Tươi sáng'],
    timbreLabel: 'Giọng Nữ Trẻ',
    categories: ['female', 'dialogue', 'expressive'],
    waveformBars: [42, 80, 60, 94, 72, 52, 88, 66, 46, 74, 54, 40],
  },
  Zephyr: {
    styleTags: ['Hội thoại', 'Review', 'Tự nhiên'],
    timbreLabel: 'Giọng Nữ Thanh',
    categories: ['female', 'dialogue', 'narrator'],
    waveformBars: [48, 74, 86, 62, 78, 90, 58, 70, 82, 54, 64, 44],
  },
  Kore: {
    styleTags: ['Truyền cảm', 'Thuyết minh', 'Chuyên nghiệp'],
    timbreLabel: 'Giọng Nữ Ấm áp',
    categories: ['female', 'narrator', 'expressive'],
    waveformBars: [50, 66, 82, 74, 88, 60, 76, 68, 56, 72, 48, 52],
  },
  Aoede: {
    styleTags: ['Truyền cảm', 'Kể chuyện', 'Trầm ấm'],
    timbreLabel: 'Giọng Nữ Điềm đạm',
    categories: ['female', 'narrator', 'expressive'],
    waveformBars: [38, 56, 70, 84, 66, 58, 78, 62, 50, 64, 44, 46],
  },
};

export function enrichGeminiVoice(voice: VoiceOptionMeta): VoiceGalleryCardMeta {
  const extra = VOICE_ENRICHMENT[voice.id];
  if (extra) {
    return {
      voice,
      ...extra,
    };
  }
  const isFemale = voice.genderCode === 'female';
  return {
    voice,
    styleTags: isFemale ? ['Hội thoại', 'Truyền cảm'] : ['Thuyết minh', 'Hội thoại'],
    timbreLabel: isFemale ? 'Giọng Nữ' : 'Giọng Nam',
    categories: [isFemale ? 'female' : 'male', 'dialogue'],
    waveformBars: [45, 70, 55, 85, 65, 50, 80, 60, 48, 72, 42, 56],
  };
}

export function filterVoiceGallery(
  voices: VoiceOptionMeta[],
  query: string,
  filterId: VoiceGalleryFilterId
): VoiceGalleryCardMeta[] {
  const q = query.trim().toLowerCase();
  return voices
    .map(enrichGeminiVoice)
    .filter((item) => {
      if (filterId !== 'all' && !item.categories.includes(filterId)) {
        return false;
      }
      if (!q) return true;
      const haystack = [
        item.voice.id,
        item.voice.label,
        item.voice.suggestedGender,
        item.voice.ageRangeLabel,
        item.voice.character,
        item.voice.timbre,
        item.timbreLabel,
        ...item.styleTags,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
}

/**
 * Returns whether a real Gemini voice is a top recommendation for the currently selected character
 * based on matching gender + age bucket.
 */
export function isVoiceRecommendedForCharacter(
  voice: VoiceOptionMeta,
  character: CharacterProfile | null | undefined
): boolean {
  if (!character) return false;
  const charGender = normalizeGenderCode(character.gender);
  if (charGender !== voice.genderCode) return false;

  const charAge = normalizeAgeGroupCode(
    character.ageGroup,
    character.ageRange,
    character.socialRole
  );
  if (charAge === 'child' || charAge === 'young') {
    return voice.id === 'Puck' || voice.id === 'Leda' || voice.id === 'Zephyr';
  }
  if (charAge === 'elder') {
    return voice.id === 'Orus' || voice.id === 'Charon' || voice.id === 'Aoede';
  }
  // middle default
  return (
    voice.id === 'Fenrir' ||
    voice.id === 'Charon' ||
    voice.id === 'Kore' ||
    voice.id === 'Aoede'
  );
}

/**
 * Lightweight Khmer speech duration estimator for live dialogue pacing hints.
 */
export function estimateKhmerSpeechDurationSec(khmerText: string): number {
  const cleaned = khmerText.trim();
  if (!cleaned) return 0;
  // Khmer speech averages ~11.5-13 characters per second at normal studio tempo
  return Math.max(0.8, cleaned.length / 12.5);
}

export interface NleTimelineBlock {
  lineId: string;
  index: number;
  characterId: string;
  speakerSlot: 1 | 2;
  startSec: number;
  endSec: number;
  leftPercent: number;
  widthPercent: number;
  khmerText: string;
  vietnameseText: string;
}

export function buildNleTimelineBlocks(
  lines: DialogueLine[],
  characters: CharacterProfile[],
  totalDurationSec: number,
  voiceMode: VoiceMode
): NleTimelineBlock[] {
  const safeTotal = Math.max(0.5, totalDurationSec);
  const primaryCharId = characters[0]?.id ?? 'char_a';
  const blocks: NleTimelineBlock[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const parsedStart = parseTimestampToSeconds(line.startTime);
    const parsedEnd = parseTimestampToSeconds(line.endTime);

    const startSec =
      parsedStart !== null
        ? Math.max(0, Math.min(safeTotal, parsedStart))
        : (idx / Math.max(1, lines.length)) * safeTotal;
    const defaultEnd = Math.min(
      safeTotal,
      startSec + Math.max(1.2, safeTotal / Math.max(1, lines.length))
    );
    const endSec =
      parsedEnd !== null && parsedEnd > startSec
        ? Math.min(safeTotal, parsedEnd)
        : defaultEnd;

    const leftPercent = Math.max(0, Math.min(99.2, (startSec / safeTotal) * 100));
    const rawWidth = (Math.max(0.25, endSec - startSec) / safeTotal) * 100;
    const widthPercent = Math.max(1.4, Math.min(100 - leftPercent, rawWidth));

    const speakerSlot: 1 | 2 =
      voiceMode === 'dual' && line.characterId !== primaryCharId ? 2 : 1;

    blocks.push({
      lineId: line.id,
      index: idx,
      characterId: line.characterId,
      speakerSlot,
      startSec,
      endSec,
      leftPercent,
      widthPercent,
      khmerText: line.khmerText,
      vietnameseText: line.vietnameseMeaning || '',
    });
  }

  return blocks;
}

export function findActiveLineIdAtTime(
  blocks: NleTimelineBlock[],
  currentTimeSec: number
): string | null {
  if (blocks.length === 0) return null;
  for (const block of blocks) {
    if (currentTimeSec >= block.startSec && currentTimeSec <= block.endSec + 0.08) {
      return block.lineId;
    }
  }
  return null;
}

export function buildTimeRulerTicks(totalDurationSec: number, maxTicks = 8): number[] {
  const safeDuration = Math.max(1, totalDurationSec);
  const candidateSteps = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300];
  let step = candidateSteps[candidateSteps.length - 1];
  for (const s of candidateSteps) {
    if (safeDuration / s <= maxTicks) {
      step = s;
      break;
    }
  }
  const ticks: number[] = [];
  for (let t = 0; t <= safeDuration + 0.01; t += step) {
    ticks.push(Math.round(t));
  }
  return ticks;
}
