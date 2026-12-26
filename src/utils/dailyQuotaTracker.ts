import { nextPacificQuotaResetMs } from './quotaReset';

/**
 * Local application-side Daily Free Quota & Gemini Offloading Telemetry.
 *
 * Honesty invariant:
 * - Google Gemini does NOT return remaining RPD via API keys.
 * - All counts here reflect requests observed by THIS browser/app during the
 *   current Pacific calendar day (`America/Los_Angeles`, resetting at 00:00 PT)
 *   and estimated Free-Tier reference caps for visual guidance only.
 * - Never stores raw API keys — only opaque `keyId` and model identifiers.
 */

export const DAILY_QUOTA_STORAGE_KEY = 'khmer_studio_daily_quota_v1';
const MAX_TRACKED_MODELS = 80;
const MAX_TRACKED_KEYS = 100;
const RPM_WINDOW_MS = 60_000;

export type QuotaProviderId =
  | 'gemini'
  | 'groqStt'
  | 'groqLlm'
  | 'azureTranslate'
  | 'azureSpeech'
  | 'cacheHit';

export type QuotaEventOutcome = 'ok' | '429' | 'error';

export interface ProviderDailyCounters {
  ok: number;
  rateLimited429: number;
  failed: number;
}

export interface ModelDailyCounters {
  ok: number;
  rateLimited429: number;
  failed: number;
  lastOkAtMs?: number;
  last429AtMs?: number;
}

export interface KeyDailyCounters {
  ok: number;
  rateLimited429: number;
  failed: number;
  lastUsedAtMs?: number;
}

interface StoredDailyQuotaState {
  pacificDate: string;
  providers: Record<QuotaProviderId, ProviderDailyCounters>;
  models: Record<string, ModelDailyCounters>;
  keys: Record<string, KeyDailyCounters>;
}

export interface ModelDailyQuotaSummary extends ModelDailyCounters {
  model: string;
  totalAttempts: number;
  estimatedRpdCap: number;
  usagePct: number;
}

export interface DailyQuotaSnapshot {
  pacificDate: string;
  nextResetMs: number;
  msUntilReset: number;
  providers: Record<QuotaProviderId, ProviderDailyCounters>;
  geminiCallsToday: number;
  gemini429Today: number;
  geminiRpmLast60s: number;
  offloadedCallsToday: number;
  cacheSavedToday: number;
  totalSavedFromGemini: number;
  offloadRatioPct: number;
  models: ModelDailyQuotaSummary[];
  keys: Record<string, KeyDailyCounters>;
}

const pacificDatePartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function getPacificDateString(nowMs = Date.now()): string {
  const parts = pacificDatePartsFormatter.formatToParts(new Date(nowMs));
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

/**
 * Reference Free-Tier RPD estimates by Gemini model family (for UI warning bars only).
 * Actual project limits can differ by account/region — see Google AI Studio Rate Limits.
 */
export function estimateFreeTierDailyCapForModel(modelId: string): number {
  const lower = (modelId || '').trim().toLowerCase();
  if (!lower) return 250;
  if (lower.includes('tts')) return 15;
  if (lower.includes('flash-lite') || lower.includes('8b')) return 1000;
  if (lower.includes('pro')) return 100;
  if (lower.includes('flash')) return 250;
  return 250;
}

function createEmptyProviderCounters(): ProviderDailyCounters {
  return { ok: 0, rateLimited429: 0, failed: 0 };
}

function createEmptyState(pacificDate: string): StoredDailyQuotaState {
  return {
    pacificDate,
    providers: {
      gemini: createEmptyProviderCounters(),
      groqStt: createEmptyProviderCounters(),
      groqLlm: createEmptyProviderCounters(),
      azureTranslate: createEmptyProviderCounters(),
      azureSpeech: createEmptyProviderCounters(),
      cacheHit: createEmptyProviderCounters(),
    },
    models: {},
    keys: {},
  };
}

let cachedState: StoredDailyQuotaState | null = null;
let geminiRollingTimestamps: number[] = [];
const listeners = new Set<() => void>();

function emitChange(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Never break API execution on subscriber errors
    }
  });
}

function safeCount(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
}

function loadStateForDay(nowMs: number): StoredDailyQuotaState {
  const today = getPacificDateString(nowMs);
  if (cachedState && cachedState.pacificDate === today) {
    return cachedState;
  }

  let hydrated: StoredDailyQuotaState | null = null;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const raw = window.localStorage.getItem(DAILY_QUOTA_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredDailyQuotaState>;
        if (parsed && parsed.pacificDate === today) {
          const base = createEmptyState(today);
          if (parsed.providers && typeof parsed.providers === 'object') {
            for (const providerId of Object.keys(base.providers) as QuotaProviderId[]) {
              const p = parsed.providers[providerId];
              if (p && typeof p === 'object') {
                base.providers[providerId] = {
                  ok: safeCount(p.ok),
                  rateLimited429: safeCount(p.rateLimited429),
                  failed: safeCount(p.failed),
                };
              }
            }
          }
          if (parsed.models && typeof parsed.models === 'object') {
            for (const [m, entry] of Object.entries(parsed.models).slice(0, MAX_TRACKED_MODELS)) {
              if (!m || !entry || typeof entry !== 'object') continue;
              base.models[m] = {
                ok: safeCount(entry.ok),
                rateLimited429: safeCount(entry.rateLimited429),
                failed: safeCount(entry.failed),
                ...(typeof entry.lastOkAtMs === 'number' ? { lastOkAtMs: entry.lastOkAtMs } : {}),
                ...(typeof entry.last429AtMs === 'number' ? { last429AtMs: entry.last429AtMs } : {}),
              };
            }
          }
          if (parsed.keys && typeof parsed.keys === 'object') {
            for (const [k, entry] of Object.entries(parsed.keys).slice(0, MAX_TRACKED_KEYS)) {
              if (!k || !entry || typeof entry !== 'object') continue;
              base.keys[k] = {
                ok: safeCount(entry.ok),
                rateLimited429: safeCount(entry.rateLimited429),
                failed: safeCount(entry.failed),
                ...(typeof entry.lastUsedAtMs === 'number'
                  ? { lastUsedAtMs: entry.lastUsedAtMs }
                  : {}),
              };
            }
          }
          hydrated = base;
        }
      }
    } catch {
      // Ignore corrupt/blocked localStorage
    }
  }

  cachedState = hydrated ?? createEmptyState(today);
  return cachedState;
}

function persistState(state: StoredDailyQuotaState): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(DAILY_QUOTA_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota/iframe errors
  }
}

function pruneRollingRpm(nowMs: number): void {
  const cutoff = nowMs - RPM_WINDOW_MS;
  if (geminiRollingTimestamps.length === 0) return;
  let firstActive = 0;
  while (firstActive < geminiRollingTimestamps.length && geminiRollingTimestamps[firstActive] <= cutoff) {
    firstActive += 1;
  }
  if (firstActive > 0) {
    geminiRollingTimestamps = geminiRollingTimestamps.slice(firstActive);
  }
}

export function recordApiQuotaEvent(params: {
  provider: QuotaProviderId;
  outcome: QuotaEventOutcome;
  model?: string;
  keyId?: string;
  count?: number;
  nowMs?: number;
}): void {
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();
  const inc = Math.max(1, Math.min(500, Math.floor(params.count ?? 1)));
  const state = loadStateForDay(nowMs);
  const prov = state.providers[params.provider];

  if (params.outcome === 'ok') prov.ok += inc;
  else if (params.outcome === '429') prov.rateLimited429 += inc;
  else prov.failed += inc;

  if (params.provider === 'gemini') {
    pruneRollingRpm(nowMs);
    for (let i = 0; i < Math.min(inc, 50); i += 1) {
      geminiRollingTimestamps.push(nowMs);
    }
  }

  const cleanModel = params.model?.trim();
  if (cleanModel && params.provider === 'gemini') {
    const existing = state.models[cleanModel] ?? { ok: 0, rateLimited429: 0, failed: 0 };
    if (params.outcome === 'ok') {
      existing.ok += inc;
      existing.lastOkAtMs = nowMs;
    } else if (params.outcome === '429') {
      existing.rateLimited429 += inc;
      existing.last429AtMs = nowMs;
    } else {
      existing.failed += inc;
    }
    if (!state.models[cleanModel] && Object.keys(state.models).length >= MAX_TRACKED_MODELS) {
      const oldestKey = Object.keys(state.models)[0];
      if (oldestKey) delete state.models[oldestKey];
    }
    state.models[cleanModel] = existing;
  }

  const cleanKeyId = params.keyId?.trim();
  if (cleanKeyId && params.provider === 'gemini') {
    const existing = state.keys[cleanKeyId] ?? { ok: 0, rateLimited429: 0, failed: 0 };
    if (params.outcome === 'ok') existing.ok += inc;
    else if (params.outcome === '429') existing.rateLimited429 += inc;
    else existing.failed += inc;
    existing.lastUsedAtMs = nowMs;
    if (!state.keys[cleanKeyId] && Object.keys(state.keys).length >= MAX_TRACKED_KEYS) {
      const oldestKey = Object.keys(state.keys)[0];
      if (oldestKey) delete state.keys[oldestKey];
    }
    state.keys[cleanKeyId] = existing;
  }

  persistState(state);
  emitChange();
}

export function getDailyQuotaSnapshot(nowMs = Date.now()): DailyQuotaSnapshot {
  const state = loadStateForDay(nowMs);
  pruneRollingRpm(nowMs);

  const nextResetMs = nextPacificQuotaResetMs(nowMs);
  const msUntilReset = Math.max(0, nextResetMs - nowMs);
  const geminiCallsToday =
    state.providers.gemini.ok +
    state.providers.gemini.rateLimited429 +
    state.providers.gemini.failed;
  const gemini429Today = state.providers.gemini.rateLimited429;
  const offloadedCallsToday =
    state.providers.groqStt.ok +
    state.providers.groqLlm.ok +
    state.providers.azureTranslate.ok +
    state.providers.azureSpeech.ok;
  const cacheSavedToday = state.providers.cacheHit.ok;
  const totalSavedFromGemini = offloadedCallsToday + cacheSavedToday;
  const totalDemand = geminiCallsToday + totalSavedFromGemini;
  const offloadRatioPct =
    totalDemand > 0 ? Math.round((totalSavedFromGemini / totalDemand) * 100) : 0;

  const models: ModelDailyQuotaSummary[] = Object.entries(state.models)
    .map(([model, c]) => {
      const totalAttempts = c.ok + c.rateLimited429 + c.failed;
      const estimatedRpdCap = estimateFreeTierDailyCapForModel(model);
      const usagePct =
        estimatedRpdCap > 0 ? Math.min(100, Math.round((c.ok / estimatedRpdCap) * 100)) : 0;
      return {
        model,
        ok: c.ok,
        rateLimited429: c.rateLimited429,
        failed: c.failed,
        lastOkAtMs: c.lastOkAtMs,
        last429AtMs: c.last429AtMs,
        totalAttempts,
        estimatedRpdCap,
        usagePct,
      };
    })
    .sort((a, b) => b.totalAttempts - a.totalAttempts || a.model.localeCompare(b.model));

  const keysCopy: Record<string, KeyDailyCounters> = {};
  for (const [k, v] of Object.entries(state.keys)) {
    keysCopy[k] = { ...v };
  }

  return {
    pacificDate: state.pacificDate,
    nextResetMs,
    msUntilReset,
    providers: {
      gemini: { ...state.providers.gemini },
      groqStt: { ...state.providers.groqStt },
      groqLlm: { ...state.providers.groqLlm },
      azureTranslate: { ...state.providers.azureTranslate },
      azureSpeech: { ...state.providers.azureSpeech },
      cacheHit: { ...state.providers.cacheHit },
    },
    geminiCallsToday,
    gemini429Today,
    geminiRpmLast60s: geminiRollingTimestamps.length,
    offloadedCallsToday,
    cacheSavedToday,
    totalSavedFromGemini,
    offloadRatioPct,
    models,
    keys: keysCopy,
  };
}

export function subscribeDailyQuota(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetDailyQuotaTracker(nowMs = Date.now()): void {
  cachedState = createEmptyState(getPacificDateString(nowMs));
  geminiRollingTimestamps = [];
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(DAILY_QUOTA_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
  emitChange();
}
