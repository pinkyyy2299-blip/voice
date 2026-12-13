import { isModelNotFoundError, normalizeModelId, type RawGeminiModelInfo } from './modelSelector.ts';
import type { KeyPoolStatus, ModelPriorityMode } from '../types';

export type ModelTier = 'pro' | 'flash' | 'compat';
export type ModelTaskKind = 'analysis' | 'tts';

export type KeyModelQuotaStatus = 'ready' | 'cooldown' | 'unavailable';

export interface KeyModelQuotaEntry {
  keyId: string;
  model: string;
  status: KeyModelQuotaStatus;
  cooldownUntil?: number;
  updatedAt: number;
  reason?: string;
}

export interface ModelTierGroup {
  tier: ModelTier;
  models: string[];
}

export interface KeyTierBadgeStatus {
  state: 'ready' | 'cooldown' | 'unavailable' | 'invalid';
  remainingMs: number;
  label: string;
  reason?: string;
}

export interface DiscoveredModelsCacheEntry {
  keyId: string;
  analysisModels: string[];
  ttsModels: string[];
  fetchedAtMs: number;
}

// =============================================================================
// Model Hierarchy Constants (Pro-First Priority)
// =============================================================================

/** Highest-to-lowest Pro tier candidates for Group A (Multimodal Video/Audio & Translation) */
export const ANALYSIS_PRO_CANDIDATES: readonly string[] = [
  'gemini-3.1-pro-preview',
  'gemini-3-pro-preview',
  'gemini-2.5-pro',
];

export const DEFAULT_ANALYSIS_PRO_MODEL = 'gemini-2.5-pro';
export const ANALYSIS_FLASH_MODEL = 'gemini-2.5-flash';
export const ANALYSIS_COMPAT_MODEL = 'gemini-2.0-flash';

/** Group B (TTS Voice Generation) Pro-First Hierarchy */
export const TTS_PRO_MODEL = 'gemini-2.5-pro-preview-tts';
export const TTS_FLASH_MODEL = 'gemini-2.5-flash-preview-tts';

/** Cache & Cooldown Durations */
export const MODEL_DISCOVERY_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes per API Key
export const RPM_COOLDOWN_SEC = 65; // Standard RPM/TPM 429 cooldown
export const DAILY_COOLDOWN_SEC = 15 * 60; // 15 minutes for daily/RPD quota exhaustion
export const MODEL_UNAVAILABLE_TTL_MS = 15 * 60 * 1000; // 15 minutes for 404 / model-level 403

export const MODEL_PRIORITY_STORAGE_KEY = 'khmer_studio_model_priority_mode_v1';
const DISCOVERY_SESSION_KEY_PREFIX = 'khmer_studio_pro_discovery_v1_';

export const MODEL_PRIORITY_MODE_OPTIONS: ReadonlyArray<{
  id: ModelPriorityMode;
  title: string;
  badge: string;
  description: string;
}> = [
  {
    id: 'pro_first',
    title: 'Ưu tiên Model cao nhất (Khuyên dùng)',
    badge: 'Pro → Flash',
    description:
      'Luôn chạy dòng Pro (gemini-2.5-pro / Pro TTS) trên toàn bộ API Key trước; chỉ tự hạ xuống Flash khi mọi Key đều hết hạn mức Pro.',
  },
  {
    id: 'pro_only',
    title: 'Khóa cứng dòng Pro (Chất lượng tối đa)',
    badge: 'Chỉ Pro',
    description:
      'Tuyệt đối không hạ xuống Flash. Khi mọi Key hết hạn mức Pro, tạm dừng và hiển thị thời gian chờ hồi phục Pro ngắn nhất.',
  },
  {
    id: 'flash_first',
    title: 'Ưu tiên tốc độ (Flash)',
    badge: 'Nhanh',
    description:
      'Chạy thẳng gemini-2.5-flash & gemini-2.5-flash-preview-tts xoay vòng qua tất cả API Key để tối ưu tốc độ phản hồi.',
  },
];

// =============================================================================
// Mode Persistence Helpers
// =============================================================================

export function isValidModelPriorityMode(value: unknown): value is ModelPriorityMode {
  return value === 'pro_first' || value === 'pro_only' || value === 'flash_first';
}

export function loadModelPriorityMode(): ModelPriorityMode {
  if (typeof window === 'undefined') return 'pro_first';
  try {
    const raw = window.localStorage.getItem(MODEL_PRIORITY_STORAGE_KEY);
    if (isValidModelPriorityMode(raw)) return raw;
  } catch {
    // Ignore storage errors
  }
  return 'pro_first';
}

export function saveModelPriorityMode(mode: ModelPriorityMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MODEL_PRIORITY_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

// =============================================================================
// Tier Classification & Pro-First Auto-Discovery Scoring
// =============================================================================

export function classifyModelTier(modelName: string): ModelTier {
  const lower = normalizeModelId(modelName).toLowerCase();
  if (!lower) return 'flash';
  if (lower.includes('-pro') || lower.endsWith('pro')) {
    return 'pro';
  }
  if (lower.startsWith('gemini-2.0-')) {
    return 'compat';
  }
  return 'flash';
}

function parseGeminiMajorMinorVersion(modelId: string): number {
  const match = modelId.toLowerCase().match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (!match) return 0;
  const major = Number.parseInt(match[1], 10);
  const minor = match[2] ? Number.parseInt(match[2], 10) : 0;
  return major * 100 + minor;
}

function isAnalysisCapableModel(raw: RawGeminiModelInfo): boolean {
  const id = normalizeModelId(raw.name);
  if (!id) return false;
  const lower = id.toLowerCase();
  if (!lower.startsWith('gemini-')) return false;
  if (lower === 'gemini-3.5-flash-lite') return false;
  if (
    lower.includes('tts') ||
    lower.includes('embedding') ||
    lower.includes('aqa') ||
    lower.includes('imagen') ||
    lower.includes('veo') ||
    lower.includes('robotics') ||
    lower.includes('live') ||
    lower.includes('native-audio') ||
    lower.includes('computer-use') ||
    lower.includes('image-generation') ||
    lower.includes('lyria')
  ) {
    return false;
  }
  if (Array.isArray(raw.supportedActions) && raw.supportedActions.length > 0) {
    return raw.supportedActions.some((a) => a.toLowerCase().includes('generatecontent'));
  }
  return true;
}

function isTtsCapableModel(raw: RawGeminiModelInfo): boolean {
  const id = normalizeModelId(raw.name);
  if (!id) return false;
  const lower = id.toLowerCase();
  if (!lower.startsWith('gemini-') || !lower.includes('tts')) return false;
  if (Array.isArray(raw.supportedActions) && raw.supportedActions.length > 0) {
    return raw.supportedActions.some((a) => a.toLowerCase().includes('generatecontent'));
  }
  return true;
}

/**
 * Ranks discovered analysis models with highest Pro models strictly FIRST:
 * e.g. gemini-3.1-pro-preview > gemini-3-pro-preview > gemini-2.5-pro > gemini-2.5-flash > gemini-2.0-flash.
 */
export function rankProPriorityAnalysisModels(rawModels: RawGeminiModelInfo[]): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const item of rawModels) {
    if (!isAnalysisCapableModel(item)) continue;
    const id = normalizeModelId(item.name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    candidates.push(id);
  }

  const scoreModel = (id: string): number => {
    const lower = id.toLowerCase();
    const ver = parseGeminiMajorMinorVersion(lower);
    let score = 0;

    if (lower === 'gemini-3.1-pro-preview' || lower === 'gemini-3.1-pro') score += 5000;
    else if (lower === 'gemini-3-pro-preview' || lower === 'gemini-3-pro') score += 4500;
    else if (lower === 'gemini-2.5-pro') score += 4000;
    else if (lower.includes('-pro')) score += 3000 + ver * 4;
    else if (lower === 'gemini-2.5-flash') score += 2000;
    else if (lower === 'gemini-2.0-flash') score += 1200;
    else if (lower.includes('flash-lite')) score += 800 + ver * 2;
    else if (lower.includes('flash')) score += 1500 + ver * 2;
    else score += 500 + ver;

    if (lower.includes('exp') || lower.includes('experimental')) score -= 120;
    if (lower.includes('thinking')) score -= 80;
    if (/-00\d$/.test(lower)) score -= 25;
    if (/-\d{2}-\d{2}$/.test(lower)) score -= 35;

    return score;
  };

  return candidates.sort((a, b) => scoreModel(b) - scoreModel(a) || a.localeCompare(b));
}

/**
 * Ranks discovered TTS models with Pro TTS strictly FIRST:
 * gemini-2.5-pro-preview-tts > gemini-2.5-flash-preview-tts.
 */
export function rankProPriorityTtsModels(rawModels: RawGeminiModelInfo[]): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const item of rawModels) {
    if (!isTtsCapableModel(item)) continue;
    const id = normalizeModelId(item.name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    candidates.push(id);
  }

  const scoreTts = (id: string): number => {
    const lower = id.toLowerCase();
    if (lower === TTS_PRO_MODEL) return 2000;
    if (lower.includes('-pro') && lower.includes('tts')) return 1900 + parseGeminiMajorMinorVersion(lower);
    if (lower === TTS_FLASH_MODEL) return 1500;
    if (lower.includes('flash') && lower.includes('tts')) return 1400 + parseGeminiMajorMinorVersion(lower);
    return 1000;
  };

  return candidates.sort((a, b) => scoreTts(b) - scoreTts(a) || a.localeCompare(b));
}

/**
 * Extracts discovered Pro analysis models (version >= 2.5) ranked highest first.
 */
export function extractDiscoveredProAnalysisModels(discoveredAnalysisModels: string[]): string[] {
  const pro: string[] = [];
  const seen = new Set<string>();

  for (const raw of discoveredAnalysisModels) {
    const id = normalizeModelId(raw);
    if (!id) continue;
    const lower = id.toLowerCase();
    if (!lower.includes('-pro')) continue;
    if (lower.includes('tts') || lower.includes('vision') || lower.includes('exp')) continue;
    const ver = parseGeminiMajorMinorVersion(lower);
    if (ver < 205) continue; // Only 2.5 Pro or newer
    if (seen.has(id)) continue;
    seen.add(id);
    pro.push(id);
  }

  // Ensure known newest Pro versions appear ahead of older ones
  pro.sort((a, b) => {
    const idxA = ANALYSIS_PRO_CANDIDATES.indexOf(a);
    const idxB = ANALYSIS_PRO_CANDIDATES.indexOf(b);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return parseGeminiMajorMinorVersion(b) - parseGeminiMajorMinorVersion(a);
  });

  return pro;
}

// =============================================================================
// Per-Key 15-Minute Auto-Discovery Cache
// =============================================================================

const discoveryCacheMap = new Map<string, DiscoveredModelsCacheEntry>();

export function getCachedDiscoveredModelsForKey(
  keyId: string,
  nowMs = Date.now()
): DiscoveredModelsCacheEntry | null {
  const mem = discoveryCacheMap.get(keyId);
  if (mem && nowMs - mem.fetchedAtMs < MODEL_DISCOVERY_CACHE_TTL_MS) {
    return mem;
  }

  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(`${DISCOVERY_SESSION_KEY_PREFIX}${keyId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<DiscoveredModelsCacheEntry>;
        if (
          typeof parsed.fetchedAtMs === 'number' &&
          nowMs - parsed.fetchedAtMs < MODEL_DISCOVERY_CACHE_TTL_MS &&
          Array.isArray(parsed.analysisModels)
        ) {
          const entry: DiscoveredModelsCacheEntry = {
            keyId,
            analysisModels: parsed.analysisModels.filter(
              (m): m is string =>
                typeof m === 'string' && normalizeModelId(m).toLowerCase() !== 'gemini-3.5-flash-lite'
            ),
            ttsModels: Array.isArray(parsed.ttsModels)
              ? parsed.ttsModels.filter((m): m is string => typeof m === 'string')
              : [],
            fetchedAtMs: parsed.fetchedAtMs,
          };
          discoveryCacheMap.set(keyId, entry);
          return entry;
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  return null;
}

export function setCachedDiscoveredModelsForKey(
  keyId: string,
  analysisModels: string[],
  ttsModels: string[] = [],
  nowMs = Date.now()
): DiscoveredModelsCacheEntry {
  const entry: DiscoveredModelsCacheEntry = {
    keyId,
    analysisModels: Array.from(new Set(analysisModels.map(normalizeModelId).filter(Boolean))),
    ttsModels: Array.from(new Set(ttsModels.map(normalizeModelId).filter(Boolean))),
    fetchedAtMs: nowMs,
  };
  discoveryCacheMap.set(keyId, entry);
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(`${DISCOVERY_SESSION_KEY_PREFIX}${keyId}`, JSON.stringify(entry));
    } catch {
      // Ignore storage errors
    }
  }
  return entry;
}

export function clearDiscoveredModelsCache(keyId?: string): void {
  if (keyId) {
    discoveryCacheMap.delete(keyId);
    if (typeof window !== 'undefined') {
      try {
        window.sessionStorage.removeItem(`${DISCOVERY_SESSION_KEY_PREFIX}${keyId}`);
      } catch {
        // Ignore storage errors
      }
    }
    return;
  }
  discoveryCacheMap.clear();
  if (typeof window !== 'undefined') {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const k = window.sessionStorage.key(i);
        if (k && k.startsWith(DISCOVERY_SESSION_KEY_PREFIX)) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        window.sessionStorage.removeItem(k);
      }
    } catch {
      // Ignore storage errors
    }
  }
}

/**
 * Queries models supported by a specific API Key and caches the Pro-ranked result for 15 minutes.
 */
export async function discoverProPriorityModelsForKey(
  keyId: string,
  listRawModels: () => Promise<RawGeminiModelInfo[]>,
  nowMs = Date.now()
): Promise<DiscoveredModelsCacheEntry> {
  const cached = getCachedDiscoveredModelsForKey(keyId, nowMs);
  if (cached) return cached;

  try {
    const rawModels = await listRawModels();
    const analysisModels = rankProPriorityAnalysisModels(rawModels);
    const ttsModels = rankProPriorityTtsModels(rawModels);
    return setCachedDiscoveredModelsForKey(keyId, analysisModels, ttsModels, nowMs);
  } catch {
    // Graceful fallback: return static Pro-first defaults without poisoning the cache permanently
    return {
      keyId,
      analysisModels: [DEFAULT_ANALYSIS_PRO_MODEL, ANALYSIS_FLASH_MODEL, ANALYSIS_COMPAT_MODEL],
      ttsModels: [TTS_PRO_MODEL, TTS_FLASH_MODEL],
      fetchedAtMs: nowMs,
    };
  }
}

// =============================================================================
// Tiered Model Plan Builder
// =============================================================================

export function buildTieredModelPlan(
  kind: ModelTaskKind,
  mode: ModelPriorityMode = 'pro_first',
  options?: {
    preferredModel?: string;
    discoveredAnalysisModels?: string[];
    excludeModels?: string[];
  }
): ModelTierGroup[] {
  const excluded = new Set(
    (options?.excludeModels ?? []).map((m) => normalizeModelId(m).toLowerCase()).filter(Boolean)
  );
  const rawPreferredCandidate =
    options?.preferredModel && options.preferredModel !== 'auto'
      ? normalizeModelId(options.preferredModel)
      : '';
  const rawPreferred =
    rawPreferredCandidate.toLowerCase() === 'gemini-3.5-flash-lite' ? '' : rawPreferredCandidate;

  const dedupeFilter = (models: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const m of models) {
      const clean = normalizeModelId(m);
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (lower === 'gemini-3.5-flash-lite' || excluded.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      out.push(clean);
    }
    return out;
  };

  if (kind === 'tts') {
    const proModels = dedupeFilter([
      rawPreferred && classifyModelTier(rawPreferred) === 'pro' ? rawPreferred : '',
      TTS_PRO_MODEL,
    ]);
    const flashModels = dedupeFilter([
      rawPreferred && classifyModelTier(rawPreferred) !== 'pro' ? rawPreferred : '',
      TTS_FLASH_MODEL,
    ]);

    if (mode === 'pro_only') {
      return proModels.length > 0 ? [{ tier: 'pro', models: proModels }] : [];
    }

    if (mode === 'flash_first') {
      const plan: ModelTierGroup[] = [];
      if (flashModels.length > 0) plan.push({ tier: 'flash', models: flashModels });
      if (proModels.length > 0) plan.push({ tier: 'pro', models: proModels });
      return plan;
    }

    // pro_first (default): if user explicitly selected Flash TTS, still honor explicit override on Flash first,
    // otherwise strictly Pro TTS -> Flash TTS
    if (rawPreferred && rawPreferred === TTS_FLASH_MODEL) {
      const plan: ModelTierGroup[] = [];
      if (flashModels.length > 0) plan.push({ tier: 'flash', models: flashModels });
      if (proModels.length > 0) plan.push({ tier: 'pro', models: proModels });
      return plan;
    }

    const plan: ModelTierGroup[] = [];
    if (proModels.length > 0) plan.push({ tier: 'pro', models: proModels });
    if (flashModels.length > 0) plan.push({ tier: 'flash', models: flashModels });
    return plan;
  }

  // Group A: Multimodal Video/Audio Analysis & Khmer Translation
  const discoveredPros = extractDiscoveredProAnalysisModels(
    options?.discoveredAnalysisModels ?? []
  );

  // Put highest discovered Pro (e.g. gemini-3.1-pro-preview / gemini-3-pro-preview) at #1,
  // always ensuring gemini-2.5-pro is in Tier 1 Pro.
  const proModels = dedupeFilter([
    rawPreferred && classifyModelTier(rawPreferred) === 'pro' ? rawPreferred : '',
    ...discoveredPros,
    DEFAULT_ANALYSIS_PRO_MODEL,
  ]);
  const flashModels = dedupeFilter([
    rawPreferred && classifyModelTier(rawPreferred) === 'flash' ? rawPreferred : '',
    ANALYSIS_FLASH_MODEL,
  ]);
  const compatModels = dedupeFilter([
    rawPreferred && classifyModelTier(rawPreferred) === 'compat' ? rawPreferred : '',
    ANALYSIS_COMPAT_MODEL,
  ]);

  if (mode === 'pro_only') {
    return proModels.length > 0 ? [{ tier: 'pro', models: proModels }] : [];
  }

  if (mode === 'flash_first') {
    const plan: ModelTierGroup[] = [];
    if (flashModels.length > 0) plan.push({ tier: 'flash', models: flashModels });
    if (compatModels.length > 0) plan.push({ tier: 'compat', models: compatModels });
    if (proModels.length > 0) plan.push({ tier: 'pro', models: proModels });
    return plan;
  }

  // pro_first (default)
  // If user explicitly picked a non-Pro model in the Step 1 dropdown (e.g. gemini-2.5-flash), honor it first,
  // otherwise strictly Pro -> Flash -> Compat.
  if (rawPreferred && classifyModelTier(rawPreferred) === 'flash') {
    const plan: ModelTierGroup[] = [];
    if (flashModels.length > 0) plan.push({ tier: 'flash', models: flashModels });
    if (proModels.length > 0) plan.push({ tier: 'pro', models: proModels });
    if (compatModels.length > 0) plan.push({ tier: 'compat', models: compatModels });
    return plan;
  }

  const plan: ModelTierGroup[] = [];
  if (proModels.length > 0) plan.push({ tier: 'pro', models: proModels });
  if (flashModels.length > 0) plan.push({ tier: 'flash', models: flashModels });
  if (compatModels.length > 0) plan.push({ tier: 'compat', models: compatModels });
  return plan;
}

// =============================================================================
// Per-(Key + Model) Composite Quota & Cooldown Tracking
// =============================================================================

const keyModelQuotaStore = new Map<string, KeyModelQuotaEntry>();
const quotaListeners = new Set<() => void>();
let quotaStoreVersion = 0;

function notifyQuotaListeners(): void {
  quotaStoreVersion += 1;
  for (const listener of quotaListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeKeyModelQuotas(listener: () => void): () => void {
  quotaListeners.add(listener);
  return () => {
    quotaListeners.delete(listener);
  };
}

export function getKeyModelQuotaVersion(): number {
  return quotaStoreVersion;
}

export function makeKeyModelPairId(keyId: string, modelName: string): string {
  const cleanModel = normalizeModelId(modelName).toLowerCase() || modelName.trim().toLowerCase();
  return `${keyId}::${cleanModel}`;
}

/**
 * Determines cooldown duration for a 429 error:
 * - 15 minutes (900s) when Gemini reports daily / per-day / RPD quota exhaustion
 * - Explicit retryAfterSec if provided by Gemini (clamped 15s..3600s)
 * - 65 seconds default for standard RPM/TPM rate limits
 */
export function classifyCooldownSeconds(
  errorMessage: string | undefined,
  retryAfterSec?: number
): number {
  const msg = errorMessage ?? '';
  const isDailyQuota =
    /per[\s_-]*day|daily[\s_-]*quota|requests[\s_-]*per[\s_-]*day|\brpd\b|day[\s_-]*limit|hạn mức ngày|quota.*day/i.test(
      msg
    );
  if (isDailyQuota) {
    if (typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > DAILY_COOLDOWN_SEC) {
      return Math.min(3600, Math.round(retryAfterSec));
    }
    return DAILY_COOLDOWN_SEC;
  }

  if (typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.max(15, Math.min(3600, Math.round(retryAfterSec)));
  }

  return RPM_COOLDOWN_SEC;
}

/**
 * Returns true if the error indicates the API Key ITSELF is invalid/revoked/blocked across ALL models.
 */
export function isAccountInvalidKeyError(err: {
  status?: number;
  isInvalidKey?: boolean;
  message?: string;
  detail?: string;
  rawError?: string;
}): boolean {
  const status = err.status ?? 0;
  const combined = `${err.message ?? ''} ${err.detail ?? ''} ${err.rawError ?? ''}`;

  if (status === 401) return true;
  if (
    /API_KEY_INVALID|API key not valid|API_KEY_SERVICE_BLOCKED|CONSUMER_INVALID|API key expired|invalid api key|key has been revoked|key đã bị thu hồi|API Key không hợp lệ/i.test(
      combined
    )
  ) {
    return true;
  }
  if (err.isInvalidKey && status !== 403 && status !== 404) {
    return true;
  }
  // If status === 403 and NOT model-specific, treat as account invalid only if flagged invalid and doesn't mention model access
  if (status === 403) {
    const mentionsModel =
      /model|gemini-|pro-preview|permission.*model|not supported|not available|billing|tier|allowlist|access to/i.test(
        combined
      );
    if (!mentionsModel && err.isInvalidKey) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when a 404 or model-scoped 403 means ONLY `${keyId}::${model}` is unsupported/inaccessible
 * (the key itself remains valid for other models such as Flash).
 */
export function isModelSpecificUnavailableError(err: {
  status?: number;
  isInvalidKey?: boolean;
  isRateLimit?: boolean;
  message?: string;
  detail?: string;
  rawError?: string;
}): boolean {
  if (err.isRateLimit || err.status === 429) return false;
  if (isAccountInvalidKeyError(err)) return false;

  if (err.status === 404 || isModelNotFoundError(err)) {
    return true;
  }
  if (err.status === 403) {
    return true;
  }
  const combined = `${err.message ?? ''} ${err.detail ?? ''} ${err.rawError ?? ''}`;
  if (
    /not found for API version|is not supported for generateContent|model .* not available|does not have access to model|permission denied.*model/i.test(
      combined
    )
  ) {
    return true;
  }
  return false;
}

export function markKeyModelCooldown(
  keyId: string,
  modelName: string,
  durationSec: number,
  nowMs = Date.now(),
  reason?: string
): KeyModelQuotaEntry {
  const cleanModel = normalizeModelId(modelName) || modelName.trim();
  const pairId = makeKeyModelPairId(keyId, cleanModel);
  const safeSec = Math.max(5, Math.round(durationSec));
  const entry: KeyModelQuotaEntry = {
    keyId,
    model: cleanModel,
    status: 'cooldown',
    cooldownUntil: nowMs + safeSec * 1000,
    updatedAt: nowMs,
    reason,
  };
  keyModelQuotaStore.set(pairId, entry);
  notifyQuotaListeners();
  return entry;
}

export function markKeyModelUnavailable(
  keyId: string,
  modelName: string,
  nowMs = Date.now(),
  reason?: string
): KeyModelQuotaEntry {
  const cleanModel = normalizeModelId(modelName) || modelName.trim();
  const pairId = makeKeyModelPairId(keyId, cleanModel);
  const entry: KeyModelQuotaEntry = {
    keyId,
    model: cleanModel,
    status: 'unavailable',
    cooldownUntil: nowMs + MODEL_UNAVAILABLE_TTL_MS,
    updatedAt: nowMs,
    reason,
  };
  keyModelQuotaStore.set(pairId, entry);
  notifyQuotaListeners();
  return entry;
}

export function markKeyModelReady(keyId: string, modelName: string): void {
  const pairId = makeKeyModelPairId(keyId, modelName);
  if (keyModelQuotaStore.has(pairId)) {
    keyModelQuotaStore.delete(pairId);
    notifyQuotaListeners();
  }
}

export function getKeyModelQuotaStatus(
  keyId: string,
  modelName: string,
  nowMs = Date.now()
): { status: KeyModelQuotaStatus; cooldownUntil?: number; remainingMs: number; reason?: string } {
  const pairId = makeKeyModelPairId(keyId, modelName);
  const entry = keyModelQuotaStore.get(pairId);
  if (!entry) {
    return { status: 'ready', remainingMs: 0 };
  }
  if (entry.cooldownUntil && nowMs >= entry.cooldownUntil) {
    keyModelQuotaStore.delete(pairId);
    return { status: 'ready', remainingMs: 0 };
  }
  const remainingMs = entry.cooldownUntil ? Math.max(0, entry.cooldownUntil - nowMs) : 0;
  return {
    status: entry.status,
    cooldownUntil: entry.cooldownUntil,
    remainingMs,
    reason: entry.reason,
  };
}

export function isKeyModelAvailable(
  keyId: string,
  modelName: string,
  nowMs = Date.now()
): boolean {
  return getKeyModelQuotaStatus(keyId, modelName, nowMs).status === 'ready';
}

export function clearKeyModelQuotasForKey(keyId: string): void {
  let changed = false;
  const prefix = `${keyId}::`;
  for (const key of Array.from(keyModelQuotaStore.keys())) {
    if (key.startsWith(prefix)) {
      keyModelQuotaStore.delete(key);
      changed = true;
    }
  }
  if (changed) notifyQuotaListeners();
}

export function clearAllKeyModelQuotas(): void {
  if (keyModelQuotaStore.size > 0) {
    keyModelQuotaStore.clear();
    notifyQuotaListeners();
  }
}

/**
 * Returns the shortest remaining cooldown (in ms) across all given keys & tier models.
 * Ignores permanently unavailable (404) pairs unless no cooldown pairs exist.
 */
export function getEarliestTierRecoveryMs(
  keyIds: string[],
  tierModels: string[],
  nowMs = Date.now()
): number | null {
  let minCooldownMs: number | null = null;
  let minUnavailableMs: number | null = null;

  for (const keyId of keyIds) {
    for (const model of tierModels) {
      const st = getKeyModelQuotaStatus(keyId, model, nowMs);
      if (st.status === 'cooldown' && st.remainingMs > 0) {
        if (minCooldownMs === null || st.remainingMs < minCooldownMs) {
          minCooldownMs = st.remainingMs;
        }
      } else if (st.status === 'unavailable' && st.remainingMs > 0) {
        if (minUnavailableMs === null || st.remainingMs < minUnavailableMs) {
          minUnavailableMs = st.remainingMs;
        }
      }
    }
  }

  return minCooldownMs ?? minUnavailableMs;
}

const PRO_TRACKED_MODELS = [
  DEFAULT_ANALYSIS_PRO_MODEL,
  TTS_PRO_MODEL,
  'gemini-3.1-pro-preview',
  'gemini-3-pro-preview',
];
const FLASH_TRACKED_MODELS = [ANALYSIS_FLASH_MODEL, TTS_FLASH_MODEL];

/**
 * Computes the live Pro or Flash badge status shown next to each API Key in the Key Manager UI.
 */
export function getKeyTierBadgeStatus(
  keyId: string,
  tier: 'pro' | 'flash',
  globalStatus: KeyPoolStatus,
  globalCooldownUntil?: number,
  nowMs = Date.now()
): KeyTierBadgeStatus {
  if (globalStatus === 'invalid') {
    return {
      state: 'invalid',
      remainingMs: 0,
      label: 'Lỗi Key',
    };
  }

  const trackedModels = tier === 'pro' ? PRO_TRACKED_MODELS : FLASH_TRACKED_MODELS;

  // Check if any tracked model in this tier is currently in cooldown or unavailable
  let maxCooldownMs = 0;
  let cooldownReason: string | undefined;
  let unavailableCount = 0;
  let unavailableMs = 0;
  let unavailableReason: string | undefined;

  for (const model of trackedModels) {
    const st = getKeyModelQuotaStatus(keyId, model, nowMs);
    if (st.status === 'cooldown' && st.remainingMs > 0) {
      if (st.remainingMs > maxCooldownMs) {
        maxCooldownMs = st.remainingMs;
        cooldownReason = st.reason;
      }
    } else if (st.status === 'unavailable' && st.remainingMs > 0) {
      unavailableCount += 1;
      if (st.remainingMs > unavailableMs) {
        unavailableMs = st.remainingMs;
        unavailableReason = st.reason;
      }
    }
  }

  if (maxCooldownMs > 0) {
    return {
      state: 'cooldown',
      remainingMs: maxCooldownMs,
      label: tier === 'pro' ? 'Hết hạn mức Pro' : 'Hết hạn mức Flash',
      reason: cooldownReason,
    };
  }

  // Also check primary default model unavailability (e.g., gemini-2.5-pro marked 404/403)
  const primaryModel = tier === 'pro' ? DEFAULT_ANALYSIS_PRO_MODEL : ANALYSIS_FLASH_MODEL;
  const primaryStatus = getKeyModelQuotaStatus(keyId, primaryModel, nowMs);
  if (primaryStatus.status === 'unavailable' && primaryStatus.remainingMs > 0) {
    return {
      state: 'unavailable',
      remainingMs: primaryStatus.remainingMs,
      label: tier === 'pro' ? 'Không hỗ trợ Pro' : 'Không hỗ trợ Flash',
      reason: primaryStatus.reason,
    };
  }

  if (unavailableCount >= 2 && unavailableMs > 0) {
    return {
      state: 'unavailable',
      remainingMs: unavailableMs,
      label: tier === 'pro' ? 'Không hỗ trợ Pro' : 'Không hỗ trợ Flash',
      reason: unavailableReason,
    };
  }

  // Fallback to legacy global cooldown if set externally (e.g. via Test Key 429)
  if (globalStatus === 'cooldown' && globalCooldownUntil && nowMs < globalCooldownUntil) {
    return {
      state: 'cooldown',
      remainingMs: Math.max(0, globalCooldownUntil - nowMs),
      label: 'Đang tạm nghỉ',
    };
  }

  return {
    state: 'ready',
    remainingMs: 0,
    label: 'Sẵn sàng',
  };
}
