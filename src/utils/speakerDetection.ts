import type {
  AiSpeakerDetectionBadge,
  CharacterProfile,
  GeminiVoiceId,
  SpeakerDetectionApiResponse,
  SpeakerDetectionMode,
  SpeakerDetectionProfile,
  VoiceMode,
} from '../types';

export interface NormalizedSpeakerDetection {
  detectedMode: SpeakerDetectionMode;
  voiceMode: VoiceMode;
  speakerCount: number;
  speakersSummary: string;
  reason: string;
  speakers: SpeakerDetectionProfile[];
  badge: AiSpeakerDetectionBadge;
}

/**
 * Normalizes detectedMode strings returned by Gemini or backend payloads into strict 'single' | 'duo'.
 * Enforces the rule: 1 primary speaker -> 'single'; 2 or 3+ speakers -> 'duo'.
 */
export function normalizeDetectedSpeakerMode(
  rawMode: unknown,
  rawSpeakerCount?: unknown,
  fallbackCharacterCount?: number
): SpeakerDetectionMode {
  if (typeof rawMode === 'string') {
    const cleaned = rawMode.trim().toLowerCase();
    if (cleaned === 'single' || cleaned === 'solo' || cleaned === 'mono' || cleaned === '1') {
      return 'single';
    }
    if (
      cleaned === 'duo' ||
      cleaned === 'dual' ||
      cleaned === 'double' ||
      cleaned === 'multi' ||
      cleaned === '2' ||
      cleaned === '3' ||
      cleaned === '4'
    ) {
      return 'duo';
    }
  }

  const parsedCount = Number(rawSpeakerCount);
  if (Number.isFinite(parsedCount) && parsedCount >= 2) {
    return 'duo';
  }
  if (Number.isFinite(parsedCount) && parsedCount === 1) {
    return 'single';
  }

  if (typeof fallbackCharacterCount === 'number' && fallbackCharacterCount >= 2) {
    return 'duo';
  }
  return 'single';
}

export function mapDetectedModeToVoiceMode(mode: SpeakerDetectionMode): VoiceMode {
  return mode === 'duo' ? 'dual' : 'single';
}

export function mapVoiceModeToDetectedMode(mode: VoiceMode): SpeakerDetectionMode {
  return mode === 'dual' ? 'duo' : 'single';
}

function buildFallbackSummary(
  detectedMode: SpeakerDetectionMode,
  speakerCount: number,
  speakers: SpeakerDetectionProfile[]
): string {
  const genderLabels = speakers
    .slice(0, detectedMode === 'single' ? 1 : 4)
    .map((sp) => {
      const rawGender = (sp.gender || '').trim().toLowerCase();
      const gender =
        rawGender === 'nam' || rawGender === 'male'
          ? 'Nam'
          : rawGender === 'nữ' || rawGender === 'nu' || rawGender === 'female'
            ? 'Nữ'
            : '';
      const rawAgeRange = typeof sp.ageRange === 'string' && sp.ageRange.trim() ? sp.ageRange.trim() : '';
      const rawAge = typeof sp.ageGroup === 'string' ? sp.ageGroup.trim().toLowerCase() : '';
      const ageLabel =
        rawAgeRange ||
        (rawAge === 'child'
          ? 'trẻ em'
          : rawAge === 'young'
            ? 'trẻ'
            : rawAge === 'middle'
              ? 'trung niên'
              : rawAge === 'elder'
                ? 'lớn tuổi'
                : sp.ageGroup?.trim().toLowerCase() || '');
      return [gender, ageLabel].filter(Boolean).join(' ');
    })
    .filter(Boolean);

  if (detectedMode === 'single') {
    return genderLabels[0] ? `1 giọng ${genderLabels[0]}` : '1 giọng nói chính';
  }

  if (genderLabels.length >= 2) {
    const prefix = speakerCount > 4 ? `${speakerCount} người gom tối đa 4 vai: ` : '';
    return `${prefix}${genderLabels.join(' & ')}`;
  }
  return speakerCount > 4
    ? `${speakerCount} người nói (gom về tối đa 4 vai chính)`
    : `Đối thoại ${Math.min(4, Math.max(2, speakerCount || 2))} nhân vật`;
}

function buildFallbackReason(
  detectedMode: SpeakerDetectionMode,
  speakerCount: number
): string {
  if (detectedMode === 'single') {
    return 'Chỉ phát hiện 1 giọng nói chính xuyên suốt nội dung (đã bỏ qua nhạc nền và tiếng động hậu cảnh).';
  }
  if (speakerCount > 4) {
    return `Phát hiện ${speakerCount} người nói khác nhau; tự động gom về tối đa 4 vai chính xuyên suốt hội thoại.`;
  }
  const effectiveCount = Math.min(4, Math.max(2, speakerCount || 2));
  return `Phát hiện ${effectiveCount} tông giọng / nhân vật đối đáp luân phiên rõ rệt trong nội dung.`;
}

/**
 * Normalizes any speaker detection payload (from either quick scan or combined media analysis)
 * into a guaranteed clean structure + UI badge metadata.
 */
export function normalizeSpeakerDetectionResult(
  raw: Partial<SpeakerDetectionApiResponse> & {
    speakerMode?: unknown;
    characters?: SpeakerDetectionProfile[];
  },
  source: 'quick_scan' | 'full_analysis'
): NormalizedSpeakerDetection {
  const rawSpeakers = Array.isArray(raw.speakers)
    ? raw.speakers
    : Array.isArray(raw.characters)
      ? raw.characters
      : [];

  const detectedMode = normalizeDetectedSpeakerMode(
    raw.detectedMode ?? raw.speakerMode,
    raw.speakerCount,
    rawSpeakers.length
  );
  const voiceMode = mapDetectedModeToVoiceMode(detectedMode);

  const parsedCount = Number(raw.speakerCount);
  let speakerCount =
    Number.isFinite(parsedCount) && parsedCount >= 1
      ? Math.round(parsedCount)
      : detectedMode === 'duo'
        ? Math.max(2, rawSpeakers.length)
        : 1;

  if (detectedMode === 'duo' && speakerCount < 2) {
    speakerCount = 2;
  } else if (detectedMode === 'single') {
    speakerCount = 1;
  }

  const speakersSummary =
    typeof raw.speakersSummary === 'string' && raw.speakersSummary.trim().length > 0
      ? raw.speakersSummary.trim()
      : buildFallbackSummary(detectedMode, speakerCount, rawSpeakers);

  const reason =
    typeof raw.reason === 'string' && raw.reason.trim().length > 0
      ? raw.reason.trim()
      : buildFallbackReason(detectedMode, speakerCount);

  return {
    detectedMode,
    voiceMode,
    speakerCount,
    speakersSummary,
    reason,
    speakers: rawSpeakers,
    badge: {
      voiceMode,
      detectedMode,
      speakerCount,
      speakersSummary,
      reason,
      source,
    },
  };
}

/**
 * Formats a concise Vietnamese badge label for Step 1 mode cards, e.g.:
 * "AI tự nhận diện: Đối thoại · 3 nhân vật (Nam 30t & Nữ 25t & Chú 58t)"
 */
export function formatAiDetectionBadgeLabel(badge: AiSpeakerDetectionBadge): string {
  const rawSummary = badge.speakersSummary.trim();
  const cleanedSummary = rawSummary
    .replace(
      /^(?:[1-4]\s*người(?:\s*nói)?|độc\s*thoại|đối\s*thoại(?:\s*[·:-]?\s*[2-4]\s*nhân\s*vật)?)\s*[:·-]?\s*/i,
      ''
    )
    .trim();
  const displaySummary = cleanedSummary || rawSummary;
  const truncated =
    displaySummary.length > 42 ? `${displaySummary.slice(0, 41).trimEnd()}…` : displaySummary;

  if (badge.voiceMode === 'single') {
    if (!rawSummary) {
      return 'AI tự nhận diện: Độc thoại';
    }
    return `AI tự nhận diện: Độc thoại (${truncated})`;
  }

  const count = Math.min(4, Math.max(2, badge.speakerCount || 2));
  if (!rawSummary) {
    return `AI tự nhận diện: Đối thoại (${count} nhân vật)`;
  }
  return `AI tự nhận diện: Đối thoại · ${count} nhân vật (${truncated})`;
}

/**
 * Helper used on the server to guarantee clean JSON fields before sending response.
 */
export function sanitizeServerSpeakerDetectionJson(
  parsed: Record<string, unknown>
): Record<string, unknown> {
  const normalized = normalizeSpeakerDetectionResult(
    parsed as Partial<SpeakerDetectionApiResponse> & {
      speakerMode?: unknown;
      characters?: SpeakerDetectionProfile[];
    },
    'quick_scan'
  );
  return {
    ...parsed,
    detectedMode: normalized.detectedMode,
    speakerMode: normalized.detectedMode,
    speakerCount: normalized.speakerCount,
    speakersSummary: normalized.speakersSummary,
    reason: normalized.reason,
  };
}

export function pickDistinctVoice(
  preferred: string | undefined,
  usedVoices: Set<GeminiVoiceId>,
  validVoices: readonly GeminiVoiceId[],
  fallbackIndex: number
): GeminiVoiceId {
  if (preferred && (validVoices as readonly string[]).includes(preferred)) {
    const candidate = preferred as GeminiVoiceId;
    if (!usedVoices.has(candidate)) {
      return candidate;
    }
  }
  const unused = validVoices.find((v) => !usedVoices.has(v));
  if (unused) return unused;
  return validVoices[fallbackIndex % validVoices.length];
}

export function isCharacterProfileMatchingMode(
  characters: CharacterProfile[],
  voiceMode: VoiceMode
): boolean {
  return voiceMode === 'single' ? characters.length >= 1 : characters.length >= 2;
}
