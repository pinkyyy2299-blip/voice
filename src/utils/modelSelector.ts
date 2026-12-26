export const DEFAULT_ANALYSIS_MODEL = 'gemini-3.8-flash';
export const FALLBACK_ANALYSIS_MODEL = 'gemini-3.5-flash-lite';
export const SECONDARY_FALLBACK_ANALYSIS_MODEL = 'gemini-2.5-flash-lite';

export interface AnalysisModelOption {
  id: string;
  label: string;
  hint: string;
}

export const DEFAULT_ANALYSIS_MODEL_OPTIONS: AnalysisModelOption[] = [
  {
    id: 'auto',
    label: 'Tự động (Model sống từ API Key)',
    hint: 'Tự động chọn model sống từ danh sách thực tế của API Key: ưu tiên gemini-3.8-flash / 3.x Flash-Lite còn hạn mức Free Tier và dự phòng sang 2.5 Flash-Lite / 2.5 Flash',
  },
  {
    id: 'gemini-3.8-flash',
    label: 'gemini-3.8-flash (Ưu tiên · Flash 3.8)',
    hint: 'Model đa phương thức tốc độ cao thế hệ mới với suy luận tối thiểu (MINIMAL), tối ưu cho Free Tier',
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'gemini-3.5-flash-lite (Dự phòng · Flash-Lite 3.5)',
    hint: 'Model Flash-Lite 3.5 siêu nhẹ, hạn mức Free Tier dồi dào',
  },
];

const SAFE_MODEL_ID_REGEX = /^[a-z0-9][a-z0-9._-]{2,80}$/i;

export function normalizeModelId(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  const stripped = raw.trim().replace(/^models\//i, '');
  if (!SAFE_MODEL_ID_REGEX.test(stripped)) return '';
  return stripped;
}

/**
 * Only flags genuinely retired ancient models (1.0 / 1.5 / legacy gemini-pro).
 * NEVER blocks `gemini-3.*` or `preview` models returned live by `ai.models.list()`.
 */
export function isRetiredDefaultModel(raw: string | undefined): boolean {
  const clean = normalizeModelId(raw).toLowerCase();
  if (!clean) return false;
  if (clean.includes('tts')) return false;
  return (
    clean === 'gemini-pro' ||
    clean === 'gemini-pro-vision' ||
    clean.startsWith('gemini-1.0') ||
    clean.startsWith('gemini-1.5')
  );
}

export function isModelNotFoundError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const message = err instanceof Error ? err.message : String(err ?? '');
  const detail =
    typeof (err as { detail?: unknown })?.detail === 'string'
      ? (err as { detail: string }).detail
      : '';
  const rawError =
    typeof (err as { rawError?: unknown })?.rawError === 'string'
      ? (err as { rawError: string }).rawError
      : '';
  const rawErrorMessage =
    typeof (err as { rawErrorMessage?: unknown })?.rawErrorMessage === 'string'
      ? (err as { rawErrorMessage: string }).rawErrorMessage
      : '';
  const combined = `${message} ${detail} ${rawErrorMessage} ${rawError}`;
  if (status === 404) return true;
  return /NOT_FOUND|not found for API version|is not found|no longer available|PROXY_GENERATION_DISABLED|generateContent is not supported|not supported for generateContent|is not supported for this method|model.*not available|has been retired|deprecated.*model/i.test(
    combined
  );
}

/**
 * Extracts a replacement model suggested directly inside a Google 404 / deprecation error message, e.g.:
 * "This model models/gemini-2.5-pro is no longer available to new users. Please update your code to use models/gemini-3.0-flash..."
 */
export function extractSuggestedReplacementModel(
  err: unknown,
  failedModel?: string
): string | null {
  const message =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown })?.message === 'string'
        ? (err as { message: string }).message
        : String(err ?? '');
  const detail =
    typeof (err as { detail?: unknown })?.detail === 'string'
      ? (err as { detail: string }).detail
      : '';
  const rawError =
    typeof (err as { rawError?: unknown })?.rawError === 'string'
      ? (err as { rawError: string }).rawError
      : '';
  const rawErrorMessage =
    typeof (err as { rawErrorMessage?: unknown })?.rawErrorMessage === 'string'
      ? (err as { rawErrorMessage: string }).rawErrorMessage
      : '';
  const combined = `${message} ${detail} ${rawErrorMessage} ${rawError}`;
  if (!combined.trim()) return null;

  const normalizedFailed = normalizeModelId(failedModel).toLowerCase();
  const isFailedTts = normalizedFailed.includes('tts');

  const suggestionPatterns = [
    /(?:please\s+update(?:\s+your\s+code)?\s+to\s+use|update\s+to|instead\s+use|switch\s+to|migrate\s+to|replaced\s+by|use|try)\s+[`"']?(?:models\/)?(gemini-[a-z0-9][a-z0-9._-]{2,70})[`"']?/gi,
  ];

  for (const pattern of suggestionPatterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(combined)) !== null) {
      const candidate = normalizeModelId(match[1]?.replace(/[.,;:!?)'"]+$/, ''));
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      if (normalizedFailed && lower === normalizedFailed) continue;
      if (isRetiredDefaultModel(lower)) continue;
      if (isFailedTts) {
        if (!lower.includes('tts')) continue;
        if (/embedding|embed|imagen|veo|lyria|live/i.test(lower)) continue;
        return candidate;
      }
      if (!isStandardFlashOrProAnalysisModel(lower)) continue;
      return candidate;
    }
  }

  return null;
}

export function isTransientUnavailableError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const isRateLimit = Boolean((err as { isRateLimit?: boolean })?.isRateLimit);
  const isInvalidKey = Boolean((err as { isInvalidKey?: boolean })?.isInvalidKey);
  if (
    isRateLimit ||
    isInvalidKey ||
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 429
  ) {
    return false;
  }
  if (Boolean((err as { isTransientOverload?: boolean })?.isTransientOverload)) {
    return true;
  }
  if (status === 503 || status === 500 || status === 504) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  const detail =
    typeof (err as { detail?: unknown })?.detail === 'string'
      ? (err as { detail: string }).detail
      : '';
  const combined = `${message} ${detail}`;
  return /UNAVAILABLE|high demand|overloaded|temporarily unavailable|service unavailable|INTERNAL|DEADLINE_EXCEEDED|gateway timeout|timed out|\b503\b|\b504\b/i.test(
    combined
  );
}

export function extractTransientStatusCode(err: unknown): 503 | 500 | 504 {
  const status = (err as { status?: number })?.status;
  if (status === 503 || status === 500 || status === 504) {
    return status;
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (/\b504\b|DEADLINE_EXCEEDED|gateway timeout|timed out/i.test(message)) {
    return 504;
  }
  if (/\b500\b|\bINTERNAL\b/i.test(message)) {
    return 500;
  }
  return 503;
}

export function isRateLimitOrAuthError(err: unknown): boolean {
  const status = (err as { status?: number; isRateLimit?: boolean; isInvalidKey?: boolean })?.status;
  const isRateLimit = Boolean((err as { isRateLimit?: boolean })?.isRateLimit);
  const isInvalidKey = Boolean((err as { isInvalidKey?: boolean })?.isInvalidKey);
  if (isRateLimit || isInvalidKey || status === 429 || status === 401 || status === 403) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /RESOURCE_EXHAUSTED|quota|rate limit|API_KEY_INVALID|PERMISSION_DENIED/i.test(message);
}

/**
 * Returns true if an error from media upload/analysis looks like a video container/codec/MIME
 * rejection that can be recovered by extracting Mono 16kHz WAV client-side and retrying.
 */
export function isRecoverableMediaFormatError(err: unknown): boolean {
  if (isRateLimitOrAuthError(err) || isModelNotFoundError(err)) {
    return false;
  }
  const status = (err as { status?: number })?.status;
  const message = err instanceof Error ? err.message : String(err ?? '');
  const detail =
    typeof (err as { detail?: unknown })?.detail === 'string'
      ? (err as { detail: string }).detail
      : '';
  const combined = `${message} ${detail}`;

  if (status === 400 || status === 415) return true;
  return /INVALID_ARGUMENT|unsupported|mime|codec|decode|unable to process|failed to process|giải mã|không hợp lệ/i.test(
    combined
  );
}

/**
 * Scrubs any accidental API key strings before exposing raw Gemini diagnostic details to UI.
 */
export function sanitizeRawApiError(raw: string): string {
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, 'AIza***REDACTED***')
    .replace(/AQ\.[0-9A-Za-z._-]{8,}/g, '[REDACTED]')
    .replace(/gsk_[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/\br8_[0-9A-Za-z_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bsb_secret_[0-9A-Za-z._-]{8,}\b/gi, '[REDACTED]')
    .replace(/\beyJ[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\b/g, '[REDACTED]')
    .replace(/\b(Bearer|Apikey|Api[_-]?Key)\s+[0-9A-Za-z._-]{8,}/gi, '$1 [REDACTED]')
    .replace(/(key=)[^&\s"']+/gi, '$1***REDACTED***')
    .trim()
    .slice(0, 4500);
}

export interface RawGeminiModelInfo {
  name?: string;
  supportedActions?: string[];
  supportedGenerationMethods?: string[];
}

/**
 * Strictly excludes non-chat / non-multimodal specialized models and internal codenames
 * (hydrogen, argon, carbon, neon, helium, lithium, barium, cobalt).
 * Allows only standard live `-flash` and `-pro` multimodal models.
 */
export const INTERNAL_CODENAME_MODEL_PATTERNS = [
  /hydrogen/i,
  /argon/i,
  /carbon/i,
  /neon/i,
  /helium/i,
  /lithium/i,
  /barium/i,
  /cobalt/i,
];

const EXCLUDED_MODEL_PATTERNS = [
  ...INTERNAL_CODENAME_MODEL_PATTERNS,
  /tts/i,
  /embedding/i,
  /embed/i,
  /imagen/i,
  /veo/i,
  /lyria/i,
  /aqa/i,
  /robotics/i,
  /computer-use/i,
  /deep-research/i,
  /transcribe/i,
  /native-audio/i,
  /audio-only/i,
  /live/i,
  /image-generation/i,
  /-image\b/i,
  /moderation/i,
  /bisheng/i,
  /gemma/i,
  /bison/i,
  /gecko/i,
  /learnlm/i,
  /decision/i,
  /genie/i,
  /nano-banana/i,
  /omni/i,
  /thinking-exp/i,
];

export function isInternalCodenameModel(modelId: string | undefined): boolean {
  const clean = normalizeModelId(modelId).toLowerCase();
  if (!clean) return false;
  return INTERNAL_CODENAME_MODEL_PATTERNS.some((re) => re.test(clean));
}

/**
 * Explicit versioned Flash/Pro pattern: accepts `gemini-3.0-flash`, `gemini-3.1-pro-preview`,
 * `gemini-3-flash-preview`, `gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-2.0-flash`, etc.,
 * while strictly rejecting unversioned aliases (`gemini-pro-latest`, `gemini-flash-latest`,
 * `gemini-flash-lite-latest`) and internal codename models (`gemini-4-hydrogen`, `neon`, `cobalt`, ...).
 */
export const VERSIONED_STANDARD_ANALYSIS_MODEL_REGEX = /^gemini-\d+(?:\.\d+)?-(?:flash|pro)/i;

/**
 * Enforces that every multimodal analysis model MUST match the explicit versioned `flash` or `pro`
 * pattern and rejects `-latest` aliases, retired models, specialized models, and internal codenames.
 */
export function isStandardFlashOrProAnalysisModel(modelId: string | undefined): boolean {
  const lower = normalizeModelId(modelId).toLowerCase();
  if (!lower || !lower.startsWith('gemini-')) return false;
  if (isRetiredDefaultModel(lower)) return false;
  if (/-latest\b/i.test(lower)) return false;
  if (EXCLUDED_MODEL_PATTERNS.some((re) => re.test(lower))) return false;
  return VERSIONED_STANDARD_ANALYSIS_MODEL_REGEX.test(lower);
}

export function parseGeminiVersionScore(modelId: string): number {
  const match = modelId.toLowerCase().match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (!match) return 0;
  const major = Number.parseInt(match[1], 10) || 0;
  const minor = match[2] ? Number.parseInt(match[2], 10) || 0 : 0;
  return major * 100 + minor;
}

export function isPreviewOrExperimentalModel(modelId: string): boolean {
  return /preview|-exp\b|experimental/i.test(modelId);
}

function scoreGenerateContentModel(modelId: string): number {
  const id = modelId.toLowerCase();
  if (!id.startsWith('gemini-')) return -10000;
  if (isRetiredDefaultModel(id)) return -10000;

  // Highest version first: 3.5 (35000) > 3.1 (31000) > 3.0 (30000) > 2.5 (25000) > 2.0 (20000)
  let score = parseGeminiVersionScore(id) * 100;

  // Stable ranks ahead of preview/exp at the same version tier
  if (!isPreviewOrExperimentalModel(id)) {
    score += 45;
  } else if (/-exp\b|experimental/i.test(id)) {
    score -= 20;
  }

  // Prefer core multimodal Flash / Pro models ahead of Lite or dated snapshots
  if (id === 'gemini-3.0-flash') score += 35;
  else if (id.includes('flash-lite')) score += 5;
  else if (id.includes('flash')) score += 28;
  else if (id.includes('-pro') || id.endsWith('pro')) score += 24;

  if (/-00\d$/.test(id) || /-\d{2}-\d{2}$/.test(id) || /-\d{4}$/.test(id)) {
    score -= 10;
  }

  return score;
}

/**
 * Filters and ranks live models returned by `client.models.list()` supporting `generateContent`:
 * highest version first (`3.5 > 3.1 > 3.0 > 2.5`), stable before preview at the same version.
 */
export function selectRankedGenerateContentModels(
  models: RawGeminiModelInfo[],
  excludedIds: Set<string> = new Set()
): string[] {
  const seen = new Set<string>();
  const excludedLower = new Set(Array.from(excludedIds).map((id) => normalizeModelId(id).toLowerCase()));
  const candidates: Array<{ id: string; score: number }> = [];

  for (const item of models) {
    const id = normalizeModelId(item?.name);
    if (!id) continue;
    const lower = id.toLowerCase();
    if (seen.has(lower) || excludedLower.has(lower)) continue;

    if (!isStandardFlashOrProAnalysisModel(lower)) continue;

    const actions = item.supportedActions ?? item.supportedGenerationMethods;
    if (Array.isArray(actions) && actions.length > 0) {
      const supportsGenerate = actions.some((a) => a.toLowerCase().includes('generatecontent'));
      if (!supportsGenerate) continue;
    }

    seen.add(lower);
    candidates.push({ id, score: scoreGenerateContentModel(id) });
  }

  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return candidates.map((c) => c.id);
}

const STABLE_RESCUE_TIMEOUT_BLOCKLIST = new Set<string>([
  'gemini-3.7-flash',
]);

const STABLE_RESCUE_PRIORITY = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-3.5-flash',
  'gemini-3.0-flash',
] as const;

/**
 * Picks alternative live Flash/multimodal models for Rescue Step 2 when the active model
 * returned `{}` or 0 segments. Strictly excludes timeout-prone `gemini-3.7-flash` / `gemini-3.8-flash`
 * and prioritizes `gemini-2.5-flash` -> `gemini-3.5-flash` -> `gemini-3.6-flash` -> `gemini-3.0-flash`.
 */
export function selectStableRescueModels(
  availableModelIds: string[],
  excludedModels: string[] = []
): string[] {
  const excluded = new Set(
    excludedModels.map((m) => normalizeModelId(m).toLowerCase()).filter(Boolean)
  );
  const pool = new Set<string>();
  for (const id of [
    ...availableModelIds,
    'gemini-2.5-flash',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.0-flash',
  ]) {
    const clean = normalizeModelId(id);
    if (!clean || clean === 'auto') continue;
    const lower = clean.toLowerCase();
    if (excluded.has(lower)) continue;
    if (lower.startsWith('gemini-2.0-')) continue;
    if (STABLE_RESCUE_TIMEOUT_BLOCKLIST.has(lower)) continue;
    if (!isStandardFlashOrProAnalysisModel(lower)) continue;
    pool.add(clean);
  }

  const priorityIndex = new Map<string, number>(
    STABLE_RESCUE_PRIORITY.map((m, idx) => [m, idx])
  );

  const scoreStableRescue = (modelId: string): number => {
    const id = modelId.toLowerCase();
    const pri = priorityIndex.get(id);
    if (pri !== undefined) {
      return 100_000 - pri * 1_000;
    }
    let score = scoreGenerateContentModel(modelId);
    if (!isPreviewOrExperimentalModel(id)) score += 200;
    if (id.includes('flash') && !isPreviewOrExperimentalModel(id)) score += 50;
    return score;
  };

  return Array.from(pool).sort(
    (a, b) => scoreStableRescue(b) - scoreStableRescue(a) || a.localeCompare(b)
  );
}

/**
 * Builds the initial ordered model candidate list from a user preference + live discovered models
 * + safe default fallback starting with `gemini-3.0-flash` (NEVER hardcoded `gemini-2.5-pro` first).
 */
export function buildInitialModelQueue(
  preferredModel?: string,
  extraCandidates: string[] = []
): string[] {
  const queue: string[] = [];
  const pushUnique = (m: string) => {
    const clean = normalizeModelId(m);
    if (clean && isStandardFlashOrProAnalysisModel(clean) && !queue.includes(clean)) {
      queue.push(clean);
    }
  };

  if (preferredModel && preferredModel !== 'auto') {
    pushUnique(preferredModel);
  }

  for (const extra of extraCandidates) {
    pushUnique(extra);
  }

  // Default fallback always starts with gemini-3.0-flash (never hardcoded gemini-2.5-pro)
  pushUnique(DEFAULT_ANALYSIS_MODEL);
  pushUnique(FALLBACK_ANALYSIS_MODEL);
  pushUnique(SECONDARY_FALLBACK_ANALYSIS_MODEL);
  return queue;
}

export const DEFAULT_TTS_FALLBACK_ORDER = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
] as const;

function scoreTtsModel(modelId: string): number {
  const id = modelId.toLowerCase();
  if (!id.startsWith('gemini-') || !id.includes('tts')) return -10000;

  // Pro TTS tier ahead of Flash TTS tier; within each tier, highest version first & stable before preview
  const isPro = id.includes('-pro') || id.includes('pro-');
  const isFlash = id.includes('flash');
  const ver = parseGeminiVersionScore(id);
  const stableBonus = !isPreviewOrExperimentalModel(id) ? 30 : 0;

  let score = 0;
  if (isPro) {
    score = 20000 + ver * 10 + stableBonus;
  } else if (isFlash && !id.includes('flash-lite')) {
    score = 10000 + ver * 10 + stableBonus;
  } else if (isFlash) {
    score = 9000 + ver * 10 + stableBonus;
  } else {
    score = 5000 + ver * 10 + stableBonus;
  }

  if (id.includes('-exp') || id.includes('experimental')) score -= 25;
  return score;
}

/**
 * Filters and ranks Gemini TTS-capable models returned by `client.models.list()`.
 * Auto-discovers any live `*-tts` model (Pro TTS first, then Flash TTS, highest version first).
 */
export function selectRankedTtsModels(
  models: RawGeminiModelInfo[],
  excludedIds: Set<string> = new Set()
): string[] {
  const seen = new Set<string>();
  const excludedLower = new Set(Array.from(excludedIds).map((id) => normalizeModelId(id).toLowerCase()));
  const candidates: Array<{ id: string; score: number }> = [];

  for (const item of models) {
    const id = normalizeModelId(item?.name);
    if (!id) continue;
    const lower = id.toLowerCase();
    if (seen.has(lower) || excludedLower.has(lower)) continue;

    if (!lower.startsWith('gemini-') || !lower.includes('tts')) continue;
    if (/embedding|embed|imagen|veo|lyria|live/i.test(lower)) continue;

    const actions = item.supportedActions ?? item.supportedGenerationMethods;
    if (Array.isArray(actions) && actions.length > 0) {
      const supportsGenerate = actions.some((a) => a.toLowerCase().includes('generatecontent'));
      if (!supportsGenerate) continue;
    }

    seen.add(lower);
    candidates.push({ id, score: scoreTtsModel(id) });
  }

  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return candidates.map((c) => c.id);
}

/**
 * Builds the initial ordered TTS model queue: requested model -> context fallback -> discovered live TTS -> defaults.
 */
export function buildInitialTtsModelQueue(
  requestedModel: string | undefined,
  fallbackModel: string,
  discoveredTtsModels: string[] = []
): string[] {
  const queue: string[] = [];
  const pushUnique = (m: string | undefined) => {
    const clean = normalizeModelId(m);
    if (clean && /tts/i.test(clean) && !queue.includes(clean)) {
      queue.push(clean);
    }
  };

  if (requestedModel && requestedModel !== 'auto') {
    pushUnique(requestedModel);
  }
  for (const liveTts of discoveredTtsModels) {
    pushUnique(liveTts);
  }
  pushUnique(fallbackModel);
  for (const candidate of DEFAULT_TTS_FALLBACK_ORDER) {
    pushUnique(candidate);
  }
  return queue;
}

/**
 * Extracts PCM sample rate from Gemini inlineData MIME strings such as `audio/L16;codec=pcm;rate=24000`.
 */
export function parsePcmSampleRateFromMime(
  mimeType: string | undefined,
  defaultRate = 24000
): number {
  if (!mimeType) return defaultRate;
  const match = mimeType.match(/(?:^|;\s*)rate=(\d{4,6})/i);
  if (match?.[1]) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000) {
      return parsed;
    }
  }
  return defaultRate;
}

