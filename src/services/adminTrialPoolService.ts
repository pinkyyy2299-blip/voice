/**
 * Admin client service for managing the Shared 3-Day Trial API Key Pool (`/api/admin-trial-pool`).
 * Plaintext keys are NEVER returned by the server — only masked previews & counts.
 */

import type { UserProfile } from '../types';
import { getSupabaseClient } from './supabaseClient';
import { getStoredSessionToken } from './commercialService';

export type AdminTrialPoolSource = 'admin_vault' | 'system_pool';

export interface AdminTrialPoolCandidate {
  id: string;
  email: string;
  fullName: string;
  vaultKeyCount: number;
}

export interface AdminTrialPoolMaskedKey {
  label: string;
  maskedKey: string;
}

export interface AdminTrialPoolConfigDto {
  enabled: boolean;
  source: AdminTrialPoolSource;
  adminUserId: string | null;
  hasEncryptedSystemKeys: boolean;
  systemPoolKeyCount: number;
  maxVideosPerDay: number;
  maxFollowupCallsPerDay: number;
  maxVideoDurationSec: number;
  maxDemucsPerDay: number;
  guideVideoUrl?: string | null;
}

export interface AdminTrialPoolResponse {
  config: AdminTrialPoolConfigDto;
  admins: AdminTrialPoolCandidate[];
  activeSourceResolved: 'system_pool' | 'admin_vault' | 'env_fallback' | 'none';
  activeSourceKeyCount: number;
  envFallbackKeyCount: number;
  systemPoolMaskedKeys: AdminTrialPoolMaskedKey[];
  hasVaultMasterSecret: boolean;
  mode: 'supabase' | 'local';
  savedMeta?: {
    keysImported?: number;
    invalidLinesIgnored?: number;
    duplicateKeysIgnored?: number;
    clearedSystemKeys?: boolean;
  };
}

export interface AdminTrialPoolSavePayload {
  enabled: boolean;
  source: AdminTrialPoolSource;
  adminUserId: string | null;
  maxVideosPerDay: number;
  maxFollowupCallsPerDay: number;
  maxVideoDurationSec: number;
  maxDemucsPerDay: number;
  guideVideoUrl?: string | null;
  rawSystemKeys?: string;
  clearSystemKeys?: boolean;
}

export type AdminPoolProbeQuotaType =
  | 'ok'
  | 'rpm_429'
  | 'rpd_429'
  | 'limit_zero'
  | 'invalid'
  | 'error';

export interface AdminTrialPoolProbeModelStatus {
  model: string;
  httpStatus: number;
  quotaType: AdminPoolProbeQuotaType;
  shortReason: string;
}

export interface AdminTrialPoolProbeItem {
  maskedKey: string;
  label: string;
  httpStatus: number;
  quotaType: AdminPoolProbeQuotaType;
  shortReason: string;
  modelUsed?: string;
  fallbackModelResult?: AdminTrialPoolProbeModelStatus;
  ttsModelResult?: AdminTrialPoolProbeModelStatus;
}

export interface AdminTrialPoolProbeResponse {
  ok: true;
  action: 'probe';
  model: string;
  modelsProbed?: string[];
  workingByModel?: Record<string, number>;
  ttsSummary?: Record<AdminPoolProbeQuotaType, number>;
  probedAt: string;
  enabled: boolean;
  activeSourceResolved: 'system_pool' | 'admin_vault' | 'env_fallback' | 'none';
  totalPoolKeys: number;
  probedCount: number;
  summary: Record<AdminPoolProbeQuotaType, number>;
  results: AdminTrialPoolProbeItem[];
}

export interface AdminTrialPoolResetCooldownsResponse {
  ok: true;
  action: 'reset-cooldowns';
  cleared: boolean;
  availableKeyCount: number;
  readyKeyCount: number;
}

async function buildAdminHeaders(adminUser: UserProfile): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  const supabase = getSupabaseClient();
  if (supabase) {
    try {
      const { data } = await supabase.auth.getSession();
      const token = data?.session?.access_token?.trim();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Server will return 401 cleanly
    }
    try {
      const sessionToken = getStoredSessionToken()?.trim();
      if (sessionToken) {
        headers['x-session-token'] = sessionToken;
      }
    } catch {
      // Ignore storage access errors
    }
  } else if (adminUser.role === 'admin') {
    headers['x-local-admin-demo'] = '1';
  }
  return headers;
}

export async function fetchAdminTrialPoolConfig(
  adminUser: UserProfile
): Promise<{ ok: boolean; data?: AdminTrialPoolResponse; error?: string }> {
  try {
    const headers = await buildAdminHeaders(adminUser);
    const res = await fetch('/api/admin-trial-pool', {
      method: 'GET',
      headers,
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => null)) as
      | (AdminTrialPoolResponse & { ok?: boolean; error?: string })
      | null;
    if (!res.ok || !json?.ok || !json.config) {
      return {
        ok: false,
        error: json?.error || `Không thể tải cấu hình Kho API dùng thử (HTTP ${res.status}).`,
      };
    }
    return { ok: true, data: json };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : 'Lỗi kết nối máy chủ khi tải Kho API dùng thử.',
    };
  }
}

export async function saveAdminTrialPoolConfig(
  adminUser: UserProfile,
  payload: AdminTrialPoolSavePayload
): Promise<{ ok: boolean; data?: AdminTrialPoolResponse; error?: string }> {
  try {
    const headers = await buildAdminHeaders(adminUser);
    headers['Content-Type'] = 'application/json';
    const res = await fetch('/api/admin-trial-pool', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => null)) as
      | (AdminTrialPoolResponse & { ok?: boolean; error?: string })
      | null;
    if (!res.ok || !json?.ok || !json.config) {
      return {
        ok: false,
        error: json?.error || `Lưu cấu hình Kho API dùng thử thất bại (HTTP ${res.status}).`,
      };
    }
    return { ok: true, data: json };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : 'Lỗi kết nối máy chủ khi lưu Kho API dùng thử.',
    };
  }
}

export async function probeAdminTrialPoolKeys(
  adminUser: UserProfile
): Promise<{ ok: boolean; data?: AdminTrialPoolProbeResponse; error?: string }> {
  try {
    const headers = await buildAdminHeaders(adminUser);
    headers['Content-Type'] = 'application/json';
    const res = await fetch('/api/admin-trial-pool', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'probe' }),
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => null)) as
      | (AdminTrialPoolProbeResponse & { error?: string })
      | null;
    if (!res.ok || !json?.ok || !Array.isArray(json.results)) {
      return {
        ok: false,
        error: json?.error || `Chẩn đoán Kho API dùng thử thất bại (HTTP ${res.status}).`,
      };
    }
    return { ok: true, data: json };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Lỗi kết nối máy chủ khi chẩn đoán Kho API dùng thử.',
    };
  }
}

export async function resetAdminTrialPoolCooldowns(
  adminUser: UserProfile
): Promise<{ ok: boolean; data?: AdminTrialPoolResetCooldownsResponse; error?: string }> {
  try {
    const headers = await buildAdminHeaders(adminUser);
    headers['Content-Type'] = 'application/json';
    const res = await fetch('/api/admin-trial-pool', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'reset-cooldowns' }),
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => null)) as
      | (AdminTrialPoolResetCooldownsResponse & { error?: string })
      | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        error: json?.error || `Reset Cooldown Kho API thất bại (HTTP ${res.status}).`,
      };
    }
    return { ok: true, data: json };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Lỗi kết nối máy chủ khi xóa Cooldown Kho API dùng thử.',
    };
  }
}
