import type {
  AccountPlan,
  AccountStatus,
  AdminAuditLogEntry,
  AnnouncementTone,
  AuthBackendMode,
  LicenseKeyRecord,
  LicensePlanType,
  SystemAnnouncement,
  UsageActionType,
  UsageLogEntry,
  UserProfile,
} from '../types';
import { generateRandomHex, normalizeUserProfileFields } from '../utils/authCrypto';
import {
  computeExtendedExpiryIso,
  FORCED_LOGOUT_MESSAGE,
  generateLicenseCode,
  isValidLicenseCodeFormat,
  LIFETIME_DURATION_DAYS,
  normalizeLicenseCode,
  requiresSingleActiveSession,
} from '../utils/commercialPlan';
import {
  ACTIVE_SESSION_TOKEN_KEY,
  generateSessionTokenUuid,
  mapLocalAccountToProfile,
  readLocalAccounts,
  resolveActiveAuthMode,
  writeLocalAccounts,
  type AuthStorageAdapters,
  type StorageLike,
} from './authService';
import { getSupabaseClient } from './supabaseClient';

export const LOCAL_LICENSE_KEYS_STORAGE_KEY = 'khmer_studio_local_license_keys_v1';
export const LOCAL_ANNOUNCEMENT_STORAGE_KEY = 'khmer_studio_local_announcement_v1';
export const LOCAL_USAGE_LOGS_STORAGE_KEY = 'khmer_studio_local_usage_logs_v1';
const MAX_LOCAL_USAGE_LOGS = 200;

export interface SessionValidationResult {
  valid: boolean;
  reason?: 'session_replaced' | 'locked';
  message?: string;
  refreshedProfile?: UserProfile;
}

export interface RedeemLicenseResult {
  ok: boolean;
  error?: string;
  message?: string;
  updatedProfile?: UserProfile;
  redeemedPlan?: LicensePlanType;
  addedDays?: number;
}

export interface AdminActionResult<T = null> {
  ok: boolean;
  data?: T;
  error?: string;
  message?: string;
}

export interface AdminProfilesPageResult {
  profiles: UserProfile[];
  total: number;
  limit: number;
  offset: number;
  usedPaginatedRpc: boolean;
}

export interface AdminDashboardBundle {
  profiles: UserProfile[];
  totalProfiles?: number;
  usedPaginatedRpc?: boolean;
  licenseKeys: LicenseKeyRecord[];
  announcement: SystemAnnouncement;
  usageLogs: UsageLogEntry[];
  auditLogs?: AdminAuditLogEntry[];
}

function getStorages(adapters?: AuthStorageAdapters): {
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

function shouldUseIsolatedSessionTokenStorage(adapters?: AuthStorageAdapters): boolean {
  return Boolean(adapters?.forceMode === 'local' && adapters?.session);
}

export function getStoredSessionToken(adapters?: AuthStorageAdapters): string | null {
  const { local, session } = getStorages(adapters);
  const preferSessionOnly = shouldUseIsolatedSessionTokenStorage(adapters);
  try {
    if (preferSessionOnly) {
      const val = session?.getItem(ACTIVE_SESSION_TOKEN_KEY)?.trim();
      return val || null;
    }
    const localVal = local?.getItem(ACTIVE_SESSION_TOKEN_KEY)?.trim();
    if (localVal) return localVal;
    const sessionVal = session?.getItem(ACTIVE_SESSION_TOKEN_KEY)?.trim();
    if (sessionVal) {
      try {
        local?.setItem(ACTIVE_SESSION_TOKEN_KEY, sessionVal);
      } catch {
        // Ignore storage quota errors
      }
      return sessionVal;
    }
    return null;
  } catch {
    return null;
  }
}

export function setStoredSessionToken(
  token: string | null,
  adapters?: AuthStorageAdapters
): void {
  const { local, session } = getStorages(adapters);
  const preferSessionOnly = shouldUseIsolatedSessionTokenStorage(adapters);
  try {
    if (!token) {
      session?.removeItem(ACTIVE_SESSION_TOKEN_KEY);
      if (!preferSessionOnly) {
        local?.removeItem(ACTIVE_SESSION_TOKEN_KEY);
      }
      return;
    }
    if (preferSessionOnly) {
      session?.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
      return;
    }
    if (local) {
      local.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
      try {
        session?.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
      } catch {
        // Ignore
      }
      return;
    }
    session?.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
  } catch {
    try {
      if (!token) {
        session?.removeItem(ACTIVE_SESSION_TOKEN_KEY);
      } else {
        session?.setItem(ACTIVE_SESSION_TOKEN_KEY, token);
      }
    } catch {
      // Ignore storage quota errors
    }
  }
}

function readLocalLicenseKeys(storage: StorageLike | null): LicenseKeyRecord[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LOCAL_LICENSE_KEYS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (k): k is LicenseKeyRecord =>
        Boolean(k && typeof k.id === 'string' && typeof k.code === 'string')
    );
  } catch {
    return [];
  }
}

function writeLocalLicenseKeys(storage: StorageLike | null, keys: LicenseKeyRecord[]): void {
  if (!storage) return;
  try {
    storage.setItem(LOCAL_LICENSE_KEYS_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // Ignore quota errors
  }
}

function getDefaultAnnouncement(): SystemAnnouncement {
  return {
    id: 'global_banner',
    message: '',
    tone: 'info',
    isActive: false,
    updatedAt: new Date().toISOString(),
    updatedBy: null,
  };
}

function readLocalAnnouncement(storage: StorageLike | null): SystemAnnouncement {
  if (!storage) return getDefaultAnnouncement();
  try {
    const raw = storage.getItem(LOCAL_ANNOUNCEMENT_STORAGE_KEY);
    if (!raw) return getDefaultAnnouncement();
    const parsed = JSON.parse(raw) as Partial<SystemAnnouncement> | null;
    if (!parsed || typeof parsed !== 'object') return getDefaultAnnouncement();
    const tone: AnnouncementTone =
      parsed.tone === 'warning' || parsed.tone === 'success' ? parsed.tone : 'info';
    return {
      id: parsed.id || 'global_banner',
      message: typeof parsed.message === 'string' ? parsed.message : '',
      tone,
      isActive: Boolean(parsed.isActive),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : null,
    };
  } catch {
    return getDefaultAnnouncement();
  }
}

function writeLocalAnnouncement(
  storage: StorageLike | null,
  announcement: SystemAnnouncement
): void {
  if (!storage) return;
  try {
    storage.setItem(LOCAL_ANNOUNCEMENT_STORAGE_KEY, JSON.stringify(announcement));
  } catch {
    // Ignore quota errors
  }
}

function readLocalUsageLogs(storage: StorageLike | null): UsageLogEntry[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LOCAL_USAGE_LOGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is UsageLogEntry =>
        Boolean(entry && typeof entry.id === 'string' && typeof entry.action === 'string')
    );
  } catch {
    return [];
  }
}

function writeLocalUsageLogs(storage: StorageLike | null, logs: UsageLogEntry[]): void {
  if (!storage) return;
  try {
    storage.setItem(
      LOCAL_USAGE_LOGS_STORAGE_KEY,
      JSON.stringify(logs.slice(0, MAX_LOCAL_USAGE_LOGS))
    );
  } catch {
    // Ignore quota errors
  }
}

function mapSupabaseProfileRow(row: Record<string, unknown>): UserProfile {
  const normalized = normalizeUserProfileFields({
    id: String(row.id ?? row.user_id ?? ''),
    email: String(row.email ?? ''),
    fullName: typeof row.full_name === 'string' ? row.full_name : null,
    role: row.role,
    plan: row.plan,
    expiresAt: row.expires_at,
    status: row.status,
    createdAt: typeof row.created_at === 'string' ? row.created_at : null,
    authMode: 'supabase',
    activeSessionToken: row.active_session_token,
  });
  const hasActiveSession =
    typeof row.has_active_session === 'boolean'
      ? row.has_active_session
      : Boolean(normalized.activeSessionToken);
  return {
    ...normalized,
    hasActiveSession,
  };
}

function mapSupabaseAuditLogRow(row: Record<string, unknown>): AdminAuditLogEntry {
  return {
    id: String(row.id ?? ''),
    adminId: typeof row.admin_id === 'string' ? row.admin_id : null,
    adminEmail: typeof row.admin_email === 'string' ? row.admin_email : 'admin',
    action: typeof row.action === 'string' ? row.action : 'unknown',
    targetType: typeof row.target_type === 'string' ? row.target_type : 'system',
    targetId: typeof row.target_id === 'string' ? row.target_id : null,
    metadata:
      row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : {},
    createdAt: typeof row.created_at === 'string' ? row.created_at : new Date().toISOString(),
  };
}

function mapSupabaseLicenseRow(row: Record<string, unknown>): LicenseKeyRecord {
  const plan: LicensePlanType = row.plan === 'agency' ? 'agency' : 'pro';
  return {
    id: String(row.id ?? ''),
    code: String(row.code ?? ''),
    plan,
    durationDays: Number(row.duration_days ?? 30) || 30,
    note: typeof row.note === 'string' ? row.note : '',
    isUsed: Boolean(row.is_used),
    usedByUserId: typeof row.used_by_user_id === 'string' ? row.used_by_user_id : null,
    usedByEmail: typeof row.used_by_email === 'string' ? row.used_by_email : null,
    usedAt: typeof row.used_at === 'string' ? row.used_at : null,
    createdAt: typeof row.created_at === 'string' ? row.created_at : new Date().toISOString(),
    createdBy: typeof row.created_by === 'string' ? row.created_by : null,
  };
}

function mapSupabaseUsageRow(row: Record<string, unknown>): UsageLogEntry {
  const rawAction = String(row.action ?? 'translate_script');
  const action: UsageActionType =
    rawAction === 'analyze_video' ||
    rawAction === 'generate_tts' ||
    rawAction === 'export_video'
      ? rawAction
      : 'translate_script';
  return {
    id: String(row.id ?? ''),
    userId: String(row.user_id ?? ''),
    userEmail: String(row.user_email ?? ''),
    action,
    videoDurationSec:
      typeof row.video_duration_sec === 'number' && Number.isFinite(row.video_duration_sec)
        ? row.video_duration_sec
        : null,
    detail: typeof row.detail === 'string' ? row.detail : undefined,
    createdAt: typeof row.created_at === 'string' ? row.created_at : new Date().toISOString(),
  };
}

// ============================================================================
// 1. SINGLE ACTIVE SESSION ENFORCEMENT
// ============================================================================

/**
 * Registers a fresh session token for the active device in sessionStorage & DB/local account.
 * Also called when resuming an authenticated session after opening a fresh tab without a token.
 */
export async function registerActiveSessionForProfile(
  profile: UserProfile,
  adapters?: AuthStorageAdapters
): Promise<string> {
  const token = generateSessionTokenUuid();
  setStoredSessionToken(token, adapters);

  const mode: AuthBackendMode = adapters?.forceMode ?? profile.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        await supabase.rpc('register_session_token', { p_token: token });
      } catch {
        // Ignore if RPC not yet installed
      }
    }
    return token;
  }

  const { local } = getStorages(adapters);
  const accounts = readLocalAccounts(local);
  const idx = accounts.findIndex((a) => a.id === profile.id);
  if (idx !== -1) {
    const next = [...accounts];
    next[idx] = { ...next[idx], activeSessionToken: token };
    writeLocalAccounts(local, next);
  }
  return token;
}

/**
 * Validates that the current device still holds the active session token (for `free` and `pro` plans)
 * and that the account has not been locked by an Admin.
 * Returns the latest refreshed profile so plan extensions or plan switches propagate automatically.
 */
export async function validateActiveSession(
  profile: UserProfile,
  adapters?: AuthStorageAdapters
): Promise<SessionValidationResult> {
  const mode: AuthBackendMode = adapters?.forceMode ?? profile.authMode ?? resolveActiveAuthMode(adapters);
  let latestProfile: UserProfile | null = null;

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { valid: true };
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('id, email, full_name, role, plan, expires_at, status, active_session_token, created_at')
        .eq('id', profile.id)
        .maybeSingle();
      if (error || !data) {
        // Transient network error or timeout -> fail-open WITHOUT overwriting/downgrading current profile
        return { valid: true };
      }
      latestProfile = mapSupabaseProfileRow(data as Record<string, unknown>);
    } catch {
      return { valid: true };
    }
  } else {
    const { local } = getStorages(adapters);
    const accounts = readLocalAccounts(local);
    const matched = accounts.find((a) => a.id === profile.id);
    if (!matched) {
      return {
        valid: false,
        reason: 'session_replaced',
        message: FORCED_LOGOUT_MESSAGE,
      };
    }
    latestProfile = mapLocalAccountToProfile(matched);
  }

  // Always block locked non-admin accounts immediately
  if (latestProfile.role !== 'admin' && latestProfile.status === 'locked') {
    return {
      valid: false,
      reason: 'locked',
      message: FORCED_LOGOUT_MESSAGE,
      refreshedProfile: latestProfile,
    };
  }

  // Single Active Session applies ONLY to `free` & `pro` (Agency & Admin allow multiple concurrent devices)
  if (requiresSingleActiveSession(latestProfile)) {
    const localToken = getStoredSessionToken(adapters);
    const serverToken = latestProfile.activeSessionToken;

    if (!localToken) {
      // Tab resumed from remembered login without a sessionStorage token yet -> adopt server token if present,
      // unless it was explicitly invalidated by Admin "Ép đăng xuất" (`forced_logout_...`)
      if (serverToken && serverToken.startsWith('forced_logout_')) {
        return {
          valid: false,
          reason: 'session_replaced',
          message: FORCED_LOGOUT_MESSAGE,
          refreshedProfile: latestProfile,
        };
      }
      if (serverToken) {
        setStoredSessionToken(serverToken, adapters);
      } else {
        await registerActiveSessionForProfile(latestProfile, adapters);
      }
    } else if (serverToken && serverToken !== localToken) {
      return {
        valid: false,
        reason: 'session_replaced',
        message: FORCED_LOGOUT_MESSAGE,
        refreshedProfile: latestProfile,
      };
    }
  }

  return {
    valid: true,
    refreshedProfile: latestProfile,
  };
}

// ============================================================================
// 2. LICENSE KEY REDEMPTION
// ============================================================================

export async function redeemLicenseKey(
  rawCode: string,
  currentUser: UserProfile,
  adapters?: AuthStorageAdapters
): Promise<RedeemLicenseResult> {
  const normalizedCode = normalizeLicenseCode(rawCode);
  if (!normalizedCode) {
    return { ok: false, error: 'Vui lòng nhập mã kích hoạt bản quyền.' };
  }
  if (!isValidLicenseCodeFormat(normalizedCode)) {
    return {
      ok: false,
      error:
        'Định dạng mã chưa đúng (ví dụ: KHMER-PRO-XXXX-XXXX, KHMER-LIFE-XXXX-XXXX hoặc KHMER-AGENCY-XXXX-XXXX).',
    };
  }

  const mode: AuthBackendMode =
    adapters?.forceMode ?? currentUser.authMode ?? resolveActiveAuthMode(adapters);

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) {
      return { ok: false, error: 'Chưa kết nối được máy chủ Supabase.' };
    }
    const { data, error } = await supabase.rpc('redeem_license_key', {
      p_code: normalizedCode,
    });
    if (error) {
      return {
        ok: false,
        error: error.message || 'Không thể kích hoạt mã bản quyền. Vui lòng thử lại.',
      };
    }
    const raw = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
    const payload = (raw && typeof raw === 'object' ? raw : {}) as {
      ok?: boolean;
      success?: boolean;
      error?: string;
      message?: string;
      plan?: LicensePlanType;
      duration_days?: number;
      expires_at?: string;
    };
    const isOk = payload.ok === true || payload.success === true;
    if (!isOk) {
      return {
        ok: false,
        error:
          payload.error ||
          payload.message ||
          'Mã kích hoạt không hợp lệ hoặc đã được sử dụng.',
      };
    }

    const { data: refreshedRow } = await supabase
      .from('profiles')
      .select('id, email, full_name, role, plan, expires_at, status, active_session_token, created_at')
      .eq('id', currentUser.id)
      .maybeSingle();

    const updatedProfile = refreshedRow
      ? mapSupabaseProfileRow(refreshedRow as Record<string, unknown>)
      : {
          ...currentUser,
          plan: payload.plan ?? 'pro',
          expiresAt: payload.expires_at ?? currentUser.expiresAt,
        };

    const planLabel = (payload.plan ?? updatedProfile.plan).toUpperCase();
    const addedDays = payload.duration_days ?? 30;
    return {
      ok: true,
      updatedProfile,
      redeemedPlan: payload.plan ?? 'pro',
      addedDays,
      message:
        addedDays >= LIFETIME_DURATION_DAYS
          ? `Kích hoạt thành công gói ${planLabel} Vĩnh viễn!`
          : `Kích hoạt thành công gói ${planLabel} (+${addedDays} ngày)!`,
    };
  }

  // Local Mode atomic redemption
  const { local } = getStorages(adapters);
  const keys = readLocalLicenseKeys(local);
  const keyIdx = keys.findIndex((k) => normalizeLicenseCode(k.code) === normalizedCode);
  if (keyIdx === -1) {
    return {
      ok: false,
      error: 'Mã kích hoạt không tồn tại. Vui lòng kiểm tra lại hoặc liên hệ Admin.',
    };
  }

  const targetKey = keys[keyIdx];
  if (targetKey.isUsed) {
    return {
      ok: false,
      error: 'Mã kích hoạt này đã được sử dụng trước đó.',
    };
  }

  const accounts = readLocalAccounts(local);
  const accIdx = accounts.findIndex((a) => a.id === currentUser.id);
  if (accIdx === -1) {
    return { ok: false, error: 'Không tìm thấy tài khoản hiện tại.' };
  }
  const account = accounts[accIdx];
  if (account.role !== 'admin' && account.status === 'locked') {
    return { ok: false, error: 'Tài khoản đang bị tạm khóa.' };
  }

  const nowIso = new Date().toISOString();
  const nextExpiryIso = computeExtendedExpiryIso(account.expiresAt, targetKey.durationDays);
  const nextPlan: AccountPlan =
    targetKey.plan === 'agency'
      ? 'agency'
      : account.plan === 'agency' && account.expiresAt && Date.parse(account.expiresAt) > Date.now()
        ? 'agency'
        : targetKey.plan;

  const updatedKeys = [...keys];
  updatedKeys[keyIdx] = {
    ...targetKey,
    isUsed: true,
    usedByUserId: account.id,
    usedByEmail: account.email,
    usedAt: nowIso,
  };
  writeLocalLicenseKeys(local, updatedKeys);

  const updatedAccounts = [...accounts];
  updatedAccounts[accIdx] = {
    ...account,
    plan: nextPlan,
    expiresAt: nextExpiryIso,
  };
  writeLocalAccounts(local, updatedAccounts);

  const updatedProfile = mapLocalAccountToProfile(updatedAccounts[accIdx]);
  return {
    ok: true,
    updatedProfile,
    redeemedPlan: targetKey.plan,
    addedDays: targetKey.durationDays,
    message:
      targetKey.durationDays >= LIFETIME_DURATION_DAYS
        ? `Kích hoạt thành công gói ${targetKey.plan.toUpperCase()} Vĩnh viễn!`
        : `Kích hoạt thành công gói ${targetKey.plan.toUpperCase()} (+${targetKey.durationDays} ngày)!`,
  };
}

// ============================================================================
// 3. SYSTEM ANNOUNCEMENTS
// ============================================================================

export async function fetchActiveAnnouncement(
  adapters?: AuthStorageAdapters
): Promise<SystemAnnouncement> {
  const mode = resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return getDefaultAnnouncement();
    try {
      let row: Record<string, unknown> | null = null;
      const primary = await supabase
        .from('system_announcements')
        .select('*')
        .eq('id', 'global_banner')
        .maybeSingle();

      if (!primary.error && primary.data) {
        row = primary.data as Record<string, unknown>;
      } else if (primary.error) {
        // Fallback when deployed table uses numeric/uuid id or lacks 'global_banner' literal id
        const fallback = await supabase
          .from('system_announcements')
          .select('*')
          .limit(1)
          .maybeSingle();
        if (!fallback.error && fallback.data) {
          row = fallback.data as Record<string, unknown>;
        }
      }

      if (!row) return getDefaultAnnouncement();
      const tone: AnnouncementTone =
        row.tone === 'warning' || row.tone === 'success' ? row.tone : 'info';
      return {
        id: String(row.id ?? 'global_banner'),
        message: typeof row.message === 'string' ? row.message : '',
        tone,
        isActive: Boolean(row.is_active),
        updatedAt: typeof row.updated_at === 'string' ? row.updated_at : new Date().toISOString(),
        updatedBy: typeof row.updated_by === 'string' ? row.updated_by : null,
      };
    } catch {
      return getDefaultAnnouncement();
    }
  }

  const { local } = getStorages(adapters);
  return readLocalAnnouncement(local);
}

export async function saveSystemAnnouncement(
  input: { message: string; tone: AnnouncementTone; isActive: boolean },
  adminUser: UserProfile,
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<SystemAnnouncement>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Bạn không có quyền quản trị để sửa thông báo hệ thống.' };
  }

  const cleanMessage = input.message.trim().slice(0, 500);
  const cleanTone: AnnouncementTone =
    input.tone === 'warning' || input.tone === 'success' ? input.tone : 'info';
  const nowIso = new Date().toISOString();
  const nextAnnouncement: SystemAnnouncement = {
    id: 'global_banner',
    message: cleanMessage,
    tone: cleanTone,
    isActive: Boolean(input.isActive) && cleanMessage.length > 0,
    updatedAt: nowIso,
    updatedBy: adminUser.email,
  };

  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };
    const basePayload = {
      id: 'global_banner',
      message: nextAnnouncement.message,
      tone: nextAnnouncement.tone,
      is_active: nextAnnouncement.isActive,
      updated_at: nowIso,
    };
    let { error } = await supabase.from('system_announcements').upsert(
      {
        ...basePayload,
        updated_by: adminUser.email,
      },
      { onConflict: 'id' }
    );
    if (
      error &&
      (error.code === 'PGRST204' ||
        error.code === '42703' ||
        /updated_by/i.test(error.message || ''))
    ) {
      const retry = await supabase
        .from('system_announcements')
        .upsert(basePayload, { onConflict: 'id' });
      error = retry.error;
    }
    if (error) {
      return { ok: false, error: error.message || 'Không thể lưu thông báo hệ thống.' };
    }
    return {
      ok: true,
      data: nextAnnouncement,
      message: nextAnnouncement.isActive
        ? 'Đã bật thông báo toàn hệ thống.'
        : 'Đã lưu và tắt thông báo toàn hệ thống.',
    };
  }

  const { local } = getStorages(adapters);
  writeLocalAnnouncement(local, nextAnnouncement);
  return {
    ok: true,
    data: nextAnnouncement,
    message: nextAnnouncement.isActive
      ? 'Đã bật thông báo toàn hệ thống.'
      : 'Đã lưu và tắt thông báo toàn hệ thống.',
  };
}

// ============================================================================
// 4. USAGE ACTIVITY LOGS
// ============================================================================

export async function logUsageEvent(
  params: {
    userId: string;
    userEmail: string;
    action: UsageActionType;
    videoDurationSec?: number | null;
    detail?: string;
    authMode?: AuthBackendMode;
  },
  adapters?: AuthStorageAdapters
): Promise<void> {
  try {
    const mode = adapters?.forceMode ?? params.authMode ?? resolveActiveAuthMode(adapters);
    const cleanDuration =
      typeof params.videoDurationSec === 'number' && Number.isFinite(params.videoDurationSec)
        ? Math.round(params.videoDurationSec * 10) / 10
        : null;
    const cleanDetail = params.detail ? params.detail.trim().slice(0, 160) : undefined;

    if (mode === 'supabase') {
      const supabase = getSupabaseClient();
      if (!supabase) return;
      await supabase.from('usage_logs').insert({
        user_id: params.userId,
        user_email: params.userEmail,
        action: params.action,
        video_duration_sec: cleanDuration,
        detail: cleanDetail ?? null,
      });
      return;
    }

    const { local } = getStorages(adapters);
    const existing = readLocalUsageLogs(local);
    const entry: UsageLogEntry = {
      id: `log_${Date.now()}_${generateRandomHex(3)}`,
      userId: params.userId,
      userEmail: params.userEmail,
      action: params.action,
      videoDurationSec: cleanDuration,
      detail: cleanDetail,
      createdAt: new Date().toISOString(),
    };
    writeLocalUsageLogs(local, [entry, ...existing]);
  } catch {
    // Usage telemetry must never block core studio features
  }
}

// ============================================================================
// 5. ADMIN DASHBOARD DATA & 1-CLICK CUSTOMER OPERATIONS (ROLE === 'admin')
// ============================================================================

export async function fetchAdminProfilesPage(
  adminUser: UserProfile,
  params: {
    search?: string;
    plan?: AccountPlan | null;
    status?: AccountStatus | null;
    limit?: number;
    offset?: number;
  } = {},
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<AdminProfilesPageResult>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Truy cập bị từ chối: yêu cầu quyền Quản trị viên.' };
  }

  const limit = Math.max(1, Math.min(250, Math.floor(params.limit ?? 100)));
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const search = typeof params.search === 'string' && params.search.trim() ? params.search.trim() : null;
  const plan = params.plan ?? null;
  const status = params.status ?? null;

  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };

    try {
      const rpcRes = await supabase.rpc('admin_list_profiles_paginated', {
        p_search: search,
        p_plan: plan,
        p_status: status,
        p_limit: limit,
        p_offset: offset,
      });

      const payload = rpcRes.data as
        | {
            ok?: boolean;
            total?: number;
            limit?: number;
            offset?: number;
            rows?: Array<Record<string, unknown>>;
            error?: string;
          }
        | null;

      if (!rpcRes.error && payload && payload.ok === true && Array.isArray(payload.rows)) {
        return {
          ok: true,
          data: {
            profiles: payload.rows.map((r) => mapSupabaseProfileRow(r)),
            total: typeof payload.total === 'number' ? payload.total : payload.rows.length,
            limit: typeof payload.limit === 'number' ? payload.limit : limit,
            offset: typeof payload.offset === 'number' ? payload.offset : offset,
            usedPaginatedRpc: true,
          },
        };
      }

      // Graceful fallback when migration 20261226_commercial_hardening.sql is not yet applied:
      // intentionally omits raw `active_session_token` from Admin browser payload.
      let query = supabase
        .from('profiles')
        .select('id, email, full_name, role, plan, expires_at, status, created_at', {
          count: 'exact',
        })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (plan) query = query.eq('plan', plan);
      if (status) query = query.eq('status', status);
      if (search) {
        const escaped = search.replace(/[%_,]/g, '');
        if (escaped) {
          query = query.or(`email.ilike.%${escaped}%,full_name.ilike.%${escaped}%`);
        }
      }

      const fallbackRes = await query;
      if (fallbackRes.error) {
        return { ok: false, error: fallbackRes.error.message };
      }
      const rows = Array.isArray(fallbackRes.data)
        ? fallbackRes.data.map((r) => mapSupabaseProfileRow(r as Record<string, unknown>))
        : [];
      return {
        ok: true,
        data: {
          profiles: rows,
          total: typeof fallbackRes.count === 'number' ? fallbackRes.count : rows.length,
          limit,
          offset,
          usedPaginatedRpc: false,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Không thể tải danh sách tài khoản.',
      };
    }
  }

  // Local Mode
  const { local } = getStorages(adapters);
  let profiles = readLocalAccounts(local)
    .map(mapLocalAccountToProfile)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (plan) profiles = profiles.filter((p) => p.plan === plan);
  if (status) profiles = profiles.filter((p) => p.status === status);
  if (search) {
    const q = search.toLowerCase();
    profiles = profiles.filter(
      (p) => p.email.toLowerCase().includes(q) || p.fullName.toLowerCase().includes(q)
    );
  }
  const total = profiles.length;
  return {
    ok: true,
    data: {
      profiles: profiles.slice(offset, offset + limit),
      total,
      limit,
      offset,
      usedPaginatedRpc: false,
    },
  };
}

export async function fetchAdminAuditLogs(
  adminUser: UserProfile,
  limit = 80,
  adapters?: AuthStorageAdapters
): Promise<AdminAuditLogEntry[]> {
  if (adminUser.role !== 'admin') return [];
  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode !== 'supabase') return [];

  const supabase = getSupabaseClient();
  if (!supabase) return [];

  try {
    const res = await supabase
      .from('admin_audit_logs')
      .select('id, admin_id, admin_email, action, target_type, target_id, metadata, created_at')
      .order('created_at', { ascending: false })
      .limit(Math.max(1, Math.min(200, Math.floor(limit))));
    if (res.error || !Array.isArray(res.data)) return [];
    return res.data.map((r) => mapSupabaseAuditLogRow(r as Record<string, unknown>));
  } catch {
    return [];
  }
}

export async function fetchAdminDashboardData(
  adminUser: UserProfile,
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<AdminDashboardBundle>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Truy cập bị từ chối: yêu cầu quyền Quản trị viên.' };
  }

  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };

    try {
      const [profilesPageRes, keysRes, annRes, logsRes, auditLogs] = await Promise.all([
        fetchAdminProfilesPage(adminUser, { limit: 100, offset: 0 }, adapters),
        supabase
          .from('license_keys')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(200),
        fetchActiveAnnouncement(adapters),
        supabase
          .from('usage_logs')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(50),
        fetchAdminAuditLogs(adminUser, 80, adapters),
      ]);

      const profiles = profilesPageRes.ok && profilesPageRes.data ? profilesPageRes.data.profiles : [];
      const totalProfiles =
        profilesPageRes.ok && profilesPageRes.data ? profilesPageRes.data.total : profiles.length;
      const usedPaginatedRpc =
        profilesPageRes.ok && profilesPageRes.data
          ? profilesPageRes.data.usedPaginatedRpc
          : false;
      const licenseKeys = Array.isArray(keysRes.data)
        ? keysRes.data.map((r) => mapSupabaseLicenseRow(r as Record<string, unknown>))
        : [];
      const usageLogs = Array.isArray(logsRes.data)
        ? logsRes.data.map((r) => mapSupabaseUsageRow(r as Record<string, unknown>))
        : [];

      return {
        ok: true,
        data: {
          profiles,
          totalProfiles,
          usedPaginatedRpc,
          licenseKeys,
          announcement: annRes,
          usageLogs,
          auditLogs,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Không thể tải dữ liệu Quản trị viên.',
      };
    }
  }

  // Local Mode
  const { local } = getStorages(adapters);
  const profiles = readLocalAccounts(local)
    .map(mapLocalAccountToProfile)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const licenseKeys = readLocalLicenseKeys(local).sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
  const announcement = readLocalAnnouncement(local);
  const usageLogs = readLocalUsageLogs(local).slice(0, 50);

  return {
    ok: true,
    data: {
      profiles,
      totalProfiles: profiles.length,
      usedPaginatedRpc: false,
      licenseKeys,
      announcement,
      usageLogs,
      auditLogs: [],
    },
  };
}

/**
 * Best-effort append to `public.admin_audit_logs` via RPC.
 * Silently no-ops if the hardening migration has not been applied yet so it never blocks admin actions.
 */
function recordAdminAuditLogBestEffort(
  action: string,
  targetType: string,
  targetId: string | null,
  metadata: Record<string, unknown> = {}
): void {
  try {
    const supabase = getSupabaseClient();
    if (!supabase) return;
    void supabase
      .rpc('record_admin_audit_log', {
        p_action: action,
        p_target_type: targetType,
        p_target_id: targetId,
        p_metadata: metadata,
      })
      .then(() => undefined, () => undefined);
  } catch {
    // Non-blocking audit hook
  }
}

export async function adminExtendUserPlan(
  adminUser: UserProfile,
  targetUser: UserProfile,
  addDays: number,
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<UserProfile>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Yêu cầu quyền Quản trị viên.' };
  }
  const safeDays = Math.max(1, Math.min(LIFETIME_DURATION_DAYS, Math.floor(addDays)));
  const isLifetimeGrant = safeDays >= LIFETIME_DURATION_DAYS;
  const nextExpiresAt = computeExtendedExpiryIso(targetUser.expiresAt, safeDays);
  const nextPlan: AccountPlan = targetUser.plan === 'agency' ? 'agency' : 'pro';

  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };
    const { data, error } = await supabase
      .from('profiles')
      .update({
        plan: nextPlan,
        expires_at: nextExpiresAt,
        updated_at: new Date().toISOString(),
      })
      .eq('id', targetUser.id)
      .select('id, email, full_name, role, plan, expires_at, status, active_session_token, created_at')
      .maybeSingle();
    if (error || !data) {
      return { ok: false, error: error?.message || 'Không thể gia hạn tài khoản.' };
    }
    recordAdminAuditLogBestEffort('extend_user_plan', 'profile', targetUser.id, {
      targetEmail: targetUser.email,
      addDays: safeDays,
      nextPlan,
      nextExpiresAt,
    });
    return {
      ok: true,
      data: mapSupabaseProfileRow(data as Record<string, unknown>),
      message: isLifetimeGrant
        ? `Đã cấp gói ${nextPlan.toUpperCase()} Vĩnh viễn cho ${targetUser.email}.`
        : `Đã cộng +${safeDays} ngày (${nextPlan.toUpperCase()}) cho ${targetUser.email}.`,
    };
  }

  const { local } = getStorages(adapters);
  const accounts = readLocalAccounts(local);
  const idx = accounts.findIndex((a) => a.id === targetUser.id);
  if (idx === -1) return { ok: false, error: 'Không tìm thấy tài khoản khách hàng.' };

  const updated = [...accounts];
  updated[idx] = {
    ...updated[idx],
    plan: nextPlan,
    expiresAt: nextExpiresAt,
  };
  writeLocalAccounts(local, updated);
  return {
    ok: true,
    data: mapLocalAccountToProfile(updated[idx]),
    message: isLifetimeGrant
      ? `Đã cấp gói ${nextPlan.toUpperCase()} Vĩnh viễn cho ${targetUser.email}.`
      : `Đã cộng +${safeDays} ngày (${nextPlan.toUpperCase()}) cho ${targetUser.email}.`,
  };
}

export async function adminChangeUserPlan(
  adminUser: UserProfile,
  targetUserId: string,
  nextPlan: AccountPlan,
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<UserProfile>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Yêu cầu quyền Quản trị viên.' };
  }

  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };
    const { data, error } = await supabase
      .from('profiles')
      .update({
        plan: nextPlan,
        updated_at: new Date().toISOString(),
      })
      .eq('id', targetUserId)
      .select('id, email, full_name, role, plan, expires_at, status, active_session_token, created_at')
      .maybeSingle();
    if (error || !data) {
      return { ok: false, error: error?.message || 'Không thể đổi gói cho tài khoản.' };
    }
    recordAdminAuditLogBestEffort('change_user_plan', 'profile', targetUserId, { nextPlan });
    return {
      ok: true,
      data: mapSupabaseProfileRow(data as Record<string, unknown>),
      message: `Đã chuyển gói sang ${nextPlan.toUpperCase()}.`,
    };
  }

  const { local } = getStorages(adapters);
  const accounts = readLocalAccounts(local);
  const idx = accounts.findIndex((a) => a.id === targetUserId);
  if (idx === -1) return { ok: false, error: 'Không tìm thấy tài khoản.' };

  const updated = [...accounts];
  updated[idx] = { ...updated[idx], plan: nextPlan };
  writeLocalAccounts(local, updated);
  return {
    ok: true,
    data: mapLocalAccountToProfile(updated[idx]),
    message: `Đã chuyển gói của ${updated[idx].email} sang ${nextPlan.toUpperCase()}.`,
  };
}

export async function adminToggleUserLock(
  adminUser: UserProfile,
  targetUserId: string,
  nextStatus: AccountStatus,
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<UserProfile>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Yêu cầu quyền Quản trị viên.' };
  }
  if (targetUserId === adminUser.id && nextStatus === 'locked') {
    return { ok: false, error: 'Không thể tự khóa tài khoản Quản trị viên đang đăng nhập.' };
  }

  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };
    const { data, error } = await supabase
      .from('profiles')
      .update({
        status: nextStatus,
        updated_at: new Date().toISOString(),
      })
      .eq('id', targetUserId)
      .select('id, email, full_name, role, plan, expires_at, status, active_session_token, created_at')
      .maybeSingle();
    if (error || !data) {
      return { ok: false, error: error?.message || 'Không thể cập nhật trạng thái tài khoản.' };
    }
    recordAdminAuditLogBestEffort('toggle_user_lock', 'profile', targetUserId, { nextStatus });
    return {
      ok: true,
      data: mapSupabaseProfileRow(data as Record<string, unknown>),
      message: nextStatus === 'locked' ? 'Đã khóa tài khoản.' : 'Đã mở khóa tài khoản.',
    };
  }

  const { local } = getStorages(adapters);
  const accounts = readLocalAccounts(local);
  const idx = accounts.findIndex((a) => a.id === targetUserId);
  if (idx === -1) return { ok: false, error: 'Không tìm thấy tài khoản.' };

  const updated = [...accounts];
  updated[idx] = { ...updated[idx], status: nextStatus };
  writeLocalAccounts(local, updated);
  return {
    ok: true,
    data: mapLocalAccountToProfile(updated[idx]),
    message:
      nextStatus === 'locked'
        ? `Đã khóa tài khoản ${updated[idx].email}.`
        : `Đã mở khóa tài khoản ${updated[idx].email}.`,
  };
}

export async function adminForceLogoutUser(
  adminUser: UserProfile,
  targetUserId: string,
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<UserProfile>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Yêu cầu quyền Quản trị viên.' };
  }
  const forcedToken = `forced_logout_${generateSessionTokenUuid()}`;

  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };
    const { data, error } = await supabase
      .from('profiles')
      .update({
        active_session_token: forcedToken,
        updated_at: new Date().toISOString(),
      })
      .eq('id', targetUserId)
      .select('id, email, full_name, role, plan, expires_at, status, active_session_token, created_at')
      .maybeSingle();
    if (error || !data) {
      return { ok: false, error: error?.message || 'Không thể ép đăng xuất tài khoản.' };
    }
    recordAdminAuditLogBestEffort('force_logout_user', 'profile', targetUserId);
    return {
      ok: true,
      data: mapSupabaseProfileRow(data as Record<string, unknown>),
      message: 'Đã đổi mã phiên — thiết bị đang dùng sẽ bị đăng xuất ngay.',
    };
  }

  const { local } = getStorages(adapters);
  const accounts = readLocalAccounts(local);
  const idx = accounts.findIndex((a) => a.id === targetUserId);
  if (idx === -1) return { ok: false, error: 'Không tìm thấy tài khoản.' };

  const updated = [...accounts];
  updated[idx] = { ...updated[idx], activeSessionToken: forcedToken };
  writeLocalAccounts(local, updated);
  return {
    ok: true,
    data: mapLocalAccountToProfile(updated[idx]),
    message: `Đã ép đăng xuất ${updated[idx].email} thành công.`,
  };
}

export async function adminGenerateLicenseKeys(
  adminUser: UserProfile,
  params: {
    plan: LicensePlanType;
    durationDays: number;
    quantity: number;
    note: string;
  },
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<LicenseKeyRecord[]>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Yêu cầu quyền Quản trị viên.' };
  }
  const safeQuantity = Math.max(1, Math.min(50, Math.floor(params.quantity || 1)));
  const safeDays = Math.max(1, Math.min(LIFETIME_DURATION_DAYS, Math.floor(params.durationDays || 30)));
  const isLifetimeKey = safeDays >= LIFETIME_DURATION_DAYS;
  const cleanNote = (params.note || '').trim().slice(0, 120);
  const cleanPlan: LicensePlanType = params.plan === 'agency' ? 'agency' : 'pro';

  const existingCodes = new Set<string>();
  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  const { local } = getStorages(adapters);

  if (mode === 'local') {
    for (const k of readLocalLicenseKeys(local)) {
      existingCodes.add(k.code);
    }
  }

  const nowIso = new Date().toISOString();
  const generated: LicenseKeyRecord[] = [];
  let guard = 0;
  while (generated.length < safeQuantity && guard < safeQuantity * 10) {
    guard++;
    const code = generateLicenseCode(cleanPlan, safeDays);
    if (existingCodes.has(code)) continue;
    existingCodes.add(code);
    generated.push({
      id: `lic_${Date.now()}_${generateRandomHex(4)}_${generated.length}`,
      code,
      plan: cleanPlan,
      durationDays: safeDays,
      note: cleanNote,
      isUsed: false,
      usedByUserId: null,
      usedByEmail: null,
      usedAt: null,
      createdAt: nowIso,
      createdBy: adminUser.email,
    });
  }

  const durationText = isLifetimeKey ? 'Vĩnh viễn' : `${safeDays} ngày`;

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };
    const rowsToInsert = generated.map((g) => ({
      code: g.code,
      plan: g.plan,
      duration_days: g.durationDays,
      note: g.note,
      is_used: false,
      created_by: adminUser.email,
    }));
    const { data, error } = await supabase
      .from('license_keys')
      .insert(rowsToInsert)
      .select('*');
    if (error || !Array.isArray(data)) {
      return { ok: false, error: error?.message || 'Không thể lưu mã kích hoạt lên Supabase.' };
    }
    const saved = data.map((r) => mapSupabaseLicenseRow(r as Record<string, unknown>));
    recordAdminAuditLogBestEffort('generate_license_keys', 'license_keys', null, {
      plan: cleanPlan,
      durationDays: safeDays,
      quantity: saved.length,
    });
    return {
      ok: true,
      data: saved,
      message: `Đã tạo thành công ${saved.length} mã kích hoạt ${cleanPlan.toUpperCase()} (${durationText}).`,
    };
  }

  const currentKeys = readLocalLicenseKeys(local);
  writeLocalLicenseKeys(local, [...generated, ...currentKeys]);
  return {
    ok: true,
    data: generated,
    message: `Đã tạo thành công ${generated.length} mã kích hoạt ${cleanPlan.toUpperCase()} (${durationText}).`,
  };
}

export async function adminDeleteUnusedLicenseKey(
  adminUser: UserProfile,
  keyId: string,
  adapters?: AuthStorageAdapters
): Promise<AdminActionResult<null>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Yêu cầu quyền Quản trị viên.' };
  }

  const mode = adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được Supabase.' };
    const { error } = await supabase
      .from('license_keys')
      .delete()
      .eq('id', keyId)
      .eq('is_used', false);
    if (error) {
      return { ok: false, error: error.message || 'Không thể xóa mã kích hoạt.' };
    }
    recordAdminAuditLogBestEffort('delete_license_key', 'license_keys', keyId);
    return { ok: true, data: null, message: 'Đã xóa mã kích hoạt chưa sử dụng.' };
  }

  const { local } = getStorages(adapters);
  const keys = readLocalLicenseKeys(local);
  const target = keys.find((k) => k.id === keyId);
  if (!target) return { ok: false, error: 'Không tìm thấy mã kích hoạt.' };
  if (target.isUsed) {
    return { ok: false, error: 'Không thể xóa mã đã được sử dụng (giữ lại để đối soát).' };
  }
  writeLocalLicenseKeys(
    local,
    keys.filter((k) => k.id !== keyId)
  );
  return { ok: true, data: null, message: `Đã xóa mã ${target.code}.` };
}
