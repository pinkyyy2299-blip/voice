export const SUPABASE_URL_ENV_KEYS = [
  'VITE_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_URL',
] as const;

export const SUPABASE_KEY_ENV_KEYS = [
  'VITE_SUPABASE_ANON_KEY',
  'VITE_SUPABASE_PUBLISHABLE_KEY',
  'VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
] as const;

export interface SupabaseConfigValidation {
  valid: boolean;
  url: string;
  anonKey: string;
  hasUrl: boolean;
  urlValid: boolean;
  hasKey: boolean;
  keyValid: boolean;
  reason?: string;
}

export interface SupabaseConnectionDiagnostics {
  connected: boolean;
  mode: 'supabase' | 'local';
  hasUrl: boolean;
  urlValid: boolean;
  hasKey: boolean;
  keyValid: boolean;
  initFailed: boolean;
  source: 'build_env' | 'runtime_api' | 'none';
  reason?: string;
}

/**
 * Cleans an env value by trimming whitespace and stripping accidental surrounding quotes.
 */
export function cleanEnvString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let val = raw.trim();
  while (
    val.length >= 2 &&
    ((val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'")))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

/**
 * Picks the first non-empty cleaned env value according to key priority across one or more env records.
 */
export function pickFirstEnvValue(
  sources: Array<Record<string, unknown> | undefined | null>,
  keys: readonly string[]
): { value: string; matchedKey: string | null } {
  for (const key of keys) {
    for (const source of sources) {
      if (!source || typeof source !== 'object') continue;
      const cleaned = cleanEnvString(source[key]);
      if (cleaned) {
        return { value: cleaned, matchedKey: key };
      }
    }
  }
  return { value: '', matchedKey: null };
}

/**
 * Resolves public Supabase URL and Public/Publishable/Anon Key from one or more env objects.
 * Never reads private service_role keys.
 */
export function resolveSupabasePublicEnv(
  ...sources: Array<Record<string, unknown> | undefined | null>
): {
  supabaseUrl: string;
  supabaseAnonKey: string;
  urlEnvName: string | null;
  keyEnvName: string | null;
} {
  const urlPick = pickFirstEnvValue(sources, SUPABASE_URL_ENV_KEYS);
  const keyPick = pickFirstEnvValue(sources, SUPABASE_KEY_ENV_KEYS);
  return {
    supabaseUrl: urlPick.value,
    supabaseAnonKey: keyPick.value,
    urlEnvName: urlPick.matchedKey,
    keyEnvName: keyPick.matchedKey,
  };
}

/**
 * Validates Supabase URL (must be https://) and Public Key.
 * Accepts BOTH legacy JWT anon keys (`eyJ...`) AND new Supabase publishable keys (`sb_publishable_...`).
 */
export function validateSupabaseConfig(
  rawUrl: unknown,
  rawAnonKey: unknown
): SupabaseConfigValidation {
  const url = cleanEnvString(rawUrl);
  const anonKey = cleanEnvString(rawAnonKey);

  const hasUrl = url.length > 0;
  const hasKey = anonKey.length > 0;

  let urlValid = false;
  if (hasUrl && url.startsWith('https://')) {
    try {
      const parsed = new URL(url);
      urlValid = parsed.protocol === 'https:' && Boolean(parsed.hostname);
    } catch {
      urlValid = false;
    }
  }

  // Accept legacy JWT keys (`eyJ...`), new Supabase publishable keys (`sb_publishable_...`),
  // and any valid non-whitespace public key of reasonable length (>= 16 chars).
  const keyValid =
    hasKey &&
    !/\s/.test(anonKey) &&
    (anonKey.startsWith('sb_publishable_')
      ? anonKey.length >= 20
      : anonKey.length >= 16);

  if (!hasUrl && !hasKey) {
    return {
      valid: false,
      url,
      anonKey,
      hasUrl,
      urlValid,
      hasKey,
      keyValid,
      reason: 'Thiếu cả URL và Public Key của Supabase.',
    };
  }
  if (!hasUrl) {
    return {
      valid: false,
      url,
      anonKey,
      hasUrl,
      urlValid,
      hasKey,
      keyValid,
      reason: 'Thiếu Supabase URL.',
    };
  }
  if (!urlValid) {
    return {
      valid: false,
      url,
      anonKey,
      hasUrl,
      urlValid,
      hasKey,
      keyValid,
      reason: 'Supabase URL phải bắt đầu bằng https:// và đúng định dạng.',
    };
  }
  if (!hasKey) {
    return {
      valid: false,
      url,
      anonKey,
      hasUrl,
      urlValid,
      hasKey,
      keyValid,
      reason: 'Thiếu Supabase Anon/Publishable Key.',
    };
  }
  if (!keyValid) {
    return {
      valid: false,
      url,
      anonKey,
      hasUrl,
      urlValid,
      hasKey,
      keyValid,
      reason: 'Supabase Public Key không hợp lệ hoặc bị cắt ngắn.',
    };
  }

  return {
    valid: true,
    url,
    anonKey,
    hasUrl: true,
    urlValid: true,
    hasKey: true,
    keyValid: true,
  };
}

/**
 * Formats an ultra-compact Vietnamese status line for the bottom of the Login screen.
 */
export function formatSupabaseDiagnosticLine(
  diag: SupabaseConnectionDiagnostics
): string {
  if (diag.connected && diag.mode === 'supabase') {
    return 'Supabase Cloud: Đã kết nối';
  }
  const urlState = !diag.hasUrl
    ? 'Thiếu'
    : diag.urlValid
      ? 'Đã có'
      : 'Sai định dạng';
  const keyState = !diag.hasKey
    ? 'Thiếu'
    : diag.keyValid
      ? 'Đã có'
      : 'Sai định dạng';

  if (diag.initFailed && diag.urlValid && diag.keyValid) {
    return `Lỗi khởi tạo Cloud (URL: ${urlState} · Key: ${keyState})`;
  }
  return `Chưa nhận cấu hình Cloud (URL: ${urlState} · Key: ${keyState})`;
}
