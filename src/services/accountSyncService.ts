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
  MAX_POOL_KEYS,
  SYSTEM_KEY_ID,
} from '../utils/apiKeyManager';
import { decryptVaultPayload, encryptVaultPayload } from '../utils/authCrypto';
import { getAuthBackendMode, getSupabaseClient } from './supabaseClient';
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
      const status = normalizePoolStatus(item.status);
      const cooldownUntil =
        status === 'cooldown' && typeof item.cooldownUntil === 'number' && Number.isFinite(item.cooldownUntil)
          ? item.cooldownUntil
          : undefined;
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
        lastError: typeof item.lastError === 'string' ? item.lastError : undefined,
      });
    }
  }

  const sysRaw = obj.systemKeyMeta as Partial<SystemKeyMeta> | undefined;
  const sysStatus = normalizePoolStatus(sysRaw?.status);
  const systemKeyMeta: SystemKeyMeta = {
    status: sysStatus,
    cooldownUntil:
      sysStatus === 'cooldown' &&
      typeof sysRaw?.cooldownUntil === 'number' &&
      Number.isFinite(sysRaw.cooldownUntil)
        ? sysRaw.cooldownUntil
        : undefined,
    lastError: typeof sysRaw?.lastError === 'string' ? sysRaw.lastError : undefined,
  };

  const activeExists =
    obj.activeKeyId === SYSTEM_KEY_ID || validKeys.some((k) => k.id === obj.activeKeyId);

  return {
    keys: validKeys,
    activeKeyId:
      activeExists && typeof obj.activeKeyId === 'string' ? obj.activeKeyId : SYSTEM_KEY_ID,
    autoRotateOn429: typeof obj.autoRotateOn429 === 'boolean' ? obj.autoRotateOn429 : true,
    systemKeyMeta,
  };
}

function sanitizeSettingsSnapshot(raw: unknown): AccountSettingsSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const settings: AccountSettingsSnapshot = {};
  if (typeof obj.analysisModel === 'string' && obj.analysisModel.trim()) {
    settings.analysisModel = obj.analysisModel.trim();
  }
  if (
    obj.modelPriorityMode === 'pro_first' ||
    obj.modelPriorityMode === 'pro_only' ||
    obj.modelPriorityMode === 'flash_first'
  ) {
    settings.modelPriorityMode = obj.modelPriorityMode;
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
 * - Cloud Mode (Supabase): fetches from `user_api_vault` and decrypts AES-GCM ciphertext using `userId`.
 * - Local Mode: loads strictly from `api_keys_<userId>` and `settings_<userId>`.
 */
export async function loadAccountVault(
  userId: string,
  adapter?: SyncStorageAdapter
): Promise<AccountVaultData> {
  const mode = adapter?.forceMode ?? getAuthBackendMode();
  const storage = getLocalStorage(adapter);

  if (mode === 'supabase') {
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
          const apiKeyState = sanitizeAccountApiKeyState(decrypted);
          const settings = sanitizeSettingsSnapshot(data.settings);
          // Refresh local encrypted offline cache for this user
          await writeLocalUserVault(userId, apiKeyState, settings, storage);
          return {
            apiKeyState,
            settings,
            source: 'supabase',
            syncedAtIso: typeof data.updated_at === 'string' ? data.updated_at : new Date().toISOString(),
          };
        }
      } catch {
        // Fall through to per-user local cache on transient network error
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
 * - Cloud Mode (Supabase): AES-GCM encrypts before upserting into `user_api_vault` (never plaintext!).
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
  const cleanKeys = sanitizeAccountApiKeyState(apiKeyState);
  const cleanSettings = sanitizeSettingsSnapshot(settings);
  const nowIso = new Date().toISOString();

  try {
    // Always encrypt and persist per-user local vault first (never plain-text `AIza...`)
    await writeLocalUserVault(userId, cleanKeys, cleanSettings, storage);

    if (mode === 'supabase') {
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
