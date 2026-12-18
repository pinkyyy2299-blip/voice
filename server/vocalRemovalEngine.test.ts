import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearDemucsVersionCache,
  DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC,
  fetchReplicateUsageSummary,
  pollDemucsPredictionById,
  resolveDemucsPollSecret,
  resolveReplicateHardwareRate,
  runDemucsVocalRemoval,
  signDemucsPollToken,
  verifyDemucsPollToken,
  wantsBinaryAudioResponse,
} from './vocalRemovalEngine';
import { verifyAdminRequest } from './adminAuthGuard';
import { computeEstimatedRemainingBalance } from '../src/services/replicateAdminService';

test('runDemucsVocalRemoval uploads via Replicate Files API, caches latest_version.id, requests mp3 96kbps with Prefer: wait=50', async () => {
  clearDemucsVersionCache();
  const prevFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
  let modelMetaCalls = 0;

  const fakeMp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x10]);

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const hdrs: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        hdrs[k.toLowerCase()] = v;
      }
    }
    calls.push({ url, method, headers: hdrs, body: init?.body });

    if (url === 'https://api.replicate.com/v1/files' && method === 'POST') {
      assert.ok(init?.body instanceof FormData, 'Expected FormData upload to /v1/files');
      return new Response(
        JSON.stringify({
          id: 'file_123',
          urls: { get: 'https://api.replicate.com/v1/files/file_123' },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://api.replicate.com/v1/models/cjwbw/demucs' && method === 'GET') {
      modelMetaCalls++;
      return new Response(
        JSON.stringify({
          latest_version: { id: 'demucs_ver_abc123' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://api.replicate.com/v1/predictions' && method === 'POST') {
      const preferVal = hdrs['prefer'] || '';
      const waitMatch = /^wait=(\d+)$/.exec(preferVal);
      assert.ok(waitMatch, `Expected Prefer: wait=N, got ${preferVal}`);
      const waitSec = Number(waitMatch[1]);
      assert.ok(waitSec >= 40 && waitSec <= 44, `Expected 40 <= waitSec <= 44, got ${waitSec}`);
      const parsed = JSON.parse(String(init?.body)) as {
        version: string;
        input: { audio: string; stem: string; output_format: string; mp3_bitrate: number };
      };
      assert.equal(parsed.version, 'demucs_ver_abc123');
      assert.equal(parsed.input.audio, 'https://api.replicate.com/v1/files/file_123');
      assert.equal(parsed.input.stem, 'vocals');
      assert.equal(parsed.input.output_format, 'mp3');
      assert.equal(parsed.input.mp3_bitrate, 96);

      return new Response(
        JSON.stringify({
          id: 'pred_001',
          status: 'succeeded',
          output: {
            vocals: 'https://replicate.delivery/pbxt/vocals.mp3',
            no_vocals: 'https://replicate.delivery/pbxt/no_vocals.mp3',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://replicate.delivery/pbxt/no_vocals.mp3' && method === 'GET') {
      return new Response(fakeMp3Bytes, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const req = {
      audioBuffer: Buffer.from('RIFF....WAVEfmt '),
      mimeType: 'audio/wav',
    };
    const res1 = await runDemucsVocalRemoval(
      req,
      { REPLICATE_API_TOKEN: 'r8_test_secret_token_999' },
      { maxPollMs: 52_000 }
    );
    assert.equal(res1.ok, true);
    if (res1.ok && !res1.pending) {
      assert.equal(res1.engine, 'demucs');
      assert.equal(res1.mimeType, 'audio/mpeg');
      assert.equal(res1.audioBase64, fakeMp3Bytes.toString('base64'));
    }
    assert.equal(modelMetaCalls, 1);

    // Second invocation reuses cached latest_version.id without calling GET /v1/models/cjwbw/demucs again
    const res2 = await runDemucsVocalRemoval(
      req,
      { REPLICATE_API_TOKEN: 'r8_test_secret_token_999' },
      { maxPollMs: 52_000 }
    );
    assert.equal(res2.ok, true);
    assert.equal(modelMetaCalls, 1);
  } finally {
    globalThis.fetch = prevFetch;
    clearDemucsVersionCache();
  }
});

test('runDemucsVocalRemoval preserves exact Replicate HTTP error status (e.g. 402 billing, 401 auth) and trims/redacts details', async () => {
  clearDemucsVersionCache();
  const prevFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === 'https://api.replicate.com/v1/files') {
      return new Response(
        JSON.stringify({
          title: 'Insufficient credit',
          detail: 'You have insufficient credit to run this model with token r8_secret1234567890.',
        }),
        { status: 402, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Should not proceed after 402, got ${url}`);
  }) as typeof fetch;

  try {
    const res = await runDemucsVocalRemoval(
      { audioBuffer: Buffer.alloc(1024, 1), mimeType: 'audio/wav' },
      { REPLICATE_API_TOKEN: 'r8_secret1234567890' }
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 402);
      assert.equal(res.code, 'DEMUCS_FAILED');
      assert.match(res.error, /Insufficient credit/i);
      assert.equal(res.error.includes('r8_secret1234567890'), false);
      assert.match(res.error, /REDACTED/);
    }
  } finally {
    globalThis.fetch = prevFetch;
    clearDemucsVersionCache();
  }
});

test('runDemucsVocalRemoval falls back to data URI only when Files upload fails AND buffer < 1.5 MB', async () => {
  clearDemucsVersionCache();
  const prevFetch = globalThis.fetch;
  let receivedAudioInput = '';

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://api.replicate.com/v1/files') {
      return new Response('Temporary files outage', { status: 503 });
    }
    if (url === 'https://api.replicate.com/v1/models/cjwbw/demucs') {
      return new Response(JSON.stringify({ latest_version: { id: 'ver_fallback_1' } }), {
        status: 200,
      });
    }
    if (url === 'https://api.replicate.com/v1/predictions') {
      const body = JSON.parse(String(init?.body)) as { input: { audio: string } };
      receivedAudioInput = body.input.audio;
      return new Response(
        JSON.stringify({
          id: 'pred_small',
          status: 'succeeded',
          output: { no_vocals: 'https://replicate.delivery/pbxt/small_no_vocals.mp3' },
        }),
        { status: 201 }
      );
    }
    if (url === 'https://replicate.delivery/pbxt/small_no_vocals.mp3') {
      return new Response(Buffer.from([1, 2, 3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    // Small buffer (< 1.5 MB) -> falls back to data URI cleanly
    const smallRes = await runDemucsVocalRemoval(
      { audioBuffer: Buffer.alloc(1024, 2), mimeType: 'audio/wav' },
      { REPLICATE_API_TOKEN: 'r8_ok_token' }
    );
    assert.equal(smallRes.ok, true);
    assert.ok(receivedAudioInput.startsWith('data:audio/wav;base64,'));

    // Large buffer (>= 1.5 MB) -> does NOT fall back to data URI; returns 503 failure
    const largeRes = await runDemucsVocalRemoval(
      { audioBuffer: Buffer.alloc(1.6 * 1024 * 1024, 3), mimeType: 'audio/wav' },
      { REPLICATE_API_TOKEN: 'r8_ok_token' }
    );
    assert.equal(largeRes.ok, false);
    if (!largeRes.ok) {
      assert.equal(largeRes.status, 503);
    }
  } finally {
    globalThis.fetch = prevFetch;
    clearDemucsVersionCache();
  }
});

test('fetchReplicateUsageSummary returns 501 when REPLICATE_API_TOKEN is missing', async () => {
  const res = await fetchReplicateUsageSummary({}, {});
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 501);
    assert.equal(res.code, 'VOCAL_API_NOT_CONFIGURED');
  }
});

test('fetchReplicateUsageSummary propagates 401 auth errors and scrubs token secrets', async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        detail: 'Invalid token r8_super_secret_usage_999 provided',
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await fetchReplicateUsageSummary({}, { REPLICATE_API_TOKEN: 'r8_super_secret_usage_999' });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 401);
      assert.equal(res.code, 'REPLICATE_API_ERROR');
      assert.equal(res.error.includes('r8_super_secret_usage_999'), false);
      assert.match(res.error, /REDACTED/);
    }
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('fetchReplicateUsageSummary paginates safely, separates today/7d/30d buckets, and computes hardware-aware GPU costs', async () => {
  assert.equal(resolveReplicateHardwareRate('gpu-t4'), DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC);
  assert.equal(resolveReplicateHardwareRate('gpu-l40s'), 0.000975);
  assert.equal(resolveReplicateHardwareRate('gpu-a100-large'), 0.0014);
  assert.equal(resolveReplicateHardwareRate('gpu-h100'), 0.001525);
  assert.equal(resolveReplicateHardwareRate('cpu'), 0.0001);

  const prevFetch = globalThis.fetch;
  // Fixed anchor: 2026-04-15 10:00:00 UTC (= 17:00:00 Vietnam UTC+7; VN midnight is 2026-04-14T17:00:00Z)
  const nowMs = Date.parse('2026-04-15T10:00:00.000Z');
  const visitedUrls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    visitedUrls.push(url);

    if (url === 'https://api.replicate.com/v1/account') {
      return new Response(
        JSON.stringify({ username: 'khmer_studio', name: 'Khmer Studio', type: 'organization' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://api.replicate.com/v1/predictions') {
      return new Response(
        JSON.stringify({
          next: 'https://api.replicate.com/v1/predictions?cursor=page2',
          results: [
            // Today (VN time): 20s on default T4 => $0.0045
            {
              id: 'p_today_ok',
              model: 'cjwbw/demucs',
              version: 'v1',
              status: 'succeeded',
              created_at: '2026-04-15T05:00:00.000Z',
              completed_at: '2026-04-15T05:00:25.000Z',
              metrics: { predict_time: 20 },
            },
            // Today (VN time): failed run with 0s predict_time
            {
              id: 'p_today_fail',
              model: 'cjwbw/demucs',
              version: 'v1',
              status: 'failed',
              created_at: '2026-04-14T18:30:00.000Z',
              error: 'Audio decode error',
              metrics: { predict_time: 0 },
            },
            // 3 days ago: 10s on gpu-l40s => $0.00975
            {
              id: 'p_3d_l40s',
              model: 'cjwbw/demucs',
              version: 'v1',
              hardware: 'gpu-l40s',
              status: 'succeeded',
              created_at: '2026-04-12T10:00:00.000Z',
              metrics: { predict_time: 10 },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://api.replicate.com/v1/predictions?cursor=page2') {
      return new Response(
        JSON.stringify({
          // Malicious / non-Replicate next URL MUST NOT be fetched
          next: 'https://evil.example.com/v1/predictions?cursor=page3',
          results: [
            // 15 days ago: 40s on T4 => $0.009
            {
              id: 'p_15d_t4',
              model: 'cjwbw/demucs',
              version: 'v1',
              hardware: 'gpu-t4',
              status: 'succeeded',
              created_at: '2026-03-31T10:00:00.000Z',
              metrics: { predict_time: 40 },
            },
            // 45 days ago: excluded from 30d window
            {
              id: 'p_45d_old',
              model: 'cjwbw/demucs',
              version: 'v1',
              status: 'succeeded',
              created_at: '2026-03-01T10:00:00.000Z',
              metrics: { predict_time: 100 },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  try {
    const res = await fetchReplicateUsageSummary(
      { maxPages: 4, nowMs },
      { REPLICATE_API_TOKEN: 'r8_valid_admin_token' }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.account?.username, 'khmer_studio');
      assert.equal(res.pagesScanned, 2);
      assert.equal(res.hasMorePages, false);
      assert.equal(visitedUrls.some((u) => u.includes('evil.example.com')), false);

      // Today bucket: p_today_ok (20s, $0.0045) + p_today_fail (0s, $0)
      assert.equal(res.buckets.today.totalRuns, 2);
      assert.equal(res.buckets.today.succeededRuns, 1);
      assert.equal(res.buckets.today.failedRuns, 1);
      assert.equal(res.buckets.today.totalPredictSec, 20);
      assert.equal(res.buckets.today.estimatedCostUsd, 0.0045);
      assert.equal(res.buckets.today.avgCostPerRunUsd, 0.00225);

      // 7 days bucket: today + p_3d_l40s (10s * 0.000975 = $0.00975) => total $0.01425
      assert.equal(res.buckets.last7Days.totalRuns, 3);
      assert.equal(res.buckets.last7Days.succeededRuns, 2);
      assert.equal(res.buckets.last7Days.totalPredictSec, 30);
      assert.equal(res.buckets.last7Days.estimatedCostUsd, 0.01425);

      // 30 days bucket: 7d + p_15d_t4 (40s * 0.000225 = $0.009) => total $0.02325 (45d item excluded)
      assert.equal(res.buckets.last30Days.totalRuns, 4);
      assert.equal(res.buckets.last30Days.totalPredictSec, 70);
      assert.equal(res.buckets.last30Days.estimatedCostUsd, 0.02325);
      assert.equal(res.recentPredictions.length, 4);
      assert.equal(res.recentPredictions[0].id, 'p_today_ok');
    }
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('verifyAdminRequest enforces Admin role in Supabase mode and local demo header in local mode', async () => {
  // Local mode (no Supabase env)
  const localDenied = await verifyAdminRequest({}, {});
  assert.equal(localDenied.ok, false);
  if (!localDenied.ok) assert.equal(localDenied.status, 401);

  const localAllowed = await verifyAdminRequest({ 'x-local-admin-demo': '1' }, {});
  assert.equal(localAllowed.ok, true);
  if (localAllowed.ok) assert.equal(localAllowed.mode, 'local');

  // Supabase mode
  const supaEnv = {
    VITE_SUPABASE_URL: 'https://demo-project.supabase.co',
    VITE_SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.signature',
  };

  const missingBearer = await verifyAdminRequest({}, supaEnv);
  assert.equal(missingBearer.ok, false);
  if (!missingBearer.ok) assert.equal(missingBearer.status, 401);

  const prevFetch = globalThis.fetch;
  let mockRole = 'user';
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) {
      return new Response(
        JSON.stringify({ id: 'uid-admin-1', email: 'boss@khmerstudio.vn' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/profiles')) {
      return new Response(JSON.stringify([{ role: mockRole, status: 'active' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected auth fetch: ${url}`);
  }) as typeof fetch;

  try {
    // Regular user -> 403
    mockRole = 'user';
    const userDenied = await verifyAdminRequest({ authorization: 'Bearer jwt_user_123' }, supaEnv);
    assert.equal(userDenied.ok, false);
    if (!userDenied.ok) assert.equal(userDenied.status, 403);

    // Admin user -> 200 ok
    mockRole = 'admin';
    const adminOk = await verifyAdminRequest({ authorization: 'Bearer jwt_admin_999' }, supaEnv);
    assert.equal(adminOk.ok, true);
    if (adminOk.ok) {
      assert.equal(adminOk.mode, 'supabase');
      assert.equal(adminOk.userId, 'uid-admin-1');
      assert.equal(adminOk.email, 'boss@khmerstudio.vn');
    }
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('computeEstimatedRemainingBalance filters by Vietnam startDateYmd and flags low balance below $1.00', () => {
  const entries = [
    // Before 2026-04-10 00:00 VN (2026-04-09T17:00:00Z) -> excluded
    { createdAt: '2026-04-09T16:59:59.000Z', estimatedCostUsd: 3.5, predictTimeSec: 100, status: 'succeeded' },
    // On/after 2026-04-10 00:00 VN -> included
    { createdAt: '2026-04-09T17:05:00.000Z', estimatedCostUsd: 2.25, predictTimeSec: 50, status: 'succeeded' },
    { createdAt: '2026-04-12T08:00:00.000Z', estimatedCostUsd: 2.0, predictTimeSec: 40, status: 'succeeded' },
  ];

  const low = computeEstimatedRemainingBalance(
    { topUpUsd: 5, startDateYmd: '2026-04-10', vndPerUsd: 25500 },
    entries,
    7.75
  );
  assert.equal(low.spentSinceStartUsd, 4.25);
  assert.equal(low.remainingUsd, 0.75);
  assert.equal(low.isLowBalance, true);
  assert.equal(low.isDepleted, false);

  const healthy = computeEstimatedRemainingBalance(
    { topUpUsd: 10, startDateYmd: '2026-04-10', vndPerUsd: 25500 },
    entries,
    7.75
  );
  assert.equal(healthy.remainingUsd, 5.75);
  assert.equal(healthy.isLowBalance, false);
  assert.equal(healthy.isDepleted, false);
});

test('wantsBinaryAudioResponse detects explicit audio/mpeg Accept headers while preserving JSON default', () => {
  assert.equal(wantsBinaryAudioResponse('audio/mpeg, application/json'), true);
  assert.equal(wantsBinaryAudioResponse('audio/mp3'), true);
  assert.equal(wantsBinaryAudioResponse('AUDIO/*'), true);
  assert.equal(wantsBinaryAudioResponse(['application/json', 'audio/mpeg']), true);
  assert.equal(wantsBinaryAudioResponse('application/json'), false);
  assert.equal(wantsBinaryAudioResponse('*/*'), false);
  assert.equal(wantsBinaryAudioResponse(undefined), false);
});

test('runDemucsVocalRemoval supports includeBase64: false, returns audioBuffer & noVocalsUrl, and skips buffering when Content-Length > maxDirectBinaryBytes', async () => {
  clearDemucsVersionCache();
  const prevFetch = globalThis.fetch;
  let capturedPreferHeader = '';

  const smallAudio = Buffer.from('ID3_SMALL_MP3_BYTES_1234');
  const deliveryUrl = 'https://replicate.delivery/pbxt/long_track_no_vocals.mp3';

  let mockContentLength = String(smallAudio.length);

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v1/files')) {
      return new Response(
        JSON.stringify({ urls: { get: 'https://api.replicate.com/v1/files/f_demo' } }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/v1/models/cjwbw/demucs')) {
      return new Response(
        JSON.stringify({ latest_version: { id: 'ver_demucs_budget_test' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/v1/predictions')) {
      const hdrs = init?.headers as Record<string, string> | undefined;
      capturedPreferHeader = hdrs?.Prefer || '';
      return new Response(
        JSON.stringify({
          id: 'pred_budget_1',
          status: 'succeeded',
          output: { no_vocals: deliveryUrl },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === deliveryUrl) {
      return new Response(smallAudio, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Content-Length': mockContentLength,
        },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    // 1. Small output with includeBase64: false -> returns audioBuffer + noVocalsUrl with empty audioBase64
    const smallRes = await runDemucsVocalRemoval(
      { audioBuffer: Buffer.from('RIFF_TEST_WAV'), mimeType: 'audio/wav' },
      { REPLICATE_API_TOKEN: 'r8_test_budget_token' },
      { maxPollMs: 52_000, includeBase64: false, maxDirectBinaryBytes: 4_100_000 }
    );
    assert.equal(smallRes.ok, true);
    if (smallRes.ok && !smallRes.pending) {
      assert.equal(smallRes.audioBase64, '');
      assert.ok(smallRes.audioBuffer);
      assert.deepEqual(smallRes.audioBuffer, smallAudio);
      assert.equal(smallRes.noVocalsUrl, deliveryUrl);
    }
    // With maxPollMs = 52_000 and ~0ms elapsed, Prefer wait reserves 8s -> <= 44s
    const waitMatch = /^wait=(\d+)$/.exec(capturedPreferHeader);
    assert.ok(waitMatch, `Expected Prefer: wait=N, got ${capturedPreferHeader}`);
    const waitSec = Number(waitMatch[1]);
    assert.ok(waitSec >= 5 && waitSec <= 44, `Expected 5 <= waitSec <= 44, got ${waitSec}`);

    // 2. Large output (> 4.1 MB Content-Length) with includeBase64: false -> skips buffering, returns noVocalsUrl
    mockContentLength = String(5_500_000);
    const largeRes = await runDemucsVocalRemoval(
      { audioBuffer: Buffer.from('RIFF_TEST_WAV'), mimeType: 'audio/wav' },
      { REPLICATE_API_TOKEN: 'r8_test_budget_token' },
      { maxPollMs: 52_000, includeBase64: false, maxDirectBinaryBytes: 4_100_000 }
    );
    assert.equal(largeRes.ok, true);
    if (largeRes.ok && !largeRes.pending) {
      assert.equal(largeRes.audioBase64, '');
      assert.equal(largeRes.audioBuffer, undefined);
      assert.equal(largeRes.noVocalsUrl, deliveryUrl);
    }
  } finally {
    globalThis.fetch = prevFetch;
    clearDemucsVersionCache();
  }
});

test('runDemucsVocalRemoval sets failedBeforeGpu: true when Replicate fails before creating prediction', async () => {
  clearDemucsVersionCache();
  const prevFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/v1/files')) {
      return new Response('Upstream unavailable', { status: 503 });
    }
    if (url.includes('/v1/models/cjwbw/demucs')) {
      return new Response('Insufficient credit', { status: 402 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const res = await runDemucsVocalRemoval(
      { audioBuffer: Buffer.from('RIFF_SMALL'), mimeType: 'audio/wav' },
      { REPLICATE_API_TOKEN: 'r8_test_token' }
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 402);
      assert.equal(res.failedBeforeGpu, true);
    }
  } finally {
    globalThis.fetch = prevFetch;
    clearDemucsVersionCache();
  }
});

test('runDemucsVocalRemoval returns pending predictionId on maxPollMs budget exhaustion and pollDemucsPredictionById validates ID & completes cleanly', async () => {
  clearDemucsVersionCache();
  const prevFetch = globalThis.fetch;
  const fakeMp3 = Buffer.from('ID3_ASYNC_DEMUCS_DONE');
  const deliveryUrl = 'https://replicate.delivery/pbxt/async_no_vocals.mp3';
  let pollAttempt = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();

    if (url.endsWith('/v1/files') && method === 'POST') {
      return new Response(
        JSON.stringify({ urls: { get: 'https://api.replicate.com/v1/files/f_async' } }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/v1/models/cjwbw/demucs')) {
      return new Response(
        JSON.stringify({ latest_version: { id: 'ver_async_1' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/v1/predictions') && method === 'POST') {
      return new Response(
        JSON.stringify({
          id: 'pred_async_9876',
          status: 'processing',
          urls: { get: 'https://api.replicate.com/v1/predictions/pred_async_9876' },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://api.replicate.com/v1/predictions/pred_async_9876' && method === 'GET') {
      pollAttempt += 1;
      if (pollAttempt === 1) {
        return new Response(
          JSON.stringify({ id: 'pred_async_9876', status: 'processing' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          id: 'pred_async_9876',
          status: 'succeeded',
          output: { no_vocals: deliveryUrl },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === deliveryUrl && method === 'GET') {
      return new Response(fakeMp3, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  try {
    // 1. Short maxPollMs (1_000ms) returns pending: true with predictionId instead of 504 timeout
    const startRes = await runDemucsVocalRemoval(
      { audioBuffer: Buffer.from('RIFF_ASYNC_TEST'), mimeType: 'audio/wav' },
      { REPLICATE_API_TOKEN: 'r8_async_token' },
      { maxPollMs: 1_000, includeBase64: false }
    );
    assert.equal(startRes.ok, true);
    assert.equal('pending' in startRes && startRes.pending, true);
    if (startRes.ok && startRes.pending) {
      assert.equal(startRes.predictionId, 'pred_async_9876');
    }

    // 2. Reject invalid / path-traversal predictionId strictly before making any outbound fetch
    const badIdRes = await pollDemucsPredictionById(
      '../account',
      { REPLICATE_API_TOKEN: 'r8_async_token' }
    );
    assert.equal(badIdRes.ok, false);
    if (!badIdRes.ok) {
      assert.equal(badIdRes.status, 400);
    }

    // 3. First explicit poll returns pending: true while still processing
    const poll1 = await pollDemucsPredictionById(
      'pred_async_9876',
      { REPLICATE_API_TOKEN: 'r8_async_token' },
      { includeBase64: false }
    );
    assert.equal(poll1.ok, true);
    assert.equal('pending' in poll1 && poll1.pending, true);

    // 4. Second poll returns succeeded with audioBuffer + noVocalsUrl
    const poll2 = await pollDemucsPredictionById(
      'pred_async_9876',
      { REPLICATE_API_TOKEN: 'r8_async_token' },
      { includeBase64: false }
    );
    assert.equal(poll2.ok, true);
    if (poll2.ok && !poll2.pending) {
      assert.deepEqual(poll2.audioBuffer, fakeMp3);
      assert.equal(poll2.noVocalsUrl, deliveryUrl);
    }
  } finally {
    globalThis.fetch = prevFetch;
    clearDemucsVersionCache();
  }
});

test('signDemucsPollToken and verifyDemucsPollToken bind predictionId to userId, enforce TTL, and fail closed', () => {
  const secret = 'test-demucs-poll-secret-32-bytes!';
  const token = signDemucsPollToken('pred_owner_42', 'user-a', secret, 60_000);
  const parts = token.split('.');
  assert.equal(parts.length, 3);
  const exp = Number(parts[1]);

  // Valid owner before expiry
  assert.equal(verifyDemucsPollToken(token, 'user-a', secret, exp - 1), 'pred_owner_42');
  assert.equal(verifyDemucsPollToken(token, 'user-a', secret, exp), 'pred_owner_42');

  // IDOR: different user cannot verify user-a's token
  assert.equal(verifyDemucsPollToken(token, 'user-b', secret, exp - 1), null);

  // Wrong secret
  assert.equal(verifyDemucsPollToken(token, 'user-a', 'other-secret', exp - 1), null);

  // Expired token
  assert.equal(verifyDemucsPollToken(token, 'user-a', secret, exp + 1), null);
  const expiredToken = signDemucsPollToken('pred_owner_42', 'user-a', secret, -1_000);
  assert.equal(verifyDemucsPollToken(expiredToken, 'user-a', secret), null);

  // Tampered payload or signature
  assert.equal(verifyDemucsPollToken(`pred_other_99.${parts[1]}.${parts[2]}`, 'user-a', secret, exp - 1), null);
  assert.equal(verifyDemucsPollToken(`${parts[0]}.${exp + 5000}.${parts[2]}`, 'user-a', secret, exp - 1), null);
  const flippedChar = parts[2][0] === 'A' ? 'B' : 'A';
  assert.equal(
    verifyDemucsPollToken(`${parts[0]}.${parts[1]}.${flippedChar}${parts[2].slice(1)}`, 'user-a', secret, exp - 1),
    null
  );
  assert.equal(verifyDemucsPollToken(`${parts[0]}.${parts[1]}`, 'user-a', secret, exp - 1), null);
  assert.equal(verifyDemucsPollToken('', 'user-a', secret), null);

  // Empty/whitespace secret & invalid inputs fail closed
  assert.throws(() => signDemucsPollToken('pred_owner_42', 'user-a', ''));
  assert.throws(() => signDemucsPollToken('pred_owner_42', 'user-a', '   '));
  assert.throws(() => signDemucsPollToken('../escape', 'user-a', secret));
  assert.throws(() => signDemucsPollToken('pred_owner_42', '   ', secret));
  assert.equal(verifyDemucsPollToken(token, 'user-a', '', exp - 1), null);
  assert.equal(verifyDemucsPollToken(token, '', secret, exp - 1), null);
});

test('resolveDemucsPollSecret prefers DEMUCS_POLL_SECRET, derives HKDF-SHA256 32-byte key from SUPABASE_SERVICE_ROLE_KEY, and fails closed when empty', () => {
  assert.equal(resolveDemucsPollSecret({}), '');
  assert.equal(
    resolveDemucsPollSecret({
      DEMUCS_POLL_SECRET: '  explicit-poll-secret-xyz  ',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_should_not_override',
    }),
    'explicit-poll-secret-xyz'
  );

  const serviceKey = 'sb_secret_test_service_role_key_abcdef123456';
  const derived1 = resolveDemucsPollSecret({ SUPABASE_SERVICE_ROLE_KEY: serviceKey });
  const derived2 = resolveDemucsPollSecret({ SUPABASE_SERVICE_ROLE_KEY: serviceKey });
  assert.equal(derived1.length, 64); // 32 bytes hex-encoded
  assert.equal(derived1, derived2);
  assert.notEqual(derived1, serviceKey);
  assert.equal(derived1.includes(serviceKey), false);

  const derivedOther = resolveDemucsPollSecret({
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_different_service_role_key',
  });
  assert.notEqual(derived1, derivedOther);

  // Derived secret works seamlessly with sign/verify
  const signed = signDemucsPollToken('pred_hkdf_123', 'user-hkdf', derived1, 60_000);
  assert.equal(verifyDemucsPollToken(signed, 'user-hkdf', derived1), 'pred_hkdf_123');
  assert.equal(verifyDemucsPollToken(signed, 'user-hkdf', serviceKey), null);
});





