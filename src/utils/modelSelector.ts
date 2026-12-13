export const DEFAULT_ANALYSIS_MODEL = 'gemini-2.5-pro';
export const FALLBACK_ANALYSIS_MODEL = 'gemini-2.5-flash';

export interface AnalysisModelOption {
  id: string;
  label: string;
  hint: string;
}

export const DEFAULT_ANALYSIS_MODEL_OPTIONS: AnalysisModelOption[] = [
  {
    id: 'auto',
    label: `Tự động (${DEFAULT_ANALYSIS_MODEL})`,
    hint: 'Ưu tiên dòng Pro cao nhất (gemini-3.1-pro-preview / gemini-2.5-pro) qua toàn bộ API Key trước khi chuyển sang gemini-2.5-flash / gemini-2.0-flash',
  },
  {
    id: 'gemini-2.5-pro',
    label: 'gemini-2.5-pro (Tầng 1 · Pro)',
    hint: 'Mặc định ưu tiên cao nhất — phân tích video/âm thanh & dịch khẩu ngữ Khmer chính xác nhất',
  },
  {
    id: 'gemini-2.5-flash',
    label: 'gemini-2.5-flash (Tầng 2 · Flash)',
    hint: 'Tầng dự phòng tốc độ cao, đa phương thức ổn định',
  },
  {
    id: 'gemini-2.0-flash',
    label: 'gemini-2.0-flash (Tầng 3 · Tương thích)',
    hint: 'Dự phòng tương thích rộng cho mọi Gemini API Key',
  },
];

const SAFE_MODEL_ID_REGEX = /^[a-z0-9][a-z0-9._-]{2,80}$/i;

export function normalizeModelId(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  const stripped = raw.trim().replace(/^models\//i, '');
  if (!SAFE_MODEL_ID_REGEX.test(stripped)) return '';
  return stripped;
}

export function isRetiredDefaultModel(raw: string | undefined): boolean {
  const clean = normalizeModelId(raw).toLowerCase();
  return clean === 'gemini-3.5-flash-lite';
}

export function isModelNotFoundError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (status === 404) return true;
  return /NOT_FOUND|not found for API version|is not found|is not supported for generateContent|model.*not available/i.test(
    message
  );
}

export const SECONDARY_FALLBACK_ANALYSIS_MODEL = 'gemini-2.0-flash';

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
  const detail = typeof (err as { detail?: unknown })?.detail === 'string'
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
    .replace(/(key=)[^&\s"']+/gi, '$1***REDACTED***')
    .trim()
    .slice(0, 4500);
}

export interface RawGeminiModelInfo {
  name?: string;
  supportedActions?: string[];
  supportedGenerationMethods?: string[];
}

const EXCLUDED_MODEL_PATTERNS = [
  /tts/i,
  /embedding/i,
  /embed/i,
  /imagen/i,
  /veo/i,
  /lyria/i,
  /aqa/i,
  /robotics/i,
  /computer-use/i,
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
  /deep-research/i,
  /decision/i,
  /genie/i,
  /nano-banana/i,
  /omni/i,
  /thinking-exp/i,
  /^gemini-3\.5-flash-lite$/i,
];

function scoreGenerateContentModel(modelId: string): number {
  const id = modelId.toLowerCase();
  let score = 0;

  // Prefer general Gemini multimodal models
  if (!id.startsWith('gemini-')) return -1000;
  if (id === 'gemini-3.5-flash-lite') return -1000;

  // Generation version score (newer preferred)
  const verMatch = id.match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (verMatch) {
    const major = Number(verMatch[1]) || 0;
    const minor = Number(verMatch[2]) || 0;
    score += major * 100 + minor * 10;
  }

  // Strictly prioritize Pro tier models (3.1 Pro > 3 Pro > 2.5 Pro) above Flash & Compat
  if (id === 'gemini-3.1-pro-preview' || id === 'gemini-3.1-pro') score += 500;
  else if (id === 'gemini-3-pro-preview' || id === 'gemini-3-pro') score += 450;
  else if (id === 'gemini-2.5-pro') score += 400;
  else if (id.includes('-pro')) score += 320;
  else if (id === 'gemini-2.5-flash') score += 200;
  else if (id === 'gemini-2.0-flash') score += 120;
  else if (id.includes('flash-lite')) score += 40;
  else if (id.includes('flash')) score += 140;

  // Prefer stable aliases over dated/experimental snapshots
  if (id.includes('-exp') || id.includes('experimental')) score -= 35;
  if (/\d{4}$/.test(id) || /-\d{2}-\d{2}/.test(id)) score -= 8;
  if (id.includes('-latest')) score += 5;

  return score;
}

/**
 * Filters and ranks models returned by `client.models.list()` to pick the best
 * Flash / multimodal `generateContent` model for the user's current API key.
 */
export function selectRankedGenerateContentModels(
  models: RawGeminiModelInfo[],
  excludedIds: Set<string> = new Set()
): string[] {
  const seen = new Set<string>();
  const candidates: Array<{ id: string; score: number }> = [];

  for (const item of models) {
    const id = normalizeModelId(item?.name);
    if (!id || seen.has(id) || excludedIds.has(id)) continue;

    // Must be a Gemini model
    if (!id.toLowerCase().startsWith('gemini-')) continue;

    // Check generateContent support when metadata is present
    const actions = item.supportedActions ?? item.supportedGenerationMethods;
    if (Array.isArray(actions) && actions.length > 0) {
      const supportsGenerate = actions.some(
        (a) => a.toLowerCase() === 'generatecontent'
      );
      if (!supportsGenerate) continue;
    }

    // Exclude TTS, Embedding, Image/Video-gen, Live, etc.
    if (EXCLUDED_MODEL_PATTERNS.some((re) => re.test(id))) continue;

    seen.add(id);
    candidates.push({ id, score: scoreGenerateContentModel(id) });
  }

  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return candidates.map((c) => c.id);
}

/**
 * Picks alternative STABLE Flash/multimodal models for Rescue Step 2 when the active/preview model
 * returned `{}` or 0 segments. Strongly prefers stable non-preview/non-exp models and strictly
 * excludes models already attempted.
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
    SECONDARY_FALLBACK_ANALYSIS_MODEL,
    FALLBACK_ANALYSIS_MODEL,
    DEFAULT_ANALYSIS_MODEL,
  ]) {
    const clean = normalizeModelId(id);
    if (!clean || clean === 'auto') continue;
    if (excluded.has(clean.toLowerCase())) continue;
    if (EXCLUDED_MODEL_PATTERNS.some((re) => re.test(clean))) continue;
    pool.add(clean);
  }

  const scoreStableRescue = (modelId: string): number => {
    const id = modelId.toLowerCase();
    let score = scoreGenerateContentModel(modelId);
    const isPreviewOrExp = /preview|-exp|experimental/i.test(id);
    if (!isPreviewOrExp) score += 200; // Strongly prioritize stable non-preview models
    if (id === 'gemini-2.5-flash') score += 90; // Battle-tested multimodal video/audio Flash model
    if (id.includes('flash') && !isPreviewOrExp) score += 50;
    return score;
  };

  return Array.from(pool).sort(
    (a, b) => scoreStableRescue(b) - scoreStableRescue(a) || a.localeCompare(b)
  );
}

/**
 * Builds the initial ordered model candidate list from a user preference + shared working defaults
 * (plus any dynamically discovered models for the current API key).
 */
export function buildInitialModelQueue(
  preferredModel?: string,
  extraCandidates: string[] = []
): string[] {
  const queue: string[] = [];
  const pushUnique = (m: string) => {
    const clean = normalizeModelId(m);
    if (clean && !isRetiredDefaultModel(clean) && !queue.includes(clean)) {
      queue.push(clean);
    }
  };

  if (preferredModel && preferredModel !== 'auto' && !isRetiredDefaultModel(preferredModel)) {
    pushUnique(preferredModel);
  }

  // Promote discovered higher-tier Pro models (e.g. gemini-3.1-pro-preview, gemini-3-pro-preview) ahead of gemini-2.5-pro
  const discoveredProExtras = extraCandidates
    .map((m) => normalizeModelId(m))
    .filter(
      (m) =>
        Boolean(m) &&
        !isRetiredDefaultModel(m) &&
        !EXCLUDED_MODEL_PATTERNS.some((re) => re.test(m)) &&
        /\bpro\b/i.test(m.replace(/-/g, ' '))
    )
    .sort((a, b) => scoreGenerateContentModel(b) - scoreGenerateContentModel(a));

  for (const proModel of discoveredProExtras) {
    pushUnique(proModel);
  }

  pushUnique(DEFAULT_ANALYSIS_MODEL);
  pushUnique(FALLBACK_ANALYSIS_MODEL);
  pushUnique(SECONDARY_FALLBACK_ANALYSIS_MODEL);
  for (const extra of extraCandidates) {
    pushUnique(extra);
  }
  return queue;
}

export const DEFAULT_TTS_FALLBACK_ORDER = [
  'gemini-2.5-pro-preview-tts',
  'gemini-2.5-flash-preview-tts',
] as const;

function scoreTtsModel(modelId: string): number {
  const id = modelId.toLowerCase();
  if (!id.startsWith('gemini-') || !id.includes('tts')) return -1000;

  let score = 0;
  if (id === 'gemini-2.5-pro-preview-tts') score += 600;
  else if (id.includes('-pro') && id.includes('tts')) score += 520;
  else if (id === 'gemini-2.5-flash-preview-tts') score += 400;
  else if (id.includes('flash') && id.includes('tts')) score += 300;
  else score += 100;

  const verMatch = id.match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (verMatch) {
    const major = Number(verMatch[1]) || 0;
    const minor = Number(verMatch[2]) || 0;
    score += major * 10 + minor;
  }

  if (id.includes('-exp') || id.includes('experimental')) score -= 25;

  return score;
}

/**
 * Filters and ranks Gemini TTS-capable models returned by `client.models.list()`.
 * Strictly keeps ONLY Gemini TTS models so text/embedding/image models are never selected for audio synthesis.
 */
export function selectRankedTtsModels(
  models: RawGeminiModelInfo[],
  excludedIds: Set<string> = new Set()
): string[] {
  const seen = new Set<string>();
  const candidates: Array<{ id: string; score: number }> = [];

  for (const item of models) {
    const id = normalizeModelId(item?.name);
    if (!id || seen.has(id) || excludedIds.has(id)) continue;

    const lower = id.toLowerCase();
    if (!lower.startsWith('gemini-') || !lower.includes('tts')) continue;
    if (/embedding|embed|imagen|veo|lyria|live/i.test(lower)) continue;

    const actions = item.supportedActions ?? item.supportedGenerationMethods;
    if (Array.isArray(actions) && actions.length > 0) {
      const supportsGenerate = actions.some(
        (a) => a.toLowerCase() === 'generatecontent'
      );
      if (!supportsGenerate) continue;
    }

    seen.add(id);
    candidates.push({ id, score: scoreTtsModel(id) });
  }

  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return candidates.map((c) => c.id);
}

/**
 * Builds the initial ordered TTS model queue: requested model -> context fallback -> remaining known TTS models.
 */
export function buildInitialTtsModelQueue(
  requestedModel: string | undefined,
  fallbackModel: string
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

export const MODEL_LIST_SESSION_CACHE_PREFIX = 'khmer_studio_models_cache_v1_';

export function getModelListSessionCacheKey(keyId: string): string {
  const safeId = (keyId || 'system').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return `${MODEL_LIST_SESSION_CACHE_PREFIX}${safeId}`;
}

/**
 * Loads cached available models for an API Key ID from `sessionStorage` so repeated sessions
 * avoid unnecessary `models.list` round-trips.
 */
export function loadCachedModelsForKey(keyId: string): string[] {
  if (typeof window === 'undefined' || !window.sessionStorage) return [];
  try {
    const raw = window.sessionStorage.getItem(getModelListSessionCacheKey(keyId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => (typeof item === 'string' ? normalizeModelId(item) : ''))
      .filter((id): id is string => id.length > 0 && !isRetiredDefaultModel(id));
  } catch {
    return [];
  }
}

export function saveCachedModelsForKey(keyId: string, models: string[]): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const cleaned = Array.from(
      new Set(
        models
          .map((m) => normalizeModelId(m))
          .filter((m): m is string => m.length > 0 && !isRetiredDefaultModel(m))
      )
    ).slice(0, 30);
    window.sessionStorage.setItem(
      getModelListSessionCacheKey(keyId),
      JSON.stringify(cleaned)
    );
  } catch {
    // Ignore storage quota errors in restricted browsing modes
  }
}

export function clearCachedModelsForKey(keyId: string): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(getModelListSessionCacheKey(keyId));
  } catch {
    // Ignore storage errors
  }
}
