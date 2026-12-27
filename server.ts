import 'dotenv/config';
import aiRouterHandler, { type VercelLikeRequest, type VercelLikeResponse } from './api/ai.ts';
import {
  hasConfiguredGeminiFreeBudget,
  hasGeminiOperationalControls,
  isStrictGeminiBudgetEnforcementEnabled,
} from './server/geminiFreeBudget.ts';
import { getFreeAiProviderAvailability } from './server/freeAiProviders.ts';
import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from './src/utils/supabaseEnv.ts';
import {
  formatServerGeminiError,
  resolveServerUploadMediaMime,
  serverAnalyzeMediaFileUpload,
  serverAnalyzeMediaInline,
  serverAutoCastCharacters,
  serverDetectMediaSpeakersFileUpload,
  serverDetectMediaSpeakersInline,
  serverListAvailableAnalysisModels,
  serverSynthesizeMultiSpeakerTts,
  serverSynthesizeSingleLineTts,
  serverTestGeminiApiKey,
  serverTranscribeMediaAudioInline,
  serverTranslateTranscriptToKhmer,
  serverTranslateVietnameseToKhmer,
  type TranscribedMediaStageResult,
} from './server/geminiEngine.ts';
import type { GlossaryEntry, SpeakerDetectionMode, VisualKeyframe } from './src/types.ts';
import type { ModelTaskPurpose } from './src/utils/geminiModelSelector.ts';
import { parseGlossaryHeaderValue, sanitizeGlossaryEntries } from './src/utils/glossary.ts';
import {
  MAX_DIRECT_BINARY_RESPONSE_BYTES,
  fetchReplicateUsageSummary,
  hasConfiguredVocalRemovalApi,
  parseVocalRemovalInput,
  pollDemucsPredictionById,
  resolveDemucsPollSecret,
  runDemucsVocalRemoval,
  signDemucsPollToken,
  verifyDemucsPollToken,
  wantsBinaryAudioResponse,
} from './server/vocalRemovalEngine.ts';
import {
  consumeUserVocalRemovalQuota,
  refundUserVocalRemovalQuota,
  verifyActiveUserRequest,
  verifyAdminRequest,
  type ActiveUserAuthSuccess,
} from './server/adminAuthGuard.ts';
import { processVietqrWebhookRequest } from './server/vietqrWebhookEngine.ts';
import { handleVaultHttpRequest } from './server/vaultEngine.ts';
import { handleAdminUserDetailsRequest } from './server/adminUserDetailsEngine.ts';
import { handleAdminTrialPoolRequest } from './server/adminTrialPoolEngine.ts';
import { redactServerErrorText } from './server/errorRedaction.ts';
import { hasAvailableSystemPoolKey } from './server/systemKeyPool.ts';
import {
  enforceZeroConfigTrialAccess,
  getZeroConfigTrialStatus,
} from './server/zeroConfigTrialGuard.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

function extractRequestApiKey(req: Request): string | null {
  const headerVal = req.header('x-gemini-api-key');
  if (typeof headerVal === 'string') {
    const trimmed = headerVal.trim();
    if (trimmed.length > 0 && trimmed.length <= 256 && !/[\r\n]/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function isClientManagedOverloadRequest(req: Request): boolean {
  return req.header('x-client-managed-overload') === '1';
}

function isStrictModelHeader(req: Request): boolean {
  return req.header('x-strict-model') === '1';
}

function sendEngineError(
  res: Response,
  err: unknown,
  options: {
    operation: string;
    contextKind: 'analysis' | 'tts';
    usedCustomKey: boolean;
  }
): void {
  const formatted = formatServerGeminiError(err, options);
  res.status(formatted.status).json({
    error: formatted.message,
    detail: formatted.detail,
    rawError: formatted.rawError,
    rawErrorMessage: formatted.rawErrorMessage,
    isRateLimit: formatted.isRateLimit,
    isInvalidKey: formatted.isInvalidKey,
    isTransientOverload: formatted.isTransientOverload,
    isTtsEmptyAudio: Boolean(formatted.isTtsEmptyAudio),
    isEmptyModelResponse: Boolean(formatted.isEmptyModelResponse),
    modelAttempted: formatted.modelAttempted,
    retryAfterSec: formatted.retryAfterSec,
    apiFinishReason: formatted.apiFinishReason ?? undefined,
    blockReason: formatted.blockReason ?? undefined,
    candidatesCount: formatted.candidatesCount ?? undefined,
    rawModelTextSnippet: formatted.rawModelTextSnippet ?? undefined,
    attempts: formatted.attempts,
    ...(formatted.poolDiag ? { poolDiag: formatted.poolDiag } : {}),
  });
}

const app = express();
app.disable('x-powered-by');

const PROD_CSP_HEADER =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://img.vietqr.io https://*.supabase.co; media-src 'self' data: blob:; connect-src 'self' data: blob: https://*.supabase.co wss://*.supabase.co https://generativelanguage.googleapis.com https://api.groq.com https://*.tts.speech.microsoft.com https://replicate.delivery https://*.replicate.delivery; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

// Global HTTP security headers & X-Request-Id correlation for API & SPA responses
app.use((req: Request, res: Response, next: NextFunction) => {
  const incomingId = req.header('x-request-id')?.trim();
  const requestId =
    incomingId && /^[a-zA-Z0-9._:-]{6,64}$/.test(incomingId) ? incomingId : randomUUID();
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (IS_PROD) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Content-Security-Policy', PROD_CSP_HEADER);
  }
  next();
});

const LARGE_INLINE_MEDIA_JSON_PATHS = new Set([
  '/api/ai',
  '/api/analyze-media',
  '/api/transcribe-media',
  '/api/detect-speakers',
  '/api/remove-vocals',
]);
const standardJsonParser = express.json({ limit: '1mb' });
const largeInlineMediaJsonParser = express.json({ limit: '25mb' });

/**
 * Express 4 does not forward rejected async promises to error middleware automatically.
 * Wrapping async route handlers/middlewares ensures any unexpected throw reaches the
 * structured `/api` error handler instead of triggering UnhandledPromiseRejection.
 */
function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

app.use((req: Request, res: Response, next: NextFunction) => {
  if (LARGE_INLINE_MEDIA_JSON_PATHS.has(req.path)) {
    next();
    return;
  }
  standardJsonParser(req, res, next);
});

// Active authenticated user guard for AI/TTS/Media routes (does NOT share Demucs vocal-removal rate limit)
const requireActiveAiUser = asyncHandler(async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const isTestKeyRoute = req.path === '/api/test-key';
  const auth = await verifyActiveUserRequest(req.headers, process.env, {
    enforceRateLimit: false,
    requireSessionToken: !isTestKeyRoute,
    allowExpired: isTestKeyRoute,
  });
  if (auth.ok === false) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(auth.status).json({
      ok: false,
      code: auth.code,
      error: auth.error,
      ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
    });
    return;
  }
  res.locals.activeAiUser = auth;
  next();
});

async function enforceZeroConfigRouteAccess(
  req: Request,
  res: Response,
  options: {
    customApiKey: string | null;
    consumeSlot: boolean;
    videoDurationSec?: number;
    payloadBytes?: number;
    isMediaRoute?: boolean;
  }
): Promise<boolean> {
  const auth = res.locals.activeAiUser as ActiveUserAuthSuccess | undefined;
  if (!auth) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).json({ ok: false, error: 'Phiên xác thực không hợp lệ.' });
    return false;
  }
  const headerDuration = Number(req.header('x-media-duration-sec') || '0');
  const resolvedDuration =
    typeof options.videoDurationSec === 'number' &&
    Number.isFinite(options.videoDurationSec) &&
    options.videoDurationSec > 0
      ? options.videoDurationSec
      : Number.isFinite(headerDuration) && headerDuration > 0
        ? headerDuration
        : undefined;

  const headerContentLength = Number(req.header('content-length') || '0');
  const resolvedPayloadBytes =
    typeof options.payloadBytes === 'number' &&
    Number.isFinite(options.payloadBytes) &&
    options.payloadBytes > 0
      ? options.payloadBytes
      : Number.isFinite(headerContentLength) && headerContentLength > 0
        ? headerContentLength
        : undefined;

  const access = await enforceZeroConfigTrialAccess({
    auth,
    customApiKey: options.customApiKey,
    consumeSlot: options.consumeSlot,
    jobId: req.header('x-zero-config-job-id') || undefined,
    videoDurationSec: resolvedDuration,
    payloadBytes: resolvedPayloadBytes,
    isMediaRoute: options.isMediaRoute,
    env: process.env,
  });

  if (access.allowed === false) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(access.status).json({
      ok: false,
      code: access.code,
      error: access.error,
      trialUsed: access.trialUsed,
      trialLimit: access.trialLimit,
      maxDurationSec: access.maxDurationSec,
    });
    return false;
  }

  if (!access.bypassed) {
    res.setHeader('X-Zero-Config-Used', String(access.used));
    res.setHeader('X-Zero-Config-Remaining', String(access.remaining));
  }
  return true;
}

// Health check (never exposes GEMINI_API_KEY, Admin Vault keys, or REPLICATE_API_TOKEN)
app.get('/api/health', asyncHandler(async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const hasApiKey = await hasAvailableSystemPoolKey(process.env);
  const enforceStrictGeminiBudget = isStrictGeminiBudgetEnforcementEnabled(process.env);
  res.json({
    ok: true,
    hasApiKey,
    hasVocalRemovalApi: hasConfiguredVocalRemovalApi(),
    freeAiProviders: {
      ...getFreeAiProviderAvailability(),
      geminiManagedQuota: enforceStrictGeminiBudget && hasConfiguredGeminiFreeBudget(),
      geminiOpsEnabled: enforceStrictGeminiBudget && hasGeminiOperationalControls(),
    },
  });
}));

app.post('/api/ai', asyncHandler(async (req: Request, res: Response) => {
  await aiRouterHandler(req as unknown as VercelLikeRequest, res as unknown as VercelLikeResponse);
}));

// 0-Config Trial Status (backend-authoritative count of free <=60s videos remaining)
app.get('/api/zero-config-status', asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const auth = await verifyActiveUserRequest(req.headers, process.env, {
    enforceRateLimit: false,
    allowExpired: true,
  });
  if (auth.ok === false) {
    res.status(auth.status).json({
      ok: false,
      code: auth.code,
      error: auth.error,
      ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
    });
    return;
  }
  const status = await getZeroConfigTrialStatus(auth, process.env);
  res.json({
    ok: true,
    ...status,
  });
}));

// 0C. AI Vocal Separation Endpoint via Demucs (supports raw binary audio <= 20MB or JSON { audioBase64, mimeType })
app.post(
  '/api/remove-vocals',
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const auth = await verifyActiveUserRequest(req.headers, process.env, {
      requireSessionToken: true,
      enforceRateLimit: false,
    });
    if (auth.ok === false) {
      res.setHeader('Cache-Control', 'no-store');
      if (auth.retryAfterSec) {
        res.setHeader('Retry-After', String(auth.retryAfterSec));
      }
      res.status(auth.status).json({
        ok: false,
        code: auth.code,
        error: auth.error,
        ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
      });
      return;
    }
    res.locals.vocalRemovalAuth = auth;
    next();
  }),
  largeInlineMediaJsonParser,
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '20mb' }),
  asyncHandler(async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!hasConfiguredVocalRemovalApi()) {
      res.status(501).json({
        ok: false,
        code: 'VOCAL_API_NOT_CONFIGURED',
      });
      return;
    }

    const pollSecret = resolveDemucsPollSecret(process.env);
    if (!pollSecret) {
      res.status(503).json({
        ok: false,
        code: 'POLL_SECRET_NOT_CONFIGURED',
        error: 'Máy chủ chưa cấu hình DEMUCS_POLL_SECRET để ký mã theo dõi tiến trình.',
      });
      return;
    }

    const parsed = parseVocalRemovalInput({
      rawBuffer: Buffer.isBuffer(req.body) ? req.body : null,
      jsonBody:
        !Buffer.isBuffer(req.body) && req.body && typeof req.body === 'object'
          ? (req.body as { audioBase64?: unknown; mimeType?: unknown })
          : null,
      contentTypeHeader: req.header('content-type'),
    });

    if (parsed.ok === false) {
      res.status(parsed.failure.status).json({
        ok: false,
        code: parsed.failure.code,
        error: parsed.failure.error,
      });
      return;
    }

    const auth = res.locals.vocalRemovalAuth as ActiveUserAuthSuccess | undefined;
    if (!auth) {
      res.status(401).json({ ok: false, error: 'Phiên xác thực không hợp lệ.' });
      return;
    }
    const rawDurationHeader = Number(req.header('x-audio-duration-sec') || '0');
    const audioDurationSec =
      Number.isFinite(rawDurationHeader) && rawDurationHeader > 0 ? rawDurationHeader : undefined;
    const quota = await consumeUserVocalRemovalQuota(auth, process.env, Date.now(), {
      audioDurationSec,
    });
    if (quota.ok === false) {
      if (quota.retryAfterSec) {
        res.setHeader('Retry-After', String(quota.retryAfterSec));
      }
      res.status(quota.status).json({
        ok: false,
        code: quota.code,
        error: quota.error,
        ...(quota.upstreamStatus ? { upstreamStatus: quota.upstreamStatus } : {}),
      });
      return;
    }

    const wantsBinary = wantsBinaryAudioResponse(req.headers.accept);
    const result = await runDemucsVocalRemoval(parsed.data, process.env, {
      includeBase64: !wantsBinary,
      maxDirectBinaryBytes: wantsBinary ? MAX_DIRECT_BINARY_RESPONSE_BYTES : undefined,
    });
    if (result.ok === false) {
      if (result.failedBeforeGpu) {
        await refundUserVocalRemovalQuota(auth, quota.usageId, process.env);
      }
      res.status(result.status).json({
        ok: false,
        code: result.code,
        error: result.error,
      });
      return;
    }

    if ('pending' in result && result.pending === true) {
      const pollToken = signDemucsPollToken(result.predictionId, auth.userId, pollSecret);
      res.status(202).json({
        ok: true,
        status: 'processing',
        predictionId: result.predictionId,
        pollToken,
      });
      return;
    }

    if (wantsBinary) {
      if (
        result.audioBuffer &&
        result.audioBuffer.length > 0 &&
        result.audioBuffer.length <= MAX_DIRECT_BINARY_RESPONSE_BYTES
      ) {
        res.setHeader('Content-Type', result.mimeType || 'audio/mpeg');
        res.setHeader('Content-Length', String(result.audioBuffer.length));
        res.setHeader('X-Vocal-Removal-Engine', result.engine);
        res.status(200).send(result.audioBuffer);
        return;
      }
      if (result.noVocalsUrl) {
        res.status(200).json({
          ok: true,
          audioUrl: result.noVocalsUrl,
          mimeType: result.mimeType || 'audio/mpeg',
          engine: result.engine,
        });
        return;
      }
    }

    const audioBase64 =
      result.audioBase64 || (result.audioBuffer ? result.audioBuffer.toString('base64') : '');
    res.json({
      ok: true,
      audioBase64,
      mimeType: result.mimeType,
      engine: result.engine,
    });
  })
);

// 0C-2. Async Poll Endpoint for Long Demucs Jobs (authenticated, never burns extra quota)
app.get('/api/remove-vocals', asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const auth = await verifyActiveUserRequest(req.headers, process.env, {
    requireSessionToken: true,
    enforceRateLimit: false,
  });
  if (auth.ok === false) {
    if (auth.retryAfterSec) {
      res.setHeader('Retry-After', String(auth.retryAfterSec));
    }
    res.status(auth.status).json({
      ok: false,
      code: auth.code,
      error: auth.error,
      ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
    });
    return;
  }

  const pollSecret = resolveDemucsPollSecret(process.env);
  const rawToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  const predictionId = verifyDemucsPollToken(rawToken, auth.userId, pollSecret);
  if (!predictionId) {
    res.status(403).json({
      ok: false,
      code: 'INVALID_POLL_TOKEN',
      error: 'Mã theo dõi tiến trình Demucs không hợp lệ hoặc đã hết hạn.',
    });
    return;
  }

  const wantsBinary = wantsBinaryAudioResponse(req.headers.accept);
  const pollResult = await pollDemucsPredictionById(predictionId, process.env, {
    includeBase64: !wantsBinary,
    maxDirectBinaryBytes: wantsBinary ? MAX_DIRECT_BINARY_RESPONSE_BYTES : undefined,
  });

  if (pollResult.ok === false) {
    res.status(pollResult.status).json({
      ok: false,
      code: pollResult.code,
      error: pollResult.error,
    });
    return;
  }

  if ('pending' in pollResult && pollResult.pending === true) {
    res.status(202).json({
      ok: true,
      status: 'processing',
      predictionId: pollResult.predictionId,
      pollToken: rawToken,
    });
    return;
  }

  if (wantsBinary) {
    if (
      pollResult.audioBuffer &&
      pollResult.audioBuffer.length > 0 &&
      pollResult.audioBuffer.length <= MAX_DIRECT_BINARY_RESPONSE_BYTES
    ) {
      res.setHeader('Content-Type', pollResult.mimeType || 'audio/mpeg');
      res.setHeader('Content-Length', String(pollResult.audioBuffer.length));
      res.setHeader('X-Vocal-Removal-Engine', pollResult.engine);
      res.status(200).send(pollResult.audioBuffer);
      return;
    }
    if (pollResult.noVocalsUrl) {
      res.status(200).json({
        ok: true,
        audioUrl: pollResult.noVocalsUrl,
        mimeType: pollResult.mimeType || 'audio/mpeg',
        engine: pollResult.engine,
      });
      return;
    }
  }

  const audioBase64 =
    pollResult.audioBase64 ||
    (pollResult.audioBuffer ? pollResult.audioBuffer.toString('base64') : '');
  res.json({
    ok: true,
    audioBase64,
    mimeType: pollResult.mimeType,
    engine: pollResult.engine,
  });
}));

// 0D. Admin-only Replicate Credit & Usage Summary Endpoint (never exposes REPLICATE_API_TOKEN)
app.get('/api/replicate-usage', asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const auth = await verifyAdminRequest(req.headers, process.env);
  if (auth.ok === false) {
    const code =
      auth.status === 403
        ? 'FORBIDDEN'
        : auth.status === 503
          ? 'AUTH_NOT_CONFIGURED'
          : auth.status >= 500
            ? 'AUTH_UPSTREAM_ERROR'
            : 'UNAUTHORIZED';
    res.status(auth.status).json({
      ok: false,
      code,
      error: auth.error,
      ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
    });
    return;
  }

  const summary = await fetchReplicateUsageSummary({ maxPages: 4 }, process.env);
  if (summary.ok === false) {
    res.status(summary.status).json({
      ok: false,
      code: summary.code,
      error: summary.error,
    });
    return;
  }

  res.json(summary);
}));

// 0D-1. Admin-only User Details Endpoint (Videos Exported, AI Demucs Cost & Decrypted BYOK Vault)
app.get(
  ['/api/admin/user-details', '/api/admin-user-details'],
  asyncHandler(async (req: Request, res: Response) => {
    const targetUserId = typeof req.query.userId === 'string' ? req.query.userId : '';
    const result = await handleAdminUserDetailsRequest({
      headers: req.headers,
      targetUserId,
      env: process.env,
    });
    for (const [k, v] of Object.entries(result.headers)) {
      res.setHeader(k, v);
    }
    res.status(result.status).json(result.body);
  })
);

// 0D-1B. Admin-only 3-Day Trial Shared API Key Pool Configuration Endpoint
app.all(
  ['/api/admin/trial-pool', '/api/admin-trial-pool'],
  asyncHandler(async (req: Request, res: Response) => {
    const result = await handleAdminTrialPoolRequest({
      method: req.method,
      headers: req.headers,
      body: req.body,
      env: process.env,
    });
    for (const [k, v] of Object.entries(result.headers)) {
      res.setHeader(k, v);
    }
    res.status(result.status).json(result.body);
  })
);

// 0D-2. Server-side AES-256-GCM BYOK API Key Vault Endpoint (uses VAULT_MASTER_SECRET)
app.all('/api/vault', asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'POST' && method !== 'PUT') {
    res.setHeader('Allow', 'GET, POST, PUT');
    res.status(405).json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method Not Allowed' });
    return;
  }
  const result = await handleVaultHttpRequest({
    method,
    headers: req.headers,
    body: req.body,
    env: process.env,
  });
  res.status(result.status).json(result.body);
}));

// 0E. Automated VietQR Payment Webhook Endpoint (SePay + Casso -> atomic Supabase RPC)
app.post('/api/vietqr-webhook', asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const result = await processVietqrWebhookRequest(req.headers, req.body, process.env);
  res.status(result.status).json(result.payload);
}));

// Public runtime config for browser Supabase initialization (only validated public URL + Anon/Publishable Key; never private secrets)
app.get('/api/public-config', (_req: Request, res: Response) => {
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    process.env as Record<string, unknown>
  );
  const validated = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    supabaseUrl: validated.valid ? validated.url : '',
    supabaseAnonKey: validated.valid ? validated.anonKey : '',
  });
});

const MAX_ROUTER_CONTEXT_CHARS = 64;
const MAX_ROUTER_SPEAKER_HINT_CHARS = 800;
const KEY_CHECK_RATE_LIMIT_ACTIVE_MAX_REQ = 120;
const KEY_CHECK_RATE_LIMIT_EXPIRED_MAX_REQ = 30;
const KEY_CHECK_RATE_LIMIT_WINDOW_MS = 60_000;
const KEY_CHECK_RATE_LIMIT_MAP_MAX_KEYS = 500;

const expressKeyCheckRateLimitHits = new Map<string, number[]>();

function clampExpressRouterContext(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_ROUTER_CONTEXT_CHARS) : undefined;
}

function clampExpressRouterSpeakerHint(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_ROUTER_SPEAKER_HINT_CHARS) : undefined;
}

function checkExpressKeyCheckRateLimit(
  userId: string,
  maxReq: number,
  nowMs = Date.now()
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const cutoff = nowMs - KEY_CHECK_RATE_LIMIT_WINDOW_MS;
  if (expressKeyCheckRateLimitHits.size > KEY_CHECK_RATE_LIMIT_MAP_MAX_KEYS) {
    for (const [key, timestamps] of expressKeyCheckRateLimitHits.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        expressKeyCheckRateLimitHits.delete(key);
      } else {
        expressKeyCheckRateLimitHits.set(key, fresh);
      }
    }
  }
  const existing = expressKeyCheckRateLimitHits.get(userId) ?? [];
  const recent = existing.filter((t) => t > cutoff);
  if (recent.length >= maxReq) {
    expressKeyCheckRateLimitHits.set(userId, recent);
    const oldest = recent[0] ?? nowMs;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + KEY_CHECK_RATE_LIMIT_WINDOW_MS - nowMs) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }
  recent.push(nowMs);
  expressKeyCheckRateLimitHits.set(userId, recent);
  return { allowed: true };
}

// 0. Lightweight API Key Validation Endpoint (never logs or echoes the raw key)
app.post('/api/test-key', requireActiveAiUser, asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const auth = res.locals.activeAiUser as ActiveUserAuthSuccess | undefined;
  if (!auth) {
    res.status(401).json({ ok: false, error: 'Phiên xác thực không hợp lệ.' });
    return;
  }
  if (auth.role !== 'admin') {
    const maxReq = auth.isExpired
      ? KEY_CHECK_RATE_LIMIT_EXPIRED_MAX_REQ
      : KEY_CHECK_RATE_LIMIT_ACTIVE_MAX_REQ;
    const rateCheck = checkExpressKeyCheckRateLimit(auth.userId, maxReq);
    if (rateCheck.allowed === false) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      res.status(429).json({
        ok: false,
        code: 'KEY_CHECK_RATE_LIMITED',
        error: `Bạn đang kiểm tra API Key quá nhanh (tối đa ${maxReq} lượt/phút). Vui lòng thử lại sau ${rateCheck.retryAfterSec} giây.`,
        isRateLimit: true,
        retryAfterSec: rateCheck.retryAfterSec,
      });
      return;
    }
  }
  const customApiKey = extractRequestApiKey(req);
  if (!customApiKey && auth.role !== 'admin') {
    res.status(400).json({
      ok: false,
      code: 'API_KEY_REQUIRED',
      error: 'Vui lòng cung cấp API Key Gemini cá nhân (header x-gemini-api-key) để kiểm tra khóa.',
    });
    return;
  }
  const result = await serverTestGeminiApiKey(customApiKey);
  if (result.ok) {
    res.json({
      ok: true,
      message: result.message,
    });
    return;
  }
  res.status(result.status || 400).json({
    ok: false,
    error: result.error,
    detail: result.detail,
    rawError: result.rawError,
    isRateLimit: result.isRateLimit,
    isInvalidKey: result.isInvalidKey,
    isTransientOverload: result.isTransientOverload,
    modelAttempted: result.modelAttempted,
    retryAfterSec: result.retryAfterSec,
  });
}));

// 0B. List Available generateContent Models for the Active API Key (Pro-priority ranked + raw models for 15-min discovery)
app.post('/api/models/list', requireActiveAiUser, asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const auth = res.locals.activeAiUser as ActiveUserAuthSuccess | undefined;
  if (!auth) {
    res.status(401).json({ ok: false, error: 'Phiên xác thực không hợp lệ.' });
    return;
  }
  if (auth.role !== 'admin') {
    const maxReq = auth.isExpired
      ? KEY_CHECK_RATE_LIMIT_EXPIRED_MAX_REQ
      : KEY_CHECK_RATE_LIMIT_ACTIVE_MAX_REQ;
    const rateCheck = checkExpressKeyCheckRateLimit(auth.userId, maxReq);
    if (rateCheck.allowed === false) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      res.status(429).json({
        ok: false,
        code: 'KEY_CHECK_RATE_LIMITED',
        error: `Bạn đang kiểm tra API Key quá nhanh (tối đa ${maxReq} lượt/phút). Vui lòng thử lại sau ${rateCheck.retryAfterSec} giây.`,
        isRateLimit: true,
        retryAfterSec: rateCheck.retryAfterSec,
      });
      return;
    }
  }
  const customApiKey = extractRequestApiKey(req);
  if (!customApiKey && auth.role !== 'admin') {
    res.status(400).json({
      ok: false,
      code: 'API_KEY_REQUIRED',
      error: 'Vui lòng cung cấp API Key Gemini cá nhân (header x-gemini-api-key) để tải danh sách model.',
    });
    return;
  }
  try {
    const result = await serverListAvailableAnalysisModels(customApiKey);
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'listAvailableModels',
      contextKind: 'analysis',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// 1. Natural Spoken Khmer Scriptwriter & Translator
app.post('/api/translate', requireActiveAiUser, asyncHandler(async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  if (!(await enforceZeroConfigRouteAccess(req, res, { customApiKey, consumeSlot: true }))) {
    return;
  }
  try {
    const { inputText, context, voiceMode, analysisModel, strictModel, glossary } = (req.body ?? {}) as {
      inputText?: string;
      context?: string;
      voiceMode?: 'single' | 'dual';
      analysisModel?: string;
      strictModel?: boolean;
      glossary?: GlossaryEntry[];
    };
    const result = await serverTranslateVietnameseToKhmer(customApiKey, {
      inputText: typeof inputText === 'string' ? inputText : '',
      context: clampExpressRouterContext(context),
      voiceMode,
      analysisModel,
      strictModel: Boolean(strictModel || isStrictModelHeader(req)),
      clientManagedOverload: isClientManagedOverloadRequest(req),
      glossary: Array.isArray(glossary) ? sanitizeGlossaryEntries(glossary) : undefined,
    });
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'translateVietnameseToKhmer',
      contextKind: 'analysis',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// 1B. Multimodal Media Analysis (Inline Base64 <= ~12MB binary payload)
app.post(
  '/api/analyze-media',
  requireActiveAiUser,
  largeInlineMediaJsonParser,
  asyncHandler(async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    const {
      mediaBase64,
      mimeType,
      context,
      analysisModel,
      forcedSpeakerMode,
      usedAudioExtraction,
      originalFileSizeBytes,
      responseFormat,
      clientManagedRescue,
      excludeModels,
      preferStableFallbackModel,
      strictModel,
      purpose,
      speakerContextHint,
      visualKeyframes,
      mediaDurationSec,
      glossary,
    } = (req.body ?? {}) as {
      mediaBase64?: string;
      mimeType?: string;
      context?: string;
      analysisModel?: string;
      forcedSpeakerMode?: SpeakerDetectionMode;
      usedAudioExtraction?: boolean;
      originalFileSizeBytes?: number;
      responseFormat?: 'json_markdown' | 'plain_text';
      clientManagedRescue?: boolean;
      excludeModels?: string[];
      preferStableFallbackModel?: boolean;
      strictModel?: boolean;
      purpose?: ModelTaskPurpose;
      speakerContextHint?: string;
      visualKeyframes?: VisualKeyframe[];
      mediaDurationSec?: number;
      glossary?: GlossaryEntry[];
    };

    const safeExcludeModels = Array.isArray(excludeModels)
      ? excludeModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : [];

    const safeMediaDurationSec =
      typeof mediaDurationSec === 'number' && Number.isFinite(mediaDurationSec) && mediaDurationSec > 0
        ? mediaDurationSec
        : undefined;

    const approxPayloadBytes =
      typeof mediaBase64 === 'string' && mediaBase64.length > 0
        ? Math.max(
            Math.floor((mediaBase64.length * 3) / 4),
            typeof originalFileSizeBytes === 'number' && Number.isFinite(originalFileSizeBytes)
              ? originalFileSizeBytes
              : 0
          )
        : typeof originalFileSizeBytes === 'number' && Number.isFinite(originalFileSizeBytes)
          ? originalFileSizeBytes
          : undefined;

    if (
      !(await enforceZeroConfigRouteAccess(req, res, {
        customApiKey,
        consumeSlot: true,
        videoDurationSec: safeMediaDurationSec,
        payloadBytes: approxPayloadBytes,
        isMediaRoute: true,
      }))
    ) {
      return;
    }

    const result = await serverAnalyzeMediaInline(customApiKey, {
      mediaBase64: typeof mediaBase64 === 'string' ? mediaBase64 : '',
      mimeType,
      context: clampExpressRouterContext(context),
      analysisModel,
      forcedSpeakerMode,
      usedAudioExtraction,
      originalFileSizeBytes,
      responseFormat,
      clientManagedRescue,
      excludeModels: safeExcludeModels,
      preferStableFallbackModel,
      strictModel: Boolean(strictModel || isStrictModelHeader(req)),
      clientManagedOverload: isClientManagedOverloadRequest(req),
      purpose,
      speakerContextHint: clampExpressRouterSpeakerHint(speakerContextHint),
      visualKeyframes: Array.isArray(visualKeyframes) ? visualKeyframes : undefined,
      mediaDurationSec: safeMediaDurationSec,
      glossary: Array.isArray(glossary) ? sanitizeGlossaryEntries(glossary) : undefined,
    });
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'analyzeMediaInline',
      contextKind: 'analysis',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// 1B-2. Stage 1A (Smart Auto > 60s): Fast Audio Transcription & Speaker Diarization
app.post(
  '/api/transcribe-media',
  requireActiveAiUser,
  largeInlineMediaJsonParser,
  asyncHandler(async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    const {
      mediaBase64,
      mimeType,
      analysisModel,
      forcedSpeakerMode,
      speakerContextHint,
      strictModel,
      mediaDurationSec,
      visualKeyframes,
    } = (req.body ?? {}) as {
      mediaBase64?: string;
      mimeType?: string;
      analysisModel?: string;
      forcedSpeakerMode?: SpeakerDetectionMode;
      speakerContextHint?: string;
      strictModel?: boolean;
      mediaDurationSec?: number;
      visualKeyframes?: VisualKeyframe[];
    };

    const approxTranscribeBytes =
      typeof mediaBase64 === 'string' && mediaBase64.length > 0
        ? Math.floor((mediaBase64.length * 3) / 4)
        : undefined;

    if (
      !(await enforceZeroConfigRouteAccess(req, res, {
        customApiKey,
        consumeSlot: true,
        videoDurationSec:
          typeof mediaDurationSec === 'number' && Number.isFinite(mediaDurationSec)
            ? mediaDurationSec
            : undefined,
        payloadBytes: approxTranscribeBytes,
        isMediaRoute: true,
      }))
    ) {
      return;
    }

    const result = await serverTranscribeMediaAudioInline(customApiKey, {
      mediaBase64: typeof mediaBase64 === 'string' ? mediaBase64 : '',
      mimeType,
      analysisModel,
      forcedSpeakerMode,
      speakerContextHint: clampExpressRouterSpeakerHint(speakerContextHint),
      strictModel: Boolean(strictModel || isStrictModelHeader(req)),
      clientManagedOverload: isClientManagedOverloadRequest(req),
      visualKeyframes: Array.isArray(visualKeyframes) ? visualKeyframes : undefined,
    });
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'transcribeMediaAudioInline',
      contextKind: 'analysis',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// 1B-3. Stage 1B (Smart Auto > 60s): Pro Colloquial Khmer Translation from Transcript
app.post('/api/translate-transcript', requireActiveAiUser, asyncHandler(async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  if (!(await enforceZeroConfigRouteAccess(req, res, { customApiKey, consumeSlot: false }))) {
    return;
  }
  try {
    const {
      transcript,
      context,
      analysisModel,
      speakerContextHint,
      strictModel,
      glossary,
      inferCharactersFromTranscript,
      visualKeyframes,
      forcedSpeakerMode,
    } = (req.body ?? {}) as {
      transcript?: TranscribedMediaStageResult;
      context?: string;
      analysisModel?: string;
      speakerContextHint?: string;
      strictModel?: boolean;
      glossary?: GlossaryEntry[];
      inferCharactersFromTranscript?: boolean;
      visualKeyframes?: VisualKeyframe[];
      forcedSpeakerMode?: SpeakerDetectionMode;
    };

    const safeForcedMode: SpeakerDetectionMode | undefined =
      forcedSpeakerMode === 'single' || forcedSpeakerMode === 'duo'
        ? forcedSpeakerMode
        : undefined;

    const result = await serverTranslateTranscriptToKhmer(customApiKey, {
      transcript: transcript as TranscribedMediaStageResult,
      context: clampExpressRouterContext(context),
      analysisModel,
      speakerContextHint: clampExpressRouterSpeakerHint(speakerContextHint),
      strictModel: Boolean(strictModel || isStrictModelHeader(req)),
      clientManagedOverload: isClientManagedOverloadRequest(req),
      glossary: Array.isArray(glossary) ? sanitizeGlossaryEntries(glossary) : undefined,
      inferCharactersFromTranscript: Boolean(inferCharactersFromTranscript),
      visualKeyframes: Array.isArray(visualKeyframes) ? visualKeyframes.slice(0, 3) : undefined,
      forcedSpeakerMode: safeForcedMode,
    });
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'translateTranscriptToKhmer',
      contextKind: 'analysis',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// 1C. Multimodal Media Analysis via Gemini Files API (Raw binary upload up to 65MB)
app.post(
  '/api/analyze-media/upload',
  requireActiveAiUser,
  express.raw({ type: '*/*', limit: '65mb' }),
  asyncHandler(async (req: Request, res: Response) => {
    const customApiKey = extractRequestApiKey(req);
    if (
      !(await enforceZeroConfigRouteAccess(req, res, {
        customApiKey,
        consumeSlot: true,
        isMediaRoute: true,
        payloadBytes: Buffer.isBuffer(req.body) ? req.body.length : undefined,
      }))
    ) {
      return;
    }
    try {
      const bodyBuffer = req.body;
      if (!Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) {
        res.status(400).json({ error: 'Không nhận được dữ liệu file video/âm thanh.' });
        return;
      }

      const mimeInfo = resolveServerUploadMediaMime(
        req.header('x-media-mime-type'),
        req.header('content-type'),
        req.header('x-media-filename')
      );
      if (!mimeInfo) {
        res.status(400).json({
          error: 'Định dạng file video/âm thanh không hợp lệ hoặc chưa được hỗ trợ.',
        });
        return;
      }

      const rawForcedMode = req.header('x-forced-speaker-mode') || '';
      const safeForcedMode: SpeakerDetectionMode | undefined =
        rawForcedMode === 'single' || rawForcedMode === 'duo' ? rawForcedMode : undefined;
      const headerOrigSize = Number(req.header('x-original-file-size') || '0');
      const excludeModels = (req.header('x-exclude-models') || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);

      const rawPurpose = req.header('x-task-purpose')?.trim() || undefined;
      const rawSpeakerHintHeader = req.header('x-speaker-context-hint');
      let decodedSpeakerHint: string | undefined;
      if (rawSpeakerHintHeader) {
        try {
          decodedSpeakerHint = decodeURIComponent(rawSpeakerHintHeader);
        } catch {
          decodedSpeakerHint = rawSpeakerHintHeader;
        }
      }

      const glossaryFromHeader = parseGlossaryHeaderValue(req.header('x-glossary-json'));
      const headerMediaDurationSec = Number(req.header('x-media-duration-sec') || '0');
      const safeHeaderDurationSec =
        Number.isFinite(headerMediaDurationSec) && headerMediaDurationSec > 0
          ? headerMediaDurationSec
          : undefined;

      const result = await serverAnalyzeMediaFileUpload(customApiKey, {
        buffer: bodyBuffer,
        mimeInfo,
        context: clampExpressRouterContext(req.header('x-media-context')) || 'daily_family',
        analysisModel: req.header('x-analysis-model') || undefined,
        forcedSpeakerMode: safeForcedMode,
        usedAudioExtraction: req.header('x-used-audio-extraction') === '1',
        originalFileSizeBytes:
          Number.isFinite(headerOrigSize) && headerOrigSize > 0 ? headerOrigSize : undefined,
        responseFormat:
          req.header('x-response-format') === 'plain_text' ? 'plain_text' : 'json_markdown',
        clientManagedRescue: req.header('x-client-managed-rescue') === '1',
        excludeModels,
        preferStableFallbackModel: req.header('x-prefer-stable-model') === '1',
        strictModel: isStrictModelHeader(req),
        clientManagedOverload: isClientManagedOverloadRequest(req),
        purpose: rawPurpose as ModelTaskPurpose | undefined,
        speakerContextHint: clampExpressRouterSpeakerHint(decodedSpeakerHint),
        mediaDurationSec: safeHeaderDurationSec,
        glossary: glossaryFromHeader.length > 0 ? glossaryFromHeader : undefined,
      });
      res.json(result);
    } catch (err) {
      sendEngineError(res, err, {
        operation: 'analyzeMediaFileUpload',
        contextKind: 'analysis',
        usedCustomKey: Boolean(customApiKey),
      });
    }
  })
);

// 1D. Quick Audio+Visual Speaker Detection (Inline Base64 <= ~12MB)
app.post(
  '/api/detect-speakers',
  requireActiveAiUser,
  largeInlineMediaJsonParser,
  asyncHandler(async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  if (!(await enforceZeroConfigRouteAccess(req, res, { customApiKey, consumeSlot: false }))) {
    return;
  }
  try {
    const { mediaBase64, mimeType, analysisModel, strictModel, visualKeyframes } = (req.body ?? {}) as {
      mediaBase64?: string;
      mimeType?: string;
      analysisModel?: string;
      strictModel?: boolean;
      visualKeyframes?: VisualKeyframe[];
    };

    const result = await serverDetectMediaSpeakersInline(customApiKey, {
      mediaBase64: typeof mediaBase64 === 'string' ? mediaBase64 : '',
      mimeType,
      analysisModel,
      strictModel: Boolean(strictModel || isStrictModelHeader(req)),
      clientManagedOverload: isClientManagedOverloadRequest(req),
      visualKeyframes: Array.isArray(visualKeyframes) ? visualKeyframes : undefined,
    });
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'detectMediaSpeakersInline',
      contextKind: 'analysis',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// 1E. Quick Audio+Visual Speaker Detection via Gemini Files API (Raw binary upload up to 65MB)
app.post(
  '/api/detect-speakers/upload',
  requireActiveAiUser,
  express.raw({ type: '*/*', limit: '65mb' }),
  asyncHandler(async (req: Request, res: Response) => {
    const customApiKey = extractRequestApiKey(req);
    if (!(await enforceZeroConfigRouteAccess(req, res, { customApiKey, consumeSlot: false }))) {
      return;
    }
    try {
      const bodyBuffer = req.body;
      if (!Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) {
        res.status(400).json({ error: 'Không nhận được dữ liệu file video/âm thanh.' });
        return;
      }

      const mimeInfo = resolveServerUploadMediaMime(
        req.header('x-media-mime-type'),
        req.header('content-type'),
        req.header('x-media-filename')
      );
      if (!mimeInfo) {
        res.status(400).json({
          error: 'Định dạng file video/âm thanh không hợp lệ hoặc chưa được hỗ trợ.',
        });
        return;
      }

      const result = await serverDetectMediaSpeakersFileUpload(customApiKey, {
        buffer: bodyBuffer,
        mimeInfo,
        analysisModel: req.header('x-analysis-model') || undefined,
        strictModel: isStrictModelHeader(req),
        clientManagedOverload: isClientManagedOverloadRequest(req),
      });
      res.json(result);
    } catch (err) {
      sendEngineError(res, err, {
        operation: 'detectMediaSpeakersFileUpload',
        contextKind: 'analysis',
        usedCustomKey: Boolean(customApiKey),
      });
    }
  })
);

// 2. Smart Auto-Casting (Voice ID + Character Profile + Khmer Greeting)
app.post('/api/auto-cast', requireActiveAiUser, asyncHandler(async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  if (!(await enforceZeroConfigRouteAccess(req, res, { customApiKey, consumeSlot: false }))) {
    return;
  }
  try {
    const { lines, context, voiceMode, characterNames, analysisModel, strictModel } = (req.body ??
      {}) as {
      lines?: Array<{
        characterName: string;
        khmerText: string;
        vietnameseMeaning: string;
        emotion?: string;
      }>;
      context?: string;
      voiceMode?: 'single' | 'dual';
      characterNames?: string[];
      analysisModel?: string;
      strictModel?: boolean;
    };

    const result = await serverAutoCastCharacters(customApiKey, {
      lines: Array.isArray(lines) ? lines : [],
      context: clampExpressRouterContext(context),
      voiceMode,
      characterNames,
      analysisModel,
      strictModel: Boolean(strictModel || isStrictModelHeader(req)),
      clientManagedOverload: isClientManagedOverloadRequest(req),
    });
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'autoCastCharacters',
      contextKind: 'analysis',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// 3. Single-Speaker / Single-Line TTS (1-speaker combined, preview, or segmented per-line)
app.post('/api/tts/line', requireActiveAiUser, asyncHandler(async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  if (!(await enforceZeroConfigRouteAccess(req, res, { customApiKey, consumeSlot: false }))) {
    return;
  }
  try {
    const { text, voiceName, gender, style, expressive, ttsModel, pureTextOnly, strictModel } =
      (req.body ?? {}) as {
        text?: string;
        voiceName?: string;
        gender?: string;
        style?: string;
        expressive?: boolean;
        ttsModel?: string;
        pureTextOnly?: boolean;
        strictModel?: boolean;
      };

    const result = await serverSynthesizeSingleLineTts(customApiKey, {
      text: typeof text === 'string' ? text : '',
      voiceName,
      gender,
      style,
      expressive,
      ttsModel,
      pureTextOnly,
      strictModel: Boolean(strictModel || isStrictModelHeader(req)),
      clientManagedOverload: isClientManagedOverloadRequest(req),
    });
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'synthesizeSingleLineTts',
      contextKind: 'tts',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// 4. Combined 1-Request Dual-Speaker TTS (multiSpeakerVoiceConfig)
app.post('/api/tts/multispeaker', requireActiveAiUser, asyncHandler(async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  if (!(await enforceZeroConfigRouteAccess(req, res, { customApiKey, consumeSlot: false }))) {
    return;
  }
  try {
    const { lines, speakers, ttsModel, pureTextOnly, strictModel } = (req.body ?? {}) as {
      lines?: Array<{ speaker: string; speakerId?: string; text: string; style?: string }>;
      speakers?: Array<{ speaker: string; speakerId?: string; voiceName: string; gender?: string }>;
      ttsModel?: string;
      pureTextOnly?: boolean;
      strictModel?: boolean;
    };

    const result = await serverSynthesizeMultiSpeakerTts(customApiKey, {
      lines: Array.isArray(lines) ? lines : [],
      speakers: Array.isArray(speakers) ? speakers : [],
      ttsModel,
      pureTextOnly,
      strictModel: Boolean(strictModel || isStrictModelHeader(req)),
      clientManagedOverload: isClientManagedOverloadRequest(req),
    });
    res.json(result);
  } catch (err) {
    sendEngineError(res, err, {
      operation: 'synthesizeMultiSpeakerTts',
      contextKind: 'tts',
      usedCustomKey: Boolean(customApiKey),
    });
  }
}));

// Structured JSON error handler for /api/* (logs details server-side; hides 5xx details from clients)
app.use('/api', (err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (!err || res.headersSent) {
    next(err);
    return;
  }
  const errObj = err as { status?: number; statusCode?: number; type?: string; message?: string };
  const isPayloadTooLarge =
    errObj.type === 'entity.too.large' || errObj.status === 413 || errObj.statusCode === 413;
  const isBadJson =
    err instanceof SyntaxError ||
    errObj.type === 'entity.parse.failed' ||
    errObj.status === 400 ||
    errObj.statusCode === 400;
  const rawStatus = isPayloadTooLarge
    ? 413
    : isBadJson
      ? 400
      : typeof errObj.status === 'number'
        ? errObj.status
        : typeof errObj.statusCode === 'number'
          ? errObj.statusCode
          : 500;
  const status =
    Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;

  const rawMessage =
    typeof errObj.message === 'string' && errObj.message.trim().length > 0
      ? errObj.message
      : String(err);
  const rawStack = err instanceof Error && typeof err.stack === 'string' ? err.stack : undefined;
  console.error('[API_ERROR]', {
    requestId: res.locals.requestId,
    method: req.method,
    path: req.originalUrl?.split('?')[0] || req.path,
    status,
    type: errObj.type || (err instanceof Error ? err.name : typeof err),
    message: redactServerErrorText(rawMessage),
    ...(rawStack ? { stack: redactServerErrorText(rawStack) } : {}),
  });

  if (status === 413) {
    res.status(413).json({
      ok: false,
      error: 'Dung lượng dữ liệu gửi lên vượt giới hạn cho phép của máy chủ.',
      detail: errObj.message || 'Payload too large',
    });
    return;
  }
  if (status === 400) {
    res.status(400).json({
      ok: false,
      error: 'Dữ liệu JSON gửi lên không hợp lệ.',
      detail: errObj.message || 'Invalid JSON body',
    });
    return;
  }
  if (status < 500) {
    res.status(status).json({
      ok: false,
      error: errObj.message || 'Yêu cầu không hợp lệ.',
    });
    return;
  }
  res.status(status).json({
    ok: false,
    error: 'Lỗi xử lý nội bộ máy chủ.',
  });
});

async function startServer() {
  // Serve single-threaded @ffmpeg/core ESM assets locally (no @ffmpeg/core-mt, no SharedArrayBuffer required)
  const ffmpegCoreEsmDir = path.resolve(__dirname, 'node_modules/@ffmpeg/core/dist/esm');
  try {
    await fs.access(ffmpegCoreEsmDir);
    app.use(
      '/ffmpeg-core',
      express.static(ffmpegCoreEsmDir, {
        maxAge: '1d',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.wasm')) {
            res.setHeader('Content-Type', 'application/wasm');
          } else if (filePath.endsWith('.js')) {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          }
        },
      })
    );
  } catch {
    // @ffmpeg/core not available; Layer 2 browser MediaRecorder fallback remains active
  }

  // Return structured 404 JSON for unmatched /api/* routes before dev Vite or prod SPA catch-all
  app.use('/api', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ ok: false, error: 'API endpoint không tồn tại.' });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Khmer AI Voice Studio Pro server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
