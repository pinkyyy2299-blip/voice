import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AuthBackendMode } from '../types';

let cachedSupabaseClient: SupabaseClient | null | undefined;
let supabaseInitFailed = false;

export interface SupabaseConfigValidation {
  valid: boolean;
  url: string;
  anonKey: string;
  reason?: string;
}

function readViteEnv(key: 'VITE_SUPABASE_URL' | 'VITE_SUPABASE_ANON_KEY'): string {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    const raw = metaEnv?.[key];
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

export function validateSupabaseConfig(
  rawUrl: unknown,
  rawAnonKey: unknown
): SupabaseConfigValidation {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  const anonKey = typeof rawAnonKey === 'string' ? rawAnonKey.trim() : '';

  if (!url || !anonKey) {
    return {
      valid: false,
      url,
      anonKey,
      reason: 'Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY.',
    };
  }

  if (!url.startsWith('https://')) {
    return {
      valid: false,
      url,
      anonKey,
      reason: 'VITE_SUPABASE_URL must start with https://.',
    };
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      return {
        valid: false,
        url,
        anonKey,
        reason: 'VITE_SUPABASE_URL is not a valid HTTPS URL.',
      };
    }
  } catch {
    return {
      valid: false,
      url,
      anonKey,
      reason: 'VITE_SUPABASE_URL could not be parsed as a valid URL.',
    };
  }

  if (anonKey.length < 20 || /\s/.test(anonKey)) {
    return {
      valid: false,
      url,
      anonKey,
      reason: 'VITE_SUPABASE_ANON_KEY is malformed or too short.',
    };
  }

  return { valid: true, url, anonKey };
}

export function isSupabaseConfigured(): boolean {
  if (supabaseInitFailed) {
    return false;
  }
  const url = readViteEnv('VITE_SUPABASE_URL');
  const anonKey = readViteEnv('VITE_SUPABASE_ANON_KEY');
  return validateSupabaseConfig(url, anonKey).valid;
}

export function getSupabaseClient(): SupabaseClient | null {
  if (supabaseInitFailed) {
    return null;
  }
  if (cachedSupabaseClient !== undefined) {
    return cachedSupabaseClient;
  }

  const config = validateSupabaseConfig(
    readViteEnv('VITE_SUPABASE_URL'),
    readViteEnv('VITE_SUPABASE_ANON_KEY')
  );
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
  // Verify client initializes without throwing so UI immediately falls back to 'local' on config errors
  return getSupabaseClient() ? 'supabase' : 'local';
}

export function resetSupabaseClientCacheForTests(): void {
  cachedSupabaseClient = undefined;
  supabaseInitFailed = false;
}
