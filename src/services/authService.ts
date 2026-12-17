import type { SupabaseClient } from '@supabase/supabase-js';
import type { AccountPlan, AccountRole, AccountStatus, AuthBackendMode, UserProfile } from '../types';
import {
  generateRandomHex,
  generateSixDigitOtp,
  hashPasswordSha256,
  normalizeUserProfileFields,
  timingSafeStringEqual,
  validateEmailFormat,
  validatePasswordStrength,
  verifyPasswordSha256,
} from '../utils/authCrypto';
import { computeTrialExpiryIso } from '../utils/commercialPlan';
import { validateRegistrationEmail } from '../utils/emailSecurity';
import { getAuthBackendMode, getSupabaseClient } from './supabaseClient';

export const LOCAL_ACCOUNTS_STORAGE_KEY = 'khmer_studio_local_accounts_v1';
export const LOCAL_SESSION_STORAGE_KEY = 'khmer_studio_local_session_v1';
export const LOCAL_OTP_STORAGE_KEY = 'khmer_studio_local_otp_v1';
export const ACTIVE_SESSION_TOKEN_KEY = 'khmer_studio_active_session_token_v1';
export const VERIFIED_PROFILE_CACHE_PREFIX = 'khmer_studio_verified_profile_';
export const AUTH_BOOTSTRAP_TIMEOUT_MS = 6500;
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const PROFILE_FETCH_RETRY_DELAYS_MS = [400, 1000] as const;

export async function withAuthTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  fallbackValue: T
): Promise<{ value: T; timedOut: boolean }> {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<{ value: T; timedOut: boolean }>((resolve) => {
    timerId = setTimeout(() => {
      resolve({ value: fallbackValue, timedOut: true });
    }, Math.max(1, timeoutMs));
  });

  const wrappedTask = task
    .then((value) => ({ value, timedOut: false }))
    .catch(() => ({ value: fallbackValue, timedOut: false }));

  try {
    return await Promise.race([wrappedTask, timeoutPromise]);
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LocalStoredAccount {
  id: string;
  email: string;
  fullName: string;
  passwordHash: string; // sha256$<salt>$<digest> — never plaintext
  role: AccountRole;
  plan: AccountPlan;
  expiresAt: string | null;
  status: AccountStatus;
  createdAt: string;
  activeSessionToken?: string | null;
}

interface LocalStoredSession {
  userId: string;
  rememberMe: boolean;
  signedInAt: string;
}

interface LocalStoredOtp {
  email: string;
  otpHash: string;
  expiresAtMs: number;
}

export interface AuthActionResult<T = UserProfile> {
  ok: boolean;
  data?: T;
  error?: string;
  fieldErrors?: Partial<Record<'email' | 'password' | 'confirmPassword' | 'otp' | 'currentPassword', string>>;
  requiresEmailConfirmation?: boolean;
  simulatedOtpCode?: string; // Only returned in Local Mode for full E2E testing
  message?: string;
}

export interface AuthStorageAdapters {
  local?: StorageLike | null;
  session?: StorageLike | null;
  forceMode?: AuthBackendMode;
  supabaseClient?: SupabaseClient | null;
}

function getDefaultStorages(adapters?: AuthStorageAdapters): {
  local: StorageLike | null;
  session: StorageLike | null;
} {
  if (adapters) {
    return {
      local: adapters.local ?? null,
      session: adapters.session ?? null,
    };
  }
  try {
    return {
      local: typeof window !== 'undefined' ? window.localStorage : null,
      session: typeof window !== 'undefined' ? window.sessionStorage : null,
    };
  } catch {
    return { local: null, session: null };
  }
}

export function generateSessionTokenUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `sess_${Date.now()}_${generateRandomHex(12)}`;
}

export function readLocalAccounts(storage: StorageLike | null): LocalStoredAccount[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LOCAL_ACCOUNTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (a): a is LocalStoredAccount =>
        Boolean(a && typeof a.id === 'string' && typeof a.email === 'string' && typeof a.passwordHash === 'string')
    );
  } catch {
    return [];
  }
}

export function writeLocalAccounts(storage: StorageLike | null, accounts: LocalStoredAccount[]): void {
  if (!storage) return;
  try {
    storage.setItem(LOCAL_ACCOUNTS_STORAGE_KEY, JSON.stringify(accounts));
  } catch {
    // Ignore quota errors gracefully
  }
}

function writeLocalSession(
  storages: { local: StorageLike | null; session: StorageLike | null },
  session: LocalStoredSession | null
): void {
  try {
    storages.local?.removeItem(LOCAL_SESSION_STORAGE_KEY);
    storages.session?.removeItem(LOCAL_SESSION_STORAGE_KEY);
    if (!session) return;
    const serialized = JSON.stringify(session);
    if (session.rememberMe && storages.local) {
      storages.local.setItem(LOCAL_SESSION_STORAGE_KEY, serialized);
    } else if (storages.session) {
      storages.session.setItem(LOCAL_SESSION_STORAGE_KEY, serialized);
    } else if (storages.local) {
      storages.local.setItem(LOCAL_SESSION_STORAGE_KEY, serialized);
    }
  } catch {
    // Ignore storage errors gracefully
  }
}

function readLocalSession(storages: {
  local: StorageLike | null;
  session: StorageLike | null;
}): LocalStoredSession | null {
  for (const store of [storages.session, storages.local]) {
    if (!store) continue;
    try {
      const raw = store.getItem(LOCAL_SESSION_STORAGE_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<LocalStoredSession> | null;
      if (parsed && typeof parsed.userId === 'string' && parsed.userId.trim()) {
        return {
          userId: parsed.userId,
          rememberMe: Boolean(parsed.rememberMe),
          signedInAt: parsed.signedInAt || new Date().toISOString(),
        };
      }
    } catch {
      // Try next storage
    }
  }
  return null;
}

export function mapLocalAccountToProfile(account: LocalStoredAccount): UserProfile {
  return normalizeUserProfileFields({
    id: account.id,
    email: account.email,
    fullName: account.fullName,
    role: account.role,
    plan: account.plan,
    expiresAt: account.expiresAt,
    status: account.status,
    createdAt: account.createdAt,
    authMode: 'local',
    activeSessionToken: account.activeSessionToken ?? null,
  });
}

function shouldUseIsolatedSessionTokenStorage(adapters?: AuthStorageAdapters): boolean {
  return Boolean(adapters?.forceMode === 'local' && adapters?.session);
}

function persistClientSessionToken(
  storages: { local: StorageLike | null; session: StorageLike | null },
  token: string | null,
  adapters?: AuthStorageAdapters
): void {
  const preferSessionOnly = shouldUseIsolatedSessionTokenStorage(adapters);
  try {
    if (!token) {
      storages.session?.removeItem(ACTIVE_SESSION_TOKEN_KEY);
      if (!preferSessionOnly) {
        storages.local?.removeItem(ACTIVE_SESSION_TOKEN_KEY);
      }
      return;
    }
    if (preferSessionOnly) {
      storages.session?.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
      return;
    }
    if (storages.local) {
      storages.local.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
      // Mirror into sessionStorage as backup if localStorage is cleared mid-tab
      try {
        storages.session?.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
      } catch {
        // Ignore
      }
      return;
    }
    storages.session?.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
  } catch {
    try {
      if (!token) {
        storages.session?.removeItem(ACTIVE_SESSION_TOKEN_KEY);
      } else {
        storages.session?.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
      }
    } catch {
      // Ignore storage quota errors
    }
  }
}

function readClientSessionToken(
  storages: {
    local: StorageLike | null;
    session: StorageLike | null;
  },
  adapters?: AuthStorageAdapters
): string | null {
  const preferSessionOnly = shouldUseIsolatedSessionTokenStorage(adapters);
  try {
    if (preferSessionOnly) {
      const raw = storages.session?.getItem(ACTIVE_SESSION_TOKEN_KEY);
      return raw && raw.trim() ? raw.trim() : null;
    }
    const localRaw = storages.local?.getItem(ACTIVE_SESSION_TOKEN_KEY)?.trim();
    if (localRaw) return localRaw;
    const sessionRaw = storages.session?.getItem(ACTIVE_SESSION_TOKEN_KEY)?.trim();
    if (sessionRaw) {
      // One-time migration from legacy per-tab sessionStorage into shared localStorage
      try {
        storages.local?.setItem(ACTIVE_SESSION_TOKEN_KEY, sessionRaw);
      } catch {
        // Ignore
      }
      return sessionRaw;
    }
    return null;
  } catch {
    return null;
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getVerifiedProfileCacheKey(userId: string): string {
  return `${VERIFIED_PROFILE_CACHE_PREFIX}${userId.trim()}`;
}

/**
 * Reads the last DB-verified profile snapshot for `userId` from localStorage (UI anti-downgrade cache only;
 * never trusted for server-side authorization).
 */
export function readCachedVerifiedProfile(
  userId: string,
  storage?: StorageLike | null
): UserProfile | null {
  const cleanId = userId.trim();
  if (!cleanId) return null;
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (!targetStorage) return null;
  try {
    const raw = targetStorage.getItem(getVerifiedProfileCacheKey(cleanId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UserProfile> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.id !== cleanId || !parsed.email) {
      return null;
    }
    return normalizeUserProfileFields({
      id: parsed.id,
      email: parsed.email,
      fullName: parsed.fullName,
      role: parsed.role,
      plan: parsed.plan,
      expiresAt: parsed.expiresAt ?? null,
      status: parsed.status,
      createdAt: parsed.createdAt,
      authMode: parsed.authMode === 'local' ? 'local' : 'supabase',
      activeSessionToken: parsed.activeSessionToken ?? null,
    });
  } catch {
    return null;
  }
}

/**
 * Persists a freshly verified DB profile into localStorage so transient network glitches never flash Free (Hết hạn).
 */
export function writeCachedVerifiedProfile(
  profile: UserProfile,
  storage?: StorageLike | null
): void {
  if (!profile.id || profile.isFallbackProfile) return;
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (!targetStorage) return;
  try {
    const toStore: UserProfile = {
      id: profile.id,
      email: profile.email,
      fullName: profile.fullName,
      role: profile.role,
      plan: profile.plan,
      expiresAt: profile.expiresAt,
      status: profile.status,
      createdAt: profile.createdAt,
      authMode: profile.authMode,
      activeSessionToken: profile.activeSessionToken ?? null,
    };
    targetStorage.setItem(getVerifiedProfileCacheKey(profile.id), JSON.stringify(toStore));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Clears cached verified profiles from localStorage on sign-out.
 */
export function clearCachedVerifiedProfiles(
  userId?: string | null,
  storage?: StorageLike | null
): void {
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (!targetStorage) return;
  try {
    if (userId && userId.trim()) {
      targetStorage.removeItem(getVerifiedProfileCacheKey(userId));
      return;
    }
    if (typeof window !== 'undefined' && targetStorage === window.localStorage) {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(VERIFIED_PROFILE_CACHE_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Guards UI profile state against transient fallback downgrades:
 * - A fallback profile (`isFallbackProfile: true`) NEVER overwrites an existing verified profile of the same user,
 *   and NEVER downgrades `admin -> user` or `pro/agency -> free`.
 * - A genuine DB-verified profile (`!incoming.isFallbackProfile`) is always accepted.
 */
export function shouldAcceptIncomingProfileUpdate(
  current: UserProfile | null,
  incoming: UserProfile
): boolean {
  if (!current || current.id !== incoming.id) return true;
  if (!incoming.isFallbackProfile) return true;
  // Incoming is a fallback snapshot — never overwrite an already-verified profile of the same user
  if (!current.isFallbackProfile) return false;
  if (current.role === 'admin' && incoming.role !== 'admin') return false;
  if ((current.plan === 'pro' || current.plan === 'agency') && incoming.plan === 'free') {
    return false;
  }
  return true;
}

async function fetchSupabaseUserProfile(
  user: {
    id: string;
    email?: string;
    created_at?: string;
    user_metadata?: Record<string, unknown>;
  },
  options: {
    returnNullOnFailure: true;
    storage?: StorageLike | null;
  }
): Promise<UserProfile | null>;
async function fetchSupabaseUserProfile(
  user: {
    id: string;
    email?: string;
    created_at?: string;
    user_metadata?: Record<string, unknown>;
  },
  options?: {
    returnNullOnFailure?: false;
    storage?: StorageLike | null;
  }
): Promise<UserProfile>;
async function fetchSupabaseUserProfile(
  user: {
    id: string;
    email?: string;
    created_at?: string;
    user_metadata?: Record<string, unknown>;
  },
  options?: {
    returnNullOnFailure?: boolean;
    storage?: StorageLike | null;
  }
): Promise<UserProfile | null> {
  const supabase = getSupabaseClient();
  const meta = user.user_metadata ?? {};
  let dbProfile: Record<string, unknown> | null = null;

  if (supabase) {
    const queryProfileOnce = async (): Promise<Record<string, unknown> | null> => {
      const { data, error } = await supabase
        .from('profiles')
        .select('full_name, role, plan, expires_at, status, active_session_token, created_at')
        .eq('id', user.id)
        .maybeSingle();
      if (!error && data && typeof data === 'object') {
        return data as Record<string, unknown>;
      }
      // Backwards-compatible fallback if older deployment used `user_profiles`
      const fallback = await supabase
        .from('user_profiles')
        .select('full_name, role, plan, expires_at, status')
        .eq('user_id', user.id)
        .maybeSingle();
      if (!fallback.error && fallback.data && typeof fallback.data === 'object') {
        return fallback.data as Record<string, unknown>;
      }
      return null;
    };

    // Initial attempt + up to 2 retries (400ms, 1000ms) on transient error / null
    const maxAttempts = 1 + PROFILE_FETCH_RETRY_DELAYS_MS.length;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const { value } = await withAuthTimeout(queryProfileOnce(), 3500, null);
        if (value) {
          dbProfile = value;
          break;
        }
      } catch {
        // Retry below
      }
      if (attempt < PROFILE_FETCH_RETRY_DELAYS_MS.length) {
        await sleepMs(PROFILE_FETCH_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  if (dbProfile) {
    const verifiedProfile: UserProfile = {
      ...normalizeUserProfileFields({
        id: user.id,
        email: user.email || '',
        fullName:
          (dbProfile.full_name as string | undefined) ||
          (meta.full_name as string | undefined) ||
          (meta.fullName as string | undefined) ||
          null,
        role: dbProfile.role ?? meta.role,
        plan: dbProfile.plan ?? meta.plan,
        expiresAt: dbProfile.expires_at ?? null,
        status: dbProfile.status ?? meta.status,
        createdAt: (dbProfile.created_at as string | undefined) ?? user.created_at ?? null,
        authMode: 'supabase',
        activeSessionToken: dbProfile.active_session_token ?? null,
      }),
      isFallbackProfile: false,
    };
    writeCachedVerifiedProfile(verifiedProfile, options?.storage);
    return verifiedProfile;
  }

  // DB profile temporarily unreachable (network glitch, token refresh race, or lock contention)
  if (options?.returnNullOnFailure) {
    return null;
  }

  // Prefer the last DB-verified profile from localStorage so Admin / Pro / Agency never drop to Free (Hết hạn)
  const cachedVerified = readCachedVerifiedProfile(user.id, options?.storage);
  if (cachedVerified) {
    return {
      ...cachedVerified,
      email: user.email || cachedVerified.email,
      isFallbackProfile: true,
    };
  }

  // Never fabricate a fake expired 3-day Free trial from created_at when DB is temporarily unreachable
  const metaRole: AccountRole = meta.role === 'admin' ? 'admin' : 'user';
  const metaPlan: AccountPlan =
    meta.plan === 'pro' || meta.plan === 'agency' ? meta.plan : 'free';
  const metaExpiresRaw = meta.expires_at ?? meta.expiresAt;
  const metaExpiresAt =
    typeof metaExpiresRaw === 'string' && metaExpiresRaw.trim() ? metaExpiresRaw.trim() : null;

  return {
    ...normalizeUserProfileFields({
      id: user.id,
      email: user.email || '',
      fullName:
        (meta.full_name as string | undefined) ||
        (meta.fullName as string | undefined) ||
        null,
      role: metaRole,
      plan: metaPlan,
      expiresAt: metaExpiresAt,
      status: meta.status === 'locked' ? 'locked' : 'active',
      createdAt: user.created_at ?? null,
      authMode: 'supabase',
      activeSessionToken: null,
    }),
    isFallbackProfile: true,
  };
}

function mapSupabaseAuthError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes('invalid login credentials')) {
    return 'Email hoặc mật khẩu không chính xác.';
  }
  if (lower.includes('already registered') || lower.includes('user already exists')) {
    return 'Email này đã được đăng ký. Vui lòng chuyển sang Đăng nhập.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Tài khoản chưa xác thực Email. Vui lòng kiểm tra hộp thư đến.';
  }
  if (lower.includes('password should be at least')) {
    return 'Mật khẩu phải có tối thiểu 6 ký tự.';
  }
  if (lower.includes('rate limit') || lower.includes('too many requests')) {
    return 'Bạn thao tác quá nhanh. Vui lòng thử lại sau ít phút.';
  }
  return message || 'Đã có lỗi xác thực. Vui lòng thử lại.';
}

/**
 * Resolves the active authentication backend ('supabase' if env configured, else 'local').
 */
export function resolveActiveAuthMode(adapters?: AuthStorageAdapters): AuthBackendMode {
  return adapters?.forceMode ?? getAuthBackendMode();
}

/**
 * Loads the currently authenticated user profile (Cloud Supabase or Local session).
 */
export async function getCurrentUserProfile(
  adapters?: AuthStorageAdapters
): Promise<UserProfile | null> {
  const mode = resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    const bootstrapPromise = (async (): Promise<UserProfile | null> => {
      try {
        const { data, error } = await supabase.auth.getSession();
        if (error || !data.session?.user) return null;
        return await fetchSupabaseUserProfile(data.session.user);
      } catch {
        return null;
      }
    })();

    const { value, timedOut } = await withAuthTimeout<UserProfile | null>(
      bootstrapPromise,
      AUTH_BOOTSTRAP_TIMEOUT_MS,
      null
    );
    if (timedOut) {
      console.warn(
        '[Auth] Kiểm tra phiên Supabase quá thời gian chờ (5s), chuyển thẳng sang màn hình Đăng nhập.'
      );
      return null;
    }
    return value;
  }

  const storages = getDefaultStorages(adapters);
  const session = readLocalSession(storages);
  if (!session) return null;
  const accounts = readLocalAccounts(storages.local);
  const matched = accounts.find((a) => a.id === session.userId);
  if (!matched) {
    writeLocalSession(storages, null);
    return null;
  }
  return mapLocalAccountToProfile(matched);
}

/**
 * Registers a new user account with Email + Password + Confirm Password.
 * Automatically derives default display name from the email prefix before `@`.
 */
export async function signUpAccount(
  params: {
    email: string;
    password: string;
    confirmPassword: string;
  },
  adapters?: AuthStorageAdapters
): Promise<AuthActionResult<UserProfile>> {
  const fieldErrors: AuthActionResult['fieldErrors'] = {};

  const emailCheck = validateRegistrationEmail(params.email);
  if (!emailCheck.valid) fieldErrors.email = emailCheck.error;

  const passCheck = validatePasswordStrength(params.password);
  if (!passCheck.valid) fieldErrors.password = passCheck.error;

  if (!params.confirmPassword) {
    fieldErrors.confirmPassword = 'Vui lòng nhập lại mật khẩu.';
  } else if (params.password !== params.confirmPassword) {
    fieldErrors.confirmPassword = 'Mật khẩu nhập lại không khớp.';
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      error: 'Vui lòng kiểm tra lại thông tin đăng ký.',
      fieldErrors,
    };
  }

  const derivedDisplayName = emailCheck.normalized.split('@')[0]?.trim() || 'Người dùng';
  const defaultTrialExpiresAt = computeTrialExpiryIso();
  const storages = getDefaultStorages(adapters);

  const mode = resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = adapters?.supabaseClient ?? getSupabaseClient();
    if (!supabase) {
      return { ok: false, error: 'Chưa khởi tạo được kết nối Supabase.' };
    }
    const { data, error } = await supabase.auth.signUp({
      email: emailCheck.normalized,
      password: params.password,
      options: {
        emailRedirectTo: typeof window !== 'undefined' ? window.location.origin : undefined,
        data: {
          full_name: derivedDisplayName,
        },
      },
    });
    if (error) {
      return { ok: false, error: mapSupabaseAuthError(error.message) };
    }
    if (!data.user) {
      return { ok: false, error: 'Không thể tạo tài khoản. Vui lòng thử lại.' };
    }
    // Supabase anti-enumeration: existing email with Confirm Email enabled returns user.identities === []
    if (Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      const duplicateMessage =
        'Email này đã được đăng ký. Vui lòng chuyển sang tab Đăng nhập hoặc dùng Quên mật khẩu.';
      return {
        ok: false,
        error: duplicateMessage,
        fieldErrors: { email: duplicateMessage },
      };
    }
    if (!data.session) {
      return {
        ok: true,
        requiresEmailConfirmation: true,
        message:
          'Đăng ký thành công! Chúng tôi đã gửi liên kết xác minh tới email của bạn. Vui lòng mở hộp thư (kiểm tra cả mục Spam/Quảng cáo) và bấm xác nhận trước khi đăng nhập.',
      };
    }
    const sessionToken = generateSessionTokenUuid();
    persistClientSessionToken(storages, sessionToken, adapters);
    try {
      await supabase.rpc('register_session_token', { p_token: sessionToken });
    } catch {
      // Graceful fallback if RPC not deployed yet
    }
    const profile = await fetchSupabaseUserProfile(data.user);
    return {
      ok: true,
      data: { ...profile, activeSessionToken: sessionToken },
    };
  }

  // Local Preview Mode
  const accounts = readLocalAccounts(storages.local);
  if (accounts.some((a) => a.email.toLowerCase() === emailCheck.normalized)) {
    return {
      ok: false,
      error: 'Email này đã tồn tại trên trình duyệt này.',
      fieldErrors: { email: 'Email này đã được đăng ký. Hãy chuyển sang tab Đăng nhập.' },
    };
  }

  const sessionToken = generateSessionTokenUuid();
  const passwordHash = await hashPasswordSha256(params.password);
  const newAccount: LocalStoredAccount = {
    id: `local_${Date.now()}_${generateRandomHex(4)}`,
    email: emailCheck.normalized,
    fullName: derivedDisplayName,
    passwordHash,
    // Strictly assign standard user + 3-day free trial for all newly registered accounts (never auto-promote Admin)
    role: 'user',
    plan: 'free',
    expiresAt: defaultTrialExpiresAt,
    status: 'active',
    createdAt: new Date().toISOString(),
    activeSessionToken: sessionToken,
  };

  writeLocalAccounts(storages.local, [...accounts, newAccount]);
  writeLocalSession(storages, {
    userId: newAccount.id,
    rememberMe: true,
    signedInAt: new Date().toISOString(),
  });
  persistClientSessionToken(storages, sessionToken, adapters);

  return {
    ok: true,
    data: mapLocalAccountToProfile(newAccount),
  };
}

/**
 * Signs in an existing account (Cloud Supabase or Local Mode).
 */
export async function signInAccount(
  params: {
    email: string;
    password: string;
    rememberMe: boolean;
  },
  adapters?: AuthStorageAdapters
): Promise<AuthActionResult<UserProfile>> {
  const fieldErrors: AuthActionResult['fieldErrors'] = {};
  const emailCheck = validateEmailFormat(params.email);
  if (!emailCheck.valid) fieldErrors.email = emailCheck.error;
  if (!params.password) fieldErrors.password = 'Vui lòng nhập mật khẩu.';

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      error: 'Vui lòng nhập đầy đủ Email và Mật khẩu.',
      fieldErrors,
    };
  }

  const mode = resolveActiveAuthMode(adapters);
  const storages = getDefaultStorages(adapters);

  if (mode === 'supabase') {
    const supabase = adapters?.supabaseClient ?? getSupabaseClient();
    if (!supabase) {
      return { ok: false, error: 'Chưa khởi tạo được kết nối Supabase.' };
    }
    const { data, error } = await supabase.auth.signInWithPassword({
      email: emailCheck.normalized,
      password: params.password,
    });
    if (error || !data.user) {
      const rawMessage = error?.message || '';
      const rawCode =
        typeof (error as { code?: unknown } | null)?.code === 'string'
          ? ((error as { code?: string }).code || '').toLowerCase()
          : '';
      if (
        rawCode === 'email_not_confirmed' ||
        rawMessage.toLowerCase().includes('email not confirmed')
      ) {
        return {
          ok: false,
          requiresEmailConfirmation: true,
          error:
            'Tài khoản chưa được xác minh email. Vui lòng mở hộp thư bấm link xác nhận hoặc bấm "Gửi lại email xác nhận" bên dưới.',
        };
      }
      return {
        ok: false,
        error: mapSupabaseAuthError(rawMessage),
      };
    }
    const sessionToken = generateSessionTokenUuid();
    persistClientSessionToken(storages, sessionToken, adapters);
    try {
      await supabase.rpc('register_session_token', { p_token: sessionToken });
    } catch {
      // Ignore if RPC not yet deployed on custom project
    }
    const profile = await fetchSupabaseUserProfile(data.user);
    return { ok: true, data: { ...profile, activeSessionToken: sessionToken } };
  }

  // Local Mode
  const accounts = readLocalAccounts(storages.local);
  const matchedIdx = accounts.findIndex((a) => a.email.toLowerCase() === emailCheck.normalized);
  if (matchedIdx === -1) {
    return {
      ok: false,
      error: 'Email chưa được đăng ký hoặc mật khẩu không chính xác.',
    };
  }
  const matched = accounts[matchedIdx];

  const validPass = await verifyPasswordSha256(params.password, matched.passwordHash);
  if (!validPass) {
    return {
      ok: false,
      error: 'Email hoặc mật khẩu không chính xác.',
      fieldErrors: { password: 'Mật khẩu không chính xác.' },
    };
  }

  const sessionToken = generateSessionTokenUuid();
  const updatedAccounts = [...accounts];
  updatedAccounts[matchedIdx] = {
    ...matched,
    activeSessionToken: sessionToken,
  };
  writeLocalAccounts(storages.local, updatedAccounts);

  writeLocalSession(storages, {
    userId: matched.id,
    rememberMe: params.rememberMe,
    signedInAt: new Date().toISOString(),
  });
  persistClientSessionToken(storages, sessionToken, adapters);

  return {
    ok: true,
    data: mapLocalAccountToProfile(updatedAccounts[matchedIdx]),
  };
}

/**
 * Resends the Supabase signup confirmation email with explicit rate-limit handling.
 */
export async function resendSignupConfirmationEmail(
  email: string,
  adapters?: AuthStorageAdapters
): Promise<AuthActionResult<null>> {
  const emailCheck = validateEmailFormat(email);
  if (!emailCheck.valid) {
    return {
      ok: false,
      error: emailCheck.error,
      fieldErrors: { email: emailCheck.error },
    };
  }

  const mode = resolveActiveAuthMode(adapters);
  if (mode !== 'supabase') {
    return {
      ok: true,
      data: null,
      message: `Chế độ cục bộ không cần gửi email xác nhận cho ${emailCheck.normalized}. Bạn có thể đăng nhập trực tiếp.`,
    };
  }

  const supabase = adapters?.supabaseClient ?? getSupabaseClient();
  if (!supabase) {
    return { ok: false, error: 'Chưa khởi tạo được kết nối Supabase.' };
  }

  const { error } = await supabase.auth.resend({
    type: 'signup',
    email: emailCheck.normalized,
    options: {
      emailRedirectTo: typeof window !== 'undefined' ? window.location.origin : undefined,
    },
  });

  if (error) {
    const lower = (error.message || '').toLowerCase();
    if (
      lower.includes('rate limit') ||
      lower.includes('too many requests') ||
      lower.includes('for security purposes') ||
      lower.includes('only request this after')
    ) {
      return {
        ok: false,
        error:
          'Bạn vừa gửi yêu cầu quá nhanh. Vui lòng chờ 60 giây rồi thử lại (nhớ kiểm tra cả mục Spam/Quảng cáo).',
      };
    }
    return {
      ok: false,
      error: mapSupabaseAuthError(error.message),
    };
  }

  return {
    ok: true,
    data: null,
    message: `Đã gửi lại liên kết xác minh tới ${emailCheck.normalized}. Vui lòng mở hộp thư (kiểm tra cả mục Spam/Quảng cáo).`,
  };
}

/**
 * Initiates Password Reset:
 * - Cloud Mode (Supabase): Sends real password recovery email via `resetPasswordForEmail`.
 * - Local Mode: Generates a 6-digit OTP (hashed in sessionStorage, TTL 10 min) and returns it
 *   so the user can test the complete forgot-password flow directly in preview.
 */
export async function requestPasswordReset(
  email: string,
  adapters?: AuthStorageAdapters
): Promise<AuthActionResult<null>> {
  const emailCheck = validateEmailFormat(email);
  if (!emailCheck.valid) {
    return {
      ok: false,
      error: emailCheck.error,
      fieldErrors: { email: emailCheck.error },
    };
  }

  const mode = resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) {
      return { ok: false, error: 'Chưa khởi tạo được kết nối Supabase.' };
    }
    const redirectTo =
      typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : undefined;
    const { error } = await supabase.auth.resetPasswordForEmail(emailCheck.normalized, {
      redirectTo,
    });
    if (error) {
      return { ok: false, error: mapSupabaseAuthError(error.message) };
    }
    return {
      ok: true,
      data: null,
      message: `Đã gửi liên kết đặt lại mật khẩu tới ${emailCheck.normalized}. Vui lòng kiểm tra hộp thư.`,
    };
  }

  // Local Mode: check account exists, generate 6-digit OTP
  const storages = getDefaultStorages(adapters);
  const accounts = readLocalAccounts(storages.local);
  const matched = accounts.find((a) => a.email.toLowerCase() === emailCheck.normalized);
  if (!matched) {
    return {
      ok: false,
      error: 'Không tìm thấy tài khoản với Email này trên trình duyệt hiện tại.',
      fieldErrors: { email: 'Email chưa được đăng ký.' },
    };
  }

  const otpCode = generateSixDigitOtp();
  const otpHash = await hashPasswordSha256(otpCode);
  const otpRecord: LocalStoredOtp = {
    email: emailCheck.normalized,
    otpHash,
    expiresAtMs: Date.now() + OTP_TTL_MS,
  };
  const otpStore = storages.session ?? storages.local;
  try {
    otpStore?.setItem(LOCAL_OTP_STORAGE_KEY, JSON.stringify(otpRecord));
  } catch {
    // Ignore storage quota errors
  }

  return {
    ok: true,
    data: null,
    simulatedOtpCode: otpCode,
    message: 'Chế độ cục bộ: Đã tạo mã xác nhận OTP 6 số (hiệu lực 10 phút).',
  };
}

/**
 * Local Mode Step 2 of Forgot Password: verifies 6-digit OTP and updates the SHA-256 hashed password.
 */
export async function verifyLocalOtpAndResetPassword(
  params: {
    email: string;
    otp: string;
    newPassword: string;
    confirmPassword: string;
  },
  adapters?: AuthStorageAdapters
): Promise<AuthActionResult<null>> {
  const fieldErrors: AuthActionResult['fieldErrors'] = {};
  const emailCheck = validateEmailFormat(params.email);
  if (!emailCheck.valid) fieldErrors.email = emailCheck.error;

  const cleanOtp = params.otp.trim();
  if (!/^\d{6}$/.test(cleanOtp)) {
    fieldErrors.otp = 'Vui lòng nhập đủ 6 chữ số mã OTP.';
  }

  const passCheck = validatePasswordStrength(params.newPassword);
  if (!passCheck.valid) fieldErrors.password = passCheck.error;

  if (params.newPassword !== params.confirmPassword) {
    fieldErrors.confirmPassword = 'Mật khẩu xác nhận không khớp.';
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      error: 'Vui lòng kiểm tra lại thông tin đặt lại mật khẩu.',
      fieldErrors,
    };
  }

  const storages = getDefaultStorages(adapters);
  const otpStore = storages.session ?? storages.local;
  let storedOtp: LocalStoredOtp | null = null;
  try {
    const raw = otpStore?.getItem(LOCAL_OTP_STORAGE_KEY);
    if (raw) storedOtp = JSON.parse(raw) as LocalStoredOtp;
  } catch {
    storedOtp = null;
  }

  if (!storedOtp || !timingSafeStringEqual(storedOtp.email, emailCheck.normalized)) {
    return {
      ok: false,
      error: 'Mã OTP không tồn tại hoặc không khớp Email. Vui lòng yêu cầu gửi lại mã.',
      fieldErrors: { otp: 'Mã OTP không hợp lệ.' },
    };
  }

  if (Date.now() > storedOtp.expiresAtMs) {
    otpStore?.removeItem(LOCAL_OTP_STORAGE_KEY);
    return {
      ok: false,
      error: 'Mã OTP đã hết hạn (quá 10 phút). Vui lòng lấy mã mới.',
      fieldErrors: { otp: 'Mã OTP đã hết hạn.' },
    };
  }

  const otpValid = await verifyPasswordSha256(cleanOtp, storedOtp.otpHash);
  if (!otpValid) {
    return {
      ok: false,
      error: 'Mã OTP không chính xác.',
      fieldErrors: { otp: 'Mã OTP không đúng.' },
    };
  }

  const accounts = readLocalAccounts(storages.local);
  const idx = accounts.findIndex((a) => a.email.toLowerCase() === emailCheck.normalized);
  if (idx === -1) {
    return { ok: false, error: 'Không tìm thấy tài khoản cần đặt lại mật khẩu.' };
  }

  const nextHash = await hashPasswordSha256(params.newPassword);
  const updated = [...accounts];
  updated[idx] = { ...updated[idx], passwordHash: nextHash };
  writeLocalAccounts(storages.local, updated);
  otpStore?.removeItem(LOCAL_OTP_STORAGE_KEY);

  return {
    ok: true,
    data: null,
    message: 'Đặt lại mật khẩu thành công! Bạn có thể đăng nhập bằng mật khẩu mới ngay bây giờ.',
  };
}

/**
 * Updates password for an authenticated user (Header menu "Đổi mật khẩu" or Supabase Recovery Link).
 */
export async function updateAccountPassword(
  params: {
    userId?: string;
    currentPassword?: string;
    newPassword: string;
    confirmPassword: string;
    isRecoveryFlow?: boolean;
  },
  adapters?: AuthStorageAdapters
): Promise<AuthActionResult<null>> {
  const fieldErrors: AuthActionResult['fieldErrors'] = {};
  const passCheck = validatePasswordStrength(params.newPassword);
  if (!passCheck.valid) fieldErrors.password = passCheck.error;

  if (params.newPassword !== params.confirmPassword) {
    fieldErrors.confirmPassword = 'Mật khẩu mới nhập lại không khớp.';
  }

  const mode = resolveActiveAuthMode(adapters);
  if (mode === 'local' && !params.isRecoveryFlow && !params.currentPassword) {
    fieldErrors.currentPassword = 'Vui lòng nhập mật khẩu hiện tại.';
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      error: 'Vui lòng kiểm tra lại thông tin đổi mật khẩu.',
      fieldErrors,
    };
  }

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) {
      return { ok: false, error: 'Chưa khởi tạo được kết nối Supabase.' };
    }
    const { error } = await supabase.auth.updateUser({ password: params.newPassword });
    if (error) {
      return { ok: false, error: mapSupabaseAuthError(error.message) };
    }
    return {
      ok: true,
      data: null,
      message: 'Đã cập nhật mật khẩu mới thành công.',
    };
  }

  // Local Mode
  const storages = getDefaultStorages(adapters);
  const session = readLocalSession(storages);
  const targetId = params.userId || session?.userId;
  if (!targetId) {
    return { ok: false, error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' };
  }

  const accounts = readLocalAccounts(storages.local);
  const idx = accounts.findIndex((a) => a.id === targetId);
  if (idx === -1) {
    return { ok: false, error: 'Không tìm thấy tài khoản.' };
  }

  if (!params.isRecoveryFlow) {
    const okCurrent = await verifyPasswordSha256(
      params.currentPassword || '',
      accounts[idx].passwordHash
    );
    if (!okCurrent) {
      return {
        ok: false,
        error: 'Mật khẩu hiện tại không chính xác.',
        fieldErrors: { currentPassword: 'Mật khẩu hiện tại không đúng.' },
      };
    }
  }

  const nextHash = await hashPasswordSha256(params.newPassword);
  const updated = [...accounts];
  updated[idx] = { ...updated[idx], passwordHash: nextHash };
  writeLocalAccounts(storages.local, updated);

  return {
    ok: true,
    data: null,
    message: 'Đổi mật khẩu thành công!',
  };
}

/**
 * Signs out the current user cleanly from Supabase or Local session storage.
 */
export async function signOutAccount(adapters?: AuthStorageAdapters): Promise<void> {
  const mode = resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (supabase) {
      await supabase.auth.signOut().catch(() => {
        // Ignore network errors during local sign-out
      });
    }
  }
  const storages = getDefaultStorages(adapters);
  writeLocalSession(storages, null);
  persistClientSessionToken(storages, null, adapters);
  clearCachedVerifiedProfiles(null, storages.local);
  try {
    storages.session?.removeItem(LOCAL_OTP_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Subscribes to Supabase auth events (including `PASSWORD_RECOVERY` when opening a reset link).
 *
 * CRITICAL (Supabase JS v2): NEVER await `supabase.from(...)` directly inside the `onAuthStateChange` callback
 * because Supabase holds an internal `navigator.locks` mutex while dispatching auth events (`TOKEN_REFRESHED`,
 * `SIGNED_IN`, tab resume). Always defer DB queries via `setTimeout(..., 0)` with a monotonic sequence guard.
 */
export function subscribeSupabaseAuthChanges(callbacks: {
  onPasswordRecovery: () => void;
  onSignedOut: () => void;
  onUserUpdated: (profile: UserProfile) => void;
}): () => void {
  const supabase = getSupabaseClient();
  if (!supabase) {
    return () => {};
  }

  let authEventSeq = 0;
  let unsubscribed = false;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  try {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (unsubscribed) return;
      if (event === 'PASSWORD_RECOVERY') {
        callbacks.onPasswordRecovery();
        return;
      }
      if (event === 'SIGNED_OUT') {
        authEventSeq += 1;
        clearCachedVerifiedProfiles();
        callbacks.onSignedOut();
        return;
      }
      if (
        (event === 'SIGNED_IN' || event === 'USER_UPDATED' || event === 'TOKEN_REFRESHED') &&
        session?.user
      ) {
        const mySeq = ++authEventSeq;
        const eventUser = session.user;
        const localTokenBeforeFetch = readClientSessionToken(getDefaultStorages());
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          if (unsubscribed || mySeq !== authEventSeq) return;
          void fetchSupabaseUserProfile(eventUser, { returnNullOnFailure: true })
            .then((profile) => {
              // If DB temporarily failed -> profile is null -> NEVER overwrite or downgrade currentUser!
              if (!profile || unsubscribed || mySeq !== authEventSeq) return;
              const latestLocalToken =
                readClientSessionToken(getDefaultStorages()) || localTokenBeforeFetch;
              if (event === 'SIGNED_IN' && latestLocalToken) {
                callbacks.onUserUpdated({
                  ...profile,
                  activeSessionToken: latestLocalToken,
                });
                return;
              }
              callbacks.onUserUpdated(profile);
            })
            .catch(() => {
              // Ignore transient profile sync errors on auth event
            });
        }, 0);
        pendingTimers.add(timer);
      }
    });

    return () => {
      unsubscribed = true;
      authEventSeq += 1;
      for (const timer of pendingTimers) {
        clearTimeout(timer);
      }
      pendingTimers.clear();
      try {
        subscription.unsubscribe();
      } catch {
        // Ignore cleanup errors
      }
    };
  } catch {
    return () => {};
  }
}
