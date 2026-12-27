import type {
  AccountSettingsSnapshot,
  ApiKeyState,
  AuthBackendMode,
  KeyPoolStatus,
  StoredApiKey,
  SystemKeyMeta,
} from '../types';
import {
  API_KEY_STORAGE_KEY,
  DEFAULT_API_KEY_STATE,
  DEFAULT_SYSTEM_KEY_META,
  MAX_GROQ_POOL_KEYS,
  MAX_POOL_KEYS,
  sanitizeModelCooldowns,
  SYSTEM_KEY_ID,
} from '../utils/apiKeyManager';
import { decryptVaultPayload, encryptVaultPayload } from '../utils/authCrypto';
import { sanitizeGlossaryEntries } from '../utils/glossary';
import { getAuthBackendMode, getSupabaseClient } from './supabaseClient';
import { getStoredSessionToken } from './commercialService';
import type { StorageLike } from './authService';
import { addDiagnosticLog } from '../utils/diagnosticsLog';

export interface AccountVaultData {
  apiKeyState: ApiKeyState;
  settings: AccountSettingsSnapshot;
  source: 'supabase' | 'local' | 'default';
  syncedAtIso?: string;
}

export interface AccountSyncResult {
  ok: boolean;
  mode: AuthBackendMode;
  syncedAtIso?: string;
  error?: string;
}

export interface SyncStorageAdapter {
  local?: StorageLike | null;
  forceMode?: AuthBackendMode;
  vaultEndpoint?: string;
}

async function buildSupabaseVaultAuthHeaders(): Promise<Record<string, string> | null> {
  const supabase = getSupabaseClient();
  if (!supabase) return null;
  try {
    const { data } = await supabase.auth.getSession();
    const accessToken = data?.session?.access_token?.trim();
    if (!accessToken) return null;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    };
    try {
      const sessionToken = getStoredSessionToken();
      if (sessionToken) {
        headers['x-session-token'] = sessionToken;
      }
    } catch {
      // Ignore restricted storage errors
    }
    return headers;
  } catch {
    return null;
  }
}

/**
 * Isolated per-account storage keys (Local Mode & offline cache):
 *   - api_keys_<userId>
 *   - settings_<userId>
 */
export function getUserApiKeysStorageKey(userId: string): string {
  return `api_keys_${userId}`;
}

export function getUserSettingsStorageKey(userId: string): string {
  return `settings_${userId}`;
}

function getLocalStorage(adapter?: SyncStorageAdapter): StorageLike | null {
  if (adapter && adapter.local !== undefined) {
    return adapter.local;
  }
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function normalizePoolStatus(raw: unknown): KeyPoolStatus {
  if (raw === 'cooldown' || raw === 'rate_limited') return 'cooldown';
  if (raw === 'invalid') return 'invalid';
  return 'ready';
}

/**
 * Validates and normalizes any decrypted or stored ApiKeyState payload.
 */
export function sanitizeAccountApiKeyState(raw: unknown): ApiKeyState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ...DEFAULT_API_KEY_STATE,
      keys: [],
      systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    };
  }
  const obj = raw as Partial<ApiKeyState> & { keys?: Array<Record<string, unknown>> };
  const seenKeys = new Set<string>();
  const validKeys: StoredApiKey[] = [];

  if (Array.isArray(obj.keys)) {
    for (const item of obj.keys) {
      if (validKeys.length >= MAX_POOL_KEYS) break;
      if (!item || typeof item.key !== 'string') continue;
      const cleanKey = item.key.trim();
      if (cleanKey.length < 10 || /[\r\n]/.test(cleanKey) || seenKeys.has(cleanKey)) {
        continue;
      }
      seenKeys.add(cleanKey);
      const rawStatus = normalizePoolStatus(item.status);
      const rawCooldownUntil =
        rawStatus === 'cooldown' && typeof item.cooldownUntil === 'number' && Number.isFinite(item.cooldownUntil)
          ? item.cooldownUntil
          : undefined;
      const nowMs = Date.now();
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
        addedAt: typeof item.addedAt === 'string' ? item.addedAt : new Date().toISOString(),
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

  const sysRaw = obj.systemKeyMeta as Partial<SystemKeyMeta> | undefined;
  const rawSysStatus = normalizePoolStatus(sysRaw?.status);
  const rawSysCooldownUntil =
    rawSysStatus === 'cooldown' &&
    typeof sysRaw?.cooldownUntil === 'number' &&
    Number.isFinite(sysRaw.cooldownUntil)
      ? sysRaw.cooldownUntil
      : undefined;
  const sysExpired =
    rawSysStatus === 'cooldown' && (!rawSysCooldownUntil || rawSysCooldownUntil <= Date.now());
  const sysStatus: KeyPoolStatus = sysExpired ? 'ready' : rawSysStatus;
  const systemKeyMeta: SystemKeyMeta = {
    status: sysStatus,
    cooldownUntil: sysStatus === 'cooldown' ? rawSysCooldownUntil : undefined,
    lastError:
      sysStatus === 'ready'
        ? undefined
        : typeof sysRaw?.lastError === 'string'
          ? sysRaw.lastError
          : undefined,
  };

  const activeExists =
    obj.activeKeyId === SYSTEM_KEY_ID || validKeys.some((k) => k.id === obj.activeKeyId);

  let groqApiKey: string | undefined;
  const groqKeySet = new Set<string>();
  const addCleanGroq = (candidate: unknown) => {
    if (groqKeySet.size >= MAX_GROQ_POOL_KEYS || typeof candidate !== 'string') return;
    const clean = candidate.trim();
    if (clean.length > 0 && clean.length <= 256 && !/[\s\r\n]/.test(clean)) {
      groqKeySet.add(clean);
    }
  };
  addCleanGroq(obj.groqApiKey);
  if (Array.isArray(obj.groqApiKeys)) {
    for (const k of obj.groqApiKeys) addCleanGroq(k);
  }
  const groqList = Array.from(groqKeySet);
  if (groqList.length > 0) {
    groqApiKey = groqList[0];
  }

  let azureSpeechKey: string | undefined;
  if (typeof obj.azureSpeechKey === 'string') {
    const cleanAzKey = obj.azureSpeechKey.trim();
    if (cleanAzKey.length >= 16 && cleanAzKey.length <= 256 && !/[\s\r\n]/.test(cleanAzKey)) {
      azureSpeechKey = cleanAzKey;
    }
  }
  let azureSpeechRegion: string | undefined;
  if (typeof obj.azureSpeechRegion === 'string') {
    const cleanAzRegion = obj.azureSpeechRegion.trim().toLowerCase();
    if (/^[a-z0-9]{2,32}$/.test(cleanAzRegion)) {
      azureSpeechRegion = cleanAzRegion;
    }
  }

  return {
    keys: validKeys,
    activeKeyId:
      activeExists && typeof obj.activeKeyId === 'string' ? obj.activeKeyId : SYSTEM_KEY_ID,
    autoRotateOn429: typeof obj.autoRotateOn429 === 'boolean' ? obj.autoRotateOn429 : true,
    systemKeyMeta,
    ...(groqApiKey ? { groqApiKey } : {}),
    ...(groqList.length > 1 ? { groqApiKeys: groqList } : {}),
    ...(azureSpeechKey ? { azureSpeechKey } : {}),
    ...(azureSpeechRegion ? { azureSpeechRegion } : {}),
  };
}

function sanitizeSettingsSnapshot(raw: unknown): AccountSettingsSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const settings: AccountSettingsSnapshot = {};
  if (typeof obj.analysisModel === 'string' && obj.analysisModel.trim()) {
    settings.analysisModel = obj.analysisModel.trim();
  }
  if (typeof obj.autoAnalyzeOnDrop === 'boolean') {
    settings.autoAnalyzeOnDrop = obj.autoAnalyzeOnDrop;
  }
  if (typeof obj.autoSaveVideoEnabled === 'boolean') {
    settings.autoSaveVideoEnabled = obj.autoSaveVideoEnabled;
  }
  if (obj.theme === 'dark' || obj.theme === 'light') {
    settings.theme = obj.theme;
  }
  if (Array.isArray(obj.glossary)) {
    settings.glossary = sanitizeGlossaryEntries(obj.glossary);
  }
  if (typeof obj.preferGroqLlmOffload === 'boolean') {
    settings.preferGroqLlmOffload = obj.preferGroqLlmOffload;
  }
  if (typeof obj.preferPersonalAzureTts === 'boolean') {
    settings.preferPersonalAzureTts = obj.preferPersonalAzureTts;
  }
  return settings;
}

async function readLocalUserApiKeys(
  userId: string,
  storage: StorageLike | null
): Promise<ApiKeyState | null> {
  if (!storage) return null;
  const raw = storage.getItem(getUserApiKeysStorageKey(userId));
  if (!raw) return null;

  // Encrypted AES-GCM envelope (default)
  const decrypted = await decryptVaultPayload<ApiKeyState>(userId, raw);
  if (decrypted) {
    return sanitizeAccountApiKeyState(decrypted);
  }

  // Fallback for plain JSON if ever written externally
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as ApiKeyState).keys)) {
      return sanitizeAccountApiKeyState(parsed);
    }
  } catch {
    // Ignore malformed record
  }
  return null;
}

function readLocalUserSettings(
  userId: string,
  storage: StorageLike | null
): AccountSettingsSnapshot {
  if (!storage) return {};
  try {
    const raw = storage.getItem(getUserSettingsStorageKey(userId));
    if (!raw) return {};
    return sanitizeSettingsSnapshot(JSON.parse(raw));
  } catch {
    return {};
  }
}

async function writeLocalUserVault(
  userId: string,
  apiKeyState: ApiKeyState,
  settings: AccountSettingsSnapshot,
  storage: StorageLike | null
): Promise<void> {
  if (!storage) return;
  const encrypted = await encryptVaultPayload(userId, apiKeyState);
  try {
    storage.setItem(getUserApiKeysStorageKey(userId), encrypted);
    storage.setItem(getUserSettingsStorageKey(userId), JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

/**
 * One-time migration for pre-account legacy unscoped keys (`khmer_studio_gemini_keys_v1`).
 * Claims legacy keys strictly once for the first user and immediately removes the unscoped key
 * so subsequent accounts on the same machine remain 100% isolated.
 */
function claimLegacyUnscopedKeysOnce(storage: StorageLike | null): ApiKeyState | null {
  if (!storage) return null;
  try {
    const legacyRaw = storage.getItem(API_KEY_STORAGE_KEY);
    if (!legacyRaw) return null;
    storage.removeItem(API_KEY_STORAGE_KEY);
    const parsed = JSON.parse(legacyRaw);
    const normalized = sanitizeAccountApiKeyState(parsed);
    return normalized.keys.length > 0 ? normalized : null;
  } catch {
    storage.removeItem(API_KEY_STORAGE_KEY);
    return null;
  }
}

/**
 * Loads the authenticated user's isolated API Key Vault & settings.
 * - Cloud Mode (Supabase): calls `/api/vault` (server-side AES-256-GCM with `VAULT_MASTER_SECRET`),
 *   preserving transparent fallback decryption for legacy `v1` browser-encrypted records.
 * - Local Mode: loads strictly from `api_keys_<userId>` and `settings_<userId>`.
 */
export async function loadAccountVault(
  userId: string,
  adapter?: SyncStorageAdapter
): Promise<AccountVaultData> {
  const mode = adapter?.forceMode ?? getAuthBackendMode();
  const storage = getLocalStorage(adapter);
  const vaultEndpoint = adapter?.vaultEndpoint ?? '/api/vault';

  if (mode === 'supabase') {
    let fallbackToDirectSupabase = true;

    if (typeof fetch === 'function') {
      const authHeaders = await buildSupabaseVaultAuthHeaders();
      if (authHeaders) {
        try {
          const res = await fetch(vaultEndpoint, {
            method: 'GET',
            headers: authHeaders,
          });
          if (res.ok) {
            const payload = (await res.json().catch(() => null)) as {
              ok?: boolean;
              found?: boolean;
              format?: 'v2' | 'v1_legacy' | 'empty';
              apiKeyState?: unknown;
              legacyEncryptedKeys?: unknown;
              settings?: unknown;
              updatedAt?: unknown;
            } | null;

            if (payload?.ok) {
              fallbackToDirectSupabase = false;
              if (payload.found && payload.format === 'v2' && payload.apiKeyState) {
                const apiKeyState = sanitizeAccountApiKeyState(payload.apiKeyState);
                const settings = sanitizeSettingsSnapshot(payload.settings);
                await writeLocalUserVault(userId, apiKeyState, settings, storage);
                return {
                  apiKeyState,
                  settings,
                  source: 'supabase',
                  syncedAtIso:
                    typeof payload.updatedAt === 'string'
                      ? payload.updatedAt
                      : new Date().toISOString(),
                };
              }
              if (
                payload.found &&
                payload.format === 'v1_legacy' &&
                typeof payload.legacyEncryptedKeys === 'string'
              ) {
                const decryptedLegacy = await decryptVaultPayload<ApiKeyState>(
                  userId,
                  payload.legacyEncryptedKeys
                );
                const apiKeyState = sanitizeAccountApiKeyState(decryptedLegacy);
                const settings = sanitizeSettingsSnapshot(payload.settings);
                await writeLocalUserVault(userId, apiKeyState, settings, storage);
                return {
                  apiKeyState,
                  settings,
                  source: 'supabase',
                  syncedAtIso:
                    typeof payload.updatedAt === 'string'
                      ? payload.updatedAt
                      : new Date().toISOString(),
                };
              }
            }
          } else if (res.status === 401 || res.status === 403 || res.status === 422) {
            fallbackToDirectSupabase = false;
          }
        } catch {
          // Transient network failure -> allow fallback below
        }
      }
    }

    if (fallbackToDirectSupabase) {
      const supabase = getSupabaseClient();
      if (supabase) {
        try {
          const { data, error } = await supabase
            .from('user_api_vault')
            .select('encrypted_keys, settings, updated_at')
            .eq('user_id', userId)
            .maybeSingle();

          if (!error && data) {
            const decrypted =
              typeof data.encrypted_keys === 'string'
                ? await decryptVaultPayload<ApiKeyState>(userId, data.encrypted_keys)
                : null;
            if (decrypted) {
              const apiKeyState = sanitizeAccountApiKeyState(decrypted);
              const settings = sanitizeSettingsSnapshot(data.settings);
              await writeLocalUserVault(userId, apiKeyState, settings, storage);
              return {
                apiKeyState,
                settings,
                source: 'supabase',
                syncedAtIso:
                  typeof data.updated_at === 'string'
                    ? data.updated_at
                    : new Date().toISOString(),
              };
            }
          }
        } catch {
          // Fall through to per-user local cache on transient network error
        }
      }
    }
  }

  const localKeys = await readLocalUserApiKeys(userId, storage);
  const localSettings = readLocalUserSettings(userId, storage);

  if (localKeys) {
    return {
      apiKeyState: localKeys,
      settings: localSettings,
      source: 'local',
      syncedAtIso: new Date().toISOString(),
    };
  }

  // First-account migration if user had unscoped keys prior to Auth upgrade
  const legacyKeys = claimLegacyUnscopedKeysOnce(storage);
  if (legacyKeys) {
    await writeLocalUserVault(userId, legacyKeys, localSettings, storage);
    return {
      apiKeyState: legacyKeys,
      settings: localSettings,
      source: 'local',
      syncedAtIso: new Date().toISOString(),
    };
  }

  return {
    apiKeyState: {
      ...DEFAULT_API_KEY_STATE,
      keys: [],
      systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    },
    settings: localSettings,
    source: 'default',
  };
}

/**
 * Encrypts and persists the active user's API Key Pool & settings.
 * - Cloud Mode (Supabase): sends to `/api/vault` so the server encrypts using AES-256-GCM
 *   with `VAULT_MASTER_SECRET` (automatically upgrading legacy v1 records to v2 on save).
 * - Local Mode: AES-GCM encrypts into `api_keys_<userId>` and stores preferences in `settings_<userId>`.
 */
export async function syncAccountVault(
  userId: string,
  apiKeyState: ApiKeyState,
  settings: AccountSettingsSnapshot,
  adapter?: SyncStorageAdapter
): Promise<AccountSyncResult> {
  const mode = adapter?.forceMode ?? getAuthBackendMode();
  const storage = getLocalStorage(adapter);
  const vaultEndpoint = adapter?.vaultEndpoint ?? '/api/vault';
  const cleanKeys = sanitizeAccountApiKeyState(apiKeyState);
  const cleanSettings = sanitizeSettingsSnapshot(settings);
  const nowIso = new Date().toISOString();

  try {
    // Always encrypt and persist per-user local vault first (never plain-text `AIza...`)
    await writeLocalUserVault(userId, cleanKeys, cleanSettings, storage);

    if (mode === 'supabase') {
      let shouldFallbackLegacyDirect = false;

      if (typeof fetch === 'function') {
        const authHeaders = await buildSupabaseVaultAuthHeaders();
        if (authHeaders) {
          try {
            const res = await fetch(vaultEndpoint, {
              method: 'POST',
              headers: {
                ...authHeaders,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                apiKeyState: cleanKeys,
                settings: cleanSettings,
              }),
            });

            const payload = (await res.json().catch(() => null)) as {
              ok?: boolean;
              code?: string;
              error?: string;
              syncedAtIso?: string;
            } | null;

            if (res.ok && payload?.ok) {
              return {
                ok: true,
                mode,
                syncedAtIso:
                  typeof payload.syncedAtIso === 'string' ? payload.syncedAtIso : nowIso,
              };
            }

            if (
              res.status === 404 ||
              (res.status === 503 && payload?.code === 'VAULT_MASTER_SECRET_NOT_CONFIGURED')
            ) {
              shouldFallbackLegacyDirect = true;
              addDiagnosticLog({
                level: 'warn',
                category: 'supabase',
                message:
                  'Server Vault v2 chưa bật VAULT_MASTER_SECRET — dùng tạm đồng bộ mã hóa v1 phía trình duyệt.',
              });
            } else {
              const errMsg =
                payload?.error || `Không thể đồng bộ Kho API Key lên /api/vault (HTTP ${res.status}).`;
              addDiagnosticLog({
                level: 'error',
                category: 'supabase',
                message: 'Đồng bộ Kho API Key (/api/vault v2) thất bại',
                detail: `${payload?.code || `HTTP_${res.status}`}: ${errMsg}`,
              });
              return {
                ok: false,
                mode,
                error: errMsg,
              };
            }
          } catch {
            shouldFallbackLegacyDirect = true;
          }
        } else {
          shouldFallbackLegacyDirect = true;
        }
      } else {
        shouldFallbackLegacyDirect = true;
      }

      if (shouldFallbackLegacyDirect) {
        const supabase = getSupabaseClient();
        if (!supabase) {
          return {
            ok: false,
            mode,
            error: 'Chưa kết nối được Supabase.',
          };
        }
        const encryptedKeys = await encryptVaultPayload(userId, cleanKeys);
        const basePayload = {
          user_id: userId,
          encrypted_keys: encryptedKeys,
          settings: cleanSettings,
          updated_at: nowIso,
        };
        let { error } = await supabase.from('user_api_vault').upsert(
          {
            ...basePayload,
            key_count: cleanKeys.keys.length,
          },
          { onConflict: 'user_id' }
        );
        if (
          error &&
          (error.code === 'PGRST204' ||
            error.code === '42703' ||
            /key_count/i.test(error.message || ''))
        ) {
          const retry = await supabase
            .from('user_api_vault')
            .upsert(basePayload, { onConflict: 'user_id' });
          error = retry.error;
        }
        if (
          error &&
          (error.code === 'PGRST204' ||
            error.code === '42703' ||
            /settings/i.test(error.message || ''))
        ) {
          const retryMinimal = await supabase.from('user_api_vault').upsert(
            {
              user_id: userId,
              encrypted_keys: encryptedKeys,
              updated_at: nowIso,
            },
            { onConflict: 'user_id' }
          );
          error = retryMinimal.error;
        }
        if (error) {
          addDiagnosticLog({
            level: 'error',
            category: 'supabase',
            message: 'Đồng bộ Kho API Key lên Supabase thất bại',
            detail: `${error.code || 'ERR'}: ${error.message || 'Unknown error'}`,
          });
          return {
            ok: false,
            mode,
            error: error.message || 'Không thể đồng bộ lên bảng user_api_vault.',
          };
        }
      }
    }

    return {
      ok: true,
      mode,
      syncedAtIso: nowIso,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Lỗi đồng bộ dữ liệu tài khoản.';
    addDiagnosticLog({
      level: 'error',
      category: 'supabase',
      message: 'Ngoại lệ khi đồng bộ Kho API Key',
      detail: errMsg,
    });
    return {
      ok: false,
      mode,
      error: errMsg,
    };
  }
}

/**
 * Removes legacy unscoped key storage on logout so no shared unscoped key remains readable.
 */
export function purgeLegacyUnscopedStorage(adapter?: SyncStorageAdapter): void {
  const storage = getLocalStorage(adapter);
  try {
    storage?.removeItem(API_KEY_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}
