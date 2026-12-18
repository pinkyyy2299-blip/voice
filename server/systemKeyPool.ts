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
 *   invalidation (400/401/403 key revoked), capped at 5 key attempts per request.
 */

import { createHash } from 'node:crypto';
import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import { decryptVaultPayload } from '../src/utils/authCrypto.ts';
import { maskApiKey, parseRetryAfterSeconds } from '../src/utils/apiKeyManager.ts';
import {
  decryptServerVaultPayload,
  detectVaultEnvelopeVersion,
  encryptServerVaultPayload,
} from './vaultEngine.ts';
import { buildSupabaseServiceHeaders } from './supabaseServerAuth.ts';

export const TRIAL_POOL_SETTING_ID = 'trial_key_pool';
export const SYSTEM_TRIAL_POOL_VAULT_SCOPE = 'system_trial_pool';
export const SYSTEM_POOL_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes
export const DEFAULT_429_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_FORBIDDEN_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_INVALID_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
export const MAX_POOL_KEYS_PER_REQUEST = 6;
export const SHORT_RPM_BACKOFF_MAX_RETRY_AFTER_SEC = 8;
export const SHORT_RPM_BACKOFF_MIN_MS = 1500;
export const SHORT_RPM_BACKOFF_MAX_MS = 3000;
export const MAX_SYSTEM_POOL_KEYS = 200;

export const DEFAULT_TRIAL_MAX_VIDEOS_PER_DAY = 10;
export const DEFAULT_TRIAL_MAX_FOLLOWUP_CALLS_PER_DAY = 250;
export const DEFAULT_TRIAL_MAX_VIDEO_DURATION_SEC = 0; // 0 = no duration cap
export const DEFAULT_TRIAL_MAX_DEMUCS_PER_DAY = 3;

export type TrialPoolSource = 'admin_vault' | 'system_pool';

export interface TrialKeyPoolConfig {
  enabled: boolean;
  source: TrialPoolSource;
  adminUserId: string | null;
  encryptedSystemKeys: string | null;
  maxVideosPerDay: number;
  maxFollowupCallsPerDay: number;
  maxVideoDurationSec: number;
  maxDemucsPerDay: number;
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
  availableKeyCount: number;
  readyKeyCount: number;
  activeSourceResolved: ResolvedTrialPoolSource;
}

export interface StoredSystemPoolKey {
  label: string;
  key: string;
}

export interface SystemPoolKeyEntry {
  fingerprint: string;
  label: string;
  apiKey: string;
  source: 'system_pool' | 'admin_vault' | 'env_fallback';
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
  detail: string;
  rawError: string;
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
}

let cachedSnapshot: CachedPoolSnapshot | null = null;
let roundRobinCursor = 0;
const keyHealthMap = new Map<string, KeyHealthEntry>();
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
  localDevConfigOverride = null;
}

export function getLocalTrialPoolConfigOverride(): TrialKeyPoolConfig | null {
  return localDevConfigOverride ? { ...localDevConfigOverride } : null;
}

export function setLocalTrialPoolConfigOverride(config: TrialKeyPoolConfig | null): void {
  localDevConfigOverride = config ? normalizeTrialKeyPoolConfig(config) : null;
  invalidateSystemKeyPoolCache();
}

function hashKeyFingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim(), 'utf8').digest('hex').slice(0, 16);
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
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
    out.push({ label, key: keyVal });
  }
  return out;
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

async function fetchAdminVaultKeysFromSupabase(params: {
  baseUrl: string;
  serviceRoleKey: string;
  masterSecret: string;
  adminUserId: string | null;
  fetchImpl: typeof fetch;
}): Promise<SystemPoolKeyEntry[]> {
  const { baseUrl, serviceRoleKey, masterSecret, adminUserId, fetchImpl } = params;
  const headers = buildSupabaseServiceHeaders(serviceRoleKey);

  let targetAdminId = adminUserId?.trim() || '';
  if (!targetAdminId) {
    try {
      const adminQuery = `${baseUrl}/rest/v1/profiles?role=eq.admin&status=eq.active&select=id&order=created_at.asc&limit=1`;
      const adminRes = await fetchWithTimeout(fetchImpl, adminQuery, {
        method: 'GET',
        headers,
      });
      if (adminRes.ok) {
        const rows = (await adminRes.json().catch(() => [])) as Array<{ id?: unknown }>;
        const firstId = Array.isArray(rows) && typeof rows[0]?.id === 'string' ? rows[0].id.trim() : '';
        targetAdminId = firstId;
      } else {
        console.warn(
          `[systemKeyPool] Không thể truy vấn danh sách Admin hoạt động (HTTP ${adminRes.status}). Kiểm tra SUPABASE_SERVICE_ROLE_KEY.`
        );
      }
    } catch {
      console.warn('[systemKeyPool] Lỗi kết nối khi tìm tài khoản Admin nguồn trên Supabase.');
      return [];
    }
  }

  if (!targetAdminId) {
    console.warn('[systemKeyPool] Không tìm thấy tài khoản Admin hoạt động nào để đọc user_api_vault.');
    return [];
  }

  const adminIdShort = targetAdminId.slice(0, 8);

  try {
    const vaultQuery = `${baseUrl}/rest/v1/user_api_vault?user_id=eq.${encodeURIComponent(
      targetAdminId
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
      userId: targetAdminId,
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
    }));
  } catch {
    console.warn(
      `[systemKeyPool] Ngoại lệ khi đọc hoặc giải mã user_api_vault của Admin (${adminIdShort}...).`
    );
    return [];
  }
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

  const config: TrialKeyPoolConfig = hasSupabaseBackend
    ? await fetchTrialKeyPoolConfigFromSupabase(baseUrl, serviceRoleKey, fetchImpl)
    : localDevConfigOverride
      ? { ...localDevConfigOverride }
      : { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };

  let keys: SystemPoolKeyEntry[] = [];
  let activeSourceResolved: ResolvedTrialPoolSource = 'none';

  const tryLoadSystemPool = (): boolean => {
    if (!config.encryptedSystemKeys) return false;
    if (!masterSecret) {
      console.warn(
        '[systemKeyPool] Có encryptedSystemKeys trong trial_key_pool nhưng thiếu VAULT_MASTER_SECRET nên không thể giải mã.'
      );
      return false;
    }
    const decrypted = decryptSystemPoolKeysBundle(masterSecret, config.encryptedSystemKeys);
    if (decrypted.length > 0) {
      keys = decrypted.map((entry) => ({
        fingerprint: hashKeyFingerprint(entry.key),
        label: entry.label,
        apiKey: entry.key,
        source: 'system_pool' as const,
      }));
      activeSourceResolved = 'system_pool';
      return true;
    }
    console.warn(
      '[systemKeyPool] Giải mã encryptedSystemKeys trong trial_key_pool trả về 0 Key khả dụng (kiểm tra VAULT_MASTER_SECRET).'
    );
    return false;
  };

  const tryLoadAdminVault = async (): Promise<boolean> => {
    if (!hasSupabaseBackend) return false;
    const adminKeys = await fetchAdminVaultKeysFromSupabase({
      baseUrl,
      serviceRoleKey,
      masterSecret,
      adminUserId: config.adminUserId,
      fetchImpl,
    });
    if (adminKeys.length > 0) {
      keys = adminKeys;
      activeSourceResolved = 'admin_vault';
      return true;
    }
    return false;
  };

  if (config.enabled) {
    if (config.source === 'system_pool') {
      // Priority: system_pool -> admin_vault -> env_fallback
      if (!tryLoadSystemPool()) {
        await tryLoadAdminVault();
      }
    } else {
      // Priority: admin_vault -> system_pool -> env_fallback
      const loadedAdmin = await tryLoadAdminVault();
      if (!loadedAdmin) {
        tryLoadSystemPool();
      }
    }

    // Final fallback: Environment variables (`GEMINI_API_KEYS` + `GEMINI_API_KEY`)
    if (keys.length === 0) {
      const envKeys = extractEnvFallbackKeys(env);
      if (envKeys.length > 0) {
        keys = envKeys;
        activeSourceResolved = 'env_fallback';
      }
    }
  }

  const snapshot: CachedPoolSnapshot = {
    loadedAtMs: nowMs,
    cacheKey,
    config,
    keys,
    activeSourceResolved,
  };
  cachedSnapshot = snapshot;
  return snapshot;
}

/**
 * Returns non-sensitive public policy metadata for trial guards and UI badges.
 * NEVER returns plaintext keys or encrypted key ciphertexts.
 */
export async function getTrialPoolPublicPolicy(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<TrialPoolPublicPolicy> {
  const snapshot = await loadResolvedPoolSnapshot(env, fetchImpl, nowMs);
  const readyKeyCount = snapshot.keys.reduce(
    (count, entry) => count + (isKeyReady(entry.fingerprint, nowMs) ? 1 : 0),
    0
  );
  return {
    enabled: snapshot.config.enabled,
    source: snapshot.config.source,
    adminUserId: snapshot.config.adminUserId,
    maxVideosPerDay: snapshot.config.maxVideosPerDay,
    maxFollowupCallsPerDay: snapshot.config.maxFollowupCallsPerDay,
    maxVideoDurationSec: snapshot.config.maxVideoDurationSec,
    maxDemucsPerDay: snapshot.config.maxDemucsPerDay,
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

function isKeyReady(fingerprint: string, nowMs: number): boolean {
  const health = keyHealthMap.get(fingerprint);
  if (!health) return true;
  if (health.invalidUntilMs > nowMs) return false;
  if (health.cooldownUntilMs > nowMs) return false;
  return true;
}

function isKeyInvalidNow(fingerprint: string, nowMs: number): boolean {
  const health = keyHealthMap.get(fingerprint);
  return Boolean(health && health.invalidUntilMs > nowMs);
}

function markKeyCooldown(fingerprint: string, nowMs: number, retryAfterSec?: number): void {
  const waitMs =
    typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(24 * 60 * 60 * 1000, Math.max(5_000, Math.ceil(retryAfterSec * 1000)))
      : DEFAULT_429_COOLDOWN_MS;
  const existing = keyHealthMap.get(fingerprint) ?? { cooldownUntilMs: 0, invalidUntilMs: 0 };
  existing.cooldownUntilMs = Math.max(existing.cooldownUntilMs, nowMs + waitMs);
  keyHealthMap.set(fingerprint, existing);
}

function markKeyTemporaryInvalid(fingerprint: string, nowMs: number): void {
  const existing = keyHealthMap.get(fingerprint) ?? { cooldownUntilMs: 0, invalidUntilMs: 0 };
  existing.invalidUntilMs = Math.max(existing.invalidUntilMs, nowMs + DEFAULT_INVALID_COOLDOWN_MS);
  keyHealthMap.set(fingerprint, existing);
}

function markKeyForbiddenCooldown(fingerprint: string, nowMs: number): void {
  const existing = keyHealthMap.get(fingerprint) ?? { cooldownUntilMs: 0, invalidUntilMs: 0 };
  existing.cooldownUntilMs = Math.max(existing.cooldownUntilMs, nowMs + DEFAULT_FORBIDDEN_COOLDOWN_MS);
  keyHealthMap.set(fingerprint, existing);
}

function classifyPoolRotatableError(err: unknown): {
  kind: 'rate_limit' | 'invalid_key' | 'forbidden_rotate' | 'other';
  retryAfterSec?: number;
} {
  if (!err || typeof err !== 'object') {
    const str = String(err ?? '');
    if (/\b429\b|RESOURCE_EXHAUSTED|quota|rate limit/i.test(str)) {
      return { kind: 'rate_limit', retryAfterSec: parseRetryAfterSeconds(str) };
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

  const retryAfterSec =
    typeof rec.retryAfterSec === 'number' && Number.isFinite(rec.retryAfterSec)
      ? rec.retryAfterSec
      : parseRetryAfterSeconds(msg);

  if (rec.isRateLimit === true || rec.status === 429 || rec.code === 429) {
    return { kind: 'rate_limit', retryAfterSec };
  }
  if (/RESOURCE_EXHAUSTED|rate limit|quota exceeded/i.test(msg)) {
    return { kind: 'rate_limit', retryAfterSec };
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

function createPoolUnavailableError(operation: string, reason: 'disabled_or_empty' | 'all_cooling'): SystemKeyPoolUnavailableError {
  const isRateLimit = reason === 'all_cooling';
  const err = new Error(
    isRateLimit
      ? 'Kho API Key dùng chung trên máy chủ đang tạm quá tải (429). Vui lòng thử lại sau ít phút hoặc thêm API Key cá nhân.'
      : 'Kho API Key dùng thử trên máy chủ chưa sẵn sàng hoặc đang tạm tắt.'
  ) as SystemKeyPoolUnavailableError;
  err.name = 'SystemKeyPoolUnavailableError';
  err.status = isRateLimit ? 429 : 401;
  err.code = isRateLimit ? 'SYSTEM_POOL_RATE_LIMITED' : 'SYSTEM_POOL_UNAVAILABLE';
  err.isRateLimit = isRateLimit;
  err.isInvalidKey = !isRateLimit;
  err.isTransientOverload = false;
  err.detail = isRateLimit
    ? 'Toàn bộ Key dùng chung đang nghỉ giải nhiệt (cooldown). Bạn có thể chờ ít phút hoặc thêm Gemini API Key cá nhân miễn phí.'
    : 'Vui lòng cấu hình Kho API dùng thử trong trang Admin, thiết lập GEMINI_API_KEY trên máy chủ, hoặc thêm API Key cá nhân.';
  err.rawError = `[${err.status}] (${operation}) ${err.code}`;
  return err;
}

function defaultPoolSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Executes an async Gemini operation using the server-side System/Admin API Key Pool
 * with randomized starting index (prevents serverless cold-start herd on Key #0),
 * automatic failover across up to 6 healthy keys on 429 / 403 / invalid-key errors,
 * and 1 gentle RPM backoff retry (1.5-3s) when all tried keys hit short RPM 429 (retryAfterSec <= 8).
 */
export async function executeWithSystemKeyPool<T>(
  operationFn: (apiKey: string) => Promise<T>,
  options?: {
    operation?: string;
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    nowMs?: number;
    maxAttempts?: number;
    random?: () => number;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<T> {
  const env = options?.env ?? process.env;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const nowMs = options?.nowMs ?? Date.now();
  const operation = options?.operation ?? 'gemini-pool';
  const randomFn = options?.random ?? Math.random;
  const sleepFn = options?.sleep ?? defaultPoolSleep;

  const snapshot = await loadResolvedPoolSnapshot(env, fetchImpl, nowMs);
  if (!snapshot.config.enabled || snapshot.keys.length === 0) {
    throw createPoolUnavailableError(operation, 'disabled_or_empty');
  }

  const allKeys = snapshot.keys;
  const readyKeys = allKeys.filter((entry) => isKeyReady(entry.fingerprint, nowMs));
  if (readyKeys.length === 0) {
    throw createPoolUnavailableError(operation, 'all_cooling');
  }

  // Randomized starting offset per request prevents parallel Vercel Serverless invocations
  // from slamming Key #0 simultaneously.
  const rawRand = randomFn();
  const safeRand = Number.isFinite(rawRand) && rawRand >= 0 ? rawRand % 1 : 0;
  const startIdx = Math.floor(safeRand * readyKeys.length) % readyKeys.length;
  roundRobinCursor = (startIdx + 1) % Math.max(1, readyKeys.length);

  const orderedCandidates = [
    ...readyKeys.slice(startIdx),
    ...readyKeys.slice(0, startIdx),
  ];
  const maxAttempts = Math.max(
    1,
    Math.min(
      options?.maxAttempts ?? MAX_POOL_KEYS_PER_REQUEST,
      MAX_POOL_KEYS_PER_REQUEST,
      orderedCandidates.length
    )
  );

  let lastError: unknown = null;
  let allTriedWereRateLimit = true;
  let minShortRetryAfterSec: number | undefined;
  const triedFingerprints = new Set<string>();

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = orderedCandidates[attempt];
    triedFingerprints.add(candidate.fingerprint);
    try {
      return await operationFn(candidate.apiKey);
    } catch (err) {
      lastError = err;
      const classification = classifyPoolRotatableError(err);
      if (classification.kind === 'rate_limit') {
        markKeyCooldown(candidate.fingerprint, nowMs, classification.retryAfterSec);
        if (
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
        markKeyForbiddenCooldown(candidate.fingerprint, nowMs);
        continue;
      }
      if (classification.kind === 'invalid_key') {
        markKeyTemporaryInvalid(candidate.fingerprint, nowMs);
        continue;
      }
      // Non-key error (e.g., invalid user input, model not found, content safety) -> propagate directly
      throw err;
    }
  }

  // Gentle 1-beat RPM backoff (1.5-3.0s) if every tried key hit a short RPM 429 (`retryAfterSec <= 8`):
  // pause briefly then try 1 more key before returning 429 to the client.
  if (
    allTriedWereRateLimit &&
    typeof minShortRetryAfterSec === 'number' &&
    minShortRetryAfterSec > 0 &&
    minShortRetryAfterSec <= SHORT_RPM_BACKOFF_MAX_RETRY_AFTER_SEC
  ) {
    const jitterRand = randomFn();
    const safeJitter = Number.isFinite(jitterRand) && jitterRand >= 0 ? jitterRand % 1 : 0.5;
    const backoffMs =
      SHORT_RPM_BACKOFF_MIN_MS +
      Math.floor(safeJitter * (SHORT_RPM_BACKOFF_MAX_MS - SHORT_RPM_BACKOFF_MIN_MS));
    await sleepFn(backoffMs);

    const backoffNowMs = nowMs + backoffMs;
    const untriedCandidate = allKeys.find(
      (entry) =>
        !triedFingerprints.has(entry.fingerprint) && !isKeyInvalidNow(entry.fingerprint, backoffNowMs)
    );
    const nonInvalidPool = allKeys.filter(
      (entry) => !isKeyInvalidNow(entry.fingerprint, backoffNowMs)
    );
    const fallbackCandidate =
      untriedCandidate ??
      (nonInvalidPool.length > 1
        ? nonInvalidPool.find(
            (entry) => entry.fingerprint !== orderedCandidates[maxAttempts - 1]?.fingerprint
          ) ?? nonInvalidPool[0]
        : nonInvalidPool[0]);

    if (fallbackCandidate) {
      try {
        return await operationFn(fallbackCandidate.apiKey);
      } catch (retryErr) {
        lastError = retryErr;
        const retryClass = classifyPoolRotatableError(retryErr);
        if (retryClass.kind === 'rate_limit') {
          markKeyCooldown(fallbackCandidate.fingerprint, backoffNowMs, retryClass.retryAfterSec);
        } else if (retryClass.kind === 'forbidden_rotate') {
          markKeyForbiddenCooldown(fallbackCandidate.fingerprint, backoffNowMs);
        } else if (retryClass.kind === 'invalid_key') {
          markKeyTemporaryInvalid(fallbackCandidate.fingerprint, backoffNowMs);
        }
      }
    }
  }

  throw lastError ?? createPoolUnavailableError(operation, 'all_cooling');
}

/**
 * Inspects current in-RAM health counts for a list of key entries (used for Admin overview diagnostics).
 */
export function countReadySystemPoolKeys(
  entries: readonly { key: string }[],
  nowMs: number = Date.now()
): { total: number; ready: number; coolingOrInvalid: number } {
  let ready = 0;
  for (const entry of entries) {
    if (isKeyReady(hashKeyFingerprint(entry.key), nowMs)) {
      ready += 1;
    }
  }
  return {
    total: entries.length,
    ready,
    coolingOrInvalid: Math.max(0, entries.length - ready),
  };
}
