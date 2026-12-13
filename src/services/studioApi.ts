import type {
  AnalyzedMediaCharacter,
  ApiKeyState,
  DialogueLine,
  KeyPoolStatus,
  MediaAnalysisApiResponse,
  ModelPriorityMode,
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
  type RawGeminiModelInfo,
} from '../utils/modelSelector';
import {
  buildTieredModelPlan,
  classifyCooldownSeconds,
  discoverProPriorityModelsForKey,
  getCachedDiscoveredModelsForKey,
  getEarliestTierRecoveryMs,
  isAccountInvalidKeyError,
  isKeyModelAvailable,
  isModelSpecificUnavailableError,
  markKeyModelCooldown,
  markKeyModelReady,
  markKeyModelUnavailable,
  RPM_COOLDOWN_SEC,
  TTS_PRO_MODEL,
  type ModelTaskKind,
  type ModelTier,
} from '../utils/geminiModelSelector';
import { addDiagnosticLog } from '../utils/diagnosticsLog';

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
  rawModels?: RawGeminiModelInfo[];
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
  model?: string;
  tier?: ModelTier;
}

export interface ActiveExecutionEvent {
  keyId: string;
  keyLabel: string;
  model: string;
  tier: ModelTier;
  kind: ModelTaskKind;
}

export interface TierDowngradeEvent {
  kind: ModelTaskKind;
  fromTier: ModelTier;
  toTier: ModelTier;
  toModel: string;
  toKeyId: string;
  toKeyLabel: string;
  exhaustedKeyCount: number;
  message: string;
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
  getModelPriorityMode?: () => ModelPriorityMode;
  getDiscoveredModels?: () => string[];
  onActiveExecution?: (event: ActiveExecutionEvent) => void;
  onTierDowngrade?: (event: TierDowngradeEvent) => void;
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
      `Lỗi máy chủ (${endpointLabel} · HTTP ${response.status})`;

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

    const isRateLimit =
      typeof payload.isRateLimit === 'boolean'
        ? payload.isRateLimit
        : Boolean(
            response.status === 429 ||
              /RESOURCE_EXHAUSTED|quota|rate limit/i.test(combinedText)
          );
    const isInvalidKey =
      typeof payload.isInvalidKey === 'boolean'
        ? payload.isInvalidKey
        : Boolean(
            response.status === 401 ||
              response.status === 403 ||
              (response.status === 400 && /API_KEY_INVALID|không hợp lệ/i.test(combinedText))
          );
    const isTransientOverload =
      typeof payload.isTransientOverload === 'boolean'
        ? payload.isTransientOverload
        : !isRateLimit &&
          !isInvalidKey &&
          response.status !== 404 &&
          Boolean(isTransientUnavailableError({ status: response.status, message: combinedText }));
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
          modelFailover.fallbackModel || 'gemini-2.5-pro-preview-tts'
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
 * 2. Executes `apiTask(candidate, modelOverride)` strictly via the Express server `/api/*` routes:
 *    - When `candidate.apiKey` is present (BYOK), the server uses that key via `X-Gemini-Api-Key`.
 *    - When `candidate.apiKey` is null (`SYSTEM_KEY_ID`), the server uses `process.env.GEMINI_API_KEY`.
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

function buildOrderedPoolCandidates(
  state: ApiKeyState,
  options?: KeyFailoverExecutionOptions
): KeyCandidate[] {
  const personalCandidates: KeyCandidate[] = state.keys.map((k) => ({
    id: k.id,
    label: k.label,
    apiKey: k.key,
    status: k.status,
  }));

  const systemCandidate: KeyCandidate = {
    id: SYSTEM_KEY_ID,
    label: 'Key mặc định hệ thống',
    apiKey: null,
    status: state.systemKeyMeta?.status ?? 'ready',
  };

  let allCandidates: KeyCandidate[];
  if (personalCandidates.length === 0) {
    allCandidates = [systemCandidate];
  } else if (serverHasSystemApiKey) {
    allCandidates = [...personalCandidates, systemCandidate];
  } else {
    allCandidates = [...personalCandidates];
  }

  if (allCandidates.length <= 1) {
    return allCandidates;
  }

  if (!state.autoRotateOn429) {
    const active =
      allCandidates.find((c) => c.id === state.activeKeyId) ?? allCandidates[0];
    return [active];
  }

  let startIdx = 0;
  if (options?.loadBalance === 'round_robin') {
    startIdx = roundRobinKeyCursor % allCandidates.length;
    roundRobinKeyCursor = (roundRobinKeyCursor + 1) % 1_000_000;
  } else {
    const activeIdx = allCandidates.findIndex((c) => c.id === state.activeKeyId);
    if (activeIdx >= 0) {
      startIdx = activeIdx;
    }
  }

  return [...allCandidates.slice(startIdx), ...allCandidates.slice(0, startIdx)];
}

function isKeyGloballyInvalid(state: ApiKeyState, keyId: string): boolean {
  if (keyId === SYSTEM_KEY_ID) {
    return state.systemKeyMeta.status === 'invalid';
  }
  const found = state.keys.find((k) => k.id === keyId);
  return found?.status === 'invalid';
}

export interface ProPriorityExecutionConfig {
  kind: ModelTaskKind;
  preferredModel?: string;
  excludeModels?: string[];
  modeOverride?: ModelPriorityMode;
}

/**
 * Outer-Tier / Inner-Key Pro-Priority Failover Orchestrator:
 * - Outer loop: Model Tiers (Tier 1 Pro -> Tier 2 Flash -> Tier 3 Compat)
 * - Inner loop: ALL enabled API Keys (Key 1 -> Key 2 -> ... -> Key N)
 * - Tracks 429 cooldowns & 404/403 model unavailability per composite `${keyId}::${model}`
 *   so exhausting Pro on Key 1 rotates to Key 2 on Pro FIRST, while Key 1's Flash stays Ready!
 */
export async function executeWithProPriorityAcrossKeys<T>(
  apiTask: (
    candidate: KeyCandidate,
    modelId: string,
    execMeta: { tier: ModelTier; pureTextOnly?: boolean }
  ) => Promise<T>,
  config: ProPriorityExecutionConfig,
  overrideCtx?: ApiKeyExecutionContext,
  options?: KeyFailoverExecutionOptions
): Promise<T> {
  const ctx = overrideCtx ?? keyExecutionContext;
  const getNow = ctx?.now ?? (() => Date.now());
  const sleepFn = ctx?.sleep ?? defaultSleep;

  let workingState: ApiKeyState | null = ctx ? ctx.getKeyState() : null;
  const mode: ModelPriorityMode =
    config.modeOverride ?? ctx?.getModelPriorityMode?.() ?? 'pro_first';

  const orderedCandidates: KeyCandidate[] = workingState
    ? buildOrderedPoolCandidates(workingState, options)
    : [{ id: SYSTEM_KEY_ID, label: 'Key mặc định hệ thống', apiKey: null, status: 'ready' }];

  // Auto-discover available models per key via the Express server (cached 15 minutes) for Group A analysis
  const mergedDiscoveredAnalysis: string[] = [...(ctx?.getDiscoveredModels?.() ?? [])];
  if (config.kind === 'analysis') {
    const nowInit = getNow();
    for (const candidate of orderedCandidates) {
      if (workingState && isKeyGloballyInvalid(workingState, candidate.id)) continue;
      const cached = getCachedDiscoveredModelsForKey(candidate.id, nowInit);
      if (cached) {
        mergedDiscoveredAnalysis.push(...cached.analysisModels);
      } else {
        const discovered = await discoverProPriorityModelsForKey(
          candidate.id,
          () => discoverRawModelsFromServer(candidate.apiKey),
          nowInit
        );
        mergedDiscoveredAnalysis.push(...discovered.analysisModels);
      }
    }
  }

  const tierPlan = buildTieredModelPlan(config.kind, mode, {
    preferredModel: config.preferredModel,
    discoveredAnalysisModels: mergedDiscoveredAnalysis,
    excludeModels: config.excludeModels,
  });

  if (tierPlan.length === 0) {
    throw new StudioApiError({
      message: 'Không tìm thấy cấu hình Model Gemini phù hợp cho tác vụ này.',
      status: 400,
    });
  }

  const triedKeyIds = new Set<string>();
  const triedModels: string[] = [];
  let lastExecutedCandidate: KeyCandidate | null = null;
  let pendingRotation: {
    fromCandidate: KeyCandidate;
    reason: KeyRotationEvent['reason'];
    cooldownSec?: number;
  } | null = null;
  let lastError: StudioApiError | null = null;
  let sawRateLimit = false;
  let sawTransientOverload = false;
  let sawInvalidKey = false;
  let sawModelUnavailable = false;
  let pureTextOnly = false;
  let lastTierName: ModelTier | null = null;
  const orchestratorStartedAt = getNow();
  const maxTotalAttempts = Math.max(
    12,
    tierPlan.reduce((sum, g) => sum + g.models.length, 0) * Math.max(1, orderedCandidates.length) * 2 + 4
  );
  let totalAttempts = 0;

  tierLoop: for (let tierIdx = 0; tierIdx < tierPlan.length; tierIdx++) {
    const tierGroup = tierPlan[tierIdx];
    let announcedDowngradeForThisTier = false;

    for (const candidateModel of tierGroup.models) {
      if (!triedModels.includes(candidateModel)) {
        triedModels.push(candidateModel);
      }

      for (const candidate of orderedCandidates) {
        if (totalAttempts >= maxTotalAttempts) {
          break tierLoop;
        }
        const nowMs = getNow();
        if (ctx) {
          workingState = ctx.getKeyState();
        }
        if (workingState && isKeyGloballyInvalid(workingState, candidate.id)) {
          continue;
        }
        if (!isKeyModelAvailable(candidate.id, candidateModel, nowMs)) {
          sawRateLimit = true;
          continue;
        }

        // Emit Pro -> Flash tier downgrade notification exactly once when stepping down a tier
        if (
          tierIdx > 0 &&
          !announcedDowngradeForThisTier &&
          lastTierName &&
          lastTierName !== tierGroup.tier
        ) {
          announcedDowngradeForThisTier = true;
          const tierLabel = tierGroup.tier === 'flash' ? 'Flash' : 'tương thích (2.0)';
          const fromLabel = lastTierName === 'pro' ? 'Pro' : 'Flash';
          const downgradeMsg = `Toàn bộ ${orderedCandidates.length} API Key đã hết tầng ${fromLabel} -> Tự động chuyển sang tầng ${tierLabel} (${candidate.label} · ${candidateModel})`;
          addDiagnosticLog({
            level: 'warn',
            category: 'rotation',
            message: `Hạ tầng im lặng (${config.kind}): ${fromLabel} → ${tierLabel} (${candidateModel})`,
            detail: downgradeMsg,
          });
          ctx?.onTierDowngrade?.({
            kind: config.kind,
            fromTier: lastTierName,
            toTier: tierGroup.tier,
            toModel: candidateModel,
            toKeyId: candidate.id,
            toKeyLabel: candidate.label,
            exhaustedKeyCount: orderedCandidates.length,
            message: downgradeMsg,
          });
          ctx?.onModelFailover?.({
            kind: config.kind,
            fromModel: tierPlan[tierIdx - 1].models[0] || fromLabel,
            toModel: candidateModel,
            status: 503,
            message: downgradeMsg,
          });
          pendingRotation = null;
        }

        // Emit key rotation notification when moving from a failed key to a fresh key
        if (
          pendingRotation &&
          pendingRotation.fromCandidate.id !== candidate.id
        ) {
          if (workingState) {
            workingState = { ...workingState, activeKeyId: candidate.id };
          }
          addDiagnosticLog({
            level: 'info',
            category: 'rotation',
            message: `Xoay Key im lặng: ${pendingRotation.fromCandidate.label} → ${candidate.label} (${candidateModel})`,
            detail: `reason=${pendingRotation.reason}${pendingRotation.cooldownSec ? `, cooldown=${pendingRotation.cooldownSec}s` : ''}, tier=${tierGroup.tier}`,
          });
          ctx?.onRotateKey?.({
            fromKeyId: pendingRotation.fromCandidate.id,
            fromLabel: pendingRotation.fromCandidate.label,
            toKeyId: candidate.id,
            toLabel: candidate.label,
            reason: pendingRotation.reason,
            cooldownSec: pendingRotation.cooldownSec,
            model: candidateModel,
            tier: tierGroup.tier,
          });
          pendingRotation = null;
        }

        lastTierName = tierGroup.tier;
        lastExecutedCandidate = candidate;
        triedKeyIds.add(candidate.id);

        ctx?.onActiveExecution?.({
          keyId: candidate.id,
          keyLabel: candidate.label,
          model: candidateModel,
          tier: tierGroup.tier,
          kind: config.kind,
        });

        let retriedTransientOnPair = false;

        while (totalAttempts < maxTotalAttempts) {
          totalAttempts += 1;
          const attemptStartMs = getNow();
          try {
            const result = await apiTask(candidate, candidateModel, {
              tier: tierGroup.tier,
              pureTextOnly,
            });

            markKeyModelReady(candidate.id, candidateModel);
            if (workingState) {
              const updated = updatePoolKeyStatus(workingState, candidate.id, 'ready');
              if (updated !== workingState) {
                ctx?.onMarkKeyStatus?.(candidate.id, 'ready');
              }
            }

            addDiagnosticLog({
              level: 'success',
              category: config.kind === 'tts' ? 'tts' : 'model',
              message: `${config.kind === 'tts' ? 'TTS' : 'AI'} hoàn tất với ${candidateModel} [${tierGroup.tier.toUpperCase()}] · ${candidate.label}`,
              durationMs: Math.max(0, getNow() - attemptStartMs),
            });

            // Annotate autoFallbackUsed if we had to step down from Tier 0 (Pro)
            if (tierIdx > 0 && result && typeof result === 'object' && !Array.isArray(result)) {
              const rec = result as Record<string, unknown>;
              if (rec.autoFallbackUsed === undefined || rec.autoFallbackUsed === false) {
                rec.autoFallbackUsed = true;
              }
            }

            return result;
          } catch (err) {
            const apiErr = toStudioApiError(err, config.kind, candidateModel);
            lastError = apiErr;
            const errNowMs = getNow();

            addDiagnosticLog({
              level: apiErr.isRateLimit || apiErr.isTransientOverload ? 'warn' : 'error',
              category: config.kind === 'tts' ? 'tts' : 'model',
              message: `Lỗi HTTP ${apiErr.status} trên ${candidateModel} (${candidate.label})`,
              durationMs: Math.max(0, errNowMs - attemptStartMs),
              detail: apiErr.rawError || apiErr.detail || apiErr.message,
            });

            // 1. Account-level invalid / revoked key (401 or API_KEY_INVALID / blocked) -> globally invalidate
            if (isAccountInvalidKeyError(apiErr)) {
              sawInvalidKey = true;
              if (workingState) {
                workingState = updatePoolKeyStatus(workingState, candidate.id, 'invalid', {
                  lastError: apiErr.message,
                });
                ctx?.onMarkKeyStatus?.(candidate.id, 'invalid', {
                  lastError: apiErr.message,
                });
              }
              pendingRotation = {
                fromCandidate: candidate,
                reason: 'invalid_key',
              };
              break;
            }

            // 2. 429 Rate Limit -> cooldown ONLY for `${keyId}::${candidateModel}` (NEVER lock Flash!)
            if (apiErr.isRateLimit || apiErr.status === 429) {
              sawRateLimit = true;
              const cooldownSec = classifyCooldownSeconds(
                `${apiErr.message} ${apiErr.detail} ${apiErr.rawError ?? ''}`,
                apiErr.retryAfterSec
              );
              markKeyModelCooldown(
                candidate.id,
                candidateModel,
                cooldownSec,
                errNowMs,
                apiErr.message
              );
              pendingRotation = {
                fromCandidate: candidate,
                reason: 'rate_limit',
                cooldownSec,
              };
              break;
            }

            // 3. 404 or model-scoped 403 -> unavailable ONLY for `${keyId}::${candidateModel}` (Key stays valid!)
            if (isModelSpecificUnavailableError(apiErr)) {
              sawModelUnavailable = true;
              markKeyModelUnavailable(candidate.id, candidateModel, errNowMs, apiErr.message);
              pendingRotation = {
                fromCandidate: candidate,
                reason: 'skip_unavailable',
              };
              break;
            }

            // 4. Transient 503/500/504 -> retry ONCE on same (Key, Model), then rotate to next Key in same tier
            const isTransient =
              apiErr.isTransientOverload || isTransientUnavailableError(apiErr);
            if (isTransient) {
              sawTransientOverload = true;
              const transientCode = extractTransientStatusCode(apiErr);
              if (!retriedTransientOnPair) {
                retriedTransientOnPair = true;
                ctx?.onTransientStatus?.({
                  kind: config.kind,
                  model: candidateModel,
                  status: transientCode,
                  message: `${candidate.label} · ${candidateModel} đang quá tải (${transientCode}), đang thử lại...`,
                });
                await sleepFn(TRANSIENT_RETRY_DELAY_MS);
                continue;
              }
              pendingRotation = {
                fromCandidate: candidate,
                reason: 'overload',
              };
              break;
            }

            // 5. TTS Empty Audio / finishReason OTHER -> retry with pure Khmer on next Key (Pro first, then Flash)
            if (config.kind === 'tts' && apiErr.isTtsEmptyAudio) {
              pureTextOnly = true;
              pendingRotation = {
                fromCandidate: candidate,
                reason: 'tts_fallback',
              };
              break;
            }

            // 6. Non-retryable error (e.g. 400 validation error) -> throw immediately
            throw apiErr;
          }
        }
      }
    }
  }

  // All planned tiers & keys have been exhausted!
  const endNowMs = getNow();
  addDiagnosticLog({
    level: 'error',
    category: 'rotation',
    message: `Đã thử hết ${triedKeyIds.size || orderedCandidates.length} Key & ${triedModels.length} Model (${config.kind})`,
    durationMs: Math.max(0, endNowMs - orchestratorStartedAt),
    detail: lastError?.rawError || lastError?.message,
  });
  const validCandidateIds = orderedCandidates
    .filter((c) => !workingState || !isKeyGloballyInvalid(workingState, c.id))
    .map((c) => c.id);
  const allPlannedModels = tierPlan.flatMap((g) => g.models);

  // Special Mode 2 (`pro_only`) exhausted message with shortest Pro recovery countdown
  if (mode === 'pro_only') {
    const proModels = tierPlan[0]?.models ?? allPlannedModels;
    const shortestRemainingMs = getEarliestTierRecoveryMs(
      validCandidateIds.length > 0 ? validCandidateIds : orderedCandidates.map((c) => c.id),
      proModels,
      endNowMs
    );
    const waitSec =
      shortestRemainingMs && shortestRemainingMs > 0
        ? Math.max(1, Math.ceil(shortestRemainingMs / 1000))
        : RPM_COOLDOWN_SEC;
    const keyCount = Math.max(1, orderedCandidates.length);

    if (sawInvalidKey && validCandidateIds.length === 0 && lastError) {
      throw lastError;
    }

    throw new StudioApiError({
      message: `Tất cả ${keyCount} API Key đã hết hạn mức Pro. Tự động thử lại sau ${waitSec} giây hoặc thêm Key mới.`,
      status: 429,
      detail:
        'Bạn đang bật chế độ "Khóa cứng dòng Pro (Chất lượng tối đa)". Có thể đợi hết thời gian chờ, thêm API Key mới vào Kho hoặc chuyển sang "Ưu tiên Model cao nhất (Pro → Flash)".',
      rawError: lastError?.rawError,
      isRateLimit: true,
      retryAfterSec: waitSec,
      exhaustedPool: true,
      triedKeyCount: keyCount,
      earliestRecoveryMs: endNowMs + waitSec * 1000,
      triedModels,
      modelAttempted: proModels[0],
    });
  }

  if (sawRateLimit) {
    const shortestRemainingMs = getEarliestTierRecoveryMs(
      validCandidateIds.length > 0 ? validCandidateIds : orderedCandidates.map((c) => c.id),
      allPlannedModels,
      endNowMs
    );
    const waitSec =
      shortestRemainingMs && shortestRemainingMs > 0
        ? Math.max(1, Math.ceil(shortestRemainingMs / 1000))
        : RPM_COOLDOWN_SEC;
    const keyCount = Math.max(1, triedKeyIds.size || orderedCandidates.length);
    const waitLabel = formatCountdownMs(waitSec * 1000);

    throw new StudioApiError({
      message:
        keyCount > 1
          ? `Tất cả ${keyCount} API Key đã hết hạn mức trên mọi tầng Model (${triedModels.join(' → ')}).`
          : `${lastExecutedCandidate?.label || 'API Key'} đã hết hạn mức (429) trên các tầng Model khả dụng.`,
      status: 429,
      detail: `Key sớm nhất sẽ hồi lại sau ${waitLabel}. Bạn có thể thêm API Key mới vào Kho để tiếp tục ngay.`,
      rawError: lastError?.rawError,
      isRateLimit: true,
      retryAfterSec: waitSec,
      exhaustedPool: true,
      triedKeyCount: keyCount,
      earliestRecoveryMs: endNowMs + waitSec * 1000,
      triedModels,
      modelAttempted: lastError?.modelAttempted || allPlannedModels[0],
    });
  }

  if (sawTransientOverload && lastError) {
    const code = extractTransientStatusCode(lastError);
    throw new StudioApiError({
      message: buildAllModelsOverloadedMessage(code),
      status: code,
      detail: `Đã tự thử lại trên toàn bộ API Key và các tầng model (${triedModels.join(' → ')}) nhưng máy chủ vẫn quá tải.`,
      rawError: lastError.rawError,
      isTransientOverload: true,
      exhaustedModels: true,
      triedModels,
      modelAttempted: lastError.modelAttempted,
    });
  }

  if (sawInvalidKey && lastError) {
    throw new StudioApiError({
      message:
        triedKeyIds.size > 1
          ? `Đã thử ${triedKeyIds.size} API Key nhưng đều bị lỗi hoặc không hợp lệ.`
          : lastError.message,
      status: lastError.status,
      detail:
        lastError.detail ||
        'Vui lòng mở Kho API Key để kiểm tra hoặc thêm Gemini API Key hợp lệ.',
      rawError: lastError.rawError,
      isInvalidKey: true,
      exhaustedPool: triedKeyIds.size > 1,
      triedKeyCount: triedKeyIds.size,
      triedModels,
    });
  }

  if (sawModelUnavailable && lastError) {
    throw lastError;
  }

  throw (
    lastError ??
    new StudioApiError({
      message: 'Không còn API Key hợp lệ để thực hiện yêu cầu.',
      status: 429,
      isRateLimit: true,
      exhaustedPool: true,
      triedKeyCount: triedKeyIds.size,
    })
  );
}

async function discoverRawModelsFromServer(
  customApiKey: string | null
): Promise<RawGeminiModelInfo[]> {
  const cleanKey = customApiKey?.trim() || null;
  const data = await rawPostJson<AvailableModelsApiResponse>('/api/models/list', {}, cleanKey);
  if (Array.isArray(data.rawModels) && data.rawModels.length > 0) {
    return data.rawModels;
  }
  if (Array.isArray(data.models)) {
    return data.models.map((id) => ({
      name: id.startsWith('models/') ? id : `models/${id}`,
      supportedActions: ['generateContent'],
    }));
  }
  return [];
}

export async function testGeminiApiKey(
  customApiKey: string | null
): Promise<TestKeyApiResponse> {
  const cleanKey = customApiKey?.trim() || null;
  try {
    return await rawPostJson<TestKeyApiResponse>('/api/test-key', {}, cleanKey);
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
    rawPostJson<AvailableModelsApiResponse>(
      '/api/models/list',
      {},
      candidate.apiKey?.trim() || null
    )
  );
}

export function translateVietnameseToKhmer(
  inputText: string,
  context: ScriptContextId,
  voiceMode: 'single' | 'dual',
  analysisModel?: string
): Promise<TranslateApiResponse> {
  return executeWithProPriorityAcrossKeys<TranslateApiResponse>(
    (candidate, selectedModel) =>
      rawPostJson<TranslateApiResponse>(
        '/api/translate',
        { inputText, context, voiceMode, analysisModel: selectedModel, strictModel: true },
        candidate.apiKey?.trim() || null,
        { 'X-Client-Managed-Overload': '1', 'X-Strict-Model': '1' },
        selectedModel
      ),
    { kind: 'analysis', preferredModel: analysisModel }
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

  return executeWithProPriorityAcrossKeys<AutoCastApiResponse>(
    (candidate, selectedModel) =>
      rawPostJson<AutoCastApiResponse>(
        '/api/auto-cast',
        {
          context,
          voiceMode,
          characterNames,
          analysisModel: selectedModel,
          lines: mappedLines,
          strictModel: true,
        },
        candidate.apiKey?.trim() || null,
        { 'X-Client-Managed-Overload': '1', 'X-Strict-Model': '1' },
        selectedModel
      ),
    { kind: 'analysis', preferredModel: analysisModel }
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
  return executeWithProPriorityAcrossKeys<TtsApiResponse>(
    (candidate, selectedModel, execMeta) =>
      rawPostJson<TtsApiResponse>(
        '/api/tts/line',
        {
          ...payload,
          ttsModel: selectedModel,
          pureTextOnly: execMeta.pureTextOnly,
          strictModel: true,
        },
        candidate.apiKey?.trim() || null,
        { 'X-Client-Managed-Overload': '1', 'X-Strict-Model': '1' },
        selectedModel || TTS_PRO_MODEL
      ),
    { kind: 'tts', preferredModel: payload.ttsModel },
    undefined,
    loadBalance ? { loadBalance } : undefined
  );
}

export function synthesizeMultiSpeakerTts(params: {
  lines: Array<{ speaker: string; text: string; style?: string }>;
  speakers: Array<{ speaker: string; voiceName: string; gender?: string }>;
  ttsModel?: TtsModelId;
}): Promise<TtsApiResponse> {
  return executeWithProPriorityAcrossKeys<TtsApiResponse>(
    (candidate, selectedModel, execMeta) =>
      rawPostJson<TtsApiResponse>(
        '/api/tts/multispeaker',
        {
          ...params,
          ttsModel: selectedModel,
          pureTextOnly: execMeta.pureTextOnly,
          strictModel: true,
        },
        candidate.apiKey?.trim() || null,
        { 'X-Client-Managed-Overload': '1', 'X-Strict-Model': '1' },
        selectedModel || TTS_PRO_MODEL
      ),
    { kind: 'tts', preferredModel: params.ttsModel }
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
  return executeWithProPriorityAcrossKeys<MediaAnalysisApiResponse>(
    (candidate, selectedModel) =>
      rawPostJson<MediaAnalysisApiResponse>(
        '/api/analyze-media',
        { ...params, analysisModel: selectedModel, strictModel: true },
        candidate.apiKey?.trim() || null,
        { 'X-Client-Managed-Overload': '1', 'X-Strict-Model': '1' },
        selectedModel
      ),
    {
      kind: 'analysis',
      preferredModel: params.analysisModel,
      excludeModels: params.excludeModels,
    }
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
  return executeWithProPriorityAcrossKeys<MediaAnalysisApiResponse>(
    (candidate, selectedModel) => {
      const extraHeaders: Record<string, string> = {
        'X-Media-Mime-Type': params.mimeType,
        'X-Media-Context': params.context,
        'X-Media-Filename': encodeURIComponent(params.fileName),
        'X-Client-Managed-Overload': '1',
        'X-Strict-Model': '1',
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
      if (selectedModel) {
        extraHeaders['X-Analysis-Model'] = selectedModel;
      }
      if (params.forcedSpeakerMode) {
        extraHeaders['X-Forced-Speaker-Mode'] = params.forcedSpeakerMode;
      }
      return rawPostBinary<MediaAnalysisApiResponse>(
        '/api/analyze-media/upload',
        params.blob,
        extraHeaders,
        candidate.apiKey?.trim() || null,
        selectedModel
      );
    },
    {
      kind: 'analysis',
      preferredModel: params.analysisModel,
      excludeModels: params.excludeModels,
    }
  );
}

export function detectMediaSpeakersInline(params: {
  mediaBase64: string;
  mimeType: string;
  analysisModel?: string;
}): Promise<SpeakerDetectionApiResponse> {
  return executeWithProPriorityAcrossKeys<SpeakerDetectionApiResponse>(
    (candidate, selectedModel) =>
      rawPostJson<SpeakerDetectionApiResponse>(
        '/api/detect-speakers',
        { ...params, analysisModel: selectedModel, strictModel: true },
        candidate.apiKey?.trim() || null,
        { 'X-Client-Managed-Overload': '1', 'X-Strict-Model': '1' },
        selectedModel
      ),
    { kind: 'analysis', preferredModel: params.analysisModel }
  );
}

export function detectMediaSpeakersFileUpload(params: {
  blob: Blob;
  mimeType: string;
  fileName: string;
  analysisModel?: string;
}): Promise<SpeakerDetectionApiResponse> {
  return executeWithProPriorityAcrossKeys<SpeakerDetectionApiResponse>(
    (candidate, selectedModel) => {
      const extraHeaders: Record<string, string> = {
        'X-Media-Mime-Type': params.mimeType,
        'X-Media-Filename': encodeURIComponent(params.fileName),
        'X-Client-Managed-Overload': '1',
        'X-Strict-Model': '1',
      };
      if (selectedModel) {
        extraHeaders['X-Analysis-Model'] = selectedModel;
      }
      return rawPostBinary<SpeakerDetectionApiResponse>(
        '/api/detect-speakers/upload',
        params.blob,
        extraHeaders,
        candidate.apiKey?.trim() || null,
        selectedModel
      );
    },
    { kind: 'analysis', preferredModel: params.analysisModel }
  );
}
