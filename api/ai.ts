/**
 * Unified Vercel Serverless AI Router (`/api/ai?op=...`)
 * Handles all Gemini analysis, translation, casting, speaker detection, and TTS routes
 * on Vercel Production so 0-Config trial mode and server-proxied AI requests never 404.
 *
 * Security invariants:
 * - Strictly requires `POST` and an allowlisted `?op=` parameter.
 * - Verifies active user authentication via `verifyActiveUserRequest` before every operation.
 * - Enforces backend 0-Config trial limits (`<= 3` short videos `<= 60s`) via `enforceZeroConfigTrialAccess`.
 * - Never logs or echoes `GEMINI_API_KEY` or user `x-gemini-api-key`.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import {
  verifyActiveUserRequest,
  type ActiveUserAuthSuccess,
} from '../server/adminAuthGuard.ts';
import {
  formatServerGeminiError,
  serverAnalyzeMediaInline,
  serverAutoCastCharacters,
  serverDetectMediaSpeakersInline,
  serverListAvailableAnalysisModels,
  serverSynthesizeMultiSpeakerTts,
  serverSynthesizeSingleLineTts,
  serverTestGeminiApiKey,
  serverTranscribeMediaAudioInline,
  serverTranslateTranscriptToKhmer,
  serverTranslateVietnameseToKhmer,
  type TranscribedMediaStageResult,
} from '../server/geminiEngine.ts';
import {
  getGeminiFreeBudgetStatus,
  isStrictGeminiBudgetEnforcementEnabled,
  manageGeminiJobSlot,
  reserveGeminiFreeBudget,
  setGeminiProjectOpsBlock,
} from '../server/geminiFreeBudget.ts';
import { azureTranslateTranscript, azureSynthesizeKhmer, canUseFreeAiProviders, getFreeAiQuotaStatus, FreeAiProviderError } from '../server/freeAiProviders.ts';
import { enforceZeroConfigTrialAccess } from '../server/zeroConfigTrialGuard.ts';
import type { GlossaryEntry, SpeakerDetectionMode, VisualKeyframe } from '../src/types.ts';
import type { ModelTaskPurpose } from '../src/utils/geminiModelSelector.ts';
import { sanitizeGlossaryEntries } from '../src/utils/glossary.ts';

export const config = {
  maxDuration: 60,
};

const MAX_JSON_BODY_BYTES = 4.2 * 1024 * 1024; // 4.2 MB ceiling (stays safely under Vercel's 4.5 MB body limit)
const OVERSIZED_BODY_ERROR =
  'Dung lượng dữ liệu gửi lên vượt giới hạn 4.2MB của Vercel. Vui lòng nén nhỏ hoặc chia ngắn nội dung.';

export type AiRouterOperation =
  | 'test-key'
  | 'models-list'
  | 'translate'
  | 'analyze-media'
  | 'transcribe-media'
  | 'translate-transcript'
  | 'detect-speakers'
  | 'auto-cast'
  | 'tts-line'
  | 'tts-multispeaker'
  | 'free-provider';

const ALLOWED_OPERATIONS = new Set<AiRouterOperation>([
  'test-key',
  'models-list',
  'translate',
  'analyze-media',
  'transcribe-media',
  'translate-transcript',
  'detect-speakers',
  'auto-cast',
  'tts-line',
  'tts-multispeaker',
  'free-provider',
]);

export interface VercelLikeRequest extends IncomingMessage {
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
}

export interface VercelLikeResponse extends ServerResponse {
  status?: (code: number) => VercelLikeResponse;
  json?: (payload: unknown) => void;
}

function sendJson(res: VercelLikeResponse, statusCode: number, payload: unknown): void {
  res.setHeader('Cache-Control', 'no-store');
  if (typeof res.status === 'function') {
    const statusRes = res.status(statusCode);
    if (typeof statusRes?.json === 'function') {
      statusRes.json(payload);
      return;
    }
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function readHeader(req: IncomingMessage, name: string): string {
  const lower = name.toLowerCase();
  const raw = req.headers[lower];
  if (Array.isArray(raw)) return (raw[0] || '').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

function extractRequestApiKey(req: IncomingMessage): string | null {
  const headerVal = readHeader(req, 'x-gemini-api-key');
  if (headerVal.length > 0 && headerVal.length <= 256 && !/[\r\n]/.test(headerVal)) {
    return headerVal;
  }
  return null;
}

function resolveOperation(req: VercelLikeRequest): AiRouterOperation | null {
  let rawOp = '';
  const queryOp = req.query?.op;
  if (Array.isArray(queryOp)) {
    rawOp = (queryOp[0] || '').trim().toLowerCase();
  } else if (typeof queryOp === 'string') {
    rawOp = queryOp.trim().toLowerCase();
  }

  if (!rawOp && typeof req.url === 'string') {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      rawOp = (parsed.searchParams.get('op') || '').trim().toLowerCase();
    } catch {
      rawOp = '';
    }
  }

  if (ALLOWED_OPERATIONS.has(rawOp as AiRouterOperation)) {
    return rawOp as AiRouterOperation;
  }
  return null;
}

async function readJsonBody(
  req: VercelLikeRequest
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413; error: string }> {
  const headerContentLength = Number(readHeader(req, 'content-length') || '0');
  if (Number.isFinite(headerContentLength) && headerContentLength > MAX_JSON_BODY_BYTES) {
    return {
      ok: false,
      status: 413,
      error: OVERSIZED_BODY_ERROR,
    };
  }

  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > MAX_JSON_BODY_BYTES) {
        return { ok: false, status: 413, error: OVERSIZED_BODY_ERROR };
      }
      const rawStr = req.body.toString('utf8');
      if (!rawStr.trim()) return { ok: true, data: {} };
      try {
        const parsed = JSON.parse(rawStr);
        return {
          ok: true,
          data: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {},
        };
      } catch {
        return { ok: false, status: 400, error: 'Dữ liệu JSON gửi lên không hợp lệ.' };
      }
    }
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_JSON_BODY_BYTES) {
        return { ok: false, status: 413, error: OVERSIZED_BODY_ERROR };
      }
      if (!req.body.trim()) return { ok: true, data: {} };
      try {
        const parsed = JSON.parse(req.body);
        return {
          ok: true,
          data: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {},
        };
      } catch {
        return { ok: false, status: 400, error: 'Dữ liệu JSON gửi lên không hợp lệ.' };
      }
    }
    if (typeof req.body === 'object') {
      try {
        if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > MAX_JSON_BODY_BYTES) {
          return { ok: false, status: 413, error: OVERSIZED_BODY_ERROR };
        }
      } catch {
        return { ok: false, status: 400, error: 'Dữ liệu JSON gửi lên không hợp lệ.' };
      }
      return { ok: true, data: req.body as Record<string, unknown> };
    }
    return { ok: true, data: {} };
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        return {
          ok: false,
          status: 413,
          error: OVERSIZED_BODY_ERROR,
        };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, status: 400, error: 'Không thể đọc dữ liệu yêu cầu.' };
  }

  if (chunks.length === 0) {
    return { ok: true, data: {} };
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return { ok: true, data: {} };

  try {
    const parsed = JSON.parse(text);
    return {
      ok: true,
      data: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {},
    };
  } catch {
    return { ok: false, status: 400, error: 'Dữ liệu JSON gửi lên không hợp lệ.' };
  }
}

function sendEngineError(
  res: VercelLikeResponse,
  err: unknown,
  options: {
    operation: string;
    contextKind: 'analysis' | 'tts';
    usedCustomKey: boolean;
  }
): void {
  const formatted = formatServerGeminiError(err, options);
  sendJson(res, formatted.status, {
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

async function enforceZeroConfigForVercel(
  req: VercelLikeRequest,
  res: VercelLikeResponse,
  auth: ActiveUserAuthSuccess,
  options: {
    customApiKey: string | null;
    consumeSlot: boolean;
    videoDurationSec?: number;
    payloadBytes?: number;
    isMediaRoute?: boolean;
  }
): Promise<boolean> {
  const headerDuration = Number(readHeader(req, 'x-media-duration-sec') || '0');
  const resolvedDuration =
    typeof options.videoDurationSec === 'number' &&
    Number.isFinite(options.videoDurationSec) &&
    options.videoDurationSec > 0
      ? options.videoDurationSec
      : Number.isFinite(headerDuration) && headerDuration > 0
        ? headerDuration
        : undefined;

  const headerContentLength = Number(readHeader(req, 'content-length') || '0');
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
    jobId: readHeader(req, 'x-zero-config-job-id') || undefined,
    videoDurationSec: resolvedDuration,
    payloadBytes: resolvedPayloadBytes,
    isMediaRoute: options.isMediaRoute,
    env: process.env,
  });

  if (access.allowed === false) {
    sendJson(res, access.status, {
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

const MAX_ROUTER_CONTEXT_CHARS = 64;
const MAX_ROUTER_SPEAKER_HINT_CHARS = 800;
const KEY_CHECK_RATE_LIMIT_ACTIVE_MAX_REQ = 120;
const KEY_CHECK_RATE_LIMIT_EXPIRED_MAX_REQ = 30;
const KEY_CHECK_RATE_LIMIT_WINDOW_MS = 60_000;
const KEY_CHECK_RATE_LIMIT_MAP_MAX_KEYS = 500;

const keyCheckRateLimitHits = new Map<string, number[]>();

export function resetKeyCheckRateLimitForTesting(): void {
  keyCheckRateLimitHits.clear();
}

function clampRouterContext(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_ROUTER_CONTEXT_CHARS) : undefined;
}

function clampRouterSpeakerHint(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_ROUTER_SPEAKER_HINT_CHARS) : undefined;
}

function checkAndRecordKeyCheckRateLimit(
  userId: string,
  maxReq: number,
  nowMs = Date.now()
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const cutoff = nowMs - KEY_CHECK_RATE_LIMIT_WINDOW_MS;
  if (keyCheckRateLimitHits.size > KEY_CHECK_RATE_LIMIT_MAP_MAX_KEYS) {
    for (const [key, timestamps] of keyCheckRateLimitHits.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        keyCheckRateLimitHits.delete(key);
      } else {
        keyCheckRateLimitHits.set(key, fresh);
      }
    }
  }
  const existing = keyCheckRateLimitHits.get(userId) ?? [];
  const recent = existing.filter((t) => t > cutoff);
  if (recent.length >= maxReq) {
    keyCheckRateLimitHits.set(userId, recent);
    const oldest = recent[0] ?? nowMs;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + KEY_CHECK_RATE_LIMIT_WINDOW_MS - nowMs) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }
  recent.push(nowMs);
  keyCheckRateLimitHits.set(userId, recent);
  return { allowed: true };
}

export default async function handler(
  req: VercelLikeRequest,
  res: VercelLikeResponse
): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return;
  }

  const op = resolveOperation(req);
  if (!op) {
    sendJson(res, 400, {
      ok: false,
      code: 'INVALID_OPERATION',
      error: 'Tham số ?op= không hợp lệ cho /api/ai.',
    });
    return;
  }

  const auth = await verifyActiveUserRequest(req.headers, process.env, {
    enforceRateLimit: false,
    requireSessionToken: op !== 'test-key',
    allowExpired: op === 'test-key',
  });
  if (auth.ok === false) {
    sendJson(res, auth.status, {
      ok: false,
      code: auth.code,
      error: auth.error,
      ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
    });
    return;
  }

  const parsedBody = await readJsonBody(req);
  if (parsedBody.ok === false) {
    sendJson(res, parsedBody.status, {
      ok: false,
      error: parsedBody.error,
    });
    return;
  }

  const body = parsedBody.data;
  const customApiKey = extractRequestApiKey(req);
  const strictModelHeader = readHeader(req, 'x-strict-model') === '1';
  const clientManagedOverload = readHeader(req, 'x-client-managed-overload') === '1';

  if (op === 'test-key' || op === 'models-list') {
    if (auth.role !== 'admin') {
      const maxReq = auth.isExpired
        ? KEY_CHECK_RATE_LIMIT_EXPIRED_MAX_REQ
        : KEY_CHECK_RATE_LIMIT_ACTIVE_MAX_REQ;
      const rateCheck = checkAndRecordKeyCheckRateLimit(auth.userId, maxReq);
      if (rateCheck.allowed === false) {
        res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
        sendJson(res, 429, {
          ok: false,
          code: 'KEY_CHECK_RATE_LIMITED',
          error: `Bạn đang kiểm tra API Key quá nhanh (tối đa ${maxReq} lượt/phút). Vui lòng thử lại sau ${rateCheck.retryAfterSec} giây.`,
          isRateLimit: true,
          retryAfterSec: rateCheck.retryAfterSec,
        });
        return;
      }
    }
    if (!customApiKey && auth.role !== 'admin') {
      sendJson(res, 400, {
        ok: false,
        code: 'API_KEY_REQUIRED',
        error:
          op === 'test-key'
            ? 'Vui lòng cung cấp API Key Gemini cá nhân (header x-gemini-api-key) để kiểm tra khóa.'
            : 'Vui lòng cung cấp API Key Gemini cá nhân (header x-gemini-api-key) để tải danh sách model.',
      });
      return;
    }
  }

  switch (op) {
    case 'free-provider': {
      if (!canUseFreeAiProviders(auth)) {
        sendJson(res, 403, { error: 'Nguồn API dự phòng dành cho tài khoản Pro/Agency hoặc Admin đang hoạt động.', code: 'FREE_PROVIDER_DENIED' });
        return;
      }
      try {
        const enforceStrictBudget = isStrictGeminiBudgetEnforcementEnabled(process.env);
        if (body.task === 'gemini-quota-status') {
          if (!enforceStrictBudget) {
            sendJson(res, 200, { managed: false, source: 'unknown' });
            return;
          }
          sendJson(res, 200, await getGeminiFreeBudgetStatus(auth,body.keySha256,undefined,undefined,body.candidateHashes));
        } else if (body.task === 'gemini-reserve') {
          if (!enforceStrictBudget) {
            sendJson(res, 200, { allowed: true });
            return;
          }
          sendJson(res, 200, await reserveGeminiFreeBudget(auth,body.keySha256,body.model));
        } else if (body.task === 'gemini-ops-block') {
          sendJson(res,200,await setGeminiProjectOpsBlock(auth,body.keySha256,body.blocked));
        } else if (body.task === 'gemini-ops-job') {
          if (!enforceStrictBudget) {
            sendJson(res, 200, { allowed: true });
            return;
          }
          sendJson(res,200,await manageGeminiJobSlot(auth,body.keySha256,body.jobId,body.action));
        } else if (body.task === 'free-provider-budget-status') {
          sendJson(res, 200, await getFreeAiQuotaStatus(auth));
        } else if (body.task === 'translate-transcript') {
          const result = await azureTranslateTranscript(auth, body.transcript as TranscribedMediaStageResult);
          sendJson(res, 200, result);
        } else if (body.task === 'tts-line') {
          const result = await azureSynthesizeKhmer(auth, [{
            text: typeof body.text === 'string' ? body.text : '',
            gender: typeof body.gender === 'string' ? body.gender : undefined,
          }]);
          sendJson(res, 200, result);
        } else if (body.task === 'tts-multispeaker') {
          const rows = Array.isArray(body.lines) ? body.lines : [];
          const speakers = Array.isArray(body.speakers) ? body.speakers : [];
          const lines = rows.map(row => ({
            text: typeof row?.text === 'string' ? row.text : '',
            gender: speakers.find(speaker => speaker?.speaker === row?.speaker)?.gender,
          }));
          const result = await azureSynthesizeKhmer(auth, lines);
          sendJson(res, 200, result);
        } else {
          sendJson(res, 400, {error:'Tác vụ Azure không hợp lệ.',code:'INVALID_OPERATION'});
        }
      } catch (err) {
        if (err instanceof FreeAiProviderError) {
          sendJson(res, err.status, {error:err.message,code:err.code,isRateLimit:err.status===429,retryAfterSec:err.retryAfterSec});
        } else {
          // Do not return Azure/Supabase credentials or raw upstream payloads.
          sendJson(res, 503, {error:'Nguồn Azure tạm thời không phản hồi.',code:'FREE_PROVIDER_UPSTREAM'});
        }
      }
      return;
    }

    case 'test-key': {
      const result = await serverTestGeminiApiKey(customApiKey);
      if (result.ok) {
        sendJson(res, 200, {
          ok: true,
          message: result.message,
        });
        return;
      }
      sendJson(res, result.status || 400, {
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
      return;
    }

    case 'models-list': {
      try {
        const result = await serverListAvailableAnalysisModels(customApiKey);
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'listAvailableModels',
          contextKind: 'analysis',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }

    case 'translate': {
      if (!(await enforceZeroConfigForVercel(req, res, auth, { customApiKey, consumeSlot: true }))) {
        return;
      }
      try {
        const { inputText, context, voiceMode, analysisModel, strictModel, glossary } = body as {
          inputText?: string;
          context?: string;
          voiceMode?: 'single' | 'dual';
          analysisModel?: string;
          strictModel?: boolean;
          glossary?: GlossaryEntry[];
        };
        const result = await serverTranslateVietnameseToKhmer(customApiKey, {
          inputText: typeof inputText === 'string' ? inputText : '',
          context: clampRouterContext(context),
          voiceMode,
          analysisModel,
          strictModel: Boolean(strictModel || strictModelHeader),
          clientManagedOverload,
          glossary: Array.isArray(glossary) ? sanitizeGlossaryEntries(glossary) : undefined,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'translateVietnameseToKhmer',
          contextKind: 'analysis',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }

    case 'analyze-media': {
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
        } = body as {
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
          typeof mediaDurationSec === 'number' &&
          Number.isFinite(mediaDurationSec) &&
          mediaDurationSec > 0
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
          !(await enforceZeroConfigForVercel(req, res, auth, {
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
          context: clampRouterContext(context),
          analysisModel,
          forcedSpeakerMode,
          usedAudioExtraction,
          originalFileSizeBytes,
          responseFormat,
          clientManagedRescue,
          excludeModels: safeExcludeModels,
          preferStableFallbackModel,
          strictModel: Boolean(strictModel || strictModelHeader),
          clientManagedOverload,
          purpose,
          speakerContextHint: clampRouterSpeakerHint(speakerContextHint),
          visualKeyframes: Array.isArray(visualKeyframes) ? visualKeyframes : undefined,
          mediaDurationSec: safeMediaDurationSec,
          glossary: Array.isArray(glossary) ? sanitizeGlossaryEntries(glossary) : undefined,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'analyzeMediaInline',
          contextKind: 'analysis',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }

    case 'transcribe-media': {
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
        } = body as {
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
          !(await enforceZeroConfigForVercel(req, res, auth, {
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
          speakerContextHint: clampRouterSpeakerHint(speakerContextHint),
          strictModel: Boolean(strictModel || strictModelHeader),
          clientManagedOverload,
          visualKeyframes: Array.isArray(visualKeyframes) ? visualKeyframes : undefined,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'transcribeMediaAudioInline',
          contextKind: 'analysis',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }

    case 'translate-transcript': {
      if (
        !(await enforceZeroConfigForVercel(req, res, auth, {
          customApiKey,
          consumeSlot: false,
        }))
      ) {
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
        } = body as {
          transcript?: TranscribedMediaStageResult;
          context?: string;
          analysisModel?: string;
          speakerContextHint?: string;
          strictModel?: boolean;
          glossary?: GlossaryEntry[];
          inferCharactersFromTranscript?: boolean;
          visualKeyframes?: VisualKeyframe[];
          forcedSpeakerMode?: 'single' | 'duo';
        };

        const safeForcedMode =
          forcedSpeakerMode === 'single' || forcedSpeakerMode === 'duo'
            ? forcedSpeakerMode
            : undefined;

        const result = await serverTranslateTranscriptToKhmer(customApiKey, {
          transcript: transcript as TranscribedMediaStageResult,
          context: clampRouterContext(context),
          analysisModel,
          speakerContextHint: clampRouterSpeakerHint(speakerContextHint),
          strictModel: Boolean(strictModel || strictModelHeader),
          clientManagedOverload,
          glossary: Array.isArray(glossary) ? sanitizeGlossaryEntries(glossary) : undefined,
          inferCharactersFromTranscript: Boolean(inferCharactersFromTranscript),
          visualKeyframes: Array.isArray(visualKeyframes) ? visualKeyframes.slice(0, 3) : undefined,
          forcedSpeakerMode: safeForcedMode,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'translateTranscriptToKhmer',
          contextKind: 'analysis',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }

    case 'detect-speakers': {
      if (
        !(await enforceZeroConfigForVercel(req, res, auth, {
          customApiKey,
          consumeSlot: false,
        }))
      ) {
        return;
      }
      try {
        const { mediaBase64, mimeType, analysisModel, strictModel, visualKeyframes } = body as {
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
          strictModel: Boolean(strictModel || strictModelHeader),
          clientManagedOverload,
          visualKeyframes: Array.isArray(visualKeyframes) ? visualKeyframes : undefined,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'detectMediaSpeakersInline',
          contextKind: 'analysis',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }

    case 'auto-cast': {
      if (
        !(await enforceZeroConfigForVercel(req, res, auth, {
          customApiKey,
          consumeSlot: false,
        }))
      ) {
        return;
      }
      try {
        const { lines, context, voiceMode, characterNames, analysisModel, strictModel } = body as {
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
          context: clampRouterContext(context),
          voiceMode,
          characterNames,
          analysisModel,
          strictModel: Boolean(strictModel || strictModelHeader),
          clientManagedOverload,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'autoCastCharacters',
          contextKind: 'analysis',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }

    case 'tts-line': {
      if (
        !(await enforceZeroConfigForVercel(req, res, auth, {
          customApiKey,
          consumeSlot: false,
        }))
      ) {
        return;
      }
      try {
        const { text, voiceName, gender, style, expressive, ttsModel, pureTextOnly, strictModel } =
          body as {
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
          strictModel: Boolean(strictModel || strictModelHeader),
          clientManagedOverload,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'synthesizeSingleLineTts',
          contextKind: 'tts',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }

    case 'tts-multispeaker': {
      if (
        !(await enforceZeroConfigForVercel(req, res, auth, {
          customApiKey,
          consumeSlot: false,
        }))
      ) {
        return;
      }
      try {
        const { lines, speakers, ttsModel, pureTextOnly, strictModel } = body as {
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
          strictModel: Boolean(strictModel || strictModelHeader),
          clientManagedOverload,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendEngineError(res, err, {
          operation: 'synthesizeMultiSpeakerTts',
          contextKind: 'tts',
          usedCustomKey: Boolean(customApiKey),
        });
      }
      return;
    }
  }
}
