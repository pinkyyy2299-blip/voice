import type { ApiKeyState, KeyPoolStatus, UsageLogEntry, UserProfile } from '../types';
import { buildApiKeysBackupJson, maskApiKey } from '../utils/apiKeyManager';
import { loadAccountVault } from './accountSyncService';
import { readLocalAccounts } from './authService';
import { LOCAL_USAGE_LOGS_STORAGE_KEY } from './commercialService';
import { getSupabaseClient } from './supabaseClient';

export const ADMIN_DETAILS_VND_PER_USD = 25_500;
export const ADMIN_DETAILS_DEMUCS_RATE_USD_PER_SEC = 0.000225;

export interface AdminUserProfileDetail {
  id: string;
  email: string;
  fullName: string;
  role: 'admin' | 'user';
  plan: 'free' | 'pro' | 'agency';
  status: 'active' | 'locked';
  expiresAt: string | null;
  createdAt: string;
  lastActiveAt: string | null;
  zeroConfigTrialUsed: number;
  zeroConfigFollowupCalls: number;
}

export interface AdminUserRecentActivity {
  id: string;
  action: string;
  videoDurationSec: number;
  details: string;
  createdAt: string;
}

export interface AdminUserUsageDetail {
  exportVideoCount: number;
  analyzeVideoCount: number;
  translateScriptCount: number;
  generateTtsCount: number;
  totalAiRuns: number;
  totalActions: number;
  totalVideoDurationSec: number;
  recentActivities: AdminUserRecentActivity[];
}

export interface AdminUserDemucsDetail {
  runs7d: number;
  runs30d: number;
  runsAll: number;
  totalAudioDurationSec: number;
  estimatedGpuSec: number;
  rateUsdPerSec: number;
  vndPerUsd: number;
  estimatedCostUsd: number;
  estimatedCostVnd: number;
}

export interface AdminUserVaultKeyRecord {
  id: string;
  label: string;
  key: string;
  maskedKey: string;
  status: KeyPoolStatus;
  addedAt: string;
  lastError?: string;
}

export interface AdminUserVaultDetail {
  vaultFormat: 'v2' | 'v1_legacy' | 'empty';
  encryptedAtRest: true;
  updatedAt: string | null;
  activeKeyId: string | null;
  autoRotateOn429: boolean;
  keys: AdminUserVaultKeyRecord[];
  decryptWarning?: string;
}

export interface AdminUserDetailsData {
  ok: true;
  mode: 'supabase' | 'local';
  fetchedAtIso: string;
  profile: AdminUserProfileDetail;
  usage: AdminUserUsageDetail;
  demucs: AdminUserDemucsDetail;
  vault: AdminUserVaultDetail;
}

export type FetchAdminUserDetailsResult =
  | { ok: true; data: AdminUserDetailsData }
  | { ok: false; status: number; code?: string; error: string };

function slugifyEmailForFilename(email: string): string {
  const clean = (email || 'account')
    .trim()
    .toLowerCase()
    .replace(/@/g, '-at-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return clean || 'account';
}

function formatYyyymmdd(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/**
 * Generates standardized backup filename: `khmer-keys-<email-slug>-YYYYMMDD.json`.
 */
export function buildAdminUserKeysBackupFilename(email: string, now: Date = new Date()): string {
  return `khmer-keys-${slugifyEmailForFilename(email)}-${formatYyyymmdd(now)}.json`;
}

/**
 * Generates standardized audit report filename: `khmer-user-report-<email-slug>-YYYYMMDD.json`.
 */
export function buildAdminUserAuditReportFilename(email: string, now: Date = new Date()): string {
  return `khmer-user-report-${slugifyEmailForFilename(email)}-${formatYyyymmdd(now)}.json`;
}

/**
 * Builds a JSON backup string 100% compatible with `buildApiKeysBackupJson` / `ApiKeyManagerModal` restore.
 */
export function buildAdminUserKeysBackupJson(details: AdminUserDetailsData): string {
  const apiKeyState: ApiKeyState = {
    keys: details.vault.keys.map((item) => ({
      id: item.id,
      label: item.label,
      key: item.key,
      status: item.status,
      addedAt: item.addedAt || new Date().toISOString(),
      ...(item.lastError ? { lastError: item.lastError } : {}),
    })),
    activeKeyId: details.vault.activeKeyId || details.vault.keys[0]?.id || 'system',
    autoRotateOn429: details.vault.autoRotateOn429,
    systemKeyMeta: { status: 'ready' },
  };
  return buildApiKeysBackupJson(apiKeyState);
}

/**
 * Builds a comprehensive Admin audit report JSON summarizing videos exported, AI costs, and API keys.
 */
export function buildAdminUserAuditReportJson(
  details: AdminUserDetailsData,
  options: { includeRawKeys: boolean }
): string {
  const includeRaw = Boolean(options.includeRawKeys);
  const report = {
    reportVersion: 1,
    exportedAt: new Date().toISOString(),
    sourceMode: details.mode,
    includeRawKeys: includeRaw,
    profile: {
      id: details.profile.id,
      email: details.profile.email,
      fullName: details.profile.fullName,
      role: details.profile.role,
      plan: details.profile.plan,
      status: details.profile.status,
      expiresAt: details.profile.expiresAt,
      createdAt: details.profile.createdAt,
      lastActiveAt: details.profile.lastActiveAt,
      zeroConfigTrialUsed: details.profile.zeroConfigTrialUsed,
      zeroConfigFollowupCalls: details.profile.zeroConfigFollowupCalls,
    },
    usage: {
      exportVideoCount: details.usage.exportVideoCount,
      analyzeVideoCount: details.usage.analyzeVideoCount,
      translateScriptCount: details.usage.translateScriptCount,
      generateTtsCount: details.usage.generateTtsCount,
      totalAiRuns: details.usage.totalAiRuns,
      totalActions: details.usage.totalActions,
      totalVideoDurationSec: details.usage.totalVideoDurationSec,
      recentActivities: details.usage.recentActivities,
    },
    aiCosts: {
      demucs: details.demucs,
      byokServerCostUsd: 0,
      note: 'Các lượt sử dụng API Key Google AI Studio cá nhân (BYOK) có chi phí máy chủ = $0.',
    },
    apiKeyVault: {
      vaultFormat: details.vault.vaultFormat,
      encryptedAtRest: details.vault.encryptedAtRest,
      updatedAt: details.vault.updatedAt,
      totalKeys: details.vault.keys.length,
      autoRotateOn429: details.vault.autoRotateOn429,
      keys: details.vault.keys.map((k) => ({
        id: k.id,
        label: k.label,
        maskedKey: k.maskedKey,
        ...(includeRaw ? { key: k.key } : {}),
        status: k.status,
        addedAt: k.addedAt,
        ...(k.lastError ? { lastError: k.lastError } : {}),
      })),
    },
  };
  return JSON.stringify(report, null, 2);
}

function readLocalUsageLogsForUser(
  targetUserId: string,
  fallbackLogs?: UsageLogEntry[]
): UsageLogEntry[] {
  if (Array.isArray(fallbackLogs)) {
    return fallbackLogs.filter((l) => l.userId === targetUserId);
  }
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(LOCAL_USAGE_LOGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as UsageLogEntry[]).filter(
      (entry) => entry && entry.userId === targetUserId
    );
  } catch {
    return [];
  }
}

/**
 * Fetches full Admin-only details for a specific customer account:
 * - Supabase Mode: calls `GET /api/admin/user-details?userId=...` with Admin Bearer JWT.
 * - Local Demo Mode: reads encrypted local vault (`loadAccountVault`) + local usage logs directly.
 */
export async function fetchAdminUserDetails(
  adminUser: UserProfile,
  targetUserId: string,
  options?: {
    targetProfileHint?: UserProfile;
    localUsageLogs?: UsageLogEntry[];
  }
): Promise<FetchAdminUserDetailsResult> {
  if (adminUser.role !== 'admin') {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Chỉ tài khoản Quản trị viên (Admin) mới được xem chi tiết tài khoản.',
    };
  }

  const cleanUserId = targetUserId.trim();
  if (!cleanUserId) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_USER_ID',
      error: 'Thiếu mã tài khoản cần tra cứu.',
    };
  }

  if (adminUser.authMode === 'supabase') {
    const client = getSupabaseClient();
    if (!client) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Không tìm thấy phiên Supabase đang hoạt động.',
      };
    }

    const { data: sessionData, error: sessionErr } = await client.auth.getSession();
    const accessToken = sessionData?.session?.access_token?.trim() || '';
    if (sessionErr || !accessToken) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Phiên đăng nhập Quản trị viên đã hết hạn. Vui lòng đăng nhập lại.',
      };
    }

    try {
      const res = await fetch(
        `/api/admin/user-details?userId=${encodeURIComponent(cleanUserId)}`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          cache: 'no-store',
        }
      );

      const payload = (await res.json().catch(() => null)) as
        | AdminUserDetailsData
        | { ok?: false; code?: string; error?: string }
        | null;

      if (!res.ok || !payload || payload.ok !== true) {
        const errObj = payload as { code?: string; error?: string } | null;
        return {
          ok: false,
          status: res.status,
          code: errObj?.code,
          error:
            errObj?.error ||
            (res.status === 401 || res.status === 403
              ? 'Không có quyền xem chi tiết tài khoản này.'
              : `Không thể tải chi tiết tài khoản (HTTP ${res.status}).`),
        };
      }

      return { ok: true, data: payload };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error:
          err instanceof Error
            ? err.message
            : 'Lỗi kết nối máy chủ khi tải chi tiết tài khoản.',
      };
    }
  }

  // Local Demo Mode: inspect encrypted local vault & local usage logs directly
  const storage = typeof window !== 'undefined' ? window.localStorage : null;
  const localAccounts = readLocalAccounts(storage);
  const matchedLocal = localAccounts.find((a) => a.id === cleanUserId);
  const hint = options?.targetProfileHint;

  if (!matchedLocal && !hint) {
    return {
      ok: false,
      status: 404,
      code: 'USER_NOT_FOUND',
      error: 'Không tìm thấy tài khoản cục bộ tương ứng.',
    };
  }

  const loadedVault = await loadAccountVault(cleanUserId);
  const vaultKeys: AdminUserVaultKeyRecord[] = loadedVault.apiKeyState.keys.map((k) => ({
    id: k.id,
    label: k.label,
    key: k.key,
    maskedKey: maskApiKey(k.key),
    status: k.status,
    addedAt: k.addedAt,
    ...(k.lastError ? { lastError: k.lastError } : {}),
  }));

  const userLogs = readLocalUsageLogsForUser(cleanUserId, options?.localUsageLogs);
  let exportVideoCount = 0;
  let analyzeVideoCount = 0;
  let translateScriptCount = 0;
  let generateTtsCount = 0;
  let totalVideoDurationSec = 0;

  for (const log of userLogs) {
    if (log.action === 'export_video') exportVideoCount += 1;
    else if (log.action === 'analyze_video') analyzeVideoCount += 1;
    else if (log.action === 'translate_script') translateScriptCount += 1;
    else if (log.action === 'generate_tts') generateTtsCount += 1;
    if (typeof log.videoDurationSec === 'number' && Number.isFinite(log.videoDurationSec)) {
      totalVideoDurationSec += Math.max(0, log.videoDurationSec);
    }
  }

  const profile: AdminUserProfileDetail = {
    id: matchedLocal?.id ?? hint!.id,
    email: matchedLocal?.email ?? hint!.email,
    fullName: matchedLocal?.fullName ?? hint!.fullName,
    role: matchedLocal?.role ?? hint!.role,
    plan: matchedLocal?.plan ?? hint!.plan,
    status: matchedLocal?.status ?? hint!.status,
    expiresAt: matchedLocal?.expiresAt ?? hint!.expiresAt ?? null,
    createdAt: matchedLocal?.createdAt ?? hint!.createdAt,
    lastActiveAt: userLogs[0]?.createdAt ?? null,
    zeroConfigTrialUsed: 0,
    zeroConfigFollowupCalls: 0,
  };

  return {
    ok: true,
    data: {
      ok: true,
      mode: 'local',
      fetchedAtIso: new Date().toISOString(),
      profile,
      usage: {
        exportVideoCount,
        analyzeVideoCount,
        translateScriptCount,
        generateTtsCount,
        totalAiRuns: analyzeVideoCount + translateScriptCount + generateTtsCount,
        totalActions: userLogs.length,
        totalVideoDurationSec: Math.round(totalVideoDurationSec * 10) / 10,
        recentActivities: userLogs.slice(0, 20).map((entry) => ({
          id: entry.id,
          action: entry.action,
          videoDurationSec:
            typeof entry.videoDurationSec === 'number' ? entry.videoDurationSec : 0,
          details: entry.detail || '',
          createdAt: entry.createdAt,
        })),
      },
      demucs: {
        runs7d: 0,
        runs30d: 0,
        runsAll: 0,
        totalAudioDurationSec: 0,
        estimatedGpuSec: 0,
        rateUsdPerSec: ADMIN_DETAILS_DEMUCS_RATE_USD_PER_SEC,
        vndPerUsd: ADMIN_DETAILS_VND_PER_USD,
        estimatedCostUsd: 0,
        estimatedCostVnd: 0,
      },
      vault: {
        vaultFormat: vaultKeys.length > 0 ? 'v1_legacy' : 'empty',
        encryptedAtRest: true,
        updatedAt: loadedVault.syncedAtIso ?? null,
        activeKeyId: loadedVault.apiKeyState.activeKeyId,
        autoRotateOn429: loadedVault.apiKeyState.autoRotateOn429,
        keys: vaultKeys,
      },
    },
  };
}
