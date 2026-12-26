/**
 * Server-side Shared System / Admin API Key Pool for 3-Day Free Trial Accounts.
 *
 * Shared identically by Express (`server.ts`) and Vercel Serverless (`api/*.ts`).
 *
 * Security invariants:
 * - Plaintext API keys NEVER leave the server (never returned by any public or admin HTTP endpoint).
 * - Supports 3 key sources in strict priority order:
 *   1) `system_pool`: Encrypted key bundle stored in `public.admin_settings` (`id = 'trial_key_pool'`,
 *      field `encryptedSystemKeys`), encrypted/decrypted strictly on server via AES-256-GCM + HKDF-SHA256
 *      using `VAULT_MASTER_SECRET` with scope `'system_trial_pool'`.
 *   2) `admin_vault`: Active Admin's `public.user_api_vault` row (supports both v2 server-encrypted
 *      and legacy v1 AES-GCM envelopes; filters out keys marked `status === 'invalid'`).
 *   3) Environment fallback: `GEMINI_API_KEYS` (comma/newline separated) and `GEMINI_API_KEY`.
 * - In-RAM 3-minute cache with explicit `invalidateSystemKeyPoolCache()` on Admin saves.
 * - Round-robin rotation across healthy keys with automatic cooldown (429) and temporary
 *   invalidation (400/401/403 key revoked), capped at three key attempts per request.
 */

import { createHash } from 'node:crypto';
import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import { decryptVaultPayload } from '../src/utils/authCrypto.ts';
import { maskApiKey, parseRetryAfterSeconds } from '../src/utils/apiKeyManager.ts';
import { dailyQuotaCooldownSeconds, ZERO_QUOTA_REVALIDATION_SEC } from '../src/utils/quotaReset.ts';
import { ZERO_QUOTA_LIMIT_REGEX } from '../src/utils/geminiModelSelector.ts';
import {
  decryptServerVaultPayload,
  detectVaultEnvelopeVersion,
  encryptServerVaultPayload,
} from './vaultEngine.ts';
import { buildSupabaseServiceHeaders } from './supabaseServerAuth.ts';
import { notifyTrialPoolLowHealth } from './telegramNotifier.ts';

export const TRIAL_POOL_SETTING_ID = 'trial_key_pool';
export const SYSTEM_TRIAL_POOL_VAULT_SCOPE = 'system_trial_pool';
export const SYSTEM_POOL_CACHE_TTL_MS = 60 * 1000; // 60 seconds (syncs cross-container RPD cooldowns)
export const DEFAULT_429_COOLDOWN_MS = 60 * 1000; // 60 seconds (never poison healthy keys for 15 minutes)
export const ZERO_LIMIT_COOLDOWN_MS = ZERO_QUOTA_REVALIDATION_SEC * 1000;
export const LONG_TERM_COOLDOWN_PERSIST_MIN_MS = 15 * 60 * 1000; // Only persist cooldowns >= 15 min to Supabase
export const COOLDOWN_DB_READ_TIMEOUT_MS = 2_000;
export const COOLDOWN_DB_WRITE_TIMEOUT_MS = 800;
export const INVALID_KEY_COOLDOWN_SCOPE = '__invalid__';
export const MIN_429_COOLDOWN_MS = 5 * 1000; // 5 seconds
export const MAX_429_COOLDOWN_MS = 120 * 1000; // 120 seconds
export const SHORT_COOLDOWN_WAIT_THRESHOLD_MS = 8 * 1000; // auto-wait on server if earliest key recovers in <= 8s
export const SHORT_COOLDOWN_WAIT_BUFFER_MS = 300;
export const DEFAULT_FORBIDDEN_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_INVALID_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
export const MAX_POOL_KEYS_PER_REQUEST = 3;
export const LARGE_POOL_KEY_THRESHOLD = 10;
export const LARGE_POOL_MAX_ATTEMPTS = 3;
export const DEFAULT_POOL_DEADLINE_MS = 36 * 1000; // Stay safely under Vercel's 60s maxDuration
export const SHORT_RPM_BACKOFF_MAX_RETRY_AFTER_SEC = 8;
export const SHORT_RPM_BACKOFF_MIN_MS = 1500;
export const SHORT_RPM_BACKOFF_MAX_MS = 3000;
export const MAX_SYSTEM_POOL_KEYS = 200;

export const DEFAULT_TRIAL_MAX_VIDEOS_PER_DAY = 5;
export const DEFAULT_TRIAL_MAX_FOLLOWUP_CALLS_PER_DAY = 150;
export const DEFAULT_TRIAL_MAX_VIDEO_DURATION_SEC = 0; // 0 = no duration cap
export const DEFAULT_TRIAL_MAX_DEMUCS_PER_DAY = 0;

export type TrialPoolSource = 'admin_vault' | 'system_pool';
export type SystemKeyPoolBucket = 'text' | 'tts';

export interface PoolExecutionDiagnostics {
  totalKeys: number;
  attemptedKeys: number;
  rateLimitPerDayCount: number;
  rateLimitPerMinuteCount: number;
  invalidCount: number;
  scope: string;
}

export interface TrialKeyPoolConfig {
  enabled: boolean;
  source: TrialPoolSource;
  adminUserId: string | null;
  encryptedSystemKeys: string | null;
  maxVideosPerDay: number;
  maxFollowupCallsPerDay: number;
  maxVideoDurationSec: number;
  maxDemucsPerDay: number;
  guideVideoUrl: string | null;
}

export type ResolvedTrialPoolSource = 'system_pool' | 'admin_vault' | 'env_fallback' | 'none';

export interface TrialPoolPublicPolicy {
  enabled: boolean;
  source: TrialPoolSource;
  adminUserId: string | null;
  maxVideosPerDay: number;
  maxFollowupCallsPerDay: number;
  maxVideoDurationSec: number;
  maxDemucsPerDay: number;
  guideVideoUrl: string | null;
  availableKeyCount: number;
  readyKeyCount: number;
  activeSourceResolved: ResolvedTrialPoolSource;
}

export interface StoredSystemPoolKey {
  label: string;
  key: string;
  vaultStatus?: 'ready' | 'cooldown';
}

export interface SystemPoolKeyEntry {
  fingerprint: string;
  label: string;
  apiKey: string;
  source: 'system_pool' | 'admin_vault' | 'env_fallback';
  vaultStatus?: 'ready' | 'cooldown';
}

export interface MaskedSystemPoolKey {
  label: string;
  maskedKey: string;
}

export interface SystemKeyPoolUnavailableError extends Error {
  status: number;
  code: string;
  isRateLimit: boolean;
  isInvalidKey: boolean;
  isTransientOverload: boolean;
  retryAfterSec?: number;
  detail: string;
  rawError: string;
  poolDiag?: PoolExecutionDiagnostics;
}

export const DEFAULT_TRIAL_KEY_POOL_CONFIG: TrialKeyPoolConfig = {
  enabled: true,
  source: 'admin_vault',
  adminUserId: null,
  encryptedSystemKeys: null,
  maxVideosPerDay: DEFAULT_TRIAL_MAX_VIDEOS_PER_DAY,
  maxFollowupCallsPerDay: DEFAULT_TRIAL_MAX_FOLLOWUP_CALLS_PER_DAY,
  maxVideoDurationSec: DEFAULT_TRIAL_MAX_VIDEO_DURATION_SEC,
  maxDemucsPerDay: DEFAULT_TRIAL_MAX_DEMUCS_PER_DAY,
  guideVideoUrl: null,
};

interface CachedPoolSnapshot {
  loadedAtMs: number;
  cacheKey: string;
  config: TrialKeyPoolConfig;
  keys: SystemPoolKeyEntry[];
  activeSourceResolved: ResolvedTrialPoolSource;
}

interface KeyHealthEntry {
  cooldownUntilMs: number;
  invalidUntilMs: number;
  isPerDay?: boolean;
}

let cachedSnapshot: CachedPoolSnapshot | null = null;
let roundRobinCursor = 0;
const keyHealthMap = new Map<string, KeyHealthEntry>();
const keyInvalidMap = new Map<string, number>();
let localDevConfigOverride: TrialKeyPoolConfig | null = null;

/**
 * Computes Vietnam calendar date (`YYYY-MM-DD`) in `Asia/Ho_Chi_Minh` (UTC+7, no DST).
 */
export function getVietnamDateString(nowMs: number = Date.now()): string {
  const vnTime = new Date(nowMs + 7 * 60 * 60 * 1000);
  return vnTime.toISOString().slice(0, 10);
}

/**
 * Returns the UTC ISO timestamp corresponding to 00:00:00 `Asia/Ho_Chi_Minh` of the given day.
 */
export function getVietnamDayStartIso(nowMs: number = Date.now()): string {
  const vnDate = getVietnamDateString(nowMs);
  return new Date(`${vnDate}T00:00:00+07:00`).toISOString();
}

/**
 * Clears cached `trial_key_pool` config and decrypted keys immediately.
 * Must be called after Admin updates `trial_key_pool` settings.
 */
export function invalidateSystemKeyPoolCache(): void {
  cachedSnapshot = null;
}

/**
 * Resets all in-RAM pool caches, round-robin cursors, cooldown maps, and local overrides (tests only).
 */
export function resetSystemKeyPoolStateForTesting(): void {
  cachedSnapshot = null;
  roundRobinCursor = 0;
  keyHealthMap.clear();
  keyInvalidMap.clear();
  localDevConfigOverride = null;
}

/**
 * Resolves how many keys a single server request may try before failing over:
 * - If an explicit positive `explicitMaxAttempts` is supplied, clamps to `[1, readyCount]`.
 * - For small/medium pools (`readyCount <= 10`), caps at `MAX_POOL_KEYS_PER_REQUEST` (6).
 * - For large pools (`readyCount > 10`), allows up to `Math.min(15, readyCount)` so a 60-key
 *   pool can route past a cluster of keys sharing a rate-limited Google Cloud project.
 */
export function resolveEffectivePoolMaxAttempts(
  readyCount: number,
  explicitMaxAttempts?: number
): number {
  const safeReady = Math.max(0, Math.floor(readyCount));
  if (safeReady === 0) return 0;
  if (
    typeof explicitMaxAttempts === 'number' &&
    Number.isFinite(explicitMaxAttempts) &&
    explicitMaxAttempts > 0
  ) {
    return Math.max(1, Math.min(Math.floor(explicitMaxAttempts), MAX_POOL_KEYS_PER_REQUEST, safeReady));
  }
  const cap =
    safeReady > LARGE_POOL_KEY_THRESHOLD ? LARGE_POOL_MAX_ATTEMPTS : MAX_POOL_KEYS_PER_REQUEST;
  return Math.max(1, Math.min(cap, safeReady));
}

export function getLocalTrialPoolConfigOverride(): TrialKeyPoolConfig | null {
  return localDevConfigOverride ? { ...localDevConfigOverride } : null;
}

export function setLocalTrialPoolConfigOverride(config: TrialKeyPoolConfig | null): void {
  localDevConfigOverride = config ? normalizeTrialKeyPoolConfig(config) : null;
  invalidateSystemKeyPoolCache();
}

/**
 * Computes full 64-char SHA-256 hex digest of an API key (used as `key_hash` in `system_key_cooldowns`).
 * Plaintext API keys are NEVER written to cooldown tables.
 */
export function hashKeySha256(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim(), 'utf8').digest('hex');
}

function hashKeyFingerprint(apiKey: string): string {
  return hashKeySha256(apiKey).slice(0, 16);
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function normalizeGuideVideoUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || /[\s\r\n]/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function normalizeTrialKeyPoolConfig(raw: unknown): TrialKeyPoolConfig {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const enabled =
    typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_TRIAL_KEY_POOL_CONFIG.enabled;
  const source: TrialPoolSource =
    obj.source === 'system_pool' ? 'system_pool' : 'admin_vault';
  const adminUserId =
    typeof obj.adminUserId === 'string' && obj.adminUserId.trim().length > 0
      ? obj.adminUserId.trim().slice(0, 100)
      : null;
  const encryptedSystemKeys =
    typeof obj.encryptedSystemKeys === 'string' && obj.encryptedSystemKeys.trim().length > 0
      ? obj.encryptedSystemKeys.trim()
      : null;

  return {
    enabled,
    source,
    adminUserId,
    encryptedSystemKeys,
    maxVideosPerDay: clampInt(obj.maxVideosPerDay, DEFAULT_TRIAL_MAX_VIDEOS_PER_DAY, 1, 500),
    maxFollowupCallsPerDay: clampInt(
      obj.maxFollowupCallsPerDay,
      DEFAULT_TRIAL_MAX_FOLLOWUP_CALLS_PER_DAY,
      1,
      5000
    ),
    maxVideoDurationSec: clampInt(
      obj.maxVideoDurationSec,
      DEFAULT_TRIAL_MAX_VIDEO_DURATION_SEC,
      0,
      3600
    ),
    maxDemucsPerDay: clampInt(obj.maxDemucsPerDay, DEFAULT_TRIAL_MAX_DEMUCS_PER_DAY, 0, 50),
    guideVideoUrl: normalizeGuideVideoUrl(obj.guideVideoUrl),
  };
}

/**
 * Parses raw system keys (multi-line or comma-separated string, or string array).
 * Supports both `AIzaSy...` and `Label | AIzaSy...`. Deduplicates cleanly.
 */
export function parseRawSystemKeyLines(raw: string | readonly string[]): {
  keys: StoredSystemPoolKey[];
  invalidCount: number;
  duplicateCount: number;
} {
  const rawEntries: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        rawEntries.push(...item.split(/[\r\n,]+/));
      }
    }
  } else if (typeof raw === 'string') {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.includes('|')) {
        rawEntries.push(trimmed);
      } else {
        rawEntries.push(...trimmed.split(','));
      }
    }
  }

  const seen = new Set<string>();
  const keys: StoredSystemPoolKey[] = [];
  let invalidCount = 0;
  let duplicateCount = 0;

  for (const entry of rawEntries) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    let label = '';
    let keyVal = trimmed;
    const pipeIdx = trimmed.indexOf('|');
    if (pipeIdx !== -1) {
      label = trimmed.slice(0, pipeIdx).trim().slice(0, 60);
      keyVal = trimmed.slice(pipeIdx + 1).trim();
    }

    keyVal = keyVal.replace(/^["'`]+|["'`,;]+$/g, '').trim();
    if (keyVal.length < 10 || /[\s\r\n]/.test(keyVal)) {
      invalidCount += 1;
      continue;
    }

    if (seen.has(keyVal)) {
      duplicateCount += 1;
      continue;
    }

    if (keys.length >= MAX_SYSTEM_POOL_KEYS) break;
    seen.add(keyVal);
    keys.push({
      label: label || `System Key #${keys.length + 1}`,
      key: keyVal,
    });
  }

  return { keys, invalidCount, duplicateCount };
}

/**
 * Encrypts a list of system pool keys using `VAULT_MASTER_SECRET` with scope `'system_trial_pool'`.
 */
export function encryptSystemPoolKeysBundle(
  masterSecret: string,
  keys: readonly StoredSystemPoolKey[]
): string {
  return encryptServerVaultPayload(masterSecret, SYSTEM_TRIAL_POOL_VAULT_SCOPE, {
    keys: keys.map((k, idx) => ({
      label: k.label?.trim() || `System Key #${idx + 1}`,
      key: k.key.trim(),
    })),
  });
}

/**
 * Decrypts `encryptedSystemKeys` from `admin_settings.trial_key_pool` on the server only.
 */
export function decryptSystemPoolKeysBundle(
  masterSecret: string,
  encryptedSystemKeys: string | null | undefined
): StoredSystemPoolKey[] {
  if (!masterSecret?.trim() || !encryptedSystemKeys?.trim()) {
    return [];
  }
  const decrypted = decryptServerVaultPayload<{ keys?: unknown } | unknown[]>(
    masterSecret,
    SYSTEM_TRIAL_POOL_VAULT_SCOPE,
    encryptedSystemKeys
  );
  if (!decrypted) return [];

  const rawList = Array.isArray(decrypted)
    ? decrypted
    : Array.isArray((decrypted as { keys?: unknown }).keys)
      ? ((decrypted as { keys: unknown[] }).keys)
      : [];

  const seen = new Set<string>();
  const out: StoredSystemPoolKey[] = [];
  for (const item of rawList) {
    if (out.length >= MAX_SYSTEM_POOL_KEYS) break;
    let keyVal = '';
    let label = '';
    if (typeof item === 'string') {
      keyVal = item.trim();
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (rec.status === 'invalid') continue;
      if (typeof rec.key === 'string') keyVal = rec.key.trim();
      if (typeof rec.label === 'string') label = rec.label.trim().slice(0, 60);
    }
    if (keyVal.length < 10 || /[\s\r\n]/.test(keyVal) || seen.has(keyVal)) {
      continue;
    }
    seen.add(keyVal);
    out.push({
      label: label || `System Key #${out.length + 1}`,
      key: keyVal,
    });
  }
  return out;
}

/**
 * Returns masked previews of encrypted system pool keys (safe to return to Admin UI).
 */
export function getMaskedSystemPoolKeys(
  masterSecret: string,
  encryptedSystemKeys: string | null | undefined
): MaskedSystemPoolKey[] {
  return decryptSystemPoolKeysBundle(masterSecret, encryptedSystemKeys).map((entry) => ({
    label: entry.label,
    maskedKey: maskApiKey(entry.key),
  }));
}

/**
 * Extracts deduplicated Gemini API keys from `GEMINI_API_KEYS` (comma/newline) and `GEMINI_API_KEY`.
 */
export function extractEnvFallbackKeys(
  env: Record<string, string | undefined> = process.env
): SystemPoolKeyEntry[] {
  const rawPieces: string[] = [];
  const multiRaw = cleanEnvString(env.GEMINI_API_KEYS);
  if (multiRaw) {
    rawPieces.push(...multiRaw.split(/[\r\n,]+/));
  }
  const singleRaw = cleanEnvString(env.GEMINI_API_KEY);
  if (singleRaw) {
    rawPieces.push(singleRaw);
  }

  const seen = new Set<string>();
  const out: SystemPoolKeyEntry[] = [];
  for (const piece of rawPieces) {
    const clean = piece.trim();
    if (clean.length < 6 || /[\s\r\n]/.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push({
      fingerprint: hashKeyFingerprint(clean),
      label: `Env Key #${out.length + 1}`,
      apiKey: clean,
      source: 'env_fallback',
    });
  }
  return out;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = 8_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Decrypts a `user_api_vault.encrypted_keys` payload (v2 server vault or v1 legacy vault)
 * and extracts all non-invalid Gemini keys.
 */
export async function decryptUserVaultActiveKeys(params: {
  userId: string;
  encryptedKeys: string;
  masterSecret?: string;
}): Promise<StoredSystemPoolKey[]> {
  const { userId, encryptedKeys, masterSecret } = params;
  if (!userId.trim() || !encryptedKeys.trim()) return [];

  const version = detectVaultEnvelopeVersion(encryptedKeys);
  let decrypted: { keys?: unknown } | null = null;

  if (version === 'v2') {
    if (!masterSecret?.trim()) return [];
    decrypted = decryptServerVaultPayload<{ keys?: unknown }>(
      masterSecret,
      userId,
      encryptedKeys
    );
  } else if (version === 'v1') {
    decrypted = await decryptVaultPayload<{ keys?: unknown }>(userId, encryptedKeys);
  }

  if (!decrypted || !Array.isArray(decrypted.keys)) return [];

  const seen = new Set<string>();
  const out: StoredSystemPoolKey[] = [];
  for (const item of decrypted.keys) {
    if (out.length >= MAX_SYSTEM_POOL_KEYS) break;
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.status === 'invalid') continue;
    const keyVal = typeof rec.key === 'string' ? rec.key.trim() : '';
    if (keyVal.length < 10 || /[\s\r\n]/.test(keyVal) || seen.has(keyVal)) continue;
    seen.add(keyVal);
    const label =
      typeof rec.label === 'string' && rec.label.trim()
        ? rec.label.trim().slice(0, 60)
        : `Admin Key #${out.length + 1}`;
    const vaultStatus: 'ready' | 'cooldown' =
      rec.status === 'cooldown' || rec.status === 'rate_limited' ? 'cooldown' : 'ready';
    out.push({ label, key: keyVal, vaultStatus });
  }
  return out;
}

interface RemoteCooldownRow {
  key_hash?: unknown;
  model_scope?: unknown;
  cooldown_until?: unknown;
}

interface SupabaseCooldownSyncContext {
  baseUrl: string;
  serviceRoleKey: string;
  fetchImpl: typeof fetch;
}

function resolveSupabaseCooldownSyncContext(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch
): SupabaseCooldownSyncContext | null {
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  if (!supaConfig.valid || !serviceRoleKey) {
    return null;
  }
  return {
    baseUrl: supaConfig.url.replace(/\/+$/, ''),
    serviceRoleKey,
    fetchImpl,
  };
}

/**
 * Fail-open reader: fetches active long-term cooldowns from `public.system_key_cooldowns`
 * (max 2000ms timeout). Missing table, HTTP errors, or timeouts are silently ignored.
 */
async function fetchRemoteSystemKeyCooldownsFromSupabase(
  baseUrl: string,
  serviceRoleKey: string,
  fetchImpl: typeof fetch,
  nowMs: number
): Promise<RemoteCooldownRow[]> {
  try {
    const nowIso = new Date(nowMs).toISOString();
    const url = `${baseUrl}/rest/v1/system_key_cooldowns?cooldown_until=gt.${encodeURIComponent(
      nowIso
    )}&select=key_hash,model_scope,cooldown_until`;
    const res = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'GET',
        headers: buildSupabaseServiceHeaders(serviceRoleKey),
      },
      COOLDOWN_DB_READ_TIMEOUT_MS
    );
    if (!res.ok) return [];
    const rows = (await res.json().catch(() => [])) as unknown;
    return Array.isArray(rows) ? (rows as RemoteCooldownRow[]) : [];
  } catch {
    return [];
  }
}

function hydrateRemoteCooldownRowsIntoRam(
  rows: readonly RemoteCooldownRow[],
  nowMs: number
): void {
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rawHash = typeof row.key_hash === 'string' ? row.key_hash.trim().toLowerCase() : '';
    const rawScope = typeof row.model_scope === 'string' ? row.model_scope.trim() : '';
    const rawUntil = typeof row.cooldown_until === 'string' ? row.cooldown_until.trim() : '';
    if (rawHash.length < 16 || !rawScope || !rawUntil) continue;
    const untilMs = Date.parse(rawUntil);
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;

    const fp = rawHash.slice(0, 16);
    if (rawScope === INVALID_KEY_COOLDOWN_SCOPE || rawScope === 'invalid') {
      const existingGlobal = keyInvalidMap.get(fp) ?? 0;
      keyInvalidMap.set(fp, Math.max(existingGlobal, untilMs));
      continue;
    }

    const mapKey = healthScopeKey(fp, rawScope);
    const existing = keyHealthMap.get(mapKey) ?? { cooldownUntilMs: 0, invalidUntilMs: 0 };
    existing.cooldownUntilMs = Math.max(existing.cooldownUntilMs, untilMs);
    existing.isPerDay = true;
    keyHealthMap.set(mapKey, existing);
  }
}

/**
 * Fail-open writer: persists ONLY long-term cooldowns (>= 15 min: RPD / limit:0 / invalid key)
 * using SHA-256 `key_hash` (never plaintext) with strict 800ms timeout.
 */
async function persistLongTermCooldownToSupabase(
  ctx: SupabaseCooldownSyncContext | null,
  params: {
    apiKey: string;
    modelScope: string;
    cooldownUntilMs: number;
    durationMs: number;
    reason: 'rpd_429' | 'limit_zero' | 'invalid';
    nowMs: number;
  }
): Promise<void> {
  if (!ctx) return;
  if (params.durationMs < LONG_TERM_COOLDOWN_PERSIST_MIN_MS && params.reason !== 'invalid') {
    return;
  }
  const keyHash = hashKeySha256(params.apiKey);
  const modelScope = normalizeHealthScope(params.modelScope);
  try {
    await fetchWithTimeout(
      ctx.fetchImpl,
      `${ctx.baseUrl}/rest/v1/system_key_cooldowns?on_conflict=key_hash,model_scope`,
      {
        method: 'POST',
        headers: buildSupabaseServiceHeaders(ctx.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        }),
        body: JSON.stringify({
          key_hash: keyHash,
          model_scope: modelScope,
          cooldown_until: new Date(params.cooldownUntilMs).toISOString(),
          reason: params.reason,
          updated_at: new Date(params.nowMs).toISOString(),
        }),
      },
      COOLDOWN_DB_WRITE_TIMEOUT_MS
    );
  } catch {
    // Fail-open: never disrupt request execution when cooldown sync fails or times out
  }
}

/**
 * Clears both in-RAM cooldown maps and remote `public.system_key_cooldowns` rows (best-effort)
 * alongside `invalidateSystemKeyPoolCache()`. Called when Admin saves pool settings or resets cooldowns.
 */
export async function clearSystemKeyCooldownsInSupabase(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  keyHealthMap.clear();
  keyInvalidMap.clear();
  invalidateSystemKeyPoolCache();

  const ctx = resolveSupabaseCooldownSyncContext(env, fetchImpl);
  if (!ctx) return;
  try {
    await fetchWithTimeout(
      ctx.fetchImpl,
      `${ctx.baseUrl}/rest/v1/system_key_cooldowns?key_hash=not.is.null`,
      {
        method: 'DELETE',
        headers: buildSupabaseServiceHeaders(ctx.serviceRoleKey, {
          Prefer: 'return=minimal',
        }),
      },
      COOLDOWN_DB_READ_TIMEOUT_MS
    );
  } catch {
    // Best-effort only
  }
}

async function fetchTrialKeyPoolConfigFromSupabase(
  baseUrl: string,
  serviceRoleKey: string,
  fetchImpl: typeof fetch
): Promise<TrialKeyPoolConfig> {
  try {
    const url = `${baseUrl}/rest/v1/admin_settings?id=eq.${encodeURIComponent(
      TRIAL_POOL_SETTING_ID
    )}&select=value&limit=1`;
    const res = await fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: buildSupabaseServiceHeaders(serviceRoleKey),
    });
    if (!res.ok) {
      return { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };
    }
    const rows = (await res.json().catch(() => [])) as Array<{ value?: unknown }>;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || row.value === undefined) {
      return { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };
    }
    return normalizeTrialKeyPoolConfig(row.value);
  } catch {
    return { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };
  }
}

async function fetchSingleAdminVaultKeys(params: {
  baseUrl: string;
  headers: Record<string, string>;
  masterSecret: string;
  adminId: string;
  fetchImpl: typeof fetch;
}): Promise<SystemPoolKeyEntry[]> {
  const { baseUrl, headers, masterSecret, adminId, fetchImpl } = params;
  const adminIdShort = adminId.slice(0, 8);

  try {
    const vaultQuery = `${baseUrl}/rest/v1/user_api_vault?user_id=eq.${encodeURIComponent(
      adminId
    )}&select=encrypted_keys&limit=1`;
    const vaultRes = await fetchWithTimeout(fetchImpl, vaultQuery, {
      method: 'GET',
      headers,
    });
    if (!vaultRes.ok) {
      console.warn(
        `[systemKeyPool] Không thể đọc user_api_vault của Admin (${adminIdShort}...) — HTTP ${vaultRes.status}. Kiểm tra SUPABASE_SERVICE_ROLE_KEY.`
      );
      return [];
    }
    const rows = (await vaultRes.json().catch(() => [])) as Array<{ encrypted_keys?: unknown }>;
    const encryptedKeys =
      Array.isArray(rows) && typeof rows[0]?.encrypted_keys === 'string'
        ? rows[0].encrypted_keys.trim()
        : '';
    if (!encryptedKeys) {
      console.warn(
        `[systemKeyPool] Tài khoản Admin (${adminIdShort}...) chưa có dữ liệu trong bảng user_api_vault.`
      );
      return [];
    }

    const version = detectVaultEnvelopeVersion(encryptedKeys);
    if (version === 'v2' && !masterSecret?.trim()) {
      console.warn(
        `[systemKeyPool] Không thể giải mã user_api_vault v2 của Admin (${adminIdShort}...): thiếu biến môi trường VAULT_MASTER_SECRET trên máy chủ.`
      );
      return [];
    }

    const activeKeys = await decryptUserVaultActiveKeys({
      userId: adminId,
      encryptedKeys,
      masterSecret,
    });
    if (activeKeys.length === 0) {
      console.warn(
        `[systemKeyPool] Giải mã user_api_vault (${version}) của Admin (${adminIdShort}...) trả về 0 Key khả dụng (sai VAULT_MASTER_SECRET hoặc toàn bộ Key bị đánh dấu invalid).`
      );
      return [];
    }

    return activeKeys.map((entry) => ({
      fingerprint: hashKeyFingerprint(entry.key),
      label: entry.label,
      apiKey: entry.key,
      source: 'admin_vault' as const,
      vaultStatus: entry.vaultStatus ?? 'ready',
    }));
  } catch {
    console.warn(
      `[systemKeyPool] Ngoại lệ khi đọc hoặc giải mã user_api_vault của Admin (${adminIdShort}...).`
    );
    return [];
  }
}

async function fetchAdminVaultKeysFromSupabase(params: {
  baseUrl: string;
  serviceRoleKey: string;
  masterSecret: string;
  adminUserId: string | null;
  fetchImpl: typeof fetch;
}): Promise<SystemPoolKeyEntry[]> {
  const { baseUrl, serviceRoleKey, masterSecret, adminUserId, fetchImpl } = params;
  const headers = buildSupabaseServiceHeaders(serviceRoleKey);

  const explicitAdminId = adminUserId?.trim() || '';
  if (explicitAdminId) {
    return await fetchSingleAdminVaultKeys({
      baseUrl,
      headers,
      masterSecret,
      adminId: explicitAdminId,
      fetchImpl,
    });
  }

  let activeAdminIds: string[] = [];
  try {
    const adminQuery = `${baseUrl}/rest/v1/profiles?role=eq.admin&status=eq.active&select=id&order=created_at.asc`;
    const adminRes = await fetchWithTimeout(fetchImpl, adminQuery, {
      method: 'GET',
      headers,
    });
    if (adminRes.ok) {
      const rows = (await adminRes.json().catch(() => [])) as Array<{ id?: unknown }>;
      if (Array.isArray(rows)) {
        const seenAdminIds = new Set<string>();
        for (const row of rows) {
          const id = typeof row?.id === 'string' ? row.id.trim() : '';
          if (id && !seenAdminIds.has(id)) {
            seenAdminIds.add(id);
            activeAdminIds.push(id);
          }
        }
      }
    } else {
      console.warn(
        `[systemKeyPool] Không thể truy vấn danh sách Admin hoạt động (HTTP ${adminRes.status}). Kiểm tra SUPABASE_SERVICE_ROLE_KEY.`
      );
    }
  } catch {
    console.warn('[systemKeyPool] Lỗi kết nối khi tìm tài khoản Admin nguồn trên Supabase.');
    return [];
  }

  if (activeAdminIds.length === 0) {
    console.warn('[systemKeyPool] Không tìm thấy tài khoản Admin hoạt động nào để đọc user_api_vault.');
    return [];
  }

  const merged: SystemPoolKeyEntry[] = [];
  const seenFingerprints = new Set<string>();
  for (const candidateAdminId of activeAdminIds) {
    if (merged.length >= MAX_SYSTEM_POOL_KEYS) break;
    const adminKeys = await fetchSingleAdminVaultKeys({
      baseUrl,
      headers,
      masterSecret,
      adminId: candidateAdminId,
      fetchImpl,
    });
    for (const entry of adminKeys) {
      if (merged.length >= MAX_SYSTEM_POOL_KEYS) break;
      if (seenFingerprints.has(entry.fingerprint)) continue;
      seenFingerprints.add(entry.fingerprint);
      merged.push(entry);
    }
  }

  return merged;
}

function buildSnapshotCacheKey(env: Record<string, string | undefined>): string {
  const { supabaseUrl } = resolveSupabasePublicEnv(env as Record<string, unknown>);
  const serviceHint = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY).slice(-8);
  const envKeysFingerprint = hashKeyFingerprint(
    `${cleanEnvString(env.GEMINI_API_KEYS)}|${cleanEnvString(env.GEMINI_API_KEY)}|${cleanEnvString(
      env.VAULT_MASTER_SECRET
    )}`
  );
  return `${supabaseUrl}|${serviceHint}|${envKeysFingerprint}`;
}

/**
 * Loads (or returns 3-minute RAM cached) `trial_key_pool` config + resolved active keys.
 */
async function loadResolvedPoolSnapshot(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<CachedPoolSnapshot> {
  const cacheKey = buildSnapshotCacheKey(env);
  if (
    cachedSnapshot &&
    cachedSnapshot.cacheKey === cacheKey &&
    nowMs - cachedSnapshot.loadedAtMs < SYSTEM_POOL_CACHE_TTL_MS
  ) {
    return cachedSnapshot;
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  const masterSecret = cleanEnvString(env.VAULT_MASTER_SECRET);
  const hasSupabaseBackend = Boolean(supaConfig.valid && serviceRoleKey);
  const baseUrl = hasSupabaseBackend ? supaConfig.url.replace(/\/+$/, '') : '';

  if (supaConfig.valid && !serviceRoleKey) {
    console.warn(
      '[systemKeyPool] Đã cấu hình SUPABASE_URL nhưng thiếu SUPABASE_SERVICE_ROLE_KEY — không thể đọc admin_settings/user_api_vault của Admin.'
    );
  }

  // Run fail-open remote cooldown hydration in parallel with config & vault loading (0 added latency when fast)
  const remoteCooldownsPromise: Promise<RemoteCooldownRow[]> = hasSupabaseBackend
    ? fetchRemoteSystemKeyCooldownsFromSupabase(baseUrl, serviceRoleKey, fetchImpl, nowMs)
    : Promise.resolve([]);

  const config: TrialKeyPoolConfig = hasSupabaseBackend
    ? await fetchTrialKeyPoolConfigFromSupabase(baseUrl, serviceRoleKey, fetchImpl)
    : localDevConfigOverride
      ? { ...localDevConfigOverride }
      : { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };

  const keys: SystemPoolKeyEntry[] = [];
  const seenFingerprints = new Set<string>();
  let activeSourceResolved: ResolvedTrialPoolSource = 'none';

  const appendUniqueKeys = (
    incoming: readonly SystemPoolKeyEntry[],
    sourceTag: Exclude<ResolvedTrialPoolSource, 'none'>
  ): number => {
    let added = 0;
    for (const entry of incoming) {
      if (keys.length >= MAX_SYSTEM_POOL_KEYS) break;
      if (seenFingerprints.has(entry.fingerprint)) continue;
      seenFingerprints.add(entry.fingerprint);
      keys.push(entry);
      added += 1;
    }
    if (added > 0 && activeSourceResolved === 'none') {
      activeSourceResolved = sourceTag;
    }
    return added;
  };

  const loadSystemPoolKeys = (): SystemPoolKeyEntry[] => {
    if (!config.encryptedSystemKeys) return [];
    if (!masterSecret) {
      console.warn(
        '[systemKeyPool] Có encryptedSystemKeys trong trial_key_pool nhưng thiếu VAULT_MASTER_SECRET nên không thể giải mã.'
      );
      return [];
    }
    const decrypted = decryptSystemPoolKeysBundle(masterSecret, config.encryptedSystemKeys);
    if (decrypted.length > 0) {
      return decrypted.map((entry) => ({
        fingerprint: hashKeyFingerprint(entry.key),
        label: entry.label,
        apiKey: entry.key,
        source: 'system_pool' as const,
      }));
    }
    console.warn(
      '[systemKeyPool] Giải mã encryptedSystemKeys trong trial_key_pool trả về 0 Key khả dụng (kiểm tra VAULT_MASTER_SECRET).'
    );
    return [];
  };

  const loadAdminVaultKeys = async (): Promise<SystemPoolKeyEntry[]> => {
    if (!hasSupabaseBackend) return [];
    return await fetchAdminVaultKeysFromSupabase({
      baseUrl,
      serviceRoleKey,
      masterSecret,
      adminUserId: config.adminUserId,
      fetchImpl,
    });
  };

  if (config.enabled) {
    // Load primary source first, then merge remaining backup sources (deduplicated by fingerprint)
    // at the tail of the list to maximize shared pool capacity.
    if (config.source === 'system_pool') {
      appendUniqueKeys(loadSystemPoolKeys(), 'system_pool');
      appendUniqueKeys(await loadAdminVaultKeys(), 'admin_vault');
    } else {
      appendUniqueKeys(await loadAdminVaultKeys(), 'admin_vault');
      appendUniqueKeys(loadSystemPoolKeys(), 'system_pool');
    }

    appendUniqueKeys(extractEnvFallbackKeys(env), 'env_fallback');
  }

  // Prioritize keys NOT marked `cooldown` in the Admin vault ahead of `cooldown` keys
  // while keeping all non-invalid keys available as fallback and preserving source order.
  const prioritizedKeys: SystemPoolKeyEntry[] = [];
  const vaultCooldownKeys: SystemPoolKeyEntry[] = [];
  for (const entry of keys) {
    if (entry.vaultStatus === 'cooldown') {
      vaultCooldownKeys.push(entry);
    } else {
      prioritizedKeys.push(entry);
    }
  }
  const orderedKeys =
    vaultCooldownKeys.length > 0 ? [...prioritizedKeys, ...vaultCooldownKeys] : keys;

  const remoteCooldownRows = await remoteCooldownsPromise;
  if (remoteCooldownRows.length > 0) {
    hydrateRemoteCooldownRowsIntoRam(remoteCooldownRows, nowMs);
  }

  const snapshot: CachedPoolSnapshot = {
    loadedAtMs: nowMs,
    cacheKey,
    config,
    keys: orderedKeys,
    activeSourceResolved,
  };
  cachedSnapshot = snapshot;
  return snapshot;
}

/**
 * Server-internal helper for the Admin-only 5-key live diagnostic probe.
 * NEVER return raw `apiKey` values from any HTTP endpoint; callers must only return masked previews.
 */
export async function getResolvedSystemPoolEntriesForAdminProbe(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<{
  enabled: boolean;
  activeSourceResolved: ResolvedTrialPoolSource;
  totalPoolKeys: number;
  entries: Array<{
    label: string;
    apiKey: string;
    maskedKey: string;
    source: SystemPoolKeyEntry['source'];
    vaultStatus?: 'ready' | 'cooldown';
  }>;
}> {
  const snapshot = await loadResolvedPoolSnapshot(env, fetchImpl, nowMs);
  return {
    enabled: snapshot.config.enabled,
    activeSourceResolved: snapshot.activeSourceResolved,
    totalPoolKeys: snapshot.keys.length,
    entries: snapshot.keys.map((entry) => ({
      label: entry.label,
      apiKey: entry.apiKey,
      maskedKey: maskApiKey(entry.apiKey),
      source: entry.source,
      vaultStatus: entry.vaultStatus,
    })),
  };
}

/**
 * Returns non-sensitive public policy metadata for trial guards and UI badges.
 * NEVER returns plaintext keys or encrypted key ciphertexts.
 */
const TRIAL_POOL_ANALYSIS_MODEL_SCOPES = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
] as const;
const TRIAL_POOL_TTS_MODEL_SCOPES = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
] as const;

export async function getTrialPoolPublicPolicy(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<TrialPoolPublicPolicy> {
  const snapshot = await loadResolvedPoolSnapshot(env, fetchImpl, nowMs);
  const readyKeyCount = snapshot.keys.reduce((count, entry) => {
    if (isKeyInvalidNow(entry.fingerprint, 'default', nowMs)) {
      return count;
    }
    const hasAnalysisReady =
      isKeyReady(entry.fingerprint, 'text', nowMs) &&
      TRIAL_POOL_ANALYSIS_MODEL_SCOPES.some((scope) => isKeyReady(entry.fingerprint, scope, nowMs));
    const hasTtsReady =
      isKeyReady(entry.fingerprint, 'tts', nowMs) &&
      TRIAL_POOL_TTS_MODEL_SCOPES.some((scope) => isKeyReady(entry.fingerprint, scope, nowMs));
    return count + (hasAnalysisReady && hasTtsReady ? 1 : 0);
  }, 0);
  return {
    enabled: snapshot.config.enabled,
    source: snapshot.config.source,
    adminUserId: snapshot.config.adminUserId,
    maxVideosPerDay: snapshot.config.maxVideosPerDay,
    maxFollowupCallsPerDay: snapshot.config.maxFollowupCallsPerDay,
    maxVideoDurationSec: snapshot.config.maxVideoDurationSec,
    maxDemucsPerDay: snapshot.config.maxDemucsPerDay,
    guideVideoUrl: snapshot.config.guideVideoUrl,
    availableKeyCount: snapshot.keys.length,
    readyKeyCount,
    activeSourceResolved: snapshot.activeSourceResolved,
  };
}

/**
 * Returns true if the server currently has at least 1 active key in the enabled System/Admin/Env pool.
 */
export async function hasAvailableSystemPoolKey(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<boolean> {
  const policy = await getTrialPoolPublicPolicy(env, fetchImpl, nowMs);
  return policy.enabled && policy.availableKeyCount > 0;
}

function normalizeHealthScope(scope: string | undefined): string {
  const trimmed = (scope || '').trim();
  return trimmed || 'default';
}

function healthScopeKey(fingerprint: string, scope: string): string {
  return `${fingerprint}::${normalizeHealthScope(scope)}`;
}

function isKeyInvalidNow(fingerprint: string, scope: string, nowMs: number): boolean {
  const globalInvalidUntil = keyInvalidMap.get(fingerprint) ?? 0;
  if (globalInvalidUntil > nowMs) return true;
  const health = keyHealthMap.get(healthScopeKey(fingerprint, scope));
  return Boolean(health && health.invalidUntilMs > nowMs);
}

function isKeyReady(fingerprint: string, scope: string, nowMs: number): boolean {
  if (isKeyInvalidNow(fingerprint, scope, nowMs)) return false;
  const health = keyHealthMap.get(healthScopeKey(fingerprint, scope));
  if (!health) return true;
  if (health.cooldownUntilMs > nowMs) return false;
  return true;
}

function getKeyCooldownRemainingMs(
  fingerprint: string,
  scope: string,
  nowMs: number
): number {
  if (isKeyInvalidNow(fingerprint, scope, nowMs)) return 0;
  const health = keyHealthMap.get(healthScopeKey(fingerprint, scope));
  if (!health) return 0;
  return Math.max(0, health.cooldownUntilMs - nowMs);
}

function getEarliestCooldownWaitMs(
  entries: readonly SystemPoolKeyEntry[],
  scope: string,
  nowMs: number
): number {
  let minWaitMs = Infinity;
  for (const entry of entries) {
    if (isKeyInvalidNow(entry.fingerprint, scope, nowMs)) continue;
    const rem = getKeyCooldownRemainingMs(entry.fingerprint, scope, nowMs);
    if (rem > 0 && rem < minWaitMs) {
      minWaitMs = rem;
    }
  }
  return Number.isFinite(minWaitMs) ? minWaitMs : 0;
}

function collectScopeCooldownStats(
  entries: readonly SystemPoolKeyEntry[],
  scope: string,
  nowMs: number
): {
  rateLimitPerDayCount: number;
  rateLimitPerMinuteCount: number;
  invalidCount: number;
} {
  let rateLimitPerDayCount = 0;
  let rateLimitPerMinuteCount = 0;
  let invalidCount = 0;
  for (const entry of entries) {
    if (isKeyInvalidNow(entry.fingerprint, scope, nowMs)) {
      invalidCount += 1;
      continue;
    }
    const health = keyHealthMap.get(healthScopeKey(entry.fingerprint, scope));
    if (health && health.cooldownUntilMs > nowMs) {
      if (health.isPerDay) {
        rateLimitPerDayCount += 1;
      } else {
        rateLimitPerMinuteCount += 1;
      }
    }
  }
  return { rateLimitPerDayCount, rateLimitPerMinuteCount, invalidCount };
}

const MAX_POOL_HEALTH_MAP_ENTRIES = 500;

function pruneExpiredPoolHealthMaps(nowMs: number): void {
  if (keyHealthMap.size > MAX_POOL_HEALTH_MAP_ENTRIES) {
    for (const [k, entry] of keyHealthMap.entries()) {
      if (entry.cooldownUntilMs <= nowMs && entry.invalidUntilMs <= nowMs) {
        keyHealthMap.delete(k);
      }
    }
  }
  if (keyInvalidMap.size > MAX_POOL_HEALTH_MAP_ENTRIES) {
    for (const [k, untilMs] of keyInvalidMap.entries()) {
      if (untilMs <= nowMs) {
        keyInvalidMap.delete(k);
      }
    }
  }
}

function markKeyCooldown(
  fingerprint: string,
  scope: string,
  nowMs: number,
  retryAfterSec?: number,
  options?: { isPerDayOrLimitZero?: boolean; isLimitZero?: boolean }
): void {
  pruneExpiredPoolHealthMaps(nowMs);
  const isPerDay = Boolean(options?.isPerDayOrLimitZero);
  const waitMs = isPerDay
    ? (options?.isLimitZero ? ZERO_LIMIT_COOLDOWN_MS : dailyQuotaCooldownSeconds(nowMs) * 1000)
    : typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.max(MIN_429_COOLDOWN_MS, Math.min(MAX_429_COOLDOWN_MS, Math.ceil(retryAfterSec * 1000)))
      : DEFAULT_429_COOLDOWN_MS;
  const mapKey = healthScopeKey(fingerprint, scope);
  const existing = keyHealthMap.get(mapKey) ?? { cooldownUntilMs: 0, invalidUntilMs: 0 };
  existing.cooldownUntilMs = Math.max(existing.cooldownUntilMs, nowMs + waitMs);
  if (isPerDay) {
    existing.isPerDay = true;
  } else if (existing.cooldownUntilMs <= nowMs + MAX_429_COOLDOWN_MS) {
    existing.isPerDay = false;
  }
  keyHealthMap.set(mapKey, existing);
}

function markKeyTemporaryInvalid(fingerprint: string, nowMs: number): void {
  pruneExpiredPoolHealthMaps(nowMs);
  const until = nowMs + DEFAULT_INVALID_COOLDOWN_MS;
  const existingGlobal = keyInvalidMap.get(fingerprint) ?? 0;
  keyInvalidMap.set(fingerprint, Math.max(existingGlobal, until));
}

function markKeyForbiddenCooldown(
  fingerprint: string,
  scope: string,
  nowMs: number
): void {
  pruneExpiredPoolHealthMaps(nowMs);
  const mapKey = healthScopeKey(fingerprint, scope);
  const existing = keyHealthMap.get(mapKey) ?? { cooldownUntilMs: 0, invalidUntilMs: 0 };
  existing.cooldownUntilMs = Math.max(existing.cooldownUntilMs, nowMs + DEFAULT_FORBIDDEN_COOLDOWN_MS);
  keyHealthMap.set(mapKey, existing);
}

const LIMIT_ZERO_REGEX = ZERO_QUOTA_LIMIT_REGEX;
const PER_DAY_OR_LIMIT_ZERO_429_REGEX = new RegExp(
  `${ZERO_QUOTA_LIMIT_REGEX.source}|PerDay|GenerateRequestsPerDay|daily\\s*quota|quota.*per\\s*day|requests\\s*per\\s*day`,
  'i'
);
const PER_MINUTE_429_REGEX = /PerMinute|RequestsPerMinute|TokensPerMinute|\brpm\b|\btpm\b/i;
const STRICT_PER_DAY_OR_LIMIT_ZERO_REGEX = new RegExp(
  `${ZERO_QUOTA_LIMIT_REGEX.source}|PerDay|GenerateRequestsPerDay|requests[\\s_-]*per[\\s_-]*day|\\brpd\\b`,
  'i'
);

function classifyPoolRotatableError(err: unknown): {
  kind: 'rate_limit' | 'invalid_key' | 'forbidden_rotate' | 'other';
  retryAfterSec?: number;
  isPerDayOrLimitZero?: boolean;
  isLimitZero?: boolean;
} {
  if (!err || typeof err !== 'object') {
    const str = String(err ?? '');
    if (/\b429\b|RESOURCE_EXHAUSTED|quota|rate limit/i.test(str)) {
      const rawRetryAfterSec = parseRetryAfterSeconds(str);
      let isPerDayOrLimitZero = PER_DAY_OR_LIMIT_ZERO_429_REGEX.test(str);
      const isExplicitRpmOrShortRetry =
        PER_MINUTE_429_REGEX.test(str) ||
        (typeof rawRetryAfterSec === 'number' &&
          Number.isFinite(rawRetryAfterSec) &&
          rawRetryAfterSec >= 1 &&
          rawRetryAfterSec <= 60);
      if (isExplicitRpmOrShortRetry && !STRICT_PER_DAY_OR_LIMIT_ZERO_REGEX.test(str)) {
        isPerDayOrLimitZero = false;
      }
      return {
        kind: 'rate_limit',
        retryAfterSec: isPerDayOrLimitZero ? undefined : rawRetryAfterSec,
        isPerDayOrLimitZero,
        isLimitZero: LIMIT_ZERO_REGEX.test(str),
      };
    }
    if (/API_KEY_INVALID|API key not valid|API_KEY_SERVICE_BLOCKED/i.test(str)) {
      return { kind: 'invalid_key' };
    }
    return { kind: 'other' };
  }

  const rec = err as Record<string, unknown>;
  const msg = `${typeof rec.message === 'string' ? rec.message : ''} ${
    typeof rec.detail === 'string' ? rec.detail : ''
  } ${typeof rec.rawError === 'string' ? rec.rawError : ''}`;

  const rawRetryAfterSec =
    typeof rec.retryAfterSec === 'number' && Number.isFinite(rec.retryAfterSec)
      ? rec.retryAfterSec
      : parseRetryAfterSeconds(msg);
  let isPerDayOrLimitZero = PER_DAY_OR_LIMIT_ZERO_429_REGEX.test(msg);
  const isExplicitRpmOrShortRetry =
    PER_MINUTE_429_REGEX.test(msg) ||
    (typeof rawRetryAfterSec === 'number' &&
      Number.isFinite(rawRetryAfterSec) &&
      rawRetryAfterSec >= 1 &&
      rawRetryAfterSec <= 60);
  if (isExplicitRpmOrShortRetry && !STRICT_PER_DAY_OR_LIMIT_ZERO_REGEX.test(msg)) {
    isPerDayOrLimitZero = false;
  }
  const isLimitZero = LIMIT_ZERO_REGEX.test(msg);
  const retryAfterSec = isPerDayOrLimitZero ? undefined : rawRetryAfterSec;

  if (rec.isRateLimit === true || rec.status === 429 || rec.code === 429) {
    return { kind: 'rate_limit', retryAfterSec, isPerDayOrLimitZero, isLimitZero };
  }
  if (/RESOURCE_EXHAUSTED|rate limit|quota exceeded/i.test(msg)) {
    return { kind: 'rate_limit', retryAfterSec, isPerDayOrLimitZero, isLimitZero };
  }

  if (rec.isInvalidKey === true) {
    return { kind: 'invalid_key' };
  }

  const statusNum =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.code === 'number'
        ? rec.code
        : undefined;

  if (statusNum === 401) {
    return { kind: 'invalid_key' };
  }
  if (
    statusNum === 400 &&
    /API_KEY_INVALID|API key not valid|INVALID_ARGUMENT.*key/i.test(msg)
  ) {
    return { kind: 'invalid_key' };
  }
  if (statusNum === 403) {
    const isAccountRevoked =
      /API_KEY_INVALID|API key not valid|CONSUMER_INVALID|API_KEY_SERVICE_BLOCKED|revoked|deleted/i.test(
        msg
      );
    const isModelOnlyDenied =
      !isAccountRevoked &&
      /model|gemini-|pro-preview|billing|tier|allowlist|access to|not supported|not available/i.test(
        msg
      );
    if (!isModelOnlyDenied) {
      return { kind: 'invalid_key' };
    }
    // Model/tier-scoped 403 on this pool key -> rotate to another pool key without permanently marking invalid
    return { kind: 'forbidden_rotate' };
  }

  return { kind: 'other' };
}

function createPoolUnavailableError(
  operation: string,
  reason: 'disabled_or_empty' | 'all_cooling',
  earliestWaitMs?: number,
  poolDiag?: PoolExecutionDiagnostics
): SystemKeyPoolUnavailableError {
  const isRateLimit = reason === 'all_cooling';
  const isPurePerDayExhausted = Boolean(
    isRateLimit &&
      poolDiag &&
      poolDiag.rateLimitPerDayCount > 0 &&
      poolDiag.rateLimitPerMinuteCount === 0
  );
  const retryAfterSec =
    isRateLimit && !isPurePerDayExhausted
      ? Math.max(
          5,
          Math.min(
            60,
            Math.ceil(
              (typeof earliestWaitMs === 'number' && earliestWaitMs > 0
                ? earliestWaitMs
                : DEFAULT_429_COOLDOWN_MS) / 1000
            )
          )
        )
      : undefined;
  const err = new Error(
    isPurePerDayExhausted
      ? 'Kho API dùng thử đã hết hạn mức ngày (RPD / limit: 0) cho model hiện tại. Vui lòng thêm Gemini API Key cá nhân miễn phí hoặc thử lại sau.'
      : isRateLimit
        ? 'Kho API Key dùng chung trên máy chủ đang tạm quá tải (429). Vui lòng thử lại sau ít giây hoặc thêm API Key cá nhân.'
        : 'Kho API Key dùng thử trên máy chủ chưa sẵn sàng hoặc đang tạm tắt.'
  ) as SystemKeyPoolUnavailableError;
  err.name = 'SystemKeyPoolUnavailableError';
  err.status = isRateLimit ? 429 : 401;
  err.code = isRateLimit ? 'SYSTEM_POOL_RATE_LIMITED' : 'SYSTEM_POOL_UNAVAILABLE';
  err.isRateLimit = isRateLimit;
  err.isInvalidKey = !isRateLimit;
  err.isTransientOverload = false;
  if (retryAfterSec !== undefined) {
    err.retryAfterSec = retryAfterSec;
  }
  if (poolDiag) {
    err.poolDiag = { ...poolDiag };
  }
  err.detail = isPurePerDayExhausted
    ? `Các Key dùng chung hiện đang hết hạn mức ngày cho ${poolDiag?.scope || 'model này'}. Hãy thêm Gemini API Key cá nhân miễn phí để chạy tốc độ cao.`
    : isRateLimit
      ? `Toàn bộ Key dùng chung đang nghỉ giải nhiệt (còn ~${retryAfterSec}s). Bạn có thể đợi vài giây hoặc thêm Gemini API Key cá nhân miễn phí.`
      : 'Vui lòng cấu hình Kho API dùng thử trong trang Admin, thiết lập GEMINI_API_KEY trên máy chủ, hoặc thêm API Key cá nhân.';
  const diagSuffix = poolDiag
    ? ` scope=${poolDiag.scope} total=${poolDiag.totalKeys} tried=${poolDiag.attemptedKeys} rpd=${poolDiag.rateLimitPerDayCount} rpm=${poolDiag.rateLimitPerMinuteCount} inv=${poolDiag.invalidCount}`
    : '';
  err.rawError = `[${err.status}] (${operation}) ${err.code}${retryAfterSec ? ` retryAfterSec=${retryAfterSec}` : ''}${diagSuffix}`;
  return err;
}

function defaultPoolSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Executes an async Gemini operation using the server-side System/Admin API Key Pool
 * with per-scope (`healthScope` / `bucket`) cooldown isolation, randomized starting index,
 * per-day vs RPM 429 classification, bounded failover (up to three attempts, even with a large pool),
 * 36s wall-clock deadline budget, short-cooldown wait-and-retry, and redacted `poolDiag`.
 */
export async function executeWithSystemKeyPool<T>(
  operationFn: (apiKey: string) => Promise<T>,
  options?: {
    operation?: string;
    bucket?: SystemKeyPoolBucket;
    /** Optional per-model or per-task health scope (defaults to `bucket` or `'default'`). */
    healthScope?: string;
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    nowMs?: number;
    maxAttempts?: number;
    /** Hard wall-clock budget in ms for key rotation within one request (default 36_000). */
    deadlineMs?: number;
    /** Optional monotonic clock for deterministic deadline testing (defaults to `Date.now`). */
    clockNowMs?: () => number;
    random?: () => number;
    sleep?: (ms: number) => Promise<void>;
    /** When true (fallback model pass), tries non-invalid keys even if cooling on primary model. */
    ignoreRateLimitCooldown?: boolean;
    /** When true (fallback model pass), avoids poisoning primary-bucket cooldown on 429. */
    skipRateLimitCooldownRecord?: boolean;
  }
): Promise<T> {
  const env = options?.env ?? process.env;
  const fetchImpl = options?.fetchImpl ?? fetch;
  let effectiveNowMs = options?.nowMs ?? Date.now();
  const operation = options?.operation ?? 'gemini-pool';
  const scope = normalizeHealthScope(options?.healthScope ?? options?.bucket ?? 'default');
  const randomFn = options?.random ?? Math.random;
  const sleepFn = options?.sleep ?? defaultPoolSleep;
  const ignoreCooldown = Boolean(options?.ignoreRateLimitCooldown);
  const skipCooldownRecord = Boolean(options?.skipRateLimitCooldownRecord);
  const deadlineMs =
    typeof options?.deadlineMs === 'number' && Number.isFinite(options.deadlineMs) && options.deadlineMs > 0
      ? options.deadlineMs
      : DEFAULT_POOL_DEADLINE_MS;
  const clockNowMs = options?.clockNowMs ?? Date.now;
  const loopStartRealMs = clockNowMs();

  const cooldownSyncCtx = resolveSupabaseCooldownSyncContext(env, fetchImpl);
  const pendingCooldownDbWrites: Promise<void>[] = [];
  const scheduleLongTermCooldownPersist = (params: {
    apiKey: string;
    modelScope: string;
    durationMs: number;
    reason: 'rpd_429' | 'limit_zero' | 'invalid';
    nowMs: number;
  }) => {
    if (!cooldownSyncCtx) return;
    if (params.durationMs < LONG_TERM_COOLDOWN_PERSIST_MIN_MS && params.reason !== 'invalid') {
      return;
    }
    pendingCooldownDbWrites.push(
      persistLongTermCooldownToSupabase(cooldownSyncCtx, {
        apiKey: params.apiKey,
        modelScope: params.modelScope,
        cooldownUntilMs: params.nowMs + params.durationMs,
        durationMs: params.durationMs,
        reason: params.reason,
        nowMs: params.nowMs,
      })
    );
  };

  const checkAndNotifyLowPoolHealth = (
    poolEntries: SystemPoolKeyEntry[],
    targetScope: string,
    ts: number
  ) => {
    if (poolEntries.length < 5) return;
    const readyCount = poolEntries.filter((entry) =>
      isKeyReady(entry.fingerprint, targetScope, ts)
    ).length;
    if (readyCount / poolEntries.length < 0.2) {
      void notifyTrialPoolLowHealth(
        {
          readyKeys: readyCount,
          totalKeys: poolEntries.length,
          scope: targetScope,
        },
        env,
        fetchImpl,
        ts
      ).catch(() => {
        // Best-effort low-health alert — never disrupt request execution
      });
    }
  };

  const snapshot = await loadResolvedPoolSnapshot(env, fetchImpl, effectiveNowMs);
  if (!snapshot.config.enabled || snapshot.keys.length === 0) {
    throw createPoolUnavailableError(operation, 'disabled_or_empty', undefined, {
      totalKeys: 0,
      attemptedKeys: 0,
      rateLimitPerDayCount: 0,
      rateLimitPerMinuteCount: 0,
      invalidCount: 0,
      scope,
    });
  }

  try {
  const allKeys = snapshot.keys;
  let readyKeys = ignoreCooldown
    ? allKeys.filter((entry) => !isKeyInvalidNow(entry.fingerprint, scope, effectiveNowMs))
    : allKeys.filter((entry) => isKeyReady(entry.fingerprint, scope, effectiveNowMs));

  if (readyKeys.length === 0) {
    const earliestWaitMs = getEarliestCooldownWaitMs(allKeys, scope, effectiveNowMs);
    const scopeStats = collectScopeCooldownStats(allKeys, scope, effectiveNowMs);
    const allCoolingDiag: PoolExecutionDiagnostics = {
      totalKeys: allKeys.length,
      attemptedKeys: 0,
      rateLimitPerDayCount: scopeStats.rateLimitPerDayCount,
      rateLimitPerMinuteCount: scopeStats.rateLimitPerMinuteCount,
      invalidCount: scopeStats.invalidCount,
      scope,
    };

    if (
      !ignoreCooldown &&
      earliestWaitMs > 0 &&
      earliestWaitMs <= SHORT_COOLDOWN_WAIT_THRESHOLD_MS
    ) {
      const waitMs = earliestWaitMs + SHORT_COOLDOWN_WAIT_BUFFER_MS;
      await sleepFn(waitMs);
      effectiveNowMs += waitMs;
      readyKeys = allKeys.filter((entry) => isKeyReady(entry.fingerprint, scope, effectiveNowMs));
      if (readyKeys.length > 0) {
        // Try 1 recovered key cleanly
        const recovered = readyKeys[0];
        allCoolingDiag.attemptedKeys = 1;
        try {
          return await operationFn(recovered.apiKey);
        } catch (retryErr) {
          const retryClass = classifyPoolRotatableError(retryErr);
          if (retryClass.kind === 'rate_limit') {
            if (retryClass.isPerDayOrLimitZero) {
              allCoolingDiag.rateLimitPerDayCount += 1;
            } else {
              allCoolingDiag.rateLimitPerMinuteCount += 1;
            }
            if (!skipCooldownRecord) {
              markKeyCooldown(recovered.fingerprint, scope, effectiveNowMs, retryClass.retryAfterSec, {
                isPerDayOrLimitZero: retryClass.isPerDayOrLimitZero,
                isLimitZero: retryClass.isLimitZero,
              });
              if (retryClass.isPerDayOrLimitZero) {
                scheduleLongTermCooldownPersist({
                  apiKey: recovered.apiKey,
                  modelScope: scope,
                  durationMs: retryClass.isLimitZero ? ZERO_LIMIT_COOLDOWN_MS : dailyQuotaCooldownSeconds(effectiveNowMs) * 1000,
                  reason: retryClass.isLimitZero ? 'limit_zero' : 'rpd_429',
                  nowMs: effectiveNowMs,
                });
                checkAndNotifyLowPoolHealth(allKeys, scope, effectiveNowMs);
              }
            }
            if (retryErr && typeof retryErr === 'object') {
              (retryErr as { poolDiag?: PoolExecutionDiagnostics }).poolDiag = {
                ...allCoolingDiag,
              };
              if (retryClass.isPerDayOrLimitZero) {
                delete (retryErr as { retryAfterSec?: number }).retryAfterSec;
              } else if (!(retryErr as { retryAfterSec?: number }).retryAfterSec) {
                const nextWaitMs = getEarliestCooldownWaitMs(allKeys, scope, effectiveNowMs);
                (retryErr as { retryAfterSec?: number }).retryAfterSec = Math.max(
                  5,
                  Math.min(60, Math.ceil((nextWaitMs > 0 ? nextWaitMs : DEFAULT_429_COOLDOWN_MS) / 1000))
                );
              }
            }
            throw retryErr;
          }
          if (retryClass.kind === 'forbidden_rotate') {
            markKeyForbiddenCooldown(recovered.fingerprint, scope, effectiveNowMs);
          } else if (retryClass.kind === 'invalid_key') {
            allCoolingDiag.invalidCount += 1;
            markKeyTemporaryInvalid(recovered.fingerprint, effectiveNowMs);
            scheduleLongTermCooldownPersist({
              apiKey: recovered.apiKey,
              modelScope: INVALID_KEY_COOLDOWN_SCOPE,
              durationMs: DEFAULT_INVALID_COOLDOWN_MS,
              reason: 'invalid',
              nowMs: effectiveNowMs,
            });
            checkAndNotifyLowPoolHealth(allKeys, scope, effectiveNowMs);
          }
          if (retryErr && typeof retryErr === 'object') {
            (retryErr as { poolDiag?: PoolExecutionDiagnostics }).poolDiag = {
              ...allCoolingDiag,
            };
          }
          throw retryErr;
        }
      }
    }

    throw createPoolUnavailableError(operation, 'all_cooling', earliestWaitMs, allCoolingDiag);
  }

  // Partition into healthy-in-vault keys vs vault-cooldown fallback keys.
  // - In real production (no custom `options.random` injected) with >10 healthy keys:
  //   apply Fisher-Yates shuffle inside the healthy (`vaultStatus !== 'cooldown'`) tier so we
  //   avoid hammering consecutive keys created under the same Gmail, while strictly keeping
  //   healthy keys ahead of vault-cooldown keys.
  // - When `options.random` IS injected (or <=10 keys): preserve deterministic circular startIdx.
  const preferredReadyKeys = readyKeys.filter((entry) => entry.vaultStatus !== 'cooldown');
  const deprioritizedReadyKeys = readyKeys.filter((entry) => entry.vaultStatus === 'cooldown');
  const hasExplicitRandom = typeof options?.random === 'function';

  let orderedCandidates: SystemPoolKeyEntry[];
  if (!hasExplicitRandom && preferredReadyKeys.length > 10) {
    const shuffledPreferred = [...preferredReadyKeys];
    for (let i = shuffledPreferred.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffledPreferred[i];
      shuffledPreferred[i] = shuffledPreferred[j];
      shuffledPreferred[j] = tmp;
    }
    orderedCandidates =
      deprioritizedReadyKeys.length > 0
        ? [...shuffledPreferred, ...deprioritizedReadyKeys]
        : shuffledPreferred;
  } else {
    const rawRand = randomFn();
    const safeRand = Number.isFinite(rawRand) && rawRand >= 0 ? rawRand % 1 : 0;
    if (preferredReadyKeys.length > 0 && deprioritizedReadyKeys.length > 0) {
      const startIdx = Math.floor(safeRand * preferredReadyKeys.length) % preferredReadyKeys.length;
      roundRobinCursor = (startIdx + 1) % Math.max(1, preferredReadyKeys.length);
      orderedCandidates = [
        ...preferredReadyKeys.slice(startIdx),
        ...preferredReadyKeys.slice(0, startIdx),
        ...deprioritizedReadyKeys,
      ];
    } else {
      const startIdx = Math.floor(safeRand * readyKeys.length) % readyKeys.length;
      roundRobinCursor = (startIdx + 1) % Math.max(1, readyKeys.length);
      orderedCandidates = [
        ...readyKeys.slice(startIdx),
        ...readyKeys.slice(0, startIdx),
      ];
    }
  }

  const maxAttempts = resolveEffectivePoolMaxAttempts(
    orderedCandidates.length,
    options?.maxAttempts
  );

  const diag: PoolExecutionDiagnostics = {
    totalKeys: allKeys.length,
    attemptedKeys: 0,
    rateLimitPerDayCount: 0,
    rateLimitPerMinuteCount: 0,
    invalidCount: 0,
    scope,
  };

  let lastError: unknown = null;
  let allTriedWereRateLimit = true;
  let minShortRetryAfterSec: number | undefined;
  const triedFingerprints = new Set<string>();

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0 && clockNowMs() - loopStartRealMs >= deadlineMs) {
      break;
    }
    const candidate = orderedCandidates[attempt];
    triedFingerprints.add(candidate.fingerprint);
    diag.attemptedKeys += 1;
    try {
      return await operationFn(candidate.apiKey);
    } catch (err) {
      lastError = err;
      const classification = classifyPoolRotatableError(err);
      if (classification.kind === 'rate_limit') {
        if (classification.isPerDayOrLimitZero) {
          diag.rateLimitPerDayCount += 1;
        } else {
          diag.rateLimitPerMinuteCount += 1;
        }
        if (!skipCooldownRecord) {
          markKeyCooldown(
            candidate.fingerprint,
            scope,
            effectiveNowMs,
            classification.retryAfterSec,
            { isPerDayOrLimitZero: classification.isPerDayOrLimitZero, isLimitZero: classification.isLimitZero }
          );
          if (classification.isPerDayOrLimitZero) {
            scheduleLongTermCooldownPersist({
              apiKey: candidate.apiKey,
              modelScope: scope,
              durationMs: classification.isLimitZero ? ZERO_LIMIT_COOLDOWN_MS : dailyQuotaCooldownSeconds(effectiveNowMs) * 1000,
              reason: classification.isLimitZero ? 'limit_zero' : 'rpd_429',
              nowMs: effectiveNowMs,
            });
            checkAndNotifyLowPoolHealth(allKeys, scope, effectiveNowMs);
          }
        }
        if (
          !classification.isPerDayOrLimitZero &&
          typeof classification.retryAfterSec === 'number' &&
          Number.isFinite(classification.retryAfterSec) &&
          classification.retryAfterSec > 0
        ) {
          minShortRetryAfterSec =
            minShortRetryAfterSec === undefined
              ? classification.retryAfterSec
              : Math.min(minShortRetryAfterSec, classification.retryAfterSec);
        }
        continue;
      }
      allTriedWereRateLimit = false;
      if (classification.kind === 'forbidden_rotate') {
        markKeyForbiddenCooldown(candidate.fingerprint, scope, effectiveNowMs);
        continue;
      }
      if (classification.kind === 'invalid_key') {
        diag.invalidCount += 1;
        markKeyTemporaryInvalid(candidate.fingerprint, effectiveNowMs);
        scheduleLongTermCooldownPersist({
          apiKey: candidate.apiKey,
          modelScope: INVALID_KEY_COOLDOWN_SCOPE,
          durationMs: DEFAULT_INVALID_COOLDOWN_MS,
          reason: 'invalid',
          nowMs: effectiveNowMs,
        });
        checkAndNotifyLowPoolHealth(allKeys, scope, effectiveNowMs);
        continue;
      }
      // Non-key error (e.g., invalid user input, model not found, content safety) -> propagate directly
      throw err;
    }
  }

  // A bounded RPM recovery probe, after the provider retry delay plus jitter (`retryAfterSec <= 8`):
  // Probe a ready key only if the retry budget and deadline permit.
  // Never run backoff for pure per-day / limit: 0 exhaustion or when wall-clock budget is nearly spent.
  if (
    allTriedWereRateLimit &&
    diag.attemptedKeys < MAX_POOL_KEYS_PER_REQUEST &&
    diag.rateLimitPerDayCount === 0 &&
    diag.rateLimitPerMinuteCount > 0 &&
    typeof minShortRetryAfterSec === 'number' &&
    minShortRetryAfterSec > 0 &&
    minShortRetryAfterSec <= SHORT_RPM_BACKOFF_MAX_RETRY_AFTER_SEC &&
    clockNowMs() - loopStartRealMs + minShortRetryAfterSec * 1000 + SHORT_RPM_BACKOFF_MAX_MS < deadlineMs
  ) {
    const jitterRand = randomFn();
    const safeJitter = Number.isFinite(jitterRand) && jitterRand >= 0 ? jitterRand % 1 : 0.5;
    const backoffMs =
      Math.max(SHORT_RPM_BACKOFF_MIN_MS, minShortRetryAfterSec * 1000) +
      Math.floor(safeJitter * (SHORT_RPM_BACKOFF_MAX_MS - SHORT_RPM_BACKOFF_MIN_MS));
    await sleepFn(backoffMs);

    const backoffNowMs = effectiveNowMs + backoffMs;
    const untriedCandidate = allKeys.find(
      (entry) =>
        !triedFingerprints.has(entry.fingerprint) &&
        isKeyReady(entry.fingerprint, scope, backoffNowMs)
    );
    const nonInvalidPool = allKeys.filter(
      (entry) => isKeyReady(entry.fingerprint, scope, backoffNowMs)
    );
    const fallbackCandidate =
      untriedCandidate ??
      (nonInvalidPool.length > 1
        ? nonInvalidPool.find(
            (entry) => entry.fingerprint !== orderedCandidates[maxAttempts - 1]?.fingerprint
          ) ?? nonInvalidPool[0]
        : nonInvalidPool[0]);

    if (fallbackCandidate) {
      diag.attemptedKeys += 1;
      try {
        return await operationFn(fallbackCandidate.apiKey);
      } catch (retryErr) {
        lastError = retryErr;
        const retryClass = classifyPoolRotatableError(retryErr);
        if (retryClass.kind === 'rate_limit') {
          if (retryClass.isPerDayOrLimitZero) {
            diag.rateLimitPerDayCount += 1;
          } else {
            diag.rateLimitPerMinuteCount += 1;
          }
          if (!skipCooldownRecord) {
            markKeyCooldown(
              fallbackCandidate.fingerprint,
              scope,
              backoffNowMs,
              retryClass.retryAfterSec,
              { isPerDayOrLimitZero: retryClass.isPerDayOrLimitZero, isLimitZero: retryClass.isLimitZero }
            );
            if (retryClass.isPerDayOrLimitZero) {
              scheduleLongTermCooldownPersist({
                apiKey: fallbackCandidate.apiKey,
                modelScope: scope,
                durationMs: retryClass.isLimitZero ? ZERO_LIMIT_COOLDOWN_MS : dailyQuotaCooldownSeconds(backoffNowMs) * 1000,
                reason: retryClass.isLimitZero ? 'limit_zero' : 'rpd_429',
                nowMs: backoffNowMs,
              });
              checkAndNotifyLowPoolHealth(allKeys, scope, backoffNowMs);
            }
          }
        } else if (retryClass.kind === 'forbidden_rotate') {
          markKeyForbiddenCooldown(fallbackCandidate.fingerprint, scope, backoffNowMs);
        } else if (retryClass.kind === 'invalid_key') {
          diag.invalidCount += 1;
          markKeyTemporaryInvalid(fallbackCandidate.fingerprint, backoffNowMs);
          scheduleLongTermCooldownPersist({
            apiKey: fallbackCandidate.apiKey,
            modelScope: INVALID_KEY_COOLDOWN_SCOPE,
            durationMs: DEFAULT_INVALID_COOLDOWN_MS,
            reason: 'invalid',
            nowMs: backoffNowMs,
          });
          checkAndNotifyLowPoolHealth(allKeys, scope, backoffNowMs);
        }
      }
    }
  }

  const finalEarliestWaitMs = getEarliestCooldownWaitMs(allKeys, scope, effectiveNowMs);
  const isPurePerDayFailure =
    diag.rateLimitPerDayCount > 0 && diag.rateLimitPerMinuteCount === 0;

  if (lastError && typeof lastError === 'object') {
    (lastError as { poolDiag?: PoolExecutionDiagnostics }).poolDiag = { ...diag };
    if (isPurePerDayFailure) {
      delete (lastError as { retryAfterSec?: number }).retryAfterSec;
    } else if (
      allTriedWereRateLimit &&
      !(lastError as { retryAfterSec?: number }).retryAfterSec &&
      finalEarliestWaitMs > 0
    ) {
      (lastError as { retryAfterSec?: number }).retryAfterSec = Math.max(
        5,
        Math.min(60, Math.ceil(finalEarliestWaitMs / 1000))
      );
    }
  }

  throw (
    lastError ??
    createPoolUnavailableError(operation, 'all_cooling', finalEarliestWaitMs, diag)
  );
  } finally {
    if (pendingCooldownDbWrites.length > 0) {
      await Promise.allSettled(pendingCooldownDbWrites);
    }
  }
}

/**
 * Inspects current in-RAM health counts for a list of key entries (used for Admin overview diagnostics).
 */
export function countReadySystemPoolKeys(
  entries: readonly { key: string }[],
  nowMs: number = Date.now(),
  scope: string = 'text'
): { total: number; ready: number; coolingOrInvalid: number } {
  let ready = 0;
  for (const entry of entries) {
    if (isKeyReady(hashKeyFingerprint(entry.key), scope, nowMs)) {
      ready += 1;
    }
  }
  return {
    total: entries.length,
    ready,
    coolingOrInvalid: Math.max(0, entries.length - ready),
  };
}
