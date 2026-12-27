import {
  extractSuggestedReplacementModel,
  isInternalCodenameModel,
  isModelNotFoundError,
  isPreviewOrExperimentalModel,
  isRetiredDefaultModel,
  isStandardFlashOrProAnalysisModel,
  normalizeModelId,
  parseGeminiVersionScore,
  selectRankedTtsModels,
  type RawGeminiModelInfo,
} from './modelSelector.ts';
import { dailyQuotaCooldownSeconds, ZERO_QUOTA_REVALIDATION_SEC } from './quotaReset.ts';
import type { KeyPoolStatus } from '../types';

export { extractSuggestedReplacementModel };

export type ModelTier = 'pro' | 'flash' | 'compat';
export type ModelTaskKind = 'analysis' | 'tts';
export type ModelTaskPurpose =
  | 'transcribe_diarize'
  | 'translate_khmer'
  | 'analyze_short_combined'
  | 'tts_main'
  | 'tts_short'
  | 'tts_multispeaker'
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
// Model Hierarchy Constants (Pinned 2-Model-Per-Task + Passive 404 Rescue)
// =============================================================================

/** Pinned model sets prioritizing live Free-Tier 3.x / Flash-Lite models ahead of legacy 2.5 */
export const PINNED_MEDIA_ANALYSIS_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
] as const;
export const MEDIA_ANALYSIS_TIER1_FLASH_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
] as const;
export const MEDIA_ANALYSIS_TIER2_FLASH_LITE_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
] as const;
export const MEDIA_ANALYSIS_TIER3_PRO_RESCUE_MODELS = ['gemini-2.5-pro'] as const;
export const PINNED_TEXT_ANALYSIS_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
] as const;
export const PINNED_TTS_MODELS = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
] as const;

/**
 * Shared Zero-Quota regex matching both `limit: 0` and raw/escaped JSON `quota_limit_value: "0"`.
 */
export const ZERO_QUOTA_LIMIT_REGEX =
  /(?:\blimit\s*[:=]\s*0\b|quota_limit_value\\?["']?\s*[:=]\s*\\?["']?0\\?["']?(?!\d))/i;

/**
 * Models prone to >35–60s hanging timeouts on audio/video media analysis.
 * Gemini 3.8 Flash uses LOW; MINIMAL is not supported by that model.
 */
export const MEDIA_TIMEOUT_PRONE_MODELS = new Set<string>([
  'gemini-3.7-flash',
]);

export function isMediaTimeoutProneModel(modelName: string | undefined): boolean {
  if (!modelName) return false;
  return MEDIA_TIMEOUT_PRONE_MODELS.has(normalizeModelId(modelName).toLowerCase());
}

/** Exact priority order for Step 1 analysis passive 404 / zero-quota rescue */
export const ANALYSIS_404_RESCUE_PRIORITY = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-3.5-flash',
  'gemini-3.0-flash',
] as const;

/** Fallback Pro candidates when Pro tier needs a safe baseline */
export const ANALYSIS_PRO_CANDIDATES: readonly string[] = [
  'gemini-3.1-pro-preview',
  'gemini-2.5-pro',
];

/** Default primary model constants pinned to live Free-Tier 3.x Flash / Flash-Lite */
export const ANALYSIS_FLASH_MODEL = 'gemini-3.8-flash';
export const ANALYSIS_SECONDARY_FLASH_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_ANALYSIS_PRO_MODEL = 'gemini-3.8-flash';
export const ANALYSIS_COMPAT_MODEL = 'gemini-2.5-flash';

/** Group B (TTS Voice Generation) reference model constants */
export const TTS_PRO_MODEL = 'gemini-2.5-pro-preview-tts';
export const TTS_FLASH_MODEL = 'gemini-2.5-flash-preview-tts';

/** Cache & Cooldown Durations */
export const MODEL_DISCOVERY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours per API Key hash in localStorage
export const RPM_COOLDOWN_SEC = 65; // Standard RPM/TPM 429 cooldown
export const DAILY_COOLDOWN_SEC = 15 * 60; // 15-minute circuit break for repeated unknown 429; explicit RPD uses Pacific midnight
export const PERSISTENT_COOLDOWN_SYNC_MIN_SEC = 5 * 60; // Sync cooldowns >= 5m (daily RPD / escalated limits) to Cloud Vault
export const MODEL_UNAVAILABLE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (permanent for session/cache until Refresh Model)
export const SHORT_TTS_WORD_THRESHOLD = 4; // <= 4 words routes directly to fast Flash TTS

/** New v6 model discovery cache prefix — purges all legacy v1..v5 & unavailable 24h caches immediately on startup */
export const DISCOVERY_STORAGE_KEY_PREFIX = 'model_discovery_v6_';
const UNAVAILABLE_STORAGE_KEY_PREFIX = 'model_discovery_v6_unavail_';
export const COOLDOWN_STORAGE_KEY = 'khmer_studio_gemini_model_cooldowns_v1';
const LEGACY_DISCOVERY_STORAGE_PREFIXES = [
  'khmer_studio_model_list_24h_v1_',
  'khmer_studio_model_list_24h_v2_',
  'khmer_studio_model_list_24h_v3_',
  'khmer_studio_models_cache_v1_',
  'khmer_studio_models_cache_v2_',
  'model_discovery_v1_',
  'model_discovery_v2_',
  'model_discovery_v3_',
  'model_discovery_v3_unavail_',
  'model_discovery_v4_',
  'model_discovery_v4_unavail_',
  'model_discovery_v5_',
  'model_discovery_v5_unavail_',
  'khmer_studio_model_priority_mode_v1',
  'khmer_studio_model_priority_mode_v2',
] as const;

/**
 * Blocks internal codename models (e.g. gemini-4-hydrogen, neon, carbon, argon, helium, lithium, barium, cobalt)
 * and unversioned `-latest` aliases (gemini-pro-latest, gemini-flash-latest, gemini-flash-lite-latest)
 * while keeping standard versioned live `gemini-3.*` / `preview` Flash & Pro models unblocked.
 */
export function isBlockedExperimentalAnalysisModel(modelName: string | undefined): boolean {
  if (!modelName) return false;
  const lower = modelName.trim().toLowerCase();
  if (/-latest\b/.test(lower)) return true;
  return isInternalCodenameModel(modelName);
}

/**
 * Removes ALL legacy model-discovery & removed priority-mode cache keys from localStorage and sessionStorage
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
// Thinking Config Guard & Short TTS Classifier
// =============================================================================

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
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.length > 24) return false;
  const words = countTtsWords(trimmed);
  return words > 0 && words <= SHORT_TTS_WORD_THRESHOLD;
}

export interface SafeThinkingConfig {
  thinkingBudget?: number;
  thinkingLevel?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
}

/**
 * HTTP 400-safe `thinkingConfig` builder:
 * - `gemini-2.5-flash` & `gemini-2.5-flash-lite` (when `purpose !== 'translate_khmer'`): `{ thinkingBudget: 0 }`
 * - `gemini-3.*-flash`: `{ thinkingLevel: 'MINIMAL' }` (disables deep reasoning latency on Gemini 3 Flash)
 * - ALL `Pro`, `gemini-2.0-*`, `gemini-4.*`, and `*-tts` models: `undefined`
 */
export function buildSafeThinkingConfig(
  modelName: string,
  purpose?: ModelTaskPurpose
): SafeThinkingConfig | undefined {
  const lower = normalizeModelId(modelName).toLowerCase();
  if (!lower) return undefined;

  if (
    lower.includes('tts') ||
    lower.includes('-pro') ||
    lower.endsWith('pro') ||
    lower.startsWith('gemini-2.0-') ||
    lower.startsWith('gemini-4')
  ) {
    return undefined;
  }

  if (lower.startsWith('gemini-3') && lower.includes('flash')) {
    return { thinkingLevel: lower === 'gemini-3.8-flash' ? 'LOW' : 'MINIMAL' };
  }

  if (lower.startsWith('gemini-2.5-') && lower.includes('flash')) {
    if (purpose === 'translate_khmer') {
      return undefined;
    }
    return { thinkingBudget: 0 };
  }

  return undefined;
}

const FAST_MINIMAL_THINKING_FLASH_MODELS = new Set<string>([
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
]);

/**
 * Per-candidate `thinkingConfig` resolver called inside `generateWithModelFallback` (both Server & Client BYOK).
 * Fixes the `analysisModel === 'auto'` gap where skipping thinkingConfig allowed Gemini 3.8 Flash / 2.5 Flash
 * to spend 25–45s on deep reasoning, while strictly omitting `thinkingConfig` on Pro, TTS, and
 * `gemini-3.0-flash` fallback from `gemini-2.5-pro`.
 */
export function resolveCandidateThinkingConfig(
  candidateModel: string,
  preferredModel?: string,
  purpose?: ModelTaskPurpose
): SafeThinkingConfig | undefined {
  const candLower = normalizeModelId(candidateModel).toLowerCase();
  if (!candLower) return undefined;

  if (
    candLower.includes('tts') ||
    candLower.includes('-pro') ||
    candLower.endsWith('pro') ||
    candLower.startsWith('gemini-2.0-') ||
    candLower.startsWith('gemini-4')
  ) {
    return undefined;
  }

  const prefLower =
    preferredModel && preferredModel !== 'auto'
      ? normalizeModelId(preferredModel).toLowerCase()
      : '';
  const isProFallback = Boolean(
    prefLower && (prefLower.includes('-pro') || prefLower.endsWith('pro'))
  );

  // Backward-compat invariant: never attach thinkingConfig when falling back from Pro (e.g. gemini-2.5-pro 404 -> gemini-3.0-flash)
  if (candLower === 'gemini-3.0-flash' && isProFallback) {
    return undefined;
  }

  if (
    FAST_MINIMAL_THINKING_FLASH_MODELS.has(candLower) ||
    (candLower.startsWith('gemini-3') && candLower.includes('flash'))
  ) {
    return buildSafeThinkingConfig(candidateModel, purpose);
  }

  if (candLower.startsWith('gemini-2.5-') && candLower.includes('flash')) {
    return buildSafeThinkingConfig(candidateModel, purpose);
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
  if (!isStandardFlashOrProAnalysisModel(id)) return false;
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
 * Ranks live analysis rescue candidates for Step 1 passive 404 rescue:
 * Strictly excludes timeout-prone models (`gemini-3.7-flash`, `gemini-3.8-flash`) and prioritizes
 * `gemini-2.5-flash` -> `gemini-3.5-flash` -> `gemini-3.6-flash` -> `gemini-3.0-flash` -> `gemini-3.1-flash-lite`,
 * followed by remaining stable live models ahead of preview models.
 */
export function rankAnalysisRescueModels(models: string[]): string[] {
  const priorityMap = new Map<string, number>(
    ANALYSIS_404_RESCUE_PRIORITY.map((m, idx) => [m, idx])
  );
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of models) {
    const clean = normalizeModelId(raw);
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    if (lower.startsWith('gemini-2.0-')) continue;
    if (!isStandardFlashOrProAnalysisModel(lower)) continue;
    if (MEDIA_TIMEOUT_PRONE_MODELS.has(lower)) continue;
    seen.add(lower);
    unique.push(clean);
  }
  return unique.sort((a, b) => {
    const aLower = a.toLowerCase();
    const bLower = b.toLowerCase();
    const aPri = priorityMap.get(aLower);
    const bPri = priorityMap.get(bLower);
    if (aPri !== undefined || bPri !== undefined) {
      return (aPri ?? 999) - (bPri ?? 999);
    }
    const aPrev = isPreviewOrExperimentalModel(aLower) ? 1 : 0;
    const bPrev = isPreviewOrExperimentalModel(bLower) ? 1 : 0;
    if (aPrev !== bPrev) return aPrev - bPrev;
    return scoreWithinTier(b, true) - scoreWithinTier(a, true) || a.localeCompare(b);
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
    if (!isStandardFlashOrProAnalysisModel(lower)) continue;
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
 * Strictly requires `lower.includes('flash')` so non-Flash / internal codename models can NEVER leak into Flash.
 */
export function extractDiscoveredFlashAnalysisModels(discoveredAnalysisModels: string[]): string[] {
  const flash: string[] = [];
  const seen = new Set<string>();

  for (const raw of discoveredAnalysisModels) {
    const id = normalizeModelId(raw);
    if (!id) continue;
    const lower = id.toLowerCase();
    if (!isStandardFlashOrProAnalysisModel(lower)) continue;
    if (!lower.includes('flash')) continue;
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
// Per-Key 24-Hour Auto-Discovery Cache (`model_discovery_v4_<hash>` in localStorage + RAM)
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
              (m): m is string => typeof m === 'string' && isStandardFlashOrProAnalysisModel(m)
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
          .filter((m) => Boolean(m) && isStandardFlashOrProAnalysisModel(m))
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
 * the ranked result for 24 hours in `localStorage` (`model_discovery_v4_<hash>`).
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
    // Graceful fallback using pinned 2-model pairs (does NOT poison 24h cache)
    return {
      keyId,
      analysisModels: [...PINNED_MEDIA_ANALYSIS_MODELS],
      ttsModels: [...PINNED_TTS_MODELS],
      fetchedAtMs: nowMs,
    };
  }
}

// =============================================================================
// Pinned 2-Model-Per-Task Tiered Plan Builder (0ms Startup, Consistent Tone)
// =============================================================================

export function buildTieredModelPlan(
  kind: ModelTaskKind,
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
    kind === 'analysis'
      ? isStandardFlashOrProAnalysisModel(rawPreferredCandidate)
        ? rawPreferredCandidate
        : ''
      : rawPreferredCandidate &&
          rawPreferredCandidate.toLowerCase().includes('tts') &&
          !isInternalCodenameModel(rawPreferredCandidate)
        ? rawPreferredCandidate
        : '';
  const purpose = options?.purpose;

  const dedupeFilter = (models: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const m of models) {
      const clean = normalizeModelId(m);
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (kind === 'analysis' && !isStandardFlashOrProAnalysisModel(lower)) continue;
      if (kind === 'analysis' && !rawPreferred && MEDIA_TIMEOUT_PRONE_MODELS.has(lower)) continue;
      if (kind === 'tts' && (!lower.includes('tts') || isInternalCodenameModel(lower))) continue;
      if (excluded.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      out.push(clean);
    }
    return out;
  };

  const groupModelsByTier = (models: string[]): ModelTierGroup[] => {
    const plan: ModelTierGroup[] = [];
    for (const model of models) {
      const tier = classifyModelTier(model);
      const last = plan[plan.length - 1];
      if (last && last.tier === tier) {
        last.models.push(model);
      } else {
        plan.push({ tier, models: [model] });
      }
    }
    return plan;
  };

  if (kind === 'tts') {
    const orderedTtsBase: string[] =
      purpose === 'tts_multispeaker'
        ? ['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']
        : purpose === 'tts_short'
          ? ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts']
          : [...PINNED_TTS_MODELS];
    if (rawPreferred) {
      const chosen = dedupeFilter([rawPreferred, ...orderedTtsBase]).slice(0, 3);
      return groupModelsByTier(chosen);
    }
    const pinnedTts = dedupeFilter(orderedTtsBase);
    return pinnedTts.length > 0 ? [{ tier: 'flash', models: pinnedTts }] : [];
  }

  // Group A: Multimodal Video/Audio Analysis & Khmer Script Translation
  const isMediaHearingPurpose =
    purpose === 'analyze_short_combined' || purpose === 'transcribe_diarize';
  const pinnedForPurpose = isMediaHearingPurpose
    ? PINNED_MEDIA_ANALYSIS_MODELS
    : PINNED_TEXT_ANALYSIS_MODELS;

  // Explicit model override (dropdown selection or directed rescue pass):
  // Keep [rawPreferred, ...pinnedForPurpose] up to 6 models so full Free-Tier backups are preserved.
  if (rawPreferred) {
    const chosen = dedupeFilter([rawPreferred, ...pinnedForPurpose]).slice(0, 6);
    return groupModelsByTier(chosen);
  }

  // Auto mode — NEVER append discoveredAnalysisModels:
  // 1) Audio/Video hearing (`analyze_short_combined` / `transcribe_diarize`): 3 resilient fallback tiers
  //    (Tier 1 Flash primary -> Tier 2 Flash-Lite fast backup -> Tier 3 Pro 2.5 rescue on widespread Flash 503)
  if (isMediaHearingPurpose) {
    const tier1Flash = dedupeFilter([...MEDIA_ANALYSIS_TIER1_FLASH_MODELS]);
    const tier2FlashLite = dedupeFilter([...MEDIA_ANALYSIS_TIER2_FLASH_LITE_MODELS]);
    const tier3Pro = dedupeFilter([...MEDIA_ANALYSIS_TIER3_PRO_RESCUE_MODELS]);
    const mediaPlan: ModelTierGroup[] = [];
    if (tier1Flash.length > 0) mediaPlan.push({ tier: 'flash', models: tier1Flash });
    if (tier2FlashLite.length > 0) mediaPlan.push({ tier: 'flash', models: tier2FlashLite });
    if (tier3Pro.length > 0) mediaPlan.push({ tier: 'pro', models: tier3Pro });
    return mediaPlan;
  }

  // 2) Lightweight structured JSON casting (`general_analysis` / auto-cast):
  //    Prioritize high-RPD Flash-Lite models first to preserve primary 3.8-flash quota for video & translation
  if (purpose === 'general_analysis') {
    const tier1Lite = dedupeFilter([
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.8-flash',
      'gemini-3.6-flash',
    ]);
    const tier2Lite = dedupeFilter(['gemini-2.5-flash-lite', 'gemini-2.5-flash']);
    const plan: ModelTierGroup[] = [];
    if (tier1Lite.length > 0) plan.push({ tier: 'flash', models: tier1Lite });
    if (tier2Lite.length > 0) plan.push({ tier: 'flash', models: tier2Lite });
    return plan;
  }

  // 3) Pure text Khmer translation (`translate_khmer`):
  //    Full 2-tier Flash plan prioritizing live 3.x / Flash-Lite models ahead of legacy 2.5
  const tier1Flash = dedupeFilter([
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
  ]);
  const tier2Flash = dedupeFilter(['gemini-2.5-flash-lite', 'gemini-2.5-flash']);
  const plan: ModelTierGroup[] = [];
  if (tier1Flash.length > 0) plan.push({ tier: 'flash', models: tier1Flash });
  if (tier2Flash.length > 0) plan.push({ tier: 'flash', models: tier2Flash });
  return plan;
}

// =============================================================================
// Per-(Key + Model) Composite Quota, Cooldown & Permanent 404 Tracking
// =============================================================================

const keyModelQuotaStore = new Map<string, KeyModelQuotaEntry>();

// A successful user-initiated generation probe is evidence for this key/model only.
const verifiedTranslationModels = new Map<string, {model: string; checkedAt: number}>();
export function rememberVerifiedTranslationModel(keyId: string, model: string, nowMs = Date.now()): void {
  verifiedTranslationModels.set(keyId, { model, checkedAt: nowMs });
}
export function getVerifiedTranslationModel(keyId: string, nowMs = Date.now()): string | undefined {
  const item = verifiedTranslationModels.get(keyId);
  return item && nowMs - item.checkedAt < 10 * 60 * 1000 && isKeyModelAvailable(keyId, item.model, nowMs) ? item.model : undefined;
}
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

interface PersistedCooldownCompact {
  k: string;
  m: string;
  u: number;
  t: number;
  r?: string;
}

function readPersistedCooldownMap(nowMs = Date.now()): Record<string, PersistedCooldownCompact> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Partial<PersistedCooldownCompact>> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, PersistedCooldownCompact> = {};
    let pruned = false;
    for (const [pairId, item] of Object.entries(parsed)) {
      if (
        item &&
        typeof item.k === 'string' &&
        typeof item.m === 'string' &&
        typeof item.u === 'number' &&
        Number.isFinite(item.u) &&
        item.u > nowMs
      ) {
        clean[pairId] = {
          k: item.k,
          m: item.m,
          u: item.u,
          t: typeof item.t === 'number' && Number.isFinite(item.t) ? item.t : nowMs,
          ...(typeof item.r === 'string' && item.r ? { r: item.r.slice(0, 240) } : {}),
        };
      } else {
        pruned = true;
      }
    }
    if (pruned) {
      writePersistedCooldownMap(clean);
    }
    return clean;
  } catch {
    return {};
  }
}

function writePersistedCooldownMap(map: Record<string, PersistedCooldownCompact>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(COOLDOWN_STORAGE_KEY);
    } else {
      window.localStorage.setItem(COOLDOWN_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota errors
  }
}

function persistCooldownEntry(pairId: string, entry: KeyModelQuotaEntry, nowMs = Date.now()): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  if (!entry.cooldownUntil || entry.cooldownUntil <= nowMs) return;
  const map = readPersistedCooldownMap(nowMs);
  map[pairId] = {
    k: entry.keyId,
    m: entry.model,
    u: entry.cooldownUntil,
    t: entry.updatedAt,
    ...(entry.reason ? { r: entry.reason.slice(0, 240) } : {}),
  };
  writePersistedCooldownMap(map);
}

function readPersistedCooldownEntry(pairId: string, nowMs = Date.now()): KeyModelQuotaEntry | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  const map = readPersistedCooldownMap(nowMs);
  const item = map[pairId];
  if (!item || item.u <= nowMs) return null;
  return {
    keyId: item.k,
    model: item.m,
    status: 'cooldown',
    cooldownUntil: item.u,
    updatedAt: item.t,
    reason: item.r,
  };
}

function removePersistedCooldownEntry(pairId: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const raw = window.localStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, PersistedCooldownCompact> | null;
    if (!parsed || typeof parsed !== 'object' || !(pairId in parsed)) return;
    delete parsed[pairId];
    writePersistedCooldownMap(parsed);
  } catch {
    // Ignore storage errors
  }
}

function clearPersistedCooldownEntriesForKey(keyId: string): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    const raw = window.localStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, PersistedCooldownCompact> | null;
    if (!parsed || typeof parsed !== 'object') return false;
    let changed = false;
    for (const [pairId, item] of Object.entries(parsed)) {
      if (item?.k === keyId || pairId.startsWith(`${keyId}::`)) {
        delete parsed[pairId];
        changed = true;
      }
    }
    if (changed) {
      writePersistedCooldownMap(parsed);
    }
    return changed;
  } catch {
    return false;
  }
}

function clearAllPersistedCooldownEntries(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(COOLDOWN_STORAGE_KEY);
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
 * - Until the next Pacific midnight when Gemini explicitly reports RPD exhaustion
 * - Explicit retryAfterSec if provided by Gemini (clamped 15s..3600s)
 * - 65 seconds default for standard RPM/TPM rate limits
 */
export function classifyCooldownSeconds(
  errorMessage: string | undefined,
  retryAfterSec?: number,
  nowMs = Date.now()
): number {
  const msg = errorMessage ?? '';
  const isExplicitPerMinuteOrShortRetry =
    /PerMinute|RequestsPerMinute|TokensPerMinute|\brpm\b|\btpm\b/i.test(msg) ||
    (typeof retryAfterSec === 'number' &&
      Number.isFinite(retryAfterSec) &&
      retryAfterSec >= 1 &&
      retryAfterSec <= 60);
  const isZeroLimit = ZERO_QUOTA_LIMIT_REGEX.test(msg);
  const isStrictDailyOrZeroLimit =
    isZeroLimit ||
    /PerDay|GenerateRequestsPerDay|requests[\s_-]*per[\s_-]*day|\brpd\b/i.test(msg);

  if (isExplicitPerMinuteOrShortRetry && !isStrictDailyOrZeroLimit) {
    if (typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      return Math.max(15, Math.min(60, Math.round(retryAfterSec)));
    }
    return RPM_COOLDOWN_SEC;
  }

  const isDailyQuota =
    isStrictDailyOrZeroLimit ||
    /per[\s_-]*day|daily[\s_-]*quota|requests[\s_-]*per[\s_-]*day|\brpd\b|day[\s_-]*limit|hạn mức ngày|quota.*day/i.test(
      msg
    );
  if (isZeroLimit) return ZERO_QUOTA_REVALIDATION_SEC;
  if (isDailyQuota) return dailyQuotaCooldownSeconds(nowMs);

  if (typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.max(15, Math.min(3600, Math.round(retryAfterSec)));
  }

  return RPM_COOLDOWN_SEC;
}

/**
 * Returns true if the error indicates the API Key ITSELF is invalid/revoked/blocked across ALL models.
 * NEVER flags PROXY_GENERATION_DISABLED, generateContent-unsupported, or HTTP 404 as invalid key.
 */
export function isAccountInvalidKeyError(err: {
  status?: number;
  isInvalidKey?: boolean;
  message?: string;
  detail?: string;
  rawError?: string;
  rawErrorMessage?: string;
}): boolean {
  const status = err.status ?? 0;
  const combined = `${err.message ?? ''} ${err.detail ?? ''} ${err.rawErrorMessage ?? ''} ${err.rawError ?? ''}`;

  if (
    status === 404 ||
    /PROXY_GENERATION_DISABLED|generateContent is not supported|not supported for generateContent|is not supported for this method|HTTP 404/i.test(
      combined
    )
  ) {
    return false;
  }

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
 * Returns true when the error is a model/endpoint-level unsupported method error
 * (e.g. HTTP 400 `PROXY_GENERATION_DISABLED: generateContent is not supported`),
 * meaning the model should be immediately marked unavailable across ALL keys and skipped.
 */
export function isGlobalModelEndpointUnsupportedError(err: {
  status?: number;
  message?: string;
  detail?: string;
  rawError?: string;
  rawErrorMessage?: string;
}): boolean {
  const combined = `${err.message ?? ''} ${err.detail ?? ''} ${err.rawErrorMessage ?? ''} ${err.rawError ?? ''}`;
  return /PROXY_GENERATION_DISABLED|generateContent is not supported|not supported for generateContent|is not supported for this method/i.test(
    combined
  );
}

/**
 * Returns true when a 404 (`no longer available` / `not found`), HTTP 400 `PROXY_GENERATION_DISABLED` /
 * `generateContent is not supported`, or model-scoped 403 means `${keyId}::${model}` is unsupported/inaccessible
 * (the key itself remains valid for all other live models).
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

  if (err.status === 404 || isModelNotFoundError(err) || isGlobalModelEndpointUnsupportedError(err)) {
    return true;
  }
  if (err.status === 403) {
    return true;
  }
  const combined = `${err.message ?? ''} ${err.detail ?? ''} ${err.rawErrorMessage ?? ''} ${err.rawError ?? ''}`;
  if (
    /not found for API version|no longer available|PROXY_GENERATION_DISABLED|generateContent is not supported|not supported for generateContent|is not supported for this method|model .* not available|does not have access to model|permission denied.*model/i.test(
      combined
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true ONLY when a 429 rate-limit error explicitly reports Free-Tier `limit: 0`
 * (model has 0 quota on Free Tier keys, e.g. `gemini-2.5-pro-preview-tts`).
 */
export function isZeroQuotaFreeTierModelError(err: {
  status?: number;
  isRateLimit?: boolean;
  message?: string;
  detail?: string;
  rawError?: string;
  rawErrorMessage?: string;
}): boolean {
  if (!(err.status === 429 || err.isRateLimit)) return false;
  const combined = `${err.message ?? ''} ${err.detail ?? ''} ${err.rawErrorMessage ?? ''} ${err.rawError ?? ''}`;
  return ZERO_QUOTA_LIMIT_REGEX.test(combined);
}

// Google can report a regional quota of zero for the entire consumer project, not just a model.
export function isProjectWideZeroQuotaError(err: Parameters<typeof isZeroQuotaFreeTierModelError>[0]): boolean {
  if (!isZeroQuotaFreeTierModelError(err)) return false;
  const raw = `${err.message ?? ''} ${err.detail ?? ''} ${err.rawErrorMessage ?? ''} ${err.rawError ?? ''}`;
  return /(?:ApiRequestsPerMinutePerProjectPerRegion|GenerateContentRequestsPerMinutePerProjectPerRegion)\b/i.test(raw);
}

// Preserve an operator-visible block across reloads; do not assume it lifts at midnight.
// A manual quota reset after Google has restored access may clear it.
const PROJECT_QUOTA_BLOCK_MODEL = '__project_quota_block__';
export const PROJECT_QUOTA_BLOCK_REASON = 'Google cấp quota = 0 ở cấp project/khu vực. Kiểm tra cảnh báo và quyền truy cập project trước khi mở khóa.';
export function markKeyProjectQuotaBlocked(keyId: string, nowMs = Date.now()): void {
  const pairId = makeKeyModelPairId(keyId, PROJECT_QUOTA_BLOCK_MODEL);
  const entry: KeyModelQuotaEntry = {
    keyId, model: PROJECT_QUOTA_BLOCK_MODEL, status:'unavailable',
    updatedAt:nowMs, reason:PROJECT_QUOTA_BLOCK_REASON,
  };
  keyModelQuotaStore.set(pairId,entry);
  persistUnavailableEntry(pairId,entry);
  verifiedTranslationModels.delete(keyId);
  notifyQuotaListeners();
}
export function isKeyProjectQuotaBlocked(keyId: string): boolean {
  const pairId = makeKeyModelPairId(keyId,PROJECT_QUOTA_BLOCK_MODEL);
  const entry = keyModelQuotaStore.get(pairId) || readPersistedUnavailableEntry(pairId);
  return entry?.status === 'unavailable';
}

/** Number of distinct keys returning `429 limit: 0` on a model before deprioritizing it for this RAM session only. */
export const ZERO_QUOTA_SESSION_SKIP_THRESHOLD = 3;

const sessionZeroQuotaKeysByModel = new Map<string, Set<string>>();
const sessionDeprioritizedZeroQuotaModels = new Set<string>();

function normalizeSessionModelKey(modelName: string): string {
  return normalizeModelId(modelName).toLowerCase() || modelName.trim().toLowerCase();
}

/**
 * Records a `429 limit: 0` hit for `(keyId, modelName)`:
 * - Marks ONLY that specific `(keyId, modelName)` pair as `unavailable` (24h).
 * - Tracks distinct failing keys in RAM ONLY (never persists `unavailable` to localStorage for untested keys).
 * - Once >= 3 distinct keys return `limit: 0` for the same model, adds it to `sessionDeprioritizedZeroQuotaModels`
 *   so subsequent calls in this session skip straight to Flash without wasting 35+ 429 round-trips.
 */
export function recordZeroQuotaHitForModel(
  keyId: string,
  modelName: string,
  nowMs = Date.now(),
  reason?: string
): { distinctKeyCount: number; deprioritizedForSession: boolean } {
  const cleanModel = normalizeSessionModelKey(modelName);
  markKeyModelUnavailable(
    keyId,
    modelName,
    nowMs,
    reason || '429 limit: 0 (Free Tier quota unavailable)'
  );
  if (!cleanModel) {
    return { distinctKeyCount: 0, deprioritizedForSession: false };
  }
  let keysSet = sessionZeroQuotaKeysByModel.get(cleanModel);
  if (!keysSet) {
    keysSet = new Set<string>();
    sessionZeroQuotaKeysByModel.set(cleanModel, keysSet);
  }
  keysSet.add(keyId);
  if (keysSet.size >= ZERO_QUOTA_SESSION_SKIP_THRESHOLD) {
    sessionDeprioritizedZeroQuotaModels.add(cleanModel);
  }
  return {
    distinctKeyCount: keysSet.size,
    deprioritizedForSession: sessionDeprioritizedZeroQuotaModels.has(cleanModel),
  };
}

export function isModelDeprioritizedForZeroQuotaSession(modelName: string): boolean {
  const cleanModel = normalizeSessionModelKey(modelName);
  if (!cleanModel) return false;
  return sessionDeprioritizedZeroQuotaModels.has(cleanModel);
}

export function clearSessionZeroQuotaDeprioritizedModels(): void {
  sessionZeroQuotaKeysByModel.clear();
  sessionDeprioritizedZeroQuotaModels.clear();
}

// =============================================================================
// RAM-Only Session Timeout Deprioritization (Never persisted to localStorage)
// =============================================================================

const sessionTimeoutHitCounts = new Map<string, number>();
const sessionDeprioritizedTimeoutModels = new Set<string>();

export function recordTimeoutHitForModel(modelName: string): void {
  const cleanModel = normalizeSessionModelKey(modelName);
  if (!cleanModel) return;
  const nextCount = (sessionTimeoutHitCounts.get(cleanModel) ?? 0) + 1;
  sessionTimeoutHitCounts.set(cleanModel, nextCount);
  const threshold = cleanModel === ANALYSIS_SECONDARY_FLASH_MODEL ? 2 : 1;
  if (nextCount >= threshold) {
    sessionDeprioritizedTimeoutModels.add(cleanModel);
  }
}

export function isModelDeprioritizedForTimeoutSession(modelName: string): boolean {
  const cleanModel = normalizeSessionModelKey(modelName);
  if (!cleanModel) return false;
  return sessionDeprioritizedTimeoutModels.has(cleanModel);
}

export function clearSessionTimeoutDeprioritizedModels(): void {
  sessionTimeoutHitCounts.clear();
  sessionDeprioritizedTimeoutModels.clear();
}

// =============================================================================
// Consecutive 429 Counter per (Key + Model) Pair (Escalates to 15-min Daily Cooldown)
// =============================================================================

export const CONSECUTIVE_429_WINDOW_MS = 10 * 60 * 1000; // 10-minute rolling window

const consecutive429ByPair = new Map<string, { count: number; lastAtMs: number }>();

export function recordConsecutive429ForPair(
  keyId: string,
  modelName: string,
  nowMs = Date.now()
): number {
  const pairId = makeKeyModelPairId(keyId, modelName);
  const prev = consecutive429ByPair.get(pairId);
  const nextCount =
    prev && nowMs - prev.lastAtMs <= CONSECUTIVE_429_WINDOW_MS ? prev.count + 1 : 1;
  consecutive429ByPair.set(pairId, { count: nextCount, lastAtMs: nowMs });
  return nextCount;
}

export function resetConsecutive429ForPair(keyId: string, modelName: string): void {
  consecutive429ByPair.delete(makeKeyModelPairId(keyId, modelName));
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
  persistCooldownEntry(pairId, entry, nowMs);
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
  consecutive429ByPair.delete(pairId);
  removePersistedUnavailableEntry(pairId);
  removePersistedCooldownEntry(pairId);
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
    const persistedUnavailable = readPersistedUnavailableEntry(pairId);
    if (persistedUnavailable) {
      entry = persistedUnavailable;
      keyModelQuotaStore.set(pairId, persistedUnavailable);
    } else {
      const persistedCooldown = readPersistedCooldownEntry(pairId, nowMs);
      if (persistedCooldown) {
        entry = persistedCooldown;
        keyModelQuotaStore.set(pairId, persistedCooldown);
      }
    }
  }
  if (!entry) {
    return { status: 'ready', remainingMs: 0 };
  }
  if (entry.cooldownUntil && nowMs >= entry.cooldownUntil) {
    keyModelQuotaStore.delete(pairId);
    if (entry.status === 'unavailable') {
      removePersistedUnavailableEntry(pairId);
    } else if (entry.status === 'cooldown') {
      removePersistedCooldownEntry(pairId);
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
  return !isKeyProjectQuotaBlocked(keyId) && getKeyModelQuotaStatus(keyId, modelName, nowMs).status === 'ready';
}

/**
 * Hydrates active per-model cooldowns synced from Cloud Vault / localStorage into the runtime
 * quota store so F5 / cross-device logins never retry keys whose daily Gemini RPD is already exhausted.
 * Automatically ignores any entries whose Pacific midnight reset timestamp has already passed.
 */
export function hydrateKeyModelCooldownsFromVault(
  keys: ReadonlyArray<{ id: string; modelCooldowns?: Record<string, number> }>,
  nowMs = Date.now()
): void {
  let changed = false;
  for (const key of keys) {
    if (!key?.id || !key.modelCooldowns || typeof key.modelCooldowns !== 'object') continue;
    for (const [rawModel, untilMs] of Object.entries(key.modelCooldowns)) {
      if (typeof untilMs !== 'number' || !Number.isFinite(untilMs) || untilMs <= nowMs) {
        continue;
      }
      const cleanModel = normalizeModelId(rawModel) || rawModel.trim();
      if (!cleanModel) continue;
      const pairId = makeKeyModelPairId(key.id, cleanModel);
      const existing = keyModelQuotaStore.get(pairId);
      if (existing && existing.cooldownUntil && existing.cooldownUntil >= untilMs) {
        continue;
      }
      const entry: KeyModelQuotaEntry = {
        keyId: key.id,
        model: cleanModel,
        status: 'cooldown',
        cooldownUntil: untilMs,
        updatedAt: nowMs,
        reason: 'Hết hạn mức ngày Gemini (đồng bộ từ hệ thống — tự mở lại khi reset ngày PT)',
      };
      keyModelQuotaStore.set(pairId, entry);
      persistCooldownEntry(pairId, entry, nowMs);
      changed = true;
    }
  }
  if (changed) notifyQuotaListeners();
}

export const CORE_ANALYSIS_QUOTA_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
] as const;

export const CORE_TTS_QUOTA_MODELS = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
] as const;

/**
 * Checks whether all core models in a given task group ('tts' | 'analysis' | 'all') on `keyId`
 * are currently blocked by a durable cooldown (>= 5 min / daily Pacific reset) or unavailable status.
 */
export function areAllCoreModelsOnDailyCooldown(
  keyId: string,
  kind: 'tts' | 'analysis' | 'all',
  nowMs = Date.now()
): { exhausted: boolean; earliestResetMs?: number } {
  const models: readonly string[] =
    kind === 'tts'
      ? CORE_TTS_QUOTA_MODELS
      : kind === 'analysis'
        ? CORE_ANALYSIS_QUOTA_MODELS
        : [...CORE_ANALYSIS_QUOTA_MODELS, ...CORE_TTS_QUOTA_MODELS];
  const minDurableMs = PERSISTENT_COOLDOWN_SYNC_MIN_SEC * 1000;
  let earliestResetMs: number | undefined;
  for (const model of models) {
    const st = getKeyModelQuotaStatus(keyId, model, nowMs);
    const isDurableBlock =
      st.status === 'unavailable' ||
      (st.status === 'cooldown' && st.remainingMs >= minDurableMs && Boolean(st.cooldownUntil));
    if (!isDurableBlock) {
      return { exhausted: false };
    }
    if (st.cooldownUntil && (earliestResetMs === undefined || st.cooldownUntil < earliestResetMs)) {
      earliestResetMs = st.cooldownUntil;
    }
  }
  return { exhausted: true, earliestResetMs };
}

export interface KeyDailyCooldownSummary {
  ttsExhausted: boolean;
  analysisExhausted: boolean;
  anyDailyCooldown: boolean;
  longestResetUntilMs?: number;
  coolingModelCount: number;
}

/**
 * Summarizes active durable (>= 5 min / daily Pacific reset) model cooldowns for a key row UI.
 */
export function getKeyDailyCooldownSummary(
  keyId: string,
  nowMs = Date.now(),
  storedModelCooldowns?: Record<string, number>
): KeyDailyCooldownSummary {
  const minDurableMs = PERSISTENT_COOLDOWN_SYNC_MIN_SEC * 1000;
  const modelsToInspect = new Set<string>([
    ...CORE_ANALYSIS_QUOTA_MODELS,
    ...CORE_TTS_QUOTA_MODELS,
    ...Object.keys(storedModelCooldowns ?? {}),
  ]);
  let coolingModelCount = 0;
  let longestResetUntilMs: number | undefined;

  for (const model of modelsToInspect) {
    const runtime = getKeyModelQuotaStatus(keyId, model, nowMs);
    const storedUntil = storedModelCooldowns?.[model];
    const effectiveUntil = Math.max(
      runtime.status === 'cooldown' && runtime.cooldownUntil ? runtime.cooldownUntil : 0,
      typeof storedUntil === 'number' && storedUntil > nowMs ? storedUntil : 0
    );
    if (effectiveUntil - nowMs >= minDurableMs) {
      coolingModelCount += 1;
      if (longestResetUntilMs === undefined || effectiveUntil > longestResetUntilMs) {
        longestResetUntilMs = effectiveUntil;
      }
    }
  }

  const ttsStatus = areAllCoreModelsOnDailyCooldown(keyId, 'tts', nowMs);
  const analysisStatus = areAllCoreModelsOnDailyCooldown(keyId, 'analysis', nowMs);

  return {
    ttsExhausted: ttsStatus.exhausted,
    analysisExhausted: analysisStatus.exhausted,
    anyDailyCooldown: coolingModelCount > 0,
    longestResetUntilMs,
    coolingModelCount,
  };
}

export function clearKeyModelQuotasForKey(keyId: string): void {
  verifiedTranslationModels.delete(keyId);
  let changed = false;
  const prefix = `${keyId}::`;
  for (const key of Array.from(consecutive429ByPair.keys())) {
    if (key.startsWith(prefix)) {
      consecutive429ByPair.delete(key);
    }
  }
  for (const key of Array.from(keyModelQuotaStore.keys())) {
    if (key.startsWith(prefix)) {
      keyModelQuotaStore.delete(key);
      removePersistedUnavailableEntry(key);
      removePersistedCooldownEntry(key);
      changed = true;
    }
  }
  if (clearPersistedUnavailableEntriesForKey(keyId)) {
    changed = true;
  }
  if (clearPersistedCooldownEntriesForKey(keyId)) {
    changed = true;
  }
  if (changed) notifyQuotaListeners();
}

export function clearAllKeyModelQuotas(): void {
  verifiedTranslationModels.clear();
  clearAllPersistedUnavailableEntries();
  clearAllPersistedCooldownEntries();
  clearSessionZeroQuotaDeprioritizedModels();
  clearSessionTimeoutDeprioritizedModels();
  consecutive429ByPair.clear();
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
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash',
  'gemini-3.0-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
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
  if (isKeyProjectQuotaBlocked(keyId)) return {state:'unavailable',remainingMs:0,label:'Project quota = 0',reason:PROJECT_QUOTA_BLOCK_REASON};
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
