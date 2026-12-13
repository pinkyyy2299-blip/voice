import type {
  AnalyzedMediaCharacter,
  ApiKeyState,
  DialogueLine,
  KeyPoolStatus,
  MediaAnalysisApiResponse,
  ScriptContextId,
  SpeakerDetectionApiResponse,
  SpeakerDetectionMode,
  TtsModelId,
} from '../types';
import type { RawTranslatedLine } from '../utils/scriptHelpers';
import {
  DEFAULT_COOLDOWN_SEC,
  findNextAvailableKey,
  formatCountdownMs,
  getEarliestCooldownRecoveryMs,
  parseRetryAfterSeconds,
  pickInitialKeyCandidate,
  pickRoundRobinKeyCandidate,
  SYSTEM_KEY_ID,
  updatePoolKeyStatus,
  type KeyCandidate,
} from '../utils/apiKeyManager';
import type { MediaAnalysisAttemptDiagnostic } from '../utils/mediaResponseParser';
import {
  buildInitialModelQueue,
  buildInitialTtsModelQueue,
  extractTransientStatusCode,
  isTransientUnavailableError,
  sanitizeRawApiError,
} from '../utils/modelSelector';
import {
  clientAnalyzeMediaFileUpload,
  clientAnalyzeMediaInline,
  clientAutoCastCharacters,
  clientDetectMediaSpeakersFileUpload,
  clientDetectMediaSpeakersInline,
  ClientGeminiEngineError,
  clientListAvailableAnalysisModels,
  clientSynthesizeMultiSpeakerTts,
  clientSynthesizeSingleLineTts,
  clientTestGeminiApiKey,
  clientTranslateVietnameseToKhmer,
} from './geminiClientEngine';

export const TRANSIENT_RETRY_DELAY_MS = 2000;

export interface TranslateApiResponse {
  title: string;
  contextSummary: string;
  relationship?: string;
  characters?: AnalyzedMediaCharacter[];
  lines: RawTranslatedLine[];
  modelUsed?: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

export interface AutoCastApiResponse {
  castingRationale: string;
  relationship?: string;
  characters: Array<{
    name: string;
    voiceId: string;
    gender: string;
    ageGroup: string;
    ageRange?: string;
    socialRole?: string;
    relationship?: string;
    toneStyle?: string;
    analysisReason?: string;
    defaultTone?: string;
    actingDirection?: string;
    previewGreetingKhmer?: string;
    previewGreetingVi?: string;
  }>;
  modelUsed?: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

export interface TtsApiResponse {
  audioBase64: string;
  mimeType: string;
  sampleRate: number;
  modelUsed: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

export interface AvailableModelsApiResponse {
  models: string[];
}

export interface TestKeyApiResponse {
  ok: boolean;
  message?: string;
  error?: string;
  detail?: string;
  rawError?: string;
  isRateLimit?: boolean;
  isInvalidKey?: boolean;
  isTransientOverload?: boolean;
  retryAfterSec?: number;
}

export class StudioApiError extends Error {
  status: number;
  detail: string;
  rawError?: string;
  isRateLimit: boolean;
  isInvalidKey: boolean;
  isTransientOverload: boolean;
  isTtsEmptyAudio: boolean;
  retryAfterSec?: number;
  exhaustedPool?: boolean;
  triedKeyCount?: number;
  earliestRecoveryMs?: number;
  exhaustedModels?: boolean;
  triedModels?: string[];
  modelAttempted?: string;
  apiFinishReason?: string | null;
  blockReason?: string | null;
  attempts?: MediaAnalysisAttemptDiagnostic[];

  constructor(params: {
    message: string;
    status: number;
    detail?: string;
    rawError?: string;
    isRateLimit?: boolean;
    isInvalidKey?: boolean;
    isTransientOverload?: boolean;
    isTtsEmptyAudio?: boolean;
    retryAfterSec?: number;
    exhaustedPool?: boolean;
    triedKeyCount?: number;
    earliestRecoveryMs?: number;
    exhaustedModels?: boolean;
    triedModels?: string[];
    modelAttempted?: string;
    apiFinishReason?: string | null;
    blockReason?: string | null;
    attempts?: MediaAnalysisAttemptDiagnostic[];
  }) {
    super(params.message);
    this.name = 'StudioApiError';
    this.status = params.status;
    this.detail = params.detail || '';
    this.rawError = params.rawError;
    this.isRateLimit = Boolean(params.isRateLimit);
    this.isInvalidKey = Boolean(params.isInvalidKey);
    this.isTransientOverload = Boolean(params.isTransientOverload);
    this.isTtsEmptyAudio = Boolean(params.isTtsEmptyAudio);
    this.retryAfterSec = params.retryAfterSec;
    this.exhaustedPool = params.exhaustedPool;
    this.triedKeyCount = params.triedKeyCount;
    this.earliestRecoveryMs = params.earliestRecoveryMs;
    this.exhaustedModels = params.exhaustedModels;
    this.triedModels = params.triedModels;
    this.modelAttempted = params.modelAttempted;
    this.apiFinishReason = params.apiFinishReason;
    this.blockReason = params.blockReason;
    this.attempts = params.attempts;
  }
}

export interface KeyRotationEvent {
  fromKeyId: string;
  fromLabel: string;
  toKeyId: string;
  toLabel: string;
  reason: 'rate_limit' | 'invalid_key' | 'skip_unavailable' | 'overload' | 'tts_fallback';
  cooldownSec?: number;
}

export interface TransientStatusEvent {
  kind: 'analysis' | 'tts';
  model: string;
  status: 503 | 500 | 504 | 502;
  message: string;
}

export interface ModelFailoverEvent {
  kind: 'analysis' | 'tts';
  fromModel: string;
  toModel: string;
  status: 503 | 500 | 504 | 502;
  message: string;
}

export interface ModelFailoverConfig {
  kind: 'analysis' | 'tts';
  initialModel?: string;
  fallbackModel?: string;
}

export interface ApiKeyExecutionContext {
  getKeyState: () => ApiKeyState;
  getAnalysisModelQueue?: (preferredModel?: string) => string[];
  onRotateKey?: (event: KeyRotationEvent) => void;
  onMarkKeyStatus?: (
    keyId: string,
    status: KeyPoolStatus,
    options?: { cooldownUntil?: number; lastError?: string }
  ) => void;
  onTransientStatus?: (event: TransientStatusEvent) => void;
  onModelFailover?: (event: ModelFailoverEvent) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

let keyExecutionContext: ApiKeyExecutionContext | null = null;
let roundRobinKeyCursor = 0;
let serverHasSystemApiKey = false;

export function registerApiKeyExecutionContext(ctx: ApiKeyExecutionContext): void {
  keyExecutionContext = ctx;
}

export function resetRoundRobinKeyCursor(): void {
  roundRobinKeyCursor = 0;
}

export function setServerHasSystemApiKey(hasKey: boolean): void {
  serverHasSystemApiKey = Boolean(hasKey);
}

export function getServerHasSystemApiKey(): boolean {
  return serverHasSystemApiKey;
}

export interface KeyFailoverExecutionOptions {
  loadBalance?: 'round_robin';
}

export function buildAllModelsOverloadedMessage(statusCode: 503 | 500 | 504 = 503): string {
  return `Máy chủ Gemini đang quá tải tạm thời (${statusCode}). Vui lòng đợi 15–30 giây rồi bấm thử lại hoặc đổi model khác ở thanh phía trên.`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toStudioApiError(err: unknown, operation: string, modelAttempted?: string): StudioApiError {
  if (err instanceof StudioApiError) {
    return err;
  }
  if (err instanceof ClientGeminiEngineError) {
    return new StudioApiError({
      message: err.message,
      status: err.status,
      detail: err.detail,
      rawError: err.rawError,
      isRateLimit: err.isRateLimit,
      isInvalidKey: err.isInvalidKey,
      isTransientOverload: err.isTransientOverload,
      isTtsEmptyAudio: err.isTtsEmptyAudio,
      retryAfterSec: err.retryAfterSec,
      modelAttempted: err.modelAttempted || modelAttempted,
      apiFinishReason: err.apiFinishReason,
      blockReason: err.blockReason,
      attempts: err.attempts,
    });
  }
  const fallbackRawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const status =
    typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : 500;
  const modelTag = modelAttempted ? ` - ${modelAttempted}` : '';
  return new StudioApiError({
    message: fallbackRawMsg,
    status,
    rawError: sanitizeRawApiError(`[${status}${modelTag}] (${operation}) ${fallbackRawMsg}`),
    isRateLimit: status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(fallbackRawMsg),
    isInvalidKey:
      status === 401 ||
      status === 403 ||
      /API_KEY_INVALID|PERMISSION_DENIED/i.test(fallbackRawMsg),
    isTransientOverload: isTransientUnavailableError(err),
    modelAttempted,
  });
}

function createMissingClientKeyError(operation: string, model?: string): StudioApiError {
  const modelLabel = model && model !== 'auto' ? model : 'auto';
  return new StudioApiError({
    status: 401,
    isInvalidKey: true,
    message: 'Chưa có Gemini API Key cá nhân trong Kho API Key.',
    detail:
      'Ứng dụng gọi trực tiếp Google Gemini từ trình duyệt bằng API Key cá nhân của bạn. Hãy bấm nút "Kho API Key" ở thanh trên cùng để dán Gemini API Key hợp lệ.',
    rawError: `[401 - ${modelLabel}] (${operation}) Không có API Key cá nhân trong Kho API Key và không có Key mặc định trên máy chủ.`,
    modelAttempted: modelLabel,
  });
}

async function parseApiResponseOrThrow<T>(
  response: Response,
  meta?: { endpoint?: string; model?: string }
): Promise<T> {
  const rawBodyText = await response.text().catch(() => '');
  let payload: Record<string, unknown> = {};
  if (rawBodyText) {
    try {
      const parsed = JSON.parse(rawBodyText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON response (e.g., static host HTML 404/502 page)
    }
  }

  if (!response.ok) {
    const endpointLabel = meta?.endpoint || response.url || '/api';
    const modelAttempted =
      (typeof payload.modelAttempted === 'string' && payload.modelAttempted.trim()
        ? payload.modelAttempted.trim()
        : undefined) ||
      (meta?.model && meta.model !== 'auto' ? meta.model : undefined);

    const strippedHtmlSnippet = rawBodyText
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);

    const errMsg =
      (typeof payload.error === 'string' && payload.error.trim()) ||
      (response.status === 404
        ? `Không tìm thấy API máy chủ (${endpointLabel} · HTTP 404). Vui lòng thêm API Key cá nhân trong Kho API Key để gọi trực tiếp Google Gemini.`
        : `Lỗi máy chủ (${endpointLabel} · HTTP ${response.status})`);

    const detail =
      typeof payload.detail === 'string' && payload.detail.trim()
        ? payload.detail.trim()
        : strippedHtmlSnippet && strippedHtmlSnippet !== errMsg
          ? strippedHtmlSnippet
          : '';

    const rawPayloadError =
      typeof payload.rawError === 'string' && payload.rawError.trim()
        ? payload.rawError.trim()
        : '';
    const combinedText = `${errMsg} ${detail} ${rawPayloadError}`;

    const isRateLimit = Boolean(
      payload.isRateLimit ||
        response.status === 429 ||
        /RESOURCE_EXHAUSTED|quota|rate limit/i.test(combinedText)
    );
    const isInvalidKey = Boolean(
      payload.isInvalidKey ||
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 400 && /API_KEY_INVALID|không hợp lệ/i.test(combinedText))
    );
    const isTransientOverload =
      !isRateLimit &&
      !isInvalidKey &&
      response.status !== 404 &&
      Boolean(
        payload.isTransientOverload ||
          isTransientUnavailableError({ status: response.status, message: combinedText })
      );
    const retryAfterSec =
      typeof payload.retryAfterSec === 'number'
        ? payload.retryAfterSec
        : parseRetryAfterSeconds(detail || errMsg);

    const modelTag = modelAttempted ? ` - ${modelAttempted}` : '';
    const rawError = sanitizeRawApiError(
      rawPayloadError ||
        `[HTTP ${response.status}${modelTag}] (${endpointLabel}) ${detail || strippedHtmlSnippet || errMsg}`
    );

    const apiFinishReason =
      typeof payload.apiFinishReason === 'string' && payload.apiFinishReason.trim()
        ? payload.apiFinishReason.trim()
        : null;
    const blockReason =
      typeof payload.blockReason === 'string' && payload.blockReason.trim()
        ? payload.blockReason.trim()
        : null;
    const attempts = Array.isArray(payload.attempts)
      ? (payload.attempts as MediaAnalysisAttemptDiagnostic[])
      : undefined;

    const isTtsEmptyAudio = Boolean(
      payload.isTtsEmptyAudio ||
        (response.status === 502 &&
          /không trả về dữ liệu âm thanh|inlineData|apiFinishReason.*OTHER/i.test(combinedText))
    );

    throw new StudioApiError({
      message: errMsg,
      status: response.status,
      detail,
      rawError,
      isRateLimit,
      isInvalidKey,
      isTransientOverload,
      isTtsEmptyAudio,
      retryAfterSec,
      modelAttempted,
      apiFinishReason,
      blockReason,
      attempts,
    });
  }
  return payload as T;
}

async function rawPostJson<T>(
  url: string,
  body: unknown,
  customApiKey: string | null,
  extraHeaders?: Record<string, string>,
  model?: string
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (customApiKey) {
    headers['X-Gemini-Api-Key'] = customApiKey;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  return parseApiResponseOrThrow<T>(response, { endpoint: url, model });
}

async function rawPostBinary<T>(
  url: string,
  blob: Blob,
  extraHeaders: Record<string, string>,
  customApiKey: string | null,
  model?: string
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    ...extraHeaders,
  };
  if (customApiKey) {
    headers['X-Gemini-Api-Key'] = customApiKey;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: blob,
  });

  return parseApiResponseOrThrow<T>(response, { endpoint: url, model });
}

function buildModelQueueForTask(
  modelFailover: ModelFailoverConfig | undefined,
  ctx: ApiKeyExecutionContext | null
): string[] {
  if (!modelFailover) return [];
  const rawQueue =
    modelFailover.kind === 'tts'
      ? buildInitialTtsModelQueue(
          modelFailover.initialModel,
          modelFailover.fallbackModel || 'gemini-2.5-flash-preview-tts'
        )
      : ctx?.getAnalysisModelQueue
        ? ctx.getAnalysisModelQueue(modelFailover.initialModel)
        : buildInitialModelQueue(modelFailover.initialModel);

  const unique: string[] = [];
  for (const m of rawQueue) {
    if (m && m !== 'auto' && !unique.includes(m)) {
      unique.push(m);
    }
    if (unique.length >= 6) break;
  }
  return unique;
}

/**
 * Shared Auto-Failover Wrapper used by ALL Gemini API tasks (translate, media analysis, speaker scan, auto-cast, preview, TTS).
 *
 * Behavior:
 * 1. Selects the active key (or automatically skips to the next READY key if active is cooling/invalid).
 * 2. Executes `apiTask(candidate, modelOverride)`:
 *    - When `candidate.apiKey` is present, executes 100% directly in the browser via `@google/genai` (zero `/api/*` dependency on Vercel).
 *    - When `candidate.apiKey` is null (`SYSTEM_KEY_ID`) and server has no system key, throws 401 `isInvalidKey` so pool auto-rotates to any personal key or prompts to add one.
 * 3. On 503 (UNAVAILABLE / high demand) or transient 500 / 504:
 *    - NEVER marks the API Key as invalid or cooldown.
 *    - Waits 2 seconds and retries 1 time on the current model, then switches to next model in queue.
 * 4. On 429 (RESOURCE_EXHAUSTED / quota):
 *    - Marks current key `cooldown` with retryDelay (or default 15 minutes = 900s) and rotates to next READY key.
 * 5. On 400/401/403 (Invalid/Forbidden key):
 *    - Marks current key `invalid` and rotates to next READY key.
 */
export async function executeWithKeyFailover<T>(
  apiTask: (
    candidate: KeyCandidate,
    modelOverride?: string,
    execMeta?: { pureTextOnly?: boolean }
  ) => Promise<T>,
  ctxOverride?: ApiKeyExecutionContext | null,
  modelFailover?: ModelFailoverConfig,
  execOptions?: KeyFailoverExecutionOptions
): Promise<T> {
  const ctx = ctxOverride !== undefined ? ctxOverride : keyExecutionContext;
  const getNow = ctx?.now ?? (() => Date.now());
  const sleepFn = ctx?.sleep ?? defaultSleep;

  let workingState: ApiKeyState | null = ctx ? ctx.getKeyState() : null;
  let currentCandidate: KeyCandidate;

  if (workingState) {
    if (execOptions?.loadBalance === 'round_robin') {
      const rrIdx = roundRobinKeyCursor++;
      currentCandidate = pickRoundRobinKeyCandidate(workingState, rrIdx, getNow());
    } else {
      const initialPick = pickInitialKeyCandidate(workingState, getNow());
      currentCandidate = initialPick.candidate;
      if (initialPick.rotatedFrom) {
        workingState = { ...workingState, activeKeyId: currentCandidate.id };
        ctx?.onRotateKey?.({
          fromKeyId: initialPick.rotatedFrom.id,
          fromLabel: initialPick.rotatedFrom.label,
          toKeyId: currentCandidate.id,
          toLabel: currentCandidate.label,
          reason: 'skip_unavailable',
        });
      }
    }
  } else {
    currentCandidate = {
      id: SYSTEM_KEY_ID,
      label: 'Key mặc định',
      apiKey: null,
      status: 'ready',
    };
  }

  const modelQueue = buildModelQueueForTask(modelFailover, ctx);
  let activeModel: string | undefined = modelQueue[0];
  let retriedCurrentModel = false;
  let pureTextOnly = false;
  const triedModels: string[] = [];

  const triedIds = new Set<string>();
  const keyCap = workingState ? workingState.keys.length + 2 : 1;
  const modelCap = Math.max(1, modelQueue.length * 2 + 3);
  const maxAttempts = keyCap * modelCap + 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    triedIds.add(currentCandidate.id);
    if (activeModel && !triedModels.includes(activeModel)) {
      triedModels.push(activeModel);
    }

    try {
      const result = await apiTask(currentCandidate, activeModel, { pureTextOnly });
      ctx?.onMarkKeyStatus?.(currentCandidate.id, 'ready');
      return result;
    } catch (err) {
      const nowMs = getNow();
      const apiErr = toStudioApiError(err, 'geminiApiTask', activeModel);

      // Tier 3 TTS Recovery: If Tier 1 & Tier 2 returned finishReason: "OTHER" / empty audio inlineData,
      // automatically switch to `gemini-2.5-pro-preview-tts` (pure Khmer text) and rotate to the next ready API key if available.
      if (modelFailover?.kind === 'tts' && apiErr.isTtsEmptyAudio) {
        const failedModel: string =
          apiErr.modelAttempted || activeModel || modelQueue[0] || 'gemini-2.5-flash-preview-tts';
        if (failedModel && !triedModels.includes(failedModel)) {
          triedModels.push(failedModel);
        }

        const tier3Candidates = [
          'gemini-2.5-pro-preview-tts',
          ...modelQueue,
        ];
        const nextTtsModel = tier3Candidates.find(
          (candidateModel) =>
            candidateModel !== failedModel && !triedModels.includes(candidateModel)
        );

        const nextReadyKey = workingState
          ? findNextAvailableKey(workingState, triedIds, nowMs)
          : null;

        if (nextTtsModel) {
          activeModel = nextTtsModel;
          pureTextOnly = true;
          retriedCurrentModel = false;
          triedModels.push(nextTtsModel);

          if (nextReadyKey && workingState) {
            workingState = { ...workingState, activeKeyId: nextReadyKey.id };
            ctx?.onRotateKey?.({
              fromKeyId: currentCandidate.id,
              fromLabel: currentCandidate.label,
              toKeyId: nextReadyKey.id,
              toLabel: nextReadyKey.label,
              reason: 'tts_fallback',
            });
            currentCandidate = nextReadyKey;
          }

          ctx?.onModelFailover?.({
            kind: 'tts',
            fromModel: failedModel,
            toModel: nextTtsModel,
            status: 502,
            message: `TTS ${failedModel} trả về trống (OTHER) -> Đã tự động chuyển sang ${nextTtsModel} với văn bản Khmer thuần.`,
          });
          continue;
        }

        if (nextReadyKey && workingState) {
          workingState = { ...workingState, activeKeyId: nextReadyKey.id };
          ctx?.onRotateKey?.({
            fromKeyId: currentCandidate.id,
            fromLabel: currentCandidate.label,
            toKeyId: nextReadyKey.id,
            toLabel: nextReadyKey.label,
            reason: 'tts_fallback',
          });
          currentCandidate = nextReadyKey;
          activeModel = 'gemini-2.5-pro-preview-tts';
          pureTextOnly = true;
          retriedCurrentModel = false;
          continue;
        }
      }

      const isTransient =
        !apiErr.isRateLimit &&
        !apiErr.isInvalidKey &&
        apiErr.status !== 404 &&
        (apiErr.isTransientOverload || isTransientUnavailableError(apiErr));

      if (isTransient) {
        const transientCode = extractTransientStatusCode(apiErr);
        const failedModel: string =
          apiErr.modelAttempted || activeModel || modelQueue[0] || 'Gemini';
        if (failedModel && !triedModels.includes(failedModel)) {
          triedModels.push(failedModel);
        }
        const taskKind = modelFailover?.kind ?? 'analysis';

        if (!retriedCurrentModel) {
          retriedCurrentModel = true;
          if (apiErr.modelAttempted && modelFailover) {
            activeModel = apiErr.modelAttempted;
          }
          ctx?.onTransientStatus?.({
            kind: taskKind,
            model: failedModel,
            status: transientCode,
            message: `Model đang quá tải (${transientCode}), đang thử lại...`,
          });
          await sleepFn(TRANSIENT_RETRY_DELAY_MS);
          continue;
        }

        const nextModel: string | undefined = modelQueue.find(
          (candidateModel) =>
            candidateModel !== failedModel && !triedModels.includes(candidateModel)
        );
        if (nextModel) {
          activeModel = nextModel;
          retriedCurrentModel = false;
          triedModels.push(nextModel);

          const switchToastMessage = `Model ${failedModel} đang quá tải (${transientCode}) -> Đã tự chuyển sang ${nextModel} và tiếp tục chạy`;
          ctx?.onModelFailover?.({
            kind: taskKind,
            fromModel: failedModel,
            toModel: nextModel,
            status: transientCode,
            message: switchToastMessage,
          });
          ctx?.onTransientStatus?.({
            kind: taskKind,
            model: nextModel,
            status: transientCode,
            message: `Model ${failedModel} đang quá tải (${transientCode}) -> Đang tiếp tục với ${nextModel}...`,
          });
          continue;
        }

        // For TTS tasks, before giving up on 503/500/504 overload, rotate to another ready API key in the vault if available
        // (without marking the previous key invalid or cooldown).
        if (workingState && taskKind === 'tts') {
          const nextReadyKey = findNextAvailableKey(workingState, triedIds, nowMs);
          if (nextReadyKey) {
            workingState = { ...workingState, activeKeyId: nextReadyKey.id };
            ctx?.onRotateKey?.({
              fromKeyId: currentCandidate.id,
              fromLabel: currentCandidate.label,
              toKeyId: nextReadyKey.id,
              toLabel: nextReadyKey.label,
              reason: 'overload',
            });
            currentCandidate = nextReadyKey;
            activeModel = modelQueue[0];
            retriedCurrentModel = false;
            triedModels.length = 0;
            continue;
          }
        }

        const friendlyMessage = buildAllModelsOverloadedMessage(transientCode);
        const triedSummary =
          triedModels.length > 1
            ? `Đã tự thử lại và chuyển qua ${triedModels.length} model (${triedModels.join(' → ')}) nhưng máy chủ vẫn quá tải.`
            : '';

        throw new StudioApiError({
          message: friendlyMessage,
          status: transientCode,
          detail: triedSummary,
          rawError:
            apiErr.rawError || `[${transientCode} - ${failedModel}] ${apiErr.detail || apiErr.message}`,
          isRateLimit: false,
          isInvalidKey: false,
          isTransientOverload: true,
          exhaustedModels: true,
          triedModels: [...triedModels],
          modelAttempted: failedModel,
        });
      }

      if (workingState && apiErr.isRateLimit) {
        const latestPoolState = ctx ? ctx.getKeyState() : workingState;
        const cooldownSec = apiErr.retryAfterSec ?? DEFAULT_COOLDOWN_SEC;
        const cooldownUntil = nowMs + cooldownSec * 1000;

        workingState = updatePoolKeyStatus(latestPoolState, currentCandidate.id, 'cooldown', {
          cooldownUntil,
          lastError: apiErr.message,
        });
        ctx?.onMarkKeyStatus?.(currentCandidate.id, 'cooldown', {
          cooldownUntil,
          lastError: apiErr.message,
        });

        const nextCandidate = findNextAvailableKey(workingState, triedIds, nowMs);
        if (nextCandidate) {
          workingState = { ...workingState, activeKeyId: nextCandidate.id };
          ctx?.onRotateKey?.({
            fromKeyId: currentCandidate.id,
            fromLabel: currentCandidate.label,
            toKeyId: nextCandidate.id,
            toLabel: nextCandidate.label,
            reason: 'rate_limit',
            cooldownSec,
          });
          currentCandidate = nextCandidate;
          retriedCurrentModel = false;
          continue;
        }

        const earliestRecoveryMs = getEarliestCooldownRecoveryMs(workingState, nowMs);
        const waitLabel = earliestRecoveryMs
          ? formatCountdownMs(earliestRecoveryMs - nowMs)
          : formatCountdownMs(cooldownSec * 1000);
        const totalTried = triedIds.size;

        throw new StudioApiError({
          message:
            totalTried > 1
              ? `Đã thử hết ${totalTried} API Key nhưng tất cả đều hết lượt (429).`
              : `${currentCandidate.label} đã hết lượt (429) và không còn Key sẵn sàng.`,
          status: 429,
          detail: earliestRecoveryMs
            ? `Key sớm nhất sẽ hồi lại sau ${waitLabel}. Bạn có thể thêm API Key mới vào kho hoặc đổi Model TTS khác để chạy tiếp ngay.`
            : apiErr.detail || apiErr.message,
          rawError: apiErr.rawError,
          isRateLimit: true,
          retryAfterSec: earliestRecoveryMs
            ? Math.max(1, Math.ceil((earliestRecoveryMs - nowMs) / 1000))
            : cooldownSec,
          exhaustedPool: true,
          triedKeyCount: totalTried,
          earliestRecoveryMs: earliestRecoveryMs ?? cooldownUntil,
        });
      }

      if (workingState && apiErr.isInvalidKey) {
        const latestPoolState = ctx ? ctx.getKeyState() : workingState;
        workingState = updatePoolKeyStatus(latestPoolState, currentCandidate.id, 'invalid', {
          lastError: apiErr.message,
        });
        ctx?.onMarkKeyStatus?.(currentCandidate.id, 'invalid', {
          lastError: apiErr.message,
        });

        const nextCandidate = findNextAvailableKey(workingState, triedIds, nowMs);
        if (nextCandidate) {
          workingState = { ...workingState, activeKeyId: nextCandidate.id };
          ctx?.onRotateKey?.({
            fromKeyId: currentCandidate.id,
            fromLabel: currentCandidate.label,
            toKeyId: nextCandidate.id,
            toLabel: nextCandidate.label,
            reason: 'invalid_key',
          });
          currentCandidate = nextCandidate;
          retriedCurrentModel = false;
          continue;
        }

        throw new StudioApiError({
          message:
            triedIds.size > 1
              ? `Đã thử ${triedIds.size} API Key nhưng đều bị lỗi hoặc hết lượt.`
              : apiErr.message,
          status: apiErr.status,
          detail:
            apiErr.detail ||
            'Vui lòng mở Kho API Key để kiểm tra hoặc thêm Gemini API Key hợp lệ.',
          rawError: apiErr.rawError,
          isInvalidKey: true,
          exhaustedPool: triedIds.size > 1,
          triedKeyCount: triedIds.size,
          earliestRecoveryMs: getEarliestCooldownRecoveryMs(workingState, nowMs),
        });
      }

      throw apiErr;
    }
  }

  throw new StudioApiError({
    message: 'Không còn API Key hợp lệ để thực hiện yêu cầu.',
    status: 429,
    isRateLimit: true,
    exhaustedPool: true,
    triedKeyCount: triedIds.size,
  });
}

async function runClientDirectOrSystemFallback<T>(params: {
  operation: string;
  candidate: KeyCandidate;
  model?: string;
  runDirectClient: (apiKey: string) => Promise<T>;
  runSystemServerProxy: () => Promise<T>;
}): Promise<T> {
  const personalKey = params.candidate.apiKey?.trim() || '';
  if (personalKey) {
    try {
      return await params.runDirectClient(personalKey);
    } catch (err) {
      throw toStudioApiError(err, params.operation, params.model);
    }
  }

  // No personal key on candidate (`SYSTEM_KEY_ID`):
  // On static deploys (Vercel) or when server has no GEMINI_API_KEY, never hit `/api/*` (which causes HTTP 404).
  if (!serverHasSystemApiKey) {
    throw createMissingClientKeyError(params.operation, params.model);
  }

  return params.runSystemServerProxy();
}

export async function testGeminiApiKey(
  customApiKey: string | null
): Promise<TestKeyApiResponse> {
  const cleanKey = customApiKey?.trim() || '';
  if (cleanKey) {
    return clientTestGeminiApiKey(cleanKey);
  }

  if (!serverHasSystemApiKey) {
    return {
      ok: false,
      error: 'Chưa có API Key mặc định trên máy chủ — vui lòng thêm Gemini API Key cá nhân trong Kho API Key.',
      detail: 'Ứng dụng gọi trực tiếp Google Gemini từ trình duyệt bằng API Key trong Kho API Key.',
      rawError: '[401] (testGeminiApiKey) Server system key is not configured on this host',
      isInvalidKey: true,
    };
  }

  try {
    return await rawPostJson<TestKeyApiResponse>('/api/test-key', {}, null);
  } catch (err) {
    if (err instanceof StudioApiError) {
      return {
        ok: false,
        error: err.message,
        detail: err.detail,
        rawError: err.rawError,
        isRateLimit: err.isRateLimit,
        isInvalidKey: err.isInvalidKey,
        isTransientOverload: err.isTransientOverload,
        retryAfterSec: err.retryAfterSec,
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Không thể kiểm tra API Key.',
    };
  }
}

export function fetchAvailableAnalysisModels(): Promise<AvailableModelsApiResponse> {
  return executeWithKeyFailover<AvailableModelsApiResponse>((candidate) =>
    runClientDirectOrSystemFallback({
      operation: 'fetchAvailableAnalysisModels',
      candidate,
      runDirectClient: (apiKey) => clientListAvailableAnalysisModels(apiKey),
      runSystemServerProxy: () =>
        rawPostJson<AvailableModelsApiResponse>('/api/models/list', {}, null),
    })
  );
}

export function translateVietnameseToKhmer(
  inputText: string,
  context: ScriptContextId,
  voiceMode: 'single' | 'dual',
  analysisModel?: string
): Promise<TranslateApiResponse> {
  return executeWithKeyFailover<TranslateApiResponse>(
    (candidate, modelOverride) => {
      const effectiveModel = modelOverride || analysisModel;
      return runClientDirectOrSystemFallback({
        operation: 'translateVietnameseToKhmer',
        candidate,
        model: effectiveModel,
        runDirectClient: (apiKey) =>
          clientTranslateVietnameseToKhmer(apiKey, {
            inputText,
            context,
            voiceMode,
            analysisModel: effectiveModel,
          }) as Promise<TranslateApiResponse>,
        runSystemServerProxy: () =>
          rawPostJson<TranslateApiResponse>(
            '/api/translate',
            { inputText, context, voiceMode, analysisModel: effectiveModel },
            null,
            { 'X-Client-Managed-Overload': '1' },
            effectiveModel
          ),
      });
    },
    undefined,
    { kind: 'analysis', initialModel: analysisModel }
  );
}

export function autoCastCharacters(
  lines: DialogueLine[],
  context: ScriptContextId,
  voiceMode: 'single' | 'dual',
  characterNames: string[],
  analysisModel?: string
): Promise<AutoCastApiResponse> {
  const mappedLines = lines.map((l) => ({
    characterName: l.characterName,
    khmerText: l.khmerText,
    vietnameseMeaning: l.vietnameseMeaning,
    emotion: l.emotion,
  }));

  return executeWithKeyFailover<AutoCastApiResponse>(
    (candidate, modelOverride) => {
      const effectiveModel = modelOverride || analysisModel;
      return runClientDirectOrSystemFallback({
        operation: 'autoCastCharacters',
        candidate,
        model: effectiveModel,
        runDirectClient: (apiKey) =>
          clientAutoCastCharacters(apiKey, {
            lines: mappedLines,
            context,
            voiceMode,
            characterNames,
            analysisModel: effectiveModel,
          }) as Promise<AutoCastApiResponse>,
        runSystemServerProxy: () =>
          rawPostJson<AutoCastApiResponse>(
            '/api/auto-cast',
            {
              context,
              voiceMode,
              characterNames,
              analysisModel: effectiveModel,
              lines: mappedLines,
            },
            null,
            { 'X-Client-Managed-Overload': '1' },
            effectiveModel
          ),
      });
    },
    undefined,
    { kind: 'analysis', initialModel: analysisModel }
  );
}

export function synthesizeSingleLineTts(params: {
  text: string;
  voiceName: string;
  gender?: string;
  style?: string;
  expressive?: boolean;
  ttsModel?: TtsModelId;
  loadBalance?: 'round_robin';
}): Promise<TtsApiResponse> {
  const { loadBalance, ...payload } = params;
  const fallbackModel = 'gemini-2.5-flash-preview-tts';
  return executeWithKeyFailover<TtsApiResponse>(
    (candidate, modelOverride, execMeta) => {
      const effectiveModel = (modelOverride || payload.ttsModel) as TtsModelId | undefined;
      return runClientDirectOrSystemFallback({
        operation: 'synthesizeSingleLineTts',
        candidate,
        model: effectiveModel || fallbackModel,
        runDirectClient: (apiKey) =>
          clientSynthesizeSingleLineTts(apiKey, {
            ...payload,
            ttsModel: effectiveModel,
            pureTextOnly: execMeta?.pureTextOnly,
          }),
        runSystemServerProxy: () =>
          rawPostJson<TtsApiResponse>(
            '/api/tts/line',
            { ...payload, ttsModel: effectiveModel, pureTextOnly: execMeta?.pureTextOnly },
            null,
            { 'X-Client-Managed-Overload': '1' },
            effectiveModel || fallbackModel
          ),
      });
    },
    undefined,
    {
      kind: 'tts',
      initialModel: payload.ttsModel,
      fallbackModel,
    },
    loadBalance ? { loadBalance } : undefined
  );
}

export function synthesizeMultiSpeakerTts(params: {
  lines: Array<{ speaker: string; text: string; style?: string }>;
  speakers: Array<{ speaker: string; voiceName: string; gender?: string }>;
  ttsModel?: TtsModelId;
}): Promise<TtsApiResponse> {
  const fallbackModel = 'gemini-2.5-flash-preview-tts';
  return executeWithKeyFailover<TtsApiResponse>(
    (candidate, modelOverride, execMeta) => {
      const effectiveModel = (modelOverride || params.ttsModel) as TtsModelId | undefined;
      return runClientDirectOrSystemFallback({
        operation: 'synthesizeMultiSpeakerTts',
        candidate,
        model: effectiveModel || fallbackModel,
        runDirectClient: (apiKey) =>
          clientSynthesizeMultiSpeakerTts(apiKey, {
            ...params,
            ttsModel: effectiveModel,
            pureTextOnly: execMeta?.pureTextOnly,
          }),
        runSystemServerProxy: () =>
          rawPostJson<TtsApiResponse>(
            '/api/tts/multispeaker',
            { ...params, ttsModel: effectiveModel, pureTextOnly: execMeta?.pureTextOnly },
            null,
            { 'X-Client-Managed-Overload': '1' },
            effectiveModel || fallbackModel
          ),
      });
    },
    undefined,
    {
      kind: 'tts',
      initialModel: params.ttsModel,
      fallbackModel,
    }
  );
}

export function analyzeMediaInline(params: {
  mediaBase64: string;
  mimeType: string;
  context: ScriptContextId;
  analysisModel?: string;
  forcedSpeakerMode?: SpeakerDetectionMode;
  usedAudioExtraction?: boolean;
  originalFileSizeBytes?: number;
  responseFormat?: 'json_markdown' | 'plain_text';
  clientManagedRescue?: boolean;
  excludeModels?: string[];
  preferStableFallbackModel?: boolean;
}): Promise<MediaAnalysisApiResponse> {
  return executeWithKeyFailover<MediaAnalysisApiResponse>(
    (candidate, modelOverride) => {
      const effectiveModel = modelOverride || params.analysisModel;
      return runClientDirectOrSystemFallback({
        operation: 'analyzeMediaInline',
        candidate,
        model: effectiveModel,
        runDirectClient: (apiKey) =>
          clientAnalyzeMediaInline(apiKey, {
            ...params,
            analysisModel: effectiveModel,
          }),
        runSystemServerProxy: () =>
          rawPostJson<MediaAnalysisApiResponse>(
            '/api/analyze-media',
            { ...params, analysisModel: effectiveModel },
            null,
            { 'X-Client-Managed-Overload': '1' },
            effectiveModel
          ),
      });
    },
    undefined,
    { kind: 'analysis', initialModel: params.analysisModel }
  );
}

export function analyzeMediaFileUpload(params: {
  blob: Blob;
  mimeType: string;
  fileName: string;
  context: ScriptContextId;
  analysisModel?: string;
  forcedSpeakerMode?: SpeakerDetectionMode;
  usedAudioExtraction?: boolean;
  originalFileSizeBytes?: number;
  responseFormat?: 'json_markdown' | 'plain_text';
  clientManagedRescue?: boolean;
  excludeModels?: string[];
  preferStableFallbackModel?: boolean;
}): Promise<MediaAnalysisApiResponse> {
  return executeWithKeyFailover<MediaAnalysisApiResponse>(
    (candidate, modelOverride) => {
      const effectiveModel = modelOverride || params.analysisModel;
      return runClientDirectOrSystemFallback({
        operation: 'analyzeMediaFileUpload',
        candidate,
        model: effectiveModel,
        runDirectClient: (apiKey) =>
          clientAnalyzeMediaFileUpload(apiKey, {
            ...params,
            analysisModel: effectiveModel,
          }),
        runSystemServerProxy: () => {
          const extraHeaders: Record<string, string> = {
            'X-Media-Mime-Type': params.mimeType,
            'X-Media-Context': params.context,
            'X-Media-Filename': encodeURIComponent(params.fileName),
            'X-Client-Managed-Overload': '1',
            'X-Used-Audio-Extraction': params.usedAudioExtraction ? '1' : '0',
            'X-Response-Format':
              params.responseFormat === 'plain_text' ? 'plain_text' : 'json_markdown',
            'X-Client-Managed-Rescue': params.clientManagedRescue ? '1' : '0',
          };
          if (params.preferStableFallbackModel) {
            extraHeaders['X-Prefer-Stable-Model'] = '1';
          }
          if (Array.isArray(params.excludeModels) && params.excludeModels.length > 0) {
            extraHeaders['X-Exclude-Models'] = params.excludeModels.join(',');
          }
          if (typeof params.originalFileSizeBytes === 'number') {
            extraHeaders['X-Original-File-Size'] = String(params.originalFileSizeBytes);
          }
          if (effectiveModel) {
            extraHeaders['X-Analysis-Model'] = effectiveModel;
          }
          if (params.forcedSpeakerMode) {
            extraHeaders['X-Forced-Speaker-Mode'] = params.forcedSpeakerMode;
          }
          return rawPostBinary<MediaAnalysisApiResponse>(
            '/api/analyze-media/upload',
            params.blob,
            extraHeaders,
            null,
            effectiveModel
          );
        },
      });
    },
    undefined,
    { kind: 'analysis', initialModel: params.analysisModel }
  );
}

export function detectMediaSpeakersInline(params: {
  mediaBase64: string;
  mimeType: string;
  analysisModel?: string;
}): Promise<SpeakerDetectionApiResponse> {
  return executeWithKeyFailover<SpeakerDetectionApiResponse>(
    (candidate, modelOverride) => {
      const effectiveModel = modelOverride || params.analysisModel;
      return runClientDirectOrSystemFallback({
        operation: 'detectMediaSpeakersInline',
        candidate,
        model: effectiveModel,
        runDirectClient: (apiKey) =>
          clientDetectMediaSpeakersInline(apiKey, {
            ...params,
            analysisModel: effectiveModel,
          }),
        runSystemServerProxy: () =>
          rawPostJson<SpeakerDetectionApiResponse>(
            '/api/detect-speakers',
            { ...params, analysisModel: effectiveModel },
            null,
            { 'X-Client-Managed-Overload': '1' },
            effectiveModel
          ),
      });
    },
    undefined,
    { kind: 'analysis', initialModel: params.analysisModel }
  );
}

export function detectMediaSpeakersFileUpload(params: {
  blob: Blob;
  mimeType: string;
  fileName: string;
  analysisModel?: string;
}): Promise<SpeakerDetectionApiResponse> {
  return executeWithKeyFailover<SpeakerDetectionApiResponse>(
    (candidate, modelOverride) => {
      const effectiveModel = modelOverride || params.analysisModel;
      return runClientDirectOrSystemFallback({
        operation: 'detectMediaSpeakersFileUpload',
        candidate,
        model: effectiveModel,
        runDirectClient: (apiKey) =>
          clientDetectMediaSpeakersFileUpload(apiKey, {
            ...params,
            analysisModel: effectiveModel,
          }),
        runSystemServerProxy: () => {
          const extraHeaders: Record<string, string> = {
            'X-Media-Mime-Type': params.mimeType,
            'X-Media-Filename': encodeURIComponent(params.fileName),
            'X-Client-Managed-Overload': '1',
          };
          if (effectiveModel) {
            extraHeaders['X-Analysis-Model'] = effectiveModel;
          }
          return rawPostBinary<SpeakerDetectionApiResponse>(
            '/api/detect-speakers/upload',
            params.blob,
            extraHeaders,
            null,
            effectiveModel
          );
        },
      });
    },
    undefined,
    { kind: 'analysis', initialModel: params.analysisModel }
  );
}
