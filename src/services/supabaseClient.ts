import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AuthBackendMode } from '../types';
import {
  cleanEnvString,
  formatSupabaseDiagnosticLine,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
  type SupabaseConfigValidation,
  type SupabaseConnectionDiagnostics,
} from '../utils/supabaseEnv';

export {
  cleanEnvString,
  formatSupabaseDiagnosticLine,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
  type SupabaseConfigValidation,
  type SupabaseConnectionDiagnostics,
};

declare const __APP_SUPABASE_URL__: string | undefined;
declare const __APP_SUPABASE_ANON_KEY__: string | undefined;

const LOCAL_SESSION_KEY = 'khmer_studio_local_session_v1';
const LOCAL_OTP_KEY = 'khmer_studio_local_otp_v1';
const ACTIVE_SESSION_TOKEN_KEY = 'khmer_studio_active_session_token_v1';
export const PUBLIC_CONFIG_TIMEOUT_MS = 2500;

let cachedSupabaseClient: SupabaseClient | null | undefined;
let supabaseInitFailed = false;
let runtimeSupabaseUrl = '';
let runtimeSupabaseAnonKey = '';
let runtimeConfigSource: 'build_env' | 'runtime_api' | 'none' = 'none';
let runtimeInitPromise: Promise<SupabaseConnectionDiagnostics> | null = null;

interface SimpleStorage {
  getItem(key: string): string | null;
  removeItem(key: string): void;
}

function readBuildTimeSupabaseEnv(): { supabaseUrl: string; supabaseAnonKey: string } {
  let metaEnv: Record<string, unknown> | undefined;
  try {
    metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
  } catch {
    metaEnv = undefined;
  }

  const definedUrl =
    typeof __APP_SUPABASE_URL__ === 'string' ? cleanEnvString(__APP_SUPABASE_URL__) : '';
  const definedKey =
    typeof __APP_SUPABASE_ANON_KEY__ === 'string'
      ? cleanEnvString(__APP_SUPABASE_ANON_KEY__)
      : '';

  const fromMeta = resolveSupabasePublicEnv(metaEnv);
  return {
    supabaseUrl: fromMeta.supabaseUrl || definedUrl,
    supabaseAnonKey: fromMeta.supabaseAnonKey || definedKey,
  };
}

function getEffectiveSupabaseEnv(): {
  supabaseUrl: string;
  supabaseAnonKey: string;
  source: 'build_env' | 'runtime_api' | 'none';
} {
  const buildEnv = readBuildTimeSupabaseEnv();
  const effectiveUrl = buildEnv.supabaseUrl || runtimeSupabaseUrl;
  const effectiveKey = buildEnv.supabaseAnonKey || runtimeSupabaseAnonKey;

  let source: 'build_env' | 'runtime_api' | 'none' = 'none';
  if (effectiveUrl || effectiveKey) {
    if (
      (runtimeSupabaseUrl && !buildEnv.supabaseUrl) ||
      (runtimeSupabaseAnonKey && !buildEnv.supabaseAnonKey)
    ) {
      source = 'runtime_api';
    } else if (buildEnv.supabaseUrl || buildEnv.supabaseAnonKey) {
      source = 'build_env';
    } else {
      source = runtimeConfigSource;
    }
  }

  return {
    supabaseUrl: effectiveUrl,
    supabaseAnonKey: effectiveKey,
    source,
  };
}

/**
 * Removes any leftover Local Demo Mode session/OTP tokens from browser storage
 * once real Supabase Cloud connects so stale local demo accounts are never shown.
 */
export function cleanupStaleLocalDemoSessions(storages?: {
  local?: SimpleStorage | null;
  session?: SimpleStorage | null;
}): boolean {
  let localStore: SimpleStorage | null = null;
  let sessionStore: SimpleStorage | null = null;

  if (storages) {
    localStore = storages.local ?? null;
    sessionStore = storages.session ?? null;
  } else if (typeof window !== 'undefined') {
    try {
      localStore = window.localStorage;
    } catch {
      localStore = null;
    }
    try {
      sessionStore = window.sessionStorage;
    } catch {
      sessionStore = null;
    }
  }

  let hadLocalDemoSession = false;
  for (const store of [localStore, sessionStore]) {
    if (!store) continue;
    try {
      if (store.getItem(LOCAL_SESSION_KEY)) {
        hadLocalDemoSession = true;
      }
      store.removeItem(LOCAL_SESSION_KEY);
      store.removeItem(LOCAL_OTP_KEY);
    } catch {
      // Ignore restricted iframe storage errors
    }
  }

  // Only clear active session token if it belonged to a stale Local Demo session,
  // preserving an active real Supabase Cloud session token across reloads.
  if (hadLocalDemoSession) {
    for (const store of [sessionStore, localStore]) {
      if (!store) continue;
      try {
        store.removeItem(ACTIVE_SESSION_TOKEN_KEY);
      } catch {
        // Ignore restricted iframe storage errors
      }
    }
  }

  return hadLocalDemoSession;
}

export function isSupabaseConfigured(): boolean {
  if (supabaseInitFailed) {
    return false;
  }
  const { supabaseUrl, supabaseAnonKey } = getEffectiveSupabaseEnv();
  return validateSupabaseConfig(supabaseUrl, supabaseAnonKey).valid;
}

export function getSupabaseClient(): SupabaseClient | null {
  if (supabaseInitFailed) {
    return null;
  }
  if (cachedSupabaseClient !== undefined) {
    return cachedSupabaseClient;
  }

  const { supabaseUrl, supabaseAnonKey } = getEffectiveSupabaseEnv();
  const config = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  if (!config.valid) {
    cachedSupabaseClient = null;
    return null;
  }

  try {
    cachedSupabaseClient = createClient(config.url, config.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    });
    // Immediately purge any stale Local Demo session when Cloud connects cleanly
    cleanupStaleLocalDemoSessions();
    return cachedSupabaseClient;
  } catch (err) {
    supabaseInitFailed = true;
    cachedSupabaseClient = null;
    console.warn(
      '[Supabase] Khởi tạo client thất bại, tự động chuyển sang Chế độ Cục bộ:',
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

export function getAuthBackendMode(): AuthBackendMode {
  if (!isSupabaseConfigured()) {
    return 'local';
  }
  return getSupabaseClient() ? 'supabase' : 'local';
}

export function getSupabaseConnectionDiagnostics(): SupabaseConnectionDiagnostics {
  const { supabaseUrl, supabaseAnonKey, source } = getEffectiveSupabaseEnv();
  const validation = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  const client = validation.valid && !supabaseInitFailed ? getSupabaseClient() : null;
  const connected = Boolean(client && validation.valid && !supabaseInitFailed);

  return {
    connected,
    mode: connected ? 'supabase' : 'local',
    hasUrl: validation.hasUrl,
    urlValid: validation.urlValid,
    hasKey: validation.hasKey,
    keyValid: validation.keyValid,
    initFailed: supabaseInitFailed,
    source: connected || validation.hasUrl || validation.hasKey ? source : 'none',
    reason: connected
      ? undefined
      : supabaseInitFailed
        ? 'Không thể khởi tạo Supabase Client.'
        : validation.reason,
  };
}

/**
 * Hydrates public Supabase configuration at startup:
 * 1) Uses build-time env vars (from Vite define / import.meta.env) when available.
 * 2) If URL or Key is missing at build time, fetches `/api/public-config` with a 2.5s timeout.
 * 3) Falls back to Local Mode ONLY when both build-time env and `/api/public-config` are missing/invalid.
 */
export async function initializeSupabaseRuntimeConfig(options?: {
  timeoutMs?: number;
  fetcher?: typeof fetch;
  forceRefresh?: boolean;
}): Promise<SupabaseConnectionDiagnostics> {
  if (runtimeInitPromise && !options?.forceRefresh) {
    return runtimeInitPromise;
  }

  const run = async (): Promise<SupabaseConnectionDiagnostics> => {
    const initialEnv = getEffectiveSupabaseEnv();
    const initialValidation = validateSupabaseConfig(
      initialEnv.supabaseUrl,
      initialEnv.supabaseAnonKey
    );

    if (initialValidation.valid) {
      getSupabaseClient();
      return getSupabaseConnectionDiagnostics();
    }

    const fetchFn =
      options?.fetcher ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!fetchFn) {
      return getSupabaseConnectionDiagnostics();
    }

    const timeoutMs = Math.max(100, options?.timeoutMs ?? PUBLIC_CONFIG_TIMEOUT_MS);
    const controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    try {
      const fetchPromise = fetchFn('/api/public-config', {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        ...(controller ? { signal: controller.signal } : {}),
      });

      const timeoutPromise = new Promise<null>((resolve) => {
        timerId = setTimeout(() => {
          controller?.abort();
          resolve(null);
        }, timeoutMs);
      });

      const response = await Promise.race([fetchPromise, timeoutPromise]);
      if (response && response.ok) {
        const data = (await response.json().catch(() => null)) as
          | { supabaseUrl?: unknown; supabaseAnonKey?: unknown }
          | null;
        const fetchedUrl = cleanEnvString(data?.supabaseUrl);
        const fetchedKey = cleanEnvString(data?.supabaseAnonKey);

        if (fetchedUrl || fetchedKey) {
          if (fetchedUrl && !initialEnv.supabaseUrl) {
            runtimeSupabaseUrl = fetchedUrl;
          }
          if (fetchedKey && !initialEnv.supabaseAnonKey) {
            runtimeSupabaseAnonKey = fetchedKey;
          }
          runtimeConfigSource = 'runtime_api';
          // Reset previous null cache so getSupabaseClient() initializes with runtime values
          cachedSupabaseClient = undefined;
          supabaseInitFailed = false;
        }
      }
    } catch {
      // Network/timeout on /api/public-config — fall back gracefully without crashing
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    }

    getSupabaseClient();
    return getSupabaseConnectionDiagnostics();
  };

  runtimeInitPromise = run();
  return runtimeInitPromise;
}

export function resetSupabaseClientCacheForTests(): void {
  cachedSupabaseClient = undefined;
  supabaseInitFailed = false;
  runtimeSupabaseUrl = '';
  runtimeSupabaseAnonKey = '';
  runtimeConfigSource = 'none';
  runtimeInitPromise = null;
}
