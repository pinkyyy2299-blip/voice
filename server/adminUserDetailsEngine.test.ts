import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
  aggregateAdminUserDemucsUsage,
  aggregateAdminUserUsageLogs,
  estimateDemucsGpuSecForAudio,
  handleAdminUserDetailsRequest,
  isValidAdminTargetUserId,
} from './adminUserDetailsEngine.ts';
import { encryptServerVaultPayload } from './vaultEngine.ts';
import { encryptVaultPayload } from '../src/utils/authCrypto.ts';

const MASTER_SECRET = 'test-vault-master-secret-for-admin-details-1234567890';
const SERVICE_KEY = 'sb_secret_super_private_service_role_key_xyz987';
const ANON_KEY = 'sb_publishable_demo_anon_key_123456';
const SUPA_URL = 'https://demo-project.supabase.co';

const TARGET_UID = '11111111-2222-4333-8444-555555555555';
const ADMIN_UID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const USER_UID = '99999999-8888-4777-8666-555555555555';
const LOCKED_ADMIN_UID = '77777777-6666-4555-8444-333333333333';

const BASE_ENV: Record<string, string> = {
  VITE_SUPABASE_URL: SUPA_URL,
  VITE_SUPABASE_ANON_KEY: ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  VAULT_MASTER_SECRET: MASTER_SECRET,
};

const NOW_MS = Date.parse('2026-12-15T12:00:00.000Z');

test('adminUserDetailsEngine: pure helpers validate UUIDs, aggregate usage_logs, and compute Demucs T4 cost accurately', () => {
  assert.equal(isValidAdminTargetUserId(TARGET_UID, 'supabase'), true);
  assert.equal(isValidAdminTargetUserId('not-a-uuid', 'supabase'), false);
  assert.equal(isValidAdminTargetUserId('local_user_1', 'local'), true);
  assert.equal(isValidAdminTargetUserId('', 'local'), false);

  // GPU estimate: max(4, audioDurationSec * 0.18)
  assert.equal(estimateDemucsGpuSecForAudio(10), 4);
  assert.equal(estimateDemucsGpuSecForAudio(100), 18);

  const usage = aggregateAdminUserUsageLogs([
    { id: 'u1', action: 'export_video', video_duration_sec: 45, detail: 'Export 9:16', created_at: '2026-12-15T10:00:00Z' },
    { id: 'u2', action: 'export_video', video_duration_sec: 60.5, details: 'Export 16:9', created_at: '2026-12-15T09:00:00Z' },
    { id: 'u3', action: 'analyze_video', video_duration_sec: 45, detail: 'Analyze', created_at: '2026-12-15T08:00:00Z' },
    { id: 'u4', action: 'translate_script', video_duration_sec: 0, detail: 'Translate', created_at: '2026-12-15T07:00:00Z' },
    { id: 'u5', action: 'generate_tts', video_duration_sec: 0, detail: 'TTS', created_at: '2026-12-15T06:00:00Z' },
  ]);
  assert.equal(usage.exportVideoCount, 2);
  assert.equal(usage.analyzeVideoCount, 1);
  assert.equal(usage.translateScriptCount, 1);
  assert.equal(usage.generateTtsCount, 1);
  assert.equal(usage.totalAiRuns, 3);
  assert.equal(usage.totalActions, 5);
  assert.equal(usage.totalVideoDurationSec, 150.5);
  assert.equal(usage.recentActivities.length, 5);
  assert.equal(usage.recentActivities[0].details, 'Export 9:16');
  assert.equal(usage.recentActivities[1].details, 'Export 16:9');

  const demucs = aggregateAdminUserDemucsUsage(
    [
      // Within 7d: 100s -> 18s GPU
      { id: 'd1', created_at: '2026-12-14T12:00:00.000Z', audio_duration_sec: 100 },
      // Within 30d (not 7d): 10s -> 4s GPU (floor)
      { id: 'd2', created_at: '2026-12-01T12:00:00.000Z', audio_duration_sec: 10 },
      // Older than 30d: 50s -> 9s GPU
      { id: 'd3', created_at: '2026-10-01T12:00:00.000Z', audio_duration_sec: 50 },
    ],
    NOW_MS,
    25_500
  );
  assert.equal(demucs.runs7d, 1);
  assert.equal(demucs.runs30d, 2);
  assert.equal(demucs.runsAll, 3);
  assert.equal(demucs.totalAudioDurationSec, 160);
  assert.equal(demucs.estimatedGpuSec, 31); // 18 + 4 + 9
  assert.equal(demucs.estimatedCostUsd, 0.006975); // 31 * 0.000225
  assert.equal(demucs.estimatedCostVnd, Math.round(0.006975 * 25_500));
});

test('handleAdminUserDetailsRequest strictly enforces 401 unauth, 403 non-admin, 403 locked admin, and 400 invalid UUID', async () => {
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    if (url.endsWith('/auth/v1/user')) {
      const token = (headers.Authorization || '').replace(/^Bearer\s+/i, '');
      if (token === 'user-jwt') {
        return new Response(JSON.stringify({ id: USER_UID, email: 'user@studio.vn' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (token === 'locked-admin-jwt') {
        return new Response(JSON.stringify({ id: LOCKED_ADMIN_UID, email: 'locked@studio.vn' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (token === 'admin-jwt') {
        return new Response(JSON.stringify({ id: ADMIN_UID, email: 'admin@studio.vn' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ msg: 'Invalid JWT' }), { status: 401 });
    }
    if (url.includes('/rest/v1/profiles')) {
      if (url.includes(USER_UID)) {
        return new Response(JSON.stringify([{ role: 'user', status: 'active' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(LOCKED_ADMIN_UID)) {
        return new Response(JSON.stringify([{ role: 'admin', status: 'locked' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(ADMIN_UID)) {
        return new Response(JSON.stringify([{ role: 'admin', status: 'active' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  // 1. Unauthenticated -> 401 + no-store headers
  const unauth = await handleAdminUserDetailsRequest({
    headers: {},
    targetUserId: TARGET_UID,
    env: BASE_ENV,
    fetchImpl: mockFetch,
    nowMs: NOW_MS,
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.body.ok, false);
  assert.deepEqual(unauth.headers, ADMIN_USER_DETAILS_NO_CACHE_HEADERS);

  // 2. Non-admin -> 403
  const nonAdmin = await handleAdminUserDetailsRequest({
    headers: { authorization: 'Bearer user-jwt' },
    targetUserId: TARGET_UID,
    env: BASE_ENV,
    fetchImpl: mockFetch,
    nowMs: NOW_MS,
  });
  assert.equal(nonAdmin.status, 403);
  assert.equal(nonAdmin.body.ok, false);

  // 3. Locked admin -> 403
  const lockedAdmin = await handleAdminUserDetailsRequest({
    headers: { authorization: 'Bearer locked-admin-jwt' },
    targetUserId: TARGET_UID,
    env: BASE_ENV,
    fetchImpl: mockFetch,
    nowMs: NOW_MS,
  });
  assert.equal(lockedAdmin.status, 403);
  assert.equal(lockedAdmin.body.ok, false);

  // 4. Active admin with malformed UUID -> 400
  const badUuid = await handleAdminUserDetailsRequest({
    headers: { authorization: 'Bearer admin-jwt' },
    targetUserId: 'not-a-valid-uuid',
    env: BASE_ENV,
    fetchImpl: mockFetch,
    nowMs: NOW_MS,
  });
  assert.equal(badUuid.status, 400);
  assert.equal(badUuid.body.ok, false);
});

test('handleAdminUserDetailsRequest decrypts v2 (AES-256-GCM) and v1_legacy vaults for active Admin with no-store headers and zero secret leaks', async () => {
  const samplePlainState = {
    keys: [
      {
        id: 'k_1',
        label: 'Key Chính',
        key: 'AIzaSyDemoAdminViewKeyOne1234567890',
        status: 'ready',
        addedAt: '2026-12-10T08:00:00.000Z',
      },
      {
        id: 'k_2',
        label: 'Key Phụ',
        key: 'AIzaSyDemoAdminViewKeyTwo0987654321',
        status: 'cooldown',
        addedAt: '2026-12-11T08:00:00.000Z',
      },
    ],
    activeKeyId: 'k_1',
    autoRotateOn429: true,
    systemKeyMeta: { status: 'ready' },
  };

  const v2Encrypted = encryptServerVaultPayload(MASTER_SECRET, TARGET_UID, samplePlainState);
  const v1Encrypted = await encryptVaultPayload(TARGET_UID, samplePlainState);

  for (const vaultCase of [
    { label: 'v2', encrypted: v2Encrypted, expectedFormat: 'v2' as const },
    { label: 'v1_legacy', encrypted: v1Encrypted, expectedFormat: 'v1_legacy' as const },
  ]) {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers || {}) as Record<string, string>;

      if (url.endsWith('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: ADMIN_UID, email: 'admin@studio.vn' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/profiles') && url.includes(ADMIN_UID)) {
        return new Response(JSON.stringify([{ role: 'admin', status: 'active' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/profiles') && url.includes(TARGET_UID)) {
        // Verify service-role sb_secret_ header omits Authorization
        assert.equal(headers.apikey, SERVICE_KEY);
        assert.equal('Authorization' in headers, false);
        return new Response(
          JSON.stringify([
            {
              id: TARGET_UID,
              email: 'khach@studio.vn',
              full_name: 'Khách VIP',
              role: 'user',
              plan: 'pro',
              status: 'active',
              expires_at: '2027-06-01T00:00:00.000Z',
              created_at: '2026-12-01T00:00:00.000Z',
              last_active_at: '2026-12-15T11:30:00.000Z',
              zero_config_trial_used: 1,
              zero_config_followup_calls: 2,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/usage_logs')) {
        // PostgREST must fail with 400 if caller mistakenly requests `details` instead of `detail`
        if (url.includes('details')) {
          return new Response(
            JSON.stringify({ code: '42703', message: 'column usage_logs.details does not exist' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        assert.equal(
          url.includes('select=id,action,video_duration_sec,detail,created_at'),
          true,
          `Expected usage_logs query to select singular detail column, got: ${url}`
        );
        assert.equal(url.includes('limit=20'), true, `Expected limit=20, got: ${url}`);
        return new Response(
          JSON.stringify([
            { id: 'log1', action: 'export_video', video_duration_sec: 40, detail: 'MP4 9:16', created_at: '2026-12-15T11:00:00.000Z' },
            { id: 'log2', action: 'export_video', video_duration_sec: 55, detail: 'MP4 9:16', created_at: '2026-12-14T11:00:00.000Z' },
            { id: 'log3', action: 'analyze_video', video_duration_sec: 40, detail: 'Gemini', created_at: '2026-12-14T10:00:00.000Z' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/vocal_removal_usage')) {
        assert.equal(url.includes('limit=20'), true, `Expected limit=20, got: ${url}`);
        return new Response(
          JSON.stringify([
            { id: 'v1', created_at: '2026-12-14T12:00:00.000Z', audio_duration_sec: 60 },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/rest/v1/rpc/admin_get_user_usage_summary')) {
        assert.equal((init?.method || 'GET').toUpperCase(), 'POST');
        assert.equal(headers.apikey, SERVICE_KEY);
        assert.deepEqual(JSON.parse(String(init?.body || '{}')), { target_user_id: TARGET_UID });
        return new Response(
          JSON.stringify({ total_exports: 142, total_vocal_removals: 37 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/user_api_vault')) {
        return new Response(
          JSON.stringify([
            {
              encrypted_keys: vaultCase.encrypted,
              updated_at: '2026-12-15T10:00:00.000Z',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const res = await handleAdminUserDetailsRequest({
      headers: { authorization: 'Bearer admin-jwt' },
      targetUserId: TARGET_UID,
      env: BASE_ENV,
      fetchImpl: mockFetch,
      nowMs: NOW_MS,
    });

    assert.equal(res.status, 200, `Expected 200 for ${vaultCase.label}`);
    assert.deepEqual(res.headers, ADMIN_USER_DETAILS_NO_CACHE_HEADERS);
    assert.equal(res.body.ok, true);
    if (res.body.ok) {
      assert.equal(res.body.profile.email, 'khach@studio.vn');
      assert.equal(res.body.usage.exportVideoCount, 142);
      assert.equal(res.body.usage.analyzeVideoCount, 1);
      assert.equal(res.body.usage.totalVideoDurationSec, 135);
      assert.equal(res.body.demucs.runs7d, 1);
      assert.equal(res.body.demucs.runsAll, 37);
      assert.equal(res.body.demucs.estimatedGpuSec, 10.8); // 60 * 0.18
      assert.equal(res.body.vault.vaultFormat, vaultCase.expectedFormat);
      assert.equal(res.body.vault.encryptedAtRest, true);
      assert.equal(res.body.vault.keys.length, 2);
      assert.deepEqual(Object.keys(res.body.vault.keys[0]).sort(), [
        'addedAt',
        'label',
        'maskedKey',
        'status',
      ]);
      assert.equal('key' in res.body.vault.keys[0], false);
      assert.equal(res.body.vault.keys[0].maskedKey, 'AIzaSy...7890');
      assert.equal(res.body.vault.keys[0].label, 'Key Chính');
      assert.equal(res.body.vault.keys[0].status, 'ready');
      assert.equal(res.body.vault.keys[0].addedAt, '2026-12-10T08:00:00.000Z');
      assert.equal(res.body.vault.keys[1].status, 'cooldown');
      const serialized = JSON.stringify(res.body);
      assert.equal(serialized.includes('AIzaSyDemoAdminViewKeyOne1234567890'), false);
      assert.equal(serialized.includes('AIzaSyDemoAdminViewKeyTwo0987654321'), false);
      assert.equal(serialized.includes(MASTER_SECRET), false);
      assert.equal(serialized.includes(SERVICE_KEY), false);
    }
  }
});

test('handleAdminUserDetailsRequest redacts SUPABASE_SERVICE_ROLE_KEY and VAULT_MASTER_SECRET if upstream returns sensitive error', async () => {
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: ADMIN_UID, email: 'admin@studio.vn' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/profiles') && url.includes(ADMIN_UID)) {
      return new Response(JSON.stringify([{ role: 'admin', status: 'active' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/profiles') && url.includes(TARGET_UID)) {
      return new Response(
        JSON.stringify({ message: `Leaked ${SERVICE_KEY} and ${MASTER_SECRET}` }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const res = await handleAdminUserDetailsRequest({
    headers: { authorization: 'Bearer admin-jwt' },
    targetUserId: TARGET_UID,
    env: BASE_ENV,
    fetchImpl: mockFetch,
    nowMs: NOW_MS,
  });

  assert.equal(res.status, 502);
  assert.equal(res.body.ok, false);
  const serialized = JSON.stringify(res.body);
  assert.equal(serialized.includes(SERVICE_KEY), false);
  assert.equal(serialized.includes(MASTER_SECRET), false);
});

test('handleAdminUserDetailsRequest falls back to minimal usage_logs select when PostgREST returns 42703/PGRST204 on detail column', async () => {
  const seenUsageUrls: string[] = [];
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: ADMIN_UID, email: 'admin@studio.vn' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/profiles') && url.includes(ADMIN_UID)) {
      return new Response(JSON.stringify([{ role: 'admin', status: 'active' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/profiles') && url.includes(TARGET_UID)) {
      return new Response(
        JSON.stringify([
          {
            id: TARGET_UID,
            email: 'legacy@studio.vn',
            full_name: 'Legacy User',
            role: 'user',
            plan: 'pro',
            status: 'active',
            expires_at: null,
            created_at: '2026-12-01T00:00:00.000Z',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/usage_logs')) {
      seenUsageUrls.push(url);
      if (url.includes(',detail,')) {
        return new Response(
          JSON.stringify({ code: 'PGRST204', message: "Could not find the 'detail' column" }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify([
          { id: 'f1', action: 'export_video', video_duration_sec: 30, created_at: '2026-12-15T10:00:00.000Z' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const res = await handleAdminUserDetailsRequest({
    headers: { authorization: 'Bearer admin-jwt' },
    targetUserId: TARGET_UID,
    env: BASE_ENV,
    fetchImpl: mockFetch,
    nowMs: NOW_MS,
  });

  assert.equal(res.status, 200);
  assert.equal(seenUsageUrls.length, 2);
  assert.equal(seenUsageUrls[0].includes('select=id,action,video_duration_sec,detail,created_at'), true);
  assert.equal(seenUsageUrls[1].includes('select=id,action,video_duration_sec,created_at'), true);
  assert.equal(res.body.ok, true);
  if (res.body.ok) {
    assert.equal(res.body.usage.exportVideoCount, 1);
    assert.equal(res.body.usage.totalVideoDurationSec, 30);
  }
});

test('handleAdminUserDetailsRequest falls back to aggregated counts with console.warn when admin_get_user_usage_summary RPC fails, and supports array/bigint RPC rows', async () => {
  const prevWarn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  let rpcMode: 'error' | 'array' | 'throw' = 'error';
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: ADMIN_UID, email: 'admin@studio.vn' }), { status: 200 });
    }
    if (url.includes('/rest/v1/profiles') && url.includes(ADMIN_UID)) {
      return new Response(JSON.stringify([{ role: 'admin', status: 'active' }]), { status: 200 });
    }
    if (url.includes('/rest/v1/profiles') && url.includes(TARGET_UID)) {
      return new Response(
        JSON.stringify([{ id: TARGET_UID, email: 'u@studio.vn', role: 'user', plan: 'pro', status: 'active', created_at: '2026-12-01T00:00:00Z' }]),
        { status: 200 }
      );
    }
    if (url.includes('/rest/v1/usage_logs')) {
      return new Response(
        JSON.stringify([
          { id: '1', action: 'export_video', video_duration_sec: 20, detail: '', created_at: '2026-12-15T10:00:00Z' },
        ]),
        { status: 200 }
      );
    }
    if (url.includes('/rest/v1/vocal_removal_usage')) {
      return new Response(
        JSON.stringify([
          { id: 'd1', created_at: '2026-12-14T10:00:00Z', audio_duration_sec: 30 },
          { id: 'd2', created_at: '2026-12-13T10:00:00Z', audio_duration_sec: 30 },
        ]),
        { status: 200 }
      );
    }
    if (url.endsWith('/rest/v1/rpc/admin_get_user_usage_summary')) {
      if (rpcMode === 'throw') throw new Error(`Network failed with ${SERVICE_KEY}`);
      if (rpcMode === 'error') {
        return new Response(JSON.stringify({ message: 'function not found' }), { status: 404 });
      }
      return new Response(
        JSON.stringify([{ total_exports: '88', total_vocal_removals: 0 }]),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }) as typeof fetch;

  try {
    rpcMode = 'error';
    const fallbackRes = await handleAdminUserDetailsRequest({
      headers: { authorization: 'Bearer admin-jwt' },
      targetUserId: TARGET_UID,
      env: BASE_ENV,
      fetchImpl: mockFetch,
      nowMs: NOW_MS,
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.body.ok, true);
    if (fallbackRes.body.ok) {
      assert.equal(fallbackRes.body.usage.exportVideoCount, 1);
      assert.equal(fallbackRes.body.demucs.runsAll, 2);
    }
    assert.equal(warnings.length, 1);

    rpcMode = 'throw';
    const throwRes = await handleAdminUserDetailsRequest({
      headers: { authorization: 'Bearer admin-jwt' },
      targetUserId: TARGET_UID,
      env: BASE_ENV,
      fetchImpl: mockFetch,
      nowMs: NOW_MS,
    });
    assert.equal(throwRes.status, 200);
    assert.equal(warnings.length, 2);
    assert.equal(JSON.stringify(warnings).includes(SERVICE_KEY), false);

    rpcMode = 'array';
    const arrayRes = await handleAdminUserDetailsRequest({
      headers: { authorization: 'Bearer admin-jwt' },
      targetUserId: TARGET_UID,
      env: BASE_ENV,
      fetchImpl: mockFetch,
      nowMs: NOW_MS,
    });
    assert.equal(arrayRes.status, 200);
    assert.equal(arrayRes.body.ok, true);
    if (arrayRes.body.ok) {
      assert.equal(arrayRes.body.usage.exportVideoCount, 88);
      assert.equal(arrayRes.body.demucs.runsAll, 0);
    }
  } finally {
    console.warn = prevWarn;
  }
});

test('handleAdminUserDetailsRequest merges full 11-field admin_get_user_usage_summary RPC into usage and demucs including recomputed totals & cost', async () => {
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: ADMIN_UID, email: 'admin@studio.vn' }), { status: 200 });
    }
    if (url.includes('/rest/v1/profiles') && url.includes(ADMIN_UID)) {
      return new Response(JSON.stringify([{ role: 'admin', status: 'active' }]), { status: 200 });
    }
    if (url.includes('/rest/v1/profiles') && url.includes(TARGET_UID)) {
      return new Response(
        JSON.stringify([{ id: TARGET_UID, email: 'vip@studio.vn', role: 'user', plan: 'agency', status: 'active', created_at: '2026-12-01T00:00:00Z' }]),
        { status: 200 }
      );
    }
    if (url.includes('/rest/v1/usage_logs')) {
      return new Response(
        JSON.stringify([
          { id: '1', action: 'export_video', video_duration_sec: 15, detail: '', created_at: '2026-12-15T10:00:00Z' },
        ]),
        { status: 200 }
      );
    }
    if (url.includes('/rest/v1/vocal_removal_usage')) {
      return new Response(
        JSON.stringify([{ id: 'd1', created_at: '2026-12-14T10:00:00Z', audio_duration_sec: 30 }]),
        { status: 200 }
      );
    }
    if (url.endsWith('/rest/v1/rpc/admin_get_user_usage_summary')) {
      return new Response(
        JSON.stringify({
          total_exports: 120,
          analyze_video_count: 85,
          translate_script_count: 40,
          generate_tts_count: 210,
          total_actions: 455,
          total_video_duration_sec: '9876.5',
          total_vocal_removals: 64,
          demucs_runs_7d: 12,
          demucs_runs_30d: 48,
          demucs_total_audio_duration_sec: 3600.4,
          demucs_estimated_gpu_sec: '720.5',
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }) as typeof fetch;

  const res = await handleAdminUserDetailsRequest({
    headers: { authorization: 'Bearer admin-jwt' },
    targetUserId: TARGET_UID,
    env: BASE_ENV,
    fetchImpl: mockFetch,
    nowMs: NOW_MS,
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  if (res.body.ok) {
    assert.equal(res.body.usage.exportVideoCount, 120);
    assert.equal(res.body.usage.analyzeVideoCount, 85);
    assert.equal(res.body.usage.translateScriptCount, 40);
    assert.equal(res.body.usage.generateTtsCount, 210);
    assert.equal(res.body.usage.totalAiRuns, 335);
    assert.equal(res.body.usage.totalActions, 455);
    assert.equal(res.body.usage.totalVideoDurationSec, 9876.5);

    assert.equal(res.body.demucs.runsAll, 64);
    assert.equal(res.body.demucs.runs7d, 12);
    assert.equal(res.body.demucs.runs30d, 48);
    assert.equal(res.body.demucs.totalAudioDurationSec, 3600.4);
    assert.equal(res.body.demucs.estimatedGpuSec, 720.5);
    const expectedUsd = Math.round(720.5 * res.body.demucs.rateUsdPerSec * 1_000_000) / 1_000_000;
    assert.equal(res.body.demucs.estimatedCostUsd, expectedUsd);
    assert.equal(res.body.demucs.estimatedCostVnd, Math.round(expectedUsd * res.body.demucs.vndPerUsd));
  }
});

