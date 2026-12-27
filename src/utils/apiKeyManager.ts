import type {
  ApiKeyState,
  KeyEffectiveVisualState,
  KeyPoolStatus,
  StoredApiKey,
  SystemKeyMeta,
} from '../types';

export const SYSTEM_KEY_ID = 'system';
export const API_KEY_STORAGE_KEY = 'khmer_studio_gemini_keys_v1';
export const DEFAULT_COOLDOWN_SEC = 15 * 60; // 15 minutes default when 429 omits retryDelay
export const TEST_KEY_429_COOLDOWN_SEC = 60; // 60 seconds default when manual key test hits 429 without retryDelay
export const MAX_POOL_KEYS = 200;

export const DEFAULT_SYSTEM_KEY_META: SystemKeyMeta = {
  status: 'ready',
};

export const DEFAULT_API_KEY_STATE: ApiKeyState = {
  keys: [],
  activeKeyId: SYSTEM_KEY_ID,
  autoRotateOn429: true,
  systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
};

/**
 * Masks the middle characters of an API key for safe display (e.g. AIzaSy...8x9Q).
 */
export function maskApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 10) {
    if (trimmed.length <= 4) return '••••';
    return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

function migrateLegacyStatus(raw: unknown): KeyPoolStatus {
  if (raw === 'cooldown' || raw === 'rate_limited') return 'cooldown';
  if (raw === 'invalid') return 'invalid';
  return 'ready';
}

function normalizeCooldownUntil(raw: unknown, status: KeyPoolStatus): number | undefined {
  if (status !== 'cooldown') return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  return undefined;
}

const MAX_MODEL_COOLDOWN_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Sanitizes persisted per-model cooldown expiry timestamps (`model -> epochMs`),
 * dropping malformed entries and automatically pruning timestamps that already expired.
 */
export function sanitizeModelCooldowns(
  raw: unknown,
  nowMs: number = Date.now()
): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [model, until] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 24) break;
    const cleanModel = model.trim().toLowerCase();
    if (!cleanModel || cleanModel.length > 80) continue;
    if (
      typeof until === 'number' &&
      Number.isFinite(until) &&
      until > nowMs &&
      until <= nowMs + MAX_MODEL_COOLDOWN_HORIZON_MS
    ) {
      out[cleanModel] = Math.round(until);
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Loads persisted BYOK key pool safely from localStorage (migrating v1 entries cleanly).
 */
export function loadApiKeyState(): ApiKeyState {
  if (typeof window === 'undefined' || !window.localStorage) {
    return DEFAULT_API_KEY_STATE;
  }
  try {
    const raw = window.localStorage.getItem(API_KEY_STORAGE_KEY);
    if (!raw) return DEFAULT_API_KEY_STATE;
    const parsed = JSON.parse(raw) as
      | (Partial<ApiKeyState> & {
          keys?: Array<Record<string, unknown>>;
        })
      | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return DEFAULT_API_KEY_STATE;
    }

    const seenKeys = new Set<string>();
    const validKeys: StoredApiKey[] = [];
    const nowMs = Date.now();

    if (Array.isArray(parsed.keys)) {
      for (const item of parsed.keys) {
        if (validKeys.length >= MAX_POOL_KEYS) break;
        if (!item || typeof item.key !== 'string') continue;
        const cleanKey = item.key.trim();
        if (cleanKey.length < 10 || /[\r\n]/.test(cleanKey) || seenKeys.has(cleanKey)) {
          continue;
        }
        seenKeys.add(cleanKey);

        const rawStatus = migrateLegacyStatus(item.status ?? item.lastStatus);
        const rawCooldownUntil = normalizeCooldownUntil(item.cooldownUntil, rawStatus);
        const isExpiredCooldown =
          rawStatus === 'cooldown' && (!rawCooldownUntil || rawCooldownUntil <= nowMs);
        const status: KeyPoolStatus = isExpiredCooldown ? 'ready' : rawStatus;
        const cooldownUntil = status === 'cooldown' ? rawCooldownUntil : undefined;
        const modelCooldowns = sanitizeModelCooldowns(item.modelCooldowns, nowMs);
        validKeys.push({
          id:
            typeof item.id === 'string' && item.id.trim()
              ? item.id
              : `key_${Date.now()}_${validKeys.length}`,
          label:
            typeof item.label === 'string' && item.label.trim()
              ? item.label.trim().slice(0, 60)
              : `Key #${validKeys.length + 1}`,
          key: cleanKey,
          addedAt:
            typeof item.addedAt === 'string' ? item.addedAt : new Date().toISOString(),
          status,
          cooldownUntil,
          lastError:
            status === 'ready'
              ? undefined
              : typeof item.lastError === 'string'
                ? item.lastError
                : undefined,
          ...(modelCooldowns ? { modelCooldowns } : {}),
        });
      }
    }

    const sysRaw = parsed.systemKeyMeta as Partial<SystemKeyMeta> | undefined;
    const sysStatus = migrateLegacyStatus(sysRaw?.status);
    const systemKeyMeta: SystemKeyMeta = {
      status: sysStatus,
      cooldownUntil: normalizeCooldownUntil(sysRaw?.cooldownUntil, sysStatus),
      lastError: typeof sysRaw?.lastError === 'string' ? sysRaw.lastError : undefined,
    };

    const activeExists =
      parsed.activeKeyId === SYSTEM_KEY_ID ||
      validKeys.some((k) => k.id === parsed.activeKeyId);

    const groqList = getOrderedGroqApiKeys({
      groqApiKey: sanitizeGroqApiKey(parsed.groqApiKey),
      groqApiKeys: Array.isArray(parsed.groqApiKeys)
        ? parsed.groqApiKeys.filter((v): v is string => typeof v === 'string')
        : undefined,
    });
    const groqApiKey = groqList[0];
    const azureSpeechKey = sanitizeAzureSpeechKey(parsed.azureSpeechKey);
    const azureSpeechRegion = sanitizeAzureSpeechRegion(parsed.azureSpeechRegion);

    return {
      keys: validKeys,
      activeKeyId:
        activeExists && typeof parsed.activeKeyId === 'string'
          ? parsed.activeKeyId
          : SYSTEM_KEY_ID,
      autoRotateOn429:
        typeof parsed.autoRotateOn429 === 'boolean' ? parsed.autoRotateOn429 : true,
      systemKeyMeta,
      ...(groqApiKey ? { groqApiKey } : {}),
      ...(groqList.length > 1 ? { groqApiKeys: groqList } : {}),
      ...(azureSpeechKey ? { azureSpeechKey } : {}),
      ...(azureSpeechRegion ? { azureSpeechRegion } : {}),
    };
  } catch {
    return DEFAULT_API_KEY_STATE;
  }
}

export const MAX_GROQ_POOL_KEYS = 100;

/**
 * Sanitizes an optional personal Groq API key for storage (trim, <= 256 chars, no whitespace/newlines).
 */
export function sanitizeGroqApiKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /[\s\r\n]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Validates basic format of a personal Groq API key (trimmed length >= 20, no whitespace, starts with gsk_).
 */
export function isValidGroqApiKeyFormat(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.length >= 20 &&
    trimmed.length <= 256 &&
    !/[\s\r\n]/.test(trimmed) &&
    trimmed.startsWith('gsk_')
  );
}

/**
 * Parses 1–5 personal Groq API keys pasted on separate lines, commas, or spaces.
 */
export function parseGroqApiKeysInput(rawInput: string): {
  keys: string[];
  invalidCount: number;
  duplicateCount: number;
  overflowCount: number;
} {
  const tokens = (rawInput || '')
    .split(/[\r\n,;]+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const keys: string[] = [];
  let invalidCount = 0;
  let duplicateCount = 0;
  let overflowCount = 0;

  for (const token of tokens) {
    // Allow optional label prefixes like "Groq 1: gsk_..."
    const gskMatch = token.match(/\bgsk_[A-Za-z0-9_-]{16,}\b/);
    const candidate = gskMatch ? gskMatch[0] : token;
    if (!isValidGroqApiKeyFormat(candidate)) {
      invalidCount += 1;
      continue;
    }
    if (seen.has(candidate)) {
      duplicateCount += 1;
      continue;
    }
    if (keys.length >= MAX_GROQ_POOL_KEYS) {
      overflowCount += 1;
      continue;
    }
    seen.add(candidate);
    keys.push(candidate);
  }

  return { keys, invalidCount, duplicateCount, overflowCount };
}

/**
 * Returns up to 5 deduplicated personal Groq API keys ordered with primary `groqApiKey` first.
 */
export function getOrderedGroqApiKeys(
  state?: Pick<ApiKeyState, 'groqApiKey' | 'groqApiKeys'> | null
): string[] {
  if (!state) return [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  const pushValid = (candidate: unknown) => {
    if (ordered.length >= MAX_GROQ_POOL_KEYS) return;
    const clean = sanitizeGroqApiKey(candidate);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    ordered.push(clean);
  };
  pushValid(state.groqApiKey);
  if (Array.isArray(state.groqApiKeys)) {
    for (const k of state.groqApiKeys) pushValid(k);
  }
  return ordered;
}

/**
 * Sanitizes an optional personal Azure Speech F0 subscription key (16..256 chars, no whitespace).
 */
export function sanitizeAzureSpeechKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 16 || trimmed.length > 256 || /[\s\r\n]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function isValidAzureSpeechKeyFormat(raw: string): boolean {
  return Boolean(sanitizeAzureSpeechKey(raw));
}

/**
 * Sanitizes an Azure Speech region slug (e.g. 'southeastasia', 'eastus', 'eastasia').
 */
export function sanitizeAzureSpeechRegion(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!/^[a-z0-9]{2,32}$/.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function isValidAzureSpeechRegion(raw: string): boolean {
  return Boolean(sanitizeAzureSpeechRegion(raw));
}

export function saveApiKeyState(state: ApiKeyState): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(API_KEY_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export interface KeyCandidate {
  id: string;
  label: string;
  apiKey: string | null; // null => use default server environment key
  status: KeyPoolStatus;
  cooldownUntil?: number;
  lastError?: string;
}

/**
 * Resolves the effective pool availability ('ready' | 'cooldown' | 'invalid') at a given timestamp.
 * Automatically recovers expired cooldowns back to 'ready'.
 */
export function resolvePoolStatus(
  status: KeyPoolStatus,
  cooldownUntil: number | undefined,
  nowMs: number = Date.now()
): KeyPoolStatus {
  if (status === 'invalid') return 'invalid';
  if (status === 'cooldown') {
    if (cooldownUntil && cooldownUntil > nowMs) {
      return 'cooldown';
    }
    return 'ready';
  }
  return 'ready';
}

/**
 * Resolves the 4-state UI badge for any key card:
 * - 'invalid'  -> Gray (400/403 key error)
 * - 'cooldown' -> Orange/Red (429 rate-limited with countdown)
 * - 'active'   -> Blue (currently selected & ready)
 * - 'ready'    -> Green (standby & ready to take over)
 */
export function getKeyVisualState(
  isActive: boolean,
  status: KeyPoolStatus,
  cooldownUntil: number | undefined,
  nowMs: number = Date.now()
): KeyEffectiveVisualState {
  const effective = resolvePoolStatus(status, cooldownUntil, nowMs);
  if (effective === 'invalid') return 'invalid';
  if (effective === 'cooldown') return 'cooldown';
  return isActive ? 'active' : 'ready';
}

export function getAllPoolCandidates(state: ApiKeyState): KeyCandidate[] {
  const sysMeta = state.systemKeyMeta ?? DEFAULT_SYSTEM_KEY_META;
  return [
    {
      id: SYSTEM_KEY_ID,
      label: 'Key mặc định',
      apiKey: null,
      status: sysMeta.status,
      cooldownUntil: sysMeta.cooldownUntil,
      lastError: sysMeta.lastError,
    },
    ...state.keys.map((k) => ({
      id: k.id,
      label: k.label,
      apiKey: k.key,
      status: k.status,
      cooldownUntil: k.cooldownUntil,
      lastError: k.lastError,
    })),
  ];
}

export function getActiveKeyCandidate(state: ApiKeyState): KeyCandidate {
  const all = getAllPoolCandidates(state);
  return all.find((c) => c.id === state.activeKeyId) ?? all[0];
}

/**
 * Builds the ordered rotation ring starting at activeKeyId and wrapping around cleanly.
 */
export function buildKeyRotationOrder(state: ApiKeyState): KeyCandidate[] {
  const allCandidates = getAllPoolCandidates(state);
  const activeIdx = Math.max(
    0,
    allCandidates.findIndex((c) => c.id === state.activeKeyId)
  );
  return [
    ...allCandidates.slice(activeIdx),
    ...allCandidates.slice(0, activeIdx),
  ];
}

/**
 * Picks the initial candidate to run a request with:
 * - Prefers activeKeyId if it is ready (or auto-rotate is off).
 * - If activeKeyId is currently in cooldown or invalid and autoRotateOn429 is ON,
 *   proactively starts on the next ready key in the pool to avoid wasted 429/403 calls!
 */
export function pickInitialKeyCandidate(
  state: ApiKeyState,
  nowMs: number = Date.now()
): { candidate: KeyCandidate; rotatedFrom?: KeyCandidate } {
  const active = getActiveKeyCandidate(state);
  const activeStatus = resolvePoolStatus(active.status, active.cooldownUntil, nowMs);
  if (activeStatus === 'ready' || !state.autoRotateOn429) {
    return { candidate: active };
  }

  const next = findNextAvailableKey(state, new Set([active.id]), nowMs);
  if (next) {
    return { candidate: next, rotatedFrom: active };
  }
  return { candidate: active };
}

/**
 * Finds the next untried candidate in the pool that is READY (skipping 'invalid' 400/403
 * keys and skipping keys still inside their cooldown window).
 */
export function findNextAvailableKey(
  state: ApiKeyState,
  triedKeyIds: Set<string>,
  nowMs: number = Date.now()
): KeyCandidate | null {
  if (!state.autoRotateOn429) return null;
  const ordered = buildKeyRotationOrder(state);
  for (const candidate of ordered) {
    if (triedKeyIds.has(candidate.id)) continue;
    const effective = resolvePoolStatus(candidate.status, candidate.cooldownUntil, nowMs);
    if (effective === 'ready') {
      return candidate;
    }
  }
  return null;
}

/**
 * Returns all currently READY candidates in rotation order (starting from activeKeyId).
 */
export function getReadyPoolCandidates(
  state: ApiKeyState,
  nowMs: number = Date.now()
): KeyCandidate[] {
  const ordered = buildKeyRotationOrder(state);
  return ordered.filter(
    (c) => resolvePoolStatus(c.status, c.cooldownUntil, nowMs) === 'ready'
  );
}

/**
 * Picks a READY candidate using Round-Robin load balancing across the healthy key pool
 * so parallel TTS workers distribute RPM evenly across multiple keys.
 * Falls back to standard active key selection when auto-rotate is off or only 1 key is ready.
 */
export function pickRoundRobinKeyCandidate(
  state: ApiKeyState,
  cursorIndex: number,
  nowMs: number = Date.now()
): KeyCandidate {
  if (!state.autoRotateOn429) {
    return getActiveKeyCandidate(state);
  }
  const ready = getReadyPoolCandidates(state, nowMs);
  if (ready.length === 0) {
    return getActiveKeyCandidate(state);
  }
  const safeIdx = ((Math.floor(cursorIndex) % ready.length) + ready.length) % ready.length;
  return ready[safeIdx];
}

// =============================================================================
// Lightweight In-RAM Least-Busy Key Leasing & 60s Sliding-Window RPM Tracker
// =============================================================================

const KEY_RPM_WINDOW_MS = 60_000;

interface KeyLoadEntry {
  inFlightCount: number;
  recentRequestTimestamps: number[];
}

const keyLoadTracker = new Map<string, KeyLoadEntry>();

function pruneKeyLoadTimestamps(entry: KeyLoadEntry, nowMs: number): void {
  const cutoff = nowMs - KEY_RPM_WINDOW_MS;
  while (entry.recentRequestTimestamps.length > 0 && entry.recentRequestTimestamps[0] < cutoff) {
    entry.recentRequestTimestamps.shift();
  }
}

export function getKeyLoadStats(
  keyId: string,
  nowMs: number = Date.now()
): { inFlightCount: number; recentRpmCount: number } {
  const entry = keyLoadTracker.get(keyId);
  if (!entry) {
    return { inFlightCount: 0, recentRpmCount: 0 };
  }
  pruneKeyLoadTimestamps(entry, nowMs);
  return {
    inFlightCount: Math.max(0, entry.inFlightCount),
    recentRpmCount: entry.recentRequestTimestamps.length,
  };
}

/**
 * Acquires an in-flight execution lease for a key and records a timestamp in its 60s sliding RPM window.
 * Must always be paired with `releaseKeyLease(keyId)` inside a `finally` block.
 */
export function acquireKeyLease(keyId: string, nowMs: number = Date.now()): void {
  let entry = keyLoadTracker.get(keyId);
  if (!entry) {
    entry = { inFlightCount: 0, recentRequestTimestamps: [] };
    keyLoadTracker.set(keyId, entry);
  }
  pruneKeyLoadTimestamps(entry, nowMs);
  entry.inFlightCount += 1;
  entry.recentRequestTimestamps.push(nowMs);
}

/**
 * Releases an in-flight execution lease for a key (never drops below 0).
 */
export function releaseKeyLease(keyId: string): void {
  const entry = keyLoadTracker.get(keyId);
  if (!entry) return;
  entry.inFlightCount = Math.max(0, entry.inFlightCount - 1);
}

/**
 * Clears in-RAM key load tracking (used in unit tests).
 */
export function resetKeyLoadTracker(): void {
  keyLoadTracker.clear();
}

/**
 * Orders READY candidates by least-busy first:
 * 1) Lowest `inFlightCount` (prefers idle keys with `inFlightCount === 0`),
 * 2) Fewest requests fired in the last 60 seconds (proactive RPM balancing),
 * 3) Preserves original rotation order on exact ties.
 */
export function rankCandidatesByLeastBusy(
  candidates: KeyCandidate[],
  nowMs: number = Date.now()
): KeyCandidate[] {
  if (candidates.length <= 1) return [...candidates];
  return candidates
    .map((candidate, index) => {
      const stats = getKeyLoadStats(candidate.id, nowMs);
      return { candidate, index, ...stats };
    })
    .sort((a, b) => {
      if (a.inFlightCount !== b.inFlightCount) {
        return a.inFlightCount - b.inFlightCount;
      }
      if (a.recentRpmCount !== b.recentRpmCount) {
        return a.recentRpmCount - b.recentRpmCount;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.candidate);
}

/**
 * Computes the earliest timestamp (epoch ms) when any cooling key in the pool recovers.
 */
export function getEarliestCooldownRecoveryMs(
  state: ApiKeyState,
  nowMs: number = Date.now()
): number | undefined {
  const all = getAllPoolCandidates(state);
  let earliest: number | undefined;
  for (const c of all) {
    if (c.status === 'cooldown' && c.cooldownUntil && c.cooldownUntil > nowMs) {
      if (earliest === undefined || c.cooldownUntil < earliest) {
        earliest = c.cooldownUntil;
      }
    }
  }
  return earliest;
}

/**
 * Pure helper to update a specific key's status (supports both system key & custom keys).
 */
export function updatePoolKeyStatus(
  state: ApiKeyState,
  keyId: string,
  status: KeyPoolStatus,
  options?: { cooldownUntil?: number; lastError?: string; clearModelCooldowns?: boolean }
): ApiKeyState {
  const cooldownUntil = status === 'cooldown' ? options?.cooldownUntil : undefined;
  const lastError = status === 'ready' ? undefined : options?.lastError;

  if (keyId === SYSTEM_KEY_ID) {
    return {
      ...state,
      systemKeyMeta: {
        status,
        cooldownUntil,
        lastError,
      },
    };
  }

  return {
    ...state,
    keys: state.keys.map((k) =>
      k.id === keyId
        ? {
            ...k,
            status,
            cooldownUntil,
            lastError,
            ...(options?.clearModelCooldowns ? { modelCooldowns: undefined } : {}),
          }
        : k
    ),
  };
}

/**
 * Pure helper to record or clear a persistent per-model cooldown expiry timestamp on a custom key,
 * automatically pruning any timestamps that have already expired at `nowMs`.
 * Returns the original `state` reference unchanged when no update is needed (zero wasted renders/syncs).
 */
export function updatePoolKeyModelCooldown(
  state: ApiKeyState,
  keyId: string,
  modelName: string,
  cooldownUntilMs: number | undefined,
  nowMs: number = Date.now()
): ApiKeyState {
  if (keyId === SYSTEM_KEY_ID) return state;
  const cleanModel = modelName.trim().toLowerCase().replace(/^models\//, '');
  if (!cleanModel) return state;

  const targetIdx = state.keys.findIndex((k) => k.id === keyId);
  if (targetIdx < 0) return state;
  const target = state.keys[targetIdx];

  const prevMap = target.modelCooldowns ?? {};
  const nextMap: Record<string, number> = {};
  for (const [m, until] of Object.entries(prevMap)) {
    if (m === cleanModel) continue;
    if (typeof until === 'number' && Number.isFinite(until) && until > nowMs) {
      nextMap[m] = Math.round(until);
    }
  }
  if (
    typeof cooldownUntilMs === 'number' &&
    Number.isFinite(cooldownUntilMs) &&
    cooldownUntilMs > nowMs
  ) {
    nextMap[cleanModel] = Math.round(cooldownUntilMs);
  }

  const prevKeys = Object.keys(prevMap);
  const nextKeys = Object.keys(nextMap);
  const unchanged =
    prevKeys.length === nextKeys.length &&
    nextKeys.every((m) => prevMap[m] === nextMap[m]);
  if (unchanged) return state;

  const nextKey: StoredApiKey = {
    ...target,
    modelCooldowns: nextKeys.length > 0 ? nextMap : undefined,
  };
  const nextKeysArr = [...state.keys];
  nextKeysArr[targetIdx] = nextKey;
  return {
    ...state,
    keys: nextKeysArr,
  };
}

/**
 * Computes the pool status breakdown counts for UI summary badges.
 */
export function summarizePoolHealth(
  state: ApiKeyState,
  nowMs: number = Date.now()
): { total: number; ready: number; cooldown: number; invalid: number } {
  const all = getAllPoolCandidates(state);
  let ready = 0;
  let cooldown = 0;
  let invalid = 0;
  for (const c of all) {
    const eff = resolvePoolStatus(c.status, c.cooldownUntil, nowMs);
    if (eff === 'ready') ready += 1;
    else if (eff === 'cooldown') cooldown += 1;
    else invalid += 1;
  }
  return { total: all.length, ready, cooldown, invalid };
}

/**
 * Extracts a retry-after wait duration (in seconds) from Gemini API error payloads/messages.
 */
export function parseRetryAfterSeconds(detail: string | undefined): number | undefined {
  if (!detail) return undefined;
  const secPatterns = [
    /retry\s+in\s+([0-9]+(?:\.[0-9]+)?)\s*s/i,
    /retryDelay["']?\s*[:=]\s*["']?([0-9]+(?:\.[0-9]+)?)s/i,
    /after\s+([0-9]+)\s*(?:seconds|sec|s\b)/i,
  ];
  for (const regex of secPatterns) {
    const match = detail.match(regex);
    if (match?.[1]) {
      const num = Math.ceil(Number(match[1]));
      if (Number.isFinite(num) && num > 0 && num < 86400) {
        return num;
      }
    }
  }
  const minMatch = detail.match(/retryDelay["']?\s*[:=]\s*["']?([0-9]+(?:\.[0-9]+)?)m/i);
  if (minMatch?.[1]) {
    const num = Math.ceil(Number(minMatch[1]) * 60);
    if (Number.isFinite(num) && num > 0 && num < 86400) {
      return num;
    }
  }
  return undefined;
}

/**
 * Formats remaining milliseconds into a readable MM:SS or HH:MM:SS countdown string.
 */
export function formatCountdownMs(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export interface BulkImportParseResult {
  added: StoredApiKey[];
  duplicateCount: number;
  invalidLineCount: number;
  truncatedByLimit: boolean;
}

/**
 * Parses a multi-line pasted list of API keys.
 * Supports BOTH:
 *   - `AIzaSy...`
 *   - `Tên gợi nhớ | AIzaSy...`
 * Filters blank lines, trims whitespace, deduplicates against existing keys and within batch.
 */
export function parseBulkApiKeys(
  rawText: string,
  existingKeys: StoredApiKey[],
  nowIso: string = new Date().toISOString()
): BulkImportParseResult {
  const seen = new Set(existingKeys.map((k) => k.key.trim()));
  const added: StoredApiKey[] = [];
  let duplicateCount = 0;
  let invalidLineCount = 0;
  let truncatedByLimit = false;

  const lines = rawText.split(/\r?\n/);
  let nextSeq = existingKeys.length + 1;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;

    let label = '';
    let keyVal = '';

    const pipeIdx = rawLine.indexOf('|');
    if (pipeIdx !== -1) {
      label = rawLine.slice(0, pipeIdx).trim().slice(0, 60);
      keyVal = rawLine.slice(pipeIdx + 1).trim();
    } else {
      keyVal = rawLine;
    }

    // Strip wrapping quotes if pasted from CSV/JSON
    keyVal = keyVal.replace(/^["'`]+|["'`,;]+$/g, '').trim();

    if (keyVal.length < 16 || /\s/.test(keyVal)) {
      invalidLineCount += 1;
      continue;
    }

    if (seen.has(keyVal)) {
      duplicateCount += 1;
      continue;
    }

    if (existingKeys.length + added.length >= MAX_POOL_KEYS) {
      truncatedByLimit = true;
      break;
    }

    seen.add(keyVal);
    added.push({
      id: `key_${Date.now()}_${nextSeq}_${Math.random().toString(36).slice(2, 6)}`,
      label: label || `Key #${nextSeq}`,
      key: keyVal,
      addedAt: nowIso,
      status: 'ready',
    });
    nextSeq += 1;
  }

  return { added, duplicateCount, invalidLineCount, truncatedByLimit };
}

export interface ApiKeyBackupPayload {
  schemaVersion: 1;
  app: 'khmer-ai-voice-studio-pro';
  exportedAt: string;
  autoRotateOn429: boolean;
  keys: Array<{
    label: string;
    key: string;
  }>;
  groqApiKey?: string;
  groqApiKeys?: string[];
  azureSpeechKey?: string;
  azureSpeechRegion?: string;
}

/**
 * Serializes ONLY user BYOK keys (never server environment secrets) into a portable JSON backup.
 */
export function buildApiKeysBackupJson(state: ApiKeyState): string {
  const groqList = getOrderedGroqApiKeys(state);
  const cleanGroqKey = groqList[0];
  const cleanAzKey = sanitizeAzureSpeechKey(state.azureSpeechKey);
  const cleanAzRegion = sanitizeAzureSpeechRegion(state.azureSpeechRegion);
  const payload: ApiKeyBackupPayload = {
    schemaVersion: 1,
    app: 'khmer-ai-voice-studio-pro',
    exportedAt: new Date().toISOString(),
    autoRotateOn429: state.autoRotateOn429,
    keys: state.keys.map((k) => ({
      label: k.label,
      key: k.key,
    })),
    ...(cleanGroqKey ? { groqApiKey: cleanGroqKey } : {}),
    ...(groqList.length > 1 ? { groqApiKeys: groqList } : {}),
    ...(cleanAzKey ? { azureSpeechKey: cleanAzKey } : {}),
    ...(cleanAzRegion ? { azureSpeechRegion: cleanAzRegion } : {}),
  };
  return JSON.stringify(payload, null, 2);
}

export interface BackupRestoreResult {
  ok: true;
  added: StoredApiKey[];
  duplicateCount: number;
  invalidCount: number;
  autoRotateOn429?: boolean;
  groqApiKey?: string;
  groqApiKeys?: string[];
  azureSpeechKey?: string;
  azureSpeechRegion?: string;
}

export interface BackupRestoreError {
  ok: false;
  error: string;
}

/**
 * Validates and parses a JSON backup file cleanly without trusting arbitrary fields.
 */
export function parseApiKeysBackupJson(
  rawJson: string,
  existingKeys: StoredApiKey[],
  nowIso: string = new Date().toISOString()
): BackupRestoreResult | BackupRestoreError {
  if (rawJson.length > 512 * 1024) {
    return { ok: false, error: 'File sao lưu quá lớn (tối đa 512 KB).' };
  }

  const cleanedJson = rawJson
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleanedJson);
  } catch {
    return { ok: false, error: 'File JSON không hợp lệ hoặc bị hỏng cú pháp.' };
  }

  // Support either { keys: [...] } object or bare array [...]
  let rawEntries: unknown[];
  let autoRotateOn429: boolean | undefined;
  let groqApiKey: string | undefined;
  let groqApiKeys: string[] | undefined;
  let azureSpeechKey: string | undefined;
  let azureSpeechRegion: string | undefined;

  if (Array.isArray(parsed)) {
    rawEntries = parsed;
  } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).keys)) {
    const obj = parsed as Record<string, unknown>;
    rawEntries = obj.keys as unknown[];
    if (typeof obj.autoRotateOn429 === 'boolean') {
      autoRotateOn429 = obj.autoRotateOn429;
    }
    const mergedGroq = getOrderedGroqApiKeys({
      groqApiKey: sanitizeGroqApiKey(obj.groqApiKey),
      groqApiKeys: Array.isArray(obj.groqApiKeys)
        ? obj.groqApiKeys.filter((v): v is string => typeof v === 'string')
        : undefined,
    });
    if (mergedGroq.length > 0) {
      groqApiKey = mergedGroq[0];
      if (mergedGroq.length > 1) groqApiKeys = mergedGroq;
    }
    azureSpeechKey = sanitizeAzureSpeechKey(obj.azureSpeechKey);
    azureSpeechRegion = sanitizeAzureSpeechRegion(obj.azureSpeechRegion);
  } else {
    return {
      ok: false,
      error: 'Cấu trúc file JSON không đúng định dạng danh sách API Key.',
    };
  }

  const seen = new Set(existingKeys.map((k) => k.key.trim()));
  const added: StoredApiKey[] = [];
  let duplicateCount = 0;
  let invalidCount = 0;
  let nextSeq = existingKeys.length + 1;

  for (const entry of rawEntries) {
    if (existingKeys.length + added.length >= MAX_POOL_KEYS) break;

    let label = '';
    let keyVal = '';

    if (typeof entry === 'string') {
      keyVal = entry.trim();
    } else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      if (typeof rec.key === 'string') keyVal = rec.key.trim();
      if (typeof rec.label === 'string') label = rec.label.trim().slice(0, 60);
    }

    if (!keyVal || keyVal.length < 16 || /[\s\r\n]/.test(keyVal)) {
      invalidCount += 1;
      continue;
    }

    if (seen.has(keyVal)) {
      duplicateCount += 1;
      continue;
    }

    seen.add(keyVal);
    added.push({
      id: `key_${Date.now()}_${nextSeq}_${Math.random().toString(36).slice(2, 6)}`,
      label: label || `Key #${nextSeq}`,
      key: keyVal,
      addedAt: nowIso,
      status: 'ready',
    });
    nextSeq += 1;
  }

  return {
    ok: true,
    added,
    duplicateCount,
    invalidCount,
    autoRotateOn429,
    ...(groqApiKey ? { groqApiKey } : {}),
    ...(groqApiKeys ? { groqApiKeys } : {}),
    ...(azureSpeechKey ? { azureSpeechKey } : {}),
    ...(azureSpeechRegion ? { azureSpeechRegion } : {}),
  };
}

// =============================================================================
// Key Pool Daily Capacity Estimator & Concurrent Batch Key Tester (Max 3)
// =============================================================================

// Capacity cannot be computed from key count; quota is shared by project/model.
export const MAX_CONCURRENT_KEY_TESTS = 3;

export interface KeyPoolCapacityEstimate {
  readyKeys: number;
  estimatedShortVideosPerDay: number | null;
  summaryText: string;
}

/**
 * Estimates daily short-video throughput for the currently ready Gemini API key pool.
 */
export function estimateKeyPoolDailyCapacity(
  readyKeyCount: number
): KeyPoolCapacityEstimate {
  const safeReady = Number.isFinite(readyKeyCount)
    ? Math.max(0, Math.floor(readyKeyCount))
    : 0;
  const estimatedShortVideosPerDay = null;

  if (safeReady === 0) {
    return {
      readyKeys: 0,
      estimatedShortVideosPerDay: null,
      summaryText:
        'Chưa có Key sẵn sàng — kiểm tra hạn mức và cấu hình project trong Google AI Studio.',
    };
  }

  return {
    readyKeys: safeReady,
    estimatedShortVideosPerDay,
    summaryText: `Có ${safeReady} Key chưa bị đánh dấu lỗi. Công suất thực tế phụ thuộc quota project/model và số lượt gọi mỗi video.`,
  };
}

export interface ConcurrentKeyTestOptions<TItem, TResult> {
  concurrency?: number;
  /** Optional minimum pacing delay in milliseconds between consecutive test starts (default 0). */
  delayBetweenStartsMs?: number;
  /** Allow skipped tasks to complete immediately after a rate-limit circuit opens. */
  shouldPace?: () => boolean;
  /** Optional sleep implementation for deterministic unit testing. */
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  onItemComplete?: (
    completed: number,
    total: number,
    result: TResult,
    item: TItem
  ) => void;
}

/**
 * Runs asynchronous key health checks with bounded concurrency (capped at 3 concurrent requests)
 * and optional pacing delay between starts to avoid self-inflicted 429 cascades on large vaults.
 */
export async function runConcurrentKeyTests<TItem, TResult>(
  items: readonly TItem[],
  tester: (item: TItem, index: number) => Promise<TResult>,
  options?: ConcurrentKeyTestOptions<TItem, TResult>
): Promise<TResult[]> {
  const total = items.length;
  if (total === 0) return [];

  const requestedConcurrency = options?.concurrency ?? MAX_CONCURRENT_KEY_TESTS;
  const concurrency = Math.max(
    1,
    Math.min(MAX_CONCURRENT_KEY_TESTS, Math.floor(requestedConcurrency), total)
  );
  const delayBetweenStartsMs =
    typeof options?.delayBetweenStartsMs === 'number' &&
    Number.isFinite(options.delayBetweenStartsMs) &&
    options.delayBetweenStartsMs > 0
      ? Math.floor(options.delayBetweenStartsMs)
      : 0;
  const sleepFn =
    options?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const results = new Array<TResult>(total);
  let nextIndex = 0;
  let completed = 0;
  let startGate: Promise<void> = Promise.resolve();

  const acquireStartSlot = async (itemIndex: number): Promise<boolean> => {
    if (options?.signal?.aborted) return false;
    if (delayBetweenStartsMs <= 0 || itemIndex === 0 || options?.shouldPace?.() === false) return true;
    let releaseNext!: () => void;
    const prevGate = startGate;
    startGate = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    await prevGate;
    try {
      if (options?.signal?.aborted) return false;
      await sleepFn(delayBetweenStartsMs);
      return !options?.signal?.aborted;
    } finally {
      releaseNext();
    }
  };

  const worker = async (): Promise<void> => {
    while (true) {
      if (options?.signal?.aborted) return;
      const currentIdx = nextIndex;
      if (currentIdx >= total) return;
      nextIndex += 1;

      const canStart = await acquireStartSlot(currentIdx);
      if (!canStart) return;

      const item = items[currentIdx];
      const result = await tester(item, currentIdx);
      results[currentIdx] = result;
      completed += 1;
      options?.onItemComplete?.(completed, total, result, item);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

// =============================================================================
// API Key Vault Filter Pills, Instant Search & System Key Display State Helpers
// =============================================================================

export type ApiKeyStatusFilter = 'all' | 'ready' | 'error';
export type SystemKeyDisplayStatus = 'unconfigured' | KeyPoolStatus;

/**
 * Resolves the UI status of the default server system key.
 * Never reports 'ready' when GEMINI_API_KEY is not configured on the server.
 */
export function resolveSystemKeyDisplayStatus(
  hasSystemEnvKey: boolean,
  systemKeyMeta: SystemKeyMeta | undefined,
  nowMs: number = Date.now()
): SystemKeyDisplayStatus {
  if (!hasSystemEnvKey) return 'unconfigured';
  return resolvePoolStatus(
    systemKeyMeta?.status ?? 'ready',
    systemKeyMeta?.cooldownUntil,
    nowMs
  );
}

/**
 * Returns true if a key is currently unusable ('invalid' or active 'cooldown').
 */
export function isPoolKeyInErrorState(
  status: KeyPoolStatus,
  cooldownUntil: number | undefined,
  nowMs: number = Date.now()
): boolean {
  const effective = resolvePoolStatus(status, cooldownUntil, nowMs);
  return effective === 'invalid' || effective === 'cooldown';
}

export interface ApiKeyVaultCounts {
  totalCount: number;
  readyCount: number;
  errorCount: number;
  cooldownCount: number;
  invalidCount: number;
  customTotalCount: number;
  customReadyCount: number;
  customErrorCount: number;
  customCooldownCount: number;
  customInvalidCount: number;
  systemConfigured: boolean;
  systemStatus: SystemKeyDisplayStatus;
}

export interface PartitionedProblemCustomKeyIds {
  invalidKeyIds: string[];
  cooldownKeyIds: string[];
  allProblemKeyIds: string[];
}

/**
 * Separates personal BYOK keys that are permanently broken ('invalid' 400/403)
 * from healthy keys temporarily resting on 429 rate-limit cooldown.
 * Bulk deletion MUST only ever target `invalidKeyIds`, preserving `cooldownKeyIds`.
 */
export function partitionProblemCustomKeyIds(
  keys: readonly StoredApiKey[],
  nowMs: number = Date.now()
): PartitionedProblemCustomKeyIds {
  const invalidKeyIds: string[] = [];
  const cooldownKeyIds: string[] = [];

  for (const item of keys) {
    const eff = resolvePoolStatus(item.status, item.cooldownUntil, nowMs);
    if (eff === 'invalid') {
      invalidKeyIds.push(item.id);
    } else if (eff === 'cooldown') {
      cooldownKeyIds.push(item.id);
    }
  }

  return {
    invalidKeyIds,
    cooldownKeyIds,
    allProblemKeyIds: [...invalidKeyIds, ...cooldownKeyIds],
  };
}

/**
 * Computes consistent filter-pill counts for the API Key Vault and Sidebar.
 * An unconfigured system key is excluded from both readyCount and errorCount.
 */
export function summarizeApiKeyVaultCounts(
  state: ApiKeyState,
  hasSystemEnvKey: boolean,
  nowMs: number = Date.now()
): ApiKeyVaultCounts {
  const systemStatus = resolveSystemKeyDisplayStatus(
    hasSystemEnvKey,
    state.systemKeyMeta,
    nowMs
  );

  let customReadyCount = 0;
  let customCooldownCount = 0;
  let customInvalidCount = 0;

  for (const item of state.keys) {
    const eff = resolvePoolStatus(item.status, item.cooldownUntil, nowMs);
    if (eff === 'ready') customReadyCount += 1;
    else if (eff === 'cooldown') customCooldownCount += 1;
    else customInvalidCount += 1;
  }

  const customErrorCount = customCooldownCount + customInvalidCount;
  const sysReady = systemStatus === 'ready' ? 1 : 0;
  const sysCooldown = systemStatus === 'cooldown' ? 1 : 0;
  const sysInvalid = systemStatus === 'invalid' ? 1 : 0;

  const cooldownCount = customCooldownCount + sysCooldown;
  const invalidCount = customInvalidCount + sysInvalid;
  const readyCount = customReadyCount + sysReady;
  const errorCount = cooldownCount + invalidCount;
  const totalCount = state.keys.length + (hasSystemEnvKey ? 1 : 0);

  return {
    totalCount,
    readyCount,
    errorCount,
    cooldownCount,
    invalidCount,
    customTotalCount: state.keys.length,
    customReadyCount,
    customErrorCount,
    customCooldownCount,
    customInvalidCount,
    systemConfigured: hasSystemEnvKey,
    systemStatus,
  };
}

export interface FilteredCustomApiKeyEntry {
  item: StoredApiKey;
  index: number;
  displayNumber: number;
  effectiveStatus: KeyPoolStatus;
  isError: boolean;
  maskedKey: string;
}

/**
 * Filters personal BYOK keys by status pill ('all' | 'ready' | 'error') and instant search query
 * supporting #number (e.g. "#14"), number ("14"), label, masked key, or last 4 characters.
 */
export function filterCustomApiKeys(
  keys: readonly StoredApiKey[],
  options: {
    statusFilter: ApiKeyStatusFilter;
    searchQuery: string;
    nowMs?: number;
  }
): FilteredCustomApiKeyEntry[] {
  const nowMs = options.nowMs ?? Date.now();
  const rawQuery = options.searchQuery.trim().toLowerCase();
  const strippedHash = rawQuery.startsWith('#') ? rawQuery.slice(1).trim() : '';
  const isStrictHashNumber =
    rawQuery.startsWith('#') && strippedHash.length > 0 && /^\d+$/.test(strippedHash);

  const results: FilteredCustomApiKeyEntry[] = [];

  for (let index = 0; index < keys.length; index++) {
    const item = keys[index];
    const displayNumber = index + 1;
    const effectiveStatus = resolvePoolStatus(item.status, item.cooldownUntil, nowMs);
    const isError = effectiveStatus === 'invalid' || effectiveStatus === 'cooldown';

    if (options.statusFilter === 'ready' && effectiveStatus !== 'ready') {
      continue;
    }
    if (options.statusFilter === 'error' && !isError) {
      continue;
    }

    const maskedKey = maskApiKey(item.key);

    if (rawQuery.length > 0) {
      const labelLower = item.label.toLowerCase();
      const last4Lower = item.key.trim().slice(-4).toLowerCase();
      const maskedLower = maskedKey.toLowerCase();
      const keyLower = item.key.trim().toLowerCase();
      const hashTag = `#${displayNumber}`;

      let matched = false;
      if (isStrictHashNumber) {
        matched =
          String(displayNumber) === strippedHash ||
          labelLower.includes(rawQuery);
      } else {
        matched =
          hashTag.includes(rawQuery) ||
          String(displayNumber) === rawQuery ||
          labelLower.includes(rawQuery) ||
          last4Lower.includes(rawQuery) ||
          maskedLower.includes(rawQuery) ||
          keyLower.endsWith(rawQuery);
      }

      if (!matched) continue;
    }

    results.push({
      item,
      index,
      displayNumber,
      effectiveStatus,
      isError,
      maskedKey,
    });
  }

  return results;
}

/**
 * Determines whether the System Default Key row should be visible under current filter & search.
 * When GEMINI_API_KEY is unconfigured, it is hidden under 'ready' and 'error' filters.
 */
export function shouldShowSystemKeyInFilter(options: {
  hasSystemEnvKey: boolean;
  systemKeyMeta: SystemKeyMeta | undefined;
  statusFilter: ApiKeyStatusFilter;
  searchQuery: string;
  nowMs?: number;
}): boolean {
  const nowMs = options.nowMs ?? Date.now();
  const sysStatus = resolveSystemKeyDisplayStatus(
    options.hasSystemEnvKey,
    options.systemKeyMeta,
    nowMs
  );

  if (options.statusFilter === 'ready' && sysStatus !== 'ready') {
    return false;
  }
  if (
    options.statusFilter === 'error' &&
    sysStatus !== 'cooldown' &&
    sysStatus !== 'invalid'
  ) {
    return false;
  }

  const rawQuery = options.searchQuery.trim().toLowerCase();
  if (!rawQuery) return true;

  const searchable = options.hasSystemEnvKey
    ? 'key mặc định của hệ thống system default gemini_api_key'
    : 'key mặc định của hệ thống system default chưa cấu hình unconfigured';
  return searchable.includes(rawQuery);
}


