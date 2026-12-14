import {
  extractSuggestedReplacementModel,
  isModelNotFoundError,
  isPreviewOrExperimentalModel,
  isRetiredDefaultModel,
  normalizeModelId,
  parseGeminiVersionScore,
  selectRankedTtsModels,
  type RawGeminiModelInfo,
} from './modelSelector.ts';
import type { KeyPoolStatus, ModelPriorityMode } from '../types';

export { extractSuggestedReplacementModel };

export type ModelTier = 'pro' | 'flash' | 'compat';
export type ModelTaskKind = 'analysis' | 'tts';
export type ModelTaskPurpose =
  | 'transcribe_diarize'
  | 'translate_khmer'
  | 'analyze_short_combined'
  | 'tts_main'
  | 'tts_short'
  | 'general_analysis';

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
// Model Hierarchy Constants (Live Discovery First + Gemini 3.0 Flash Fallback)
// =============================================================================

/** Fallback Pro candidates ONLY when explicitly needed in pro_only mode without discovery */
export const ANALYSIS_PRO_CANDIDATES: readonly string[] = [
  'gemini-3.1-pro-preview',
  'gemini-2.5-pro',
];

/** Default primary fallback model when models.list() is unavailable (NEVER hardcodes gemini-2.5-pro first) */
export const ANALYSIS_FLASH_MODEL = 'gemini-3.0-flash';
export const ANALYSIS_SECONDARY_FLASH_MODEL = 'gemini-2.5-flash';
export const DEFAULT_ANALYSIS_PRO_MODEL = 'gemini-3.0-flash';
export const ANALYSIS_COMPAT_MODEL = 'gemini-2.5-flash';

/** Group B (TTS Voice Generation) Pro-First Fallback Hierarchy */
export const TTS_PRO_MODEL = 'gemini-2.5-pro-preview-tts';
export const TTS_FLASH_MODEL = 'gemini-2.5-flash-preview-tts';

/** Cache & Cooldown Durations */
export const MODEL_DISCOVERY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours per API Key hash in localStorage
export const RPM_COOLDOWN_SEC = 65; // Standard RPM/TPM 429 cooldown
export const DAILY_COOLDOWN_SEC = 15 * 60; // 15 minutes for daily/RPD quota exhaustion
export const MODEL_UNAVAILABLE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (permanent for session/cache until Refresh Model)
export const SHORT_TTS_WORD_THRESHOLD = 4; // <= 4 words uses fast Flash TTS in smart_auto mode

export const MODEL_PRIORITY_STORAGE_KEY = 'khmer_studio_model_priority_mode_v2';
const LEGACY_MODEL_PRIORITY_STORAGE_KEY = 'khmer_studio_model_priority_mode_v1';

/** New v3 model discovery cache prefix — purges all legacy caches immediately on startup */
export const DISCOVERY_STORAGE_KEY_PREFIX = 'model_discovery_v3_';
const UNAVAILABLE_STORAGE_KEY_PREFIX = 'model_discovery_v3_unavail_';
const LEGACY_DISCOVERY_STORAGE_PREFIXES = [
  'khmer_studio_model_list_24h_v1_',
  'khmer_studio_model_list_24h_v2_',
  'khmer_studio_model_list_24h_v3_',
  'khmer_studio_models_cache_v1_',
  'khmer_studio_models_cache_v2_',
  'model_discovery_v1_',
  'model_discovery_v2_',
] as const;

export const MODEL_PRIORITY_MODE_OPTIONS: ReadonlyArray<{
  id: ModelPriorityMode;
  title: string;
  badge: string;
  description: string;
}> = [
  {
    id: 'smart_auto',
    title: 'Tự động thông minh (Model sống từ API Key — Khuyên dùng)',
    badge: 'Thông minh',
    description:
      'Tự dò model sống từ từng API Key: ưu tiên gemini-3.0-flash / Flash 3.* để nghe âm thanh & video ≤60s, ưu tiên Pro 3.* (hoặc hạ ngay về Flash 3.0) để dịch khẩu ngữ Khmer; TTS tự nhận diện model *-tts mới nhất.',
  },
  {
    id: 'pro_only',
    title: 'Khóa cứng dòng Pro (Chất lượng tối đa)',
    badge: 'Chỉ Pro',
    description:
      'Ưu tiên tuyệt đối các model dòng Pro khả dụng trên API Key & Pro TTS; khi mọi Key hết hạn mức Pro sẽ tạm dừng và hiển thị thời gian chờ hồi phục ngắn nhất.',
  },
  {
    id: 'flash_first',
    title: 'Siêu tốc Flash (Ưu tiên tốc độ & Quota)',
    badge: 'Siêu tốc',
    description:
      'Chạy thẳng nhóm Flash cao nhất (gemini-3.0-flash / 3.*-flash) & Flash TTS xoay vòng qua tất cả API Key để tối ưu tốc độ phản hồi và tiết kiệm hạn mức.',
  },
];

/**
 * Retained for API compatibility: no longer blocks `gemini-3.*` or `preview` models.
 */
export function isBlockedExperimentalAnalysisModel(_modelName: string | undefined): boolean {
  return false;
}

/**
 * Removes ALL legacy model-discovery cache keys from localStorage and sessionStorage
 * immediately at startup so stale blocked/retired model lists are wiped cleanly.
 */
export function purgeLegacyModelDiscoveryCaches(): number {
  if (typeof window === 'undefined') return 0;
  let removed = 0;
  const purgeStore = (store: Storage | undefined) => {
    if (!store) return;
    try {
      const toDelete: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && LEGACY_DISCOVERY_STORAGE_PREFIXES.some((prefix) => k.startsWith(prefix))) {
          toDelete.push(k);
        }
      }
      for (const k of toDelete) {
        store.removeItem(k);
        removed += 1;
      }
    } catch {
      // Ignore restricted storage errors
    }
  };
  purgeStore(window.localStorage);
  purgeStore(window.sessionStorage);
  return removed;
}

// Automatically purge all legacy model discovery caches on startup
purgeLegacyModelDiscoveryCaches();

// =============================================================================
// Mode Persistence, Thinking Config Guard & Short TTS Classifier
// =============================================================================

export function isValidModelPriorityMode(value: unknown): value is ModelPriorityMode {
  return (
    value === 'smart_auto' ||
    value === 'pro_first' ||
    value === 'pro_only' ||
    value === 'flash_first'
  );
}

export function loadModelPriorityMode(): ModelPriorityMode {
  if (typeof window === 'undefined') return 'smart_auto';
  try {
    const raw = window.localStorage.getItem(MODEL_PRIORITY_STORAGE_KEY);
    if (isValidModelPriorityMode(raw)) {
      return raw === 'pro_first' ? 'smart_auto' : raw;
    }
    const legacy = window.localStorage.getItem(LEGACY_MODEL_PRIORITY_STORAGE_KEY);
    if (legacy === 'pro_only' || legacy === 'flash_first') {
      return legacy;
    }
  } catch {
    // Ignore storage errors
  }
  return 'smart_auto';
}

export function saveModelPriorityMode(mode: ModelPriorityMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MODEL_PRIORITY_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Deterministic lightweight hash for API key / keyId cache partitioning (never stores raw API key in localStorage key names).
 */
export function hashKeyIdentifierForCache(keyOrId: string): string {
  const input = (keyOrId || 'default').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(36)}_${h2.toString(36)}`;
}

/**
 * Counts words accurately for both Khmer (which often omits spaces between words) and Latin scripts.
 * Uses `Intl.Segmenter('km', { granularity: 'word' })` when available with clean heuristic fallback.
 */
export function countTtsWords(text: string): number {
  const cleaned = (text || '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 0;

  try {
    const SegCtor = (Intl as unknown as {
      Segmenter?: new (
        locale: string,
        options: { granularity: 'word' }
      ) => { segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }> };
    }).Segmenter;
    if (typeof SegCtor === 'function') {
      const segmenter = new SegCtor('km', { granularity: 'word' });
      let count = 0;
      for (const seg of segmenter.segment(cleaned)) {
        if (seg.isWordLike && seg.segment.trim().length > 0) {
          count += 1;
        }
      }
      if (count > 0) return count;
    }
  } catch {
    // Fall through to heuristic below
  }

  const spaceTokens = cleaned.split(/\s+/).filter(Boolean);
  const hasKhmer = /[\u1780-\u17FF]/.test(cleaned);
  if (hasKhmer && spaceTokens.length <= 2) {
    const khmerChars = cleaned.replace(/[^a-zA-Z0-9\u1780-\u17FF]/g, '').length;
    return Math.max(spaceTokens.length, Math.ceil(khmerChars / 5));
  }
  return spaceTokens.length;
}

/**
 * Returns true when a TTS line is a very short exclamation/reaction (<= 4 words),
 * allowing Smart Auto to route directly to fast Flash TTS to save Pro TTS quota.
 */
export function isShortTtsExclamation(text: string): boolean {
  const words = countTtsWords(text);
  return words > 0 && words <= SHORT_TTS_WORD_THRESHOLD;
}

/**
 * HTTP 400-safe `thinkingConfig` builder:
 * - NEVER passes `thinkingConfig` (`thinkingBudget`) on `gemini-3.*`, `gemini-4.*`, any `Pro` model, or any `*-tts` model.
 * - ONLY returns `{ thinkingBudget: 0 }` on `gemini-2.5-flash` for audio hearing/diarization/short-combined passes.
 */
export function buildSafeThinkingConfig(
  modelName: string,
  purpose?: ModelTaskPurpose
): { thinkingBudget: number } | undefined {
  const lower = normalizeModelId(modelName).toLowerCase();
  if (!lower) return undefined;

  // Strict guard: NEVER attach thinkingConfig to gemini-3.*, gemini-4.*, TTS, or Pro models
  if (
    lower.includes('tts') ||
    lower.startsWith('gemini-3') ||
    lower.startsWith('gemini-4') ||
    lower.includes('-pro') ||
    lower.endsWith('pro') ||
    !lower.startsWith('gemini-2.5-')
  ) {
    return undefined;
  }

  if (lower.includes('flash')) {
    if (purpose === 'translate_khmer') {
      return undefined;
    }
    return { thinkingBudget: 0 };
  }

  return undefined;
}

// =============================================================================
// Tier Classification & Live Model Discovery Scoring (3.5 > 3.1 > 3.0 > 2.5)
// =============================================================================

export function classifyModelTier(modelName: string): ModelTier {
  const lower = normalizeModelId(modelName).toLowerCase();
  if (!lower) return 'flash';
  if (lower.includes('-pro') || lower.endsWith('pro') || lower.includes('pro-')) {
    return 'pro';
  }
  if (lower.startsWith('gemini-2.0-')) {
    return 'compat';
  }
  return 'flash';
}

function isAnalysisCapableModel(raw: RawGeminiModelInfo): boolean {
  const id = normalizeModelId(raw.name);
  if (!id) return false;
  const lower = id.toLowerCase();
  if (!lower.startsWith('gemini-')) return false;
  if (isRetiredDefaultModel(lower)) return false;
  if (
    lower.includes('tts') ||
    lower.includes('embedding') ||
    lower.includes('embed') ||
    lower.includes('aqa') ||
    lower.includes('imagen') ||
    lower.includes('veo') ||
    lower.includes('robotics') ||
    lower.includes('live') ||
    lower.includes('native-audio') ||
    lower.includes('audio-only') ||
    lower.includes('computer-use') ||
    lower.includes('deep-research') ||
    lower.includes('image-generation') ||
    /-image\b/.test(lower) ||
    lower.includes('lyria') ||
    lower.includes('transcribe') ||
    lower.includes('nano-banana') ||
    lower.includes('omni') ||
    lower.includes('decision') ||
    lower.includes('genie')
  ) {
    return false;
  }
  const actions = raw.supportedActions ?? raw.supportedGenerationMethods;
  if (Array.isArray(actions) && actions.length > 0) {
    return actions.some((a) => a.toLowerCase().includes('generatecontent'));
  }
  return true;
}

/**
 * Scores a live analysis model within its family (Flash or Pro):
 * Highest version first (`3.5` > `3.1` > `3.0` > `2.5`), stable ahead of `preview` at the same version.
 */
function scoreWithinTier(id: string, preferFlash30 = false): number {
  const lower = id.toLowerCase();
  const ver = parseGeminiVersionScore(lower); // e.g. 3.5 -> 350, 3.1 -> 310, 3.0 -> 300, 2.5 -> 250
  let score = ver * 100;

  // Stable ranks ahead of preview/experimental at the same version level
  if (!isPreviewOrExperimentalModel(lower)) {
    score += 50;
  } else if (/-exp\b|experimental/i.test(lower)) {
    score -= 25;
  }

  // Prefer standard flash over flash-lite at the same version
  if (lower.includes('flash-lite')) {
    score -= 35;
  }

  // Slight preference for canonical gemini-3.0-flash over dated snapshots at 3.0
  if (preferFlash30 && lower === 'gemini-3.0-flash') {
    score += 20;
  }

  if (/-00\d$/.test(lower)) score -= 12;
  if (/-\d{2}-\d{2}$/.test(lower) || /-\d{4}$/.test(lower)) score -= 15;
  if (lower.includes('-latest')) score += 5;

  return score;
}

/**
 * Ranks ALL live analysis models returned by `ai.models.list()`:
 * Highest version first (`3.5` > `3.1` > `3.0` > `2.5`), stable ahead of `preview` at the same version.
 */
export function rankProPriorityAnalysisModels(rawModels: RawGeminiModelInfo[]): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const item of rawModels) {
    if (!isAnalysisCapableModel(item)) continue;
    const id = normalizeModelId(item.name);
    if (!id) continue;
    const lower = id.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    candidates.push(id);
  }

  return candidates.sort((a, b) => {
    const scoreDiff = scoreWithinTier(b, true) - scoreWithinTier(a, true);
    if (scoreDiff !== 0) return scoreDiff;
    return a.localeCompare(b);
  });
}

/**
 * Ranks ALL live TTS models returned by `ai.models.list()` (Pro TTS first, then Flash TTS, highest version first).
 */
export function rankProPriorityTtsModels(rawModels: RawGeminiModelInfo[]): string[] {
  return selectRankedTtsModels(rawModels);
}

/**
 * Extracts live Pro analysis models sorted highest version first (`3.5 > 3.1 > 3.0 > 2.5`),
 * stable before preview at the same version.
 */
export function extractDiscoveredProAnalysisModels(discoveredAnalysisModels: string[]): string[] {
  const pro: string[] = [];
  const seen = new Set<string>();

  for (const raw of discoveredAnalysisModels) {
    const id = normalizeModelId(raw);
    if (!id) continue;
    const lower = id.toLowerCase();
    if (isRetiredDefaultModel(lower) || lower.includes('tts')) continue;
    if (classifyModelTier(lower) !== 'pro') continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    pro.push(id);
  }

  return pro.sort((a, b) => scoreWithinTier(b) - scoreWithinTier(a) || a.localeCompare(b));
}

/**
 * Extracts live multimodal Flash analysis models sorted highest version first (`3.5 > 3.1 > 3.0 > 2.5`),
 * stable before preview at the same version, prioritizing `gemini-3.0-flash` / `gemini-3.*-flash`.
 */
export function extractDiscoveredFlashAnalysisModels(discoveredAnalysisModels: string[]): string[] {
  const flash: string[] = [];
  const seen = new Set<string>();

  for (const raw of discoveredAnalysisModels) {
    const id = normalizeModelId(raw);
    if (!id) continue;
    const lower = id.toLowerCase();
    if (isRetiredDefaultModel(lower) || lower.includes('tts')) continue;
    if (classifyModelTier(lower) === 'pro') continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    flash.push(id);
  }

  return flash.sort(
    (a, b) => scoreWithinTier(b, true) - scoreWithinTier(a, true) || a.localeCompare(b)
  );
}

/**
 * Groups a flat list of discovered live models into the 3 operational buckets:
 * Flash multimodal, Pro text/translation, and TTS.
 */
export function groupLiveDiscoveredModels(rawModels: RawGeminiModelInfo[]): {
  flashModels: string[];
  proModels: string[];
  ttsModels: string[];
  allAnalysisModels: string[];
} {
  const allAnalysisModels = rankProPriorityAnalysisModels(rawModels);
  const flashModels = extractDiscoveredFlashAnalysisModels(allAnalysisModels);
  const proModels = extractDiscoveredProAnalysisModels(allAnalysisModels);
  const ttsModels = rankProPriorityTtsModels(rawModels);
  return {
    flashModels,
    proModels,
    ttsModels,
    allAnalysisModels,
  };
}

// =============================================================================
// Per-Key 24-Hour Auto-Discovery Cache (`model_discovery_v3_<hash>` in localStorage + RAM)
// =============================================================================

const discoveryCacheMap = new Map<string, DiscoveredModelsCacheEntry>();

function getDiscoveryStorageKey(keyId: string): string {
  return `${DISCOVERY_STORAGE_KEY_PREFIX}${hashKeyIdentifierForCache(keyId)}`;
}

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
      const storageKey = getDiscoveryStorageKey(keyId);
      const raw = window.localStorage.getItem(storageKey);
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
              (m): m is string => typeof m === 'string' && !isRetiredDefaultModel(m)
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
    analysisModels: Array.from(
      new Set(
        analysisModels
          .map(normalizeModelId)
          .filter((m) => Boolean(m) && !isRetiredDefaultModel(m))
      )
    ),
    ttsModels: Array.from(new Set(ttsModels.map(normalizeModelId).filter(Boolean))),
    fetchedAtMs: nowMs,
  };
  discoveryCacheMap.set(keyId, entry);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(getDiscoveryStorageKey(keyId), JSON.stringify(entry));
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
        window.localStorage.removeItem(getDiscoveryStorageKey(keyId));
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
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith(DISCOVERY_STORAGE_KEY_PREFIX)) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        window.localStorage.removeItem(k);
      }
    } catch {
      // Ignore storage errors
    }
  }
}

/**
 * Queries live models supported by a specific API Key via `ai.models.list()` and caches
 * the ranked result for 24 hours in `localStorage` (`model_discovery_v3_<hash>`).
 * On transient network failure, falls back cleanly starting with `gemini-3.0-flash` (never hardcodes `gemini-2.5-pro`).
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
    // Graceful fallback starting with gemini-3.0-flash (does NOT poison 24h cache)
    return {
      keyId,
      analysisModels: [ANALYSIS_FLASH_MODEL, ANALYSIS_SECONDARY_FLASH_MODEL],
      ttsModels: [TTS_PRO_MODEL, TTS_FLASH_MODEL],
      fetchedAtMs: nowMs,
    };
  }
}

// =============================================================================
// Tiered Model Plan Builder (Driven by Live Models from ai.models.list())
// =============================================================================

export function buildTieredModelPlan(
  kind: ModelTaskKind,
  mode: ModelPriorityMode = 'smart_auto',
  options?: {
    preferredModel?: string;
    discoveredAnalysisModels?: string[];
    discoveredTtsModels?: string[];
    excludeModels?: string[];
    purpose?: ModelTaskPurpose;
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
    kind === 'analysis' && isRetiredDefaultModel(rawPreferredCandidate)
      ? ''
      : rawPreferredCandidate;
  const purpose = options?.purpose;

  const dedupeFilter = (models: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const m of models) {
      const clean = normalizeModelId(m);
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (kind === 'analysis' && isRetiredDefaultModel(lower)) continue;
      if (excluded.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      out.push(clean);
    }
    return out;
  };

  if (kind === 'tts') {
    const liveTts = (options?.discoveredTtsModels ?? [])
      .map(normalizeModelId)
      .filter((m) => Boolean(m) && m.toLowerCase().includes('tts'));
    const liveProTts = liveTts.filter((m) => classifyModelTier(m) === 'pro');
    const liveFlashTts = liveTts.filter((m) => classifyModelTier(m) !== 'pro');

    const proModels = dedupeFilter([
      rawPreferred && classifyModelTier(rawPreferred) === 'pro' ? rawPreferred : '',
      ...liveProTts,
      ...(liveTts.length === 0 || mode === 'pro_only' ? [TTS_PRO_MODEL] : []),
    ]);
    const flashModels = dedupeFilter([
      rawPreferred && classifyModelTier(rawPreferred) !== 'pro' ? rawPreferred : '',
      ...liveFlashTts,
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

    if (
      (mode === 'smart_auto' && purpose === 'tts_short' && !rawPreferred) ||
      (rawPreferred && classifyModelTier(rawPreferred) !== 'pro')
    ) {
      const plan: ModelTierGroup[] = [];
      if (flashModels.length > 0) plan.push({ tier: 'flash', models: flashModels });
      if (proModels.length > 0) plan.push({ tier: 'pro', models: proModels });
      return plan;
    }

    // Default (smart_auto main lines & pro_first): Pro TTS across all keys first -> Flash TTS
    const plan: ModelTierGroup[] = [];
    if (proModels.length > 0) plan.push({ tier: 'pro', models: proModels });
    if (flashModels.length > 0) plan.push({ tier: 'flash', models: flashModels });
    return plan;
  }

  // Group A: Multimodal Video/Audio Analysis & Khmer Translation
  // Driven directly by live models returned by ai.models.list() for the active keys
  const discovered = options?.discoveredAnalysisModels ?? [];
  const hasLiveDiscovery = discovered.length > 0;

  const livePro = extractDiscoveredProAnalysisModels(discovered);
  const liveFlash = extractDiscoveredFlashAnalysisModels(discovered);

  // Pro group: live Pro models (3.5 > 3.1 > 3.0 > 2.5); if none live, NEVER force hardcoded gemini-2.5-pro unless in pro_only
  const proModels = dedupeFilter([
    rawPreferred && classifyModelTier(rawPreferred) === 'pro' ? rawPreferred : '',
    ...livePro,
    ...(mode === 'pro_only' && livePro.length === 0 ? [...ANALYSIS_PRO_CANDIDATES] : []),
  ]);

  // Flash group: live Flash models (3.0-flash / 3.*-flash first, then 2.5-flash only if open on Key);
  // fallback starts with gemini-3.0-flash when discovery failed or returned no Flash models
  const flashModels = dedupeFilter([
    rawPreferred && classifyModelTier(rawPreferred) !== 'pro' ? rawPreferred : '',
    ...liveFlash,
    ...(hasLiveDiscovery && liveFlash.length > 0
      ? [ANALYSIS_FLASH_MODEL]
      : [ANALYSIS_FLASH_MODEL, ANALYSIS_SECONDARY_FLASH_MODEL]),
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

  // Smart Auto purpose-based routing:
  // - transcribe_diarize / analyze_short_combined -> Flash (gemini-3.0-flash / live 3.* Flash) first
  // - translate_khmer / general_analysis -> live Pro (3.* Pro) first across all keys, dropping silently to gemini-3.0-flash
  if (mode === 'smart_auto' && !rawPreferred) {
    if (purpose === 'transcribe_diarize' || purpose === 'analyze_short_combined') {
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

  // Explicit user model override or pro_first mode
  if (rawPreferred && classifyModelTier(rawPreferred) !== 'pro') {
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

// =============================================================================
// Per-(Key + Model) Composite Quota, Cooldown & Permanent 404 Tracking
// =============================================================================

const keyModelQuotaStore = new Map<string, KeyModelQuotaEntry>();
const quotaListeners = new Set<() => void>();
let quotaStoreVersion = 0;

function getUnavailableStorageKey(pairId: string): string {
  return `${UNAVAILABLE_STORAGE_KEY_PREFIX}${hashKeyIdentifierForCache(pairId)}`;
}

function persistUnavailableEntry(pairId: string, entry: KeyModelQuotaEntry): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(getUnavailableStorageKey(pairId), JSON.stringify(entry));
  } catch {
    // Ignore storage quota errors
  }
}

function readPersistedUnavailableEntry(pairId: string): KeyModelQuotaEntry | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(getUnavailableStorageKey(pairId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<KeyModelQuotaEntry>;
    if (
      parsed.status === 'unavailable' &&
      typeof parsed.updatedAt === 'number' &&
      typeof parsed.keyId === 'string' &&
      typeof parsed.model === 'string'
    ) {
      return parsed as KeyModelQuotaEntry;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function removePersistedUnavailableEntry(pairId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(getUnavailableStorageKey(pairId));
  } catch {
    // Ignore storage errors
  }
}

function clearPersistedUnavailableEntriesForKey(keyId: string): boolean {
  if (typeof window === 'undefined') return false;
  let removed = false;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k || !k.startsWith(UNAVAILABLE_STORAGE_KEY_PREFIX)) continue;
      try {
        const raw = window.localStorage.getItem(k);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as Partial<KeyModelQuotaEntry>;
        if (parsed.keyId === keyId) {
          toRemove.push(k);
        }
      } catch {
        // Ignore malformed localStorage entry
      }
    }
    for (const k of toRemove) {
      window.localStorage.removeItem(k);
      removed = true;
    }
  } catch {
    // Ignore storage errors
  }
  return removed;
}

function clearAllPersistedUnavailableEntries(): void {
  if (typeof window === 'undefined') return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(UNAVAILABLE_STORAGE_KEY_PREFIX)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage errors
  }
}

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
    if (
      typeof retryAfterSec === 'number' &&
      Number.isFinite(retryAfterSec) &&
      retryAfterSec > DAILY_COOLDOWN_SEC
    ) {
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
  if (status === 403) {
    const mentionsModel =
      /model|gemini-|pro-preview|permission.*model|not supported|not available|no longer available|billing|tier|allowlist|access to/i.test(
        combined
      );
    if (!mentionsModel && err.isInvalidKey) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when a 404 (`no longer available` / `not found`) or model-scoped 403 means ONLY `${keyId}::${model}`
 * is unsupported/inaccessible (the key itself remains valid for all other live models).
 */
export function isModelSpecificUnavailableError(err: {
  status?: number;
  isInvalidKey?: boolean;
  isRateLimit?: boolean;
  message?: string;
  detail?: string;
  rawError?: string;
  rawErrorMessage?: string;
}): boolean {
  if (err.isRateLimit || err.status === 429) return false;
  if (isAccountInvalidKeyError(err)) return false;

  if (err.status === 404 || isModelNotFoundError(err)) {
    return true;
  }
  if (err.status === 403) {
    return true;
  }
  const combined = `${err.message ?? ''} ${err.detail ?? ''} ${err.rawErrorMessage ?? ''} ${err.rawError ?? ''}`;
  if (
    /not found for API version|no longer available|is not supported for generateContent|model .* not available|does not have access to model|permission denied.*model/i.test(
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

/**
 * Permanently marks `${keyId}::${model}` as unavailable for this session & 24h cache
 * (cleared only when the user explicitly clicks "Làm mới Model" or resets quotas).
 */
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
  persistUnavailableEntry(pairId, entry);
  notifyQuotaListeners();
  return entry;
}

export function markKeyModelReady(keyId: string, modelName: string): void {
  const pairId = makeKeyModelPairId(keyId, modelName);
  removePersistedUnavailableEntry(pairId);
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
  let entry = keyModelQuotaStore.get(pairId);
  if (!entry) {
    const persisted = readPersistedUnavailableEntry(pairId);
    if (persisted) {
      entry = persisted;
      keyModelQuotaStore.set(pairId, persisted);
    }
  }
  if (!entry) {
    return { status: 'ready', remainingMs: 0 };
  }
  if (entry.cooldownUntil && nowMs >= entry.cooldownUntil) {
    keyModelQuotaStore.delete(pairId);
    if (entry.status === 'unavailable') {
      removePersistedUnavailableEntry(pairId);
    }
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
      removePersistedUnavailableEntry(key);
      changed = true;
    }
  }
  if (clearPersistedUnavailableEntriesForKey(keyId)) {
    changed = true;
  }
  if (changed) notifyQuotaListeners();
}

export function clearAllKeyModelQuotas(): void {
  clearAllPersistedUnavailableEntries();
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
  'gemini-3.5-pro',
  'gemini-3.1-pro',
  'gemini-3.1-pro-preview',
  'gemini-3.0-pro',
  'gemini-3-pro-preview',
  'gemini-2.5-pro',
  TTS_PRO_MODEL,
];
const FLASH_TRACKED_MODELS = [
  'gemini-3.5-flash',
  'gemini-3.1-flash',
  ANALYSIS_FLASH_MODEL,
  ANALYSIS_SECONDARY_FLASH_MODEL,
  TTS_FLASH_MODEL,
];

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

  if (unavailableCount >= 2 && unavailableMs > 0) {
    return {
      state: 'unavailable',
      remainingMs: unavailableMs,
      label: tier === 'pro' ? 'Không hỗ trợ Pro' : 'Không hỗ trợ Flash',
      reason: unavailableReason,
    };
  }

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
