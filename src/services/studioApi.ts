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
} from '../utils/modelSelector';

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
  reason: 'rate_limit' | 'invalid_key' | 'skip_unavailable';
  cooldownSec?: number;
}

export interface TransientStatusEvent {
  kind: 'analysis' | 'tts';
  model: string;
  status: 503 | 500 | 504;
  message: string;
}

export interface ModelFailoverEvent {
  kind: 'analysis' | 'tts';
  fromModel: string;
  toModel: string;
  status: 503 | 500 | 504;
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

export function registerApiKeyExecutionContext(ctx: ApiKeyExecutionContext): void {
  keyExecutionContext = ctx;
}

export function resetRoundRobinKeyCursor(): void {
  roundRobinKeyCursor = 0;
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

async function parseApiResponseOrThrow<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg = payload.error || `Lỗi máy chủ (HTTP ${response.status})`;
    const detail = typeof payload.detail === 'string' ? payload.detail : '';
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

    const rawError = rawPayloadError || `[HTTP ${response.status}] ${detail || errMsg}`;
    const modelAttempted =
      typeof payload.modelAttempted === 'string' && payload.modelAttempted.trim()
        ? payload.modelAttempted.trim()
        : undefined;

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

    throw new StudioApiError({
      message: errMsg,
      status: response.status,
      detail,
      rawError,
      isRateLimit,
      isInvalidKey,
      isTransientOverload,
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
  extraHeaders?: Record<string, string>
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

  return parseApiResponseOrThrow<T>(response);
}

async function rawPostBinary<T>(
  url: string,
  blob: Blob,
  extraHeaders: Record<string, string>,
  customApiKey: string | null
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

  return parseApiResponseOrThrow<T>(response);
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
          modelFailover.fallbackModel || 'gemini-3.8-flash-lite-tts'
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
 * 2. Executes `apiTask(candidate, modelOverride)` (backend re-initializes GoogleGenAI per-request for the selected key).
 * 3. On 503 (UNAVAILABLE / high demand) or transient 500 / 504:
 *    - NEVER marks the API Key as invalid or cooldown (server overload is not a Key fault).
 *    - Waits 2 seconds and retries 1 time on the current model while emitting live status ("Model đang quá tải (503), đang thử lại...").
 *    - If still failing, automatically switches to the next available model of the same kind and continues immediately,
 *      emitting a Toast ("Model [A] đang quá tải (503) -> Đã tự chuyển sang [B] và tiếp tục chạy").
 *    - If all candidate models are overloaded, halts safely with a friendly Vietnamese message and rawError diagnostics.
 * 4. On 429 (RESOURCE_EXHAUSTED / quota):
 *    - Marks current key `cooldown` with retryDelay (or default 15 minutes = 900s) and rotates to the next READY key.
 * 5. On 400/401/403 (Invalid/Forbidden key):
 *    - Marks current key `invalid` and rotates to the next READY key.
 */
export async function executeWithKeyFailover<T>(
  apiTask: (candidate: KeyCandidate, modelOverride?: string) => Promise<T>,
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
  const triedModels: string[] = [];

  const triedIds = new Set<string>();
  const keyCap = workingState ? workingState.keys.length + 2 : 1;
  const modelCap = Math.max(1, modelQueue.length * 2 + 2);
  const maxAttempts = keyCap * modelCap + 4; // Strict upper bound guarantees zero infinite loops

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    triedIds.add(currentCandidate.id);
    if (activeModel && !triedModels.includes(activeModel)) {
      triedModels.push(activeModel);
    }

    try {
      const result = await apiTask(currentCandidate, activeModel);
      ctx?.onMarkKeyStatus?.(currentCandidate.id, 'ready');
      return result;
    } catch (err) {
      const nowMs = getNow();
      const fallbackRawMsg = err instanceof Error ? err.message : String(err);
      const apiErr =
        err instanceof StudioApiError
          ? err
          : new StudioApiError({
              message: fallbackRawMsg,
              status:
                typeof (err as { status?: number })?.status === 'number'
                  ? (err as { status: number }).status
                  : 500,
              rawError: fallbackRawMsg,
              isRateLimit: /429|RESOURCE_EXHAUSTED|quota/i.test(fallbackRawMsg),
              isTransientOverload: isTransientUnavailableError(err),
            });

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

        // Step 1: Wait 2s and retry ONCE on the current model (NEVER mark API Key invalid/cooldown)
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

        // Step 2: Still overloaded -> automatically jump to the next available model of the same kind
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

        // Step 3: All candidate models are overloaded -> halt safely with friendly Vietnamese error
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
            apiErr.rawError || `[HTTP ${transientCode}] ${apiErr.detail || apiErr.message}`,
          isRateLimit: false,
          isInvalidKey: false,
          isTransientOverload: true,
          exhaustedModels: true,
          triedModels: [...triedModels],
          modelAttempted: failedModel,
        });
      }

      if (workingState && apiErr.isRateLimit) {
        // Refresh from live shared pool state so concurrent parallel workers respect sibling 429/403 updates
        const latestPoolState = ctx ? ctx.getKeyState() : workingState;
        const cooldownSec = apiErr.retryAfterSec ?? DEFAULT_COOLDOWN_SEC;
        const cooldownUntil = nowMs + cooldownSec * 1000;

        // Update both local shadow state (immediately visible within loop) and React state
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

        // Pool exhausted — halt safely and report full diagnostics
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

function postJsonWithFailover<T>(
  url: string,
  body: Record<string, unknown>,
  modelFailover?: ModelFailoverConfig,
  modelFieldKey?: 'analysisModel' | 'ttsModel',
  execOptions?: KeyFailoverExecutionOptions
): Promise<T> {
  return executeWithKeyFailover<T>(
    (candidate, modelOverride) => {
      const nextBody =
        modelFieldKey && modelOverride ? { ...body, [modelFieldKey]: modelOverride } : body;
      const extraHeaders = modelFailover ? { 'X-Client-Managed-Overload': '1' } : undefined;
      return rawPostJson<T>(url, nextBody, candidate.apiKey, extraHeaders);
    },
    undefined,
    modelFailover,
    execOptions
  );
}

export async function testGeminiApiKey(
  customApiKey: string | null
): Promise<TestKeyApiResponse> {
  try {
    return await rawPostJson<TestKeyApiResponse>('/api/test-key', {}, customApiKey);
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
  return postJsonWithFailover<AvailableModelsApiResponse>('/api/models/list', {});
}

export function translateVietnameseToKhmer(
  inputText: string,
  context: ScriptContextId,
  voiceMode: 'single' | 'dual',
  analysisModel?: string
): Promise<TranslateApiResponse> {
  return postJsonWithFailover<TranslateApiResponse>(
    '/api/translate',
    {
      inputText,
      context,
      voiceMode,
      analysisModel,
    },
    { kind: 'analysis', initialModel: analysisModel },
    'analysisModel'
  );
}

export function autoCastCharacters(
  lines: DialogueLine[],
  context: ScriptContextId,
  voiceMode: 'single' | 'dual',
  characterNames: string[],
  analysisModel?: string
): Promise<AutoCastApiResponse> {
  return postJsonWithFailover<AutoCastApiResponse>(
    '/api/auto-cast',
    {
      context,
      voiceMode,
      characterNames,
      analysisModel,
      lines: lines.map((l) => ({
        characterName: l.characterName,
        khmerText: l.khmerText,
        vietnameseMeaning: l.vietnameseMeaning,
        emotion: l.emotion,
      })),
    },
    { kind: 'analysis', initialModel: analysisModel },
    'analysisModel'
  );
}

export function synthesizeSingleLineTts(params: {
  text: string;
  voiceName: string;
  style?: string;
  expressive?: boolean;
  ttsModel?: TtsModelId;
  loadBalance?: 'round_robin';
}): Promise<TtsApiResponse> {
  const { loadBalance, ...payload } = params;
  const fallbackModel = payload.expressive
    ? 'gemini-3.8-flash-tts'
    : 'gemini-3.8-flash-lite-tts';
  return postJsonWithFailover<TtsApiResponse>(
    '/api/tts/line',
    payload,
    {
      kind: 'tts',
      initialModel: payload.ttsModel,
      fallbackModel,
    },
    'ttsModel',
    loadBalance ? { loadBalance } : undefined
  );
}

export function synthesizeMultiSpeakerTts(params: {
  lines: Array<{ speaker: string; text: string; style?: string }>;
  speakers: Array<{ speaker: string; voiceName: string }>;
  ttsModel?: TtsModelId;
}): Promise<TtsApiResponse> {
  return postJsonWithFailover<TtsApiResponse>(
    '/api/tts/multispeaker',
    params,
    {
      kind: 'tts',
      initialModel: params.ttsModel,
      fallbackModel: 'gemini-3.8-flash-tts',
    },
    'ttsModel'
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
  return postJsonWithFailover<MediaAnalysisApiResponse>(
    '/api/analyze-media',
    params,
    { kind: 'analysis', initialModel: params.analysisModel },
    'analysisModel'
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
      const extraHeaders: Record<string, string> = {
        'X-Media-Mime-Type': params.mimeType,
        'X-Media-Context': params.context,
        'X-Media-Filename': encodeURIComponent(params.fileName),
        'X-Client-Managed-Overload': '1',
        'X-Used-Audio-Extraction': params.usedAudioExtraction ? '1' : '0',
        'X-Response-Format': params.responseFormat === 'plain_text' ? 'plain_text' : 'json_markdown',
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
        candidate.apiKey
      );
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
  return postJsonWithFailover<SpeakerDetectionApiResponse>(
    '/api/detect-speakers',
    params,
    { kind: 'analysis', initialModel: params.analysisModel },
    'analysisModel'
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
        candidate.apiKey
      );
    },
    undefined,
    { kind: 'analysis', initialModel: params.analysisModel }
  );
}


