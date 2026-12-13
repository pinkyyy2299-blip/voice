import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';
import {
  buildInitialModelQueue,
  buildInitialTtsModelQueue,
  extractTransientStatusCode,
  isModelNotFoundError,
  isTransientUnavailableError,
  normalizeModelId,
  parsePcmSampleRateFromMime,
  sanitizeRawApiError,
  selectRankedGenerateContentModels,
  selectRankedTtsModels,
  selectStableRescueModels,
  type RawGeminiModelInfo,
} from './src/utils/modelSelector.ts';
import { sanitizeServerSpeakerDetectionJson } from './src/utils/speakerDetection.ts';
import {
  formatMediaDiagnosticsRawError,
  normalizeMediaAnalysisPayload,
  parsePlainTextDialogueFallback,
  type MediaAnalysisAttemptDiagnostic,
  type MediaDiagnosticPayload,
} from './src/utils/mediaResponseParser.ts';
import { resolveSupabasePublicEnv } from './src/utils/supabaseEnv.ts';
import {
  createSilentWavBase64,
  hasPronounceableContent,
  resolveSafeTtsVoice,
  sanitizeTtsText,
} from './src/utils/ttsHelpers.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

type GenerateContentFn = GoogleGenAI['models']['generateContent'];

// Lazy-initialized caches for the optional server environment key.
// Never instantiate GoogleGenAI at module scope so server startup never warns/fails when GEMINI_API_KEY is unset (BYOK mode).
let cachedDefaultTextKey: string | null = null;
let cachedDefaultTextAi: GoogleGenAI | null = null;
let cachedDefaultTtsKey: string | null = null;
let cachedDefaultTtsAi: GoogleGenAI | null = null;

function createMissingApiKeyError(): Error & { status?: number } {
  const err = new Error(
    'Thiếu khóa API Gemini. Vui lòng thêm API Key cá nhân trong Quản lý API Key hoặc cấu hình GEMINI_API_KEY trên máy chủ.'
  ) as Error & { status?: number };
  err.status = 401;
  return err;
}

const TTS_MODEL_ALLOWLIST = new Set([
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-pro-preview-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
]);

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

function attachModelAttempted(err: unknown, modelId: string): unknown {
  if (err && typeof err === 'object') {
    (err as { modelAttempted?: string }).modelAttempted = modelId;
    return err;
  }
  const wrapped = new Error(String(err));
  (wrapped as { modelAttempted?: string }).modelAttempted = modelId;
  return wrapped;
}

function getTextClient(customApiKey: string | null): GoogleGenAI {
  const trimmedCustom = customApiKey?.trim() || '';
  if (trimmedCustom) {
    return new GoogleGenAI({
      apiKey: trimmedCustom,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  const envKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!envKey) {
    throw createMissingApiKeyError();
  }
  if (!cachedDefaultTextAi || cachedDefaultTextKey !== envKey) {
    cachedDefaultTextKey = envKey;
    cachedDefaultTextAi = new GoogleGenAI({
      apiKey: envKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedDefaultTextAi;
}

function getTtsClient(customApiKey: string | null): GoogleGenAI {
  const trimmedCustom = customApiKey?.trim() || '';
  if (trimmedCustom) {
    return new GoogleGenAI({
      apiKey: trimmedCustom,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  const envKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!envKey) {
    throw createMissingApiKeyError();
  }
  if (!cachedDefaultTtsAi || cachedDefaultTtsKey !== envKey) {
    cachedDefaultTtsKey = envKey;
    cachedDefaultTtsAi = new GoogleGenAI({
      apiKey: envKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedDefaultTtsAi;
}

const CONTEXT_DESCRIPTIONS: Record<string, string> = {
  daily_family:
    'Đời thường / Gia đình Campuchia: ấm áp, gần gũi, xưng hô tự nhiên theo vai vế gia đình/hàng xóm (បង/អូន, ពូ/មីង, លោកតា/លោកយាយ, ប៉ា/ម៉ាក់, កូន...).',
  market_sales:
    'Chợ / Bán hàng Campuchia: niềm nở, nhanh nhẹn, mời chào và trả giá tự nhiên như ở chợ Phnom Penh (បង/អូន, មីង/ពូ, ចាស៎/បាទ, លក់ធូរៗ, ថែមឲ្យ...).',
  close_friends:
    'Bạn bè thân thiết: cực kỳ thoải mái, dí dỏm, xưng hô thân mật (គ្នា/ឯង, អញ/ឯង hoặc ខ្ញុំ/ឯង, សម្លាញ់, អា...), nhiều từ đệm khẩu ngữ.',
  folktale:
    'Kể chuyện dân gian Khmer: giàu hình ảnh, nhịp điệu cuốn hút, giữ giọng kể truyền cảm gần gũi kết hợp lời thoại nhân vật sống động.',
  friendly_review:
    'Review / Quảng cáo gần gũi (TikTok/Facebook/YouTube): chân thật, bắt tai, xưng hô thân thiện (បងប្អូន, អ្នកទាំងអស់គ្នា, ខ្ញុំ/អូន, ពិតជាឆ្ងាញ់ហ្មង...).',
};

const VALID_VOICES = new Set([
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Aoede',
  'Zephyr',
  'Leda',
  'Orus',
]);

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 2, delayMs = 2000): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
      // Do NOT retry 429 locally in server loop so client-side BYOK key auto-rotation triggers immediately!
      const isTransientServer = isTransientUnavailableError(err);
      if (!isTransientServer || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

async function discoverAvailableModelsForClient(
  client: GoogleGenAI
): Promise<RawGeminiModelInfo[]> {
  const collected: RawGeminiModelInfo[] = [];
  const pager = await client.models.list({ config: { pageSize: 100 } });
  for await (const item of pager) {
    collected.push({
      name: item.name,
      supportedActions: item.supportedActions,
    });
    if (collected.length >= 100) break;
  }
  return collected;
}

interface ModelFallbackResult {
  response: Awaited<ReturnType<GenerateContentFn>>;
  modelUsed: string;
  autoFallbackUsed: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

function sanitizeConfigForModel(
  candidateModel: string,
  config: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!config) return undefined;
  if (!candidateModel.toLowerCase().startsWith('gemini-4-')) {
    return config;
  }
  // Gemini 4 models reject deprecated sampling parameters (temperature/topP/topK/candidateCount)
  // as well as legacy thinkingConfig.thinkingBudget (they use thinkingLevel instead).
  const {
    temperature: _t,
    topP: _p,
    topK: _k,
    candidateCount: _c,
    thinkingConfig,
    ...rest
  } = config;
  if (thinkingConfig && typeof thinkingConfig === 'object' && !Array.isArray(thinkingConfig)) {
    const { thinkingBudget: _tb, ...cleanThinking } = thinkingConfig as Record<string, unknown>;
    if (Object.keys(cleanThinking).length > 0) {
      rest.thinkingConfig = cleanThinking;
    }
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
}

async function generateWithModelFallback(
  client: GoogleGenAI,
  params: Omit<Parameters<GenerateContentFn>[0], 'model'>,
  preferredModel?: string,
  clientManagedOverload = false,
  excludeModels: string[] = []
): Promise<ModelFallbackResult> {
  const excludedSet = new Set(
    excludeModels.map((m) => normalizeModelId(m).toLowerCase()).filter(Boolean)
  );
  const queue = buildInitialModelQueue(preferredModel).filter(
    (m) => !excludedSet.has(m.toLowerCase())
  );
  if (queue.length === 0) {
    queue.push(...buildInitialModelQueue(preferredModel));
  }
  const initialModel = queue[0];
  const tried = new Set<string>(excludeModels.map((m) => normalizeModelId(m)).filter(Boolean));
  let discoveredOnce = false;
  let sawNotFound = false;
  let sawOverload = false;
  let attempts = 0;
  const MAX_MODEL_ATTEMPTS = 6;
  let lastError: unknown;

  while (queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
    const candidateModel = queue.shift()!;
    if (tried.has(candidateModel)) continue;
    tried.add(candidateModel);
    attempts++;

    try {
      const safeConfig = sanitizeConfigForModel(
        candidateModel,
        params.config as Record<string, unknown> | undefined
      );
      const response = await withRetry(
        () =>
          client.models.generateContent({
            ...params,
            ...(safeConfig ? { config: safeConfig } : { config: undefined }),
            model: candidateModel,
          }),
        clientManagedOverload ? 1 : 2,
        2000
      );
      const switched = candidateModel !== initialModel;
      return {
        response,
        modelUsed: candidateModel,
        autoFallbackUsed: switched,
        fallbackReason: switched
          ? sawNotFound
            ? 'not_found'
            : sawOverload
              ? 'overload'
              : 'not_found'
          : undefined,
      };
    } catch (err: unknown) {
      lastError = attachModelAttempted(err, candidateModel);

      // On 404 / NOT_FOUND: dynamically discover available generateContent models for THIS key & prioritize them first
      if (isModelNotFoundError(err)) {
        sawNotFound = true;
        if (!discoveredOnce) {
          discoveredOnce = true;
          try {
            const rawModels = await discoverAvailableModelsForClient(client);
            const ranked = selectRankedGenerateContentModels(rawModels, tried);
            if (ranked.length > 0) {
              const remainingStatic = queue.filter((m) => !ranked.includes(m));
              queue.length = 0;
              queue.push(...ranked, ...remainingStatic);
            }
          } catch {
            // If listing models fails, continue with any remaining static fallbacks in queue
          }
        }
        if (queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
          continue;
        }
        throw lastError;
      }

      // On 503/500/504 transient overload:
      // - If client manages overload, fail fast with modelAttempted so UI shows live retry status & model-switch Toast.
      // - Otherwise (direct API call), advance to next model candidate server-side.
      if (isTransientUnavailableError(err)) {
        sawOverload = true;
        if (!clientManagedOverload && queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
          continue;
        }
        throw lastError;
      }

      throw lastError;
    }
  }

  throw lastError ?? new Error('Không tìm thấy Model Gemini khả dụng cho yêu cầu này.');
}

async function generateTtsWithModelFallback(
  client: GoogleGenAI,
  requestedModel: string | undefined,
  fallbackModel: string,
  buildRequestForModel: (
    modelId: string
  ) => Omit<Parameters<GenerateContentFn>[0], 'model'>,
  clientManagedOverload = false
): Promise<ModelFallbackResult> {
  const safeRequested =
    requestedModel && requestedModel !== 'auto' && TTS_MODEL_ALLOWLIST.has(requestedModel)
      ? requestedModel
      : undefined;
  const queue = buildInitialTtsModelQueue(safeRequested, fallbackModel);
  const initialModel = queue[0];
  const tried = new Set<string>();
  let discoveredOnce = false;
  let sawNotFound = false;
  let sawOverload = false;
  let attempts = 0;
  const MAX_MODEL_ATTEMPTS = 6;
  let lastError: unknown;

  while (queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
    const candidateModel = queue.shift()!;
    if (tried.has(candidateModel)) continue;
    tried.add(candidateModel);
    attempts++;

    try {
      const requestPayload = buildRequestForModel(candidateModel);
      const response = await withRetry(
        () =>
          client.models.generateContent({
            ...requestPayload,
            model: candidateModel,
          }),
        clientManagedOverload ? 1 : 2,
        2000
      );
      const switched = candidateModel !== initialModel;
      return {
        response,
        modelUsed: candidateModel,
        autoFallbackUsed: switched,
        fallbackReason: switched
          ? sawNotFound
            ? 'not_found'
            : sawOverload
              ? 'overload'
              : 'not_found'
          : undefined,
      };
    } catch (err: unknown) {
      lastError = attachModelAttempted(err, candidateModel);

      // On 404 / NOT_FOUND: dynamically discover available Gemini TTS models for THIS key & prioritize them first
      if (isModelNotFoundError(err)) {
        sawNotFound = true;
        if (!discoveredOnce) {
          discoveredOnce = true;
          try {
            const rawModels = await discoverAvailableModelsForClient(client);
            const rankedTts = selectRankedTtsModels(rawModels, tried);
            if (rankedTts.length > 0) {
              const remainingStatic = queue.filter((m) => !rankedTts.includes(m));
              queue.length = 0;
              queue.push(...rankedTts, ...remainingStatic);
            }
          } catch {
            // Fall through to remaining static TTS fallbacks in queue
          }
        }
        if (queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
          continue;
        }
        throw lastError;
      }

      // On 503/500/504 transient overload: fail fast when client manages retry/switch, else fallback server-side
      if (isTransientUnavailableError(err)) {
        sawOverload = true;
        if (!clientManagedOverload && queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
          continue;
        }
        throw lastError;
      }

      throw lastError;
    }
  }

  throw lastError ?? new Error('Không tìm thấy Model Gemini TTS khả dụng cho API Key này.');
}

function extractRetryAfterSec(rawMessage: string): number | undefined {
  const secPatterns = [
    /retry\s+in\s+([0-9]+(?:\.[0-9]+)?)\s*s/i,
    /retryDelay["']?\s*[:=]\s*["']?([0-9]+(?:\.[0-9]+)?)s/i,
    /after\s+([0-9]+)\s*(?:seconds|sec|s\b)/i,
  ];
  for (const regex of secPatterns) {
    const match = rawMessage.match(regex);
    if (match?.[1]) {
      const val = Math.ceil(Number(match[1]));
      if (Number.isFinite(val) && val > 0 && val < 86400) {
        return val;
      }
    }
  }
  const minMatch = rawMessage.match(/retryDelay["']?\s*[:=]\s*["']?([0-9]+(?:\.[0-9]+)?)m/i);
  if (minMatch?.[1]) {
    const val = Math.ceil(Number(minMatch[1]) * 60);
    if (Number.isFinite(val) && val > 0 && val < 86400) {
      return val;
    }
  }
  return undefined;
}

function formatGeminiError(
  err: unknown,
  usedCustomKey: boolean,
  contextKind: 'analysis' | 'tts' = 'analysis'
): {
  status: number;
  message: string;
  detail: string;
  rawError: string;
  isRateLimit: boolean;
  isInvalidKey: boolean;
  isTransientOverload: boolean;
  modelAttempted?: string;
  retryAfterSec?: number;
} {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const rawStatus = (err as { status?: number })?.status;
  const modelAttempted =
    typeof (err as { modelAttempted?: string })?.modelAttempted === 'string'
      ? (err as { modelAttempted: string }).modelAttempted
      : undefined;
  const retryAfterSec = extractRetryAfterSec(rawMessage);
  const rawError = sanitizeRawApiError(
    `[HTTP ${rawStatus ?? 'ERR'}]${modelAttempted ? ` [${modelAttempted}]` : ''} ${rawMessage}`
  );

  if (!usedCustomKey && !process.env.GEMINI_API_KEY) {
    return {
      status: 401,
      message: 'Thiếu khóa API Gemini mặc định trên máy chủ.',
      detail: 'Vui lòng cấu hình GEMINI_API_KEY trong Settings > Secrets hoặc thêm Key cá nhân trong Quản lý API Key.',
      rawError,
      isRateLimit: false,
      isInvalidKey: true,
      isTransientOverload: false,
      modelAttempted,
    };
  }
  if (
    rawStatus === 401 ||
    (rawStatus === 400 && /API_KEY_INVALID|API key not valid|INVALID_ARGUMENT.*key/i.test(rawMessage))
  ) {
    return {
      status: 400,
      message: 'Gemini API Key không hợp lệ (400).',
      detail: 'Key sai định dạng hoặc đã bị thu hồi. Hệ thống sẽ bỏ qua Key này khi xoay vòng.',
      rawError,
      isRateLimit: false,
      isInvalidKey: true,
      isTransientOverload: false,
      modelAttempted,
    };
  }
  if (
    rawStatus === 403 ||
    /PERMISSION_DENIED|API_KEY_INVALID|API key not valid|CONSUMER_INVALID|API_KEY_SERVICE_BLOCKED/i.test(
      rawMessage
    )
  ) {
    return {
      status: 403,
      message: 'API Key bị từ chối hoặc chưa bật quyền truy cập Gemini API (403).',
      detail: 'Hãy kiểm tra lại quyền truy cập trên Google AI Studio hoặc chuyển sang Key khác.',
      rawError,
      isRateLimit: false,
      isInvalidKey: true,
      isTransientOverload: false,
      modelAttempted,
    };
  }
  if (rawStatus === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(rawMessage)) {
    return {
      status: 429,
      message: 'API Key đã chạm giới hạn lượt gọi (Lỗi 429).',
      detail: retryAfterSec
        ? `Cần chờ khoảng ${retryAfterSec} giây trước khi gọi lại, hoặc đổi API Key / Model khác ngay.`
        : 'Key đã tạm hết hạn mức (mặc định nghỉ 15 phút) — hãy đổi API Key hoặc Model khác.',
      rawError,
      isRateLimit: true,
      isInvalidKey: false,
      isTransientOverload: false,
      modelAttempted,
      retryAfterSec,
    };
  }
  if (rawStatus === 404 || /NOT_FOUND/i.test(rawMessage)) {
    return {
      status: 404,
      message:
        contextKind === 'tts'
          ? 'Model giọng đọc Gemini TTS được chọn hiện không khả dụng với API Key này (404).'
          : 'Model Gemini phân tích/dịch được chọn hiện không khả dụng với API Key này (404).',
      detail:
        contextKind === 'tts'
          ? 'Vui lòng chọn Model TTS khác ở cột phải (ví dụ: gemini-2.5-flash-preview-tts hoặc gemini-2.5-pro-preview-tts).'
          : 'Hệ thống đã tự dò danh sách Model của API Key này nhưng không tìm thấy model phù hợp. Hãy bấm làm mới Model ở Bước 1 hoặc đổi API Key khác.',
      rawError,
      isRateLimit: false,
      isInvalidKey: false,
      isTransientOverload: false,
      modelAttempted,
    };
  }
  if (isTransientUnavailableError(err)) {
    const transientCode = extractTransientStatusCode(err);
    return {
      status: transientCode,
      message: `Máy chủ Gemini đang quá tải tạm thời (${transientCode}). Vui lòng đợi 15–30 giây rồi bấm thử lại hoặc đổi model khác ở thanh phía trên.`,
      detail: modelAttempted
        ? `Model ${modelAttempted} hiện đang quá tải tạm thời từ máy chủ Google Gemini.`
        : 'Máy chủ Google Gemini đang có lưu lượng truy cập cao tạm thời.',
      rawError,
      isRateLimit: false,
      isInvalidKey: false,
      isTransientOverload: true,
      modelAttempted,
    };
  }
  return {
    status: rawStatus && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500,
    message: 'Không thể hoàn tất yêu cầu Gemini API.',
    detail: sanitizeRawApiError(rawMessage),
    rawError,
    isRateLimit: false,
    isInvalidKey: false,
    isTransientOverload: false,
    modelAttempted,
  };
}

function stripMarkdownFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function safeParseGeminiJson<T>(
  raw: string | undefined,
  fallbackLabel: string,
  responseMeta?: {
    modelUsed?: string;
    apiFinishReason?: string | null;
    blockReason?: string | null;
  }
): T {
  const cleaned = stripMarkdownFences(raw ?? '');
  const metaParts: string[] = [];
  if (responseMeta?.modelUsed) metaParts.push(`model=${responseMeta.modelUsed}`);
  if (responseMeta?.apiFinishReason) metaParts.push(`finishReason=${responseMeta.apiFinishReason}`);
  if (responseMeta?.blockReason) metaParts.push(`blockReason=${responseMeta.blockReason}`);
  if (cleaned) metaParts.push(`rawPreview=${cleaned.slice(0, 260)}`);
  const metaSuffix = metaParts.length > 0 ? ` [${metaParts.join(' | ')}]` : '';

  if (!cleaned) {
    const err = new Error(
      `Gemini trả về dữ liệu rỗng cho ${fallbackLabel}. Vui lòng thử lại.${metaSuffix}`
    );
    (err as { status?: number }).status = 502;
    throw err;
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const startIdx = cleaned.indexOf('{');
    const endIdx = cleaned.lastIndexOf('}');
    if (startIdx !== -1 && endIdx > startIdx) {
      try {
        return JSON.parse(cleaned.slice(startIdx, endIdx + 1)) as T;
      } catch {
        // Fall through to clean 502 error
      }
    }
    const err = new Error(
      `Dữ liệu JSON từ Gemini (${fallbackLabel}) không hợp lệ hoặc bị cắt ngang. Vui lòng thử lại.${metaSuffix}`
    );
    (err as { status?: number }).status = 502;
    throw err;
  }
}

const MEDIA_MIME_ALLOWLIST = new Map<string, string>([
  ['video/mp4', '.mp4'],
  ['video/quicktime', '.mov'],
  ['video/webm', '.webm'],
  ['video/x-matroska', '.mkv'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp3', '.mp3'],
  ['audio/wav', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/wave', '.wav'],
  ['audio/mp4', '.m4a'],
  ['audio/m4a', '.m4a'],
  ['audio/x-m4a', '.m4a'],
  ['audio/ogg', '.ogg'],
  ['audio/webm', '.webm'],
]);

function normalizeAllowedMediaMime(raw: string | undefined): { mimeType: string; ext: string } | null {
  const clean = (raw || '').split(';')[0].trim().toLowerCase();
  const ext = MEDIA_MIME_ALLOWLIST.get(clean);
  if (!ext) return null;
  if (clean === 'audio/mp3') return { mimeType: 'audio/mpeg', ext: '.mp3' };
  if (clean === 'audio/x-wav' || clean === 'audio/wave') return { mimeType: 'audio/wav', ext: '.wav' };
  if (clean === 'audio/m4a' || clean === 'audio/x-m4a') return { mimeType: 'audio/mp4', ext: '.m4a' };
  return { mimeType: clean, ext };
}

const FILENAME_EXT_TO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
};

function resolveUploadMediaMime(req: Request): { mimeType: string; ext: string } | null {
  const explicitHeader = (req.header('x-media-mime-type') || '').split(';')[0].trim().toLowerCase();
  if (explicitHeader && explicitHeader !== 'application/octet-stream') {
    const direct = normalizeAllowedMediaMime(explicitHeader);
    if (direct) return direct;
  }

  const contentType = (req.header('content-type') || '').split(';')[0].trim().toLowerCase();
  if (contentType && contentType !== 'application/octet-stream') {
    const fromContentType = normalizeAllowedMediaMime(contentType);
    if (fromContentType) return fromContentType;
  }

  const rawFileName = req.header('x-media-filename') || '';
  let decodedName = rawFileName;
  try {
    decodedName = decodeURIComponent(rawFileName);
  } catch {
    decodedName = rawFileName;
  }
  const extMatch = decodedName.toLowerCase().match(/\.[a-z0-9]{2,5}$/);
  if (extMatch && FILENAME_EXT_TO_MIME[extMatch[0]]) {
    const inferred = normalizeAllowedMediaMime(FILENAME_EXT_TO_MIME[extMatch[0]]);
    if (inferred) return inferred;
  }

  return normalizeAllowedMediaMime('video/mp4');
}

const SPEAKER_DETECTION_STRICT_RULES = `QUY TẮC NHẬN DIỆN SỐ NGƯỜI NÓI (KẾT HỢP CẢ ÂM THANH & HÌNH ẢNH NẾU LÀ VIDEO):
- Kết hợp đồng thời âm sắc/cao độ giọng nói (Audio) và hình ảnh nhân vật cử động miệng/chuyển góc máy nói chuyện trong khung hình (Visual, nếu file là video).
- CHỌN "single" (1 Người nói) khi xuyên suốt video/audio chỉ có 1 giọng đọc/thuyết minh/review/kể chuyện chính. TUYỆT ĐỐI BỎ QUA nhạc nền (BGM), tiếng hát nền, tiếng cười ghép, hiệu ứng âm thanh, tiếng ồn môi trường hoặc tiếng người nói lướt qua không rõ lời ở hậu cảnh.
- CHỌN "duo" (2 Người nói) khi có sự đối đáp rõ rệt giữa 2 tông giọng khác nhau HOẶC thấy 2 nhân vật khác nhau luân phiên nói chuyện trong khung hình. Nếu có từ 3 người nói chính trở lên, ghi đúng số lượng thực tế vào speakerCount (VD: 3) nhưng BẮT BUỘC gom detectedMode về "duo" đại diện cho 2 vai chính xuyên suốt hội thoại.`;

function sanitizeBase64Payload(raw: string): string {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  const withoutPrefix =
    commaIdx !== -1 && trimmed.slice(0, commaIdx).toLowerCase().includes('base64')
      ? trimmed.slice(commaIdx + 1)
      : trimmed;
  return withoutPrefix.replace(/\s+/g, '');
}

function extractResponseMeta(
  response: Awaited<ReturnType<GenerateContentFn>>
): {
  rawModelText: string;
  apiFinishReason: string | null;
  blockReason: string | null;
} {
  const rawModelText = typeof response?.text === 'string' ? response.text : '';
  const rawFinish = response?.candidates?.[0]?.finishReason;
  const apiFinishReason =
    rawFinish !== undefined && rawFinish !== null && String(rawFinish).trim()
      ? String(rawFinish).trim()
      : null;
  const rawBlock = (
    response as { promptFeedback?: { blockReason?: unknown } } | undefined
  )?.promptFeedback?.blockReason;
  const blockReason =
    rawBlock !== undefined && rawBlock !== null && String(rawBlock).trim()
      ? String(rawBlock).trim()
      : null;
  return { rawModelText, apiFinishReason, blockReason };
}

const MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES = `QUY TẮC QUÉT ĐA TÍN HIỆU (GIỚI TÍNH + KHOẢNG ĐỘ TUỔI + VAI VẾ / MỐI QUAN HỆ):
Phân tích ĐỒNG THỜI 3 nguồn tín hiệu: (1) Âm sắc/cao độ/độ khàn/nhịp thở của giọng nói thực tế, (2) Hình ảnh nhân vật đang mở miệng thoại trên khung hình (nếu là video), và (3) Ngữ cảnh/từ xưng hô trong lời thoại gốc (ví dụ: ครับ/ค่ะ, anh/chị/chú/cô/ông/bà/cháu/em, sir/ma'am...).
Với từng nhân vật trong characters, BẮT BUỘC xác định chính xác:
- gender: CHỈ dùng đúng 1 trong 2 giá trị "male" (Nam) hoặc "female" (Nữ). Nếu là giọng thuyết minh (voice-over) khác giới tính với người xuất hiện trên hình, ƯU TIÊN THEO GIỚI TÍNH GIỌNG NÓI THỰC TẾ; nếu nhân vật trên hình trực tiếp thoại, đối chiếu khớp cả hình và tiếng.
- ageGroup: CHỈ dùng đúng 1 trong 4 giá trị: "child" (5–14 tuổi), "young" (15–30 tuổi), "middle" (31–55 tuổi), "elder" (56+ tuổi).
- ageRange: chuỗi khoảng độ tuổi ước lượng cụ thể gọn gàng (VD: "22–28 tuổi", "55–65 tuổi", "8–12 tuổi").
- socialRole: vai vế / vị trí thực tế của nhân vật trong bối cảnh (VD: "Ông/Chú lớn tuổi (Khách hàng)", "Cô nhân viên bán hàng", "Cháu gái", "Người kể chuyện / Review").
- relationship: mô tả mối quan hệ vai vế giữa 2 nhân vật (ở chế độ 2 người nói, VD: "Chú lớn tuổi (bề trên) nói chuyện với Cô bán hàng trẻ (bề dưới, lễ phép)" hoặc "Bạn bè ngang hàng thân thiết").
- toneStyle: tông giọng & nhịp điệu đặc trưng nghe được (VD: "Trầm chậm, hiền hậu, hơi khàn ấm", "Tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa", "Nhí nhảnh, hào hứng").
- analysisReason: 1 câu giải thích ngắn gọn lý do nhận diện để người dùng kiểm tra nhanh.

MA TRẬN GIỌNG ĐỌC GEMINI CHUẨN (KHÓA CỨNG GIỚI TÍNH — TUYỆT ĐỐI KHÔNG CHỌN GIỌNG TRÁI GIỚI TÍNH):
- Nhóm Giọng Nam (gender = "male"):
  • Puck: Nam trẻ / thiếu niên (5–28 tuổi), sáng, năng động, bạn bè / cháu trai / review sôi nổi.
  • Fenrir: Nam thanh niên – trưởng thành (25–45 tuổi), rõ ràng, dứt khoát, vai anh / nhân viên tư vấn / giải thích.
  • Charon: Nam trung niên – lớn tuổi (40–65 tuổi), trầm ấm, điềm đạm, hiền hậu, vai chú / bác / cha / kể chuyện từng trải.
  • Orus: Nam lớn tuổi / bề trên (50+ tuổi), sâu, chững chạc, uy tín, vai ông / người lớn tuổi nghiêm nghị / bác sĩ / chuyên gia.
- Nhóm Giọng Nữ (gender = "female"):
  • Leda: Nữ trẻ / thiếu niên (5–25 tuổi), mềm, ngọt ngào, dễ thương, vai cháu gái / em gái / khách hàng trẻ.
  • Zephyr: Nữ trẻ (18–32 tuổi), tươi sáng, nhanh nhẹn, niềm nở, vai cô bán hàng / nhân viên tư vấn / review năng lượng.
  • Kore: Nữ trưởng thành (28–48 tuổi), rõ nét, đĩnh đạc, đáng tin cậy, vai chị / cô giáo / người hướng dẫn.
  • Aoede: Nữ trung niên – lớn tuổi (45+ tuổi), ấm áp, truyền cảm, dịu dàng, vai cô / dì / mẹ / bà.
(Ở chế độ 2 người nói, BẮT BUỘC chọn 2 voiceId KHÁC NHAU cho 2 nhân vật kể cả khi cùng giới tính).`;

function buildSpeakerDetectionPromptAndConfig() {
  const systemInstruction = `Bạn là chuyên gia phân tích âm thanh & hình ảnh đa phương tiện (Speaker Diarization & Audio-Visual Analysis).
Nhiệm vụ của bạn là quét nhanh file video/âm thanh để xác định chính xác đây là nội dung 1 người nói ("single") hay 2 người nói đối đáp ("duo"), đồng thời xác định chính xác Giới tính, Khoảng độ tuổi, Vai vế / Mối quan hệ và Tông giọng của từng người nói.

${SPEAKER_DETECTION_STRICT_RULES}

${MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES}`;

  const promptText = `Hãy quét nhanh cả âm thanh, hình ảnh (nếu có) và ngữ cảnh xưng hô trong file đính kèm để xác định chính xác 1 người nói ("single") hay 2 người nói đối đáp ("duo"), kèm hồ sơ Giới tính ("male"/"female"), Độ tuổi ("child"/"young"/"middle"/"elder" + ageRange), Vai vế (socialRole), Mối quan hệ (relationship), Tông giọng (toneStyle) và lý do nhận diện (analysisReason). Bỏ qua nhạc nền, tiếng cười ghép và tiếng động hậu cảnh.

CHỈ TRẢ VỀ ĐÚNG 1 KHỐI JSON TRONG \`\`\`json ... \`\`\` THEO MẪU SAU (không giải thích thêm ngoài khối JSON):
\`\`\`json
{
  "detectedMode": "duo",
  "speakerCount": 2,
  "speakersSummary": "Nam 55–65 tuổi (Chú) & Nữ 22–28 tuổi (Cô bán hàng)",
  "relationship": "Chú lớn tuổi (bề trên) nói chuyện với Cô bán hàng trẻ (bề dưới, lễ phép)",
  "reason": "Nghe rõ 2 tông giọng đối đáp: giọng nam trầm khàn lớn tuổi và giọng nữ trẻ tươi sáng niềm nở.",
  "speakers": [
    {
      "name": "Chú khách hàng",
      "gender": "male",
      "ageGroup": "elder",
      "ageRange": "55–65 tuổi",
      "socialRole": "Ông/Chú lớn tuổi (Khách hàng)",
      "toneStyle": "Trầm chậm, hiền hậu, hơi khàn ấm",
      "analysisReason": "Giọng nam trầm hơi khàn, tốc độ chậm rãi kết hợp hình ảnh người đàn ông lớn tuổi.",
      "voiceName": "Charon"
    },
    {
      "name": "Cô bán hàng",
      "gender": "female",
      "ageGroup": "young",
      "ageRange": "22–28 tuổi",
      "socialRole": "Cô nhân viên bán hàng",
      "toneStyle": "Tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa",
      "analysisReason": "Giọng nữ trẻ sáng, lễ phép chào hỏi khách trong khung hình cửa hàng.",
      "voiceName": "Zephyr"
    }
  ]
}
\`\`\`
Lưu ý: gender chỉ dùng "male" hoặc "female"; ageGroup chỉ dùng "child" | "young" | "middle" | "elder"; voiceName BẮT BUỘC khớp đúng giới tính trong [Puck, Fenrir, Charon, Orus] (Nam) hoặc [Leda, Zephyr, Kore, Aoede] (Nữ). Nếu "duo" phải có đủ 2 phần tử speakers với 2 voiceName khác nhau.`;

  // NO responseSchema & NO responseMimeType: "application/json" on video/audio inlineData (prevents empty `{}` responses)
  const config = {
    systemInstruction,
    temperature: 0.2,
  };

  return { promptText, config };
}

async function runSpeakerDetectionWithGemini(
  client: GoogleGenAI,
  mediaPart: Record<string, unknown>,
  preferredModel?: string,
  clientManagedOverload = false
): Promise<ModelFallbackResult> {
  const { promptText, config } = buildSpeakerDetectionPromptAndConfig();
  const contents = [
    {
      role: 'user',
      parts: [mediaPart, { text: promptText }],
    },
  ];

  return generateWithModelFallback(
    client,
    {
      contents,
      config,
    },
    preferredModel,
    clientManagedOverload
  );
}

function buildMediaAnalysisPromptAndConfig(
  context: string | undefined,
  forcedSpeakerMode?: 'single' | 'duo'
) {
  const contextDesc =
    CONTEXT_DESCRIPTIONS[context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;

  const forcedModeNote =
    forcedSpeakerMode === 'single'
      ? `\nLƯU Ý CHẾ ĐỘ NGƯỜI DÙNG CHỌN TAY: Người dùng yêu cầu xuất đúng kịch bản 1 người nói ("single") — đặt detectedMode="single", chỉ trả về 1 nhân vật trong characters (id="spk_1") và gán toàn bộ câu thoại trong segments cho speakerId="spk_1".`
      : forcedSpeakerMode === 'duo'
        ? `\nLƯU Ý CHẾ ĐỘ NGƯỜI DÙNG CHỌN TAY: Người dùng yêu cầu xuất kịch bản 2 người nói ("duo") — đặt detectedMode="duo", trả về đúng 2 nhân vật (id="spk_1" và id="spk_2") với 2 voiceId khác nhau trong characters.`
        : '';

  const systemInstruction = `Bạn là chuyên gia nghe bóc băng đa ngôn ngữ (Việt, Anh, Trung, Thái, Khmer...), đọc phụ đề trên video, phân biệt người nói âm thanh-hình ảnh và biên kịch chuyển thể sang tiếng Khmer khẩu ngữ bản xứ Campuchia (Phnom Penh).

${SPEAKER_DETECTION_STRICT_RULES}${forcedModeNote}

${MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES}

QUY TẮC BẮT BUỘC KHI TÁCH THOẠI & ĐỒNG BỘ VAI VẾ TIẾNG KHMER:
- Nghe kỹ toàn bộ lời nói trong file VÀ đọc cả chữ phụ đề trên màn hình (nếu có) để dịch đầy đủ các câu thoại sang tiếng Khmer khẩu ngữ bản xứ; tuyệt đối không trả về mảng segments rỗng hoặc object rỗng {} nếu có người nói hoặc chữ phụ đề.
- Nếu file có nhạc nền lớn, giọng nói nhỏ, nói nhanh hoặc tiếng địa phương (Thái/Trung/Việt/Anh...), vẫn phải nghe kỹ + đọc phụ đề để trích xuất đầy đủ từng câu nói trong mảng segments.
- ĐỒNG BỘ VAI VẾ VÀO BẢN DỊCH TIẾNG KHMER: BẮT BUỘC dùng chính ageRange, socialRole và relationship vừa quét được để chọn chuẩn xác đại từ xưng hô & kính ngữ tiếng Khmer trong TỪNG câu thoại ở segments:
  • Người lớn tuổi hơn gọi người nhỏ tuổi là ក្មួយ / អូន.
  • Người nhỏ tuổi / nhân viên xưng ខ្ញុំ / ក្មួយ và gọi người lớn tuổi là លោកពូ / អ្នកមីង / លោកតា / លោកយាយ (hoặc បង với người lớn hơn ít tuổi).
  • Dùng CHUẨN đuôi lịch sự theo giới tính người nói: បាទ cho Nam ("male") và ចាស / ចាស៎ cho Nữ ("female").
- CHỐNG GÁN LỘN NGƯỜI NÓI (2 NGƯỜI NÓI): Đối chiếu thật kỹ từng đoạn âm sắc giọng đang phát ra (và cử động miệng trên video nếu có) để gán chính xác speakerId ("spk_1" hoặc "spk_2") cho từng câu trong segments, tuyệt đối không đảo lộn vai nói giữa 2 nhân vật.
- Dịch khớp thời lượng (Isochronous Translation): độ dài câu tiếng Khmer (khmerText) cô đọng vừa khít khoảng thời gian (endTime - startTime), văn nói đời thường tự nhiên Campuchia có từ đệm mềm mại (ណា, ហ្នឹង, ទៅ, ម៉េចដែរ, តើ, ហ្មង, ចាស៎, បាទ, អញ្ចឹង...) đúng vai vế theo bối cảnh (${contextDesc}).`;

  const promptText = `Hãy nghe kỹ toàn bộ lời nói trong file đính kèm VÀ đọc cả chữ phụ đề trên màn hình (nếu là video) theo bối cảnh "${contextDesc}":
1. Phân tích đồng thời 3 nguồn tín hiệu (Âm sắc giọng nói + Hình ảnh nhân vật đang nói trên khung hình + Ngữ cảnh xưng hô như ครับ/ค่ะ, anh/chú/cô/cháu...) để xác định 1 người nói ("single") hay 2 người nói ("duo"), mô tả mối quan hệ vai vế (relationship) và tạo danh sách characters đầy đủ: gender ("male"|"female"), ageGroup ("child"|"young"|"middle"|"elder"), ageRange, socialRole, relationship, toneStyle, analysisReason, voiceId khớp cứng giới tính & tuổi tác.
2. Tách ĐẦY ĐỦ tất cả các câu thoại theo thứ tự thời gian vào mảng segments (startTime & endTime chính xác dạng MM:SS.s, đối chiếu chuẩn từng câu theo đúng giọng để không gán nhầm speakerId, khmerText khẩu ngữ Campuchia đồng bộ chuẩn đại từ xưng hô/kính ngữ & đuôi បាទ/ចាស៎ cô đọng vừa khít thời lượng, vietnameseText sát nghĩa gốc, emotion trong [Tự nhiên, Vui vẻ, Thân thiện, Ngạc nhiên, Trầm lắng, Cười nhẹ, Hào hứng, Ấm áp, Hài hước], actingNote ngắn gọn).

TRẢ VỀ ĐÚNG 1 KHỐI JSON TRONG \`\`\`json ... \`\`\` THEO ĐÚNG MẪU SAU (tuyệt đối không trả về {} hay segments rỗng nếu có tiếng nói/phụ đề):
\`\`\`json
{
  "detectedMode": "duo",
  "speakerCount": 2,
  "speakersSummary": "Nam 55–65 tuổi (Chú khách hàng) & Nữ 22–28 tuổi (Cô bán hàng)",
  "relationship": "Chú lớn tuổi (bề trên) nói chuyện với Cô bán hàng trẻ (bề dưới, lễ phép)",
  "reason": "Nghe rõ 2 tông giọng đối đáp luân phiên: giọng nam trầm khàn lớn tuổi và giọng nữ trẻ tươi sáng lễ phép.",
  "title": "Chú khách lớn tuổi hỏi mua hàng",
  "detectedLanguage": "Tiếng Việt",
  "contextSummary": "Chú lớn tuổi gọi ក្មួយ/អូន, cô bán hàng trẻ xưng ខ្ញុំ gọi លោកពូ và dùng đuôi ចាស៎ lễ phép.",
  "characters": [
    {
      "id": "spk_1",
      "name": "Chú khách hàng",
      "gender": "male",
      "ageGroup": "elder",
      "ageRange": "55–65 tuổi",
      "socialRole": "Ông/Chú lớn tuổi (Khách hàng)",
      "relationship": "Chú lớn tuổi (bề trên) nói chuyện với Cô bán hàng trẻ (bề dưới, lễ phép)",
      "toneStyle": "Trầm chậm, hiền hậu, hơi khàn ấm",
      "analysisReason": "Giọng nam trầm ấm hơi khàn, tốc độ chậm rãi và xưng hô bề trên trong lời thoại.",
      "voiceId": "Charon",
      "defaultTone": "Trầm chậm, hiền hậu",
      "actingDirection": "Đọc chậm rãi, trầm ấm và hiền hậu kiểu chú lớn tuổi",
      "previewGreetingKhmer": "សួស្តីក្មួយ! ថ្ងៃនេះមានអ្វីល្អៗលក់ដែរហ្នឹង?",
      "previewGreetingVi": "Chào cháu! Hôm nay có món gì ngon bán thế cháu?"
    },
    {
      "id": "spk_2",
      "name": "Cô bán hàng",
      "gender": "female",
      "ageGroup": "young",
      "ageRange": "22–28 tuổi",
      "socialRole": "Cô nhân viên bán hàng",
      "relationship": "Chú lớn tuổi (bề trên) nói chuyện với Cô bán hàng trẻ (bề dưới, lễ phép)",
      "toneStyle": "Tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa",
      "analysisReason": "Giọng nữ trẻ sáng, nhiệt tình mời chào và xưng hô lễ phép với khách lớn tuổi.",
      "voiceId": "Zephyr",
      "defaultTone": "Tươi sáng, lễ phép, niềm nở",
      "actingDirection": "Niềm nở, lễ phép, nhịp nhanh vừa phải",
      "previewGreetingKhmer": "ចាស៎ សួស្តីលោកពូ! សូមអញ្ជើញមើលខាងនេះណាលោកពូ!",
      "previewGreetingVi": "Dạ chào chú ạ! Mời chú xem bên này nha chú!"
    }
  ],
  "segments": [
    {
      "speakerId": "spk_1",
      "startTime": "00:00.2",
      "endTime": "00:03.6",
      "khmerText": "សួស្តីក្មួយ! របស់នេះលក់យ៉ាងម៉េចដែរហ្នឹង?",
      "vietnameseText": "Chào cháu! Món này bán sao vậy cháu?",
      "emotion": "Thân thiện",
      "actingNote": "Trầm ấm, hỏi nhẹ nhàng hiền hậu"
    },
    {
      "speakerId": "spk_2",
      "startTime": "00:03.8",
      "endTime": "00:07.2",
      "khmerText": "ចាស៎ លោកពូ! មួយនេះតម្លៃធូរណាស់ ខ្ញុំជូនលោកពូមើលណា។",
      "vietnameseText": "Dạ chú ơi! Cái này giá mềm lắm, cháu đưa chú xem nha.",
      "emotion": "Vui vẻ",
      "actingNote": "Lễ phép, tươi sáng và niềm nở"
    }
  ]
}
\`\`\``;

  // CRITICAL: NO responseSchema, NO responseMimeType: "application/json", NO low maxOutputTokens cap!
  // On Gemini multimodal video/audio inlineData, forcing responseSchema frequently triggers `{}` output.
  const config = {
    systemInstruction,
    temperature: 0.2,
  };

  return { promptText, config };
}

async function runMediaAnalysisWithGemini(
  client: GoogleGenAI,
  mediaPart: Record<string, unknown>,
  context: string | undefined,
  preferredModel?: string,
  forcedSpeakerMode?: 'single' | 'duo',
  clientManagedOverload = false,
  excludeModels: string[] = []
): Promise<ModelFallbackResult> {
  const { promptText, config } = buildMediaAnalysisPromptAndConfig(context, forcedSpeakerMode);
  const contents = [
    {
      role: 'user',
      parts: [mediaPart, { text: promptText }],
    },
  ];

  // Full multimodal reasoning (NO thinkingBudget: 0, NO responseSchema) + auto 404 model discovery fallback
  return generateWithModelFallback(
    client,
    {
      contents,
      config,
    },
    preferredModel,
    clientManagedOverload,
    excludeModels
  );
}

/**
 * Plain-Text Rescue Format (NO JSON, NO responseSchema):
 *   MODE: single (or MODE: duo)
 *   [00:00 - 00:05] | Nhân vật 1 | <Câu dịch tiếng Khmer> | <Nghĩa tiếng Việt>
 */
async function runPlainTextMediaRescueFallback(
  client: GoogleGenAI,
  mediaPart: Record<string, unknown>,
  context: string | undefined,
  preferredModel?: string,
  forcedSpeakerMode?: 'single' | 'duo',
  clientManagedOverload = false,
  excludeModels: string[] = []
): Promise<ModelFallbackResult> {
  const contextDesc =
    CONTEXT_DESCRIPTIONS[context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;
  const modeHint =
    forcedSpeakerMode === 'single'
      ? 'Dòng đầu tiên ghi đúng: MODE: single và tất cả câu thoại gán cho "Nhân vật 1".'
      : forcedSpeakerMode === 'duo'
        ? 'Dòng đầu tiên ghi đúng: MODE: duo và phân biệt rõ "Nhân vật 1" / "Nhân vật 2".'
        : 'Dòng đầu tiên ghi đúng: MODE: single (nếu 1 người nói) hoặc MODE: duo (nếu 2 người đối đáp).';

  const rescuePrompt = `Hãy nghe thật kỹ toàn bộ lời nói trong file VÀ đọc cả chữ phụ đề trên màn hình (nếu có), phân tích đồng thời âm sắc giọng nói + ngữ cảnh xưng hô (ครับ/ค่ะ, anh/chú/cô/cháu...) để xác định đúng Giới tính ("male"/"female"), Khoảng độ tuổi ("child"/"young"/"middle"/"elder" + khoảng tuổi), Vai vế / Mối quan hệ và Tông giọng của từng người nói, sau đó dịch tất cả câu thoại sang tiếng Khmer khẩu ngữ bản xứ Campuchia ĐỒNG BỘ ĐÚNG XƯNG HÔ & ĐUÔI LỊCH SỰ (បាទ cho Nam, ចាស/ចាស៎ cho Nữ, លោកពូ/អ្នកមីង/ក្មួយ/អូន/បង...) theo bối cảnh "${contextDesc}".
${modeHint}
Với 2 người nói, đối chiếu kỹ từng câu theo đúng giọng đang nói để không bị gán nhầm nhân vật.

TUYỆT ĐỐI KHÔNG TRẢ VỀ JSON, KHÔNG DÙNG MARKDOWN CODE BLOCK.
CHỈ TRẢ VỀ VĂN BẢN THUẦN THEO ĐÚNG ĐỊNH DẠNG SAU:
MODE: duo
RELATIONSHIP: <Mô tả ngắn mối quan hệ vai vế giữa 2 nhân vật, bỏ qua nếu 1 người>
CHAR: <Tên nhân vật> | <male hoặc female> | <child/young/middle/elder> | <Khoảng tuổi VD: 55–65 tuổi> | <Vai vế VD: Chú khách hàng> | <Tông giọng VD: Trầm chậm, hiền hậu> | <1 câu lý do nhận diện>
[00:00.0 - 00:05.0] | <Tên nhân vật khớp với CHAR> | <Câu dịch tiếng Khmer khẩu ngữ chuẩn vai vế> | <Nghĩa tiếng Việt>

Ví dụ:
MODE: duo
RELATIONSHIP: Chú lớn tuổi (bề trên) nói chuyện với Cô bán hàng trẻ (bề dưới, lễ phép)
CHAR: Chú khách hàng | male | elder | 55–65 tuổi | Ông/Chú lớn tuổi (Khách hàng) | Trầm chậm, hiền hậu, hơi khàn ấm | Giọng nam trầm ấm tốc độ chậm rãi
CHAR: Cô bán hàng | female | young | 22–28 tuổi | Cô nhân viên bán hàng | Tươi sáng, lễ phép, niềm nở | Giọng nữ trẻ sáng và lịch sự
[00:00.2 - 00:03.8] | Chú khách hàng | សួស្តីក្មួយ! ថ្ងៃនេះមានអីលក់ដែរហ្នឹង? | Chào cháu! Hôm nay có gì bán thế cháu?
[00:04.0 - 00:07.5] | Cô bán hàng | ចាស៎ សួស្តីលោកពូ! សូមអញ្ជើញមើលខាងនេះណា! | Dạ chào chú ạ! Mời chú xem bên này nha!

Hãy liệt kê ĐẦY ĐỦ mọi câu thoại từ đầu đến cuối file, không bỏ sót và không thêm lời giải thích thừa.`;

  return generateWithModelFallback(
    client,
    {
      contents: [
        {
          role: 'user',
          parts: [mediaPart, { text: rescuePrompt }],
        },
      ],
      config: {
        temperature: 0.2,
      },
    },
    preferredModel,
    clientManagedOverload,
    excludeModels
  );
}

function tryParseJsonLenient(rawText: string | undefined): unknown | null {
  const cleaned = stripMarkdownFences(rawText ?? '');
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    const startIdx = cleaned.indexOf('{');
    const endIdx = cleaned.lastIndexOf('}');
    if (startIdx !== -1 && endIdx > startIdx) {
      try {
        return JSON.parse(cleaned.slice(startIdx, endIdx + 1));
      } catch {
        // Try array slice as well
      }
    }
    const arrStart = cleaned.indexOf('[');
    const arrEnd = cleaned.lastIndexOf(']');
    if (arrStart !== -1 && arrEnd > arrStart) {
      try {
        return JSON.parse(cleaned.slice(arrStart, arrEnd + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function resolveStableRescueModelCandidate(
  client: GoogleGenAI,
  preferredModel: string | undefined,
  excludedModels: string[]
): Promise<string | undefined> {
  let discoveredIds: string[] = [];
  try {
    const rawModels = await discoverAvailableModelsForClient(client);
    discoveredIds = selectRankedGenerateContentModels(rawModels);
  } catch {
    // Fall back to static stable model list when models.list fails
  }
  const stableCandidates = selectStableRescueModels(
    [...(preferredModel && preferredModel !== 'auto' ? [preferredModel] : []), ...discoveredIds],
    excludedModels
  );
  return stableCandidates[0];
}

async function executeMediaAnalysisPipelineWithRescue(params: {
  client: GoogleGenAI;
  mediaPart: Record<string, unknown>;
  context: string | undefined;
  preferredModel?: string;
  forcedSpeakerMode?: 'single' | 'duo';
  clientManagedOverload: boolean;
  sentPayload: MediaDiagnosticPayload['sentPayload'];
  responseFormat?: 'json_markdown' | 'plain_text';
  clientManagedRescue?: boolean;
  excludeModels?: string[];
  preferStableFallbackModel?: boolean;
}): Promise<
  | {
      ok: true;
      payload: Record<string, unknown>;
      modelUsed: string;
      autoFallbackUsed: boolean;
      fallbackReason?: 'not_found' | 'overload';
      apiFinishReason: string | null;
      blockReason: string | null;
    }
  | {
      ok: false;
      status: number;
      error: string;
      detail: string;
      rawError: string;
      modelAttempted: string;
      apiFinishReason: string | null;
      blockReason: string | null;
      attempts: MediaAnalysisAttemptDiagnostic[];
    }
> {
  const attempts: MediaAnalysisAttemptDiagnostic[] = [];
  const excludedModels = [...(params.excludeModels ?? [])];
  const responseFormat = params.responseFormat === 'plain_text' ? 'plain_text' : 'json_markdown';

  let effectivePreferredModel = params.preferredModel;
  if (params.preferStableFallbackModel) {
    const stablePick = await resolveStableRescueModelCandidate(
      params.client,
      params.preferredModel,
      excludedModels
    );
    if (stablePick) {
      effectivePreferredModel = stablePick;
    }
  }

  // Direct Plain-Text mode (invoked by Client Rescue Step 1 or Rescue Step 2)
  if (responseFormat === 'plain_text') {
    const stepLabel = params.preferStableFallbackModel
      ? `Bước cứu 2: Đổi Model ổn định (${params.sentPayload.transport === 'files_api' ? 'Files API' : 'Inline'} · Plain-Text)`
      : `Bước cứu 1: ${params.sentPayload.usedAudioExtraction ? 'Âm thanh WAV nhẹ (Mono 16kHz)' : 'Media gốc'} · Plain-Text`;

    const plainRun = await runPlainTextMediaRescueFallback(
      params.client,
      params.mediaPart,
      params.context,
      effectivePreferredModel,
      params.forcedSpeakerMode,
      params.clientManagedOverload,
      excludedModels
    );
    const meta = extractResponseMeta(plainRun.response);
    // Try plain-text Regex first, and also check JSON leniently in case the model returned JSON anyway
    const parsedFromPlain = parsePlainTextDialogueFallback(meta.rawModelText);
    const parsedFromJsonFallback =
      !parsedFromPlain || parsedFromPlain.segments.length === 0
        ? (() => {
            const j = tryParseJsonLenient(meta.rawModelText);
            return j ? normalizeMediaAnalysisPayload(j) : null;
          })()
        : null;
    const rescued =
      parsedFromPlain && parsedFromPlain.segments.length > 0
        ? parsedFromPlain
        : parsedFromJsonFallback && parsedFromJsonFallback.segments.length > 0
          ? parsedFromJsonFallback
          : null;

    attempts.push({
      step: stepLabel,
      model: plainRun.modelUsed,
      transport: params.sentPayload.transport,
      mimeType: params.sentPayload.mimeType,
      usedAudioExtraction: params.sentPayload.usedAudioExtraction,
      fileSizeMB: params.sentPayload.fileSizeMB,
      base64Chars: params.sentPayload.base64Chars,
      apiFinishReason: meta.apiFinishReason,
      blockReason: meta.blockReason,
      parsedSegmentCount: rescued?.segments.length ?? 0,
      rawModelText: meta.rawModelText,
    });

    if (rescued && rescued.segments.length > 0) {
      const sanitizedHeader = sanitizeServerSpeakerDetectionJson(
        rescued as unknown as Record<string, unknown>
      );
      return {
        ok: true,
        payload: {
          ...rescued,
          ...sanitizedHeader,
          characters: rescued.characters,
          segments: rescued.segments,
          lines: rescued.lines,
          usedPlainTextFallback: true,
          rescueStepUsed: stepLabel,
          apiFinishReason: meta.apiFinishReason,
          blockReason: meta.blockReason,
        },
        modelUsed: plainRun.modelUsed,
        autoFallbackUsed: plainRun.autoFallbackUsed || Boolean(params.preferStableFallbackModel),
        fallbackReason: plainRun.fallbackReason,
        apiFinishReason: meta.apiFinishReason,
        blockReason: meta.blockReason,
      };
    }

    const realRawError = formatMediaDiagnosticsRawError({
      model: plainRun.modelUsed,
      sentPayload: params.sentPayload,
      apiFinishReason: meta.apiFinishReason,
      blockReason: meta.blockReason,
      rawModelText: meta.rawModelText,
      attempts,
    });

    return {
      ok: false,
      status: 502,
      error:
        'AI không tách được câu thoại nào ở bước phục hồi văn bản thuần. Vui lòng kiểm tra chi tiết lỗi gốc.',
      detail: `Model ${plainRun.modelUsed} trả về 0 câu thoại (apiFinishReason: ${meta.apiFinishReason ?? 'UNKNOWN'}${meta.blockReason ? `, blockReason: ${meta.blockReason}` : ''}).`,
      rawError: realRawError,
      modelAttempted: plainRun.modelUsed,
      apiFinishReason: meta.apiFinishReason,
      blockReason: meta.blockReason,
      attempts,
    };
  }

  // Attempt 1: Primary JSON-in-Markdown prompt (NO responseSchema, NO responseMimeType)
  const primary = await runMediaAnalysisWithGemini(
    params.client,
    params.mediaPart,
    params.context,
    effectivePreferredModel,
    params.forcedSpeakerMode,
    params.clientManagedOverload,
    excludedModels
  );

  const primaryMeta = extractResponseMeta(primary.response);
  const parsedPrimary = tryParseJsonLenient(primaryMeta.rawModelText);
  const normalizedPrimary = parsedPrimary
    ? normalizeMediaAnalysisPayload(parsedPrimary)
    : parsePlainTextDialogueFallback(primaryMeta.rawModelText);

  attempts.push({
    step: `Lần 1: Phân tích ${params.sentPayload.usedAudioExtraction ? 'Âm thanh WAV' : 'Video/Media gốc'} (JSON Markdown)`,
    model: primary.modelUsed,
    transport: params.sentPayload.transport,
    mimeType: params.sentPayload.mimeType,
    usedAudioExtraction: params.sentPayload.usedAudioExtraction,
    fileSizeMB: params.sentPayload.fileSizeMB,
    base64Chars: params.sentPayload.base64Chars,
    apiFinishReason: primaryMeta.apiFinishReason,
    blockReason: primaryMeta.blockReason,
    parsedSegmentCount: normalizedPrimary?.segments.length ?? 0,
    rawModelText: primaryMeta.rawModelText,
  });

  if (normalizedPrimary && normalizedPrimary.segments.length > 0) {
    const sanitizedHeader = sanitizeServerSpeakerDetectionJson(
      normalizedPrimary as unknown as Record<string, unknown>
    );
    return {
      ok: true,
      payload: {
        ...normalizedPrimary,
        ...sanitizedHeader,
        characters: normalizedPrimary.characters,
        segments: normalizedPrimary.segments,
        lines: normalizedPrimary.lines,
        apiFinishReason: primaryMeta.apiFinishReason,
        blockReason: primaryMeta.blockReason,
      },
      modelUsed: primary.modelUsed,
      autoFallbackUsed: primary.autoFallbackUsed,
      fallbackReason: primary.fallbackReason,
      apiFinishReason: primaryMeta.apiFinishReason,
      blockReason: primaryMeta.blockReason,
    };
  }

  // When frontend manages the 3-step self-rescue (extracting WAV Mono 16kHz -> Plain-Text -> Stable Model + Files API),
  // return Attempt 1's exact diagnostics right away so the client can run Rescue Step 1 with lightweight extracted audio!
  if (params.clientManagedRescue) {
    const realRawError = formatMediaDiagnosticsRawError({
      model: primary.modelUsed,
      sentPayload: params.sentPayload,
      apiFinishReason: primaryMeta.apiFinishReason,
      blockReason: primaryMeta.blockReason,
      rawModelText: primaryMeta.rawModelText,
      attempts,
    });
    return {
      ok: false,
      status: 502,
      error:
        'Lần 1 không tách được câu thoại nào từ file này — hệ thống sẽ tự động kích hoạt các bước phục hồi.',
      detail: `Model ${primary.modelUsed} trả về 0 câu thoại (apiFinishReason: ${primaryMeta.apiFinishReason ?? 'UNKNOWN'}${primaryMeta.blockReason ? `, blockReason: ${primaryMeta.blockReason}` : ''}).`,
      rawError: realRawError,
      modelAttempted: primary.modelUsed,
      apiFinishReason: primaryMeta.apiFinishReason,
      blockReason: primaryMeta.blockReason,
      attempts,
    };
  }

  // Standalone server-side rescue fallback (if endpoint called without clientManagedRescue):
  // Rescue 1: Plain-Text on current model
  try {
    const rescue1 = await runPlainTextMediaRescueFallback(
      params.client,
      params.mediaPart,
      params.context,
      primary.modelUsed || params.preferredModel,
      params.forcedSpeakerMode,
      params.clientManagedOverload
    );
    const meta1 = extractResponseMeta(rescue1.response);
    const rescued1 = parsePlainTextDialogueFallback(meta1.rawModelText);
    attempts.push({
      step: 'Bước cứu 1: Văn bản thuần (Plain-Text trên model hiện tại)',
      model: rescue1.modelUsed,
      transport: params.sentPayload.transport,
      mimeType: params.sentPayload.mimeType,
      usedAudioExtraction: params.sentPayload.usedAudioExtraction,
      apiFinishReason: meta1.apiFinishReason,
      blockReason: meta1.blockReason,
      parsedSegmentCount: rescued1?.segments.length ?? 0,
      rawModelText: meta1.rawModelText,
    });
    if (rescued1 && rescued1.segments.length > 0) {
      const sanitizedHeader = sanitizeServerSpeakerDetectionJson(
        rescued1 as unknown as Record<string, unknown>
      );
      return {
        ok: true,
        payload: {
          ...rescued1,
          ...sanitizedHeader,
          characters: rescued1.characters,
          segments: rescued1.segments,
          lines: rescued1.lines,
          usedPlainTextFallback: true,
          rescueStepUsed: 'Bước cứu 1 (Plain-Text)',
          apiFinishReason: meta1.apiFinishReason,
          blockReason: meta1.blockReason,
        },
        modelUsed: rescue1.modelUsed,
        autoFallbackUsed: primary.autoFallbackUsed || rescue1.autoFallbackUsed,
        fallbackReason: rescue1.fallbackReason || primary.fallbackReason,
        apiFinishReason: meta1.apiFinishReason,
        blockReason: meta1.blockReason,
      };
    }
  } catch (rescueErr) {
    attempts.push({
      step: 'Bước cứu 1: Văn bản thuần (Plain-Text trên model hiện tại)',
      model: primary.modelUsed,
      error: rescueErr instanceof Error ? rescueErr.message : String(rescueErr),
    });
  }

  // Rescue 2: Alternate stable Flash model (Plain-Text)
  const triedSoFar = Array.from(new Set([...excludedModels, primary.modelUsed]));
  const altStableModel = await resolveStableRescueModelCandidate(
    params.client,
    undefined,
    triedSoFar
  );
  if (altStableModel) {
    try {
      const rescue2 = await runPlainTextMediaRescueFallback(
        params.client,
        params.mediaPart,
        params.context,
        altStableModel,
        params.forcedSpeakerMode,
        params.clientManagedOverload,
        triedSoFar
      );
      const meta2 = extractResponseMeta(rescue2.response);
      const rescued2 = parsePlainTextDialogueFallback(meta2.rawModelText);
      attempts.push({
        step: 'Bước cứu 2: Đổi Model Flash ổn định khác (Plain-Text)',
        model: rescue2.modelUsed,
        transport: params.sentPayload.transport,
        mimeType: params.sentPayload.mimeType,
        usedAudioExtraction: params.sentPayload.usedAudioExtraction,
        apiFinishReason: meta2.apiFinishReason,
        blockReason: meta2.blockReason,
        parsedSegmentCount: rescued2?.segments.length ?? 0,
        rawModelText: meta2.rawModelText,
      });
      if (rescued2 && rescued2.segments.length > 0) {
        const sanitizedHeader = sanitizeServerSpeakerDetectionJson(
          rescued2 as unknown as Record<string, unknown>
        );
        return {
          ok: true,
          payload: {
            ...rescued2,
            ...sanitizedHeader,
            characters: rescued2.characters,
            segments: rescued2.segments,
            lines: rescued2.lines,
            usedPlainTextFallback: true,
            rescueStepUsed: 'Bước cứu 2 (Đổi Model ổn định)',
            apiFinishReason: meta2.apiFinishReason,
            blockReason: meta2.blockReason,
          },
          modelUsed: rescue2.modelUsed,
          autoFallbackUsed: true,
          fallbackReason: rescue2.fallbackReason || primary.fallbackReason,
          apiFinishReason: meta2.apiFinishReason,
          blockReason: meta2.blockReason,
        };
      }
    } catch (rescue2Err) {
      attempts.push({
        step: 'Bước cứu 2: Đổi Model Flash ổn định khác (Plain-Text)',
        model: altStableModel,
        error: rescue2Err instanceof Error ? rescue2Err.message : String(rescue2Err),
      });
    }
  }

  const lastAttemptWithFinish = [...attempts].reverse().find((a) => a.apiFinishReason);
  const realRawError = formatMediaDiagnosticsRawError({
    model: lastAttemptWithFinish?.model || primary.modelUsed,
    sentPayload: params.sentPayload,
    apiFinishReason: lastAttemptWithFinish?.apiFinishReason ?? primaryMeta.apiFinishReason,
    blockReason: lastAttemptWithFinish?.blockReason ?? primaryMeta.blockReason,
    rawModelText: primaryMeta.rawModelText,
    attempts,
  });

  return {
    ok: false,
    status: 502,
    error:
      'AI không tách được câu thoại nào từ file này sau toàn bộ các bước tự phục hồi. Vui lòng bấm "Xem chi tiết lỗi gốc" để kiểm tra chi tiết từng bước.',
    detail: `Model ${primary.modelUsed} trả về 0 câu thoại (apiFinishReason: ${primaryMeta.apiFinishReason ?? 'UNKNOWN'}${primaryMeta.blockReason ? `, blockReason: ${primaryMeta.blockReason}` : ''}).`,
    rawError: realRawError,
    modelAttempted: primary.modelUsed,
    apiFinishReason: primaryMeta.apiFinishReason,
    blockReason: primaryMeta.blockReason,
    attempts,
  };
}

const app = express();
app.use(express.json({ limit: '25mb' }));

// Health check
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(process.env.GEMINI_API_KEY?.trim()),
  });
});

// Public runtime config for browser Supabase initialization (only public URL + Anon/Publishable Key; never private secrets)
app.get('/api/public-config', (_req: Request, res: Response) => {
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    process.env as Record<string, unknown>
  );
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    supabaseUrl,
    supabaseAnonKey,
  });
});

// 0. Lightweight API Key Validation Endpoint (never logs or echoes the raw key)
app.post('/api/test-key', async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    if (!customApiKey && !process.env.GEMINI_API_KEY?.trim()) {
      res.status(400).json({
        ok: false,
        error: 'Chưa cấu hình Key mặc định trên máy chủ.',
      });
      return;
    }

    const client = getTextClient(customApiKey);
    // Lightweight metadata check verifies key validity without burning generation tokens
    try {
      await client.models.get({ model: 'gemini-2.5-flash' });
    } catch (getErr) {
      if (isModelNotFoundError(getErr)) {
        // Key may have access to different model versions — verify via models.list(pageSize=1)
        const pager = await client.models.list({ config: { pageSize: 1 } });
        for await (const _item of pager) {
          break;
        }
      } else {
        throw getErr;
      }
    }

    res.json({
      ok: true,
      message: customApiKey
        ? 'API Key hợp lệ và kết nối thành công tới Google Gemini.'
        : 'Key mặc định của hệ thống đang hoạt động bình thường.',
    });
  } catch (err) {
    const formatted = formatGeminiError(err, Boolean(customApiKey), 'analysis');
    res.status(formatted.status).json({
      ok: false,
      error: formatted.message,
      detail: formatted.detail,
      rawError: formatted.rawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    });
  }
});

// 0B. List Available generateContent Models for the Active API Key
app.post('/api/models/list', async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    const client = getTextClient(customApiKey);
    const rawModels = await discoverAvailableModelsForClient(client);
    const ranked = selectRankedGenerateContentModels(rawModels);
    res.json({
      models: ranked,
    });
  } catch (err) {
    const formatted = formatGeminiError(err, Boolean(customApiKey), 'analysis');
    res.status(formatted.status).json({
      error: formatted.message,
      detail: formatted.detail,
      rawError: formatted.rawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    });
  }
});

// 1. Natural Spoken Khmer Scriptwriter & Translator
app.post('/api/translate', async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    const { inputText, context, voiceMode, analysisModel } = req.body as {
      inputText?: string;
      context?: string;
      voiceMode?: 'single' | 'dual';
      analysisModel?: string;
    };
    if (typeof inputText !== 'string' || !inputText.trim()) {
      res.status(400).json({
        error: 'Vui lòng nhập ý tưởng hoặc đoạn hội thoại tiếng Việt trước khi dịch.',
      });
      return;
    }

    const client = getTextClient(customApiKey);
    const mode = voiceMode === 'single' ? 'single' : 'dual';
    const contextDesc =
      CONTEXT_DESCRIPTIONS[context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;

    const modeRule =
      mode === 'single'
        ? `4. CHẾ ĐỘ 1 NGƯỜI NÓI (ĐỘC THOẠI / KỂ CHUYỆN / REVIEW):
   - Chuyển thể thành bài nói ĐỘC THOẠI tự nhiên của DUY NHẤT 1 NGƯỜI NÓI (tuyệt đối KHÔNG tạo hội thoại đối đáp 2 người).
   - Chia nội dung thành 3–6 đoạn ngắn gọn theo mạch cảm xúc/ý chính để người dùng dễ chỉnh sắc thái và chèn SFX giữa các đoạn.
   - Mọi đoạn trong mảng "lines" BẮT BUỘC dùng CÙNG MỘT tên nhân vật duy nhất (ví dụ: "Người dẫn chuyện", "Reviewer", hoặc tên nhân vật chính).`
        : `4. CHẾ ĐỘ 2 NGƯỜI NÓI (HỘI THOẠI / ĐỐI ĐÁP):
   - Chuyển thể thành kịch bản đối đáp tự nhiên giữa ĐÚNG 2 NHÂN VẬT (tuyệt đối không thêm nhân vật thứ 3).
   - Triển khai thành 4–8 lượt thoại qua lại tự nhiên theo đúng vai vế xưng hô Campuchia.
   - Chỉ sử dụng đúng 2 tên nhân vật nhất quán xuyên suốt mảng "lines" (ví dụ: "Bong Dara" & "Oun Sreyneang", "Cô chủ quán" & "Khách nữ").`;

    const systemInstruction = `Bạn là biên kịch bản xứ người Campuchia (Phnom Penh) kiêm chuyên gia chuyển thể thoại tiếng Việt sang tiếng Khmer khẩu ngữ tự nhiên (Natural Spoken Khmer) và phân tích hồ sơ nhân vật đa tín hiệu.

NGUYÊN TẮC BẮT BUỘC:
1. TUYỆT ĐỐI KHÔNG dịch máy móc theo văn viết trang trọng, hành chính hay sách giáo khoa.
2. Viết đúng văn nói đời thường tự nhiên của người Campuchia hiện đại: dùng các từ đệm khẩu ngữ mềm mại cuối câu như ណា, ហ្នឹង, ទៅ, ម៉េចដែរ, តើ, ហ្មង, ចាស៎, បាទ, អត់, អញ្ចឹង... tùy ngữ cảnh.
3. PHÂN TÍCH ĐỒNG THỜI 3 YẾU TỐ (Giới tính + Khoảng độ tuổi + Vai vế / Mối quan hệ) từ ngữ cảnh & cách xưng hô trong văn bản gốc (anh/chị/chú/cô/ông/bà/cháu/em, khách hàng/nhân viên, review...):
   - Trả về danh sách "characters" chuẩn hóa: gender ("male" hoặc "female"), ageGroup ("child" 5–14 | "young" 15–30 | "middle" 31–55 | "elder" 56+), ageRange (VD: "22–28 tuổi", "55–65 tuổi"), socialRole (vai vế cụ thể), relationship (mối quan hệ vai vế), toneStyle (tông giọng đặc trưng), analysisReason (1 câu giải thích ngắn), voiceId KHÓA CỨNG GIỚI TÍNH theo ma trận:
     • Nam ("male"): Puck (5–28t trẻ năng động), Fenrir (25–45t rõ dứt khoát), Charon (40–65t trầm ấm điềm đạm), Orus (50+t sâu uy tín bề trên).
     • Nữ ("female"): Leda (5–25t mềm ngọt dễ thương), Zephyr (18–32t tươi sáng bán hàng/review), Kore (28–48t rõ nét đĩnh đạc), Aoede (45+t ấm áp dịu dàng mẹ/cô/bà).
   - ĐỒNG BỘ VAI VẾ VÀO BẢN DỊCH KHMER: dùng chính ageRange, socialRole và relationship để chọn chuẩn xác đại từ xưng hô & kính ngữ tiếng Khmer (người lớn gọi ក្មួយ/អូន, người nhỏ/nhân viên xưng ខ្ញុំ/ក្មួយ gọi លោកពូ/អ្នកមីង/លោកតា/លោកយាយ, dùng đúng đuôi lịch sự បាទ cho Nam và ចាស/ចាស៎ cho Nữ).
${modeRule}
5. Cảm xúc (emotion) phải chọn đúng một trong các giá trị: "Tự nhiên", "Vui vẻ", "Thân thiện", "Ngạc nhiên", "Trầm lắng", "Cười nhẹ", "Hào hứng", "Ấm áp", "Hài hước".`;

    const translatePayload = {
      contents: `Chế độ giọng đọc: ${
        mode === 'single' ? '1 người nói (Độc thoại / Kể chuyện / Review)' : '2 người nói (Hội thoại đối đáp)'
      }\nBối cảnh: ${contextDesc}\n\nNội dung gốc tiếng Việt:\n${inputText.trim()}`,
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: {
              type: Type.STRING,
              description: 'Tiêu đề ngắn gọn tiếng Việt cho kịch bản',
            },
            contextSummary: {
              type: Type.STRING,
              description: 'Tóm tắt 1 câu về sắc thái và cách xưng hô tiếng Khmer đã chọn',
            },
            relationship: {
              type: Type.STRING,
              description:
                'Mô tả mối quan hệ vai vế giữa 2 nhân vật (hoặc vai trò của nhân vật chính nếu 1 người nói)',
            },
            characters: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING, description: 'Tên nhân vật khớp với characterName trong lines' },
                  gender: { type: Type.STRING, description: 'male hoặc female' },
                  ageGroup: { type: Type.STRING, description: 'child, young, middle hoặc elder' },
                  ageRange: { type: Type.STRING, description: 'Khoảng tuổi ước lượng, VD: 22–28 tuổi, 55–65 tuổi' },
                  socialRole: { type: Type.STRING, description: 'Vai vế / vị trí trong bối cảnh' },
                  relationship: { type: Type.STRING, description: 'Mối quan hệ vai vế giữa các nhân vật' },
                  toneStyle: { type: Type.STRING, description: 'Tông giọng & nhịp điệu đặc trưng' },
                  analysisReason: { type: Type.STRING, description: '1 câu giải thích ngắn lý do nhận diện' },
                  voiceId: {
                    type: Type.STRING,
                    description: 'Nam: Puck/Fenrir/Charon/Orus; Nữ: Leda/Zephyr/Kore/Aoede',
                  },
                  previewGreetingKhmer: { type: Type.STRING, description: 'Câu chào tiếng Khmer ngắn đúng vai vế' },
                  previewGreetingVi: { type: Type.STRING, description: 'Nghĩa tiếng Việt của câu chào' },
                },
                required: [
                  'name',
                  'gender',
                  'ageGroup',
                  'ageRange',
                  'socialRole',
                  'toneStyle',
                  'analysisReason',
                  'voiceId',
                ],
              },
            },
            lines: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  characterName: {
                    type: Type.STRING,
                    description: 'Tên nhân vật nói đoạn này',
                  },
                  khmerText: {
                    type: Type.STRING,
                    description: 'Lời thoại bằng chữ Khmer khẩu ngữ tự nhiên đúng vai vế & đuôi បាទ/ចាស៎',
                  },
                  vietnameseMeaning: {
                    type: Type.STRING,
                    description: 'Nghĩa tiếng Việt sát ngữ cảnh khẩu ngữ',
                  },
                  emotion: {
                    type: Type.STRING,
                    description:
                      'Một trong: Tự nhiên, Vui vẻ, Thân thiện, Ngạc nhiên, Trầm lắng, Cười nhẹ, Hào hứng, Ấm áp, Hài hước',
                  },
                  actingNote: {
                    type: Type.STRING,
                    description: 'Ghi chú sắc thái/cách nhấn giọng ngắn gọn bằng tiếng Việt',
                  },
                },
                required: [
                  'characterName',
                  'khmerText',
                  'vietnameseMeaning',
                  'emotion',
                  'actingNote',
                ],
              },
            },
          },
          required: ['title', 'contextSummary', 'relationship', 'characters', 'lines'],
        },
      },
    };

    const preferredTranslateModel =
      analysisModel === 'auto' ? 'auto' : normalizeModelId(analysisModel) || undefined;
    const clientManagedOverload = isClientManagedOverloadRequest(req);

    // Optional low-latency thinkingBudget: 0 ONLY for Tab 1 pure text translation (safely retries without it if unsupported)
    let translateResult: ModelFallbackResult;
    try {
      translateResult = await generateWithModelFallback(
        client,
        {
          ...translatePayload,
          config: {
            ...translatePayload.config,
            thinkingConfig: { thinkingBudget: 0 },
          },
        },
        preferredTranslateModel,
        clientManagedOverload
      );
    } catch (thinkErr) {
      const thinkMsg = thinkErr instanceof Error ? thinkErr.message : String(thinkErr);
      const thinkStatus = (thinkErr as { status?: number })?.status;
      if (
        thinkStatus === 400 ||
        /thinking|thinkingConfig|thinkingBudget|INVALID_ARGUMENT/i.test(thinkMsg)
      ) {
        translateResult = await generateWithModelFallback(
          client,
          translatePayload,
          preferredTranslateModel,
          clientManagedOverload
        );
      } else {
        throw thinkErr;
      }
    }

    const { response, modelUsed, autoFallbackUsed, fallbackReason } = translateResult;
    const translateMeta = extractResponseMeta(response);

    const parsed = safeParseGeminiJson<Record<string, unknown> & { lines?: unknown[] }>(
      response.text,
      'dịch kịch bản',
      {
        modelUsed,
        apiFinishReason: translateMeta.apiFinishReason,
        blockReason: translateMeta.blockReason,
      }
    );
    if (!Array.isArray(parsed.lines) || parsed.lines.length === 0) {
      res.status(502).json({
        error: 'Gemini trả về dữ liệu kịch bản rỗng. Vui lòng thử lại.',
        rawError: JSON.stringify({
          endpoint: '/api/translate',
          modelUsed,
          apiFinishReason: translateMeta.apiFinishReason,
          blockReason: translateMeta.blockReason,
          rawModelText: translateMeta.rawModelText.slice(0, 400),
        }),
      });
      return;
    }

    res.json({
      ...parsed,
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    });
  } catch (err) {
    const formatted = formatGeminiError(err, Boolean(customApiKey), 'analysis');
    res.status(formatted.status).json({
      error: formatted.message,
      detail: formatted.detail,
      rawError: formatted.rawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    });
  }
});

// 1B. Multimodal Media Analysis (Inline Base64 <= ~12MB binary payload)
app.post('/api/analyze-media', async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  let sentPayloadMeta: MediaDiagnosticPayload['sentPayload'] = {
    mimeType: 'unknown',
    fileSizeMB: 0,
    base64Chars: 0,
    usedAudioExtraction: false,
    transport: 'inline',
  };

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
    } = req.body as {
      mediaBase64?: string;
      mimeType?: string;
      context?: string;
      analysisModel?: string;
      forcedSpeakerMode?: 'single' | 'duo';
      usedAudioExtraction?: boolean;
      originalFileSizeBytes?: number;
      responseFormat?: 'json_markdown' | 'plain_text';
      clientManagedRescue?: boolean;
      excludeModels?: string[];
      preferStableFallbackModel?: boolean;
    };

    const cleanBase64 = typeof mediaBase64 === 'string' ? sanitizeBase64Payload(mediaBase64) : '';
    if (!cleanBase64 || cleanBase64.length < 16) {
      res.status(400).json({ error: 'Thiếu dữ liệu âm thanh/video để phân tích.' });
      return;
    }

    const mimeInfo = normalizeAllowedMediaMime(mimeType || 'video/mp4');
    if (!mimeInfo) {
      res.status(400).json({
        error: 'Định dạng file video/âm thanh không được hỗ trợ.',
      });
      return;
    }

    const approxPayloadBytes = Math.floor((cleanBase64.length * 3) / 4);
    const effectiveBytes =
      typeof originalFileSizeBytes === 'number' && originalFileSizeBytes > 0
        ? originalFileSizeBytes
        : approxPayloadBytes;
    sentPayloadMeta = {
      mimeType: mimeInfo.mimeType,
      fileSizeMB: effectiveBytes / (1024 * 1024),
      base64Chars: cleanBase64.length,
      usedAudioExtraction: Boolean(usedAudioExtraction),
      transport: 'inline',
    };

    const safeForcedMode =
      forcedSpeakerMode === 'single' || forcedSpeakerMode === 'duo'
        ? forcedSpeakerMode
        : undefined;
    const safeExcludeModels = Array.isArray(excludeModels)
      ? excludeModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : [];

    const client = getTextClient(customApiKey);
    const outcome = await executeMediaAnalysisPipelineWithRescue({
      client,
      mediaPart: {
        inlineData: {
          mimeType: mimeInfo.mimeType,
          data: cleanBase64,
        },
      },
      context,
      preferredModel:
        analysisModel === 'auto' ? 'auto' : normalizeModelId(analysisModel) || undefined,
      forcedSpeakerMode: safeForcedMode,
      clientManagedOverload: isClientManagedOverloadRequest(req),
      sentPayload: sentPayloadMeta,
      responseFormat: responseFormat === 'plain_text' ? 'plain_text' : 'json_markdown',
      clientManagedRescue: Boolean(clientManagedRescue),
      excludeModels: safeExcludeModels,
      preferStableFallbackModel: Boolean(preferStableFallbackModel),
    });

    if (!outcome.ok) {
      res.status(outcome.status).json({
        error: outcome.error,
        detail: outcome.detail,
        rawError: outcome.rawError,
        modelAttempted: outcome.modelAttempted,
        apiFinishReason: outcome.apiFinishReason,
        blockReason: outcome.blockReason,
        attempts: outcome.attempts,
      });
      return;
    }

    res.json({
      ...outcome.payload,
      modelUsed: outcome.modelUsed,
      autoFallbackUsed: outcome.autoFallbackUsed,
      fallbackReason: outcome.fallbackReason,
      apiFinishReason: outcome.apiFinishReason,
      blockReason: outcome.blockReason,
    });
  } catch (err) {
    const formatted = formatGeminiError(err, Boolean(customApiKey), 'analysis');
    const enrichedRawError = formatMediaDiagnosticsRawError({
      model: formatted.modelAttempted || 'unknown',
      sentPayload: sentPayloadMeta,
      finishReason: `HTTP_${formatted.status}`,
      sdkError: formatted.rawError,
    });
    res.status(formatted.status).json({
      error: formatted.message,
      detail: formatted.detail,
      rawError: enrichedRawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    });
  }
});

// 1C. Multimodal Media Analysis via Gemini Files API (Raw binary upload up to 60MB)
app.post(
  '/api/analyze-media/upload',
  express.raw({ type: '*/*', limit: '60mb' }),
  async (req: Request, res: Response) => {
    const customApiKey = extractRequestApiKey(req);
    let tempFilePath: string | null = null;
    let uploadedFileName: string | null = null;
    let client: GoogleGenAI | null = null;
    let sentPayloadMeta: MediaDiagnosticPayload['sentPayload'] = {
      mimeType: 'unknown',
      fileSizeMB: 0,
      usedAudioExtraction: false,
      transport: 'files_api',
    };

    try {
      const bodyBuffer = req.body;
      if (!Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) {
        res.status(400).json({ error: 'Không nhận được dữ liệu file video/âm thanh.' });
        return;
      }

      const mimeInfo = resolveUploadMediaMime(req);
      if (!mimeInfo) {
        res.status(400).json({
          error: 'Định dạng file video/âm thanh không hợp lệ hoặc chưa được hỗ trợ.',
        });
        return;
      }

      const usedAudioExtraction = req.header('x-used-audio-extraction') === '1';
      const headerOrigSize = Number(req.header('x-original-file-size') || '0');
      const effectiveBytes =
        Number.isFinite(headerOrigSize) && headerOrigSize > 0
          ? headerOrigSize
          : bodyBuffer.length;
      sentPayloadMeta = {
        mimeType: mimeInfo.mimeType,
        fileSizeMB: effectiveBytes / (1024 * 1024),
        usedAudioExtraction,
        transport: 'files_api',
      };

      const context = req.header('x-media-context') || 'daily_family';
      const rawForcedMode = req.header('x-forced-speaker-mode') || '';
      const safeForcedMode =
        rawForcedMode === 'single' || rawForcedMode === 'duo'
          ? rawForcedMode
          : undefined;
      const rawPreferredModel = req.header('x-analysis-model') || undefined;
      const preferredModel =
        rawPreferredModel === 'auto'
          ? 'auto'
          : normalizeModelId(rawPreferredModel) || undefined;

      // Strictly confine temporary file inside os.tmpdir() with random filename
      const tmpRoot = path.resolve(os.tmpdir());
      const uniqueName = `khmer-studio-media-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${mimeInfo.ext}`;
      tempFilePath = path.resolve(tmpRoot, uniqueName);
      if (!tempFilePath.startsWith(tmpRoot + path.sep)) {
        res.status(400).json({ error: 'Đường dẫn tạm không hợp lệ.' });
        return;
      }
      await fs.writeFile(tempFilePath, bodyBuffer);

      client = getTextClient(customApiKey);
      const uploaded = await client.files.upload({
        file: tempFilePath,
        config: { mimeType: mimeInfo.mimeType },
      });

      uploadedFileName = uploaded.name || null;
      let fileMeta = uploaded;

      // Poll until Gemini finishes processing video/audio file (max ~60s)
      const pollDeadline = Date.now() + 60_000;
      while (fileMeta.state === 'PROCESSING') {
        if (Date.now() > pollDeadline) {
          res.status(504).json({
            error: 'Gemini xử lý file video/âm thanh quá lâu. Vui lòng thử cắt ngắn file hơn.',
            rawError: formatMediaDiagnosticsRawError({
              model: preferredModel || 'auto',
              sentPayload: sentPayloadMeta,
              finishReason: 'FILES_API_PROCESSING_TIMEOUT',
              sdkError: `File ${uploadedFileName} still PROCESSING after 60s`,
            }),
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (!uploadedFileName) break;
        fileMeta = await client.files.get({ name: uploadedFileName });
      }

      if (fileMeta.state === 'FAILED' || !fileMeta.uri) {
        res.status(502).json({
          error: 'Gemini không thể giải mã file media này. Hãy thử chuyển sang MP4 (H.264/AAC) hoặc MP3/WAV.',
          rawError: formatMediaDiagnosticsRawError({
            model: preferredModel || 'auto',
            sentPayload: sentPayloadMeta,
            finishReason: `FILES_API_${fileMeta.state || 'FAILED'}`,
            sdkError: `Files API state=${fileMeta.state}, uri=${fileMeta.uri || 'missing'}`,
          }),
        });
        return;
      }

      const responseFormatHeader = req.header('x-response-format');
      const clientManagedRescueHeader = req.header('x-client-managed-rescue') === '1';
      const preferStableHeader = req.header('x-prefer-stable-model') === '1';
      const excludeModelsHeader = (req.header('x-exclude-models') || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);

      const outcome = await executeMediaAnalysisPipelineWithRescue({
        client,
        mediaPart: {
          fileData: {
            fileUri: fileMeta.uri,
            mimeType: fileMeta.mimeType || mimeInfo.mimeType,
          },
        },
        context,
        preferredModel,
        forcedSpeakerMode: safeForcedMode,
        clientManagedOverload: isClientManagedOverloadRequest(req),
        sentPayload: sentPayloadMeta,
        responseFormat: responseFormatHeader === 'plain_text' ? 'plain_text' : 'json_markdown',
        clientManagedRescue: clientManagedRescueHeader,
        excludeModels: excludeModelsHeader,
        preferStableFallbackModel: preferStableHeader,
      });

      if (!outcome.ok) {
        res.status(outcome.status).json({
          error: outcome.error,
          detail: outcome.detail,
          rawError: outcome.rawError,
          modelAttempted: outcome.modelAttempted,
          apiFinishReason: outcome.apiFinishReason,
          blockReason: outcome.blockReason,
          attempts: outcome.attempts,
        });
        return;
      }

      res.json({
        ...outcome.payload,
        modelUsed: outcome.modelUsed,
        autoFallbackUsed: outcome.autoFallbackUsed,
        fallbackReason: outcome.fallbackReason,
        apiFinishReason: outcome.apiFinishReason,
        blockReason: outcome.blockReason,
      });
    } catch (err) {
      const formatted = formatGeminiError(err, Boolean(customApiKey), 'analysis');
      const enrichedRawError = formatMediaDiagnosticsRawError({
        model: formatted.modelAttempted || 'unknown',
        sentPayload: sentPayloadMeta,
        finishReason: `HTTP_${formatted.status}`,
        sdkError: formatted.rawError,
      });
      res.status(formatted.status).json({
        error: formatted.message,
        detail: formatted.detail,
        rawError: enrichedRawError,
        isRateLimit: formatted.isRateLimit,
        isInvalidKey: formatted.isInvalidKey,
        isTransientOverload: formatted.isTransientOverload,
        modelAttempted: formatted.modelAttempted,
        retryAfterSec: formatted.retryAfterSec,
      });
    } finally {
      if (tempFilePath) {
        await fs.unlink(tempFilePath).catch(() => {
          // Ignore temp cleanup errors
        });
      }
      if (client && uploadedFileName) {
        await client.files.delete({ name: uploadedFileName }).catch(() => {
          // Ignore remote file cleanup errors
        });
      }
    }
  }
);

// 1D. Quick Audio+Visual Speaker Detection (Inline Base64 <= ~12MB)
app.post('/api/detect-speakers', async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    const { mediaBase64, mimeType, analysisModel } = req.body as {
      mediaBase64?: string;
      mimeType?: string;
      analysisModel?: string;
    };

    const cleanSpeakerBase64 =
      typeof mediaBase64 === 'string' ? sanitizeBase64Payload(mediaBase64) : '';
    if (!cleanSpeakerBase64 || cleanSpeakerBase64.length < 16) {
      res.status(400).json({ error: 'Thiếu dữ liệu video/âm thanh để quét số người nói.' });
      return;
    }

    const mimeInfo = normalizeAllowedMediaMime(mimeType || 'video/mp4');
    if (!mimeInfo) {
      res.status(400).json({
        error: 'Định dạng file video/âm thanh không được hỗ trợ.',
      });
      return;
    }

    const client = getTextClient(customApiKey);
    const { response, modelUsed, autoFallbackUsed, fallbackReason } = await runSpeakerDetectionWithGemini(
      client,
      {
        inlineData: {
          mimeType: mimeInfo.mimeType,
          data: cleanSpeakerBase64,
        },
      },
      analysisModel === 'auto' ? 'auto' : normalizeModelId(analysisModel) || undefined,
      isClientManagedOverloadRequest(req)
    );

    const detectMeta = extractResponseMeta(response);
    const parsed = safeParseGeminiJson<Record<string, unknown>>(
      response.text,
      'quét nhanh số người nói',
      {
        modelUsed,
        apiFinishReason: detectMeta.apiFinishReason,
        blockReason: detectMeta.blockReason,
      }
    );

    res.json({
      ...sanitizeServerSpeakerDetectionJson(parsed),
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    });
  } catch (err) {
    const formatted = formatGeminiError(err, Boolean(customApiKey), 'analysis');
    res.status(formatted.status).json({
      error: formatted.message,
      detail: formatted.detail,
      rawError: formatted.rawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    });
  }
});

// 1E. Quick Audio+Visual Speaker Detection via Gemini Files API (Raw binary upload up to 60MB)
app.post(
  '/api/detect-speakers/upload',
  express.raw({ type: '*/*', limit: '60mb' }),
  async (req: Request, res: Response) => {
    const customApiKey = extractRequestApiKey(req);
    let tempFilePath: string | null = null;
    let uploadedFileName: string | null = null;
    let client: GoogleGenAI | null = null;

    try {
      const bodyBuffer = req.body;
      if (!Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) {
        res.status(400).json({ error: 'Không nhận được dữ liệu file video/âm thanh.' });
        return;
      }

      const mimeInfo = resolveUploadMediaMime(req);
      if (!mimeInfo) {
        res.status(400).json({
          error: 'Định dạng file video/âm thanh không hợp lệ hoặc chưa được hỗ trợ.',
        });
        return;
      }

      const rawPreferredModel = req.header('x-analysis-model') || undefined;
      const preferredModel =
        rawPreferredModel === 'auto'
          ? 'auto'
          : normalizeModelId(rawPreferredModel) || undefined;

      const tmpRoot = path.resolve(os.tmpdir());
      const uniqueName = `khmer-studio-scan-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${mimeInfo.ext}`;
      tempFilePath = path.resolve(tmpRoot, uniqueName);
      if (!tempFilePath.startsWith(tmpRoot + path.sep)) {
        res.status(400).json({ error: 'Đường dẫn tạm không hợp lệ.' });
        return;
      }
      await fs.writeFile(tempFilePath, bodyBuffer);

      client = getTextClient(customApiKey);
      const uploaded = await client.files.upload({
        file: tempFilePath,
        config: { mimeType: mimeInfo.mimeType },
      });

      uploadedFileName = uploaded.name || null;
      let fileMeta = uploaded;

      const pollDeadline = Date.now() + 60_000;
      while (fileMeta.state === 'PROCESSING') {
        if (Date.now() > pollDeadline) {
          res.status(504).json({
            error: 'Gemini xử lý file quá lâu khi quét người nói.',
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (!uploadedFileName) break;
        fileMeta = await client.files.get({ name: uploadedFileName });
      }

      if (fileMeta.state === 'FAILED' || !fileMeta.uri) {
        res.status(502).json({
          error: 'Gemini không thể giải mã file media này để quét số người nói.',
        });
        return;
      }

      const { response, modelUsed, autoFallbackUsed, fallbackReason } = await runSpeakerDetectionWithGemini(
        client,
        {
          fileData: {
            fileUri: fileMeta.uri,
            mimeType: fileMeta.mimeType || mimeInfo.mimeType,
          },
        },
        preferredModel,
        isClientManagedOverloadRequest(req)
      );

      const uploadDetectMeta = extractResponseMeta(response);
      const parsed = safeParseGeminiJson<Record<string, unknown>>(
        response.text,
        'quét nhanh số người nói từ file lớn',
        {
          modelUsed,
          apiFinishReason: uploadDetectMeta.apiFinishReason,
          blockReason: uploadDetectMeta.blockReason,
        }
      );

      res.json({
        ...sanitizeServerSpeakerDetectionJson(parsed),
        modelUsed,
        autoFallbackUsed,
        fallbackReason,
      });
    } catch (err) {
      const formatted = formatGeminiError(err, Boolean(customApiKey), 'analysis');
      res.status(formatted.status).json({
        error: formatted.message,
        detail: formatted.detail,
        rawError: formatted.rawError,
        isRateLimit: formatted.isRateLimit,
        isInvalidKey: formatted.isInvalidKey,
        isTransientOverload: formatted.isTransientOverload,
        modelAttempted: formatted.modelAttempted,
        retryAfterSec: formatted.retryAfterSec,
      });
    } finally {
      if (tempFilePath) {
        await fs.unlink(tempFilePath).catch(() => {
          // Ignore temp cleanup errors
        });
      }
      if (client && uploadedFileName) {
        await client.files.delete({ name: uploadedFileName }).catch(() => {
          // Ignore remote file cleanup errors
        });
      }
    }
  }
);

// 2. Smart Auto-Casting (Voice ID + Character Profile + Khmer Greeting)
app.post('/api/auto-cast', async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    const { lines, context, voiceMode, characterNames, analysisModel } = req.body as {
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
    };

    if (!Array.isArray(lines) || lines.length === 0) {
      res.status(400).json({
        error: 'Cần có ít nhất 1 đoạn thoại trong kịch bản để AI phân vai giọng đọc.',
      });
      return;
    }

    const client = getTextClient(customApiKey);
    const mode = voiceMode === 'single' ? 'single' : 'dual';
    const contextDesc =
      CONTEXT_DESCRIPTIONS[context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;

    const scriptDump = lines
      .map((l, i) => {
        const charName = typeof l?.characterName === 'string' && l.characterName.trim()
          ? l.characterName.trim()
          : 'Nhân vật';
        const khmer = typeof l?.khmerText === 'string' ? l.khmerText.trim() : '';
        const vi = typeof l?.vietnameseMeaning === 'string' ? l.vietnameseMeaning.trim() : '';
        const emo = typeof l?.emotion === 'string' && l.emotion.trim() ? l.emotion.trim() : 'Tự nhiên';
        return `${i + 1}. ${charName}: "${khmer}" (Nghĩa: ${vi}; Cảm xúc: ${emo})`;
      })
      .join('\n');

    const targetRosterNote =
      mode === 'single'
        ? `Chế độ 1 người nói: chỉ trả về ĐÚNG 1 nhân vật chính (${characterNames?.[0] || lines[0].characterName}). Chọn 1 giọng phù hợp nhất với sắc thái toàn bài.`
        : `Chế độ 2 người nói: trả về ĐÚNG 2 nhân vật (${(characterNames || []).slice(0, 2).join(' và ')}). Bắt buộc chọn 2 Voice ID KHÁC NHAU tạo độ tương phản tự nhiên theo vai vế và giới tính.`;

    const systemInstruction = `Bạn là đạo diễn lồng tiếng chuyên nghiệp cho kịch bản tiếng Khmer.
Hãy phân tích toàn bộ kịch bản (xưng hô tiếng Khmer & nghĩa tiếng Việt, từ lịch sự បាទ/ចាស៎, vai vế, khoảng độ tuổi) và gán giọng gốc Gemini (Voice ID) phù hợp nhất.

${targetRosterNote}

${MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES}

Tạo thêm 1 câu chào tiếng Khmer khẩu ngữ ngắn (previewGreetingKhmer, tối đa 10-14 từ) đúng tính cách, giới tính (បាទ cho Nam / ចាស៎ cho Nữ) và vai vế nhân vật đó cùng nghĩa tiếng Việt (previewGreetingVi) để người dùng bấm nghe thử giọng.`;

    const { response, modelUsed, autoFallbackUsed, fallbackReason } = await generateWithModelFallback(
      client,
      {
        contents: `Bối cảnh: ${contextDesc}\n\nKịch bản hội thoại:\n${scriptDump}`,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              castingRationale: {
                type: Type.STRING,
                description: 'Giải thích ngắn 1 câu bằng tiếng Việt về cách phối giọng các nhân vật',
              },
              relationship: {
                type: Type.STRING,
                description: 'Mô tả mối quan hệ vai vế giữa 2 nhân vật (nếu 2 người nói)',
              },
              characters: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING, description: 'Đúng tên nhân vật trong kịch bản' },
                    voiceId: {
                      type: Type.STRING,
                      description: 'Nam: Puck/Fenrir/Charon/Orus; Nữ: Leda/Zephyr/Kore/Aoede',
                    },
                    gender: { type: Type.STRING, description: 'male hoặc female' },
                    ageGroup: {
                      type: Type.STRING,
                      description: 'Một trong: child, young, middle, elder',
                    },
                    ageRange: {
                      type: Type.STRING,
                      description: 'Khoảng độ tuổi ước lượng gọn, VD: 22–28 tuổi, 55–65 tuổi',
                    },
                    socialRole: {
                      type: Type.STRING,
                      description: 'Vai vế / vị trí trong bối cảnh',
                    },
                    relationship: {
                      type: Type.STRING,
                      description: 'Mối quan hệ vai vế giữa các nhân vật',
                    },
                    toneStyle: {
                      type: Type.STRING,
                      description: 'Tông giọng & nhịp điệu đặc trưng',
                    },
                    analysisReason: {
                      type: Type.STRING,
                      description: '1 câu giải thích ngắn lý do nhận diện',
                    },
                    defaultTone: {
                      type: Type.STRING,
                      description: 'Tông giọng mặc định ngắn gọn',
                    },
                    actingDirection: {
                      type: Type.STRING,
                      description: 'Hướng dẫn diễn xuất ngắn gọn bằng tiếng Việt cho nhân vật này',
                    },
                    previewGreetingKhmer: {
                      type: Type.STRING,
                      description: 'Câu chào tiếng Khmer khẩu ngữ ngắn đúng vai vế để nghe thử giọng',
                    },
                    previewGreetingVi: {
                      type: Type.STRING,
                      description: 'Nghĩa tiếng Việt của câu chào nghe thử',
                    },
                  },
                  required: [
                    'name',
                    'voiceId',
                    'gender',
                    'ageGroup',
                    'ageRange',
                    'socialRole',
                    'toneStyle',
                    'analysisReason',
                    'defaultTone',
                    'actingDirection',
                    'previewGreetingKhmer',
                    'previewGreetingVi',
                  ],
                },
              },
            },
            required: ['castingRationale', 'characters'],
          },
        },
      },
      analysisModel === 'auto' ? 'auto' : normalizeModelId(analysisModel) || undefined,
      isClientManagedOverloadRequest(req)
    );

    const parsed = safeParseGeminiJson<Record<string, unknown>>(
      response.text,
      'phân vai tự động'
    );
    res.json({
      ...parsed,
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    });
  } catch (err) {
    const formatted = formatGeminiError(err, Boolean(customApiKey), 'analysis');
    res.status(formatted.status).json({
      error: formatted.message,
      detail: formatted.detail,
      rawError: formatted.rawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    });
  }
});

// 3. Single-Speaker / Single-Line TTS (1-speaker combined, preview, or segmented per-line)
app.post('/api/tts/line', async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    const { text, voiceName, gender, style, ttsModel, pureTextOnly } = req.body as {
      text?: string;
      voiceName?: string;
      gender?: string;
      style?: string;
      expressive?: boolean;
      ttsModel?: string;
      pureTextOnly?: boolean;
    };

    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'Thiếu nội dung chữ Khmer cần đọc.' });
      return;
    }

    const cleanedText = sanitizeTtsText(text);
    if (!hasPronounceableContent(cleanedText)) {
      res.json({
        audioBase64: createSilentWavBase64(1.0, 24000),
        mimeType: 'audio/wav',
        sampleRate: 24000,
        modelUsed: 'silence_skip',
      });
      return;
    }

    const client = getTtsClient(customApiKey);
    const safeVoice = resolveSafeTtsVoice(voiceName, gender);
    const fallbackModel = 'gemini-2.5-flash-preview-tts';

    const firstResult = await generateTtsWithModelFallback(
      client,
      ttsModel,
      fallbackModel,
      (candidateModel) => {
        const isGemini38 = candidateModel.startsWith('gemini-3.8-');
        const contents = [
          {
            role: 'user',
            parts: [
              {
                text: cleanedText,
                ...(isGemini38 && style && !pureTextOnly
                  ? {
                      speechMetadata: {
                        style,
                      },
                    }
                  : {}),
              },
            ],
          },
        ];

        return {
          contents,
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: safeVoice,
                },
              },
            },
          },
        };
      },
      isClientManagedOverloadRequest(req)
    );

    let activeResponse = firstResult.response;
    const { modelUsed, autoFallbackUsed, fallbackReason } = firstResult;
    let part = activeResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    let base64Audio = part?.inlineData?.data;

    // Tier 2 retry with ultra-pure Khmer text if Tier 1 returned finishReason: "OTHER" / empty audio
    if (!base64Audio) {
      const ultraPureText =
        cleanedText
          .replace(/["""''«»`~—–\-:;!?()[\]{}]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim() || cleanedText;

      activeResponse = await client.models.generateContent({
        model: modelUsed,
        contents: [{ role: 'user', parts: [{ text: ultraPureText }] }],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: safeVoice,
              },
            },
          },
        },
      } as Parameters<GenerateContentFn>[0]);
      part = activeResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      base64Audio = part?.inlineData?.data;
    }

    const mimeType = part?.inlineData?.mimeType || 'audio/wav';
    const sampleRate = parsePcmSampleRateFromMime(mimeType, 24000);

    if (!base64Audio) {
      const ttsMeta = extractResponseMeta(activeResponse);
      res.status(502).json({
        error: 'Gemini TTS không trả về dữ liệu âm thanh cho câu thoại này.',
        isTtsEmptyAudio: true,
        modelAttempted: modelUsed,
        apiFinishReason: ttsMeta.apiFinishReason,
        blockReason: ttsMeta.blockReason,
        rawError: JSON.stringify({
          endpoint: '/api/tts/line',
          modelUsed,
          apiFinishReason: ttsMeta.apiFinishReason,
          blockReason: ttsMeta.blockReason,
          rawModelText: ttsMeta.rawModelText.slice(0, 300),
        }),
      });
      return;
    }

    res.json({
      audioBase64: base64Audio,
      mimeType,
      sampleRate,
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    });
  } catch (err) {
    const formatted = formatGeminiError(err, Boolean(customApiKey), 'tts');
    res.status(formatted.status).json({
      error: formatted.message,
      detail: formatted.detail,
      rawError: formatted.rawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    });
  }
});

// 4. Combined 1-Request Dual-Speaker TTS (multiSpeakerVoiceConfig)
app.post('/api/tts/multispeaker', async (req: Request, res: Response) => {
  const customApiKey = extractRequestApiKey(req);
  try {
    const { lines, speakers, ttsModel, pureTextOnly } = req.body as {
      lines?: Array<{ speaker: string; text: string; style?: string }>;
      speakers?: Array<{ speaker: string; voiceName: string; gender?: string }>;
      ttsModel?: string;
      pureTextOnly?: boolean;
    };

    if (!Array.isArray(lines) || lines.length === 0) {
      res.status(400).json({ error: 'Kịch bản trống, không thể tạo giọng đọc liền mạch.' });
      return;
    }
    if (!Array.isArray(speakers) || speakers.length !== 2) {
      res.status(400).json({
        error: 'Chế độ đọc liền mạch đa vai yêu cầu đúng 2 nhân vật.',
      });
      return;
    }

    const client = getTtsClient(customApiKey);

    // Defensively normalize & deduplicate speaker names (case-insensitively) so multiSpeakerVoiceConfig ALWAYS matches 100%
    const sp1Name =
      (typeof speakers[0]?.speaker === 'string' ? speakers[0].speaker : '').trim() || 'Speaker 1';
    const rawSp2 = (typeof speakers[1]?.speaker === 'string' ? speakers[1].speaker : '').trim();
    const sp2Name =
      rawSp2 && rawSp2.toLowerCase() !== sp1Name.toLowerCase()
        ? rawSp2
        : `${rawSp2 || 'Speaker'} 2`;
    const normalizedSpeakers = [
      {
        speaker: sp1Name,
        voiceName: resolveSafeTtsVoice(speakers[0]?.voiceName, speakers[0]?.gender ?? 'male'),
      },
      {
        speaker: sp2Name,
        voiceName: resolveSafeTtsVoice(speakers[1]?.voiceName, speakers[1]?.gender ?? 'female'),
      },
    ];

    const normalizedLines = lines
      .map((line) => {
        const cleanSp = (typeof line?.speaker === 'string' ? line.speaker : '').trim();
        const matchedSpeaker =
          cleanSp.toLowerCase() === sp2Name.toLowerCase() ||
          (rawSp2 &&
            cleanSp.toLowerCase() === rawSp2.toLowerCase() &&
            rawSp2.toLowerCase() !== sp1Name.toLowerCase())
            ? sp2Name
            : sp1Name;
        return {
          speaker: matchedSpeaker,
          text: sanitizeTtsText(typeof line?.text === 'string' ? line.text : ''),
          style: typeof line?.style === 'string' ? line.style : undefined,
        };
      })
      .filter((line) => hasPronounceableContent(line.text));

    if (normalizedLines.length === 0) {
      res.status(400).json({
        error: 'Tất cả dòng thoại đều đang trống. Vui lòng nhập chữ Khmer trước khi tạo giọng.',
      });
      return;
    }

    const speakerVoiceConfigs = normalizedSpeakers.map((sp) => ({
      speaker: sp.speaker,
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: sp.voiceName,
        },
      },
    }));

    const pureDialogueScript = normalizedLines
      .map((line) => `${line.speaker}: ${line.text}`)
      .join('\n');

    const firstResult = await generateTtsWithModelFallback(
      client,
      ttsModel,
      'gemini-2.5-flash-preview-tts',
      (candidateModel) => {
        const isGemini38 = candidateModel.startsWith('gemini-3.8-');
        const contents = isGemini38
          ? [
              {
                role: 'user',
                parts: normalizedLines.map((line) => ({
                  text: `${line.speaker}: ${line.text}`,
                  speechMetadata: {
                    speaker: line.speaker,
                    ...(line.style && !pureTextOnly ? { style: line.style } : {}),
                  },
                })),
              },
            ]
          : [
              {
                role: 'user',
                parts: [
                  {
                    text: pureDialogueScript,
                  },
                ],
              },
            ];

        return {
          contents,
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              multiSpeakerVoiceConfig: {
                speakerVoiceConfigs,
              },
            },
          },
        };
      },
      isClientManagedOverloadRequest(req)
    );

    let activeResponse = firstResult.response;
    const { modelUsed, autoFallbackUsed, fallbackReason } = firstResult;
    let part = activeResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    let base64Audio = part?.inlineData?.data;

    if (!base64Audio) {
      const strippedScript = normalizedLines
        .map(
          (line) =>
            `${line.speaker}: ${
              line.text.replace(/["""''«»`~—–\-]+/g, ' ').replace(/\s+/g, ' ').trim() || line.text
            }`
        )
        .join('\n');

      activeResponse = await client.models.generateContent({
        model: modelUsed,
        contents: [{ role: 'user', parts: [{ text: strippedScript }] }],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            multiSpeakerVoiceConfig: {
              speakerVoiceConfigs,
            },
          },
        },
      } as Parameters<GenerateContentFn>[0]);
      part = activeResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      base64Audio = part?.inlineData?.data;
    }

    const mimeType = part?.inlineData?.mimeType || 'audio/wav';
    const sampleRate = parsePcmSampleRateFromMime(mimeType, 24000);

    if (!base64Audio) {
      const multiMeta = extractResponseMeta(activeResponse);
      res.status(502).json({
        error: 'Gemini Multi-Speaker TTS không trả về dữ liệu âm thanh.',
        isTtsEmptyAudio: true,
        modelAttempted: modelUsed,
        apiFinishReason: multiMeta.apiFinishReason,
        blockReason: multiMeta.blockReason,
        rawError: JSON.stringify({
          endpoint: '/api/tts/multispeaker',
          modelUsed,
          apiFinishReason: multiMeta.apiFinishReason,
          blockReason: multiMeta.blockReason,
          rawModelText: multiMeta.rawModelText.slice(0, 300),
        }),
      });
      return;
    }

    res.json({
      audioBase64: base64Audio,
      mimeType,
      sampleRate,
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    });
  } catch (err) {
    const formatted = formatGeminiError(err, Boolean(customApiKey), 'tts');
    res.status(formatted.status).json({
      error: formatted.message,
      detail: formatted.detail,
      rawError: formatted.rawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    });
  }
});

// Structured JSON error handler for malformed JSON or oversized payloads on /api/*
app.use('/api', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (!err || res.headersSent) {
    next(err);
    return;
  }
  const errObj = err as { status?: number; statusCode?: number; type?: string; message?: string };
  if (errObj.type === 'entity.too.large' || errObj.status === 413 || errObj.statusCode === 413) {
    res.status(413).json({
      error: 'Dung lượng dữ liệu gửi lên vượt giới hạn cho phép của máy chủ.',
      detail: errObj.message || 'Payload too large',
    });
    return;
  }
  if (
    err instanceof SyntaxError ||
    errObj.type === 'entity.parse.failed' ||
    errObj.status === 400 ||
    errObj.statusCode === 400
  ) {
    res.status(400).json({
      error: 'Dữ liệu JSON gửi lên không hợp lệ.',
      detail: errObj.message || 'Invalid JSON body',
    });
    return;
  }
  res.status(500).json({
    error: 'Lỗi xử lý yêu cầu trên máy chủ.',
    detail: errObj.message || String(err),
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
