import { GoogleGenAI } from '@google/genai';
import type {
  GlossaryEntry,
  MediaAnalysisApiResponse,
  ScriptContextId,
  SpeakerDetectionApiResponse,
  SpeakerDetectionMode,
  TtsModelId,
  VisualKeyframe,
} from '../types';
import { buildGlossaryPromptBlock } from '../utils/glossary';
import {
  buildInitialModelQueue,
  buildInitialTtsModelQueue,
  extractSuggestedReplacementModel,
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
} from '../utils/modelSelector';
import {
  ANALYSIS_FLASH_MODEL,
  buildSafeThinkingConfig,
  rankProPriorityAnalysisModels,
  rankProPriorityTtsModels,
  resolveCandidateThinkingConfig,
  type ModelTaskPurpose,
} from '../utils/geminiModelSelector';
import { sanitizeServerSpeakerDetectionJson } from '../utils/speakerDetection';
import {
  extractModelText,
  formatMediaDiagnosticsRawError,
  normalizeMediaAnalysisPayload,
  parsePlainTextDialogueFallback,
  type MediaAnalysisAttemptDiagnostic,
  type MediaDiagnosticPayload,
} from '../utils/mediaResponseParser';
import {
  createSilentWavBase64,
  ensureWavBytes,
  hasPronounceableContent,
  resolveSafeTtsVoice,
  sanitizeTtsText,
  uint8ArrayToBase64,
} from '../utils/ttsHelpers';

export const CLIENT_MAX_INLINE_BYTES = 12 * 1024 * 1024; // 12 MB raw (~16 MB Base64, safely < 20 MB inlineData limit)
export const GEMINI_REQUEST_TIMEOUT_MS = 50_000;
export const GEMINI_INLINE_ANALYSIS_TIMEOUT_MS = 25_000;

type GenerateContentFn = GoogleGenAI['models']['generateContent'];

export interface ClientGeminiEngineErrorPayload {
  status: number;
  message: string;
  detail: string;
  rawError: string;
  rawErrorMessage?: string;
  isRateLimit: boolean;
  isInvalidKey: boolean;
  isTransientOverload: boolean;
  isTtsEmptyAudio?: boolean;
  isEmptyModelResponse?: boolean;
  modelAttempted?: string;
  retryAfterSec?: number;
  apiFinishReason?: string | null;
  blockReason?: string | null;
  candidatesCount?: number | null;
  rawModelTextSnippet?: string;
  attempts?: MediaAnalysisAttemptDiagnostic[];
}

export class ClientGeminiEngineError extends Error {
  status: number;
  detail: string;
  rawError: string;
  rawErrorMessage?: string;
  isRateLimit: boolean;
  isInvalidKey: boolean;
  isTransientOverload: boolean;
  isTtsEmptyAudio?: boolean;
  isEmptyModelResponse?: boolean;
  modelAttempted?: string;
  retryAfterSec?: number;
  apiFinishReason?: string | null;
  blockReason?: string | null;
  candidatesCount?: number | null;
  rawModelTextSnippet?: string;
  attempts?: MediaAnalysisAttemptDiagnostic[];

  constructor(payload: ClientGeminiEngineErrorPayload) {
    super(payload.message);
    this.name = 'ClientGeminiEngineError';
    this.status = payload.status;
    this.detail = payload.detail;
    this.rawError = payload.rawError;
    this.rawErrorMessage = payload.rawErrorMessage;
    this.isRateLimit = payload.isRateLimit;
    this.isInvalidKey = payload.isInvalidKey;
    this.isTransientOverload = payload.isTransientOverload;
    this.isTtsEmptyAudio = payload.isTtsEmptyAudio;
    this.isEmptyModelResponse = payload.isEmptyModelResponse;
    this.modelAttempted = payload.modelAttempted;
    this.retryAfterSec = payload.retryAfterSec;
    this.apiFinishReason = payload.apiFinishReason;
    this.blockReason = payload.blockReason;
    this.candidatesCount = payload.candidatesCount;
    this.rawModelTextSnippet = payload.rawModelTextSnippet;
    this.attempts = payload.attempts;
  }
}

export type ClientGeminiFactory = (apiKey: string, mode: 'text' | 'tts') => GoogleGenAI;

const defaultClientFactory: ClientGeminiFactory = (apiKey, _mode) => {
  const cleanKey = apiKey.trim();
  return new GoogleGenAI({
    apiKey: cleanKey,
    apiVersion: 'v1beta',
  });
};

let activeClientFactory: ClientGeminiFactory = defaultClientFactory;

export function setClientGeminiFactoryForTesting(factory: ClientGeminiFactory | null): void {
  activeClientFactory = factory ?? defaultClientFactory;
}

function getClient(apiKey: string, mode: 'text' | 'tts', operation: string): GoogleGenAI {
  const trimmed = (apiKey || '').trim();
  if (!trimmed) {
    throw new ClientGeminiEngineError({
      status: 401,
      message: 'Thiếu API Key cá nhân trong Kho API Key.',
      detail: 'Vui lòng mở Kho API Key và thêm Google Gemini API Key của bạn.',
      rawError: `[401] (${operation}) Missing personal API key for browser SDK`,
      isRateLimit: false,
      isInvalidKey: true,
      isTransientOverload: false,
    });
  }
  return activeClientFactory(trimmed, mode);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function estimateBase64DecodedBytes(cleanBase64: string): number {
  const len = cleanBase64.length;
  if (len === 0) return 0;
  const padding = cleanBase64.endsWith('==') ? 2 : cleanBase64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function isAllowedTtsModelId(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const normalized = normalizeModelId(modelId);
  return /^gemini-[a-z0-9._-]*tts[a-z0-9._-]*$/i.test(normalized);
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
  ['audio/aac', '.aac'],
]);

function normalizeAllowedMediaMime(
  raw: string | undefined
): { mimeType: string; ext: string } | null {
  const clean = (raw || '').split(';')[0].trim().toLowerCase();
  const ext = MEDIA_MIME_ALLOWLIST.get(clean);
  if (!ext) return null;
  if (clean === 'audio/mp3') return { mimeType: 'audio/mpeg', ext: '.mp3' };
  if (clean === 'audio/x-wav' || clean === 'audio/wave') return { mimeType: 'audio/wav', ext: '.wav' };
  if (clean === 'audio/m4a' || clean === 'audio/x-m4a') return { mimeType: 'audio/mp4', ext: '.m4a' };
  return { mimeType: clean, ext };
}

function sanitizeBase64Payload(raw: string): string {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  const withoutPrefix =
    commaIdx !== -1 && trimmed.slice(0, commaIdx).toLowerCase().includes('base64')
      ? trimmed.slice(commaIdx + 1)
      : trimmed;
  return withoutPrefix.replace(/\s+/g, '');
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

function extractNumericStatusFromError(err: unknown, rawMessage: string): number | undefined {
  const directStatus = (err as { status?: unknown })?.status;
  if (typeof directStatus === 'number' && directStatus >= 100 && directStatus < 600) {
    return directStatus;
  }
  const codeField = (err as { code?: unknown })?.code;
  if (typeof codeField === 'number' && codeField >= 100 && codeField < 600) {
    return codeField;
  }
  const match = rawMessage.match(
    /"code"\s*:\s*(\d{3})\b|\bHTTP\s+(\d{3})\b|\bstatus\s*[:=]\s*(\d{3})\b/i
  );
  const matchedNum = Number(match?.[1] || match?.[2] || match?.[3]);
  if (Number.isFinite(matchedNum) && matchedNum >= 400 && matchedNum < 600) {
    return matchedNum;
  }
  return undefined;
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

function extractFullRawApiError(err: unknown): string {
  if (err === null || err === undefined) return 'Unknown Gemini SDK error';
  const parts: string[] = [];
  const baseMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : (() => {
            try {
              return JSON.stringify(err);
            } catch {
              return String(err);
            }
          })();
  if (baseMessage && baseMessage.trim()) {
    parts.push(baseMessage.trim());
  }
  if (typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const extraObj: Record<string, unknown> = {};
    for (const key of ['status', 'code', 'statusText', 'error', 'errorDetails', 'details', 'body']) {
      if (rec[key] !== undefined && rec[key] !== null) {
        extraObj[key] = rec[key];
      }
    }
    if (rec.cause !== undefined && rec.cause !== null) {
      extraObj.cause = rec.cause instanceof Error ? rec.cause.message : rec.cause;
    }
    if (Object.keys(extraObj).length > 0) {
      try {
        const serialized = JSON.stringify(extraObj);
        if (serialized && serialized !== '{}' && !baseMessage.includes(serialized)) {
          parts.push(`apiPayload=${serialized}`);
        }
      } catch {
        // Ignore circular objects
      }
    }
  }
  return sanitizeRawApiError(parts.join(' | ') || 'Unknown Gemini SDK error');
}

function formatClientGeminiError(
  err: unknown,
  options: {
    operation: string;
    modelAttempted?: string;
    contextKind?: 'analysis' | 'tts';
  }
): ClientGeminiEngineErrorPayload {
  if (err instanceof ClientGeminiEngineError) {
    return {
      status: err.status,
      message: err.message,
      detail: err.detail,
      rawError: err.rawError,
      rawErrorMessage: err.rawErrorMessage || err.detail || err.message,
      isRateLimit: err.isRateLimit,
      isInvalidKey: err.isInvalidKey,
      isTransientOverload: err.isTransientOverload,
      isTtsEmptyAudio: err.isTtsEmptyAudio,
      isEmptyModelResponse: err.isEmptyModelResponse,
      modelAttempted: err.modelAttempted || options.modelAttempted,
      retryAfterSec: err.retryAfterSec,
      apiFinishReason: err.apiFinishReason,
      blockReason: err.blockReason,
      candidatesCount: err.candidatesCount,
      rawModelTextSnippet: err.rawModelTextSnippet,
      attempts: err.attempts,
    };
  }

  const contextKind = options.contextKind ?? 'analysis';
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown Gemini SDK error');
  const fullRawApiMessage = extractFullRawApiError(err);
  const rawStatus = extractNumericStatusFromError(err, fullRawApiMessage);
  const modelAttempted =
    (typeof (err as { modelAttempted?: unknown })?.modelAttempted === 'string'
      ? (err as { modelAttempted: string }).modelAttempted
      : undefined) || options.modelAttempted;
  const retryAfterSec = extractRetryAfterSec(fullRawApiMessage);

  const inferredStatus =
    rawStatus ??
    (/RESOURCE_EXHAUSTED|quota|rate limit/i.test(rawMessage)
      ? 429
      : /NOT_FOUND|is not found|no longer available/i.test(rawMessage)
        ? 404
        : /PERMISSION_DENIED|API_KEY_SERVICE_BLOCKED/i.test(rawMessage)
          ? 403
          : /API_KEY_INVALID|API key not valid/i.test(rawMessage)
            ? 400
            : isTransientUnavailableError(err)
              ? extractTransientStatusCode(err)
              : 500);

  const modelTag = modelAttempted ? ` - ${modelAttempted}` : '';
  const rawError = sanitizeRawApiError(
    `[${inferredStatus}${modelTag}] (${options.operation}) ${fullRawApiMessage}`
  );

  const isProxyOrEndpointUnsupported =
    /PROXY_GENERATION_DISABLED|generateContent is not supported|not supported for generateContent|is not supported for this method/i.test(
      `${rawMessage} ${fullRawApiMessage}`
    );

  if (isProxyOrEndpointUnsupported) {
    return {
      status: inferredStatus === 400 || inferredStatus === 404 ? inferredStatus : 400,
      message: `Model hoặc kênh gọi trực tiếp (${modelAttempted || 'auto'}) không hỗ trợ generateContent (${inferredStatus}).`,
      detail: 'Hệ thống sẽ tự động chuyển kênh dự phòng hoặc chuyển sang model khả dụng mà không đánh dấu lỗi API Key.',
      rawError,
      rawErrorMessage: fullRawApiMessage,
      isRateLimit: false,
      isInvalidKey: false,
      isTransientOverload: false,
      modelAttempted,
    };
  }

  if (
    inferredStatus === 401 ||
    (inferredStatus === 400 && /API_KEY_INVALID|API key not valid|INVALID_ARGUMENT.*key/i.test(rawMessage))
  ) {
    return {
      status: inferredStatus === 401 ? 401 : 400,
      message: `Gemini API Key không hợp lệ (${inferredStatus}).`,
      detail: 'Key sai định dạng hoặc đã bị thu hồi. Hệ thống sẽ bỏ qua Key này khi xoay vòng.',
      rawError,
      rawErrorMessage: fullRawApiMessage,
      isRateLimit: false,
      isInvalidKey: true,
      isTransientOverload: false,
      modelAttempted,
    };
  }

  if (
    inferredStatus === 403 ||
    /PERMISSION_DENIED|API_KEY_INVALID|API key not valid|CONSUMER_INVALID|API_KEY_SERVICE_BLOCKED/i.test(
      rawMessage
    )
  ) {
    const isAccountLevelRevoked =
      /API_KEY_INVALID|API key not valid|CONSUMER_INVALID|API_KEY_SERVICE_BLOCKED|revoked|deleted/i.test(
        rawMessage
      );
    const isModelLevelDenied =
      inferredStatus === 403 &&
      !isAccountLevelRevoked &&
      /model|gemini-|pro-preview|billing|tier|allowlist|access to|not supported|not available/i.test(
        rawMessage
      );
    return {
      status: 403,
      message: isModelLevelDenied
        ? `API Key chưa có quyền truy cập model ${modelAttempted || 'Pro'} (403).`
        : 'API Key bị từ chối hoặc chưa bật quyền truy cập Gemini API (403).',
      detail: isModelLevelDenied
        ? 'Hệ thống sẽ tự chuyển sang Key khác hoặc tầng Model tương thích mà không khóa Key này.'
        : 'Hãy kiểm tra lại quyền truy cập trên Google AI Studio hoặc chuyển sang Key khác.',
      rawError,
      rawErrorMessage: fullRawApiMessage,
      isRateLimit: false,
      isInvalidKey: !isModelLevelDenied,
      isTransientOverload: false,
      modelAttempted,
    };
  }

  if (inferredStatus === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(rawMessage)) {
    return {
      status: 429,
      message: 'API Key đã chạm giới hạn lượt gọi (Lỗi 429).',
      detail: retryAfterSec
        ? `Cần chờ khoảng ${retryAfterSec} giây trước khi gọi lại, hoặc đổi API Key / Model khác ngay.`
        : 'Key đã tạm hết hạn mức (mặc định nghỉ 15 phút) — hãy đổi API Key hoặc Model khác.',
      rawError,
      rawErrorMessage: fullRawApiMessage,
      isRateLimit: true,
      isInvalidKey: false,
      isTransientOverload: false,
      modelAttempted,
      retryAfterSec,
    };
  }

  if (inferredStatus === 404 || isModelNotFoundError(err)) {
    return {
      status: 404,
      message:
        contextKind === 'tts'
          ? `Model giọng đọc Gemini TTS (${modelAttempted || 'auto'}) không khả dụng với API Key này (404).`
          : `Model Gemini (${modelAttempted || 'auto'}) không khả dụng với API Key này (404).`,
      detail:
        contextKind === 'tts'
          ? 'Vui lòng chọn Model TTS khác ở cột phải (ví dụ: gemini-2.5-flash-preview-tts hoặc gemini-2.5-pro-preview-tts).'
          : 'Hệ thống sẽ tự bỏ qua model này trên API Key hiện tại và chuyển sang model tương thích.',
      rawError,
      rawErrorMessage: fullRawApiMessage,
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
      rawErrorMessage: fullRawApiMessage,
      isRateLimit: false,
      isInvalidKey: false,
      isTransientOverload: true,
      modelAttempted,
    };
  }

  return {
    status: inferredStatus >= 400 && inferredStatus < 600 ? inferredStatus : 500,
    message: `Không thể hoàn tất yêu cầu Gemini API (${inferredStatus}).`,
    detail: fullRawApiMessage,
    rawError,
    rawErrorMessage: fullRawApiMessage,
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
    if (responseMeta?.modelUsed) {
      (err as { modelAttempted?: string }).modelAttempted = responseMeta.modelUsed;
    }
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
        // Fall through
      }
    }
    const err = new Error(
      `Dữ liệu JSON từ Gemini (${fallbackLabel}) không hợp lệ hoặc bị cắt ngang. Vui lòng thử lại.${metaSuffix}`
    );
    (err as { status?: number }).status = 502;
    if (responseMeta?.modelUsed) {
      (err as { modelAttempted?: string }).modelAttempted = responseMeta.modelUsed;
    }
    throw err;
  }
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
        // Try array slice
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

function extractResponseMeta(response: Awaited<ReturnType<GenerateContentFn>>): {
  rawModelText: string;
  apiFinishReason: string | null;
  blockReason: string | null;
  candidatesCount: number;
} {
  const extracted = extractModelText(response);
  return {
    rawModelText: extracted.text,
    apiFinishReason: extracted.finishReason,
    blockReason: extracted.blockReason,
    candidatesCount: extracted.candidatesCount,
  };
}

function isClientAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true;
  if (typeof e.message === 'string' && /\bAbortError\b|This operation was aborted|signal is aborted/i.test(e.message)) {
    return true;
  }
  return false;
}

function createAbortError(message = 'The operation was aborted.'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

async function discoverAvailableModelsForClient(
  client: GoogleGenAI,
  signal?: AbortSignal
): Promise<RawGeminiModelInfo[]> {
  throwIfAborted(signal);
  if (!client?.models || typeof client.models.list !== 'function') {
    return [];
  }
  const collected: RawGeminiModelInfo[] = [];
  const pager = await client.models.list({
    config: { pageSize: 100, ...(signal ? { abortSignal: signal } : {}) },
  });
  for await (const item of pager) {
    throwIfAborted(signal);
    collected.push({
      name: item.name,
      supportedActions: item.supportedActions,
    });
    if (collected.length >= 100) break;
  }
  return collected;
}

export function sanitizeConfigForModel(
  candidateModel: string,
  config: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!config) return undefined;
  // ALWAYS preserve `abortSignal` across ALL model families (TTS, Gemini 2.0, 2.5, 3.x, 4.x).
  const lower = normalizeModelId(candidateModel).toLowerCase();

  // TTS models: NEVER pass thinkingConfig, systemInstruction, or responseMimeType
  if (lower.includes('tts')) {
    const {
      thinkingConfig: _tc,
      systemInstruction: _si,
      responseMimeType: _rmt,
      ...rest
    } = config;
    return Object.keys(rest).length > 0 ? rest : undefined;
  }

  // Gemini 2.0-* or ANY Pro model: strip thinkingConfig completely
  if (lower.startsWith('gemini-2.0-') || lower.includes('-pro') || lower.endsWith('pro')) {
    const { thinkingConfig: _tc, ...rest } = config;
    return Object.keys(rest).length > 0 ? rest : undefined;
  }

  // Gemini 4.x: omit sampling overrides and legacy thinkingBudget (keep thinkingLevel if present)
  if (lower.startsWith('gemini-4')) {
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

  // Gemini 3.*-flash: keep ONLY thinkingLevel inside thinkingConfig (strip thinkingBudget)
  if (lower.startsWith('gemini-3') && lower.includes('flash')) {
    const { thinkingConfig, ...rest } = config;
    if (thinkingConfig && typeof thinkingConfig === 'object' && !Array.isArray(thinkingConfig)) {
      const rawTc = thinkingConfig as Record<string, unknown>;
      if (typeof rawTc.thinkingLevel === 'string' && rawTc.thinkingLevel.trim()) {
        rest.thinkingConfig = {
          thinkingLevel: lower === 'gemini-3.8-flash' && rawTc.thinkingLevel.trim().toUpperCase() === 'MINIMAL'
            ? 'LOW' : rawTc.thinkingLevel.trim().toUpperCase(),
        };
      }
    }
    return Object.keys(rest).length > 0 ? rest : undefined;
  }

  // Other Gemini 3.* (non-flash): strip thinkingConfig
  if (lower.startsWith('gemini-3')) {
    const { thinkingConfig: _tc, ...rest } = config;
    return Object.keys(rest).length > 0 ? rest : undefined;
  }

  // Gemini 2.5-flash: strip thinkingLevel (prevent HTTP 400 on fallback 3.* -> 2.5);
  // if thinkingLevel was set without thinkingBudget, auto-convert to { thinkingBudget: 0 }.
  if (lower.startsWith('gemini-2.5-') && lower.includes('flash')) {
    const { thinkingConfig, ...rest } = config;
    if (thinkingConfig && typeof thinkingConfig === 'object' && !Array.isArray(thinkingConfig)) {
      const rawTc = thinkingConfig as Record<string, unknown>;
      const hadThinkingLevel = rawTc.thinkingLevel !== undefined;
      const { thinkingLevel: _tl, ...cleanThinking } = rawTc;
      if (hadThinkingLevel && cleanThinking.thinkingBudget === undefined) {
        cleanThinking.thinkingBudget = 0;
      }
      if (Object.keys(cleanThinking).length > 0) {
        rest.thinkingConfig = cleanThinking;
      }
    }
    return Object.keys(rest).length > 0 ? rest : undefined;
  }

  // Safe default for any other model: strip thinkingLevel
  if (config.thinkingConfig && typeof config.thinkingConfig === 'object' && !Array.isArray(config.thinkingConfig)) {
    const { thinkingConfig, ...rest } = config;
    const { thinkingLevel: _tl, ...cleanThinking } = thinkingConfig as Record<string, unknown>;
    if (Object.keys(cleanThinking).length > 0) {
      rest.thinkingConfig = cleanThinking;
    }
    return Object.keys(rest).length > 0 ? rest : undefined;
  }

  return config;
}

function isClientThinkingConfigBadRequestError(err: unknown): boolean {
  if (isClientAbortError(err)) return false;
  if (!err || typeof err !== 'object') return false;
  const e = err as Record<string, unknown>;
  const status =
    typeof e.status === 'number'
      ? e.status
      : typeof e.statusCode === 'number'
        ? e.statusCode
        : typeof (e.error as Record<string, unknown> | undefined)?.code === 'number'
          ? ((e.error as Record<string, unknown>).code as number)
          : 0;
  let msg = '';
  if (typeof e.message === 'string') msg += ` ${e.message}`;
  if (typeof e.detail === 'string') msg += ` ${e.detail}`;
  try {
    if (!msg.trim()) msg = JSON.stringify(err);
  } catch {
    // Ignore circular stringify error
  }
  if (/API_KEY_INVALID|API key not valid|PROXY_GENERATION_DISABLED|generateContent is not supported/i.test(msg)) {
    return false;
  }
  const isHttp400 = status === 400 || /\b400\b|INVALID_ARGUMENT/i.test(msg);
  if (!isHttp400) return false;
  return /thinking|thinkingLevel|thinkingBudget/i.test(msg);
}

/**
 * Executes `client.models.generateContentStream` for non-TTS requests (to keep the HTTP stream alive
 * and avoid idle client/proxy timeouts on dense audio) while strictly keeping unary
 * `client.models.generateContent` for all `*-tts` models and mock clients without streaming.
 * Includes an automatic single-shot HTTP 400 thinkingConfig strip-and-retry on the exact same model
 * (works even when `strictModel: true` / `MAX_MODEL_ATTEMPTS = 1`).
 */
export async function callGenerateContentWithThinkingFallback(
  client: GoogleGenAI,
  requestParams: {
    model: string;
    contents: unknown;
    config?: Record<string, unknown>;
  },
  options?: {
    timeoutMs?: number;
  }
): Promise<Awaited<ReturnType<GenerateContentFn>>> {
  const effectiveTimeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : GEMINI_REQUEST_TIMEOUT_MS;
  const safeConfig = sanitizeConfigForModel(requestParams.model, requestParams.config);
  const firstPayload = {
    model: requestParams.model,
    contents: requestParams.contents,
    ...(safeConfig ? { config: safeConfig } : {}),
  } as Parameters<GenerateContentFn>[0];

  const isTtsModel = normalizeModelId(requestParams.model).toLowerCase().includes('tts');
  const modelsApi = client.models as unknown as {
    generateContent: GenerateContentFn;
    generateContentStream?: (
      params: Parameters<GenerateContentFn>[0]
    ) => Promise<AsyncIterable<Record<string, unknown>>>;
  };
  const useStreaming = !isTtsModel && typeof modelsApi.generateContentStream === 'function';

  const invokeOnce = async (
    payload: Parameters<GenerateContentFn>[0]
  ): Promise<Awaited<ReturnType<GenerateContentFn>>> => {
    const controller = new AbortController();
    let timedOut = false;
    const rawConfig = payload.config as Record<string, unknown> | undefined;
    const externalSignal = rawConfig?.abortSignal as AbortSignal | undefined;
    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Gemini request timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);

    const payloadWithSignal = {
      ...payload,
      config: {
        ...(rawConfig ?? {}),
        abortSignal: controller.signal,
      },
    } as Parameters<GenerateContentFn>[0];

    try {
      if (!useStreaming) {
        return await client.models.generateContent(payloadWithSignal);
      }

      const stream = await modelsApi.generateContentStream!(payloadWithSignal);
      let fullText = '';
      let lastFinishReason: string | undefined;
      let lastBlockReason: string | undefined;
      let lastPromptFeedback: unknown;

      for await (const chunk of stream) {
        if (controller.signal.aborted) {
          throw controller.signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }
        if (!chunk || typeof chunk !== 'object') continue;
        const chunkRec = chunk as {
          text?: unknown;
          candidates?: Array<{
            finishReason?: string;
            content?: { parts?: Array<{ text?: unknown; thought?: unknown }> };
          }>;
          promptFeedback?: { blockReason?: string } & Record<string, unknown>;
        };

        let chunkText = '';
        try {
          const piece = chunkRec.text;
          if (typeof piece === 'string' && piece) {
            chunkText = piece;
          }
        } catch {
          // Ignore getter errors on safety-blocked or metadata-only stream chunks
        }

        if (!chunkText && Array.isArray(chunkRec.candidates?.[0]?.content?.parts)) {
          for (const part of chunkRec.candidates[0].content.parts) {
            if (part && typeof part.text === 'string' && !part.thought) {
              chunkText += part.text;
            }
          }
        }
        if (chunkText) {
          fullText += chunkText;
        }

        const finishReason = chunkRec.candidates?.[0]?.finishReason;
        if (finishReason) {
          lastFinishReason = finishReason;
        }
        if (chunkRec.promptFeedback !== undefined) {
          lastPromptFeedback = chunkRec.promptFeedback;
          if (
            typeof chunkRec.promptFeedback?.blockReason === 'string' &&
            chunkRec.promptFeedback.blockReason
          ) {
            lastBlockReason = chunkRec.promptFeedback.blockReason;
          }
        }
      }

      if (controller.signal.aborted) {
        throw controller.signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }

      const resolvedPromptFeedback =
        lastPromptFeedback !== undefined
          ? lastPromptFeedback
          : lastBlockReason
            ? { blockReason: lastBlockReason }
            : undefined;

      return {
        text: fullText,
        candidates: [
          {
            content: { parts: [{ text: fullText }] },
            ...(lastFinishReason ? { finishReason: lastFinishReason } : {}),
          },
        ],
        ...(resolvedPromptFeedback !== undefined ? { promptFeedback: resolvedPromptFeedback } : {}),
      } as unknown as Awaited<ReturnType<GenerateContentFn>>;
    } catch (invokeErr: unknown) {
      if (timedOut && !externalSignal?.aborted) {
        throw new ClientGeminiEngineError({
          status: 504,
          message:
            'Máy chủ Gemini phản hồi quá thời gian cho phép (504). Vui lòng thử lại sau giây lát.',
          detail: `Yêu cầu tới model ${requestParams.model} đã quá hạn sau ${effectiveTimeoutMs / 1000} giây.`,
          rawError: sanitizeRawApiError(
            `[504 - ${requestParams.model}] (generateContent${useStreaming ? 'Stream' : ''}) Request aborted after ${effectiveTimeoutMs}ms timeout`
          ),
          isRateLimit: false,
          isInvalidKey: false,
          isTransientOverload: true,
          modelAttempted: requestParams.model,
        });
      }
      throw invokeErr;
    } finally {
      clearTimeout(timeoutId);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };

  try {
    return await invokeOnce(firstPayload);
  } catch (err: unknown) {
    if (isClientAbortError(err)) {
      throw err;
    }
    const hadThinkingConfig = Boolean(
      safeConfig && typeof safeConfig === 'object' && 'thinkingConfig' in safeConfig && safeConfig.thinkingConfig
    );
    if (hadThinkingConfig && isClientThinkingConfigBadRequestError(err)) {
      const { thinkingConfig: _removed, ...restConfig } = safeConfig!;
      const retryPayload = {
        model: requestParams.model,
        contents: requestParams.contents,
        ...(Object.keys(restConfig).length > 0 ? { config: restConfig } : {}),
      } as Parameters<GenerateContentFn>[0];
      return await invokeOnce(retryPayload);
    }
    throw err;
  }
}

interface ModelFallbackResult {
  response: Awaited<ReturnType<GenerateContentFn>>;
  modelUsed: string;
  autoFallbackUsed: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

async function generateWithModelFallback(
  client: GoogleGenAI,
  params: Omit<Parameters<GenerateContentFn>[0], 'model'>,
  preferredModel?: string,
  clientManagedOverload = true,
  excludeModels: string[] = [],
  strictModel = false,
  fallbackOptions?: {
    purpose?: ModelTaskPurpose;
    timeoutMs?: number;
  }
): Promise<ModelFallbackResult> {
  const normalizedStrict =
    strictModel && preferredModel && preferredModel !== 'auto'
      ? normalizeModelId(preferredModel)
      : '';
  const excludedSet = new Set(
    excludeModels.map((m) => normalizeModelId(m).toLowerCase()).filter(Boolean)
  );
  const queue = normalizedStrict
    ? [normalizedStrict]
    : buildInitialModelQueue(preferredModel).filter((m) => !excludedSet.has(m.toLowerCase()));
  if (queue.length === 0) {
    queue.push(...buildInitialModelQueue(preferredModel));
  }
  const initialModel = queue[0];
  const tried = new Set<string>(
    normalizedStrict ? [] : excludeModels.map((m) => normalizeModelId(m)).filter(Boolean)
  );
  let discoveredOnce = Boolean(normalizedStrict);
  let sawNotFound = false;
  let sawOverload = false;
  let attempts = 0;
  const MAX_MODEL_ATTEMPTS = normalizedStrict ? 1 : 6;
  let lastError: unknown;

  while (queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
    const candidateModel = queue.shift()!;
    if (tried.has(candidateModel)) continue;
    tried.add(candidateModel);
    attempts++;

    try {
      const baseConfigObj =
        params.config && typeof params.config === 'object'
          ? { ...(params.config as Record<string, unknown>) }
          : undefined;
      const hasExplicitThinking = Boolean(
        baseConfigObj &&
          'thinkingConfig' in baseConfigObj &&
          baseConfigObj.thinkingConfig !== undefined
      );
      const candidateThinking = !hasExplicitThinking
        ? resolveCandidateThinkingConfig(
            candidateModel,
            preferredModel,
            fallbackOptions?.purpose
          )
        : undefined;
      const mergedConfig = candidateThinking
        ? { ...(baseConfigObj ?? {}), thinkingConfig: candidateThinking }
        : baseConfigObj;
      const safeConfig = sanitizeConfigForModel(candidateModel, mergedConfig);
      const response = await callGenerateContentWithThinkingFallback(
        client,
        {
          model: candidateModel,
          contents: params.contents,
          config: safeConfig,
        },
        fallbackOptions?.timeoutMs ? { timeoutMs: fallbackOptions.timeoutMs } : undefined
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
      if (isClientAbortError(err)) {
        throw err;
      }
      lastError = attachModelAttempted(err, candidateModel);

      if (isModelNotFoundError(err)) {
        sawNotFound = true;
        const suggested = !normalizedStrict
          ? extractSuggestedReplacementModel(err, candidateModel)
          : null;
        if (
          suggested &&
          !suggested.toLowerCase().includes('tts') &&
          !tried.has(suggested) &&
          !queue.includes(suggested)
        ) {
          queue.unshift(suggested);
        }
        if (!discoveredOnce) {
          discoveredOnce = true;
          try {
            const rawModels = await discoverAvailableModelsForClient(client);
            const ranked = selectRankedGenerateContentModels(rawModels, tried);
            if (ranked.length > 0) {
              const prioritized =
                suggested &&
                !suggested.toLowerCase().includes('tts') &&
                !tried.has(suggested)
                  ? [suggested, ...ranked.filter((m) => m !== suggested)]
                  : ranked;
              const remainingStatic = queue.filter((m) => !prioritized.includes(m));
              queue.length = 0;
              queue.push(...prioritized, ...remainingStatic);
            }
          } catch {
            // Continue with remaining static fallbacks
          }
        }
        if (queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
          continue;
        }
        throw lastError;
      }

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
  buildRequestForModel: (modelId: string) => Omit<Parameters<GenerateContentFn>[0], 'model'>,
  clientManagedOverload = true,
  strictModel = false
): Promise<ModelFallbackResult> {
  const safeRequested =
    requestedModel && requestedModel !== 'auto' && isAllowedTtsModelId(requestedModel)
      ? normalizeModelId(requestedModel)
      : undefined;
  const normalizedStrict =
    strictModel && requestedModel && requestedModel !== 'auto'
      ? normalizeModelId(requestedModel)
      : '';
  const queue = normalizedStrict
    ? [normalizedStrict]
    : buildInitialTtsModelQueue(safeRequested, fallbackModel);
  const initialModel = queue[0];
  const tried = new Set<string>();
  let discoveredOnce = Boolean(normalizedStrict);
  let sawNotFound = false;
  let sawOverload = false;
  let attempts = 0;
  const MAX_MODEL_ATTEMPTS = normalizedStrict ? 1 : 6;
  let lastError: unknown;

  while (queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
    const candidateModel = queue.shift()!;
    if (tried.has(candidateModel)) continue;
    tried.add(candidateModel);
    attempts++;

    try {
      const requestPayload = buildRequestForModel(candidateModel);
      const sanitizedTtsConfig = sanitizeConfigForModel(
        candidateModel,
        requestPayload.config as Record<string, unknown> | undefined
      );
      const response = await callGenerateContentWithThinkingFallback(client, {
        model: candidateModel,
        contents: requestPayload.contents,
        config: sanitizedTtsConfig,
      });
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
      if (isClientAbortError(err)) {
        throw err;
      }
      lastError = attachModelAttempted(err, candidateModel);

      if (isModelNotFoundError(err)) {
        sawNotFound = true;
        const suggestedTts = !normalizedStrict
          ? extractSuggestedReplacementModel(err, candidateModel)
          : null;
        if (
          suggestedTts &&
          isAllowedTtsModelId(suggestedTts) &&
          !tried.has(suggestedTts) &&
          !queue.includes(suggestedTts)
        ) {
          queue.unshift(suggestedTts);
        }
        if (!discoveredOnce) {
          discoveredOnce = true;
          try {
            const rawModels = await discoverAvailableModelsForClient(client);
            const rankedTts = selectRankedTtsModels(rawModels, tried);
            if (rankedTts.length > 0) {
              const prioritized =
                suggestedTts &&
                isAllowedTtsModelId(suggestedTts) &&
                !tried.has(suggestedTts)
                  ? [suggestedTts, ...rankedTts.filter((m) => m !== suggestedTts)]
                  : rankedTts;
              const remainingStatic = queue.filter((m) => !prioritized.includes(m));
              queue.length = 0;
              queue.push(...prioritized, ...remainingStatic);
            }
          } catch {
            // Continue with remaining static TTS fallbacks
          }
        }
        if (queue.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
          continue;
        }
        throw lastError;
      }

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

function sanitizeVisualKeyframes(raw: unknown): VisualKeyframe[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const valid: VisualKeyframe[] = [];
  for (const item of raw) {
    if (valid.length >= 3) break;
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.mimeType !== 'image/jpeg' || typeof rec.base64 !== 'string') continue;
    const cleaned = sanitizeBase64Payload(rec.base64);
    if (cleaned.length >= 100 && cleaned.length <= 400_000) {
      valid.push({ base64: cleaned, mimeType: 'image/jpeg' });
    }
  }
  return valid;
}

function buildKeyframeInlineParts(keyframes?: VisualKeyframe[]): Array<Record<string, unknown>> {
  const safe = sanitizeVisualKeyframes(keyframes);
  return safe.map((frame) => ({
    inlineData: {
      mimeType: 'image/jpeg',
      data: frame.base64,
    },
  }));
}

const SPEAKER_DETECTION_STRICT_RULES = `NHẬN DIỆN NGƯỜI NÓI (Audio + Khung hình đính kèm nếu là video):
- MẶC ĐỊNH LÀ "single" (Độc thoại — chỉ 1 nhân vật "spk_1") TRỪ KHI nghe rõ từ 2 đến 4 giọng người thật hoàn toàn khác nhau luân phiên đối đáp thực sự xuyên suốt đoạn hội thoại.
- "single" (Độc thoại): chỉ 1 giọng đọc/thuyết minh/review/quảng cáo chính (bỏ qua BGM, ca sĩ hát nền, nhạc demo, tiếng cười ghép, SFX, trích dẫn ngắn hoặc tiếng ồn hậu cảnh).
- "duo" (Đối thoại 2–4 nhân vật): CHỈ dùng khi thực sự có từ 2 đến 4 tông giọng người nói riêng biệt luân phiên đối đáp (KỂ CẢ CÙNG GIỚI TÍNH nhưng khác cao độ/độ tuổi/nhịp điệu/vai trò). Khai báo đủ đúng số nhân vật thật từ 2 đến 4 ("spk_1", "spk_2", "spk_3", "spk_4") và điền đúng "speakerCount" (2, 3 hoặc 4). Nếu >=5 người, ghi đúng speakerCount nhưng gom detectedMode="duo" về tối đa 4 vai chính ("spk_1".."spk_4").
- CHỐNG ẢO GIÁC HÌNH ẢNH & NHẠC NỀN (QUAN TRỌNG): Nếu video review sản phẩm / thuyết minh / voice-over / quảng cáo chỉ có 1 giọng đọc duy nhất xuyên suốt — KỂ CẢ KHI hình ảnh cắt sang nhiều người nam/nữ khác nhau trên màn hình, người mẫu nữ xuất hiện minh họa, hoặc có xen kẽ đoạn phát nhạc/ca sĩ hát/trích dẫn ngắn — TUYỆT ĐỐI KHÔNG tự tạo nhân vật thứ 2 (spk_2) và KHÔNG dịch lời bài hát. BẮT BUỘC giữ detectedMode: "single", speakerCount: 1, duy nhất 1 nhân vật spk_1 khớp đúng giới tính giọng nói thật và gán 100% câu thoại cho spk_1.`;

const MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES = `HỒ SƠ NHÂN VẬT CHUẨN XÁC (Âm sắc giọng + Khung hình + Xưng hô gốc — hỗ trợ tối đa 4 nhân vật):
- PHÂN BIỆT VOICE-OVER VS NÓI TRỰC TIẾP: Nếu người trên hình khác giọng đọc thuyết minh (voice-over), LUÔN ưu tiên GIỚI TÍNH và ĐỘ TUỔI theo ÂM SẮC GIỌNG NÓI THỰC TẾ; dùng khung hình để xác nhận bối cảnh, nghề nghiệp, vai vế (socialRole) khi nhân vật nói trực tiếp.
- NGOẠI LỆ TIỂU PHẨM / PHIM NGẮN LỒNG TIẾNG 1 GIỌNG: Nếu video là tiểu phẩm/phim ngắn/tình huống 2–4 nhân vật Nam/Nữ đối đáp trực tiếp trên màn hình (nhân vật mấp máy môi, xưng hô anh–em / bạn trai–bạn gái / vợ–chồng / bố mẹ–con / បង–អូន / បាទ–ចាស៎) nhưng âm thanh nguồn do 1 giọng AI/thuyết minh đọc hộ, PHẢI chọn \`detectedMode: "duo"\` với đủ 2–4 vai diễn tương ứng (\`spk_1\`..\`spk_4\`), gán đúng giới tính, độ tuổi và vai vế theo nhân vật đang nói trên hình và xưng hô lời thoại (tuyệt đối không gán giọng Nam cho câu của nhân vật nữ nói 'em/អូន/ចាស/ចាស៎'). Nếu chỉ là video review/quảng cáo 1 người dẫn chuyện không có đối đáp vai diễn thì vẫn giữ \`detectedMode: "single"\`.
- CHỐNG NHẦM GIỚI TÍNH GIỌNG RANH GIỚI (nữ trầm / nam thanh / trẻ em): Đối chiếu chéo âm sắc giọng với từ xưng hô trong lời nói (Việt: anh/chú/ông/em/chị/cô/bà; Thái: ครับ/ค่ะ/พี่/น้อง; Trung: 哥/姐/叔/阿姨; Khmer: បាទ/ចាស៎). KHÓA CỨNG GIỚI TÍNH: gender CHỈ "male" | "female", cấm chọn giọng trái giới.
- ĐA NHÂN VẬT (2–4 VAI, KỂ CẢ CÙNG GIỚI): Khi có 2–4 nhân vật đối thoại, BẮT BUỘC detectedMode="duo" và chọn 1 voiceId RIÊNG BIỆT KHÔNG TRÙNG NHAU cho mỗi nhân vật trong đúng nhóm giới tính để tạo độ tương phản rõ rệt về độ tuổi & cá tính (Nam: Puck, Fenrir, Charon, Orus; Nữ: Leda, Zephyr, Kore, Aoede).
- KHẨU NGỮ KHMER & TÔNG GIỌNG RIÊNG TỪNG NHÂN VẬT: Phân hóa rõ cách xưng hô, từ đệm (ណា, ហ្នឹង, ទៅ, ម៉េចដែរ, ហ្មង, អញ្ចឹង) và đuôi lịch sự (បាទ cho Nam / ចាស-ចាស៎ cho Nữ) theo đúng độ tuổi & vai vế của từng người trong 1–4 nhân vật (người lớn gọi ក្មួយ/អូន/កូន, người nhỏ xưng ខ្ញុំ/ក្មួយ gọi លោកពូ/អ្នកមីង/លោកតា/លោកយាយ/បង, bạn ngang hàng dùng ឯង/គ្នា tự nhiên).
- ageGroup: CHỈ "child" (5–14) | "young" (15–30) | "middle" (31–55) | "elder" (56+).
- Điền đủ và gọn cho từng nhân vật: ageRange (VD "22–28 tuổi"), socialRole, relationship (khi đối thoại), toneStyle (mô tả cụ thể âm sắc + nhịp nói + thái độ riêng, VD "Trầm khàn ấm, nhịp chậm, hiền hậu"), analysisReason/rs (1 câu nêu căn cứ âm thanh/hình ảnh/xưng hô).
- Giọng Gemini CHUẨN:
  • Nam ("male"): Puck (trẻ 5–28, sáng năng động/review), Fenrir (25–45, rõ dứt khoát/tư vấn), Charon (40–65, trầm ấm/kể chuyện/chú hiền), Orus (50+, sâu uy tín/bác sĩ/chuyên gia/ông).
  • Nữ ("female"): Leda (trẻ 5–25, ngọt mềm/em gái), Zephyr (18–32, tươi sáng/bán hàng/review), Kore (28–48, rõ đĩnh đạc/cô giáo/chuyên gia), Aoede (45+, ấm dịu/mẹ/bà/kể chuyện).`;

function buildSpeakerDetectionPromptAndConfig(hasVisualKeyframes = false) {
  const systemInstruction = `Bạn là chuyên gia phân tích âm thanh & hình ảnh đa phương tiện (Speaker Diarization & Audio-Visual Analysis).
Nhiệm vụ của bạn là quét nhanh file video/âm thanh để xác định chính xác đây là nội dung Độc thoại 1 người nói ("single") hay Đối thoại 2–4 nhân vật ("duo"), đồng thời xác định chính xác Giới tính, Khoảng độ tuổi, Vai vế / Mối quan hệ và Tông giọng riêng của từng nhân vật.

${SPEAKER_DETECTION_STRICT_RULES}

${MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES}`;

  const keyframeNote = hasVisualKeyframes
    ? '\nĐã đính kèm tối đa 3 khung hình đại diện của video để đối chiếu bối cảnh, độ tuổi và vai vế — nhưng với video thuyết minh (Voice-Over), LUÔN lấy giới tính và độ tuổi theo ÂM SẮC GIỌNG NÓI thực tế.'
    : '';

  const promptText = `Hãy quét nhanh cả âm thanh, hình ảnh (nếu có) và ngữ cảnh xưng hô trong file đính kèm để xác định chính xác Độc thoại ("single", 1 người) hay Đối thoại ("duo", từ 2 đến tối đa 4 nhân vật), kèm hồ sơ riêng cho từng nhân vật: Giới tính ("male"/"female"), Độ tuổi ("child"/"young"/"middle"/"elder" + ageRange), Vai vế (socialRole), Mối quan hệ (relationship), Tông giọng (toneStyle: âm sắc + nhịp + thái độ) và lý do nhận diện (analysisReason). Bỏ qua nhạc nền, tiếng ca sĩ hát, người mẫu chỉ xuất hiện trên hình không nói và tiếng động hậu cảnh. MẶC ĐỊNH chọn "single" nếu chỉ có 1 giọng đọc chính xuyên suốt.${keyframeNote}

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
Lưu ý: gender chỉ dùng "male" hoặc "female"; ageGroup chỉ dùng "child" | "young" | "middle" | "elder"; voiceName BẮT BUỘC khớp đúng giới tính trong [Puck, Fenrir, Charon, Orus] (Nam) hoặc [Leda, Zephyr, Kore, Aoede] (Nữ). Nếu "single" chỉ trả về đúng 1 phần tử speakers; nếu "duo" phải có từ 2 đến tối đa 4 phần tử speakers với voiceName KHÁC NHAU KHÔNG TRÙNG LẶP. Trả về DUY NHẤT 1 JSON Object \`{...}\` ở cấp ngoài cùng, TUYỆT ĐỐI KHÔNG bọc trong mảng \`[ {...} ]\`.`;

  return {
    promptText,
    config: {
      systemInstruction,
      responseMimeType: 'application/json',
      temperature: 0.2,
    },
  };
}

function formatPromptDurationAnchor(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

function buildMediaAnalysisPromptAndConfig(
  context: string | undefined,
  forcedSpeakerMode?: 'single' | 'duo',
  hasVisualKeyframes = false,
  mediaDurationSec?: number,
  glossary?: GlossaryEntry[]
) {
  const contextDesc =
    CONTEXT_DESCRIPTIONS[context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;

  const forcedModeNote =
    forcedSpeakerMode === 'single'
      ? `\nCHẾ ĐỘ CHỌN TAY (ĐỘC THOẠI): Bắt buộc detectedMode="single", 1 nhân vật "spk_1", mọi câu gán p="spk_1".`
      : forcedSpeakerMode === 'duo'
        ? `\nCHẾ ĐỘ CHỌN TAY (ĐỐI THOẠI): Bắt buộc detectedMode="duo", tách chính xác 2–4 nhân vật ("spk_1".."spk_4") tùy số giọng thật với voiceId khác nhau không trùng lặp.`
        : '';

  const keyframeNote = hasVisualKeyframes
    ? `\nKHUNG HÌNH THAM CHIẾU: Đính kèm tối đa 3 khung hình đại diện video giúp xác nhận bối cảnh, độ tuổi và vai vế — nhưng với video thuyết minh (Voice-Over), LUÔN lấy giới tính và độ tuổi theo ÂM SẮC GIỌNG NÓI thực tế.`
    : '';

  const durationAnchorNote =
    typeof mediaDurationSec === 'number' && Number.isFinite(mediaDurationSec) && mediaDurationSec > 0
      ? `\nNEO MỐC THỜI GIAN TUYỆT ĐỐI: Đoạn âm thanh này dài CHÍNH XÁC ${mediaDurationSec.toFixed(1)} giây (từ 00:00.0 đến ${formatPromptDurationAnchor(mediaDurationSec)}). Mọi mốc s và e BẮT BUỘC nằm chính xác trong khoảng này, bám sát thời điểm giọng nói thật bắt đầu và kết thúc; tuyệt đối không bỏ sót câu nói nào và không tự tạo khoảng trống 1–3s khi nhân vật đang nói liên tục.`
      : '';

  const glossaryBlock = buildGlossaryPromptBlock(glossary);
  const glossarySection = glossaryBlock ? `\n\n${glossaryBlock}` : '';

  const systemInstruction = `Chuyên gia nghe bóc băng đa ngôn ngữ, đọc phụ đề video và chuyển thể khẩu ngữ Khmer bản xứ Campuchia (Phnom Penh).

${SPEAKER_DETECTION_STRICT_RULES}${forcedModeNote}${keyframeNote}${durationAnchorNote}

${MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES}

QUY TẮC TÁCH THOẠI & DỊCH KHMER:
- Nghe kỹ toàn bộ lời nói + đọc phụ đề (kể cả khi BGM lớn/nói nhanh); không trả về seg rỗng hoặc {} nếu có tiếng nói/phụ đề.
- Đồng bộ xưng hô, kính ngữ & khẩu ngữ Khmer RIÊNG cho từng nhân vật (1–4 vai): người lớn gọi ក្មួយ/អូន/កូន; người nhỏ xưng ខ្ញុំ/ក្មួយ gọi លោកពូ/អ្នកមីង/លោកតា/លោកយាយ/បង; bạn bè ngang hàng dùng ឯង/គ្នា tự nhiên; đuôi lịch sự chuẩn giới: បាទ (Nam), ចាស/ចាស៎ (Nữ).
- Chống gán nhầm speakerId ("spk_1"|"spk_2"|"spk_3"|"spk_4") khi đối thoại. Mỗi nhân vật giữ nhất quán giọng điệu & từ đệm khẩu ngữ (ណា, ហ្នឹង, ទៅ, ម៉េចដែរ, ហ្មង, អញ្ចឹង) theo bối cảnh (${contextDesc}).
- DỊCH CÔ ĐỌNG KHỚP THỜI LƯỢNG (BẮT BUỘC): Tối đa 10–13 ký tự Khmer/giây (~1.8–2.4 từ ngắn/giây) theo đúng slot (e - s). Ưu tiên câu gọn, sắc, đủ ý tự nhiên, lược bỏ từ lặp thừa để Gemini TTS đọc ở tốc độ 1.0x–1.15x vừa khít khẩu hình gốc; tuyệt đối không viết dài dòng gây dồn đẩy câu sau.${glossarySection}`;

  const promptText = `Nghe kỹ lời nói + đối chiếu khung hình/phụ đề (nếu có) theo bối cảnh "${contextDesc}".${
    durationAnchorNote ? ` ${durationAnchorNote.trim()}` : ''
  } MẶC ĐỊNH là "single" (Độc thoại — chỉ 1 nhân vật spk_1) trừ khi thực sự có 2–4 giọng người khác nhau luân phiên đối đáp (khi đó dùng detectedMode:"duo", speakerCount:2..4, khai báo đủ 2–4 nhân vật spk_1..spk_4 với voiceId không trùng). Trả về DUY NHẤT 1 JSON Object \`{...}\` siêu gọn ở cấp ngoài cùng, TUYỆT ĐỐI KHÔNG bọc trong mảng \`[ {...} ]\` (không giải thích thừa):
- "ch": 1–4 nhân vật (id: "spk_1".."spk_4", n, g, a, ar, r, v [không trùng nhau], t [âm sắc + nhịp + thái độ riêng], rs [1 câu căn cứ nhận diện] — khóa cứng giới tính & tuổi).
- "seg": đủ tất cả câu thoại theo thời gian với khóa: s (MM:SS.s), e (MM:SS.s), p ("spk_1".."spk_4" khớp đúng nhân vật đang nói), k (Khmer khẩu ngữ riêng từng nhân vật, chuẩn xưng hô បង/អូន/ពូ/មីង/បាទ/ចាស៎ cô đọng tối đa 10–13 ký tự Khmer/giây [~1.8–2.4 từ ngắn/giây] để đọc 1.0x–1.15x vừa khít slot e - s, tuyệt đối không viết dài dòng), v (nghĩa Việt ngắn), m (1 từ trong [Tự nhiên, Vui vẻ, Thân thiện, Ngạc nhiên, Trầm lắng, Cười nhẹ, Hào hứng, Ấm áp, Hài hước]).
\`\`\`json
{"detectedMode":"duo","speakerCount":2,"speakersSummary":"Nam 55-65 (Chú) & Nữ 22-28 (Bán hàng)","relationship":"Chú khách (bề trên) & Cô bán hàng (lễ phép)","title":"Hỏi mua hàng","detectedLanguage":"Tiếng Việt","contextSummary":"Chú gọi ក្មួយ, cô gọi លោកពូ dùng ចាស៎","ch":[{"id":"spk_1","n":"Chú khách","g":"male","a":"elder","ar":"55-65 tuổi","r":"Chú khách","v":"Charon","t":"Trầm khàn ấm, nhịp chậm, hiền hậu","rs":"Giọng nam trầm khàn chậm rãi, xưng chú gọi cháu"},{"id":"spk_2","n":"Cô bán hàng","g":"female","a":"young","ar":"22-28 tuổi","r":"Bán hàng","v":"Zephyr","t":"Tươi sáng, nhịp nhanh vừa, niềm nở lễ phép","rs":"Giọng nữ trẻ sáng, lễ phép chào khách trong cửa hàng"}],"seg":[{"s":"00:00.2","e":"00:03.6","p":"spk_1","k":"សួស្តីក្មួយ! របស់នេះលក់ម៉េចដែរ?","v":"Chào cháu! Món này bán sao?","m":"Thân thiện"},{"s":"00:03.8","e":"00:07.2","p":"spk_2","k":"ចាស៎ លោកពូ! តម្លៃធូរណាស់ ខ្ញុំជូនមើលណា។","v":"Dạ chú! Giá mềm lắm, cháu đưa xem nha.","m":"Vui vẻ"}]}
\`\`\``;

  return {
    promptText,
    config: {
      systemInstruction,
      responseMimeType: 'application/json',
      temperature: 0.2,
    },
  };
}

async function runPlainTextMediaRescueFallback(
  client: GoogleGenAI,
  mediaPart: Record<string, unknown>,
  context: string | undefined,
  preferredModel?: string,
  forcedSpeakerMode?: 'single' | 'duo',
  clientManagedOverload = true,
  excludeModels: string[] = [],
  strictModel = false,
  signal?: AbortSignal,
  keyframeParts: Array<Record<string, unknown>> = [],
  glossary?: GlossaryEntry[],
  timeoutMs?: number
): Promise<ModelFallbackResult> {
  const contextDesc =
    CONTEXT_DESCRIPTIONS[context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;
  const modeHint =
    forcedSpeakerMode === 'single'
      ? 'Dòng đầu tiên ghi đúng: MODE: single, chỉ khai báo ĐÚNG 1 dòng CHAR và gán 100% câu thoại cho nhân vật đó.'
      : forcedSpeakerMode === 'duo'
        ? 'Dòng đầu tiên ghi đúng: MODE: duo và khai báo đủ 2–4 dòng CHAR (tối đa 4 nhân vật) phân biệt rõ từng nhân vật đang nói.'
        : 'MẶC ĐỊNH ghi MODE: single (1 dòng CHAR duy nhất) trừ khi thực sự nghe rõ 2–4 giọng người khác nhau luân phiên đối đáp mới ghi MODE: duo (khai báo tối đa 4 dòng CHAR).';
  const glossaryBlock = buildGlossaryPromptBlock(glossary);
  const glossarySection = glossaryBlock ? `\n\n${glossaryBlock}` : '';

  const rescuePrompt = `Hãy nghe thật kỹ toàn bộ lời nói trong file VÀ đọc cả chữ phụ đề trên màn hình (nếu có), phân tích đồng thời âm sắc giọng nói + ngữ cảnh xưng hô (ครับ/ค่ะ, anh/chú/cô/cháu...) để xác định đúng Giới tính ("male"/"female"), Khoảng độ tuổi ("child"/"young"/"middle"/"elder" + khoảng tuổi), Vai vế / Mối quan hệ và Tông giọng RIÊNG của từng nhân vật (tối đa 4 nhân vật), sau đó dịch tất cả câu thoại sang tiếng Khmer khẩu ngữ bản xứ Campuchia ĐỒNG BỘ ĐÚNG XƯNG HÔ & ĐUÔI LỊCH SỰ (បាទ cho Nam, ចាស/ចាស៎ cho Nữ, លោកពូ/អ្នកមីង/ក្មួយ/អូន/បង...) theo bối cảnh "${contextDesc}".
${modeHint}
Với đối thoại 2–4 nhân vật, đối chiếu kỹ từng câu theo đúng giọng đang nói để không bị gán nhầm nhân vật.${glossarySection}

TUYỆT ĐỐI KHÔNG TRẢ VỀ JSON, KHÔNG DÙNG MARKDOWN CODE BLOCK.
CHỈ TRẢ VỀ VĂN BẢN THUẦN THEO ĐÚNG ĐỊNH DẠNG SAU:
MODE: <single hoặc duo>
RELATIONSHIP: <Mô tả ngắn mối quan hệ vai vế giữa các nhân vật, bỏ qua nếu độc thoại>
CHAR: <Tên nhân vật> | <male hoặc female> | <child/young/middle/elder> | <Khoảng tuổi VD: 55–65 tuổi> | <Vai vế VD: Chú khách hàng> | <Tông giọng VD: Trầm chậm, hiền hậu> | <1 câu lý do nhận diện>
[00:00.0 - 00:05.0] | <Tên nhân vật khớp với CHAR> | <Câu dịch tiếng Khmer khẩu ngữ chuẩn vai vế> | <Nghĩa tiếng Việt>

Hãy liệt kê ĐẦY ĐỦ mọi câu thoại từ đầu đến cuối file, không bỏ sót và không thêm lời giải thích thừa.`;

  return generateWithModelFallback(
    client,
    {
      contents: [
        {
          role: 'user',
          parts: [mediaPart, ...keyframeParts, { text: rescuePrompt }],
        },
      ],
      config: {
        temperature: 0.2,
        ...(signal ? { abortSignal: signal } : {}),
      },
    },
    preferredModel,
    clientManagedOverload,
    excludeModels,
    strictModel,
    {
      purpose: 'analyze_short_combined',
      ...(timeoutMs ? { timeoutMs } : {}),
    }
  );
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
    // Fall back to static list
  }
  const stableCandidates = selectStableRescueModels(
    [...(preferredModel && preferredModel !== 'auto' ? [preferredModel] : []), ...discoveredIds],
    excludedModels
  );
  return stableCandidates[0];
}

function computeFilesApiPollDelayMs(pollAttemptIndex: number): number {
  const safeAttempt =
    Number.isFinite(pollAttemptIndex) && pollAttemptIndex >= 0
      ? Math.floor(pollAttemptIndex)
      : 0;
  return safeAttempt < 4 ? 500 : 1200;
}

async function uploadBlobToGeminiFilesApi(
  client: GoogleGenAI,
  blob: Blob,
  mimeInfo: { mimeType: string; ext: string },
  operation: string,
  sentPayloadMeta?: MediaDiagnosticPayload['sentPayload'],
  preferredModel?: string,
  signal?: AbortSignal
): Promise<{
  fileName: string;
  fileUri: string;
  resolvedMimeType: string;
}> {
  let uploadedFileName = '';
  let alreadyDeletedRemote = false;

  try {
    throwIfAborted(signal);
    const typedBlob =
      blob.type === mimeInfo.mimeType
        ? blob
        : new Blob([blob], { type: mimeInfo.mimeType });
    const uploaded = await client.files.upload({
      file: typedBlob,
      config: { mimeType: mimeInfo.mimeType, ...(signal ? { abortSignal: signal } : {}) },
    });

    uploadedFileName = uploaded.name || '';
    let fileMeta = uploaded;

    const pollDeadline = Date.now() + 60_000;
    let pollAttempt = 0;
    while (fileMeta.state && fileMeta.state !== 'ACTIVE' && fileMeta.state !== 'FAILED') {
      throwIfAborted(signal);
      if (Date.now() > pollDeadline) {
        if (uploadedFileName) {
          alreadyDeletedRemote = true;
          void client.files.delete({ name: uploadedFileName }).catch(() => {});
        }
        const timeoutRaw = `[504 - ${preferredModel || 'auto'}] (${operation}) File ${uploadedFileName} still ${fileMeta.state} after 60s`;
        throw new ClientGeminiEngineError({
          status: 504,
          message: 'Gemini xử lý file video/âm thanh quá lâu. Vui lòng thử cắt ngắn file hơn.',
          detail: `File ${uploadedFileName || 'upload'} vẫn ở trạng thái ${fileMeta.state} quá 60 giây.`,
          rawError: sentPayloadMeta
            ? formatMediaDiagnosticsRawError({
                model: preferredModel || 'auto',
                httpStatus: 504,
                sentPayload: sentPayloadMeta,
                finishReason: 'FILES_API_PROCESSING_TIMEOUT',
                rawApiError: timeoutRaw,
                sdkError: timeoutRaw,
              })
            : timeoutRaw,
          isRateLimit: false,
          isInvalidKey: false,
          isTransientOverload: true,
          modelAttempted: preferredModel,
        });
      }
      const delayMs = computeFilesApiPollDelayMs(pollAttempt++);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      throwIfAborted(signal);
      if (!uploadedFileName) break;
      fileMeta = await client.files.get({
        name: uploadedFileName,
        ...(signal ? { config: { abortSignal: signal } } : {}),
      });
    }

    if (fileMeta.state === 'FAILED' || !fileMeta.uri) {
      if (uploadedFileName) {
        alreadyDeletedRemote = true;
        void client.files.delete({ name: uploadedFileName }).catch(() => {});
      }
      const failedRaw = `[502 - ${preferredModel || 'auto'}] (${operation}) Files API state=${fileMeta.state}, uri=${fileMeta.uri || 'missing'}`;
      throw new ClientGeminiEngineError({
        status: 502,
        message:
          'Gemini không thể giải mã file media này. Hãy thử chuyển sang MP4 (H.264/AAC) hoặc MP3/WAV.',
        detail: `Trạng thái Files API: ${fileMeta.state || 'FAILED'}.`,
        rawError: sentPayloadMeta
          ? formatMediaDiagnosticsRawError({
              model: preferredModel || 'auto',
              httpStatus: 502,
              sentPayload: sentPayloadMeta,
              finishReason: `FILES_API_${fileMeta.state || 'FAILED'}`,
              rawApiError: failedRaw,
              sdkError: failedRaw,
            })
          : failedRaw,
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
        modelAttempted: preferredModel,
      });
    }

    return {
      fileName: uploadedFileName,
      fileUri: fileMeta.uri,
      resolvedMimeType: fileMeta.mimeType || mimeInfo.mimeType,
    };
  } catch (err) {
    if (uploadedFileName && !alreadyDeletedRemote) {
      void client.files.delete({ name: uploadedFileName }).catch(() => {});
    }
    throw err;
  }
}

async function executeClientMediaAnalysisPipeline(params: {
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
  strictModel?: boolean;
  purpose?: ModelTaskPurpose;
  speakerContextHint?: string;
  visualKeyframes?: VisualKeyframe[];
  mediaDurationSec?: number;
  glossary?: GlossaryEntry[];
  signal?: AbortSignal;
}): Promise<MediaAnalysisApiResponse> {
  throwIfAborted(params.signal);
  const attempts: MediaAnalysisAttemptDiagnostic[] = [];
  const excludedModels = [...(params.excludeModels ?? [])];
  const responseFormat = params.responseFormat === 'plain_text' ? 'plain_text' : 'json_markdown';
  const keyframeParts = buildKeyframeInlineParts(params.visualKeyframes);

  let effectivePreferredModel = params.preferredModel;
  if (params.preferStableFallbackModel && !params.strictModel) {
    const stablePick = await resolveStableRescueModelCandidate(
      params.client,
      params.preferredModel,
      excludedModels
    );
    if (stablePick) {
      effectivePreferredModel = stablePick;
    }
  }

  const analysisTimeoutMs =
    params.sentPayload.transport === 'inline'
      ? GEMINI_INLINE_ANALYSIS_TIMEOUT_MS
      : GEMINI_REQUEST_TIMEOUT_MS;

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
      excludedModels,
      Boolean(params.strictModel),
      params.signal,
      keyframeParts,
      params.glossary,
      analysisTimeoutMs
    );
    const meta = extractResponseMeta(plainRun.response);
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
        ...rescued,
        ...sanitizedHeader,
        characters: rescued.characters,
        segments: rescued.segments,
        lines: rescued.lines,
        usedPlainTextFallback: true,
        rescueStepUsed: stepLabel,
        modelUsed: plainRun.modelUsed,
        autoFallbackUsed: plainRun.autoFallbackUsed || Boolean(params.preferStableFallbackModel),
        fallbackReason: plainRun.fallbackReason,
        apiFinishReason: meta.apiFinishReason,
        blockReason: meta.blockReason,
      } as unknown as MediaAnalysisApiResponse;
    }

    const realRawError = formatMediaDiagnosticsRawError({
      model: plainRun.modelUsed,
      httpStatus: 502,
      rawErrorMessage: !meta.rawModelText
        ? `EMPTY_RESPONSE (candidatesCount=${meta.candidatesCount}, finishReason=${meta.apiFinishReason ?? 'NONE'})`
        : `PLAIN_TEXT_ZERO_SEGMENTS (finishReason=${meta.apiFinishReason ?? 'NONE'})`,
      sentPayload: params.sentPayload,
      finishReason: meta.apiFinishReason,
      apiFinishReason: meta.apiFinishReason,
      blockReason: meta.blockReason,
      candidatesCount: meta.candidatesCount,
      rawModelText: meta.rawModelText,
      rawModelTextSnippet: meta.rawModelText.slice(0, 300),
      attempts,
    });

    throw new ClientGeminiEngineError({
      status: 502,
      message:
        'AI không tách được câu thoại nào ở bước phục hồi văn bản thuần. Vui lòng kiểm tra chi tiết lỗi gốc.',
      detail: `Model ${plainRun.modelUsed} trả về 0 câu thoại (finishReason: ${meta.apiFinishReason ?? 'NONE'}${meta.blockReason ? `, blockReason: ${meta.blockReason}` : ''}).`,
      rawError: realRawError,
      rawErrorMessage: !meta.rawModelText
        ? `EMPTY_RESPONSE (candidatesCount=${meta.candidatesCount}, finishReason=${meta.apiFinishReason ?? 'NONE'})`
        : `PLAIN_TEXT_ZERO_SEGMENTS (finishReason=${meta.apiFinishReason ?? 'NONE'})`,
      isRateLimit: false,
      isInvalidKey: false,
      isTransientOverload: false,
      isEmptyModelResponse: true,
      modelAttempted: plainRun.modelUsed,
      apiFinishReason: meta.apiFinishReason,
      blockReason: meta.blockReason,
      candidatesCount: meta.candidatesCount,
      rawModelTextSnippet: meta.rawModelText.slice(0, 300),
      attempts,
    });
  }

  const { promptText: basePromptText, config: baseConfig } = buildMediaAnalysisPromptAndConfig(
    params.context,
    params.forcedSpeakerMode,
    keyframeParts.length > 0,
    params.mediaDurationSec,
    params.glossary
  );
  const promptText = params.speakerContextHint
    ? `${basePromptText}\n\nLƯU Ý NHẤT QUÁN NHÂN VẬT TỪ ĐOẠN TRƯỚC: ${params.speakerContextHint}`
    : basePromptText;
  const effectivePurpose: ModelTaskPurpose = params.purpose ?? 'analyze_short_combined';
  const primaryConfig: Record<string, unknown> = {
    ...baseConfig,
    maxOutputTokens: 8192,
    ...(params.signal ? { abortSignal: params.signal } : {}),
  };

  const primary = await generateWithModelFallback(
    params.client,
    {
      contents: [
        {
          role: 'user',
          parts: [params.mediaPart, ...keyframeParts, { text: promptText }],
        },
      ],
      config: primaryConfig,
    },
    effectivePreferredModel,
    params.clientManagedOverload,
    excludedModels,
    Boolean(params.strictModel),
    {
      purpose: effectivePurpose,
      timeoutMs: analysisTimeoutMs,
    }
  );

  const primaryMeta = extractResponseMeta(primary.response);
  const parsedPrimary = tryParseJsonLenient(primaryMeta.rawModelText);
  const normalizedPrimary = parsedPrimary
    ? normalizeMediaAnalysisPayload(parsedPrimary)
    : parsePlainTextDialogueFallback(primaryMeta.rawModelText);

  attempts.push({
    step: `Lần 1: Phân tích ${params.sentPayload.usedAudioExtraction ? 'Âm thanh nhẹ' : 'Video/Media gốc'} (JSON)`,
    model: primary.modelUsed,
    httpStatus: normalizedPrimary && normalizedPrimary.segments.length > 0 ? 200 : 502,
    transport: params.sentPayload.transport,
    mimeType: params.sentPayload.mimeType,
    usedAudioExtraction: params.sentPayload.usedAudioExtraction,
    fileSizeMB: params.sentPayload.fileSizeMB,
    base64Chars: params.sentPayload.base64Chars,
    finishReason: primaryMeta.apiFinishReason,
    apiFinishReason: primaryMeta.apiFinishReason,
    blockReason: primaryMeta.blockReason,
    candidatesCount: primaryMeta.candidatesCount,
    parsedSegmentCount: normalizedPrimary?.segments.length ?? 0,
    rawModelText: primaryMeta.rawModelText,
    rawModelTextSnippet: primaryMeta.rawModelText.slice(0, 300),
  });

  if (normalizedPrimary && normalizedPrimary.segments.length > 0) {
    const sanitizedHeader = sanitizeServerSpeakerDetectionJson(
      normalizedPrimary as unknown as Record<string, unknown>
    );
    return {
      ...normalizedPrimary,
      ...sanitizedHeader,
      characters: normalizedPrimary.characters,
      segments: normalizedPrimary.segments,
      lines: normalizedPrimary.lines,
      modelUsed: primary.modelUsed,
      autoFallbackUsed: primary.autoFallbackUsed,
      fallbackReason: primary.fallbackReason,
      apiFinishReason: primaryMeta.apiFinishReason,
      blockReason: primaryMeta.blockReason,
    } as unknown as MediaAnalysisApiResponse;
  }

  if (params.clientManagedRescue) {
    const reasonMsg = !primaryMeta.rawModelText
      ? `EMPTY_RESPONSE (candidatesCount=${primaryMeta.candidatesCount}, finishReason=${primaryMeta.apiFinishReason ?? 'NONE'}${primaryMeta.blockReason ? `, blockReason=${primaryMeta.blockReason}` : ''})`
      : `PARSE_ZERO_SEGMENTS (finishReason=${primaryMeta.apiFinishReason ?? 'NONE'}, candidatesCount=${primaryMeta.candidatesCount})`;
    const realRawError = formatMediaDiagnosticsRawError({
      model: primary.modelUsed,
      httpStatus: 502,
      rawErrorMessage: reasonMsg,
      sentPayload: params.sentPayload,
      finishReason: primaryMeta.apiFinishReason,
      apiFinishReason: primaryMeta.apiFinishReason,
      blockReason: primaryMeta.blockReason,
      candidatesCount: primaryMeta.candidatesCount,
      rawModelText: primaryMeta.rawModelText,
      rawModelTextSnippet: primaryMeta.rawModelText.slice(0, 300),
      attempts,
    });
    throw new ClientGeminiEngineError({
      status: 502,
      message:
        'Lần 1 không tách được câu thoại nào từ file này — hệ thống sẽ tự động kích hoạt các bước phục hồi.',
      detail: `Model ${primary.modelUsed} trả về 0 câu thoại (${reasonMsg}).`,
      rawError: realRawError,
      rawErrorMessage: reasonMsg,
      isRateLimit: false,
      isInvalidKey: false,
      isTransientOverload: false,
      isEmptyModelResponse: true,
      modelAttempted: primary.modelUsed,
      apiFinishReason: primaryMeta.apiFinishReason,
      blockReason: primaryMeta.blockReason,
      candidatesCount: primaryMeta.candidatesCount,
      rawModelTextSnippet: primaryMeta.rawModelText.slice(0, 300),
      attempts,
    });
  }

  // Standalone plain-text rescue fallback when called without clientManagedRescue
  try {
    const rescue1 = await runPlainTextMediaRescueFallback(
      params.client,
      params.mediaPart,
      params.context,
      primary.modelUsed || params.preferredModel,
      params.forcedSpeakerMode,
      params.clientManagedOverload,
      [],
      Boolean(params.strictModel),
      params.signal,
      keyframeParts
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
        ...rescued1,
        ...sanitizedHeader,
        characters: rescued1.characters,
        segments: rescued1.segments,
        lines: rescued1.lines,
        usedPlainTextFallback: true,
        rescueStepUsed: 'Bước cứu 1 (Plain-Text)',
        modelUsed: rescue1.modelUsed,
        autoFallbackUsed: primary.autoFallbackUsed || rescue1.autoFallbackUsed,
        fallbackReason: rescue1.fallbackReason || primary.fallbackReason,
        apiFinishReason: meta1.apiFinishReason,
        blockReason: meta1.blockReason,
      } as unknown as MediaAnalysisApiResponse;
    }
  } catch (rescueErr) {
    attempts.push({
      step: 'Bước cứu 1: Văn bản thuần (Plain-Text trên model hiện tại)',
      model: primary.modelUsed,
      error: rescueErr instanceof Error ? rescueErr.message : String(rescueErr),
    });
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

  throw new ClientGeminiEngineError({
    status: 502,
    message:
      'AI không tách được câu thoại nào từ file này sau toàn bộ các bước tự phục hồi. Vui lòng bấm "Xem chi tiết lỗi gốc" để kiểm tra chi tiết từng bước.',
    detail: `Model ${primary.modelUsed} trả về 0 câu thoại (apiFinishReason: ${primaryMeta.apiFinishReason ?? 'UNKNOWN'}${primaryMeta.blockReason ? `, blockReason: ${primaryMeta.blockReason}` : ''}).`,
    rawError: realRawError,
    rawErrorMessage: `EMPTY_RESPONSE (finishReason=${primaryMeta.apiFinishReason ?? 'UNKNOWN'}, candidatesCount=${primaryMeta.candidatesCount})`,
    isRateLimit: false,
    isInvalidKey: false,
    isTransientOverload: false,
    isEmptyModelResponse: true,
    modelAttempted: primary.modelUsed,
    apiFinishReason: primaryMeta.apiFinishReason,
    blockReason: primaryMeta.blockReason,
    candidatesCount: primaryMeta.candidatesCount,
    rawModelTextSnippet: primaryMeta.rawModelText.slice(0, 300),
    attempts,
  });
}

// =============================================================================
// PUBLIC BROWSER-SAFE DIRECT @google/genai OPERATIONS (Zero /api/* calls on Vercel)
// =============================================================================

export async function clientTestGeminiApiKey(
  apiKey: string,
  signal?: AbortSignal,
  generationModel?: string
): Promise<{
  ok: boolean;
  status: number;
  message?: string;
  error?: string;
  detail?: string;
  rawError?: string;
  isRateLimit?: boolean;
  isInvalidKey?: boolean;
  isTransientOverload?: boolean;
  modelAttempted?: string;
  retryAfterSec?: number;
}> {
  const probeModel = generationModel || ANALYSIS_FLASH_MODEL;
  try {
    throwIfAborted(signal);
    const client = getClient(apiKey, 'text', 'testGeminiApiKey');
    if (generationModel) {
      // One manual, tiny real generation. Never used by the bulk metadata check.
      const thinkingConfig = buildSafeThinkingConfig(probeModel, 'translate_khmer');
      await client.models.generateContent({
        model: probeModel, contents: 'Reply only OK.',
        config: sanitizeConfigForModel(probeModel, { maxOutputTokens: 32, ...(thinkingConfig ? { thinkingConfig } : {}), ...(signal ? { abortSignal: signal } : {}) }),
      });
      return { ok: true, status: 200, modelAttempted: probeModel, message: `Google chấp nhận 1 lượt tạo nội dung trên ${probeModel} từ trình duyệt. Không đảm bảo quota cho model khác hoặc lần gọi sau.` };
    }
    try {
      await client.models.get({
        model: probeModel,
        ...(signal ? { config: { abortSignal: signal } } : {}),
      });
    } catch (getErr) {
      if (isClientAbortError(getErr)) throw getErr;
      const errMsg = extractFullRawApiError(getErr);
      const isAuthFailure = /API_KEY_INVALID|API key not valid|API_KEY_REVOKED|UNAUTHENTICATED|PERMISSION_DENIED/i.test(
        errMsg
      );
      if (
        isModelNotFoundError(getErr) ||
        (!isAuthFailure && /\b404\b|\b400\b|NOT_FOUND|INVALID_ARGUMENT|FAILED_PRECONDITION/i.test(errMsg))
      ) {
        const pager = await client.models.list({
          config: { pageSize: 1, ...(signal ? { abortSignal: signal } : {}) },
        });
        for await (const _item of pager) {
          break;
        }
      } else {
        throw attachModelAttempted(getErr, probeModel);
      }
    }
    return {
      ok: true,
      status: 200,
      message: 'Xác minh truy cập thông tin model thành công; chưa kiểm tra quota tạo nội dung.',
    };
  } catch (err) {
    if (isClientAbortError(err)) throw err;
    const formatted = formatClientGeminiError(err, {
      operation: 'testGeminiApiKey',
      modelAttempted: probeModel,
      contextKind: 'analysis',
    });
    return {
      ok: false,
      status: formatted.status,
      error: formatted.message,
      detail: formatted.detail,
      rawError: formatted.rawError,
      isRateLimit: formatted.isRateLimit,
      isInvalidKey: formatted.isInvalidKey,
      isTransientOverload: formatted.isTransientOverload,
      modelAttempted: formatted.modelAttempted,
      retryAfterSec: formatted.retryAfterSec,
    };
  }
}

export async function clientListAvailableAnalysisModels(
  apiKey: string,
  signal?: AbortSignal
): Promise<{ models: string[]; ttsModels: string[]; rawModels: RawGeminiModelInfo[] }> {
  try {
    throwIfAborted(signal);
    const client = getClient(apiKey, 'text', 'listAvailableModels');
    const rawModels = await discoverAvailableModelsForClient(client, signal);
    const ranked = rankProPriorityAnalysisModels(rawModels);
    const ttsModels = rankProPriorityTtsModels(rawModels);
    return {
      models: ranked.length > 0 ? ranked : selectRankedGenerateContentModels(rawModels),
      ttsModels,
      rawModels,
    };
  } catch (err) {
    if (isClientAbortError(err)) throw err;
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'listAvailableModels',
        contextKind: 'analysis',
      })
    );
  }
}

export async function clientTranslateVietnameseToKhmer(
  apiKey: string,
  params: {
    inputText: string;
    context?: ScriptContextId | string;
    voiceMode?: 'single' | 'dual';
    analysisModel?: string;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    glossary?: GlossaryEntry[];
    signal?: AbortSignal;
  }
) {
  const preferredTranslateModel =
    params.analysisModel === 'auto' ? 'auto' : normalizeModelId(params.analysisModel) || undefined;
  try {
    if (typeof params.inputText !== 'string' || !params.inputText.trim()) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Vui lòng nhập ý tưởng hoặc đoạn hội thoại tiếng Việt trước khi dịch.',
        detail: 'Ô nội dung tiếng Việt đang trống.',
        rawError: '[400] (translateVietnameseToKhmer) Empty inputText',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const client = getClient(apiKey, 'text', 'translateVietnameseToKhmer');
    const mode = params.voiceMode === 'single' ? 'single' : 'dual';
    const contextDesc =
      CONTEXT_DESCRIPTIONS[params.context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;
    const clientManagedOverload = params.clientManagedOverload ?? true;
    const glossaryBlock = buildGlossaryPromptBlock(params.glossary);
    const glossarySection = glossaryBlock ? `\n\n${glossaryBlock}` : '';

    const modeRule =
      mode === 'single'
        ? `4. CHẾ ĐỘ ĐỘC THOẠI (1 NGƯỜI NÓI / KỂ CHUYỆN / REVIEW):
   - Chuyển thể thành bài nói ĐỘC THOẠI tự nhiên của DUY NHẤT 1 NGƯỜI NÓI (tuyệt đối KHÔNG tạo hội thoại đối đáp nhiều người).
   - Chia nội dung thành 3–6 đoạn ngắn gọn theo mạch cảm xúc/ý chính để người dùng dễ chỉnh sắc thái lồng tiếng giữa các đoạn.
   - Mọi đoạn trong mảng "lines" BẮT BUỘC dùng CÙNG MỘT tên nhân vật duy nhất (ví dụ: "Người dẫn chuyện", "Reviewer", hoặc tên nhân vật chính).`
        : `4. CHẾ ĐỘ ĐỐI THOẠI (HỘI THOẠI 2–4 NHÂN VẬT):
   - Chuyển thể thành kịch bản đối đáp tự nhiên giữa 2 đến tối đa 4 NHÂN VẬT đúng theo số nhân vật xuất hiện trong văn bản gốc (nếu văn bản gốc không chia sẵn vai thì mặc định tạo 2 vai đối đáp).
   - Triển khai thành 4–12 lượt thoại qua lại tự nhiên theo đúng vai vế, độ tuổi, tông giọng và khẩu ngữ Khmer riêng của từng nhân vật.
   - Mỗi nhân vật BẮT BUỘC có 1 voiceId RIÊNG BIỆT KHÔNG TRÙNG NHAU trong đúng giới tính và tên nhất quán xuyên suốt mảng "lines" (ví dụ: "Bong Dara", "Oun Sreyneang", "Chú bán hàng", "Mẹ").`;

    const systemInstruction = `Bạn là biên kịch bản xứ người Campuchia (Phnom Penh) kiêm chuyên gia chuyển thể thoại tiếng Việt sang tiếng Khmer khẩu ngữ tự nhiên (Natural Spoken Khmer) và phân tích hồ sơ nhân vật đa tín hiệu.

NGUYÊN TẮC BẮT BUỘC:
1. TUYỆT ĐỐI KHÔNG dịch máy móc theo văn viết trang trọng, hành chính hay sách giáo khoa.
2. Viết đúng văn nói đời thường tự nhiên của người Campuchia hiện đại: dùng các từ đệm khẩu ngữ mềm mại cuối câu như ណា, ហ្នឹង, ទៅ, ម៉េចដែរ, តើ, ហ្មង, ចាស៎, បាទ, អត់, អញ្ចឹង... tùy ngữ cảnh và cá tính từng nhân vật.
3. PHÂN TÍCH ĐỒNG THỜI 3 YẾU TỐ (Giới tính + Khoảng độ tuổi + Vai vế / Mối quan hệ) cho từng nhân vật (1–4 vai) từ ngữ cảnh & cách xưng hô trong văn bản gốc (anh/chị/chú/cô/ông/bà/cháu/em, khách hàng/nhân viên, review...):
   - Trả về danh sách "characters" chuẩn hóa (1–4 nhân vật): gender ("male" hoặc "female"), ageGroup ("child" 5–14 | "young" 15–30 | "middle" 31–55 | "elder" 56+), ageRange (VD: "22–28 tuổi", "55–65 tuổi"), socialRole (vai vế cụ thể), relationship (mối quan hệ vai vế), toneStyle (tông giọng đặc trưng riêng), analysisReason (1 câu giải thích ngắn), voiceId KHÓA CỨNG GIỚI TÍNH và KHÔNG TRÙNG LẶP theo ma trận:
     • Nam ("male"): Puck (5–28t trẻ năng động), Fenrir (25–45t rõ dứt khoát), Charon (40–65t trầm ấm điềm đạm), Orus (50+t sâu uy tín bề trên).
     • Nữ ("female"): Leda (5–25t mềm ngọt dễ thương), Zephyr (18–32t tươi sáng bán hàng/review), Kore (28–48t rõ nét đĩnh đạc), Aoede (45+t ấm áp dịu dàng mẹ/cô/bà).
   - ĐỒNG BỘ VAI VẾ VÀO BẢN DỊCH KHMER RIÊNG TỪNG NHÂN VẬT: dùng chính ageRange, socialRole và relationship để chọn chuẩn xác đại từ xưng hô & kính ngữ tiếng Khmer (người lớn gọi ក្មួយ/អូន/កូន, người nhỏ/nhân viên xưng ខ្ញុំ/ក្មួយ gọi លោកពូ/អ្នកមីង/លោកតា/លោកយាយ, dùng đúng đuôi lịch sự បាទ cho Nam và ចាស/ចាស៎ cho Nữ).
${modeRule}
5. Cảm xúc (emotion) phải chọn đúng một trong các giá trị: "Tự nhiên", "Vui vẻ", "Thân thiện", "Ngạc nhiên", "Trầm lắng", "Cười nhẹ", "Hào hứng", "Ấm áp", "Hài hước".${glossarySection}`;

    const translatePrompt = `Chế độ giọng đọc: ${
      mode === 'single' ? 'Độc thoại (1 nhân vật / Kể chuyện / Review)' : 'Đối thoại (2–4 nhân vật đối đáp)'
    }
Bối cảnh: ${contextDesc}

Nội dung gốc tiếng Việt:
${params.inputText.trim()}

CHỈ TRẢ VỀ 1 OBJECT JSON HỢP LỆ (không kèm lời giải thích ngoài JSON) gồm đúng các trường:
{
  "title": "Tiêu đề ngắn gọn tiếng Việt",
  "contextSummary": "Tóm tắt 1 câu về sắc thái & cách xưng hô tiếng Khmer đã chọn",
  "relationship": "Mô tả mối quan hệ vai vế giữa các nhân vật",
  "characters": [
    {
      "name": "Tên nhân vật khớp với characterName trong lines",
      "gender": "male hoặc female",
      "ageGroup": "child | young | middle | elder",
      "ageRange": "VD: 22–28 tuổi",
      "socialRole": "Vai vế cụ thể trong bối cảnh",
      "relationship": "Mối quan hệ vai vế",
      "toneStyle": "Tông giọng & nhịp điệu đặc trưng",
      "analysisReason": "1 câu giải thích ngắn",
      "voiceId": "Nam: Puck/Fenrir/Charon/Orus; Nữ: Leda/Zephyr/Kore/Aoede",
      "previewGreetingKhmer": "Câu chào tiếng Khmer ngắn đúng vai vế",
      "previewGreetingVi": "Nghĩa tiếng Việt của câu chào"
    }
  ],
  "lines": [
    {
      "characterName": "Tên nhân vật nói đoạn này",
      "khmerText": "Lời thoại chữ Khmer khẩu ngữ tự nhiên đúng vai vế & đuôi បាទ/ចាស៎",
      "vietnameseMeaning": "Nghĩa tiếng Việt sát ngữ cảnh khẩu ngữ",
      "emotion": "Một trong: Tự nhiên, Vui vẻ, Thân thiện, Ngạc nhiên, Trầm lắng, Cười nhẹ, Hào hứng, Ấm áp, Hài hước",
      "actingNote": "Ghi chú sắc thái ngắn gọn bằng tiếng Việt"
    }
  ]
}`;

    const translateResult = await generateWithModelFallback(
      client,
      {
        contents: translatePrompt,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          temperature: 0.2,
          maxOutputTokens: 8192,
          ...(params.signal ? { abortSignal: params.signal } : {}),
        },
      },
      preferredTranslateModel,
      clientManagedOverload,
      [],
      Boolean(params.strictModel),
      {
        purpose: 'translate_khmer',
        timeoutMs: GEMINI_INLINE_ANALYSIS_TIMEOUT_MS,
      }
    );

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
      throw new ClientGeminiEngineError({
        status: 502,
        message: 'Gemini trả về dữ liệu kịch bản rỗng. Vui lòng thử lại.',
        detail: `Model ${modelUsed} trả về mảng lines rỗng.`,
        rawError: sanitizeRawApiError(
          `[502 - ${modelUsed}] (translateVietnameseToKhmer) ${JSON.stringify({
            apiFinishReason: translateMeta.apiFinishReason,
            blockReason: translateMeta.blockReason,
            rawModelText: translateMeta.rawModelText.slice(0, 400),
          })}`
        ),
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
        modelAttempted: modelUsed,
      });
    }

    return {
      ...parsed,
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    };
  } catch (err) {
    if (isClientAbortError(err)) throw err;
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'translateVietnameseToKhmer',
        modelAttempted: preferredTranslateModel,
        contextKind: 'analysis',
      })
    );
  }
}

export async function clientAutoCastCharacters(
  apiKey: string,
  params: {
    lines: Array<{
      characterName: string;
      khmerText: string;
      vietnameseMeaning: string;
      emotion?: string;
    }>;
    context?: ScriptContextId | string;
    voiceMode?: 'single' | 'dual';
    characterNames?: string[];
    analysisModel?: string;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    signal?: AbortSignal;
  }
) {
  const preferredModel =
    params.analysisModel === 'auto' ? 'auto' : normalizeModelId(params.analysisModel) || undefined;
  try {
    if (!Array.isArray(params.lines) || params.lines.length === 0) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Cần có ít nhất 1 đoạn thoại trong kịch bản để AI phân vai giọng đọc.',
        detail: 'Danh sách câu thoại đang trống.',
        rawError: '[400] (autoCastCharacters) Empty lines array',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const client = getClient(apiKey, 'text', 'autoCastCharacters');
    const mode = params.voiceMode === 'single' ? 'single' : 'dual';
    const contextDesc =
      CONTEXT_DESCRIPTIONS[params.context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;
    const clientManagedOverload = params.clientManagedOverload ?? true;

    const scriptDump = params.lines
      .map((l, i) => {
        const charName =
          typeof l?.characterName === 'string' && l.characterName.trim()
            ? l.characterName.trim()
            : 'Nhân vật';
        const khmer = typeof l?.khmerText === 'string' ? l.khmerText.trim() : '';
        const vi = typeof l?.vietnameseMeaning === 'string' ? l.vietnameseMeaning.trim() : '';
        const emo = typeof l?.emotion === 'string' && l.emotion.trim() ? l.emotion.trim() : 'Tự nhiên';
        return `${i + 1}. ${charName}: "${khmer}" (Nghĩa: ${vi}; Cảm xúc: ${emo})`;
      })
      .join('\n');

    const rosterNames = (params.characterNames || [])
      .map((n) => (typeof n === 'string' ? n.trim() : ''))
      .filter(Boolean)
      .slice(0, 4);
    const targetDualCount = Math.min(4, Math.max(2, rosterNames.length || 2));
    const targetRosterNote =
      mode === 'single'
        ? `Chế độ Độc thoại (1 nhân vật): chỉ trả về ĐÚNG 1 nhân vật chính (${rosterNames[0] || params.lines[0].characterName}). Chọn 1 giọng phù hợp nhất với sắc thái toàn bài.`
        : `Chế độ Đối thoại (${targetDualCount} nhân vật): trả về ĐÚNG ${targetDualCount} nhân vật (${rosterNames.join(', ') || 'theo đúng các nhân vật trong kịch bản'}). Bắt buộc chọn ${targetDualCount} Voice ID KHÁC NHAU KHÔNG TRÙNG LẶP tạo độ tương phản tự nhiên theo vai vế, độ tuổi, tông giọng và giới tính.`;

    const systemInstruction = `Bạn là đạo diễn lồng tiếng chuyên nghiệp cho kịch bản tiếng Khmer.
Hãy phân tích toàn bộ kịch bản (xưng hô tiếng Khmer & nghĩa tiếng Việt, từ lịch sự បាទ/ចាស៎, vai vế, khoảng độ tuổi) và gán giọng gốc Gemini (Voice ID) phù hợp nhất cho từng nhân vật (1–4 vai).

${targetRosterNote}

${MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES}

Tạo thêm 1 câu chào tiếng Khmer khẩu ngữ ngắn (previewGreetingKhmer, tối đa 10-14 từ) đúng tính cách, giới tính (បាទ cho Nam / ចាស៎ cho Nữ) và vai vế nhân vật đó cùng nghĩa tiếng Việt (previewGreetingVi) để người dùng bấm nghe thử giọng.`;

    const autoCastPrompt = `Bối cảnh: ${contextDesc}

Kịch bản hội thoại:
${scriptDump}

CHỈ TRẢ VỀ 1 OBJECT JSON HỢP LỆ gồm đúng các trường:
{
  "castingRationale": "Giải thích ngắn 1 câu bằng tiếng Việt về cách phối giọng",
  "relationship": "Mô tả mối quan hệ vai vế giữa các nhân vật (nếu đối thoại 2–4 nhân vật)",
  "characters": [
    {
      "name": "Đúng tên nhân vật trong kịch bản",
      "voiceId": "Nam: Puck/Fenrir/Charon/Orus; Nữ: Leda/Zephyr/Kore/Aoede",
      "gender": "male hoặc female",
      "ageGroup": "child | young | middle | elder",
      "ageRange": "VD: 22–28 tuổi",
      "socialRole": "Vai vế / vị trí trong bối cảnh",
      "relationship": "Mối quan hệ vai vế giữa các nhân vật",
      "toneStyle": "Tông giọng & nhịp điệu đặc trưng",
      "analysisReason": "1 câu giải thích ngắn lý do nhận diện",
      "defaultTone": "Tông giọng mặc định ngắn gọn",
      "actingDirection": "Hướng dẫn diễn xuất ngắn gọn bằng tiếng Việt",
      "previewGreetingKhmer": "Câu chào tiếng Khmer khẩu ngữ ngắn đúng vai vế",
      "previewGreetingVi": "Nghĩa tiếng Việt của câu chào nghe thử"
    }
  ]
}`;

    const autoCastConfig: Record<string, unknown> = {
      systemInstruction,
      responseMimeType: 'application/json',
      temperature: 0.2,
      maxOutputTokens: 8192,
      ...(params.signal ? { abortSignal: params.signal } : {}),
    };
    const { response, modelUsed, autoFallbackUsed, fallbackReason } = await generateWithModelFallback(
      client,
      {
        contents: autoCastPrompt,
        config: autoCastConfig,
      },
      preferredModel,
      clientManagedOverload,
      [],
      Boolean(params.strictModel),
      {
        purpose: 'general_analysis',
        timeoutMs: GEMINI_INLINE_ANALYSIS_TIMEOUT_MS,
      }
    );

    const parsed = safeParseGeminiJson<Record<string, unknown>>(response.text, 'phân vai tự động', {
      modelUsed,
    });
    return {
      ...parsed,
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    };
  } catch (err) {
    if (isClientAbortError(err)) throw err;
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'autoCastCharacters',
        modelAttempted: preferredModel,
        contextKind: 'analysis',
      })
    );
  }
}

export async function clientDetectMediaSpeakersInline(
  apiKey: string,
  params: {
    mediaBase64: string;
    mimeType?: string;
    analysisModel?: string;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    visualKeyframes?: VisualKeyframe[];
    signal?: AbortSignal;
  }
): Promise<SpeakerDetectionApiResponse> {
  const preferredModel =
    params.analysisModel === 'auto' ? 'auto' : normalizeModelId(params.analysisModel) || undefined;
  try {
    const cleanBase64 = typeof params.mediaBase64 === 'string' ? sanitizeBase64Payload(params.mediaBase64) : '';
    if (!cleanBase64 || cleanBase64.length < 16) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Thiếu dữ liệu video/âm thanh để quét số người nói.',
        detail: 'Payload media rỗng.',
        rawError: '[400] (detectMediaSpeakersInline) Empty mediaBase64',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const mimeInfo = normalizeAllowedMediaMime(params.mimeType || 'video/mp4');
    if (!mimeInfo) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Định dạng file video/âm thanh không được hỗ trợ.',
        detail: `Unsupported MIME type: ${params.mimeType || 'unknown'}`,
        rawError: '[400] (detectMediaSpeakersInline) Unsupported MIME type',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const decodedSize = estimateBase64DecodedBytes(cleanBase64);
    if (decodedSize > CLIENT_MAX_INLINE_BYTES) {
      const bytes = base64ToUint8Array(cleanBase64);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeInfo.mimeType });
      return await clientDetectMediaSpeakersFileUpload(apiKey, {
        blob,
        mimeType: mimeInfo.mimeType,
        analysisModel: params.analysisModel,
        strictModel: params.strictModel,
        clientManagedOverload: params.clientManagedOverload,
        visualKeyframes: params.visualKeyframes,
        signal: params.signal,
      });
    }

    const client = getClient(apiKey, 'text', 'detectMediaSpeakersInline');
    const keyframeParts = buildKeyframeInlineParts(params.visualKeyframes);
    const { promptText, config } = buildSpeakerDetectionPromptAndConfig(keyframeParts.length > 0);
    const { response, modelUsed, autoFallbackUsed, fallbackReason } = await generateWithModelFallback(
      client,
      {
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: mimeInfo.mimeType,
                  data: cleanBase64,
                },
              },
              ...keyframeParts,
              { text: promptText },
            ],
          },
        ],
        config: params.signal ? { ...config, abortSignal: params.signal } : config,
      },
      preferredModel,
      params.clientManagedOverload ?? true,
      [],
      Boolean(params.strictModel),
      {
        purpose: 'general_analysis',
        timeoutMs: GEMINI_INLINE_ANALYSIS_TIMEOUT_MS,
      }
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

    return {
      ...sanitizeServerSpeakerDetectionJson(parsed),
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    } as SpeakerDetectionApiResponse;
  } catch (err) {
    if (isClientAbortError(err)) throw err;
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'detectMediaSpeakersInline',
        modelAttempted: preferredModel,
        contextKind: 'analysis',
      })
    );
  }
}

export async function clientDetectMediaSpeakersFileUpload(
  apiKey: string,
  params: {
    blob: Blob;
    mimeType?: string;
    analysisModel?: string;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    visualKeyframes?: VisualKeyframe[];
    signal?: AbortSignal;
  }
): Promise<SpeakerDetectionApiResponse> {
  const preferredModel =
    params.analysisModel === 'auto' ? 'auto' : normalizeModelId(params.analysisModel) || undefined;
  let uploadedFileName: string | null = null;
  let client: GoogleGenAI | null = null;
  let hadError = false;

  try {
    if (!params.blob || params.blob.size === 0) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Không nhận được dữ liệu file video/âm thanh.',
        detail: 'File Blob rỗng.',
        rawError: '[400] (detectMediaSpeakersFileUpload) Empty blob',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const mimeInfo = normalizeAllowedMediaMime(params.mimeType || params.blob.type || 'video/mp4') ?? {
      mimeType: 'video/mp4',
      ext: '.mp4',
    };

    client = getClient(apiKey, 'text', 'detectMediaSpeakersFileUpload');
    const uploaded = await uploadBlobToGeminiFilesApi(
      client,
      params.blob,
      mimeInfo,
      'detectMediaSpeakersFileUpload',
      undefined,
      preferredModel,
      params.signal
    );
    uploadedFileName = uploaded.fileName;

    const keyframeParts = buildKeyframeInlineParts(params.visualKeyframes);
    const { promptText, config } = buildSpeakerDetectionPromptAndConfig(keyframeParts.length > 0);
    const { response, modelUsed, autoFallbackUsed, fallbackReason } = await generateWithModelFallback(
      client,
      {
        contents: [
          {
            role: 'user',
            parts: [
              {
                fileData: {
                  fileUri: uploaded.fileUri,
                  mimeType: uploaded.resolvedMimeType,
                },
              },
              ...keyframeParts,
              { text: promptText },
            ],
          },
        ],
        config: params.signal ? { ...config, abortSignal: params.signal } : config,
      },
      preferredModel,
      params.clientManagedOverload ?? true,
      [],
      Boolean(params.strictModel),
      {
        purpose: 'general_analysis',
        timeoutMs: GEMINI_INLINE_ANALYSIS_TIMEOUT_MS,
      }
    );

    const detectMeta = extractResponseMeta(response);
    const parsed = safeParseGeminiJson<Record<string, unknown>>(
      response.text,
      'quét nhanh số người nói từ file lớn',
      {
        modelUsed,
        apiFinishReason: detectMeta.apiFinishReason,
        blockReason: detectMeta.blockReason,
      }
    );

    return {
      ...sanitizeServerSpeakerDetectionJson(parsed),
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    } as SpeakerDetectionApiResponse;
  } catch (err) {
    hadError = true;
    if (isClientAbortError(err)) throw err;
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'detectMediaSpeakersFileUpload',
        modelAttempted: preferredModel,
        contextKind: 'analysis',
      })
    );
  } finally {
    if (client && uploadedFileName) {
      const cleanup = client.files.delete({ name: uploadedFileName }).catch(() => {});
      if (hadError) {
        void cleanup;
      } else {
        await cleanup;
      }
    }
  }
}

export async function clientAnalyzeMediaInline(
  apiKey: string,
  params: {
    mediaBase64: string;
    mimeType?: string;
    context?: ScriptContextId | string;
    analysisModel?: string;
    forcedSpeakerMode?: SpeakerDetectionMode;
    usedAudioExtraction?: boolean;
    originalFileSizeBytes?: number;
    responseFormat?: 'json_markdown' | 'plain_text';
    clientManagedRescue?: boolean;
    excludeModels?: string[];
    preferStableFallbackModel?: boolean;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    purpose?: ModelTaskPurpose;
    speakerContextHint?: string;
    visualKeyframes?: VisualKeyframe[];
    mediaDurationSec?: number;
    glossary?: GlossaryEntry[];
    signal?: AbortSignal;
  }
): Promise<MediaAnalysisApiResponse> {
  const preferredModel =
    params.analysisModel === 'auto' ? 'auto' : normalizeModelId(params.analysisModel) || undefined;
  let sentPayloadMeta: MediaDiagnosticPayload['sentPayload'] = {
    mimeType: params.mimeType || 'unknown',
    fileSizeMB: 0,
    base64Chars: 0,
    usedAudioExtraction: Boolean(params.usedAudioExtraction),
    transport: 'inline',
  };

  try {
    const cleanBase64 = typeof params.mediaBase64 === 'string' ? sanitizeBase64Payload(params.mediaBase64) : '';
    if (!cleanBase64 || cleanBase64.length < 16) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Thiếu dữ liệu âm thanh/video để phân tích.',
        detail: 'Payload mediaBase64 quá ngắn hoặc trống.',
        rawError: '[400] (analyzeMediaInline) Empty mediaBase64',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const mimeInfo = normalizeAllowedMediaMime(params.mimeType || 'video/mp4');
    if (!mimeInfo) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Định dạng file video/âm thanh không được hỗ trợ.',
        detail: `Unsupported MIME type: ${params.mimeType || 'unknown'}`,
        rawError: '[400] (analyzeMediaInline) Unsupported MIME type',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const decodedSize = estimateBase64DecodedBytes(cleanBase64);
    if (decodedSize > CLIENT_MAX_INLINE_BYTES) {
      const bytes = base64ToUint8Array(cleanBase64);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeInfo.mimeType });
      return await clientAnalyzeMediaFileUpload(apiKey, {
        blob,
        mimeType: mimeInfo.mimeType,
        context: params.context,
        analysisModel: params.analysisModel,
        forcedSpeakerMode: params.forcedSpeakerMode,
        usedAudioExtraction: params.usedAudioExtraction,
        originalFileSizeBytes: params.originalFileSizeBytes ?? bytes.byteLength,
        responseFormat: params.responseFormat,
        clientManagedRescue: params.clientManagedRescue,
        excludeModels: params.excludeModels,
        preferStableFallbackModel: params.preferStableFallbackModel,
        strictModel: params.strictModel,
        clientManagedOverload: params.clientManagedOverload,
        purpose: params.purpose,
        speakerContextHint: params.speakerContextHint,
        visualKeyframes: params.visualKeyframes,
        glossary: params.glossary,
        signal: params.signal,
      });
    }

    const effectiveBytes =
      typeof params.originalFileSizeBytes === 'number' && params.originalFileSizeBytes > 0
        ? params.originalFileSizeBytes
        : decodedSize;
    sentPayloadMeta = {
      mimeType: mimeInfo.mimeType,
      fileSizeMB: effectiveBytes / (1024 * 1024),
      base64Chars: cleanBase64.length,
      usedAudioExtraction: Boolean(params.usedAudioExtraction),
      transport: 'inline',
    };

    const client = getClient(apiKey, 'text', 'analyzeMediaInline');
    return await executeClientMediaAnalysisPipeline({
      client,
      mediaPart: {
        inlineData: {
          mimeType: mimeInfo.mimeType,
          data: cleanBase64,
        },
      },
      context: params.context,
      preferredModel,
      forcedSpeakerMode:
        params.forcedSpeakerMode === 'single' || params.forcedSpeakerMode === 'duo'
          ? params.forcedSpeakerMode
          : undefined,
      clientManagedOverload: params.clientManagedOverload ?? true,
      sentPayload: sentPayloadMeta,
      responseFormat: params.responseFormat === 'plain_text' ? 'plain_text' : 'json_markdown',
      clientManagedRescue: Boolean(params.clientManagedRescue),
      excludeModels: params.excludeModels,
      preferStableFallbackModel: Boolean(params.preferStableFallbackModel),
      strictModel: Boolean(params.strictModel),
      purpose: params.purpose,
      speakerContextHint: params.speakerContextHint,
      visualKeyframes: params.visualKeyframes,
      mediaDurationSec: params.mediaDurationSec,
      glossary: params.glossary,
      signal: params.signal,
    });
  } catch (err) {
    if (isClientAbortError(err)) {
      throw err;
    }
    if (err instanceof ClientGeminiEngineError) {
      throw err;
    }
    const formatted = formatClientGeminiError(err, {
      operation: 'analyzeMediaInline',
      modelAttempted: preferredModel,
      contextKind: 'analysis',
    });
    const fullRawApi = extractFullRawApiError(err);
    const enrichedRawError = formatMediaDiagnosticsRawError({
      model: formatted.modelAttempted || preferredModel || 'auto',
      httpStatus: formatted.status,
      sentPayload: sentPayloadMeta,
      finishReason: `HTTP_${formatted.status}`,
      rawApiError: fullRawApi,
      sdkError: formatted.rawError,
    });
    throw new ClientGeminiEngineError({
      ...formatted,
      rawError: enrichedRawError,
    });
  }
}

export async function clientAnalyzeMediaFileUpload(
  apiKey: string,
  params: {
    blob: Blob;
    mimeType?: string;
    context?: ScriptContextId | string;
    analysisModel?: string;
    forcedSpeakerMode?: SpeakerDetectionMode;
    usedAudioExtraction?: boolean;
    originalFileSizeBytes?: number;
    responseFormat?: 'json_markdown' | 'plain_text';
    clientManagedRescue?: boolean;
    excludeModels?: string[];
    preferStableFallbackModel?: boolean;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    purpose?: ModelTaskPurpose;
    speakerContextHint?: string;
    visualKeyframes?: VisualKeyframe[];
    mediaDurationSec?: number;
    glossary?: GlossaryEntry[];
    signal?: AbortSignal;
  }
): Promise<MediaAnalysisApiResponse> {
  const preferredModel =
    params.analysisModel === 'auto' ? 'auto' : normalizeModelId(params.analysisModel) || undefined;
  let uploadedFileName: string | null = null;
  let client: GoogleGenAI | null = null;
  let hadError = false;
  const mimeInfo = normalizeAllowedMediaMime(params.mimeType || params.blob?.type || 'video/mp4') ?? {
    mimeType: 'video/mp4',
    ext: '.mp4',
  };
  let sentPayloadMeta: MediaDiagnosticPayload['sentPayload'] = {
    mimeType: mimeInfo.mimeType,
    fileSizeMB: (params.originalFileSizeBytes || params.blob?.size || 0) / (1024 * 1024),
    usedAudioExtraction: Boolean(params.usedAudioExtraction),
    transport: 'files_api',
  };

  try {
    if (!params.blob || params.blob.size === 0) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Không nhận được dữ liệu file video/âm thanh.',
        detail: 'File tải lên đang rỗng.',
        rawError: '[400] (analyzeMediaFileUpload) Empty blob',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const effectiveBytes =
      typeof params.originalFileSizeBytes === 'number' && params.originalFileSizeBytes > 0
        ? params.originalFileSizeBytes
        : params.blob.size;
    sentPayloadMeta = {
      mimeType: mimeInfo.mimeType,
      fileSizeMB: effectiveBytes / (1024 * 1024),
      usedAudioExtraction: Boolean(params.usedAudioExtraction),
      transport: 'files_api',
    };

    client = getClient(apiKey, 'text', 'analyzeMediaFileUpload');
    const uploaded = await uploadBlobToGeminiFilesApi(
      client,
      params.blob,
      mimeInfo,
      'analyzeMediaFileUpload',
      sentPayloadMeta,
      preferredModel,
      params.signal
    );
    uploadedFileName = uploaded.fileName;

    return await executeClientMediaAnalysisPipeline({
      client,
      mediaPart: {
        fileData: {
          fileUri: uploaded.fileUri,
          mimeType: uploaded.resolvedMimeType,
        },
      },
      context: params.context,
      preferredModel,
      forcedSpeakerMode:
        params.forcedSpeakerMode === 'single' || params.forcedSpeakerMode === 'duo'
          ? params.forcedSpeakerMode
          : undefined,
      clientManagedOverload: params.clientManagedOverload ?? true,
      sentPayload: sentPayloadMeta,
      responseFormat: params.responseFormat === 'plain_text' ? 'plain_text' : 'json_markdown',
      clientManagedRescue: Boolean(params.clientManagedRescue),
      excludeModels: params.excludeModels,
      preferStableFallbackModel: Boolean(params.preferStableFallbackModel),
      strictModel: Boolean(params.strictModel),
      purpose: params.purpose,
      speakerContextHint: params.speakerContextHint,
      visualKeyframes: params.visualKeyframes,
      mediaDurationSec: params.mediaDurationSec,
      glossary: params.glossary,
      signal: params.signal,
    });
  } catch (err) {
    hadError = true;
    if (isClientAbortError(err)) {
      throw err;
    }
    if (err instanceof ClientGeminiEngineError) {
      throw err;
    }
    const formatted = formatClientGeminiError(err, {
      operation: 'analyzeMediaFileUpload',
      modelAttempted: preferredModel,
      contextKind: 'analysis',
    });
    const fullRawApi = extractFullRawApiError(err);
    const enrichedRawError = formatMediaDiagnosticsRawError({
      model: formatted.modelAttempted || preferredModel || 'auto',
      httpStatus: formatted.status,
      sentPayload: sentPayloadMeta,
      finishReason: `HTTP_${formatted.status}`,
      rawApiError: fullRawApi,
      sdkError: formatted.rawError,
    });
    throw new ClientGeminiEngineError({
      ...formatted,
      rawError: enrichedRawError,
    });
  } finally {
    if (client && uploadedFileName) {
      const cleanup = client.files.delete({ name: uploadedFileName }).catch(() => {});
      if (hadError) {
        void cleanup;
      } else {
        await cleanup;
      }
    }
  }
}

export async function clientSynthesizeSingleLineTts(
  apiKey: string,
  params: {
    text: string;
    voiceName?: string;
    gender?: string;
    style?: string;
    expressive?: boolean;
    ttsModel?: TtsModelId | string;
    pureTextOnly?: boolean;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    signal?: AbortSignal;
  }
): Promise<{
  audioBase64: string;
  mimeType: string;
  sampleRate: number;
  modelUsed: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}> {
  const fallbackModel = 'gemini-3.8-flash-tts';
  const requestedModel = params.ttsModel;
  try {
    if (typeof params.text !== 'string' || !params.text.trim()) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Thiếu nội dung chữ Khmer cần đọc.',
        detail: 'Ô nội dung thoại đang trống.',
        rawError: '[400] (synthesizeSingleLineTts) Empty text',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const cleanedText = sanitizeTtsText(params.text);
    if (!hasPronounceableContent(cleanedText)) {
      return {
        audioBase64: createSilentWavBase64(1.0, 24000),
        mimeType: 'audio/wav',
        sampleRate: 24000,
        modelUsed: 'silence_skip',
      };
    }

    const client = getClient(apiKey, 'tts', 'synthesizeSingleLineTts');
    const safeVoice = resolveSafeTtsVoice(params.voiceName, params.gender);

    const buildSingleTtsRequest = (_candidateModel: string, textToSpeak: string) => {
      const contents = [
        {
          role: 'user',
          parts: [
            {
              text: textToSpeak,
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
          ...(params.signal ? { abortSignal: params.signal } : {}),
        },
      };
    };

    const firstResult = await generateTtsWithModelFallback(
      client,
      requestedModel,
      fallbackModel,
      (candidateModel) => buildSingleTtsRequest(candidateModel, cleanedText),
      params.clientManagedOverload ?? true,
      Boolean(params.strictModel)
    );

    let activeResponse = firstResult.response;
    const { modelUsed, autoFallbackUsed, fallbackReason } = firstResult;

    let part = activeResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    let base64Audio = part?.inlineData?.data;

    if (!base64Audio) {
      const ultraPureText =
        cleanedText
          .replace(/["""''«»`~—–\-:;!?()[\]{}]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim() || cleanedText;

      activeResponse = await callGenerateContentWithThinkingFallback(client, {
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
          ...(params.signal ? { abortSignal: params.signal } : {}),
        },
      });

      part = activeResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      base64Audio = part?.inlineData?.data;
    }

    const mimeType = part?.inlineData?.mimeType || 'audio/wav';
    const sampleRate = parsePcmSampleRateFromMime(mimeType, 24000);

    if (!base64Audio) {
      const ttsMeta = extractResponseMeta(activeResponse);
      throw new ClientGeminiEngineError({
        status: 502,
        message: 'Gemini TTS không trả về dữ liệu âm thanh cho câu thoại này.',
        detail: `Model ${modelUsed} trả về phản hồi không chứa audio inlineData.`,
        rawError: sanitizeRawApiError(
          `[502 - ${modelUsed}] (synthesizeSingleLineTts) ${JSON.stringify({
            apiFinishReason: ttsMeta.apiFinishReason,
            blockReason: ttsMeta.blockReason,
            rawModelText: ttsMeta.rawModelText.slice(0, 300),
          })}`
        ),
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
        isTtsEmptyAudio: true,
        modelAttempted: modelUsed,
        apiFinishReason: ttsMeta.apiFinishReason,
        blockReason: ttsMeta.blockReason,
      });
    }

    const rawAudioBytes = base64ToUint8Array(base64Audio);
    const wrappedAudio = ensureWavBytes(rawAudioBytes, mimeType, sampleRate || 24000);
    const finalAudioBase64 = wrappedAudio.wasRawPcm
      ? uint8ArrayToBase64(wrappedAudio.wavBytes)
      : base64Audio;

    return {
      audioBase64: finalAudioBase64,
      mimeType: wrappedAudio.mimeType,
      sampleRate: wrappedAudio.sampleRate,
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    };
  } catch (err) {
    if (isClientAbortError(err)) throw err;
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'synthesizeSingleLineTts',
        modelAttempted: requestedModel && requestedModel !== 'auto' ? requestedModel : fallbackModel,
        contextKind: 'tts',
      })
    );
  }
}

export async function clientSynthesizeMultiSpeakerTts(
  apiKey: string,
  params: {
    lines: Array<{ speaker: string; text: string; style?: string }>;
    speakers: Array<{ speaker: string; voiceName: string; gender?: string }>;
    ttsModel?: TtsModelId | string;
    pureTextOnly?: boolean;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    signal?: AbortSignal;
  }
): Promise<{
  audioBase64: string;
  mimeType: string;
  sampleRate: number;
  modelUsed: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}> {
  const fallbackModel = 'gemini-3.8-flash-tts';
  const requestedModel = params.ttsModel;
  try {
    if (!Array.isArray(params.lines) || params.lines.length === 0) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Kịch bản trống, không thể tạo giọng đọc liền mạch.',
        detail: 'Danh sách câu thoại đang trống.',
        rawError: '[400] (synthesizeMultiSpeakerTts) Empty lines array',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }
    if (!Array.isArray(params.speakers) || params.speakers.length !== 2) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Chế độ đọc liền mạch đa vai yêu cầu đúng 2 nhân vật.',
        detail: 'Số lượng nhân vật không hợp lệ.',
        rawError: '[400] (synthesizeMultiSpeakerTts) Expected exactly 2 speakers',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const client = getClient(apiKey, 'tts', 'synthesizeMultiSpeakerTts');

    const sp1Name =
      (typeof params.speakers[0]?.speaker === 'string' ? params.speakers[0].speaker : '').trim() ||
      'Speaker 1';
    const rawSp2 = (
      typeof params.speakers[1]?.speaker === 'string' ? params.speakers[1].speaker : ''
    ).trim();
    const sp2Name =
      rawSp2 && rawSp2.toLowerCase() !== sp1Name.toLowerCase()
        ? rawSp2
        : `${rawSp2 || 'Speaker'} 2`;

    const normalizedSpeakers = [
      {
        speaker: sp1Name,
        voiceName: resolveSafeTtsVoice(
          params.speakers[0]?.voiceName,
          params.speakers[0]?.gender ?? 'male'
        ),
      },
      {
        speaker: sp2Name,
        voiceName: resolveSafeTtsVoice(
          params.speakers[1]?.voiceName,
          params.speakers[1]?.gender ?? 'female'
        ),
      },
    ];

    const normalizedLines = params.lines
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
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Tất cả dòng thoại đều đang trống. Vui lòng nhập chữ Khmer trước khi tạo giọng.',
        detail: 'Không có câu thoại nào có nội dung.',
        rawError: '[400] (synthesizeMultiSpeakerTts) All lines empty',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const speakerVoiceConfigs = normalizedSpeakers.map((sp) => ({
      speaker: sp.speaker,
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: sp.voiceName,
        },
      },
    }));

    const buildMultiSpeakerContents = (
      targetModel: string,
      linesToSpeak: Array<{ speaker: string; text: string }>,
      forceSpeechMetadata?: boolean
    ) => {
      const normalizedId = normalizeModelId(targetModel).toLowerCase();
      const useSpeechMetadata =
        forceSpeechMetadata !== undefined ? forceSpeechMetadata : normalizedId.startsWith('gemini-3.');
      if (useSpeechMetadata) {
        return [
          {
            role: 'user',
            parts: linesToSpeak.map((line) => ({
              text: line.text,
              speechMetadata: {
                speaker: line.speaker,
              },
            })),
          },
        ];
      }
      return [
        {
          role: 'user',
          parts: [
            {
              text: linesToSpeak.map((line) => `${line.speaker}: ${line.text}`).join('\n'),
            },
          ],
        },
      ];
    };

    const buildMultiSpeakerConfig = () => ({
      responseModalities: ['AUDIO'],
      speechConfig: {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs,
        },
      },
      ...(params.signal ? { abortSignal: params.signal } : {}),
    });

    const invokeMultiTts = (forceSpeechMetadata?: boolean) =>
      generateTtsWithModelFallback(
        client,
        requestedModel,
        fallbackModel,
        (candidateModel) => ({
          contents: buildMultiSpeakerContents(candidateModel, normalizedLines, forceSpeechMetadata),
          config: buildMultiSpeakerConfig(),
        }),
        params.clientManagedOverload ?? true,
        Boolean(params.strictModel)
      );

    let firstResult: Awaited<ReturnType<typeof generateTtsWithModelFallback>>;
    try {
      firstResult = await invokeMultiTts();
    } catch (multiErr) {
      if (isClientAbortError(multiErr)) throw multiErr;
      const rawMsg = extractFullRawApiError(multiErr);
      if (/must specify speech_metadata\.speaker/i.test(rawMsg)) {
        firstResult = await invokeMultiTts(true);
      } else if (
        /(?:unknown name|invalid.*field|not supported|unrecognized).*speech_?metadata/i.test(rawMsg)
      ) {
        firstResult = await invokeMultiTts(false);
      } else {
        throw multiErr;
      }
    }

    let activeResponse = firstResult.response;
    const { modelUsed, autoFallbackUsed, fallbackReason } = firstResult;

    let part = activeResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    let base64Audio = part?.inlineData?.data;

    if (!base64Audio) {
      const strippedLines = normalizedLines.map((line) => ({
        speaker: line.speaker,
        text:
          line.text.replace(/["""''«»`~—–\-]+/g, ' ').replace(/\s+/g, ' ').trim() || line.text,
      }));

      activeResponse = await callGenerateContentWithThinkingFallback(client, {
        model: modelUsed,
        contents: buildMultiSpeakerContents(modelUsed, strippedLines),
        config: buildMultiSpeakerConfig(),
      });

      part = activeResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      base64Audio = part?.inlineData?.data;
    }

    const mimeType = part?.inlineData?.mimeType || 'audio/wav';
    const sampleRate = parsePcmSampleRateFromMime(mimeType, 24000);

    if (!base64Audio) {
      const ttsMeta = extractResponseMeta(activeResponse);
      throw new ClientGeminiEngineError({
        status: 502,
        message: 'Gemini TTS không trả về dữ liệu âm thanh cho hội thoại đa vai này.',
        detail: `Model ${modelUsed} trả về phản hồi không chứa audio inlineData.`,
        rawError: sanitizeRawApiError(
          `[502 - ${modelUsed}] (synthesizeMultiSpeakerTts) ${JSON.stringify({
            apiFinishReason: ttsMeta.apiFinishReason,
            blockReason: ttsMeta.blockReason,
            rawModelText: ttsMeta.rawModelText.slice(0, 300),
          })}`
        ),
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
        isTtsEmptyAudio: true,
        modelAttempted: modelUsed,
        apiFinishReason: ttsMeta.apiFinishReason,
        blockReason: ttsMeta.blockReason,
      });
    }

    const rawAudioBytes = base64ToUint8Array(base64Audio);
    const wrappedAudio = ensureWavBytes(rawAudioBytes, mimeType, sampleRate || 24000);
    const finalAudioBase64 = wrappedAudio.wasRawPcm
      ? uint8ArrayToBase64(wrappedAudio.wavBytes)
      : base64Audio;

    return {
      audioBase64: finalAudioBase64,
      mimeType: wrappedAudio.mimeType,
      sampleRate: wrappedAudio.sampleRate,
      modelUsed,
      autoFallbackUsed,
      fallbackReason,
    };
  } catch (err) {
    if (isClientAbortError(err)) throw err;
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'synthesizeMultiSpeakerTts',
        modelAttempted: requestedModel && requestedModel !== 'auto' ? requestedModel : fallbackModel,
        contextKind: 'tts',
      })
    );
  }
}

export interface ClientTranscribedMediaStageResult {
  detectedMode: 'single' | 'duo';
  speakerCount: number;
  speakersSummary: string;
  detectedLanguage: string;
  title: string;
  contextSummary: string;
  relationship?: string;
  characters: MediaAnalysisApiResponse['characters'];
  segments: Array<{
    s: string;
    e: string;
    p: string;
    v: string;
  }>;
  modelUsed: string;
}

const VALID_GEMINI_VOICES_LIST = 'Puck, Fenrir, Charon, Orus, Leda, Zephyr, Kore, Aoede';

export async function clientTranscribeMediaAudioInline(
  apiKey: string,
  params: {
    mediaBase64: string;
    mimeType?: string;
    analysisModel?: string;
    forcedSpeakerMode?: SpeakerDetectionMode;
    speakerContextHint?: string;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    visualKeyframes?: VisualKeyframe[];
    signal?: AbortSignal;
  }
): Promise<ClientTranscribedMediaStageResult> {
  const model =
    params.analysisModel && params.analysisModel !== 'auto'
      ? normalizeModelId(params.analysisModel) || ANALYSIS_FLASH_MODEL
      : ANALYSIS_FLASH_MODEL;

  let uploadedFileName: string | null = null;
  let client: GoogleGenAI | null = null;

  try {
    const cleanBase64 = typeof params.mediaBase64 === 'string' ? sanitizeBase64Payload(params.mediaBase64) : '';
    if (!cleanBase64 || cleanBase64.length < 16) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Thiếu dữ liệu âm thanh để bóc băng lời thoại.',
        detail: 'Payload mediaBase64 trống hoặc quá ngắn.',
        rawError: '[400] (transcribeMediaAudioInline) Empty mediaBase64',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const mimeInfo = normalizeAllowedMediaMime(params.mimeType || 'audio/wav');
    if (!mimeInfo) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Định dạng file âm thanh không được hỗ trợ.',
        detail: `Unsupported MIME type: ${params.mimeType || 'unknown'}`,
        rawError: '[400] (transcribeMediaAudioInline) Unsupported MIME type',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    client = getClient(apiKey, 'text', 'transcribeMediaAudioInline');
    const decodedSize = estimateBase64DecodedBytes(cleanBase64);
    let mediaPart: Record<string, unknown>;
    let transportUsed: 'inline' | 'files_api' = 'inline';

    if (decodedSize > CLIENT_MAX_INLINE_BYTES) {
      transportUsed = 'files_api';
      const bytes = base64ToUint8Array(cleanBase64);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeInfo.mimeType });
      const uploaded = await uploadBlobToGeminiFilesApi(
        client,
        blob,
        mimeInfo,
        'transcribeMediaAudioInline',
        {
          mimeType: mimeInfo.mimeType,
          fileSizeMB: bytes.byteLength / (1024 * 1024),
          usedAudioExtraction: true,
          transport: 'files_api',
        },
        model,
        params.signal
      );
      uploadedFileName = uploaded.fileName;
      mediaPart = {
        fileData: {
          fileUri: uploaded.fileUri,
          mimeType: uploaded.resolvedMimeType,
        },
      };
    } else {
      mediaPart = {
        inlineData: {
          mimeType: mimeInfo.mimeType,
          data: cleanBase64,
        },
      };
    }

    const modeRule =
      params.forcedSpeakerMode === 'single'
        ? 'BẮT BUỘC Độc thoại 1 người nói (`detectedMode: "single"`, `speakerCount: 1`, duy nhất 1 nhân vật `spk_1`, mọi câu gán `p: "spk_1"`).'
        : params.forcedSpeakerMode === 'duo'
          ? 'BẮT BUỘC Đối thoại 2–4 nhân vật (`detectedMode: "duo"`, tách chính xác 2–4 nhân vật `spk_1`..`spk_4` với voiceId khác nhau không trùng lặp).'
          : 'MẶC ĐỊNH LÀ "single" (Độc thoại — chỉ 1 nhân vật "spk_1") TRỪ KHI nghe rõ 2–4 giọng người thật hoàn toàn khác nhau luân phiên đối đáp thực sự (khi đó dùng `"duo"`, speakerCount: 2..4, tách tối đa 4 vai chính `spk_1`..`spk_4` với voiceId khác nhau).';
    const hintBlock = params.speakerContextHint
      ? `\nGiữ nhất quán ID & tên nhân vật từ đoạn trước: ${params.speakerContextHint}`
      : '';
    const keyframeParts = buildKeyframeInlineParts(params.visualKeyframes);
    const keyframeHint =
      keyframeParts.length > 0
        ? '\nĐã đính kèm khung hình đại diện của đoạn video để nhận diện chính xác nhân vật đang nói trên hình (Nam/Nữ, vai vế, đối đáp tiểu phẩm).'
        : '';

    const prompt = `Nghe kỹ âm thanh đính kèm, CHỈ bóc băng lời thoại gốc (CHƯA cần dịch Khmer), bắt chính xác timestamp (MM:SS.S) và phân vai nhân vật.
${SPEAKER_DETECTION_STRICT_RULES}
${MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES}
${modeRule}${keyframeHint}${hintBlock}
Chọn voiceId phù hợp giọng gốc từ: ${VALID_GEMINI_VOICES_LIST}.

Trả về DUY NHẤT 1 JSON Object \`{...}\` siêu gọn ở cấp ngoài cùng, TUYỆT ĐỐI KHÔNG bọc trong mảng \`[ {...} ]\`:
{
  "detectedMode": "single|duo",
  "speakerCount": 1,
  "speakersSummary": "Mô tả ngắn giọng",
  "detectedLanguage": "Ngôn ngữ nói trong audio",
  "title": "Tiêu đề ngắn",
  "contextSummary": "Tóm tắt nội dung 1 câu",
  "rel": "Quan hệ vai vế giữa người nói",
  "ch": [{"id":"spk_1","n":"Tên NV","g":"female|male","a":"young|middle|elder|child","ar":"20-30 tuổi","r":"Vai vế","v":"Kore","t":"Giọng điệu"}],
  "seg": [{"s":"00:00.5","e":"00:03.2","p":"spk_1","v":"Lời thoại gốc (hoặc dịch nghĩa tiếng Việt ngắn gọn nếu không phải tiếng Việt)"}]
}
Chỉ ghi lời người nói thật (bỏ qua nhạc nền/im lặng).`;

    const safeThinking = buildSafeThinkingConfig(model, 'transcribe_diarize');
    const safeTranscribeConfig = sanitizeConfigForModel(model, {
      temperature: 0.15,
      responseMimeType: 'application/json',
      maxOutputTokens: 8192,
      ...(safeThinking ? { thinkingConfig: safeThinking } : {}),
      ...(params.signal ? { abortSignal: params.signal } : {}),
    });

    const response = await callGenerateContentWithThinkingFallback(
      client,
      {
        model,
        contents: [
          {
            role: 'user',
            parts: [mediaPart, ...keyframeParts, { text: prompt }],
          },
        ],
        config: safeTranscribeConfig,
      },
      {
        timeoutMs:
          'inlineData' in mediaPart
            ? GEMINI_INLINE_ANALYSIS_TIMEOUT_MS
            : GEMINI_REQUEST_TIMEOUT_MS,
      }
    );

    const extracted = extractModelText(response);
    const rawText = extracted.text;
    const parsed = tryParseJsonLenient(rawText);
    const norm = normalizeMediaAnalysisPayload(parsed);
    const segments = norm.segments
      .map((seg) => ({
        s: seg.startTime || '00:00.0',
        e: seg.endTime || '00:03.0',
        p: seg.speakerId || 'spk_1',
        v: seg.vietnameseText || seg.khmerText,
      }))
      .filter((seg) => seg.v.trim().length > 0);

    if (segments.length === 0) {
      const reasonTag = !rawText
        ? `EMPTY_RESPONSE (candidatesCount=${extracted.candidatesCount}, finishReason=${extracted.finishReason ?? 'NONE'}${extracted.blockReason ? `, blockReason=${extracted.blockReason}` : ''})`
        : `TRANSCRIBE_ZERO_SEGMENTS (finishReason=${extracted.finishReason ?? 'NONE'}, candidatesCount=${extracted.candidatesCount})`;
      const diagRaw = formatMediaDiagnosticsRawError({
        model,
        httpStatus: 502,
        rawErrorMessage: reasonTag,
        apiFinishReason: extracted.finishReason,
        finishReason: extracted.finishReason,
        blockReason: extracted.blockReason,
        candidatesCount: extracted.candidatesCount,
        rawModelText: rawText,
        rawModelTextSnippet: rawText.slice(0, 300),
        sentPayload: {
          mimeType: mimeInfo.mimeType,
          fileSizeMB: decodedSize / (1024 * 1024),
          base64Chars: transportUsed === 'inline' ? cleanBase64.length : undefined,
          usedAudioExtraction: true,
          transport: transportUsed,
        },
      });
      throw new ClientGeminiEngineError({
        status: 502,
        message: 'Bước nghe & tách lời thoại (Stage 1A) không nhận được câu thoại.',
        detail: reasonTag,
        rawError: diagRaw,
        rawErrorMessage: reasonTag,
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
        isEmptyModelResponse: true,
        modelAttempted: model,
        apiFinishReason: extracted.finishReason,
        blockReason: extracted.blockReason,
        candidatesCount: extracted.candidatesCount,
        rawModelTextSnippet: rawText.slice(0, 300),
      });
    }

    return {
      detectedMode: norm.detectedMode,
      speakerCount: norm.speakerCount,
      speakersSummary: norm.speakersSummary,
      detectedLanguage: norm.detectedLanguage,
      title: norm.title,
      contextSummary: norm.contextSummary,
      relationship: norm.relationship,
      characters: norm.characters,
      segments,
      modelUsed: model,
    };
  } catch (err) {
    if (isClientAbortError(err)) {
      throw err;
    }
    if (err instanceof ClientGeminiEngineError) {
      throw err;
    }
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'transcribeMediaAudioInline',
        modelAttempted: model,
        contextKind: 'analysis',
      })
    );
  } finally {
    if (client && uploadedFileName) {
      void client.files.delete({ name: uploadedFileName }).catch(() => {});
    }
  }
}

export async function clientTranslateTranscriptToKhmer(
  apiKey: string,
  params: {
    transcript: ClientTranscribedMediaStageResult;
    context?: ScriptContextId | string;
    analysisModel?: string;
    speakerContextHint?: string;
    strictModel?: boolean;
    clientManagedOverload?: boolean;
    glossary?: GlossaryEntry[];
    inferCharactersFromTranscript?: boolean;
    visualKeyframes?: VisualKeyframe[];
    forcedSpeakerMode?: SpeakerDetectionMode;
    signal?: AbortSignal;
  }
): Promise<MediaAnalysisApiResponse> {
  const model =
    params.analysisModel && params.analysisModel !== 'auto'
      ? normalizeModelId(params.analysisModel) || ANALYSIS_FLASH_MODEL
      : ANALYSIS_FLASH_MODEL;
  const inferCharacters = Boolean(params.inferCharactersFromTranscript);

  try {
    if (
      !params.transcript ||
      !Array.isArray(params.transcript.segments) ||
      params.transcript.segments.length === 0
    ) {
      throw new ClientGeminiEngineError({
        status: 400,
        message: 'Thiếu danh sách lời thoại gốc để dịch khẩu ngữ Khmer.',
        detail: 'transcript.segments rỗng hoặc không hợp lệ.',
        rawError: '[400] (translateTranscriptToKhmer) Empty transcript segments',
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
      });
    }

    const client = getClient(apiKey, 'text', 'translateTranscriptToKhmer');
    const contextDesc =
      CONTEXT_DESCRIPTIONS[params.context || 'daily_family'] || CONTEXT_DESCRIPTIONS.daily_family;
    const compactChars = (params.transcript.characters || []).map((c) => ({
      id: c.id || 'spk_1',
      n: c.name,
      g: c.gender,
      a: c.ageGroup,
      r: c.socialRole || '',
      v: c.voiceId || c.voiceName || 'Kore',
    }));
    const hintBlock = params.speakerContextHint
      ? `\nGiữ nhất quán xưng hô từ đoạn trước: ${params.speakerContextHint}`
      : '';
    const glossaryBlock = buildGlossaryPromptBlock(params.glossary);
    const glossarySection = glossaryBlock ? `\n\n${glossaryBlock}` : '';
    const keyframeParts = inferCharacters ? buildKeyframeInlineParts(params.visualKeyframes) : [];
    const safeTitle = (params.transcript.title || 'Kịch bản lồng tiếng').replace(/"/g, "'");
    const safeRelationship = (params.transcript.relationship || '').replace(/"/g, "'");
    const forcedModeNote =
      params.forcedSpeakerMode === 'single'
        ? '\nCHẾ ĐỘ NGƯỜI DÙNG CHỌN CỨNG: "single" (Độc thoại — speakerCount: 1, duy nhất 1 nhân vật "spk_1", gán 100% câu thoại cho "spk_1").'
        : params.forcedSpeakerMode === 'duo'
          ? '\nCHẾ ĐỘ NGƯỜI DÙNG CHỌN CỨNG: "duo" (Đối thoại 2–4 nhân vật — khai báo đúng 2 đến 4 vai "spk_1".."spk_4" dựa trên ngữ cảnh xưng hô & khung hình, KHÔNG gộp về 1 nhân vật).'
          : '';

    const prompt = inferCharacters
      ? `Bạn là đạo diễn lồng tiếng & chuyên gia chuyển thể khẩu ngữ Khmer bản xứ Campuchia.
Đầu vào là bản bóc băng chính xác mốc thời gian (từ Groq Whisper)${keyframeParts.length > 0 ? ` kèm ${keyframeParts.length} khung hình đại diện của video` : ''}.
Nhiệm vụ ĐỒNG THỜI của bạn:
1. Phân tích ngữ cảnh lời thoại, từ xưng hô (anh/em, chú/cháu, bố mẹ/con, vợ/chồng, bạn bè, bác sĩ/khách, ครับ/ค่ะ, បង/អូន, បាទ/ចាស៎...)${keyframeParts.length > 0 ? ' kết hợp đối chiếu các khung hình đính kèm' : ''} để xác định chính xác Độc thoại ("single", 1 nhân vật) hay Đối thoại ("duo", 2–4 nhân vật) và xây dựng hồ sơ đầy đủ cho từng nhân vật (tối đa 4 vai "spk_1".."spk_4", mỗi vai 1 voiceId riêng không trùng).
2. Gán đúng mã người nói "p" ("spk_1".."spk_4") cho từng câu thoại theo đúng luân phiên đối đáp.
3. Chuyển thể toàn bộ lời thoại sang tiếng Khmer khẩu ngữ bản xứ Campuchia 100% (KHÔNG văn sách vở, dùng đúng xưng hô vai vế & từ đệm khẩu ngữ ចាស៎/បាទ/ណា/ហ្មង/អូយ).
DỊCH CÔ ĐỌNG KHỚP THỜI LƯỢNG (BẮT BUỘC): Mỗi câu tối đa 10–13 ký tự Khmer/giây (~1.8–2.4 từ ngắn/giây) theo đúng độ dài slot (e - s), ưu tiên câu gọn đủ ý để Gemini TTS đọc ở tốc độ 1.0x–1.15x vừa khít khẩu hình gốc.
Bối cảnh: ${contextDesc}${forcedModeNote}${hintBlock}${glossarySection}

${SPEAKER_DETECTION_STRICT_RULES}

${MULTI_SIGNAL_CHARACTER_ANALYSIS_RULES}

QUY TẮC BẮT BUỘC VỀ MỐC THỜI GIAN:
- GIỮ NGUYÊN CHÍNH XÁC số lượng câu, thứ tự, và mốc "s", "e" từ danh sách Whisper đầu vào (TUYỆT ĐỐI KHÔNG tự đổi s/e hay gộp bỏ câu).
- Trả về DUY NHẤT 1 JSON Object \`{...}\` gọn ở cấp ngoài cùng, TUYỆT ĐỐI KHÔNG bọc trong mảng \`[ {...} ]\`:
{
  "detectedMode": "single",
  "speakerCount": 1,
  "speakersSummary": "Nam 25–35 tuổi (Người review)",
  "detectedLanguage": "${(params.transcript.detectedLanguage || 'unknown').replace(/"/g, "'")}",
  "title": "${safeTitle}",
  "contextSummary": "Tóm tắt ngắn tiếng Việt",
  "rel": "Mối quan hệ xưng hô nếu đối thoại",
  "ch": [{"id":"spk_1","n":"Tên vai","g":"male","a":"young","ar":"25–32 tuổi","r":"Vai trò xã hội","ts":"Âm sắc + nhịp + thái độ","rs":"Căn cứ hình ảnh & xưng hô","v":"Fenrir"}],
  "seg": [{"s":"00:00.5","e":"00:03.2","p":"spk_1","k":"Câu tiếng Khmer khẩu ngữ","v":"Nghĩa tiếng Việt rõ ý","m":"Cảm xúc","n":"Ghi chú diễn xuất ngắn"}]
}

Danh sách câu thoại Whisper cần phân vai & chuyển thể:
${JSON.stringify(params.transcript.segments.map((seg) => ({ s: seg.s, e: seg.e, text: seg.v })))}`
      : `Bạn là chuyên gia biên tập lời thoại lồng tiếng Khmer bản xứ Campuchia.
Chuyển thể toàn bộ danh sách câu thoại dưới đây sang tiếng Khmer khẩu ngữ tự nhiên 100% (KHÔNG văn sách vở, dùng đúng xưng hô vai vế và từ đệm khẩu ngữ ចាស៎/បាទ/ណា/ហ្មង/អូយ, độ dài mỗi câu khớp thời lượng từ s đến e).
Bối cảnh: ${contextDesc}
Vai vế: ${params.transcript.relationship || 'Tự nhiên theo ngữ cảnh'}${hintBlock}${glossarySection}

GIỮ NGUYÊN CHÍNH XÁC số lượng câu, thứ tự, s, e, p. Trả về DUY NHẤT 1 JSON Object \`{...}\` gọn ở cấp ngoài cùng, TUYỆT ĐỐI KHÔNG bọc trong mảng \`[ {...} ]\`:
{
  "title": "${safeTitle}",
  "contextSummary": "Tóm tắt ngắn tiếng Việt",
  "rel": "${safeRelationship}",
  "seg": [{"s":"00:00.5","e":"00:03.2","p":"spk_1","k":"Câu tiếng Khmer khẩu ngữ","v":"Nghĩa tiếng Việt rõ ý","m":"Cảm xúc","n":"Ghi chú diễn xuất ngắn"}]
}

Nhân vật: ${JSON.stringify(compactChars)}
Lời thoại gốc cần chuyển thể:
${JSON.stringify(params.transcript.segments)}`;

    const safeThinking = buildSafeThinkingConfig(model, 'translate_khmer');
    const safeTranslateConfig = sanitizeConfigForModel(model, {
      temperature: 0.35,
      responseMimeType: 'application/json',
      maxOutputTokens: 8192,
      ...(safeThinking ? { thinkingConfig: safeThinking } : {}),
      ...(params.signal ? { abortSignal: params.signal } : {}),
    });

    const response = await callGenerateContentWithThinkingFallback(
      client,
      {
        model,
        contents: [{ role: 'user', parts: [...keyframeParts, { text: prompt }] }],
        config: safeTranslateConfig,
      },
      { timeoutMs: inferCharacters ? 45_000 : GEMINI_INLINE_ANALYSIS_TIMEOUT_MS }
    );

    const extracted = extractModelText(response);
    const rawText = extracted.text;
    const parsed = tryParseJsonLenient(rawText);
    const mergedRaw =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? inferCharacters
          ? {
              detectedLanguage: params.transcript.detectedLanguage,
              ...(parsed as Record<string, unknown>),
            }
          : {
              detectedMode: params.transcript.detectedMode,
              speakerCount: params.transcript.speakerCount,
              speakersSummary: params.transcript.speakersSummary,
              detectedLanguage: params.transcript.detectedLanguage,
              ch: params.transcript.characters,
              ...(parsed as Record<string, unknown>),
            }
        : parsed;

    const normalized = normalizeMediaAnalysisPayload(mergedRaw);
    if (normalized.segments.length === 0) {
      const reasonTag = !rawText
        ? `EMPTY_RESPONSE on translateTranscriptToKhmer (finishReason=${extracted.finishReason ?? 'NONE'}, candidatesCount=${extracted.candidatesCount})`
        : `PARSE_ZERO_SEGMENTS on translateTranscriptToKhmer (finishReason=${extracted.finishReason ?? 'NONE'}, candidatesCount=${extracted.candidatesCount})`;
      throw new ClientGeminiEngineError({
        status: 502,
        message: 'Bước dịch khẩu ngữ Khmer không trả về câu thoại hợp lệ.',
        detail: reasonTag,
        rawError: sanitizeRawApiError(
          `[502 - ${model}] ${reasonTag}: ${rawText.slice(0, 300)}`
        ),
        rawErrorMessage: reasonTag,
        isRateLimit: false,
        isInvalidKey: false,
        isTransientOverload: false,
        isEmptyModelResponse: true,
        modelAttempted: model,
        apiFinishReason: extracted.finishReason,
        blockReason: extracted.blockReason,
        candidatesCount: extracted.candidatesCount,
        rawModelTextSnippet: rawText.slice(0, 300),
      });
    }

    if (inferCharacters) {
      const resolvedMode: SpeakerDetectionMode = params.forcedSpeakerMode ?? normalized.detectedMode;
      return {
        ...normalized,
        detectedMode: resolvedMode,
        speakerMode: resolvedMode,
        speakerCount:
          resolvedMode === 'single'
            ? 1
            : Math.max(normalized.speakerCount || normalized.characters.length || 2, 2),
        detectedLanguage: normalized.detectedLanguage || params.transcript.detectedLanguage,
        modelUsed: model,
      };
    }

    return {
      ...normalized,
      detectedMode: params.transcript.detectedMode,
      speakerMode: params.transcript.detectedMode,
      speakerCount: params.transcript.speakerCount,
      speakersSummary: params.transcript.speakersSummary || normalized.speakersSummary,
      detectedLanguage: params.transcript.detectedLanguage || normalized.detectedLanguage,
      characters:
        params.transcript.characters && params.transcript.characters.length > 0
          ? params.transcript.characters
          : normalized.characters,
      modelUsed: model,
    };
  } catch (err) {
    if (isClientAbortError(err)) {
      throw err;
    }
    if (err instanceof ClientGeminiEngineError) {
      throw err;
    }
    throw new ClientGeminiEngineError(
      formatClientGeminiError(err, {
        operation: 'translateTranscriptToKhmer',
        modelAttempted: model,
        contextKind: 'analysis',
      })
    );
  }
}
