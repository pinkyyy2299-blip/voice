import type {
  AnalyzedMediaCharacter,
  ApiKeyState,
  DialogueLine,
  GlossaryEntry,
  KeyPoolStatus,
  MediaAnalysisApiResponse,
  ScriptContextId,
  SpeakerDetectionApiResponse,
  SpeakerDetectionMode,
  TtsModelId,
  VisualKeyframe,
} from '../types';
import type { RawTranslatedLine } from '../utils/scriptHelpers';
import {
  acquireKeyLease,
  findNextAvailableKey,
  formatCountdownMs,
  getEarliestCooldownRecoveryMs,
  getOrderedGroqApiKeys,
  getReadyPoolCandidates,
  pickInitialKeyCandidate,
  pickRoundRobinKeyCandidate,
  rankCandidatesByLeastBusy,
  releaseKeyLease,
  resetKeyLoadTracker,
  resolvePoolStatus,
  sanitizeAzureSpeechKey,
  sanitizeAzureSpeechRegion,
  SYSTEM_KEY_ID,
  updatePoolKeyModelCooldown,
  updatePoolKeyStatus,
  type KeyCandidate,
} from '../utils/apiKeyManager';
import type { ClientGeminiEngineError } from './clientGeminiEngine';
import { getReadyOrderedGroqKeys, markGroqKeyCooldown } from './groqSttClient';
import { recordApiQuotaEvent } from '../utils/dailyQuotaTracker';

type ClientGeminiEngineModule = typeof import('./clientGeminiEngine');
let cachedClientGeminiEnginePromise: Promise<ClientGeminiEngineModule> | null = null;
function loadClientGeminiEngine(): Promise<ClientGeminiEngineModule> {
  if (!cachedClientGeminiEnginePromise) {
    cachedClientGeminiEnginePromise = import('./clientGeminiEngine');
  }
  return cachedClientGeminiEnginePromise;
}

function isClientGeminiEngineError(err: unknown): err is ClientGeminiEngineError {
  return (
    err instanceof Error &&
    err.name === 'ClientGeminiEngineError' &&
    typeof (err as Partial<ClientGeminiEngineError>).status === 'number'
  );
}
import { getSupabaseClient } from './supabaseClient';
import { getStoredSessionToken } from './commercialService';
import {
  extractModelText,
  type MediaAnalysisAttemptDiagnostic,
} from '../utils/mediaResponseParser';
import {
  buildInitialModelQueue,
  buildInitialTtsModelQueue,
  extractSuggestedReplacementModel,
  extractTransientStatusCode,
  isModelNotFoundError,
  isPreviewOrExperimentalModel,
  isTransientUnavailableError,
  normalizeModelId,
  sanitizeRawApiError,
  type RawGeminiModelInfo,
} from '../utils/modelSelector';
import {
  ANALYSIS_SECONDARY_FLASH_MODEL,
  areAllCoreModelsOnDailyCooldown,
  buildTieredModelPlan,
  classifyCooldownSeconds,
  classifyModelTier,
  clearDiscoveredModelsCache,
  clearKeyModelQuotasForKey,
  DAILY_COOLDOWN_SEC,
  getEarliestTierRecoveryMs,
  getCachedDiscoveredModelsForKey,
  getKeyModelQuotaStatus,
  isAccountInvalidKeyError,
  isGlobalModelEndpointUnsupportedError,
  isKeyModelAvailable,
  isMediaTimeoutProneModel,
  isModelDeprioritizedForTimeoutSession,
  getVerifiedTranslationModel,
  isModelSpecificUnavailableError,
  isShortTtsExclamation,
  isZeroQuotaFreeTierModelError,
  isProjectWideZeroQuotaError,
  isKeyProjectQuotaBlocked,
  markKeyProjectQuotaBlocked,
  PROJECT_QUOTA_BLOCK_REASON,
  markKeyModelCooldown,
  markKeyModelReady,
  markKeyModelUnavailable,
  PERSISTENT_COOLDOWN_SYNC_MIN_SEC,
  PINNED_TTS_MODELS,
  rankAnalysisRescueModels,
  rankProPriorityAnalysisModels,
  rankProPriorityTtsModels,
  recordConsecutive429ForPair,
  recordTimeoutHitForModel,
  recordZeroQuotaHitForModel,
  RPM_COOLDOWN_SEC,
  setCachedDiscoveredModelsForKey,
  type ModelTaskKind,
  type ModelTaskPurpose,
  type ModelTier,
  type ModelTierGroup,
} from '../utils/geminiModelSelector';
import { addDiagnosticLog } from '../utils/diagnosticsLog';

export interface TranscribedMediaStageResult {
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

export { extractModelText };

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
  ttsModels?: string[];
  rawModels?: RawGeminiModelInfo[];
}

export interface TestKeyApiResponse {
  ok: boolean;
  code?: string;
  message?: string;
  error?: string;
  detail?: string;
  rawError?: string;
  isRateLimit?: boolean;
  isInvalidKey?: boolean;
  isTransientOverload?: boolean;
  retryAfterSec?: number;
}

export interface ZeroConfigTrialStatus {
  enabled: boolean;
  requiresByok?: boolean;
  guideVideoUrl?: string | null;
  limit: number;
  maxDurationSec: number;
  used: number;
  remaining: number;
  exhausted: boolean;
  exempt: boolean;
  dailyUsed: number;
  dailyLimit: number;
  demucsUsedToday: number;
  demucsDailyLimit: number;
  poolSource: 'system_pool' | 'admin_vault' | 'env_fallback' | 'none';
  poolKeyCount: number;
}

export const SYSTEM_TRIAL_MAX_SHORT_429_RETRIES = 4;
export const SYSTEM_TRIAL_SHORT_429_MAX_RETRY_AFTER_SEC = 60;
export const SYSTEM_TRIAL_SHORT_429_MAX_WAIT_PER_ATTEMPT_SEC = 30;
export const SYSTEM_TRIAL_SHORT_429_TOTAL_BUDGET_SEC = 75;
export const SYSTEM_TRIAL_SHORT_429_MIN_WAIT_SEC = 3;
export const SYSTEM_TRIAL_SHORT_429_DEFAULT_WAIT_SEC = 6;
export const SYSTEM_TRIAL_OVERLOAD_MESSAGE =
  'Kho API dùng thử đang quá tải tạm thời. Vui lòng đợi vài giây rồi bấm Thử lại ngay, hoặc thêm Gemini API Key cá nhân miễn phí để chạy tốc độ cao.';
export const SYSTEM_TRIAL_DAILY_QUOTA_EXHAUSTED_MESSAGE =
  'Kho API dùng thử đã hết hạn mức ngày (RPD / limit: 0). Vui lòng thêm Gemini API Key cá nhân miễn phí (60 giây) để chạy tốc độ cao.';

export const QUOTA_UNALLOCATED_MESSAGE = 'Google chưa cấp hạn mức API (quota = 0) cho ít nhất một project/model đã thử.';
export const QUOTA_UNALLOCATED_DETAIL = 'Kiểm tra Rate Limits, Billing và xác minh project trong Google AI Studio. Chờ hết bộ đếm không đảm bảo có quota.';

export interface PoolExecutionDiagnosticsDto {
  totalKeys: number;
  attemptedKeys: number;
  rateLimitPerDayCount: number;
  rateLimitPerMinuteCount: number;
  invalidCount: number;
  scope: string;
}

function parsePoolExecutionDiagnostics(raw: unknown): PoolExecutionDiagnosticsDto | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const toNonNegInt = (val: unknown): number =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
  return {
    totalKeys: toNonNegInt(rec.totalKeys),
    attemptedKeys: toNonNegInt(rec.attemptedKeys),
    rateLimitPerDayCount: toNonNegInt(rec.rateLimitPerDayCount),
    rateLimitPerMinuteCount: toNonNegInt(rec.rateLimitPerMinuteCount),
    invalidCount: toNonNegInt(rec.invalidCount),
    scope: typeof rec.scope === 'string' && rec.scope.trim() ? rec.scope.trim() : 'default',
  };
}

function isPureSystemPoolPerDayExhausted(err: StudioApiError): boolean {
  const diag = err.poolDiag;
  return Boolean(
    diag && diag.rateLimitPerDayCount > 0 && diag.rateLimitPerMinuteCount === 0
  );
}

export class StudioApiError extends Error {
  get isQuotaUnallocated(): boolean {
    return isZeroQuotaFreeTierModelError(this);
  }

  status: number;
  code?: string;
  trialUsed?: number;
  trialLimit?: number;
  maxDurationSec?: number;
  detail: string;
  rawError?: string;
  rawErrorMessage?: string;
  isRateLimit: boolean;
  isInvalidKey: boolean;
  isTransientOverload: boolean;
  isTimeout: boolean;
  isTtsEmptyAudio: boolean;
  isEmptyModelResponse: boolean;
  isVercelEndpointNotFound: boolean;
  retryAfterSec?: number;
  exhaustedPool?: boolean;
  triedKeyCount?: number;
  earliestRecoveryMs?: number;
  exhaustedModels?: boolean;
  triedModels?: string[];
  modelAttempted?: string;
  apiFinishReason?: string | null;
  blockReason?: string | null;
  candidatesCount?: number | null;
  rawModelTextSnippet?: string;
  attempts?: MediaAnalysisAttemptDiagnostic[];
  poolDiag?: PoolExecutionDiagnosticsDto;

  constructor(params: {
    message: string;
    status: number;
    code?: string;
    trialUsed?: number;
    trialLimit?: number;
    maxDurationSec?: number;
    detail?: string;
    rawError?: string;
    rawErrorMessage?: string;
    isRateLimit?: boolean;
    isInvalidKey?: boolean;
    isTransientOverload?: boolean;
    isTimeout?: boolean;
    isTtsEmptyAudio?: boolean;
    isEmptyModelResponse?: boolean;
    isVercelEndpointNotFound?: boolean;
    retryAfterSec?: number;
    exhaustedPool?: boolean;
    triedKeyCount?: number;
    earliestRecoveryMs?: number;
    exhaustedModels?: boolean;
    triedModels?: string[];
    modelAttempted?: string;
    apiFinishReason?: string | null;
    blockReason?: string | null;
    candidatesCount?: number | null;
    rawModelTextSnippet?: string;
    attempts?: MediaAnalysisAttemptDiagnostic[];
    poolDiag?: PoolExecutionDiagnosticsDto;
  }) {
    super(params.message);
    this.name = 'StudioApiError';
    this.status = params.status;
    this.code = params.code;
    this.trialUsed = params.trialUsed;
    this.trialLimit = params.trialLimit;
    this.maxDurationSec = params.maxDurationSec;
    this.detail = params.detail || '';
    this.rawError = params.rawError;
    this.rawErrorMessage = params.rawErrorMessage;
    this.isRateLimit = Boolean(params.isRateLimit);
    this.isInvalidKey = Boolean(params.isInvalidKey);
    this.isTransientOverload = Boolean(params.isTransientOverload);
    this.isTimeout = Boolean(params.isTimeout);
    this.isTtsEmptyAudio = Boolean(params.isTtsEmptyAudio);
    this.isEmptyModelResponse = Boolean(params.isEmptyModelResponse);
    this.isVercelEndpointNotFound = Boolean(params.isVercelEndpointNotFound);
    this.retryAfterSec = params.retryAfterSec;
    this.exhaustedPool = params.exhaustedPool;
    this.triedKeyCount = params.triedKeyCount;
    this.earliestRecoveryMs = params.earliestRecoveryMs;
    this.exhaustedModels = params.exhaustedModels;
    this.triedModels = params.triedModels;
    this.modelAttempted = params.modelAttempted;
    this.apiFinishReason = params.apiFinishReason;
    this.blockReason = params.blockReason;
    this.candidatesCount = params.candidatesCount;
    this.rawModelTextSnippet = params.rawModelTextSnippet;
    this.attempts = params.attempts;
    this.poolDiag = params.poolDiag;
  }
}

export function isZeroConfigTerminalError(err: unknown): boolean {
  if (!(err instanceof StudioApiError)) return false;
  return (
    err.code === 'ZERO_CONFIG_TRIAL_EXHAUSTED' ||
    err.code === 'ZERO_CONFIG_DURATION_EXCEEDED' ||
    err.code === 'ZERO_CONFIG_DISABLED' ||
    err.code === 'ZERO_CONFIG_KEY_REQUIRED' ||
    err.code === 'PAID_USER_BYOK_REQUIRED'
  );
}

function createPaidByokRequiredError(): StudioApiError {
  return new StudioApiError({
    message:
      'Tài khoản trả phí (Pro/Agency) bắt buộc sử dụng Gemini API Key cá nhân (miễn phí). Vui lòng thêm tối thiểu 1 API Key trong Kho API Key để bắt đầu.',
    status: 403,
    code: 'PAID_USER_BYOK_REQUIRED',
    detail: 'Mở Kho API Key để thêm Gemini API Key cá nhân miễn phí trong 60 giây.',
  });
}

function isNonRetryablePolicyError(err: StudioApiError): boolean {
  return (
    isZeroConfigTerminalError(err) ||
    err.code === 'UNAUTHORIZED' ||
    err.code === 'SESSION_REPLACED' ||
    err.code === 'ACCOUNT_LOCKED' ||
    err.code === 'EMAIL_NOT_CONFIRMED' ||
    err.code === 'PLAN_EXPIRED' ||
    err.code === 'AUTH_NOT_CONFIGURED'
  );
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
  status: 429 | 503 | 500 | 504 | 502;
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
  /** Returns true for paid non-admin accounts (pro/agency) that are strictly BYOK-only and must never use System/Admin key pool */
  isPaidByokOnly?: () => boolean;
  canUseServerFreeAi?: () => boolean;
  isAdmin?: () => boolean;
  allowAzureFallback?: () => boolean;
  autoDiscoverModels?: boolean;
  onGeminiBudgetStatus?: (data: GeminiBudgetStatus) => void;
  getAnalysisModelQueue?: (preferredModel?: string) => string[];
  getDiscoveredModels?: () => string[];
  onActiveExecution?: (event: ActiveExecutionEvent) => void;
  onTierDowngrade?: (event: TierDowngradeEvent) => void;
  onRotateKey?: (event: KeyRotationEvent) => void;
  onMarkKeyStatus?: (
    keyId: string,
    status: KeyPoolStatus,
    options?: { cooldownUntil?: number; lastError?: string }
  ) => void;
  onMarkKeyModelCooldown?: (
    keyId: string,
    model: string,
    cooldownUntilMs: number | undefined
  ) => void;
  onTransientStatus?: (event: TransientStatusEvent) => void;
  onModelFailover?: (event: ModelFailoverEvent) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

let keyExecutionContext: ApiKeyExecutionContext | null = null;
let roundRobinKeyCursor = 0;
let nextAutomaticDiscoveryAtMs = 0;
let serverHasSystemApiKey = false;
let serverHealthChecked = false;
export interface FreeAiProviderAvailability {
  azureTranslate: boolean;
  azureSpeech: boolean;
  azureSpeechFirst: boolean;
  geminiManagedQuota: boolean;
  geminiOpsEnabled: boolean;
}
let freeAiProviders: FreeAiProviderAvailability = { azureTranslate: false, azureSpeech: false, azureSpeechFirst: false, geminiManagedQuota: false, geminiOpsEnabled:false };
export function setFreeAiProviderAvailability(value?: Partial<FreeAiProviderAvailability> | null): void {
  freeAiProviders = {
    azureTranslate: value?.azureTranslate === true,
    azureSpeech: value?.azureSpeech === true,
    azureSpeechFirst: value?.azureSpeech === true && value?.azureSpeechFirst === true,
    geminiManagedQuota: value?.geminiManagedQuota === true,
    geminiOpsEnabled: value?.geminiOpsEnabled === true,
  };
}

/**
 * Session-scoped adaptive transport flag:
 * - Default `false`: Personal API Keys call `@google/genai` directly in the browser (0 `/api/*` 404s on Vercel).
 * - Automatically flips to `true` if the browser sandbox returns `PROXY_GENERATION_DISABLED` (e.g. AI Studio Preview),
 *   retrying that exact request via local Express `/api/*` with `x-gemini-api-key`.
 * - Automatically resets to `false` if `/api/*` returns a Vercel static HTML 404 (`The page could not be found`).
 */
let isBrowserProxyGenerationBlocked = false;

export function registerApiKeyExecutionContext(ctx: ApiKeyExecutionContext): void {
  keyExecutionContext = ctx;
}

export function resetRoundRobinKeyCursor(): void {
  roundRobinKeyCursor = 0;
  resetKeyLoadTracker();
}

export function isBrowserProxyFallbackActive(): boolean {
  return isBrowserProxyGenerationBlocked;
}

export function resetBrowserProxyFallbackForTesting(): void {
  isBrowserProxyGenerationBlocked = false;
}

export function setServerHasSystemApiKey(hasKey: boolean): void {
  serverHasSystemApiKey = Boolean(hasKey);
  serverHealthChecked = true;
}

export function getServerHasSystemApiKey(): boolean {
  return serverHasSystemApiKey;
}

export interface KeyFailoverExecutionOptions {
  loadBalance?: 'round_robin';
  signal?: AbortSignal;
}

export const TIMEOUT_LIST_TEST_MS = 10_000;
export const TIMEOUT_MEDIA_CHUNK_MS = 75_000;
export const TIMEOUT_MEDIA_ANALYSIS_MS = 90_000;
export const TIMEOUT_TEXT_MS = 55_000;
export const TIMEOUT_TTS_MS = 65_000;
export const FAST_OVERLOAD_RETRY_DELAY_MS = 1400;
export const MAX_OVERLOAD_KEYS_PER_MODEL = 3;
export const MAX_NETWORK_FAILURES_PER_MODEL = 4;
let activeAutoWaiters = 0;
/**
 * Shared cooldown gate across parallel `SYSTEM_KEY_ID` workers (0 personal BYOK keys).
 * When any worker receives HTTP 429, it extends `systemKeyWaitUntilMs` so sibling workers
 * pause cleanly until the shared window elapses instead of bursting more 429s.
 */
let systemKeyWaitUntilMs = 0;

export function resetSystemKeyCooldownGateForTesting(): void {
  systemKeyWaitUntilMs = 0;
}

export function getSystemKeyCooldownGateUntilMsForTesting(): number {
  return systemKeyWaitUntilMs;
}

function extendSystemKeyCooldownGate(waitMs: number, nowMs: number): number {
  const safeWaitMs = Number.isFinite(waitMs) && waitMs > 0 ? Math.ceil(waitMs) : 0;
  const targetMs = nowMs + safeWaitMs;
  if (targetMs > systemKeyWaitUntilMs) {
    systemKeyWaitUntilMs = targetMs;
  }
  return systemKeyWaitUntilMs;
}

async function sleepAbortable(
  sleepFn: (ms: number) => Promise<void>,
  ms: number,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    throw createStudioAbortError();
  }
  if (!signal) {
    await sleepFn(ms);
    return;
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(createStudioAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  abortPromise.catch(() => {});
  try {
    await Promise.race([sleepFn(ms), abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function runSystemTrialCountdownSleep(params: {
  durationMs: number;
  getNow: () => number;
  sleepFn: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  kind: 'analysis' | 'tts';
  model: string;
  attemptNumber?: number;
  maxAttempts?: number;
  onTransientStatus?: (event: TransientStatusEvent) => void;
}): Promise<void> {
  let remainingMs = Math.max(0, Math.ceil(params.durationMs));
  let lastReportedSec = -1;
  while (remainingMs > 0) {
    if (params.signal?.aborted) {
      throw createStudioAbortError();
    }
    const remSec = Math.max(1, Math.ceil(remainingMs / 1000));
    if (remSec !== lastReportedSec) {
      lastReportedSec = remSec;
      const attemptSuffix =
        typeof params.attemptNumber === 'number' && typeof params.maxAttempts === 'number'
          ? ` (lần thử ${params.attemptNumber}/${params.maxAttempts})`
          : '';
      params.onTransientStatus?.({
        kind: params.kind,
        model: params.model,
        status: 429,
        message: `Kho dùng thử đang giãn nhịp để tránh quá tải, tự động tiếp tục sau ${remSec}s${attemptSuffix}...`,
      });
    }
    const stepMs = Math.min(1000, remainingMs);
    const beforeMs = params.getNow();
    await sleepAbortable(params.sleepFn, stepMs, params.signal);
    if (params.signal?.aborted) {
      throw createStudioAbortError();
    }
    const afterMs = params.getNow();
    const elapsedMs = Math.max(stepMs, afterMs > beforeMs ? afterMs - beforeMs : stepMs);
    remainingMs -= elapsedMs;
  }
}

async function waitForSharedSystemCooldownGate(params: {
  getNow: () => number;
  sleepFn: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  kind: 'analysis' | 'tts';
  model: string;
  onTransientStatus?: (event: TransientStatusEvent) => void;
  localSatisfiedUntilMs: number;
}): Promise<number> {
  let satisfiedUntilMs = params.localSatisfiedUntilMs;
  while (true) {
    if (params.signal?.aborted) {
      throw createStudioAbortError();
    }
    const floorMs = Math.max(params.getNow(), satisfiedUntilMs);
    const targetMs = systemKeyWaitUntilMs;
    if (targetMs <= floorMs) {
      return satisfiedUntilMs;
    }
    const waitMs = targetMs - floorMs;
    await runSystemTrialCountdownSleep({
      durationMs: waitMs,
      getNow: params.getNow,
      sleepFn: params.sleepFn,
      signal: params.signal,
      kind: params.kind,
      model: params.model,
      onTransientStatus: params.onTransientStatus,
    });
    satisfiedUntilMs = Math.max(satisfiedUntilMs, targetMs);
  }
}

function computeProgressiveSystemTrialWait(params: {
  retryAfterSec?: number;
  nextAttemptNumber: number;
  totalWaitedSec: number;
}): { canRetry: boolean; waitSec: number } {
  const baseRetrySec =
    typeof params.retryAfterSec === 'number' &&
    Number.isFinite(params.retryAfterSec) &&
    params.retryAfterSec > 0
      ? Math.ceil(params.retryAfterSec)
      : SYSTEM_TRIAL_SHORT_429_DEFAULT_WAIT_SEC;
  const progressiveSec = Math.max(
    baseRetrySec,
    params.nextAttemptNumber * SYSTEM_TRIAL_SHORT_429_DEFAULT_WAIT_SEC
  );
  const perAttemptWaitSec = Math.max(
    SYSTEM_TRIAL_SHORT_429_MIN_WAIT_SEC,
    Math.min(SYSTEM_TRIAL_SHORT_429_MAX_WAIT_PER_ATTEMPT_SEC, progressiveSec)
  );
  const remainingBudgetSec = Math.max(
    0,
    SYSTEM_TRIAL_SHORT_429_TOTAL_BUDGET_SEC - params.totalWaitedSec
  );
  if (
    params.nextAttemptNumber > SYSTEM_TRIAL_MAX_SHORT_429_RETRIES ||
    remainingBudgetSec <= 0
  ) {
    return { canRetry: false, waitSec: perAttemptWaitSec };
  }
  return {
    canRetry: true,
    waitSec: Math.min(perAttemptWaitSec, remainingBudgetSec),
  };
}

export function createStudioAbortError(message = 'The operation was aborted.'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true;
  if (
    typeof e.message === 'string' &&
    /\bAbortError\b|This operation was aborted|signal is aborted|The user aborted a request/i.test(
      e.message
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Enforces a hard wall-clock timeout with AbortController and optional external user-cancel signal.
 * - On timeout (when externalSignal is NOT aborted): aborts the request and throws StudioApiError(504, isTransientOverload: true).
 * - On externalSignal abort: aborts immediately and throws AbortError (never treated as timeout or key failure).
 * - Always clears timers and event listeners in `finally`, with zero unhandled promise rejections.
 */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  timeoutLabel = 'Gemini API',
  modelAttempted?: string
): Promise<T> {
  if (externalSignal?.aborted) {
    throw createStudioAbortError();
  }

  const controller = new AbortController();
  let timedOut = false;
  let rejectRace!: (reason?: unknown) => void;
  const raceGuardPromise = new Promise<never>((_resolve, reject) => {
    rejectRace = reject;
  });
  // Prevent unhandled rejection if fn settles before timeout/abort
  raceGuardPromise.catch(() => {});

  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
    rejectRace(createStudioAbortError());
  };

  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const labelWithModel = modelAttempted ? `${timeoutLabel} [${modelAttempted}]` : timeoutLabel;

  let timerId: ReturnType<typeof setTimeout> | null = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timerId = setTimeout(() => {
      if (externalSignal?.aborted) return;
      timedOut = true;
      if (!controller.signal.aborted) {
        controller.abort();
      }
      const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
      rejectRace(
        new StudioApiError({
          message: `Yêu cầu ${labelWithModel} quá thời gian chờ (${timeoutSec}s) — đang tự động chuyển Model/Key khác...`,
          status: 504,
          detail: `Client hard timeout after ${timeoutMs}ms (${labelWithModel})`,
          rawError: `[504] (${labelWithModel}) Request timed out after ${timeoutMs}ms`,
          rawErrorMessage: `TIMEOUT_${timeoutMs}ms`,
          isTransientOverload: true,
          isTimeout: true,
          retryAfterSec: timeoutSec,
          modelAttempted,
        })
      );
    }, timeoutMs);
  }

  try {
    const taskPromise = Promise.resolve().then(() => fn(controller.signal));
    taskPromise.catch(() => {});
    return await Promise.race([taskPromise, raceGuardPromise]);
  } catch (err) {
    // Strictly distinguish user cancellation from internal timeout
    if (externalSignal?.aborted) {
      throw isAbortError(err) ? err : createStudioAbortError();
    }
    if (timedOut) {
      if (err instanceof StudioApiError && err.isTimeout) {
        if (!err.modelAttempted && modelAttempted) {
          err.modelAttempted = modelAttempted;
        }
        throw err;
      }
      const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
      throw new StudioApiError({
        message: `Yêu cầu ${labelWithModel} quá thời gian chờ (${timeoutSec}s) — đang tự động chuyển Model/Key khác...`,
        status: 504,
        detail: `Client hard timeout after ${timeoutMs}ms (${labelWithModel})`,
        rawError: `[504] (${labelWithModel}) Request timed out after ${timeoutMs}ms`,
        rawErrorMessage: `TIMEOUT_${timeoutMs}ms`,
        isTransientOverload: true,
        isTimeout: true,
        retryAfterSec: timeoutSec,
        modelAttempted,
      });
    }
    throw err;
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export function buildAllModelsOverloadedMessage(statusCode: 503 | 500 | 504 = 503): string {
  return `Máy chủ Gemini đang quá tải tạm thời (${statusCode}). Vui lòng đợi 15–30 giây rồi bấm thử lại hoặc đổi model khác ở thanh phía trên.`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProxyGenerationDisabledError(err: unknown): boolean {
  if (!err) return false;
  const e = err as {
    message?: unknown;
    detail?: unknown;
    rawError?: unknown;
    rawErrorMessage?: unknown;
  };
  const combined = `${typeof e.message === 'string' ? e.message : String(err)} ${typeof e.detail === 'string' ? e.detail : ''} ${typeof e.rawErrorMessage === 'string' ? e.rawErrorMessage : ''} ${typeof e.rawError === 'string' ? e.rawError : ''}`;
  return /PROXY_GENERATION_DISABLED/i.test(combined);
}

function isVercelApiRoute404Error(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof StudioApiError && err.isVercelEndpointNotFound) {
    return true;
  }
  const e = err as {
    status?: number;
    message?: unknown;
    rawError?: unknown;
    rawErrorMessage?: unknown;
  };
  if (e.status !== 404) return false;
  const combined = `${typeof e.message === 'string' ? e.message : ''} ${typeof e.rawErrorMessage === 'string' ? e.rawErrorMessage : ''} ${typeof e.rawError === 'string' ? e.rawError : ''}`;
  return /The page could not be found|<!doctype html|<html|Cannot POST \/api\/|NOT_FOUND.*vercel/i.test(
    combined
  );
}

async function runAdaptivePersonalOrServer<T>(
  personalKey: string | null,
  callDirectClient: (apiKey: string, signal: AbortSignal) => Promise<T>,
  callServerProxy: (apiKey: string | null, signal: AbortSignal) => Promise<T>,
  operationLabel: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  modelAttempted?: string
): Promise<T> {
  if (externalSignal?.aborted) {
    throw createStudioAbortError();
  }

  if (!personalKey) {
    return withTimeout(
      (sig) => callServerProxy(null, sig),
      timeoutMs,
      externalSignal,
      operationLabel,
      modelAttempted
    );
  }

  if (isBrowserProxyGenerationBlocked) {
    try {
      return await withTimeout(
        (sig) => callServerProxy(personalKey, sig),
        timeoutMs,
        externalSignal,
        operationLabel,
        modelAttempted
      );
    } catch (proxyErr) {
      if (externalSignal?.aborted || isAbortError(proxyErr)) {
        throw proxyErr;
      }
      if (isVercelApiRoute404Error(proxyErr)) {
        isBrowserProxyGenerationBlocked = false;
        addDiagnosticLog({
          level: 'info',
          category: 'model',
          message: `Endpoint /api/* trả về 404 tĩnh (${operationLabel}) -> Chuyển về gọi trực tiếp SDK trình duyệt`,
        });
        return await withTimeout(
          (sig) => callDirectClient(personalKey, sig),
          timeoutMs,
          externalSignal,
          operationLabel,
          modelAttempted
        );
      }
      throw proxyErr;
    }
  }

  try {
    return await withTimeout(
      (sig) => callDirectClient(personalKey, sig),
      timeoutMs,
      externalSignal,
      operationLabel,
      modelAttempted
    );
  } catch (directErr) {
    if (externalSignal?.aborted || isAbortError(directErr)) {
      throw directErr;
    }
    if (isProxyGenerationDisabledError(directErr)) {
      isBrowserProxyGenerationBlocked = true;
      addDiagnosticLog({
        level: 'info',
        category: 'model',
        message: `Sandbox trình duyệt chặn gọi trực tiếp (PROXY_GENERATION_DISABLED) -> Tự động chuyển sang /api/* nội bộ kèm API Key cá nhân (${operationLabel})`,
      });
      try {
        return await withTimeout(
          (sig) => callServerProxy(personalKey, sig),
          timeoutMs,
          externalSignal,
          operationLabel,
          modelAttempted
        );
      } catch (proxyErr) {
        if (externalSignal?.aborted || isAbortError(proxyErr)) {
          throw proxyErr;
        }
        if (isVercelApiRoute404Error(proxyErr)) {
          isBrowserProxyGenerationBlocked = false;
          throw directErr;
        }
        throw proxyErr;
      }
    }
    throw directErr;
  }
}

function toStudioApiError(err: unknown, operation: string, modelAttempted?: string): StudioApiError {
  if (err instanceof StudioApiError) {
    if (!err.modelAttempted && modelAttempted) {
      err.modelAttempted = modelAttempted;
    }
    return err;
  }
  if (isClientGeminiEngineError(err)) {
    const combinedClient = `${err.message} ${err.detail} ${err.rawErrorMessage ?? ''} ${err.rawError ?? ''}`;
    const blockedFalseInvalid =
      err.status === 404 ||
      /PROXY_GENERATION_DISABLED|generateContent is not supported|not supported for generateContent|is not supported for this method/i.test(
        combinedClient
      );
    return new StudioApiError({
      message: err.message,
      status: err.status,
      detail: err.detail,
      rawError: err.rawError,
      rawErrorMessage: err.rawErrorMessage,
      isRateLimit: err.isRateLimit,
      isInvalidKey: blockedFalseInvalid ? false : err.isInvalidKey,
      isTransientOverload: err.isTransientOverload,
      isTtsEmptyAudio: err.isTtsEmptyAudio,
      isEmptyModelResponse: err.isEmptyModelResponse,
      retryAfterSec: err.retryAfterSec,
      modelAttempted: err.modelAttempted || modelAttempted,
      apiFinishReason: err.apiFinishReason,
      blockReason: err.blockReason,
      candidatesCount: err.candidatesCount,
      rawModelTextSnippet: err.rawModelTextSnippet,
      attempts: err.attempts,
    });
  }
  const fallbackRawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const status =
    typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : 500;
  const modelTag = modelAttempted ? ` - ${modelAttempted}` : '';
  const isUnsupportedEndpoint =
    status === 404 ||
    /PROXY_GENERATION_DISABLED|generateContent is not supported|not supported for generateContent|is not supported for this method/i.test(
      fallbackRawMsg
    );
  return new StudioApiError({
    message: fallbackRawMsg,
    status,
    rawError: sanitizeRawApiError(`[${status}${modelTag}] (${operation}) ${fallbackRawMsg}`),
    rawErrorMessage: sanitizeRawApiError(fallbackRawMsg),
    isRateLimit: status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(fallbackRawMsg),
    isInvalidKey:
      !isUnsupportedEndpoint &&
      (status === 401 ||
        status === 403 ||
        /API_KEY_INVALID|PERMISSION_DENIED/i.test(fallbackRawMsg)),
    isTransientOverload: isTransientUnavailableError(err),
    modelAttempted,
  });
}

function buildServerApiHeaders(
  customApiKey: string | null,
  extra?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {
    'x-strict-model': '1',
    'x-client-managed-overload': '1',
    ...(extra ?? {}),
  };
  const trimmedKey = customApiKey?.trim();
  if (trimmedKey) {
    headers['x-gemini-api-key'] = trimmedKey;
  }
  return headers;
}

let activeZeroConfigJobId: string | null = null;

export function setActiveZeroConfigJobId(jobId: string | null): void {
  activeZeroConfigJobId = jobId && jobId.trim() ? jobId.trim().slice(0, 80) : null;
}

export function getActiveZeroConfigJobId(): string | null {
  return activeZeroConfigJobId;
}

export async function fetchZeroConfigStatus(): Promise<ZeroConfigTrialStatus | null> {
  try {
    const headers = await buildAuthenticatedServerApiHeaders(null, {
      Accept: 'application/json',
    });
    const res = await fetch('/api/zero-config-status', {
      method: 'GET',
      headers,
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as
      | (ZeroConfigTrialStatus & { ok?: boolean })
      | null;
    if (!data || typeof data.enabled !== 'boolean') return null;
    const limit = typeof data.limit === 'number' ? data.limit : 5;
    const used = typeof data.used === 'number' ? data.used : 0;
    const remaining =
      typeof data.remaining === 'number' ? data.remaining : Math.max(0, limit - used);
    const rawPoolSource = data.poolSource as string | undefined;
    const poolSource: ZeroConfigTrialStatus['poolSource'] =
      rawPoolSource === 'system_pool' ||
      rawPoolSource === 'admin_vault' ||
      rawPoolSource === 'env_fallback'
        ? rawPoolSource
        : rawPoolSource === 'env'
          ? 'env_fallback'
          : 'none';
    const rawGuideUrl = typeof data.guideVideoUrl === 'string' ? data.guideVideoUrl.trim() : '';
    const guideVideoUrl =
      rawGuideUrl && /^https?:\/\//i.test(rawGuideUrl) && rawGuideUrl.length <= 500
        ? rawGuideUrl
        : null;
    return {
      enabled: data.enabled,
      requiresByok: Boolean(data.requiresByok),
      guideVideoUrl,
      limit,
      maxDurationSec: typeof data.maxDurationSec === 'number' ? data.maxDurationSec : 0,
      used,
      remaining,
      exhausted: Boolean(data.exhausted),
      exempt: Boolean(data.exempt),
      dailyUsed: typeof data.dailyUsed === 'number' ? data.dailyUsed : used,
      dailyLimit: typeof data.dailyLimit === 'number' ? data.dailyLimit : limit,
      demucsUsedToday:
        typeof data.demucsUsedToday === 'number' ? Math.max(0, data.demucsUsedToday) : 0,
      demucsDailyLimit:
        typeof data.demucsDailyLimit === 'number' ? Math.max(0, data.demucsDailyLimit) : 0,
      poolSource,
      poolKeyCount: typeof data.poolKeyCount === 'number' ? Math.max(0, data.poolKeyCount) : 0,
    };
  } catch {
    return null;
  }
}

async function buildAuthenticatedServerApiHeaders(
  customApiKey: string | null,
  extra?: Record<string, string>
): Promise<Record<string, string>> {
  const headers = buildServerApiHeaders(customApiKey, extra);
  if (!customApiKey?.trim() && activeZeroConfigJobId && !headers['x-zero-config-job-id']) {
    headers['x-zero-config-job-id'] = activeZeroConfigJobId;
  }
  try {
    const sessionToken = getStoredSessionToken()?.trim();
    if (sessionToken && !headers['x-session-token']) {
      headers['x-session-token'] = sessionToken;
    }
  } catch {
    // Ignore storage lookup errors
  }
  try {
    const supabase = getSupabaseClient();
    if (supabase) {
      const { data } = await supabase.auth.getSession();
      const accessToken = data?.session?.access_token?.trim();
      if (accessToken) {
        headers.Authorization = `Bearer ${accessToken}`;
      }
    } else {
      headers['x-local-demo-user'] = '1';
    }
  } catch {
    // Proceed without mutating auth header so server enforces 401 cleanly
  }
  return headers;
}

async function parseServerApiError(
  res: Response,
  endpoint: string,
  fallbackModel?: string
): Promise<StudioApiError> {
  const status = res.status || 500;
  let body: Record<string, unknown> | null = null;
  let rawText = '';
  try {
    rawText = await res.text();
    if (rawText.trim()) {
      body = JSON.parse(rawText) as Record<string, unknown>;
    }
  } catch {
    body = null;
  }

  const message =
    (typeof body?.error === 'string' && body.error.trim()) ||
    (typeof body?.message === 'string' && body.message.trim()) ||
    `Lỗi kết nối máy chủ (${status}) tại ${endpoint}.`;
  const detail = typeof body?.detail === 'string' ? body.detail : '';
  const modelAttempted =
    (typeof body?.modelAttempted === 'string' && body.modelAttempted.trim()) || fallbackModel;
  const rawError =
    typeof body?.rawError === 'string' && body.rawError.trim()
      ? body.rawError
      : sanitizeRawApiError(
          `[HTTP ${status}${modelAttempted ? ` - ${modelAttempted}` : ''}] (${endpoint}) ${rawText || message}`
        );
  const rawErrorMessage =
    typeof body?.rawErrorMessage === 'string' && body.rawErrorMessage.trim()
      ? body.rawErrorMessage
      : detail || message;
  const isVercelEndpointNotFound =
    status === 404 &&
    (body === null ||
      /The page could not be found|<!doctype html|<html|Cannot POST \/api\/|NOT_FOUND.*vercel/i.test(
        rawText
      ));
  const isUnsupportedEndpoint =
    status === 404 ||
    /PROXY_GENERATION_DISABLED|generateContent is not supported|not supported for generateContent|is not supported for this method/i.test(
      `${message} ${rawErrorMessage} ${rawError}`
    );
  const isRateLimit =
    Boolean(body?.isRateLimit) ||
    status === 429 ||
    /429|RESOURCE_EXHAUSTED|quota/i.test(`${message} ${rawError}`);
  const errorCode = typeof body?.code === 'string' && body.code.trim() ? body.code.trim() : undefined;
  const isZeroConfigError =
    errorCode === 'ZERO_CONFIG_TRIAL_EXHAUSTED' ||
    errorCode === 'ZERO_CONFIG_DURATION_EXCEEDED' ||
    errorCode === 'ZERO_CONFIG_DISABLED' ||
    errorCode === 'PAID_USER_BYOK_REQUIRED';
  const isServerSessionAuthError =
    isZeroConfigError ||
    errorCode === 'UNAUTHORIZED' ||
    errorCode === 'SESSION_REPLACED' ||
    errorCode === 'ACCOUNT_LOCKED' ||
    errorCode === 'EMAIL_NOT_CONFIRMED' ||
    errorCode === 'PLAN_EXPIRED' ||
    errorCode === 'AUTH_NOT_CONFIGURED';
  const isInvalidKey =
    !isUnsupportedEndpoint &&
    !isServerSessionAuthError &&
    (Boolean(body?.isInvalidKey) ||
      status === 401 ||
      (status === 400 && /API_KEY_INVALID|API key not valid/i.test(`${message} ${rawError}`)));
  const isTransientOverload =
    !isZeroConfigError &&
    (Boolean(body?.isTransientOverload) ||
      status === 503 ||
      status === 500 ||
      status === 504);

  return new StudioApiError({
    message,
    status,
    code: errorCode,
    trialUsed: typeof body?.trialUsed === 'number' ? body.trialUsed : undefined,
    trialLimit: typeof body?.trialLimit === 'number' ? body.trialLimit : undefined,
    maxDurationSec: typeof body?.maxDurationSec === 'number' ? body.maxDurationSec : undefined,
    detail,
    rawError,
    rawErrorMessage,
    isRateLimit: isZeroConfigError ? false : isRateLimit,
    isInvalidKey,
    isTransientOverload,
    isTtsEmptyAudio:
      Boolean(body?.isTtsEmptyAudio) ||
      (endpoint.includes('/api/tts/') &&
        status === 502 &&
        /không trả về dữ liệu âm thanh|finishReason:\s*OTHER/i.test(`${message} ${rawError}`)),
    isEmptyModelResponse: Boolean(body?.isEmptyModelResponse),
    isVercelEndpointNotFound,
    retryAfterSec: typeof body?.retryAfterSec === 'number' ? body.retryAfterSec : undefined,
    modelAttempted,
    apiFinishReason:
      typeof body?.apiFinishReason === 'string' || body?.apiFinishReason === null
        ? (body.apiFinishReason as string | null)
        : undefined,
    blockReason:
      typeof body?.blockReason === 'string' || body?.blockReason === null
        ? (body.blockReason as string | null)
        : undefined,
    candidatesCount:
      typeof body?.candidatesCount === 'number' || body?.candidatesCount === null
        ? (body.candidatesCount as number | null)
        : undefined,
    rawModelTextSnippet:
      typeof body?.rawModelTextSnippet === 'string' ? body.rawModelTextSnippet : undefined,
    attempts: Array.isArray(body?.attempts)
      ? (body.attempts as MediaAnalysisAttemptDiagnostic[])
      : undefined,
    poolDiag: parsePoolExecutionDiagnostics(body?.poolDiag),
  });
}

async function postServerJson<T>(
  endpoint: string,
  payload: Record<string, unknown>,
  customApiKey: string | null,
  fallbackModel?: string,
  signal?: AbortSignal
): Promise<T> {
  const requestBody = JSON.stringify(payload);
  if (new TextEncoder().encode(requestBody).byteLength > 4.2 * 1024 * 1024) {
    throw new StudioApiError({ status: 413, code: 'MEDIA_PAYLOAD_TOO_LARGE', message: 'Dữ liệu vượt 4.2 MB. Hãy chia âm thanh thành đoạn nhỏ hơn hoặc sử dụng đường dẫn lưu trữ bảo mật.' });
  }
  const headers = await buildAuthenticatedServerApiHeaders(customApiKey, {
    'Content-Type': 'application/json',
  });
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: requestBody,
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw await parseServerApiError(res, endpoint, fallbackModel);
  }
  return (await res.json()) as T;
}

export interface GeminiBudgetStatus {
  managed: boolean;
  source: 'unknown' | 'app_budget_estimate';
  models?: Array<{model:string;rpd:number;rpm:number;remainingDay:number;remainingMinute:number}>;
  matchingKeySha256?: string[];
  selectionRequired?: boolean;
  ops?: {blocked:boolean;analysisAttempts:number;ttsAttempts:number;userAnalysisAttempts:number;userTtsAttempts:number;userAnalysisLimit:number;userTtsLimit:number};
}
export async function geminiKeyFingerprint(key: string): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('Trình duyệt không hỗ trợ mã nhận diện khóa.');
  const digest=await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(key.trim()));
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
async function readManagedGeminiBudget(key:string,signal?:AbortSignal,candidateHashes?:string[]):Promise<{keySha256:string;status:GeminiBudgetStatus}> {
  const keySha256=await geminiKeyFingerprint(key);
  const status=await withTimeout(
    sig=>postServerJson<GeminiBudgetStatus>('/api/ai?op=free-provider',{task:'gemini-quota-status',keySha256,candidateHashes},null,undefined,sig),
    TIMEOUT_LIST_TEST_MS,signal,'Gemini quota status'
  );
  if(typeof status?.managed!=='boolean'||(status.managed&&(!Array.isArray(status.models)||status.models.length===0))) {
    throw new StudioApiError({status:503,code:'GEMINI_BUDGET_UNAVAILABLE',message:'Không xác nhận được dữ liệu ngân sách Gemini.'});
  }
  return {keySha256,status};
}
export const STRICT_MANAGED_PROJECT_STORAGE_KEY = 'khmer_studio_strict_managed_project_v2';
let strictManagedProjectLockOverride: boolean | null = null;

/**
 * When `false` (default): if the server has `GEMINI_FREE_QUOTA_CONFIRMED=1` for 1 registered project,
 * that project's budget is still tracked when active, BUT:
 * - Unregistered personal BYOK keys run freely (never blocked with 403 for other customers/projects).
 * - When the registered project exhausts TTS/analysis RPD, the app automatically rotates to other ready
 *   personal keys in the user's Vault instead of pausing Batch or throwing an app-side 429.
 * When `true`: strictly locks execution to the single registered managed project.
 */
export function getStrictManagedProjectLock(): boolean {
  if (strictManagedProjectLockOverride !== null) {
    return strictManagedProjectLockOverride;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(STRICT_MANAGED_PROJECT_STORAGE_KEY) === '1';
    }
  } catch {
    // Ignore restricted storage errors
  }
  return false;
}

export function setStrictManagedProjectLock(enabled: boolean): void {
  strictManagedProjectLockOverride = Boolean(enabled);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STRICT_MANAGED_PROJECT_STORAGE_KEY, enabled ? '1' : '0');
    }
  } catch {
    // Ignore restricted storage errors
  }
}

export function resetStrictManagedProjectLockForTesting(): void {
  strictManagedProjectLockOverride = null;
}

// Use a registry lookup (not provider generation) for initial selection only.
async function selectInitialManagedKey(state:ApiKeyState,ctx:ApiKeyExecutionContext,signal?:AbortSignal):Promise<ApiKeyState> {
  if(state.keys.some(k=>k.id===state.activeKeyId&&Boolean(k.key?.trim())))return state;
  const strictLock = getStrictManagedProjectLock();
  const candidates=state.keys.filter(k=>Boolean(k.key?.trim())).slice(0,100);
  if(!candidates.length) {
    if (!strictLock) return state;
    throw new StudioApiError({status:403,code:'GEMINI_BUDGET_UNKNOWN_PROJECT',message:'Chưa có key cá nhân thuộc project đã đăng ký.'});
  }
  const hashes=await Promise.all(candidates.map(k=>geminiKeyFingerprint(k.key)));
  let status: GeminiBudgetStatus;
  try {
    status=await withTimeout(sig=>postServerJson<GeminiBudgetStatus>('/api/ai?op=free-provider',{task:'gemini-quota-status',candidateHashes:hashes},null,undefined,sig),TIMEOUT_LIST_TEST_MS,signal,'Gemini project selection');
  } catch (err) {
    if (!strictLock) return state;
    throw err;
  }
  ctx.onGeminiBudgetStatus?.(status);
  if(!status?.managed) {
    if (!strictLock) return state;
    throw new StudioApiError({status:403,code:'GEMINI_BUDGET_UNKNOWN_PROJECT',message:status?.selectionRequired?'Có nhiều project đã đăng ký; chọn một project trước khi chạy.':'Không có key thuộc project đã đăng ký ngân sách.'});
  }
  const matching=new Set(status.matchingKeySha256??[]);
  const sameProject=candidates.filter((k,i)=>matching.has(hashes[i]));
  const now=ctx.now?.()??Date.now();
  if(status.ops?.blocked||sameProject.some(k=>isKeyProjectQuotaBlocked(k.id))) {
    if (!strictLock) {
      if (state.autoRotateOn429) {
        const outsideReady = candidates.find(
          (k, i) => !matching.has(hashes[i]) && resolvePoolStatus(k.status, k.cooldownUntil, now) === 'ready' && !isKeyProjectQuotaBlocked(k.id)
        );
        if (outsideReady) {
          ctx.onRotateKey?.({fromKeyId:state.activeKeyId,fromLabel:'Key mặc định hệ thống',toKeyId:outsideReady.id,toLabel:outsideReady.label,reason:'skip_unavailable'});
          return {...state,activeKeyId:outsideReady.id};
        }
      }
      return state;
    }
    throw new StudioApiError({status:429,isRateLimit:true,code:'GEMINI_PROJECT_SHARED_BLOCK',message:'Project Gemini đang bị cách ly; không tự chuyển project.'});
  }
  const key=sameProject.find(k=>resolvePoolStatus(k.status,k.cooldownUntil,now)==='ready');
  if(!key) {
    if (!strictLock) {
      if (state.autoRotateOn429) {
        const outsideReady = candidates.find(
          (k, i) => !matching.has(hashes[i]) && resolvePoolStatus(k.status, k.cooldownUntil, now) === 'ready' && !isKeyProjectQuotaBlocked(k.id)
        );
        if (outsideReady) {
          ctx.onRotateKey?.({fromKeyId:state.activeKeyId,fromLabel:'Key mặc định hệ thống',toKeyId:outsideReady.id,toLabel:outsideReady.label,reason:'skip_unavailable'});
          return {...state,activeKeyId:outsideReady.id};
        }
      }
      return state;
    }
    throw new StudioApiError({status:429,isRateLimit:true,code:'GEMINI_NO_READY_CREDENTIAL',message:'Project đã đăng ký chưa có key sẵn sàng.'});
  }
  ctx.onRotateKey?.({fromKeyId:state.activeKeyId,fromLabel:'Key mặc định hệ thống',toKeyId:key.id,toLabel:key.label,reason:'skip_unavailable'});
  return {...state,activeKeyId:key.id};
}

export async function refreshManagedGeminiBudget(key:string):Promise<GeminiBudgetStatus>{
  const {status}=await readManagedGeminiBudget(key);
  keyExecutionContext?.onGeminiBudgetStatus?.(status);return status;
}
export async function setManagedGeminiProjectBlock(key:string,blocked:boolean) {
  const keySha256=await geminiKeyFingerprint(key);
  return withTimeout(sig=>postServerJson<{blocked:boolean}>('/api/ai?op=free-provider',{task:'gemini-ops-block',keySha256,blocked},null,undefined,sig),TIMEOUT_LIST_TEST_MS,undefined,'Gemini project block');
}

export function getManagedVideoPreflightFailure(status:GeminiBudgetStatus):string|undefined {
  if(!status.managed) return 'Project chưa được đăng ký ngân sách.';
  if(status.ops?.blocked) return 'Project đang bị quản trị viên cách ly trên toàn hệ thống.';
  if(status.ops&&(status.ops.userAnalysisAttempts>=status.ops.userAnalysisLimit||status.ops.userTtsAttempts>=status.ops.userTtsLimit)) return 'Tài khoản đã chạm ngân sách API riêng trong ngày.';
  const models=status.models??[];
  const ready=(kind:'analysis'|'tts')=>models.some(m=>(m.model.includes('tts')===(kind==='tts'))&&m.rpm>0&&m.rpd>0&&m.remainingDay>0&&m.remainingMinute>0);
  if(!ready('analysis')||!ready('tts')) return 'Project chưa đủ ngân sách phân tích/dịch hoặc tạo giọng để bắt đầu video; giữ nguyên hàng đợi.';
  return undefined;
}

type OperationalJobResult={allowed:boolean;reason?:string;position?:number;retryAfterSec?:number};
async function managedJobSlot(hash:string,jobId:string,action:'acquire'|'release'):Promise<OperationalJobResult>{
  return withTimeout(sig=>postServerJson<OperationalJobResult>('/api/ai?op=free-provider',{task:'gemini-ops-job',keySha256:hash,jobId,action},null,undefined,sig),TIMEOUT_LIST_TEST_MS,undefined,'Gemini job slot');
}

// No media is sent to Supabase. The existing local file queue stays intact while waiting for a shared slot.
// The admission check is an estimate, not a reservation for all requests in a video.
export async function beginGeminiManagedVideoJob(jobId:string,isCanceled:()=>boolean=()=>false):Promise<{pauseReason?:string;release?:()=>Promise<void>}> {
  const ctx=keyExecutionContext;
  if(!freeAiProviders.geminiManagedQuota||!ctx?.canUseServerFreeAi?.()) return {};
  const strictLock = getStrictManagedProjectLock();
  try{
    const state=await selectInitialManagedKey(ctx.getKeyState(),ctx);
    const nowMs = ctx.now?.() ?? Date.now();
    const allPersonal = state.keys.filter((k) => Boolean(k.key?.trim())).slice(0, 100);
    const readyPersonal = allPersonal.filter(
      (k) => resolvePoolStatus(k.status, k.cooldownUntil, nowMs) === 'ready' && !isKeyProjectQuotaBlocked(k.id)
    );
    const key=state.keys.find(k=>k.id===state.activeKeyId);
    if(!key||isKeyProjectQuotaBlocked(key.id)) {
      if (!strictLock) {
        if (state.autoRotateOn429 && readyPersonal.length > 0) {
          const nextReady = readyPersonal[0];
          ctx.onRotateKey?.({
            fromKeyId: state.activeKeyId,
            fromLabel: key?.label || 'Key hiện tại',
            toKeyId: nextReady.id,
            toLabel: nextReady.label,
            reason: 'skip_unavailable',
          });
        }
        return {};
      }
      return {pauseReason:'Chọn một key thuộc project hợp lệ, không bị cách ly.'};
    }
    const hashes = await Promise.all(allPersonal.map((k) => geminiKeyFingerprint(k.key)));
    const {keySha256,status}=await readManagedGeminiBudget(key.key, undefined, hashes);
    ctx.onGeminiBudgetStatus?.(status);
    // Unregistered personal BYOK key -> run directly via user's own BYOK pool unless strict single-project lock is enabled
    if (!status.managed) {
      return strictLock ? { pauseReason: 'Project chưa được đăng ký ngân sách.' } : {};
    }
    const reason=getManagedVideoPreflightFailure(status);
    if(reason) {
      if (!strictLock) {
        if (state.autoRotateOn429) {
          const sameProjectHashes = new Set([keySha256, ...(status.matchingKeySha256 ?? [])]);
          const outsideReady = allPersonal.find(
            (k, idx) =>
              !sameProjectHashes.has(hashes[idx]) &&
              resolvePoolStatus(k.status, k.cooldownUntil, nowMs) === 'ready' &&
              !isKeyProjectQuotaBlocked(k.id)
          );
          if (outsideReady) {
            addDiagnosticLog({
              level: 'info',
              category: 'rotation',
              message: `Project ngân sách đã hết lượt (${reason}) → tự động chuyển Batch sang ${outsideReady.label} trong Kho Key cá nhân`,
            });
            ctx.onRotateKey?.({
              fromKeyId: key.id,
              fromLabel: key.label,
              toKeyId: outsideReady.id,
              toLabel: outsideReady.label,
              reason: 'rate_limit',
            });
            return {};
          }
        }
        // In default flexible mode, NEVER halt Batch based on an app-side budget estimate
        // (other TTS models like gemini-2.5-flash-preview-tts, Groq/Azure offload, or real Google quota may still succeed).
        addDiagnosticLog({
          level: 'info',
          category: 'rotation',
          message: `Bỏ qua chốt chặn ước tính ngân sách app (${reason}) → chạy Batch trực tiếp theo quota thật của Google`,
        });
        return {};
      }
      return {pauseReason:reason};
    }
    if(!freeAiProviders.geminiOpsEnabled)return {};
    let slot=await managedJobSlot(keySha256,jobId,'acquire');
    // FIFO waiting ticket is preserved between bounded checks; no video/provider request runs while waiting.
    for(let n=0;n<3&&!slot.allowed&&slot.reason==='waiting'&&!isCanceled();n++){
      await defaultSleep(10000);
      if(isCanceled())break;
      slot=await managedJobSlot(keySha256,jobId,'acquire');
    }
    if(!slot.allowed||isCanceled()){
      await managedJobSlot(keySha256,jobId,'release').catch(()=>undefined);
      if (isCanceled()) {
        return { pauseReason: 'Hàng đợi đã dừng.' };
      }
      if (!strictLock) {
        if (state.autoRotateOn429) {
          const sameProjectHashes = new Set([keySha256, ...(status.matchingKeySha256 ?? [])]);
          const outsideReady = allPersonal.find(
            (k, idx) =>
              !sameProjectHashes.has(hashes[idx]) &&
              resolvePoolStatus(k.status, k.cooldownUntil, nowMs) === 'ready' &&
              !isKeyProjectQuotaBlocked(k.id)
          );
          if (outsideReady) {
            ctx.onRotateKey?.({
              fromKeyId: key.id,
              fromLabel: key.label,
              toKeyId: outsideReady.id,
              toLabel: outsideReady.label,
              reason: 'rate_limit',
            });
          }
        }
        return {};
      }
      return {pauseReason:slot.reason==='project_blocked'?'Project bị cách ly trên toàn hệ thống.':`Hàng đợi dùng chung đang bận (vị trí ${slot.position??1}). Video vẫn chờ xử lý.`};
    }
    let stopped=false;
    const timer=setInterval(()=>{if(!stopped)void managedJobSlot(keySha256,jobId,'acquire').catch(()=>undefined);},45000);
    return {release:async()=>{stopped=true;clearInterval(timer);await managedJobSlot(keySha256,jobId,'release').catch(()=>undefined);}};
  }catch(e){
    if (!strictLock) {
      return {};
    }
    return {pauseReason:e instanceof Error?e.message:'Không xác nhận được ngân sách; chưa gọi Gemini.'};
  }
}

async function reserveManagedGeminiBudget(keySha256:string,model:string,signal?:AbortSignal) {
  const data=await withTimeout(sig=>postServerJson<{allowed:boolean;remainingDay?:number}>('/api/ai?op=free-provider',{task:'gemini-reserve',keySha256,model},null,model,sig),
    TIMEOUT_LIST_TEST_MS,signal,'Gemini quota reservation');
  if(data?.allowed!==true) throw new StudioApiError({status:503,code:'GEMINI_BUDGET_UNAVAILABLE',message:'Không giữ được chỗ quota; chưa gọi Gemini.'});
  return data;
}

export interface AzureProviderQuotaBucket {
  monthlyUsed: number;
  monthlyLimit: number;
  monthlyRemaining: number;
  userDailyUsed: number;
  userDailyLimit: number;
  userDailyRemaining: number;
  rpmUsed: number;
  rpmLimit: number;
}

export interface FreeAiQuotaStatus {
  configured: boolean;
  azureTranslate?: AzureProviderQuotaBucket;
  azureSpeech?: AzureProviderQuotaBucket;
}

export async function fetchFreeAiQuotaStatus(signal?: AbortSignal): Promise<FreeAiQuotaStatus> {
  if (!freeAiProviders.azureTranslate && !freeAiProviders.azureSpeech) {
    return { configured: false };
  }
  try {
    const res = await withTimeout(
      (sig) =>
        postServerJson<FreeAiQuotaStatus>(
          '/api/ai?op=free-provider',
          { task: 'free-provider-budget-status' },
          null,
          undefined,
          sig
        ),
      TIMEOUT_LIST_TEST_MS,
      signal,
      'Azure F0 quota status'
    );
    return res && typeof res.configured === 'boolean' ? res : { configured: false };
  } catch {
    return { configured: false };
  }
}

export const PREFER_GROQ_LLM_OFFLOAD_STORAGE_KEY = 'khmer_studio_prefer_groq_llm_v1';
let preferGroqLlmOffloadOverride: boolean | null = null;

export function getPreferGroqLlmOffload(): boolean {
  if (preferGroqLlmOffloadOverride !== null) {
    return preferGroqLlmOffloadOverride;
  }
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      return window.localStorage.getItem(PREFER_GROQ_LLM_OFFLOAD_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }
  return false;
}

export function setPreferGroqLlmOffload(enabled: boolean): void {
  preferGroqLlmOffloadOverride = Boolean(enabled);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(PREFER_GROQ_LLM_OFFLOAD_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }
}

export function resetPreferGroqLlmOffloadForTesting(): void {
  preferGroqLlmOffloadOverride = null;
}

function canTryGroqLlmOffloadForError(error: unknown): boolean {
  return (
    error instanceof StudioApiError &&
    !isAbortError(error) &&
    !isZeroConfigTerminalError(error) &&
    !error.isInvalidKey &&
    (error.status === 429 || error.isRateLimit || error.isTransientOverload || error.isTimeout)
  );
}

/**
 * Optional Groq LLM offload using the user's personal Groq API Key pool (1–5 `gsk_...` keys).
 * - Automatically rotates across non-cooling Groq keys on HTTP 429 / auth / transient errors.
 * - When `preferGroqLlmOffload` is ON: runs Groq LLM first (0 Gemini RPD!) and falls back to Gemini on error.
 * - When OFF (default): runs Gemini first, and automatically rescues with Groq LLM if Gemini hits 429/overload/timeout.
 */
async function runWithOptionalGroqLlmOffload<T>(
  taskLabel: 'translate-script' | 'translate-transcript' | 'auto-cast',
  runGroq: (groqKey: string) => Promise<T>,
  runGemini: () => Promise<T>,
  signal?: AbortSignal,
  allowProactiveOffload = true
): Promise<T> {
  const keyState = keyExecutionContext?.getKeyState?.();
  const validGroqKeys = getReadyOrderedGroqKeys(
    getOrderedGroqApiKeys(keyState).filter((k) => /^gsk_\S{16,}$/.test(k))
  );
  if (validGroqKeys.length === 0) {
    return runGemini();
  }
  if (signal?.aborted) throw createStudioAbortError();

  const tryGroqPool = async (): Promise<T> => {
    let lastGroqErr: unknown = null;
    for (const groqKey of validGroqKeys) {
      if (signal?.aborted) throw createStudioAbortError();
      try {
        return await runGroq(groqKey);
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('HTTP 429')) {
          markGroqKeyCooldown(groqKey);
        }
        lastGroqErr = err;
      }
    }
    throw lastGroqErr ?? new Error('Groq LLM pool exhausted');
  };

  if (allowProactiveOffload && getPreferGroqLlmOffload()) {
    try {
      const result = await tryGroqPool();
      addDiagnosticLog({
        level: 'info',
        category: 'rotation',
        message: `Đã xử lý giảm tải qua Groq LLM (${taskLabel}) — tiết kiệm 1 lượt Gemini RPD`,
      });
      return result;
    } catch (groqErr) {
      if (signal?.aborted || isAbortError(groqErr)) throw groqErr;
      addDiagnosticLog({
        level: 'warn',
        category: 'rotation',
        message: `Groq LLM tạm không khả dụng (${taskLabel}) -> chuyển tự động về Gemini`,
        detail: groqErr instanceof Error ? groqErr.message : String(groqErr),
      });
      return runGemini();
    }
  }

  try {
    return await runGemini();
  } catch (geminiErr) {
    if (signal?.aborted || !canTryGroqLlmOffloadForError(geminiErr)) {
      throw geminiErr;
    }
    addDiagnosticLog({
      level: 'info',
      category: 'rotation',
      message: `Gemini chạm giới hạn/quá tải (${taskLabel}) -> tự động cứu hộ bằng Groq LLM`,
    });
    try {
      return await tryGroqPool();
    } catch (groqErr) {
      if (signal?.aborted || isAbortError(groqErr)) throw groqErr;
      addDiagnosticLog({
        level: 'warn',
        category: 'rotation',
        message: `Cứu hộ Groq LLM thất bại (${taskLabel})`,
        detail: groqErr instanceof Error ? groqErr.message : String(groqErr),
      });
      throw geminiErr;
    }
  }
}

export const PREFER_PERSONAL_AZURE_TTS_STORAGE_KEY = 'khmer_studio_prefer_personal_azure_tts_v1';
let preferPersonalAzureTtsOverride: boolean | null = null;

export function getPreferPersonalAzureTts(): boolean {
  if (preferPersonalAzureTtsOverride !== null) {
    return preferPersonalAzureTtsOverride;
  }
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      return window.localStorage.getItem(PREFER_PERSONAL_AZURE_TTS_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }
  return false;
}

export function setPreferPersonalAzureTts(enabled: boolean): void {
  preferPersonalAzureTtsOverride = Boolean(enabled);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(PREFER_PERSONAL_AZURE_TTS_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }
}

export function resetPreferPersonalAzureTtsForTesting(): void {
  preferPersonalAzureTtsOverride = null;
}

/**
 * Optional personal Azure Speech F0 BYOK TTS offload (`https://<region>.tts.speech.microsoft.com`).
 * - When `preferPersonalAzureTts` is ON: runs personal Azure Speech first (0 Gemini TTS RPD!) and falls back to Gemini.
 * - When OFF (default): runs Gemini TTS first, and automatically rescues with personal Azure Speech BYOK on 429/overload/timeout
 *   before falling back to any shared server Azure F0 budget.
 */
async function runWithOptionalPersonalAzureTts(
  lines: Array<{ text: string; gender?: string }>,
  runGemini: () => Promise<TtsApiResponse>,
  signal?: AbortSignal
): Promise<TtsApiResponse> {
  const keyState = keyExecutionContext?.getKeyState?.();
  const azKey = sanitizeAzureSpeechKey(keyState?.azureSpeechKey);
  const azRegion = sanitizeAzureSpeechRegion(keyState?.azureSpeechRegion);
  if (!azKey || !azRegion) {
    return runGemini();
  }
  if (signal?.aborted) throw createStudioAbortError();

  const callPersonalAzure = async (): Promise<TtsApiResponse> => {
    const { synthesizeWithPersonalAzureSpeech } = await import('./azureSpeechClient');
    return synthesizeWithPersonalAzureSpeech({
      apiKey: azKey,
      region: azRegion,
      lines,
      signal,
    });
  };

  if (getPreferPersonalAzureTts()) {
    try {
      const res = await callPersonalAzure();
      addDiagnosticLog({
        level: 'info',
        category: 'rotation',
        message: `Đã tạo giọng giảm tải qua Azure Speech F0 cá nhân (${azRegion}) — tiết kiệm 1 lượt Gemini TTS`,
      });
      return res;
    } catch (azErr) {
      if (signal?.aborted || isAbortError(azErr)) throw azErr;
      addDiagnosticLog({
        level: 'warn',
        category: 'rotation',
        message: 'Azure Speech F0 cá nhân tạm không khả dụng -> chuyển tự động về Gemini TTS',
        detail: azErr instanceof Error ? azErr.message : String(azErr),
      });
      return runGemini();
    }
  }

  try {
    return await runGemini();
  } catch (geminiErr) {
    if (signal?.aborted || !canTryGroqLlmOffloadForError(geminiErr)) {
      throw geminiErr;
    }
    addDiagnosticLog({
      level: 'info',
      category: 'rotation',
      message: `Gemini TTS chạm giới hạn/quá tải -> tự động cứu hộ bằng Azure Speech F0 cá nhân (${azRegion})`,
    });
    try {
      return await callPersonalAzure();
    } catch (azErr) {
      if (signal?.aborted || isAbortError(azErr)) throw azErr;
      addDiagnosticLog({
        level: 'warn',
        category: 'rotation',
        message: 'Cứu hộ Azure Speech F0 cá nhân thất bại',
        detail: azErr instanceof Error ? azErr.message : String(azErr),
      });
      throw geminiErr;
    }
  }
}

function canTryAzureForError(error: unknown): boolean {
  return error instanceof StudioApiError && !isAbortError(error) &&
    !isZeroConfigTerminalError(error) && !error.isInvalidKey &&
    (error.status === 429 || error.isTransientOverload || error.isTimeout);
}

export async function runWithOptionalAzure<T>(
  task: 'translate-transcript' | 'tts-line' | 'tts-multispeaker',
  payload: Record<string, unknown>,
  runGemini: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const allowed = keyExecutionContext?.canUseServerFreeAi?.() === true && keyExecutionContext?.allowAzureFallback?.() !== false &&
    (task === 'translate-transcript' ? freeAiProviders.azureTranslate : freeAiProviders.azureSpeech);
  if (!allowed) return runGemini();
  const azureProviderId = task === 'translate-transcript' ? 'azureTranslate' : 'azureSpeech';
  const callAzure = async () => {
    try {
      const result = await withTimeout(
        (sig) => postServerJson<T>('/api/ai?op=free-provider', {task,...payload}, null, 'azure-f0', sig),
        40000, signal, 'Azure F0 fallback'
      );
      recordApiQuotaEvent({ provider: azureProviderId, outcome: 'ok' });
      return result;
    } catch (err) {
      if (!signal?.aborted && !isAbortError(err)) {
        const is429 = err instanceof StudioApiError && (err.status === 429 || err.isRateLimit);
        recordApiQuotaEvent({ provider: azureProviderId, outcome: is429 ? '429' : 'error' });
      }
      throw err;
    }
  };
  const firstAzure = task !== 'translate-transcript' && freeAiProviders.azureSpeechFirst;
  if (signal?.aborted) throw createStudioAbortError();
  if (firstAzure) {
    try { return await callAzure(); }
    catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      // No repeat Azure request after rejection; use the existing Gemini path once.
      addDiagnosticLog({level:'warn',category:'rotation',message:'Azure F0 không khả dụng; thử nguồn Gemini.'});
      return runGemini();
    }
  }
  try { return await runGemini(); }
  catch (originalError) {
    if (signal?.aborted || !canTryAzureForError(originalError)) throw originalError;
    addDiagnosticLog({level:'info',category:'rotation',message:'Gemini bị giới hạn hoặc quá tải; thử nguồn Azure F0 đã cấu hình.'});
    try { return await callAzure(); }
    catch (azureError) {
      if (signal?.aborted || isAbortError(azureError)) throw azureError;
      addDiagnosticLog({level:'warn',category:'rotation',message:'Azure F0 cũng không thể xử lý tác vụ.'});
      if (azureError instanceof StudioApiError && azureError.status === 429) throw azureError;
      throw originalError;
    }
  }
}

async function encodeProxyMediaBlob(blob: Blob): Promise<string> {
  if (blob.size > 2.6 * 1024 * 1024) {
    throw new StudioApiError({ status: 413, code: 'MEDIA_PAYLOAD_TOO_LARGE',
      message: 'Tệp quá lớn cho API Vercel. Hãy chia audio thành đoạn nhỏ hoặc dùng Files API với tài khoản cá nhân hợp lệ.' });
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let data = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    data += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(data);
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
          modelFailover.fallbackModel || PINNED_TTS_MODELS[0]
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
 * 2. Executes `apiTask(candidate, modelOverride)` via the server-side `/api/*` Gemini endpoints:
 *    - Attaches the user's personal API Key (`x-gemini-api-key`) when configured, or falls back to the server's `GEMINI_API_KEY`.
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
  const isPaidByokOnly = Boolean(ctx?.isPaidByokOnly?.());

  const sanitizeForPaidByok = (state: ApiKeyState): ApiKeyState => {
    if (!isPaidByokOnly) return state;
    const validPersonal = state.keys.filter((k) => Boolean(k.key?.trim()));
    const activeValid = validPersonal.some((k) => k.id === state.activeKeyId);
    return {
      ...state,
      keys: validPersonal,
      activeKeyId: activeValid ? state.activeKeyId : (validPersonal[0]?.id ?? SYSTEM_KEY_ID),
      systemKeyMeta: { status: 'invalid' },
    };
  };

  let workingState: ApiKeyState | null = ctx ? sanitizeForPaidByok(ctx.getKeyState()) : null;
  let currentCandidate: KeyCandidate;

  if (isPaidByokOnly && (!workingState || workingState.keys.length === 0)) {
    throw createPaidByokRequiredError();
  }

  if (workingState) {
    if (execOptions?.loadBalance === 'round_robin') {
      const nowInit = getNow();
      const readyPool = getReadyPoolCandidates(workingState, nowInit).filter(
        (c) => !(isPaidByokOnly && c.id === SYSTEM_KEY_ID)
      );
      if (workingState.autoRotateOn429 && readyPool.length > 1) {
        const rrIdx = roundRobinKeyCursor++;
        const safeStart = ((rrIdx % readyPool.length) + readyPool.length) % readyPool.length;
        const rotatedReady = [...readyPool.slice(safeStart), ...readyPool.slice(0, safeStart)];
        currentCandidate = rankCandidatesByLeastBusy(rotatedReady, nowInit)[0];
      } else {
        const rrIdx = roundRobinKeyCursor++;
        currentCandidate = pickRoundRobinKeyCandidate(workingState, rrIdx, nowInit);
      }
    } else {
      const initialPick = pickInitialKeyCandidate(workingState, getNow());
      currentCandidate = initialPick.candidate;
      if (initialPick.rotatedFrom && !(isPaidByokOnly && currentCandidate.id === SYSTEM_KEY_ID)) {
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
    if (isPaidByokOnly && currentCandidate.id === SYSTEM_KEY_ID) {
      const firstPersonal = workingState.keys[0];
      if (!firstPersonal) {
        throw createPaidByokRequiredError();
      }
      currentCandidate = {
        id: firstPersonal.id,
        label: firstPersonal.label,
        apiKey: firstPersonal.key,
        status: firstPersonal.status,
      };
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
  if (isPaidByokOnly) {
    triedIds.add(SYSTEM_KEY_ID);
  }
  const keyCap = workingState ? workingState.keys.length + 2 : 1;
  const modelCap = Math.max(1, modelQueue.length * 2 + 3);
  const maxAttempts = Math.min(
    120,
    Math.max(8, keyCap * 3),
    keyCap * modelCap + 4 + SYSTEM_TRIAL_MAX_SHORT_429_RETRIES
  );
  let systemTrial429Retries = 0;
  let systemTrialTotalWaitedSec = 0;
  let localSystemGateSatisfiedUntilMs = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (execOptions?.signal?.aborted) {
      throw createStudioAbortError();
    }
    const preLatestPoolState = ctx ? ctx.getKeyState() : workingState;
    if (
      currentCandidate.id === SYSTEM_KEY_ID &&
      (!preLatestPoolState || preLatestPoolState.keys.length === 0)
    ) {
      localSystemGateSatisfiedUntilMs = await waitForSharedSystemCooldownGate({
        getNow,
        sleepFn,
        signal: execOptions?.signal,
        kind: modelFailover?.kind ?? 'analysis',
        model: activeModel || 'Gemini',
        onTransientStatus: ctx?.onTransientStatus,
        localSatisfiedUntilMs: localSystemGateSatisfiedUntilMs,
      });
    }
    triedIds.add(currentCandidate.id);
    if (activeModel && !triedModels.includes(activeModel)) {
      triedModels.push(activeModel);
    }

    const leaseKeyId = currentCandidate.id;
    acquireKeyLease(leaseKeyId, getNow());
    try {
      const result = await apiTask(currentCandidate, activeModel, { pureTextOnly });
      ctx?.onMarkKeyStatus?.(currentCandidate.id, 'ready');
      return result;
    } catch (err) {
      // User cancellation (AbortError) MUST exit immediately with ZERO retries and ZERO key penalties!
      if (isAbortError(err) || execOptions?.signal?.aborted) {
        throw isAbortError(err) ? err : createStudioAbortError();
      }
      const nowMs = getNow();
      const apiErr = toStudioApiError(err, 'geminiApiTask', activeModel);
      if (isNonRetryablePolicyError(apiErr)) {
        throw apiErr;
      }

      // Tier 3 TTS Recovery: If Tier 1 & Tier 2 returned finishReason: "OTHER" / empty audio inlineData,
      // automatically switch to `gemini-2.5-pro-preview-tts` (pure Khmer text) and rotate to the next ready API key if available.
      if (modelFailover?.kind === 'tts' && apiErr.isTtsEmptyAudio) {
        const failedModel: string =
          apiErr.modelAttempted || activeModel || modelQueue[0] || 'gemini-2.5-flash-preview-tts';
        if (failedModel && !triedModels.includes(failedModel)) {
          triedModels.push(failedModel);
        }

        const tier3Candidates = [
          ...PINNED_TTS_MODELS,
          ...modelQueue,
          'gemini-2.5-pro-preview-tts',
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
          activeModel =
            PINNED_TTS_MODELS.find((m) => m !== failedModel) ||
            PINNED_TTS_MODELS[0];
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
        const latestPoolState = ctx ? sanitizeForPaidByok(ctx.getKeyState()) : workingState;
        const isSystemOnlyPool =
          !isPaidByokOnly &&
          currentCandidate.id === SYSTEM_KEY_ID &&
          latestPoolState.keys.length === 0;

        if (isSystemOnlyPool && isPureSystemPoolPerDayExhausted(apiErr)) {
          throw new StudioApiError({
            message: SYSTEM_TRIAL_DAILY_QUOTA_EXHAUSTED_MESSAGE,
            status: 429,
            detail: apiErr.detail || SYSTEM_TRIAL_DAILY_QUOTA_EXHAUSTED_MESSAGE,
            rawError: apiErr.rawError,
            isRateLimit: true,
            exhaustedPool: true,
            triedKeyCount: undefined,
            earliestRecoveryMs: undefined,
            modelAttempted: activeModel,
            poolDiag: apiErr.poolDiag,
          });
        }

        const isShortSystemTrial429 =
          isSystemOnlyPool &&
          (apiErr.retryAfterSec === undefined ||
            apiErr.retryAfterSec <= SYSTEM_TRIAL_SHORT_429_MAX_RETRY_AFTER_SEC);

        if (isShortSystemTrial429) {
          const nextAttemptNumber = systemTrial429Retries + 1;
          const waitPlan = computeProgressiveSystemTrialWait({
            retryAfterSec: apiErr.retryAfterSec,
            nextAttemptNumber,
            totalWaitedSec: systemTrialTotalWaitedSec,
          });
          if (waitPlan.canRetry) {
            systemTrial429Retries = nextAttemptNumber;
            systemTrialTotalWaitedSec += waitPlan.waitSec;
            const gateTargetMs = extendSystemKeyCooldownGate(waitPlan.waitSec * 1000, getNow());
            const taskKind = modelFailover?.kind ?? 'analysis';
            await runSystemTrialCountdownSleep({
              durationMs: waitPlan.waitSec * 1000,
              getNow,
              sleepFn,
              signal: execOptions?.signal,
              kind: taskKind,
              model: activeModel || 'Gemini',
              attemptNumber: systemTrial429Retries,
              maxAttempts: SYSTEM_TRIAL_MAX_SHORT_429_RETRIES,
              onTransientStatus: ctx?.onTransientStatus,
            });
            localSystemGateSatisfiedUntilMs = Math.max(
              localSystemGateSatisfiedUntilMs,
              gateTargetMs
            );
            continue;
          }

          extendSystemKeyCooldownGate(waitPlan.waitSec * 1000, getNow());
          throw new StudioApiError({
            message: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
            status: 429,
            detail: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
            rawError: apiErr.rawError,
            isRateLimit: true,
            retryAfterSec: waitPlan.waitSec,
            exhaustedPool: true,
            triedKeyCount: undefined,
            earliestRecoveryMs: undefined,
            modelAttempted: activeModel,
            poolDiag: apiErr.poolDiag,
          });
        }

        if (isSystemOnlyPool) {
          const waitSec = Math.max(
            SYSTEM_TRIAL_SHORT_429_MIN_WAIT_SEC,
            Math.ceil(apiErr.retryAfterSec ?? SYSTEM_TRIAL_SHORT_429_DEFAULT_WAIT_SEC)
          );
          extendSystemKeyCooldownGate(
            Math.min(SYSTEM_TRIAL_SHORT_429_MAX_WAIT_PER_ATTEMPT_SEC, waitSec) * 1000,
            getNow()
          );
          throw new StudioApiError({
            message: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
            status: 429,
            detail: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
            rawError: apiErr.rawError,
            isRateLimit: true,
            retryAfterSec: waitSec,
            exhaustedPool: true,
            triedKeyCount: undefined,
            earliestRecoveryMs: undefined,
            modelAttempted: activeModel,
            poolDiag: apiErr.poolDiag,
          });
        }

        const cooldownSec = classifyCooldownSeconds(`${apiErr.message} ${apiErr.detail} ${apiErr.rawError ?? ''}`, apiErr.retryAfterSec, getNow());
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
        const latestPoolState = ctx ? sanitizeForPaidByok(ctx.getKeyState()) : workingState;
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
    } finally {
      releaseKeyLease(leaseKeyId);
    }
  }

  throw new StudioApiError({
    message: 'Không có cặp API Key/model phù hợp trong phạm vi đã kiểm tra. Không thể xác nhận hạn mức ngày của các model chưa kiểm tra.',
    status: 429,
    isRateLimit: true,
    exhaustedPool: true,
    triedKeyCount: triedIds.size,
  });
}

function getCandidateEffectiveStatus(
  candidate: KeyCandidate,
  state: ApiKeyState | null,
  nowMs: number
): KeyPoolStatus {
  if (state) {
    if (candidate.id === SYSTEM_KEY_ID) {
      const sysMeta = state.systemKeyMeta;
      return resolvePoolStatus(
        sysMeta?.status ?? candidate.status,
        sysMeta?.cooldownUntil ?? candidate.cooldownUntil,
        nowMs
      );
    }
    const stored = state.keys.find((k) => k.id === candidate.id);
    if (stored) {
      return resolvePoolStatus(stored.status, stored.cooldownUntil, nowMs);
    }
  }
  return resolvePoolStatus(candidate.status, candidate.cooldownUntil, nowMs);
}

function buildOrderedPoolCandidates(
  state: ApiKeyState,
  options?: KeyFailoverExecutionOptions,
  nowMs: number = Date.now(),
  isPaidByokOnly: boolean = false
): KeyCandidate[] {
  const personalCandidates: KeyCandidate[] = state.keys
    .filter((k) => Boolean(k.key?.trim()))
    .map((k) => ({
      id: k.id,
      label: k.label,
      apiKey: k.key,
      status: k.status,
      cooldownUntil: k.cooldownUntil,
      lastError: k.lastError,
    }));

  const systemCandidate: KeyCandidate = {
    id: SYSTEM_KEY_ID,
    label: 'Key mặc định hệ thống',
    apiKey: null,
    status: state.systemKeyMeta?.status ?? 'ready',
    cooldownUntil: state.systemKeyMeta?.cooldownUntil,
    lastError: state.systemKeyMeta?.lastError,
  };

  let allCandidates: KeyCandidate[];
  if (isPaidByokOnly) {
    // Paid non-admin accounts MUST NEVER fall back to or rotate into System/Admin key pool
    allCandidates = [...personalCandidates];
  } else if (personalCandidates.length === 0) {
    allCandidates = [systemCandidate];
  } else if (serverHasSystemApiKey) {
    allCandidates = [...personalCandidates, systemCandidate];
  } else {
    allCandidates = [...personalCandidates];
  }

  if (allCandidates.length <= 1) {
    return allCandidates;
  }

  // Drop globally invalid keys unless every key in the pool is invalid
  const nonInvalidCandidates = allCandidates.filter(
    (c) => resolvePoolStatus(c.status, c.cooldownUntil, nowMs) !== 'invalid'
  );
  const eligibleCandidates =
    nonInvalidCandidates.length > 0 ? nonInvalidCandidates : allCandidates;

  if (!state.autoRotateOn429) {
    const active =
      eligibleCandidates.find((c) => c.id === state.activeKeyId) ??
      allCandidates.find((c) => c.id === state.activeKeyId) ??
      eligibleCandidates[0];
    return [active];
  }

  const readyCandidates: KeyCandidate[] = [];
  const coolingCandidates: KeyCandidate[] = [];
  const strictLock = getStrictManagedProjectLock();
  for (const c of eligibleCandidates) {
    const effective = resolvePoolStatus(c.status, c.cooldownUntil, nowMs);
    if (
      effective === 'cooldown' ||
      (!strictLock && Boolean(c.apiKey) && isKeyProjectQuotaBlocked(c.id))
    ) {
      coolingCandidates.push(c);
    } else {
      readyCandidates.push(c);
    }
  }

  // Order ready keys first (round-robin + least-busy OR starting from activeKeyId)
  let orderedReady = readyCandidates;
  if (readyCandidates.length > 1) {
    if (options?.loadBalance === 'round_robin') {
      const startIdx = roundRobinKeyCursor % readyCandidates.length;
      roundRobinKeyCursor = (roundRobinKeyCursor + 1) % 1_000_000;
      const rotated = [
        ...readyCandidates.slice(startIdx),
        ...readyCandidates.slice(0, startIdx),
      ];
      orderedReady = rankCandidatesByLeastBusy(rotated, nowMs);
    } else {
      const activeIdx = readyCandidates.findIndex((c) => c.id === state.activeKeyId);
      const startIdx = activeIdx >= 0 ? activeIdx : 0;
      orderedReady = [
        ...readyCandidates.slice(startIdx),
        ...readyCandidates.slice(0, startIdx),
      ];
    }
  }

  // Append cooling keys sorted ascending by cooldownUntil (soonest to recover first, project-blocked last)
  const orderedCooling =
    coolingCandidates.length > 1
      ? [...coolingCandidates].sort((a, b) => {
          const aBlocked = Boolean(a.apiKey) && isKeyProjectQuotaBlocked(a.id) ? 1 : 0;
          const bBlocked = Boolean(b.apiKey) && isKeyProjectQuotaBlocked(b.id) ? 1 : 0;
          if (aBlocked !== bBlocked) return aBlocked - bBlocked;
          return (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0);
        })
      : coolingCandidates;

  return [...orderedReady, ...orderedCooling];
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
  purpose?: ModelTaskPurpose;
  preferredModel?: string;
  excludeModels?: string[];
}

/**
 * Outer-Tier / Inner-Key Unified Automatic Failover Orchestrator:
 * - Outer loop: Unified Model Tiers (Flash-first for audio hearing/short video, Pro-first for Khmer translation & main TTS)
 * - Inner loop: ALL enabled API Keys (Key 1 -> Key 2 -> ... -> Key N, least-busy ranked when `round_robin`)
 * - Lazy per-key discovery: calls `models.list` ONLY for the key about to execute if not cached (24h TTL),
 *   skipping models absent from that specific key's discovered list without wasting 404 requests.
 * - Tracks 429 cooldowns & 404/403/400 model unavailability per composite `${keyId}::${model}`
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
  if(workingState&&ctx&&freeAiProviders.geminiManagedQuota&&ctx.canUseServerFreeAi?.()){
    workingState=await selectInitialManagedKey(workingState,ctx,options?.signal);
  }
  const isPaidByokOnly = Boolean(ctx?.isPaidByokOnly?.());

  const nowStart = getNow();
  let orderedCandidates: KeyCandidate[] = workingState
    ? buildOrderedPoolCandidates(workingState, options, nowStart, isPaidByokOnly)
    : isPaidByokOnly
      ? []
      : [{ id: SYSTEM_KEY_ID, label: 'Key mặc định hệ thống', apiKey: null, status: 'ready' }];

  if (isPaidByokOnly && !orderedCandidates.some((c) => Boolean(c.apiKey?.trim()))) {
    throw createPaidByokRequiredError();
  }

  if (
    serverHealthChecked &&
    !serverHasSystemApiKey &&
    orderedCandidates.every((c) => !c.apiKey?.trim())
  ) {
    throw new StudioApiError({
      message:
        'Chưa có API Key Gemini khả dụng. Vui lòng mở Kho API Key để thêm API Key cá nhân hoặc cấu hình GEMINI_API_KEY trên máy chủ.',
      status: 401,
      isInvalidKey: true,
    });
  }

  if (options?.signal?.aborted) {
    throw createStudioAbortError();
  }

  // Auto-discovery is metadata only and is scoped to the selected personal credential.
  // Never probe every key or confuse a models.list result with remaining RPD.
  const strictLock = getStrictManagedProjectLock();
  const activePersonal = workingState?.keys.find(k=>k.id===workingState?.activeKeyId && Boolean(k.key?.trim()));
  const explicitlySelected: KeyCandidate | undefined = activePersonal ? {
    id:activePersonal.id,label:activePersonal.label,apiKey:activePersonal.key,status:activePersonal.status,
    cooldownUntil:activePersonal.cooldownUntil,lastError:activePersonal.lastError,
  } : undefined;
  let selectedCandidate = explicitlySelected || orderedCandidates.find(c => Boolean(c.apiKey));
  const autoModel = !config.preferredModel || config.preferredModel === 'auto';
  // A project-wide block is terminal in strict mode; in flexible multi-key BYOK mode,
  // rotate away from blocked keys to remaining healthy personal keys.
  const projectBlockedError = (err?: StudioApiError) => new StudioApiError({
    status:429, isRateLimit:true,code:'GEMINI_PROJECT_QUOTA_ZERO',
    message:PROJECT_QUOTA_BLOCK_REASON,detail:PROJECT_QUOTA_BLOCK_REASON,
    rawError:err?.rawError || 'quota_limit_value: 0; '+PROJECT_QUOTA_BLOCK_REASON,
    rawErrorMessage:err?.rawErrorMessage,
    modelAttempted:err?.modelAttempted,
  });
  if (selectedCandidate && isKeyProjectQuotaBlocked(selectedCandidate.id)) {
    const nonBlockedCandidates = orderedCandidates.filter((c) => !isKeyProjectQuotaBlocked(c.id));
    if (strictLock || !workingState?.autoRotateOn429 || nonBlockedCandidates.length === 0) {
      throw projectBlockedError();
    }
    orderedCandidates = nonBlockedCandidates;
    selectedCandidate = orderedCandidates.find((c) => Boolean(c.apiKey)) || orderedCandidates[0];
  }
  const fullPoolCandidates = orderedCandidates;
  // Every credential in the selected authorized project uses the SAME central budget.
  // Compare fingerprints in a single status call, never probe unrelated projects for quota.
  let managedGemini: {keySha256:string;status:GeminiBudgetStatus} | undefined;
  const managedCandidateHashes = new Map<string,string>();
  let managedProjectCandidates:KeyCandidate[]=[];
  let managedOutsideCandidates:KeyCandidate[]=[];
  const prioritizeUnexhaustedModels = (
    plan: ModelTierGroup[],
    exhaustedModels?: Set<string>
  ): ModelTierGroup[] => {
    if (!exhaustedModels || exhaustedModels.size === 0) return plan;
    const flat = plan.flatMap((g) => g.models);
    const fresh = flat.filter((m) => !exhaustedModels.has(m));
    const deprioritized = flat.filter((m) => exhaustedModels.has(m));
    if (fresh.length === 0) return plan;
    return [...fresh, ...deprioritized].map((model) => ({
      tier: classifyModelTier(model),
      models: [model],
    }));
  };
  const fallbackToOutsidePersonalPool = (fallbackReason: string): boolean => {
    if (strictLock || !workingState?.autoRotateOn429 || managedOutsideCandidates.length === 0) {
      return false;
    }
    const nowFallback = getNow();
    const readyOutside = managedOutsideCandidates.filter(
      (c) =>
        getCandidateEffectiveStatus(c, workingState, nowFallback) === 'ready' &&
        !isKeyProjectQuotaBlocked(c.id)
    );
    if (readyOutside.length === 0) {
      return false;
    }
    const nextKey = readyOutside[0];
    managedGemini = undefined;
    managedProjectCandidates = [];
    orderedCandidates = managedOutsideCandidates;
    selectedCandidate = nextKey;
    if (workingState && workingState.activeKeyId !== nextKey.id) {
      const prevId = workingState.activeKeyId;
      const prevLabel =
        prevId === SYSTEM_KEY_ID
          ? 'Key mặc định hệ thống'
          : workingState.keys.find((k) => k.id === prevId)?.label ?? '';
      workingState = { ...workingState, activeKeyId: nextKey.id };
      ctx?.onRotateKey?.({
        fromKeyId: prevId,
        fromLabel: prevLabel,
        toKeyId: nextKey.id,
        toLabel: nextKey.label,
        reason: 'rate_limit',
      });
    }
    addDiagnosticLog({
      level: 'info',
      category: 'rotation',
      message: `Project ngân sách không khả dụng (${fallbackReason}) → tự động xoay sang ${nextKey.label} (${readyOutside.length} Key cá nhân sẵn sàng)`,
    });
    return true;
  };
  const releaseManagedAppBudgetGate = (fallbackReason: string): boolean => {
    if (strictLock) return false;
    if (fallbackToOutsidePersonalPool(fallbackReason)) {
      return true;
    }
    // Even if all remaining keys are in the registered project (or Admin system key is available),
    // never fail with a local app-side estimate when strict lock is off: try all non-blocked keys
    // and all models (including models not listed in the app budget JSON, e.g. gemini-2.5-flash-preview-tts)
    // directly against Google's real API.
    const nonBlockedPool = fullPoolCandidates.filter((c) => !c.apiKey || !isKeyProjectQuotaBlocked(c.id));
    if (nonBlockedPool.length === 0) {
      return false;
    }
    managedGemini = undefined;
    managedProjectCandidates = [];
    orderedCandidates = nonBlockedPool;
    selectedCandidate = orderedCandidates.find((c) => Boolean(c.apiKey)) || orderedCandidates[0];
    addDiagnosticLog({
      level: 'info',
      category: 'rotation',
      message: `Mở chốt ước tính ngân sách app (${fallbackReason}) → gọi trực tiếp Google trên toàn bộ ${orderedCandidates.length} Key & model khả dụng`,
    });
    return true;
  };
  if (freeAiProviders.geminiManagedQuota && ctx?.canUseServerFreeAi?.() && !explicitlySelected?.apiKey) {
    if (strictLock) {
      throw new StudioApiError({status:403,code:'GEMINI_BUDGET_UNKNOWN_PROJECT',
        message:'Chọn một key cá nhân thuộc project đã đăng ký trước khi chạy.',detail:'Không tự dùng kho hệ thống hoặc project khác khi đã bật ngân sách.'});
    }
  }
  if (freeAiProviders.geminiManagedQuota && ctx?.canUseServerFreeAi?.() && selectedCandidate?.apiKey) {
    const allPersonal:KeyCandidate[] = (workingState?.keys ?? []).filter(k=>Boolean(k.key?.trim())).map(k=>({
      id:k.id,label:k.label,apiKey:k.key,status:k.status,cooldownUntil:k.cooldownUntil,lastError:k.lastError,
    }));
    const candidates = [selectedCandidate, ...allPersonal.filter(c=>c.id!==selectedCandidate!.id)].slice(0,100);
    await Promise.all(candidates.map(async c=>managedCandidateHashes.set(c.id,await geminiKeyFingerprint(c.apiKey!))));
    try {
      managedGemini = await readManagedGeminiBudget(selectedCandidate.apiKey,options?.signal,[...managedCandidateHashes.values()]);
      ctx.onGeminiBudgetStatus?.(managedGemini.status);
    } catch (budgetErr) {
      if (strictLock || isAbortError(budgetErr) || options?.signal?.aborted) {
        throw budgetErr;
      }
      managedGemini = undefined;
    }
    if (managedGemini && !managedGemini.status.managed) {
      if (strictLock) {
        throw new StudioApiError({
          status:403,code:'GEMINI_BUDGET_UNKNOWN_PROJECT',message:'Project của key chưa được đăng ký ngân sách.',
          detail:'Chọn key thuộc project được quản trị viên xác minh. Không tự đổi sang project khác.',
        });
      }
      // Unregistered personal BYOK key -> execute normally using the user's own API key pool
      managedGemini = undefined;
    }
    if (managedGemini?.status.managed) {
      const eligibleHashes = new Set([managedGemini.keySha256,...(managedGemini.status.matchingKeySha256 ?? [])]);
      const sameProject = candidates.filter(c=>eligibleHashes.has(managedCandidateHashes.get(c.id)!));
      managedProjectCandidates = sameProject;
      managedOutsideCandidates = orderedCandidates.filter((c) => {
        if (c.id === SYSTEM_KEY_ID || !c.apiKey?.trim()) return false;
        const hash = managedCandidateHashes.get(c.id);
        if (hash && eligibleHashes.has(hash)) return false;
        const eff = getCandidateEffectiveStatus(c, workingState, nowStart);
        return eff !== 'invalid' && !isKeyProjectQuotaBlocked(c.id);
      });

      const userDailyExhausted = Boolean(
        managedGemini.status.ops &&
        (config.kind === 'tts'
          ? managedGemini.status.ops.userTtsAttempts >= managedGemini.status.ops.userTtsLimit
          : managedGemini.status.ops.userAnalysisAttempts >= managedGemini.status.ops.userAnalysisLimit)
      );

      if (managedGemini.status.ops?.blocked) {
        if (!releaseManagedAppBudgetGate('Project đang bị cách ly')) {
          throw new StudioApiError({
            status:429,isRateLimit:true,code:'GEMINI_PROJECT_SHARED_BLOCK',message:'Project Gemini đang bị cách ly trên toàn hệ thống.'});
        }
      } else if (userDailyExhausted) {
        if (!releaseManagedAppBudgetGate('Tài khoản chạm ngân sách dùng chung trong ngày')) {
          throw new StudioApiError({
            status:429,isRateLimit:true,code:'GEMINI_USER_DAILY_BUDGET',message:'Tài khoản đã chạm ngân sách API riêng trong ngày.'});
        }
      } else if (sameProject.some(c=>isKeyProjectQuotaBlocked(c.id))) {
        sameProject.forEach(c=>markKeyProjectQuotaBlocked(c.id,getNow()));
        if (!fallbackToOutsidePersonalPool('Project quota = 0')) {
          throw projectBlockedError();
        }
      } else {
        // Rotate between ready credentials of the same verified project first; if none are ready,
        // release the managed gate when flexible mode is active.
        let sameProjectReady = sameProject.filter(c=>getCandidateEffectiveStatus(c,workingState,nowStart)==='ready');
        if (!workingState?.autoRotateOn429) sameProjectReady=sameProjectReady.filter(c=>c.id===selectedCandidate!.id);
        if (!sameProjectReady.length) {
          if (!releaseManagedAppBudgetGate('Project chưa có key sẵn sàng')) {
            throw new StudioApiError({status:429,isRateLimit:true,code:'GEMINI_NO_READY_CREDENTIAL',
              message:'Project đã chọn chưa có key sẵn sàng. Tạm dừng thay vì thử các key đang lỗi hoặc đang nghỉ.'});
          }
        } else {
          orderedCandidates = sameProjectReady;
        }
      }
    }
  }

  if (ctx?.autoDiscoverModels && autoModel && selectedCandidate?.apiKey && !getCachedDiscoveredModelsForKey(selectedCandidate.id, nowStart) && nowStart >= nextAutomaticDiscoveryAtMs) {
    nextAutomaticDiscoveryAtMs = nowStart + 60_000;
    const raw = await discoverRawModelsForKey(selectedCandidate.apiKey, options?.signal);
    if (raw.length) setCachedDiscoveredModelsForKey(selectedCandidate.id, rankProPriorityAnalysisModels(raw), rankProPriorityTtsModels(raw), getNow());
  }
  const preferredForAuto = ctx?.autoDiscoverModels && autoModel && config.purpose === 'translate_khmer' && selectedCandidate
    ? [
      getVerifiedTranslationModel(selectedCandidate.id, getNow()),
      'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'
    ].find(model => {
      if (!model || !isKeyModelAvailable(selectedCandidate!.id, model, getNow())) return false;
      const discovered = getCachedDiscoveredModelsForKey(selectedCandidate!.id, getNow());
      return !discovered?.analysisModels.length || discovered.analysisModels.includes(model);
    }) : undefined;
  // Use the existing bounded plan; only add evidence-based preference.

  const verifiedPreferredTranslationModel = config.purpose === 'translate_khmer' && (!config.preferredModel || config.preferredModel === 'auto') && orderedCandidates.length === 1
    ? getVerifiedTranslationModel(orderedCandidates[0].id, nowStart)
    : undefined;
  const unfilteredTierPlan = buildTieredModelPlan(config.kind, {
    purpose: config.purpose,
    preferredModel: verifiedPreferredTranslationModel || preferredForAuto || config.preferredModel,
    excludeModels: config.excludeModels,
  });
  let tierPlan = unfilteredTierPlan;
  if (managedGemini?.status.managed) {
    const approved = new Map(managedGemini.status.models?.map(m=>[m.model,m]));
    const relevant = tierPlan.flatMap(g=>g.models).filter(m=>approved.has(m));
    const hasDayBudget = relevant.some(m=>(approved.get(m)?.remainingDay??0)>0);
    const usable = new Set(relevant.filter(m=>{
      const quota=approved.get(m)!;
      return quota.remainingDay>0&&quota.remainingMinute>0&&quota.rpd>0&&quota.rpm>0;
    }));
    const exhaustedBudgetModels = new Set(relevant.filter((m) => !usable.has(m)));
    tierPlan = tierPlan.map(g=>({...g,models:g.models.filter(m=>usable.has(m))})).filter(g=>g.models.length>0);
    if (autoModel) {
      const ranked = tierPlan.flatMap(g=>g.models).sort((a,b)=>
        (approved.get(b)?.remainingDay??0)-(approved.get(a)?.remainingDay??0));
      tierPlan=ranked.map(model=>({tier:classifyModelTier(model),models:[model]}));
    }
    if (!tierPlan.length) {
      const rotatedOutside = fallbackToOutsidePersonalPool(
        hasDayBudget ? 'Chạm RPM ngân sách' : 'Hết lượt RPD ngân sách'
      );
      if (rotatedOutside) {
        tierPlan = unfilteredTierPlan;
      } else if (releaseManagedAppBudgetGate(hasDayBudget ? 'Chạm RPM ngân sách' : 'Hết lượt RPD ngân sách')) {
        // Prioritize models NOT exhausted in the app budget (e.g. gemini-2.5-flash-preview-tts) FIRST!
        tierPlan = prioritizeUnexhaustedModels(unfilteredTierPlan, exhaustedBudgetModels);
      } else {
        throw new StudioApiError({
          status:429,isRateLimit:true,code:hasDayBudget?'GEMINI_BUDGET_RPM':'GEMINI_BUDGET_RPD',
          message:hasDayBudget?'Các model được cấp ngân sách đang chạm RPM.':'Không còn model phù hợp có ngân sách RPD trong cấu hình project.',
          detail:'Ngân sách do ứng dụng theo dõi, không phải số dư trực tiếp của Google. Kiểm tra Google AI Studio.',
          retryAfterSec:hasDayBudget?65:undefined,
        });
      }
    }
  }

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
  let lastRateLimitError: StudioApiError | null = null;
  let sawRateLimit = false;
  let sawTransientOverload = false;
  let sawInvalidKey = false;
  let sawModelUnavailable = false;
  let pureTextOnly = false;
  let lastTierName: ModelTier | null = null;
  const orchestratorStartedAt = getNow();
  // Managed single-project mode stays strictly bounded; multi-key BYOK pools (up to 100 keys)
  // rotate across ready keys with remaining quota before stepping down models.
  let isManagedSharedProject = Boolean(managedGemini?.status.managed);
  let maxRateLimitKeysPerModel = isManagedSharedProject
    ? Math.max(1, Math.min(orderedCandidates.length, 3))
    : Math.max(1, Math.min(orderedCandidates.length, 100));
  let maxTotalAttempts = isManagedSharedProject
    ? 8
    : Math.max(60, Math.min(orderedCandidates.length, 100) * 3);
  let totalAttempts = 0;
  let zeroQuotaTotalAttempts = 0;
  let sawNormalRateLimit = false;
  let didManagedRuntimeFallback = false;

  const allFlattenedPlannedModels = tierPlan.flatMap((g) => g.models);
  const timedOutModels = new Set<string>();

  const hasViableRemainingModelsAfter = (
    currentTierIdx: number,
    currentModelIdx: number
  ): boolean => {
    const remaining: string[] = [
      ...tierPlan[currentTierIdx].models.slice(currentModelIdx + 1),
      ...tierPlan.slice(currentTierIdx + 1).flatMap((g) => g.models),
    ];
    return remaining.some(
      (m) =>
        !isModelDeprioritizedForTimeoutSession(m) &&
        orderedCandidates.some((candidate) => isKeyModelAvailable(candidate.id, m, getNow()))
    );
  };

  let passive404Rescued = false;
  let waitCycle = 0;
  let startTierIdx = 0;
  let systemTrial429Retries = 0;

  executionLoop: while (true) {
    tierLoop: for (let tierIdx = startTierIdx; tierIdx < tierPlan.length; tierIdx++) {
      const tierGroup = tierPlan[tierIdx];
      let announcedDowngradeForThisTier = false;

      modelLoop: for (let modelIdx = 0; modelIdx < tierGroup.models.length; modelIdx++) {
      if (options?.signal?.aborted) {
        throw createStudioAbortError();
      }
      const candidateModel = tierGroup.models[modelIdx];

      // Never infer a model-wide quota restriction from errors on unrelated keys.
      // Individual unavailable pairs are still skipped below and retry budgets remain bounded.

      // RAM session fast-skip for models that already timed out earlier in this session
      if (
        isModelDeprioritizedForTimeoutSession(candidateModel) &&
        hasViableRemainingModelsAfter(tierIdx, modelIdx)
      ) {
        addDiagnosticLog({
          level: 'info',
          category: 'rotation',
          message: `Bỏ qua nhanh ${candidateModel} trong phiên (đã bị Timeout trước đó)`,
        });
        continue modelLoop;
      }

      let retriedEmptyOnModel = false;
      // Separate per-model caps: strict cap for slow errors (503/504/Timeout/502) vs fast rotation for 429
      let slowFailuresForModel = 0;
      let rateLimitKeysForModel = 0;
      let zeroQuotaKeysForModel = 0;
      let consecutiveRapid429Count = 0;
      let rapid429WindowStartMs = 0;
      const overloadKeysForModel = new Set<string>();
      const notFoundKeysForModel = new Set<string>();

      // Re-rank keys by least-busy right before each model pass when running in parallel round_robin mode,
      // strictly preserving all 'ready' keys ahead of 'cooling' keys
      const passStartNowMs = getNow();
      if (ctx) {
        workingState = ctx.getKeyState();
      }
      const passReadyGroup: KeyCandidate[] = [];
      const passCoolingGroup: KeyCandidate[] = [];
      for (const c of orderedCandidates) {
        const eff = getCandidateEffectiveStatus(c, workingState, passStartNowMs);
        if (eff === 'cooldown') {
          passCoolingGroup.push(c);
        } else if (eff !== 'invalid') {
          passReadyGroup.push(c);
        }
      }
      const passBaseCandidates =
        passReadyGroup.length > 0 || passCoolingGroup.length > 0
          ? options?.loadBalance === 'round_robin'
            ? [
                ...rankCandidatesByLeastBusy(passReadyGroup, passStartNowMs),
                ...passCoolingGroup,
              ]
            : [...passReadyGroup, ...passCoolingGroup]
          : orderedCandidates;
      const passCandidates = managedGemini?.status.managed
        ? [...passBaseCandidates].sort((a,b)=>Number(getVerifiedTranslationModel(b.id,passStartNowMs)===candidateModel)-Number(getVerifiedTranslationModel(a.id,passStartNowMs)===candidateModel))
        : passBaseCandidates;

      for (let candIdx = 0; candIdx < passCandidates.length; candIdx++) {
        const candidate = passCandidates[candIdx];
        if (options?.signal?.aborted) {
          throw createStudioAbortError();
        }
        if (totalAttempts >= maxTotalAttempts) {
          break tierLoop;
        }
        if (
          slowFailuresForModel >= MAX_NETWORK_FAILURES_PER_MODEL ||
          rateLimitKeysForModel >= maxRateLimitKeysPerModel
        ) {
          continue modelLoop;
        }
        const nowMs = getNow();
        if (ctx) {
          workingState = ctx.getKeyState();
        }
        const isSystemOnlyCandidate =
          candidate.id === SYSTEM_KEY_ID && (!workingState || workingState.keys.length === 0);
        if (!isSystemOnlyCandidate && workingState && (isKeyGloballyInvalid(workingState, candidate.id) || getCandidateEffectiveStatus(candidate, workingState, nowMs) === 'cooldown')) {
          continue;
        }
        if (candidate.apiKey && isKeyProjectQuotaBlocked(candidate.id)) {
          if (strictLock || managedGemini?.status.managed || !workingState?.autoRotateOn429) {
            throw projectBlockedError();
          }
          sawRateLimit = true;
          if (!lastRateLimitError) {
            lastRateLimitError = projectBlockedError();
          }
          continue;
        }
        if (ctx?.autoDiscoverModels && autoModel && candidate.apiKey) {
          const cache = getCachedDiscoveredModelsForKey(candidate.id, nowMs);
          const supported = config.kind === 'tts' ? cache?.ttsModels : cache?.analysisModels;
          if (supported?.length && !supported.includes(candidateModel)) {
            sawModelUnavailable = true;
            continue;
          }
        }
        if (!isSystemOnlyCandidate && !isKeyModelAvailable(candidate.id, candidateModel, nowMs)) {
          const pairStatus = getKeyModelQuotaStatus(candidate.id, candidateModel, nowMs);
          const zero = isZeroQuotaFreeTierModelError({ status:429, rawError:pairStatus.reason });
          if (pairStatus.status === 'unavailable' && !zero) {
            sawModelUnavailable = true;
          } else {
            sawRateLimit = true;
            if (zero && !lastRateLimitError) {
              lastRateLimitError = new StudioApiError({message:QUOTA_UNALLOCATED_MESSAGE, status:429, isRateLimit:true, rawError:pairStatus.reason,modelAttempted:candidateModel});
            }
          }
          continue;
        }

        // Emit silent tier-switch notification exactly once (NEVER emit fake 503 failover!)
        if (
          tierIdx > 0 &&
          !announcedDowngradeForThisTier &&
          lastTierName &&
          lastTierName !== tierGroup.tier
        ) {
          announcedDowngradeForThisTier = true;
          const tierLabel =
            tierGroup.tier === 'pro'
              ? 'Pro'
              : tierGroup.tier === 'flash'
                ? 'Flash'
                : 'tương thích (2.0)';
          const fromLabel =
            lastTierName === 'pro'
              ? 'Pro'
              : lastTierName === 'flash'
                ? 'Flash'
                : 'tương thích (2.0)';
          const downgradeMsg = `Toàn bộ ${orderedCandidates.length} API Key đã hết tầng ${fromLabel} -> Tự động chuyển sang tầng ${tierLabel} (${candidate.label} · ${candidateModel})`;
          addDiagnosticLog({
            level: 'warn',
            category: 'rotation',
            message: `Chuyển tầng im lặng (${config.kind}): ${fromLabel} → ${tierLabel} (${candidateModel})`,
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
        if (!triedModels.includes(candidateModel)) {
          triedModels.push(candidateModel);
        }

        ctx?.onActiveExecution?.({
          keyId: candidate.id,
          keyLabel: candidate.label,
          model: candidateModel,
          tier: tierGroup.tier,
          kind: config.kind,
        });

        let systemTrialTotalWaitedSecForTier = 0;
        let localTierSystemGateSatisfiedUntilMs = 0;

        while (totalAttempts < maxTotalAttempts) {
          if (options?.signal?.aborted) {
            throw createStudioAbortError();
          }
          if (
            candidate.id === SYSTEM_KEY_ID &&
            (!workingState || workingState.keys.length === 0) &&
            orderedCandidates.every((c) => c.id === SYSTEM_KEY_ID)
          ) {
            localTierSystemGateSatisfiedUntilMs = await waitForSharedSystemCooldownGate({
              getNow,
              sleepFn,
              signal: options?.signal,
              kind: config.kind,
              model: candidateModel,
              onTransientStatus: ctx?.onTransientStatus,
              localSatisfiedUntilMs: localTierSystemGateSatisfiedUntilMs,
            });
          }
          totalAttempts += 1;
          const attemptStartMs = getNow();
          acquireKeyLease(candidate.id, attemptStartMs);
          try {
            if (managedGemini?.status.managed) {
              const reservation=await reserveManagedGeminiBudget(managedCandidateHashes.get(candidate.id) || managedGemini.keySha256,candidateModel,options?.signal);
              if(typeof reservation.remainingDay==='number') {
                managedGemini.status={...managedGemini.status,models:managedGemini.status.models?.map(m=>m.model===candidateModel?{...m,remainingDay:reservation.remainingDay!}:m)};
                ctx?.onGeminiBudgetStatus?.(managedGemini.status);
              }
            }
            const result = await apiTask(candidate, candidateModel, {
              tier: tierGroup.tier,
              pureTextOnly,
            });

            recordApiQuotaEvent({
              provider: 'gemini',
              outcome: 'ok',
              model: candidateModel,
              keyId: candidate.id,
              nowMs: getNow(),
            });
            markKeyModelReady(candidate.id, candidateModel);
            if (workingState) {
              const clearedModel = updatePoolKeyModelCooldown(
                workingState,
                candidate.id,
                candidateModel,
                undefined,
                getNow()
              );
              if (clearedModel !== workingState) {
                workingState = clearedModel;
                ctx?.onMarkKeyModelCooldown?.(candidate.id, candidateModel, undefined);
              }
              const updated = updatePoolKeyStatus(workingState, candidate.id, 'ready');
              if (updated !== workingState) {
                workingState = updated;
                ctx?.onMarkKeyStatus?.(candidate.id, 'ready');
              }
              if (workingState.activeKeyId !== candidate.id) {
                const prevActiveId = workingState.activeKeyId;
                const prevActiveLabel =
                  prevActiveId === SYSTEM_KEY_ID
                    ? 'Key mặc định hệ thống'
                    : workingState.keys.find((k) => k.id === prevActiveId)?.label ?? '';
                workingState = { ...workingState, activeKeyId: candidate.id };
                ctx?.onRotateKey?.({
                  fromKeyId: prevActiveId,
                  fromLabel: prevActiveLabel,
                  toKeyId: candidate.id,
                  toLabel: candidate.label,
                  reason: 'skip_unavailable',
                  model: candidateModel,
                  tier: tierGroup.tier,
                });
              }
            }

            addDiagnosticLog({
              level: 'success',
              category: config.kind === 'tts' ? 'tts' : 'model',
              message: `${config.kind === 'tts' ? 'TTS' : 'AI'} hoàn tất với ${candidateModel} [${tierGroup.tier.toUpperCase()}] · ${candidate.label}`,
              durationMs: Math.max(0, getNow() - attemptStartMs),
            });

            // Annotate autoFallbackUsed if we had to step down from Tier 0 primary model
            if ((tierIdx > 0 || modelIdx > 0) && result && typeof result === 'object' && !Array.isArray(result)) {
              const rec = result as Record<string, unknown>;
              if (rec.autoFallbackUsed === undefined || rec.autoFallbackUsed === false) {
                rec.autoFallbackUsed = true;
              }
            }

            return result;
          } catch (err) {
            // 0. User cancellation (AbortError) MUST exit immediately: NO retry, NO rotation, NO key penalty!
            if (isAbortError(err) || options?.signal?.aborted) {
              throw isAbortError(err) ? err : createStudioAbortError();
            }

            const apiErr = toStudioApiError(err, config.kind, candidateModel);
            if (!apiErr.modelAttempted && candidateModel) {
              apiErr.modelAttempted = candidateModel;
            }
            const errNowMs = getNow();
            recordApiQuotaEvent({
              provider: 'gemini',
              outcome: apiErr.isRateLimit || apiErr.status === 429 ? '429' : 'error',
              model: candidateModel,
              keyId: candidate.id,
              nowMs: errNowMs,
            });
            if (isNonRetryablePolicyError(apiErr)) {
              throw apiErr;
            }
            if (apiErr.status === 413 || apiErr.code === 'GEMINI_BUDGET_UNAVAILABLE') throw apiErr;
            lastError = apiErr;
            if (candidate.apiKey && isProjectWideZeroQuotaError(apiErr)) {
              // Quarantine this credential (or its registered project). In strict/single-key mode stop
              // immediately; in flexible multi-key BYOK mode rotate to remaining non-blocked keys.
              const affected = managedGemini?.status.managed ? managedProjectCandidates : [candidate];
              affected.forEach(c=>markKeyProjectQuotaBlocked(c.id,errNowMs));
              if (workingState) {
                for (const c of affected) {
                  workingState = updatePoolKeyStatus(workingState, c.id, 'cooldown', {
                    cooldownUntil: errNowMs + 24 * 60 * 60 * 1000,
                    lastError: PROJECT_QUOTA_BLOCK_REASON,
                  });
                  ctx?.onMarkKeyStatus?.(c.id, 'cooldown', {
                    cooldownUntil: errNowMs + 24 * 60 * 60 * 1000,
                    lastError: PROJECT_QUOTA_BLOCK_REASON,
                  });
                }
              }
              if (freeAiProviders.geminiOpsEnabled && managedGemini?.status.managed && ctx?.isAdmin?.()) {
                // Admin-observed error can quarantine globally; a regular client cannot block other users.
                await setManagedGeminiProjectBlock(candidate.apiKey,true).catch(()=>undefined);
              }
              if (managedGemini?.status.managed) {
                if (!didManagedRuntimeFallback && fallbackToOutsidePersonalPool('Project quota = 0')) {
                  didManagedRuntimeFallback = true;
                  tierPlan = unfilteredTierPlan;
                  isManagedSharedProject = false;
                  maxRateLimitKeysPerModel = Math.max(1, Math.min(orderedCandidates.length, 100));
                  maxTotalAttempts = Math.max(60, Math.min(orderedCandidates.length, 100) * 3);
                  startTierIdx = 0;
                  pendingRotation = null;
                  continue executionLoop;
                }
                throw projectBlockedError(apiErr);
              }
              const hasOtherNonBlockedCandidate =
                !strictLock &&
                Boolean(workingState?.autoRotateOn429) &&
                passCandidates.some(
                  (c, idx) =>
                    idx > candIdx &&
                    !isKeyProjectQuotaBlocked(c.id) &&
                    getCandidateEffectiveStatus(c, workingState, errNowMs) === 'ready'
                );
              if (!hasOtherNonBlockedCandidate) {
                throw projectBlockedError(apiErr);
              }
              sawRateLimit = true;
              lastRateLimitError = projectBlockedError(apiErr);
              pendingRotation = {
                fromCandidate: candidate,
                reason: 'rate_limit',
                cooldownSec: 24 * 60 * 60,
              };
              break;
            }
            if (managedGemini?.status.managed && (apiErr.code === 'GEMINI_BUDGET_RPD' || apiErr.code === 'GEMINI_BUDGET_RPM' || apiErr.code === 'GEMINI_MODEL_NOT_IN_FREE_BUDGET' || apiErr.code === 'GEMINI_PROJECT_SHARED_BLOCK' || apiErr.code === 'GEMINI_USER_DAILY_BUDGET')) {
              if (!didManagedRuntimeFallback) {
                const rotatedOutside = fallbackToOutsidePersonalPool(apiErr.code);
                if (rotatedOutside || releaseManagedAppBudgetGate(apiErr.code)) {
                  didManagedRuntimeFallback = true;
                  tierPlan = rotatedOutside
                    ? unfilteredTierPlan
                    : prioritizeUnexhaustedModels(unfilteredTierPlan, new Set([candidateModel]));
                  isManagedSharedProject = false;
                  maxRateLimitKeysPerModel = Math.max(1, Math.min(orderedCandidates.length, 100));
                  maxTotalAttempts = Math.max(60, Math.min(orderedCandidates.length, 100) * 3);
                  startTierIdx = 0;
                  pendingRotation = null;
                  continue executionLoop;
                }
              }
              // Admission rejection is shared across keys: don't retry the same model on another credential.
              throw apiErr;
            }

            addDiagnosticLog({
              level: apiErr.isRateLimit || apiErr.isTransientOverload ? 'warn' : 'error',
              category: config.kind === 'tts' ? 'tts' : 'model',
              message: `Lỗi HTTP ${apiErr.status} trên ${candidateModel} (${candidate.label})`,
              durationMs: Math.max(0, errNowMs - attemptStartMs),
              detail: apiErr.rawError || apiErr.detail || apiErr.message,
            });

            // 1. Account-level invalid / revoked key (401 or API_KEY_INVALID / blocked) -> globally invalidate
            if (isAccountInvalidKeyError(apiErr)) {
              consecutiveRapid429Count = 0;
              slowFailuresForModel += 1;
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
              if (slowFailuresForModel >= MAX_NETWORK_FAILURES_PER_MODEL) {
                pendingRotation = null;
                continue modelLoop;
              }
              break;
            }

            // 2. 429 Rate Limit -> limited failover (up to three key attempts/model) before deferring
            if (apiErr.isRateLimit || apiErr.status === 429) {
              sawRateLimit = true;
              lastRateLimitError = apiErr;

              const isSystemOnlyPool =
                candidate.id === SYSTEM_KEY_ID &&
                (!workingState || workingState.keys.length === 0) &&
                orderedCandidates.every((c) => c.id === SYSTEM_KEY_ID);

              if (isSystemOnlyPool && isPureSystemPoolPerDayExhausted(apiErr)) {
                addDiagnosticLog({
                  level: 'warn',
                  category: 'rotation',
                  message:
                    'Kho dùng thử đã hết hạn mức ngày (RPD / limit: 0) → dừng ngay không giãn nhịp vô ích',
                  detail: apiErr.rawError || apiErr.message,
                });
                throw new StudioApiError({
                  message: SYSTEM_TRIAL_DAILY_QUOTA_EXHAUSTED_MESSAGE,
                  status: 429,
                  detail: apiErr.detail || SYSTEM_TRIAL_DAILY_QUOTA_EXHAUSTED_MESSAGE,
                  rawError: apiErr.rawError,
                  isRateLimit: true,
                  exhaustedPool: true,
                  triedKeyCount: undefined,
                  earliestRecoveryMs: undefined,
                  triedModels,
                  modelAttempted: candidateModel,
                  poolDiag: apiErr.poolDiag,
                });
              }

              const isShortSystemTrial429 =
                isSystemOnlyPool &&
                (apiErr.retryAfterSec === undefined ||
                  apiErr.retryAfterSec <= SYSTEM_TRIAL_SHORT_429_MAX_RETRY_AFTER_SEC);

              if (isShortSystemTrial429) {
                const nextAttemptNumber = systemTrial429Retries + 1;
                const waitPlan = computeProgressiveSystemTrialWait({
                  retryAfterSec: apiErr.retryAfterSec,
                  nextAttemptNumber,
                  totalWaitedSec: systemTrialTotalWaitedSecForTier,
                });
                if (waitPlan.canRetry) {
                  systemTrial429Retries = nextAttemptNumber;
                  systemTrialTotalWaitedSecForTier += waitPlan.waitSec;
                  const gateTargetMs = extendSystemKeyCooldownGate(
                    waitPlan.waitSec * 1000,
                    getNow()
                  );
                  addDiagnosticLog({
                    level: 'warn',
                    category: 'rotation',
                    message: `Kho dùng thử đang giãn nhịp (429) — tự động chờ ${waitPlan.waitSec}s rồi thử lại (${systemTrial429Retries}/${SYSTEM_TRIAL_MAX_SHORT_429_RETRIES})`,
                    detail: apiErr.rawError || apiErr.message,
                  });
                  await runSystemTrialCountdownSleep({
                    durationMs: waitPlan.waitSec * 1000,
                    getNow,
                    sleepFn,
                    signal: options?.signal,
                    kind: config.kind,
                    model: candidateModel,
                    attemptNumber: systemTrial429Retries,
                    maxAttempts: SYSTEM_TRIAL_MAX_SHORT_429_RETRIES,
                    onTransientStatus: ctx?.onTransientStatus,
                  });
                  localTierSystemGateSatisfiedUntilMs = Math.max(
                    localTierSystemGateSatisfiedUntilMs,
                    gateTargetMs
                  );
                  continue;
                }

                extendSystemKeyCooldownGate(waitPlan.waitSec * 1000, getNow());
                throw new StudioApiError({
                  message: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
                  status: 429,
                  detail: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
                  rawError: apiErr.rawError,
                  isRateLimit: true,
                  retryAfterSec: waitPlan.waitSec,
                  exhaustedPool: true,
                  triedKeyCount: undefined,
                  earliestRecoveryMs: undefined,
                  triedModels,
                  modelAttempted: candidateModel,
                  poolDiag: apiErr.poolDiag,
                });
              }

              if (isSystemOnlyPool) {
                const waitSec = Math.max(
                  SYSTEM_TRIAL_SHORT_429_MIN_WAIT_SEC,
                  Math.ceil(apiErr.retryAfterSec ?? SYSTEM_TRIAL_SHORT_429_DEFAULT_WAIT_SEC)
                );
                extendSystemKeyCooldownGate(
                  Math.min(SYSTEM_TRIAL_SHORT_429_MAX_WAIT_PER_ATTEMPT_SEC, waitSec) * 1000,
                  getNow()
                );
                throw new StudioApiError({
                  message: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
                  status: 429,
                  detail: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
                  rawError: apiErr.rawError,
                  isRateLimit: true,
                  retryAfterSec: waitSec,
                  exhaustedPool: true,
                  triedKeyCount: undefined,
                  earliestRecoveryMs: undefined,
                  triedModels,
                  modelAttempted: candidateModel,
                  poolDiag: apiErr.poolDiag,
                });
              }

              rateLimitKeysForModel += 1;

              if (isZeroQuotaFreeTierModelError(apiErr)) {
                consecutiveRapid429Count = 0;
                zeroQuotaKeysForModel += 1;
                zeroQuotaTotalAttempts += 1;
                recordZeroQuotaHitForModel(
                  candidate.id,
                  candidateModel,
                  errNowMs,
                  apiErr.rawErrorMessage || apiErr.rawError || apiErr.message
                );
                pendingRotation = {
                  fromCandidate: candidate,
                  reason: 'skip_unavailable',
                };
                if (zeroQuotaTotalAttempts >= 8 && !sawNormalRateLimit) {
                  pendingRotation = null;
                  break tierLoop;
                }
                if (zeroQuotaKeysForModel >= 3 || rateLimitKeysForModel >= maxRateLimitKeysPerModel) {
                  pendingRotation = null;
                  continue modelLoop;
                }
                break;
              }

              sawNormalRateLimit = true;
              const pair429Count = recordConsecutive429ForPair(
                candidate.id,
                candidateModel,
                errNowMs
              );
              const raw429Text = `${apiErr.message} ${apiErr.detail} ${apiErr.rawError ?? ''}`;
              let cooldownSec = classifyCooldownSeconds(
                raw429Text,
                apiErr.retryAfterSec, errNowMs
              );
              const isExplicitPerDay429 =
                /PerDay|GenerateRequestsPerDay|requests[\s_-]*per[\s_-]*day|\brpd\b/i.test(
                  raw429Text
                );
              if (
                !isExplicitPerDay429 && pair429Count >= 3 && (!apiErr.retryAfterSec || apiErr.retryAfterSec > 90)
              ) {
                cooldownSec = Math.max(cooldownSec, DAILY_COOLDOWN_SEC);
              }
              const cooldownEntry = markKeyModelCooldown(
                candidate.id,
                candidateModel,
                cooldownSec,
                errNowMs,
                raw429Text.slice(0, 1200)
              );
              if (
                candidate.id !== SYSTEM_KEY_ID &&
                cooldownSec >= PERSISTENT_COOLDOWN_SYNC_MIN_SEC &&
                cooldownEntry.cooldownUntil
              ) {
                if (workingState) {
                  workingState = updatePoolKeyModelCooldown(
                    workingState,
                    candidate.id,
                    candidateModel,
                    cooldownEntry.cooldownUntil,
                    errNowMs
                  );
                }
                ctx?.onMarkKeyModelCooldown?.(
                  candidate.id,
                  candidateModel,
                  cooldownEntry.cooldownUntil
                );
                const allExhausted = areAllCoreModelsOnDailyCooldown(
                  candidate.id,
                  'all',
                  errNowMs
                );
                if (allExhausted.exhausted && workingState) {
                  const wholeKeyUntil =
                    allExhausted.earliestResetMs ?? cooldownEntry.cooldownUntil;
                  const dailyMsg =
                    'Hết quota ngày Gemini (RPD) — tự mở lại lúc 00:00 giờ Thái Bình Dương';
                  workingState = updatePoolKeyStatus(workingState, candidate.id, 'cooldown', {
                    cooldownUntil: wholeKeyUntil,
                    lastError: dailyMsg,
                  });
                  ctx?.onMarkKeyStatus?.(candidate.id, 'cooldown', {
                    cooldownUntil: wholeKeyUntil,
                    lastError: dailyMsg,
                  });
                }
              }

              if (consecutiveRapid429Count === 0 || errNowMs - rapid429WindowStartMs >= 5_000) {
                rapid429WindowStartMs = errNowMs;
                consecutiveRapid429Count = 1;
              } else {
                consecutiveRapid429Count += 1;
              }

              // Never cut over to the next model while a ready key later in this pass
              // has not yet been tried on candidateModel.
              const hasUntriedReadyAhead = passCandidates.slice(candIdx + 1).some(
                (c) =>
                  getCandidateEffectiveStatus(c, workingState, errNowMs) === 'ready' &&
                  isKeyModelAvailable(c.id, candidateModel, errNowMs)
              );
              const allowRapid429EarlyCut = !hasUntriedReadyAhead;

              if (
                consecutiveRapid429Count >= 6 &&
                allowRapid429EarlyCut &&
                errNowMs - rapid429WindowStartMs < 5_000 &&
                hasViableRemainingModelsAfter(tierIdx, modelIdx)
              ) {
                addDiagnosticLog({
                  level: 'warn',
                  category: 'rotation',
                  message: `${consecutiveRapid429Count} Key liên tiếp trả 429 trên ${candidateModel} trong <5s (nghi chung hạn mức Project) → chuyển ngay model kế tiếp`,
                  detail: apiErr.rawError || apiErr.message,
                });
                pendingRotation = null;
                continue modelLoop;
              }

              pendingRotation = {
                fromCandidate: candidate,
                reason: 'rate_limit',
                cooldownSec,
              };
              if (rateLimitKeysForModel >= maxRateLimitKeysPerModel) {
                pendingRotation = null;
                continue modelLoop;
              }

              const hasAnother429Candidate = passCandidates.some(
                (c) =>
                  c.id !== candidate.id &&
                  !(workingState && isKeyGloballyInvalid(workingState, c.id)) &&
                  isKeyModelAvailable(c.id, candidateModel, errNowMs)
              );
              if (hasAnother429Candidate) {
                await sleepFn(120);
                if (options?.signal?.aborted) {
                  throw createStudioAbortError();
                }
              }
              break;
            }

            // Non-429 errors reset rapid 429 burst counter and count toward slowFailuresForModel
            consecutiveRapid429Count = 0;
            slowFailuresForModel += 1;

            // 3. 404 / "no longer available" / "not found" / model-scoped 403 /
            //    400 PROXY_GENERATION_DISABLED / "generateContent is not supported" ->
            // Permanently mark model unavailable, inject any Google-suggested replacement model
            // at the front of the queue, and jump immediately to the next model / key without halting.
            if (isModelSpecificUnavailableError(apiErr)) {
              sawModelUnavailable = true;
              const isGlobalUnsupported = isGlobalModelEndpointUnsupportedError(apiErr);
              const is404Unavailable = apiErr.status === 404 || isModelNotFoundError(apiErr);
              const reasonText = apiErr.rawErrorMessage || apiErr.message;

              if (is404Unavailable) {
                notFoundKeysForModel.add(candidate.id);
              }

              if (isGlobalUnsupported) {
                for (const c of orderedCandidates) {
                  if (
                    c.id === SYSTEM_KEY_ID &&
                    (!workingState || workingState.keys.length === 0)
                  ) {
                    continue;
                  }
                  markKeyModelUnavailable(c.id, candidateModel, errNowMs, reasonText);
                }
              } else if (
                !(
                  candidate.id === SYSTEM_KEY_ID &&
                  (!workingState || workingState.keys.length === 0)
                )
              ) {
                markKeyModelUnavailable(candidate.id, candidateModel, errNowMs, reasonText);
              }

              const suggestedModel = extractSuggestedReplacementModel(apiErr, candidateModel);
              if (suggestedModel) {
                const isTtsSuggestion = suggestedModel.toLowerCase().includes('tts');
                const matchesTaskKind =
                  config.kind === 'tts' ? isTtsSuggestion : !isTtsSuggestion;
                const blockedTimeoutModel =
                  config.kind === 'analysis' && isMediaTimeoutProneModel(suggestedModel);
                if (
                  matchesTaskKind &&
                  !blockedTimeoutModel &&
                  !triedModels.includes(suggestedModel) &&
                  !tierGroup.models.includes(suggestedModel)
                ) {
                  tierGroup.models.splice(modelIdx + 1, 0, suggestedModel);
                  if (!allFlattenedPlannedModels.includes(suggestedModel)) {
                    allFlattenedPlannedModels.splice(modelIdx + 1, 0, suggestedModel);
                  }
                  addDiagnosticLog({
                    level: 'info',
                    category: 'rotation',
                    message: `Tự chèn model gợi ý từ lỗi model: ${candidateModel} → ${suggestedModel}`,
                    detail: apiErr.rawError || apiErr.message,
                  });
                }
              }

              const hit404KeyThreshold = notFoundKeysForModel.size >= 2;
              if (
                isGlobalUnsupported ||
                hit404KeyThreshold ||
                slowFailuresForModel >= MAX_NETWORK_FAILURES_PER_MODEL
              ) {
                addDiagnosticLog({
                  level: 'warn',
                  category: 'rotation',
                  message: `Bỏ qua ngay ${candidateModel} (${
                    isGlobalUnsupported
                      ? 'endpoint không hỗ trợ generateContent'
                      : hit404KeyThreshold
                        ? `đã gặp lỗi 404 trên ${notFoundKeysForModel.size} Key`
                        : 'đạt giới hạn thử cho model'
                  })`,
                  detail: apiErr.rawErrorMessage || apiErr.rawError || apiErr.message,
                });
                pendingRotation = null;
                continue modelLoop;
              }

              pendingRotation = {
                fromCandidate: candidate,
                reason: 'skip_unavailable',
              };
              break;
            }

            // 3b. Multi-speaker TTS model-format incompatibility (HTTP 400 mentioning multi-speaker / speech_metadata):
            // Skip straight to the next TTS model (e.g. gemini-2.5-flash-preview-tts) WITHOUT poisoning single-line TTS.
            if (
              config.kind === 'tts' &&
              config.purpose === 'tts_multispeaker' &&
              apiErr.status === 400 &&
              /multi-?speaker|speech_?metadata/i.test(
                `${apiErr.message} ${apiErr.detail} ${apiErr.rawError ?? ''}`
              ) &&
              hasViableRemainingModelsAfter(tierIdx, modelIdx)
            ) {
              addDiagnosticLog({
                level: 'warn',
                category: 'tts',
                message: `Model ${candidateModel} từ chối định dạng Multi-Speaker (HTTP 400) → tự động chuyển sang model TTS kế tiếp`,
                detail: apiErr.rawError || apiErr.message,
              });
              pendingRotation = null;
              continue modelLoop;
            }

            // 4. Client hard timeout (`apiErr.isTimeout`) vs transient 503/500/504:
            // - On client timeout: if another fallback model remains in tierPlan, immediately jump to next model
            //   (do NOT waste another 35s retrying Key #2 on a hung model); if this IS the last model in tierPlan,
            //   allow at most 1 retry on another healthy key so we don't give up prematurely.
            // - On non-timeout 503/500/504: try at most 2 distinct keys (300ms delay), then advance to next model.
            const isTransient =
              apiErr.isTimeout ||
              apiErr.isTransientOverload ||
              isTransientUnavailableError(apiErr);
            if (isTransient) {
              sawTransientOverload = true;
              const transientCode = apiErr.isTimeout ? 504 : extractTransientStatusCode(apiErr);
              overloadKeysForModel.add(candidate.id);

              const currentModelIdx = allFlattenedPlannedModels.indexOf(candidateModel);
              const nextModel =
                currentModelIdx >= 0
                  ? allFlattenedPlannedModels[currentModelIdx + 1]
                  : undefined;

              if (apiErr.isTimeout) {
                recordTimeoutHitForModel(candidateModel);
                timedOutModels.add(candidateModel);
                if (timedOutModels.size >= 2) {
                  const rescueModel = ANALYSIS_SECONDARY_FLASH_MODEL;
                  const rescueLower = normalizeModelId(rescueModel).toLowerCase();
                  const alreadyTriedRescue = triedModels.some(
                    (m) => normalizeModelId(m).toLowerCase() === rescueLower
                  );
                  if (config.kind === 'analysis' && !alreadyTriedRescue) {
                    // Remove any later duplicate occurrence of gemini-2.5-flash so it runs immediately at modelIdx + 1
                    for (let t = tierIdx; t < tierPlan.length; t++) {
                      const startIdx = t === tierIdx ? modelIdx + 1 : 0;
                      for (let idx = tierPlan[t].models.length - 1; idx >= startIdx; idx--) {
                        if (normalizeModelId(tierPlan[t].models[idx]).toLowerCase() === rescueLower) {
                          tierPlan[t].models.splice(idx, 1);
                        }
                      }
                    }
                    tierGroup.models.splice(modelIdx + 1, 0, rescueModel);
                    allFlattenedPlannedModels.length = 0;
                    allFlattenedPlannedModels.push(...tierPlan.flatMap((g) => g.models));

                    addDiagnosticLog({
                      level: 'warn',
                      category: 'rotation',
                      message: `Timeout trên ${timedOutModels.size} model (${Array.from(timedOutModels).join(' → ')}) → Ép chạy cứu hộ ngay ${rescueModel}`,
                      detail: apiErr.detail || apiErr.message,
                    });
                    ctx?.onModelFailover?.({
                      kind: config.kind,
                      fromModel: candidateModel,
                      toModel: rescueModel,
                      status: 504,
                      message: `${candidateModel} quá thời gian chờ → Chuyển cứu hộ ngay sang ${rescueModel}`,
                    });
                    pendingRotation = null;
                    continue modelLoop;
                  }

                  addDiagnosticLog({
                    level: 'error',
                    category: 'rotation',
                    message: `Dừng sớm do Timeout trên ${timedOutModels.size} model liên tiếp (${Array.from(timedOutModels).join(' → ')})`,
                    detail: apiErr.detail || apiErr.message,
                  });
                  pendingRotation = null;
                  break tierLoop;
                }
              }

              if (
                apiErr.isTimeout &&
                hasViableRemainingModelsAfter(tierIdx, modelIdx)
              ) {
                addDiagnosticLog({
                  level: 'warn',
                  category: 'rotation',
                  message: `${candidateModel} quá thời gian chờ (${candidate.label}) → chuyển ngay sang model kế tiếp${nextModel ? ` (${nextModel})` : ''}`,
                  detail: apiErr.detail || apiErr.message,
                });
                if (nextModel) {
                  ctx?.onModelFailover?.({
                    kind: config.kind,
                    fromModel: candidateModel,
                    toModel: nextModel,
                    status: 504,
                    message: `${candidateModel} quá thời gian chờ → chuyển ngay sang ${nextModel}`,
                  });
                }
                pendingRotation = null;
                continue modelLoop;
              }

              const maxKeysForThisTransient = apiErr.isTimeout ? 2 : MAX_OVERLOAD_KEYS_PER_MODEL;
              const hasAnotherKeyToTry =
                overloadKeysForModel.size < maxKeysForThisTransient &&
                slowFailuresForModel < MAX_NETWORK_FAILURES_PER_MODEL &&
                passCandidates.some(
                  (c) =>
                    c.id !== candidate.id &&
                    !overloadKeysForModel.has(c.id) &&
                    !(workingState && isKeyGloballyInvalid(workingState, c.id)) &&
                    isKeyModelAvailable(c.id, candidateModel, errNowMs)
                );

              if (hasAnotherKeyToTry) {
                ctx?.onTransientStatus?.({
                  kind: config.kind,
                  model: candidateModel,
                  status: transientCode,
                  message: `${candidate.label} · ${candidateModel} quá tải/timeout (${transientCode}), chuyển nhanh sang Key khác...`,
                });
                const overloadDelayMs = ctx?.sleep
                  ? FAST_OVERLOAD_RETRY_DELAY_MS
                  : FAST_OVERLOAD_RETRY_DELAY_MS + Math.floor(Math.random() * 401);
                await sleepFn(overloadDelayMs);
                if (options?.signal?.aborted) {
                  throw createStudioAbortError();
                }
                pendingRotation = {
                  fromCandidate: candidate,
                  reason: 'overload',
                };
                break;
              }

              // Reached overload/timeout retry cap -> jump straight to next stable model!
              if (nextModel) {
                ctx?.onModelFailover?.({
                  kind: config.kind,
                  fromModel: candidateModel,
                  toModel: nextModel,
                  status: transientCode,
                  message: `${candidateModel} quá tải/timeout (${transientCode}) trên ${overloadKeysForModel.size} Key -> Chuyển ngay sang ${nextModel}`,
                });
              }
              pendingRotation = null;
              continue modelLoop;
            }

            // 4b. Analysis EMPTY_RESPONSE / finishReason === UNKNOWN / HTTP 502 / JSON parse error:
            // Retry AT MOST ONCE on the current model (unless finishReason === UNKNOWN or blocked),
            // then IMMEDIATELY switch to the next stable model instead of looping on the same failing model.
            const isEmptyOrMalformedAnalysis =
              config.kind === 'analysis' &&
              (apiErr.isEmptyModelResponse ||
                apiErr.status === 502 ||
                apiErr.apiFinishReason === 'UNKNOWN' ||
                /EMPTY_RESPONSE|không trả về văn bản|JSON|phân tích phản hồi/i.test(
                  `${apiErr.message} ${apiErr.rawErrorMessage ?? ''}`
                ));
            if (isEmptyOrMalformedAnalysis) {
              const currentModelIdx = allFlattenedPlannedModels.indexOf(candidateModel);
              const nextStableModel =
                currentModelIdx >= 0
                  ? allFlattenedPlannedModels[currentModelIdx + 1]
                  : undefined;
              const shouldSwitchImmediately =
                retriedEmptyOnModel ||
                slowFailuresForModel >= MAX_NETWORK_FAILURES_PER_MODEL ||
                apiErr.apiFinishReason === 'UNKNOWN' ||
                Boolean(apiErr.blockReason);

              if (!shouldSwitchImmediately) {
                retriedEmptyOnModel = true;
                addDiagnosticLog({
                  level: 'warn',
                  category: 'model',
                  message: `${candidateModel} trả rỗng/lỗi JSON (${apiErr.apiFinishReason ?? `HTTP ${apiErr.status}`}) — thử lại 1 lần trước khi đổi model`,
                  detail: apiErr.rawErrorMessage || apiErr.rawError || apiErr.message,
                });
                await sleepFn(300);
                if (options?.signal?.aborted) {
                  throw createStudioAbortError();
                }
                continue;
              }

              if (nextStableModel) {
                const switchMsg = `${candidateModel} trả kết quả rỗng/lỗi (${apiErr.apiFinishReason ?? `HTTP ${apiErr.status}`}) -> Chuyển ngay sang model ổn định ${nextStableModel}`;
                addDiagnosticLog({
                  level: 'warn',
                  category: 'model',
                  message: `Chuyển model ngay lập tức: ${candidateModel} → ${nextStableModel}`,
                  detail: switchMsg,
                });
                ctx?.onModelFailover?.({
                  kind: 'analysis',
                  fromModel: candidateModel,
                  toModel: nextStableModel,
                  status: 502,
                  message: switchMsg,
                });
                pendingRotation = null;
                continue modelLoop;
              }
              // No further stable model available -> stop looping keys on this broken model
              continue modelLoop;
            }

            // 5. TTS Empty Audio / finishReason OTHER -> retry with pure Khmer on next Key (Pro first, then Flash)
            if (config.kind === 'tts' && apiErr.isTtsEmptyAudio) {
              pureTextOnly = true;
              pendingRotation = {
                fromCandidate: candidate,
                reason: 'tts_fallback',
              };
              if (slowFailuresForModel >= MAX_NETWORK_FAILURES_PER_MODEL) {
                pendingRotation = null;
                continue modelLoop;
              }
              break;
            }

            // 6. Non-retryable error (e.g. 400 validation error) -> throw immediately
            throw apiErr;
          } finally {
            releaseKeyLease(candidate.id);
          }
        }
      }
    }
  }

    // Passive 404 Rescue: ONLY when ALL pinned models genuinely failed due to 404/unavailable
    // (NEVER trigger if ANY pinned model only hit 429, 503/500/504 transient overload, or Timeout).
    const postCycleNowMs = getNow();
    const validCandidateIdsNow = orderedCandidates
      .filter((c) => !workingState || !isKeyGloballyInvalid(workingState, c.id))
      .map((c) => c.id);
    const allPlannedModelsNow = tierPlan.flatMap((g) => g.models);
    const canTriggerPassive404Rescue =
      !managedGemini?.status.managed && sawModelUnavailable && !sawRateLimit &&
      !sawTransientOverload &&
      timedOutModels.size === 0 &&
      !passive404Rescued;

    if (canTriggerPassive404Rescue) {
      passive404Rescued = true;
      const rescueCandidate = orderedCandidates.find(
        (c) =>
          !(workingState && isKeyGloballyInvalid(workingState, c.id)) &&
          (Boolean(c.apiKey?.trim()) || serverHasSystemApiKey)
      );
      if (rescueCandidate) {
        const rawModels = await discoverRawModelsForKey(rescueCandidate.apiKey, options?.signal);
        const triedLower = new Set(triedModels.map((m) => normalizeModelId(m).toLowerCase()));
        const plannedLower = new Set(
          allPlannedModelsNow.map((m) => normalizeModelId(m).toLowerCase())
        );
        const excludedLower = new Set(
          (config.excludeModels ?? []).map((m) => normalizeModelId(m).toLowerCase())
        );

        const rankedAnalysis = rankProPriorityAnalysisModels(rawModels);
        const rankedTts = rankProPriorityTtsModels(rawModels);
        if (rankedAnalysis.length > 0 || rankedTts.length > 0) {
          setCachedDiscoveredModelsForKey(
            rescueCandidate.id,
            rankedAnalysis,
            rankedTts,
            postCycleNowMs
          );
        }

        const candidateListForKind =
          config.kind === 'tts'
            ? [...rankedTts].sort((a, b) => {
                const aPrev = isPreviewOrExperimentalModel(a) ? 1 : 0;
                const bPrev = isPreviewOrExperimentalModel(b) ? 1 : 0;
                if (aPrev !== bPrev) return aPrev - bPrev;
                const aPro = classifyModelTier(a) === 'pro' ? 1 : 0;
                const bPro = classifyModelTier(b) === 'pro' ? 1 : 0;
                return aPro - bPro;
              })
            : rankAnalysisRescueModels(rankedAnalysis);

        const rescueModels = candidateListForKind
          .filter((m) => {
            const lower = normalizeModelId(m).toLowerCase();
            return (
              Boolean(lower) &&
              !(config.kind === 'analysis' && isMediaTimeoutProneModel(lower)) &&
              !triedLower.has(lower) &&
              !plannedLower.has(lower) &&
              !excludedLower.has(lower)
            );
          })
          .slice(0, 2);

        if (rescueModels.length > 0) {
          const rescueTierIdx = tierPlan.length;
          const rescueTier = classifyModelTier(rescueModels[0]);
          tierPlan.push({ tier: rescueTier, models: rescueModels });
          allFlattenedPlannedModels.push(...rescueModels);
          addDiagnosticLog({
            level: 'warn',
            category: 'rotation',
            message: `[ROTATION] Cứu hộ 404 thụ động (${config.kind}): gọi models.list() 1 lần trên ${rescueCandidate.label} → bổ sung tầng cứu hộ (${rescueModels.join(' → ')})`,
            detail: lastError?.rawError || lastError?.message,
          });
          totalAttempts = 0;
          sawModelUnavailable = false;
          pendingRotation = null;
          startTierIdx = rescueTierIdx;
          continue;
        }
      }
    }

    // Auto-Wait & Resume: when waitCycle 0 hits minute-scoped 429 RPM/TPM (<= 75s) across valid keys
    // (including sibling parallel workers arriving while all keys are already in short cooldown),
    // wait with a +4s rolling-window buffer and staggered pacing, then resume automatically.
    const enteredAllCooldownWithoutErrors =
      totalAttempts === 0 && !sawModelUnavailable && !sawTransientOverload;
    if (
      waitCycle === 0 &&
      (sawRateLimit || enteredAllCooldownWithoutErrors) &&
      !lastError?.isTimeout
    ) {
      const cycleEndNowMs = getNow();
      if (validCandidateIdsNow.length > 0) {
        const shortestRemainingMs = getEarliestTierRecoveryMs(
          validCandidateIdsNow,
          allPlannedModelsNow,
          cycleEndNowMs
        );
        const rawWaitSec =
          shortestRemainingMs && shortestRemainingMs > 0
            ? Math.max(1, Math.ceil(shortestRemainingMs / 1000))
            : 0;

        if (rawWaitSec > 0 && rawWaitSec <= 75) {
          const waiterSlot = activeAutoWaiters;
          activeAutoWaiters += 1;
          const staggerMs = (waiterSlot % 3) * 1500;
          const waitSec = rawWaitSec + 4;
          const totalWaitMs = waitSec * 1000 + staggerMs;
          const recoveryTargetMs = cycleEndNowMs + totalWaitMs;
          const displayModel =
            lastRateLimitError?.modelAttempted || allPlannedModelsNow[0] || 'Gemini';
          addDiagnosticLog({
            level: 'warn',
            category: 'rotation',
            message: `Chạm giới hạn phút (429) trên toàn bộ ${validCandidateIdsNow.length} Key — tự động chờ ${Math.ceil(totalWaitMs / 1000)}s${staggerMs > 0 ? ` (giãn nhịp +${(staggerMs / 1000).toFixed(1)}s)` : ''} rồi tiếp tục`,
            detail: lastRateLimitError?.rawError || lastRateLimitError?.message,
          });

          try {
            let lastReportedSec = -1;
            const maxTicks = Math.ceil(totalWaitMs / 500) + 4;
            for (let tick = 0; tick < maxTicks; tick++) {
              if (options?.signal?.aborted) {
                throw createStudioAbortError();
              }
              const currentMs = getNow();
              const remMs = recoveryTargetMs - currentMs;
              if (remMs <= 0) {
                break;
              }
              const remSec = Math.max(1, Math.ceil(remMs / 1000));
              if (remSec !== lastReportedSec) {
                lastReportedSec = remSec;
                ctx?.onTransientStatus?.({
                  kind: config.kind,
                  model: displayModel,
                  status: 429,
                  message: `Chạm giới hạn phút (429) — tự động tiếp tục sau ${remSec}s...`,
                });
              }
              await sleepFn(Math.min(500, remMs));
              if (options?.signal?.aborted) {
                throw createStudioAbortError();
              }
              // Unit-test compatibility guard: if mock clock did not advance after sleepFn, exit countdown immediately
              if (getNow() <= currentMs) {
                break;
              }
            }
          } finally {
            activeAutoWaiters = Math.max(0, activeAutoWaiters - 1);
          }

          // Unit-test compatibility guard: only resume in waitCycle 1 if clock actually reached cooldown recovery
          if (getNow() < recoveryTargetMs) {
            break;
          }

          waitCycle += 1;
          startTierIdx = 0;
          if (totalAttempts >= maxTotalAttempts) maxTotalAttempts = totalAttempts + 1; // one recovery probe after actual cooldown
          sawRateLimit = false;
          sawTransientOverload = false;
          sawModelUnavailable = false;
          pendingRotation = null;
          timedOutModels.clear();
          addDiagnosticLog({
            level: 'info',
            category: 'rotation',
            message: `Đã hết thời gian chờ giới hạn phút (${Math.ceil(totalWaitMs / 1000)}s) — tự động tiếp tục xử lý`,
          });
          continue;
        }
      }
    }

    break;
  }

  // All planned tiers & keys have been exhausted!
  const endNowMs = getNow();
  addDiagnosticLog({
    level: 'error',
    category: 'rotation',
    message: `Đã dừng sau ${triedKeyIds.size || orderedCandidates.length} Key & ${triedModels.length} Model (${config.kind})`,
    durationMs: Math.max(0, endNowMs - orchestratorStartedAt),
    detail: (lastRateLimitError ?? lastError)?.rawError || (lastRateLimitError ?? lastError)?.message,
  });
  const validCandidateIds = orderedCandidates
    .filter((c) => !workingState || !isKeyGloballyInvalid(workingState, c.id))
    .map((c) => c.id);
  const allPlannedModels = tierPlan.flatMap((g) => g.models);

  if (lastError?.isTimeout) {
    const timeoutSec = Math.round(
      (lastError.retryAfterSec ? lastError.retryAfterSec * 1000 : TIMEOUT_MEDIA_CHUNK_MS) / 1000
    );
    throw new StudioApiError({
      message: `Hết thời gian chờ phản hồi từ AI (Timeout sau ${timeoutSec}s trên model ${lastError.modelAttempted || 'Gemini'}). Vui lòng kiểm tra kết nối mạng hoặc thử lại.`,
      status: 504,
      detail:
        lastError.detail ||
        `Đã thử ${triedModels.join(' → ')} nhưng vượt quá thời gian chờ phản hồi.`,
      rawError: lastError.rawError,
      rawErrorMessage: lastError.rawErrorMessage,
      isTimeout: true,
      isTransientOverload: false,
      retryAfterSec: timeoutSec,
      exhaustedModels: true,
      triedModels,
      modelAttempted: lastError.modelAttempted,
    });
  }

  if (sawRateLimit) {
    const primaryRateErr = lastRateLimitError ?? lastError;
    if (primaryRateErr?.isQuotaUnallocated) {
      throw new StudioApiError({
        message: QUOTA_UNALLOCATED_MESSAGE,
        detail: QUOTA_UNALLOCATED_DETAIL,
        rawError: primaryRateErr.rawError,
        rawErrorMessage: primaryRateErr.rawErrorMessage || primaryRateErr.detail,
        status: 429,
        isRateLimit: true,
        exhaustedPool: true,
        triedKeyCount: triedKeyIds.size,
        triedModels,
        modelAttempted: primaryRateErr.modelAttempted || allPlannedModels[0],
      });
    }
    const isSystemOnlyPool =
      (!workingState || workingState.keys.length === 0) &&
      orderedCandidates.every((c) => c.id === SYSTEM_KEY_ID);
    const shortestRemainingMs = getEarliestTierRecoveryMs(
      validCandidateIds.length > 0 ? validCandidateIds : orderedCandidates.map((c) => c.id),
      allPlannedModels,
      endNowMs
    );
    const waitSec =
      shortestRemainingMs && shortestRemainingMs > 0
        ? Math.max(1, Math.ceil(shortestRemainingMs / 1000))
        : RPM_COOLDOWN_SEC;

    if (isSystemOnlyPool) {
      throw new StudioApiError({
        message: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
        status: 429,
        detail: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
        rawError: primaryRateErr?.rawError,
        isRateLimit: true,
        retryAfterSec: Math.max(
          SYSTEM_TRIAL_SHORT_429_MIN_WAIT_SEC,
          Math.min(60, primaryRateErr?.retryAfterSec ?? waitSec)
        ),
        exhaustedPool: true,
        triedKeyCount: undefined,
        earliestRecoveryMs: undefined,
        triedModels,
        modelAttempted: primaryRateErr?.modelAttempted || allPlannedModels[0],
      });
    }

    const keyCount = Math.max(1, triedKeyIds.size || orderedCandidates.length);
    const waitLabel = formatCountdownMs(waitSec * 1000);

    throw new StudioApiError({
      message:
        totalAttempts >= maxTotalAttempts
          ? 'Đã dừng thử API để tránh khuếch đại lỗi 429. Hãy kiểm tra quota project/model.'
          : `Các lượt thử API đã gặp giới hạn 429 (${triedModels.join(' → ')}).`,
      status: 429,
      detail: `Thời gian chờ dự kiến: ${waitLabel}. Kiểm tra quota và billing theo project/model trong Google AI Studio.`,
      rawError: primaryRateErr?.rawError,
      isRateLimit: true,
      retryAfterSec: waitSec,
      exhaustedPool: true,
      triedKeyCount: keyCount,
      earliestRecoveryMs: endNowMs + waitSec * 1000,
      triedModels,
      modelAttempted: primaryRateErr?.modelAttempted || allPlannedModels[0],
    });
  }

  const lastErrorIsEmptyOr502 = Boolean(
    lastError && (lastError.status === 502 || lastError.isEmptyModelResponse)
  );
  const lastErrorIsTransientOverload = Boolean(
    lastError &&
      !lastErrorIsEmptyOr502 &&
      (lastError.isTransientOverload || isTransientUnavailableError(lastError))
  );

  if (lastErrorIsEmptyOr502 && lastError) {
    throw new StudioApiError({
      message: lastError.message,
      status: lastError.status,
      detail: lastError.detail,
      rawError: lastError.rawError,
      rawErrorMessage: lastError.rawErrorMessage,
      isRateLimit: false,
      isInvalidKey: false,
      isTransientOverload: false,
      isTtsEmptyAudio: lastError.isTtsEmptyAudio,
      isEmptyModelResponse: lastError.isEmptyModelResponse,
      retryAfterSec: lastError.retryAfterSec,
      exhaustedModels: triedModels.length > 1,
      triedModels,
      modelAttempted: lastError.modelAttempted,
      apiFinishReason: lastError.apiFinishReason,
      blockReason: lastError.blockReason,
      candidatesCount: lastError.candidatesCount,
      rawModelTextSnippet: lastError.rawModelTextSnippet,
      attempts: lastError.attempts,
    });
  }

  if (sawTransientOverload && lastError && lastErrorIsTransientOverload) {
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

  if (lastError) {
    throw new StudioApiError({
      message: lastError.message,
      status: lastError.status,
      detail: lastError.detail,
      rawError: lastError.rawError,
      rawErrorMessage: lastError.rawErrorMessage,
      isRateLimit: lastError.isRateLimit,
      isInvalidKey: lastError.isInvalidKey,
      isTransientOverload: lastError.isTransientOverload,
      isTtsEmptyAudio: lastError.isTtsEmptyAudio,
      isEmptyModelResponse: lastError.isEmptyModelResponse,
      retryAfterSec: lastError.retryAfterSec,
      exhaustedModels: triedModels.length > 1,
      triedModels,
      modelAttempted: lastError.modelAttempted,
      apiFinishReason: lastError.apiFinishReason,
      blockReason: lastError.blockReason,
      candidatesCount: lastError.candidatesCount,
      rawModelTextSnippet: lastError.rawModelTextSnippet,
      attempts: lastError.attempts,
    });
  }

  throw new StudioApiError({
    message: 'Không còn API Key hợp lệ để thực hiện yêu cầu.',
    status: 429,
    isRateLimit: true,
    exhaustedPool: true,
    triedKeyCount: triedKeyIds.size,
  });
}

async function discoverRawModelsForKey(
  customApiKey: string | null,
  signal?: AbortSignal
): Promise<RawGeminiModelInfo[]> {
  if (signal?.aborted) {
    throw createStudioAbortError();
  }
  const cleanKey = customApiKey?.trim() || null;
  if (!cleanKey && !serverHasSystemApiKey) return [];
  try {
    const data = await runAdaptivePersonalOrServer<AvailableModelsApiResponse>(
      cleanKey,
      async (apiKey, sig) => (await loadClientGeminiEngine()).clientListAvailableAnalysisModels(apiKey, sig),
      (apiKey, sig) => postServerJson<AvailableModelsApiResponse>('/api/models/list', {}, apiKey, undefined, sig),
      'models.list',
      TIMEOUT_LIST_TEST_MS,
      signal
    );
    if (Array.isArray(data.rawModels) && data.rawModels.length > 0) {
      return data.rawModels;
    }
    const combinedIds = [
      ...(Array.isArray(data.models) ? data.models : []),
      ...(Array.isArray(data.ttsModels) ? data.ttsModels : []),
    ];
    if (combinedIds.length > 0) {
      return Array.from(new Set(combinedIds)).map((id) => ({
        name: id.startsWith('models/') ? id : `models/${id}`,
        supportedActions: ['generateContent'],
      }));
    }
    return [];
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throw isAbortError(err) ? err : createStudioAbortError();
    }
    return [];
  }
}

async function testGeminiApiKeyViaServerProxy(
  customApiKey: string | null,
  signal?: AbortSignal
): Promise<{ result: TestKeyApiResponse; isVercel404: boolean }> {
  try {
    return await withTimeout(
      async (sig) => {
        const headers = await buildAuthenticatedServerApiHeaders(customApiKey, {
          'Content-Type': 'application/json',
        });
        const res = await fetch('/api/test-key', {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
          signal: sig,
        });
        const rawText = await res.text().catch(() => '');
        let data: TestKeyApiResponse = { ok: false };
        let parsedJson = false;
        try {
          if (rawText.trim()) {
            data = JSON.parse(rawText) as TestKeyApiResponse;
            parsedJson = true;
          }
        } catch {
          parsedJson = false;
        }

        const isVercel404 =
          res.status === 404 &&
          (!parsedJson ||
            /The page could not be found|<!doctype html|<html|Cannot POST \/api\//i.test(rawText));

        if (res.ok && data.ok) {
          return {
            isVercel404: false,
            result: {
              ok: true,
              message: data.message || 'API Key hoạt động tốt!',
            },
          };
        }

        const combinedErr = `${data.error ?? ''} ${data.detail ?? ''} ${data.rawError ?? ''}`;
        const isUnsupportedEndpoint =
          res.status === 404 ||
          /PROXY_GENERATION_DISABLED|generateContent is not supported/i.test(combinedErr);

        return {
          isVercel404,
          result: {
            ok: false,
            code: typeof data.code === 'string' ? data.code : undefined,
            error: data.error || `Kiểm tra API Key thất bại (HTTP ${res.status}).`,
            detail: data.detail,
            rawError: data.rawError,
            isRateLimit: Boolean(data.isRateLimit) || res.status === 429,
            isInvalidKey:
              !isUnsupportedEndpoint &&
              (Boolean(data.isInvalidKey) || res.status === 401 || res.status === 403),
            isTransientOverload: Boolean(data.isTransientOverload) || res.status === 503,
            retryAfterSec: data.retryAfterSec,
          },
        };
      },
      TIMEOUT_LIST_TEST_MS,
      signal,
      'test-key'
    );
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throw isAbortError(err) ? err : createStudioAbortError();
    }
    const isTimeout = err instanceof StudioApiError && err.status === 504;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isVercel404: false,
      result: {
        ok: false,
        error: isTimeout
          ? 'Kiểm tra API Key quá thời gian chờ (10s).'
          : 'Không thể kết nối máy chủ để kiểm tra API Key.',
        detail: msg,
        rawError: sanitizeRawApiError(msg),
        isTransientOverload: isTimeout,
      },
    };
  }
}

export async function testGeminiApiKey(
  customApiKey: string | null,
  signal?: AbortSignal,
  generationModel?: string
): Promise<TestKeyApiResponse> {
  const cleanKey = customApiKey?.trim() || null;
  if (!cleanKey) {
    return (await testGeminiApiKeyViaServerProxy(null, signal)).result;
  }

  const runDirectTest = async (): Promise<TestKeyApiResponse> => {
    try {
      const direct = await withTimeout(
        async (sig) => (await loadClientGeminiEngine()).clientTestGeminiApiKey(cleanKey, sig, generationModel),
        TIMEOUT_LIST_TEST_MS,
        signal,
        'test-key'
      );
      return {
        ok: direct.ok,
        message: direct.message,
        error: direct.error,
        detail: direct.detail,
        rawError: direct.rawError,
        isRateLimit: direct.isRateLimit,
        isInvalidKey: direct.isInvalidKey,
        isTransientOverload: direct.isTransientOverload,
        retryAfterSec: direct.retryAfterSec,
      };
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        throw isAbortError(err) ? err : createStudioAbortError();
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error:
          err instanceof StudioApiError && err.status === 504
            ? 'Kiểm tra API Key quá thời gian chờ (10s).'
            : msg,
        detail: err instanceof StudioApiError ? err.detail : msg,
        rawError: sanitizeRawApiError(msg),
        isTransientOverload: err instanceof StudioApiError ? err.isTransientOverload : false,
      };
    }
  };

  // Manual generation probes are billable/quota-bearing, so apply the same admission guard.
  // A metadata-only bulk test never consumes this budget.
  if (generationModel) {
    if (freeAiProviders.geminiManagedQuota && keyExecutionContext?.canUseServerFreeAi?.()) {
      const strictLock = getStrictManagedProjectLock();
      try {
        const keyBudget=await readManagedGeminiBudget(cleanKey,signal);
        keyExecutionContext.onGeminiBudgetStatus?.(keyBudget.status);
        if (!keyBudget.status.managed) {
          if (strictLock) {
            return {ok:false,error:'Project chưa đăng ký ngân sách Gemini.',code:'GEMINI_BUDGET_UNKNOWN_PROJECT'};
          }
        } else {
          await reserveManagedGeminiBudget(keyBudget.keySha256,generationModel,signal);
        }
      } catch(e) {
        if (isAbortError(e)||signal?.aborted) throw e;
        const err=toStudioApiError(e,'test-key',generationModel);
        if (strictLock) {
          return {ok:false,error:err.message,detail:err.detail,rawError:err.rawError,code:err.code,isRateLimit:err.isRateLimit,retryAfterSec:err.retryAfterSec};
        }
      }
    }
    return runDirectTest();
  }
  if (isBrowserProxyGenerationBlocked) {
    const proxied = await testGeminiApiKeyViaServerProxy(cleanKey, signal);
    if (proxied.isVercel404) {
      isBrowserProxyGenerationBlocked = false;
      return runDirectTest();
    }
    return proxied.result;
  }

  const direct = await runDirectTest();
  if (
    !direct.ok &&
    /PROXY_GENERATION_DISABLED/i.test(`${direct.error ?? ''} ${direct.detail ?? ''} ${direct.rawError ?? ''}`)
  ) {
    isBrowserProxyGenerationBlocked = true;
    const proxied = await testGeminiApiKeyViaServerProxy(cleanKey, signal);
    if (proxied.isVercel404) {
      isBrowserProxyGenerationBlocked = false;
      return direct;
    }
    return proxied.result;
  }
  return direct;
}

export function fetchAvailableAnalysisModels(options?: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<AvailableModelsApiResponse> {
  return executeWithKeyFailover<AvailableModelsApiResponse>(
    async (candidate) => {
      if (options?.forceRefresh) {
        clearDiscoveredModelsCache(candidate.id);
      }
      const personalKey = candidate.apiKey?.trim() || null;
      const res = await runAdaptivePersonalOrServer<AvailableModelsApiResponse>(
        personalKey,
        async (apiKey, sig) => (await loadClientGeminiEngine()).clientListAvailableAnalysisModels(apiKey, sig),
        (apiKey, sig) =>
          postServerJson<AvailableModelsApiResponse>('/api/models/list', {}, apiKey, undefined, sig),
        'fetchAvailableAnalysisModels',
        TIMEOUT_LIST_TEST_MS,
        options?.signal
      );
      const models = Array.isArray(res.models) ? res.models.map(normalizeModelId).filter(Boolean) : [];
      const ttsModels = Array.isArray(res.ttsModels)
        ? res.ttsModels.map(normalizeModelId).filter(Boolean)
        : [];
      if (models.length > 0 || ttsModels.length > 0) {
        setCachedDiscoveredModelsForKey(candidate.id, models, ttsModels);
      }
      return {
        models,
        ttsModels,
        rawModels: res.rawModels,
      };
    },
    undefined,
    undefined,
    options?.signal ? { signal: options.signal } : undefined
  );
}

const TRANSLATE_SCRIPT_CACHE_MAX = 50;
const TRANSLATE_SCRIPT_CACHE_TTL_MS = 30 * 60 * 1000;
const translateScriptCache = new Map<
  string,
  { expiresAt: number; value: TranslateApiResponse }
>();

export function clearTranslateScriptCacheForTesting(): void {
  translateScriptCache.clear();
}

function buildTranslateScriptCacheKey(
  inputText: string,
  context: ScriptContextId,
  voiceMode: 'single' | 'dual',
  analysisModel?: string,
  glossary?: GlossaryEntry[]
): string {
  const activeGlossary = Array.isArray(glossary)
    ? glossary
        .filter((g) => g && g.enabled && g.source?.trim() && g.target?.trim())
        .map((g) => `${g.source.trim()}=>${g.target.trim()}`)
        .sort()
        .join('|')
    : '';
  return [
    context,
    voiceMode,
    normalizeModelId(analysisModel || 'auto'),
    activeGlossary,
    inputText.trim(),
  ].join('\u0001');
}

function cloneTranslateResponse(value: TranslateApiResponse): TranslateApiResponse {
  return {
    ...value,
    lines: Array.isArray(value.lines) ? value.lines.map((l) => ({ ...l })) : [],
    characters: Array.isArray(value.characters)
      ? value.characters.map((c) => ({ ...c }))
      : undefined,
  };
}

export async function translateVietnameseToKhmer(
  inputText: string,
  context: ScriptContextId,
  voiceMode: 'single' | 'dual',
  analysisModel?: string,
  signal?: AbortSignal,
  glossary?: GlossaryEntry[]
): Promise<TranslateApiResponse> {
  const cacheKey = buildTranslateScriptCacheKey(
    inputText,
    context,
    voiceMode,
    analysisModel,
    glossary
  );
  const nowMs = Date.now();
  const cachedEntry = translateScriptCache.get(cacheKey);
  if (cachedEntry && cachedEntry.expiresAt > nowMs) {
    // Refresh LRU order
    translateScriptCache.delete(cacheKey);
    translateScriptCache.set(cacheKey, cachedEntry);
    recordApiQuotaEvent({ provider: 'cacheHit', outcome: 'ok' });
    return cloneTranslateResponse(cachedEntry.value);
  }
  if (cachedEntry) {
    translateScriptCache.delete(cacheKey);
  }

  const result = await runWithOptionalGroqLlmOffload<TranslateApiResponse>(
    'translate-script',
    async (groqKey) => {
      const { translateVietnameseScriptWithGroqLlm } = await import('./groqLlmTranslator');
      const groqRes = await translateVietnameseScriptWithGroqLlm({
        apiKey: groqKey,
        inputText,
        context,
        voiceMode,
        glossary,
        signal,
      });
      return {
        title: groqRes.title,
        contextSummary: groqRes.contextSummary,
        characters: groqRes.characters.map((c) => ({
          name: c.name,
          gender: c.gender === 'female' ? 'Nữ' : 'Nam',
          ageGroup: c.ageGroup,
          socialRole: c.role,
          voiceId: c.voiceName,
          voiceName: c.voiceName,
          actingDirection: c.actingNote,
        })),
        lines: groqRes.lines.map((l) => ({
          characterName: l.characterName,
          khmerText: l.khmerText,
          vietnameseMeaning: l.vietnameseMeaning,
          emotion: l.emotion,
        })),
        modelUsed: groqRes.modelUsed,
        autoFallbackUsed: groqRes.autoFallbackUsed,
      };
    },
    () =>
      executeWithProPriorityAcrossKeys<TranslateApiResponse>(
        (candidate, selectedModel) => {
          const personalKey = candidate.apiKey?.trim() || null;
          return runAdaptivePersonalOrServer<TranslateApiResponse>(
            personalKey,
            async (apiKey, sig) =>
              (await loadClientGeminiEngine()).clientTranslateVietnameseToKhmer(apiKey, {
                inputText,
                context,
                voiceMode,
                analysisModel: selectedModel,
                strictModel: true,
                clientManagedOverload: true,
                glossary,
                signal: sig,
              }) as Promise<TranslateApiResponse>,
            (apiKey, sig) =>
              postServerJson<TranslateApiResponse>(
                '/api/translate',
                {
                  inputText,
                  context,
                  voiceMode,
                  analysisModel: selectedModel,
                  strictModel: true,
                  glossary,
                },
                apiKey,
                selectedModel,
                sig
              ),
            'translate',
            TIMEOUT_TEXT_MS,
            signal,
            selectedModel
          );
        },
        { kind: 'analysis', purpose: 'translate_khmer', preferredModel: analysisModel },
        undefined,
        signal ? { signal } : undefined
      ),
    signal,
    true
  );

  if (Array.isArray(result.lines) && result.lines.length > 0) {
    if (translateScriptCache.size >= TRANSLATE_SCRIPT_CACHE_MAX) {
      const oldestKey = translateScriptCache.keys().next().value;
      if (oldestKey !== undefined) {
        translateScriptCache.delete(oldestKey);
      }
    }
    translateScriptCache.set(cacheKey, {
      expiresAt: Date.now() + TRANSLATE_SCRIPT_CACHE_TTL_MS,
      value: cloneTranslateResponse(result),
    });
  }

  return result;
}

export function autoCastCharacters(
  lines: DialogueLine[],
  context: ScriptContextId,
  voiceMode: 'single' | 'dual',
  characterNames: string[],
  analysisModel?: string,
  signal?: AbortSignal
): Promise<AutoCastApiResponse> {
  const mappedLines = lines.map((l) => ({
    characterName: l.characterName,
    khmerText: l.khmerText,
    vietnameseMeaning: l.vietnameseMeaning,
    emotion: l.emotion,
  }));

  return runWithOptionalGroqLlmOffload<AutoCastApiResponse>(
    'auto-cast',
    async (groqKey) => {
      const { autoCastCharactersWithGroqLlm } = await import('./groqLlmTranslator');
      return autoCastCharactersWithGroqLlm({
        apiKey: groqKey,
        lines: mappedLines,
        context,
        voiceMode,
        characterNames,
        signal,
      });
    },
    () =>
      executeWithProPriorityAcrossKeys<AutoCastApiResponse>(
        (candidate, selectedModel) => {
          const personalKey = candidate.apiKey?.trim() || null;
          return runAdaptivePersonalOrServer<AutoCastApiResponse>(
            personalKey,
            async (apiKey, sig) =>
              (await loadClientGeminiEngine()).clientAutoCastCharacters(apiKey, {
                lines: mappedLines,
                context,
                voiceMode,
                characterNames,
                analysisModel: selectedModel,
                strictModel: true,
                clientManagedOverload: true,
                signal: sig,
              }) as Promise<AutoCastApiResponse>,
            (apiKey, sig) =>
              postServerJson<AutoCastApiResponse>(
                '/api/auto-cast',
                {
                  lines: mappedLines,
                  context,
                  voiceMode,
                  characterNames,
                  analysisModel: selectedModel,
                  strictModel: true,
                },
                apiKey,
                selectedModel,
                sig
              ),
            'auto-cast',
            TIMEOUT_TEXT_MS,
            signal,
            selectedModel
          );
        },
        { kind: 'analysis', purpose: 'general_analysis', preferredModel: analysisModel },
        undefined,
        signal ? { signal } : undefined
      ),
    signal,
    true
  );
}

export function synthesizeSingleLineTts(params: {
  text: string;
  voiceName: string;
  gender?: string;
  style?: string;
  expressive?: boolean;
  ttsModel?: TtsModelId;
  preferFlashTts?: boolean;
  loadBalance?: 'round_robin';
  signal?: AbortSignal;
}): Promise<TtsApiResponse> {
  const { loadBalance, signal, preferFlashTts, ...payload } = params;
  const ttsPurpose: ModelTaskPurpose =
    preferFlashTts === true || (preferFlashTts !== false && isShortTtsExclamation(payload.text))
      ? 'tts_short'
      : 'tts_main';

  return runWithOptionalAzure<TtsApiResponse>(
    'tts-line',
    { text: payload.text, gender: payload.gender },
    () =>
      runWithOptionalPersonalAzureTts(
        [{ text: payload.text, gender: payload.gender }],
        () =>
          executeWithProPriorityAcrossKeys<TtsApiResponse>(
            (candidate, selectedModel, execMeta) => {
              const personalKey = candidate.apiKey?.trim() || null;
              const targetModel = selectedModel || PINNED_TTS_MODELS[0];
              const serverTtsModel =
                !personalKey && (!payload.ttsModel || payload.ttsModel === 'auto')
                  ? ttsPurpose === 'tts_short'
                    ? 'gemini-3.8-flash-lite-tts'
                    : 'auto'
                  : targetModel;
              return runAdaptivePersonalOrServer<TtsApiResponse>(
                personalKey,
                async (apiKey, sig) =>
                  (await loadClientGeminiEngine()).clientSynthesizeSingleLineTts(apiKey, {
                    text: payload.text,
                    voiceName: payload.voiceName,
                    gender: payload.gender,
                    style: payload.style,
                    expressive: payload.expressive,
                    ttsModel: targetModel,
                    pureTextOnly: execMeta.pureTextOnly,
                    strictModel: true,
                    clientManagedOverload: true,
                    signal: sig,
                  }),
                (apiKey, sig) =>
                  postServerJson<TtsApiResponse>(
                    '/api/tts/line',
                    {
                      text: payload.text,
                      voiceName: payload.voiceName,
                      gender: payload.gender,
                      style: payload.style,
                      expressive: payload.expressive,
                      ttsModel: serverTtsModel,
                      pureTextOnly: execMeta.pureTextOnly,
                      strictModel: true,
                    },
                    apiKey,
                    serverTtsModel,
                    sig
                  ),
                'tts/line',
                TIMEOUT_TTS_MS,
                signal,
                targetModel
              );
            },
            { kind: 'tts', purpose: ttsPurpose, preferredModel: payload.ttsModel },
            undefined,
            loadBalance || signal ? { loadBalance, signal } : undefined
          ),
        signal
      ),
    signal
  );
}

export function synthesizeMultiSpeakerTts(params: {
  lines: Array<{ speaker: string; text: string; style?: string }>;
  speakers: Array<{ speaker: string; voiceName: string; gender?: string }>;
  ttsModel?: TtsModelId;
  signal?: AbortSignal;
}): Promise<TtsApiResponse> {
  const personalAzureLines = params.lines.map((line) => ({
    text: line.text,
    gender: params.speakers.find((s) => s.speaker === line.speaker)?.gender,
  }));

  return runWithOptionalAzure<TtsApiResponse>(
    'tts-multispeaker',
    { lines: params.lines, speakers: params.speakers },
    () =>
      runWithOptionalPersonalAzureTts(
        personalAzureLines,
        () =>
          executeWithProPriorityAcrossKeys<TtsApiResponse>(
            (candidate, selectedModel, execMeta) => {
              const personalKey = candidate.apiKey?.trim() || null;
              const targetModel = selectedModel || PINNED_TTS_MODELS[0];
              const serverTtsModel =
                !personalKey && (!params.ttsModel || params.ttsModel === 'auto')
                  ? 'auto'
                  : targetModel;
              return runAdaptivePersonalOrServer<TtsApiResponse>(
                personalKey,
                async (apiKey, sig) =>
                  (await loadClientGeminiEngine()).clientSynthesizeMultiSpeakerTts(apiKey, {
                    lines: params.lines,
                    speakers: params.speakers,
                    ttsModel: targetModel,
                    pureTextOnly: execMeta.pureTextOnly,
                    strictModel: true,
                    clientManagedOverload: true,
                    signal: sig,
                  }),
                (apiKey, sig) =>
                  postServerJson<TtsApiResponse>(
                    '/api/tts/multispeaker',
                    {
                      lines: params.lines,
                      speakers: params.speakers,
                      ttsModel: serverTtsModel,
                      pureTextOnly: execMeta.pureTextOnly,
                      strictModel: true,
                    },
                    apiKey,
                    serverTtsModel,
                    sig
                  ),
                'tts/multispeaker',
                TIMEOUT_TTS_MS,
                params.signal,
                targetModel
              );
            },
            { kind: 'tts', purpose: 'tts_multispeaker', preferredModel: params.ttsModel },
            undefined,
            params.signal ? { signal: params.signal } : undefined
          ),
        params.signal
      ),
    params.signal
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
  purpose?: ModelTaskPurpose;
  speakerContextHint?: string;
  visualKeyframes?: VisualKeyframe[];
  mediaDurationSec?: number;
  glossary?: GlossaryEntry[];
  loadBalance?: 'round_robin';
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<MediaAnalysisApiResponse> {
  return executeWithProPriorityAcrossKeys<MediaAnalysisApiResponse>(
    (candidate, selectedModel) => {
      const personalKey = candidate.apiKey?.trim() || null;
      return runAdaptivePersonalOrServer<MediaAnalysisApiResponse>(
        personalKey,
        async (apiKey, sig) =>
          (await loadClientGeminiEngine()).clientAnalyzeMediaInline(apiKey, {
            mediaBase64: params.mediaBase64,
            mimeType: params.mimeType,
            context: params.context,
            analysisModel: selectedModel,
            forcedSpeakerMode: params.forcedSpeakerMode,
            usedAudioExtraction: params.usedAudioExtraction,
            originalFileSizeBytes: params.originalFileSizeBytes,
            responseFormat: params.responseFormat,
            clientManagedRescue: params.clientManagedRescue,
            excludeModels: params.excludeModels,
            preferStableFallbackModel: params.preferStableFallbackModel,
            purpose: params.purpose ?? 'analyze_short_combined',
            speakerContextHint: params.speakerContextHint,
            visualKeyframes: params.visualKeyframes,
            mediaDurationSec: params.mediaDurationSec,
            glossary: params.glossary,
            strictModel: true,
            clientManagedOverload: true,
            signal: sig,
          }),
        (apiKey, sig) =>
          postServerJson<MediaAnalysisApiResponse>(
            '/api/analyze-media',
            {
              mediaBase64: params.mediaBase64,
              mimeType: params.mimeType,
              context: params.context,
              analysisModel: selectedModel,
              forcedSpeakerMode: params.forcedSpeakerMode,
              usedAudioExtraction: params.usedAudioExtraction,
              originalFileSizeBytes: params.originalFileSizeBytes,
              responseFormat: params.responseFormat,
              clientManagedRescue: params.clientManagedRescue,
              excludeModels: params.excludeModels,
              preferStableFallbackModel: params.preferStableFallbackModel,
              purpose: params.purpose ?? 'analyze_short_combined',
              speakerContextHint: params.speakerContextHint,
              visualKeyframes: params.visualKeyframes,
              mediaDurationSec: params.mediaDurationSec,
              glossary: params.glossary,
              strictModel: true,
            },
            apiKey,
            selectedModel,
            sig
          ),
        'analyze-media',
        params.timeoutMs ?? TIMEOUT_MEDIA_ANALYSIS_MS,
        params.signal,
        selectedModel
      );
    },
    {
      kind: 'analysis',
      purpose: params.purpose ?? 'analyze_short_combined',
      preferredModel: params.analysisModel,
      excludeModels: params.excludeModels,
    },
    undefined,
    params.loadBalance || params.signal
      ? { loadBalance: params.loadBalance, signal: params.signal }
      : undefined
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
  purpose?: ModelTaskPurpose;
  speakerContextHint?: string;
  visualKeyframes?: VisualKeyframe[];
  mediaDurationSec?: number;
  glossary?: GlossaryEntry[];
  signal?: AbortSignal;
}): Promise<MediaAnalysisApiResponse> {
  return executeWithProPriorityAcrossKeys<MediaAnalysisApiResponse>(
    (candidate, selectedModel) => {
      const personalKey = candidate.apiKey?.trim() || null;
      return runAdaptivePersonalOrServer<MediaAnalysisApiResponse>(
        personalKey,
        async (apiKey, sig) =>
          (await loadClientGeminiEngine()).clientAnalyzeMediaFileUpload(apiKey, {
            blob: params.blob,
            mimeType: params.mimeType,
            context: params.context,
            analysisModel: selectedModel,
            forcedSpeakerMode: params.forcedSpeakerMode,
            usedAudioExtraction: params.usedAudioExtraction,
            originalFileSizeBytes: params.originalFileSizeBytes,
            responseFormat: params.responseFormat,
            clientManagedRescue: params.clientManagedRescue,
            excludeModels: params.excludeModels,
            preferStableFallbackModel: params.preferStableFallbackModel,
            purpose: params.purpose ?? 'analyze_short_combined',
            speakerContextHint: params.speakerContextHint,
            visualKeyframes: params.visualKeyframes,
            mediaDurationSec: params.mediaDurationSec,
            glossary: params.glossary,
            strictModel: true,
            clientManagedOverload: true,
            signal: sig,
          }),
        async (apiKey, sig) => postServerJson<MediaAnalysisApiResponse>(
          '/api/analyze-media',
          {
            mediaBase64: await encodeProxyMediaBlob(params.blob),
            mimeType: params.mimeType,
            context: params.context,
            analysisModel: selectedModel,
            forcedSpeakerMode: params.forcedSpeakerMode,
            usedAudioExtraction: params.usedAudioExtraction,
            originalFileSizeBytes: params.originalFileSizeBytes,
            responseFormat: params.responseFormat,
            clientManagedRescue: params.clientManagedRescue,
            excludeModels: params.excludeModels,
            preferStableFallbackModel: params.preferStableFallbackModel,
            purpose: params.purpose ?? 'analyze_short_combined',
            speakerContextHint: params.speakerContextHint,
            visualKeyframes: params.visualKeyframes,
            mediaDurationSec: params.mediaDurationSec,
            glossary: params.glossary,
            strictModel: true,
          },
          apiKey, selectedModel, sig
        ),
        'analyze-media/upload',
        TIMEOUT_MEDIA_ANALYSIS_MS,
        params.signal,
        selectedModel
      );
    },
    {
      kind: 'analysis',
      purpose: params.purpose ?? 'analyze_short_combined',
      preferredModel: params.analysisModel,
      excludeModels: params.excludeModels,
    },
    undefined,
    params.signal ? { signal: params.signal } : undefined
  );
}

/**
 * Stage 1A: Fast Flash audio hearing, timestamps & speaker diarization.
 */
export function transcribeMediaAudioInline(params: {
  mediaBase64: string;
  mimeType: string;
  analysisModel?: string;
  forcedSpeakerMode?: SpeakerDetectionMode;
  speakerContextHint?: string;
  mediaDurationSec?: number;
  visualKeyframes?: VisualKeyframe[];
  loadBalance?: 'round_robin';
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<TranscribedMediaStageResult> {
  return executeWithProPriorityAcrossKeys<TranscribedMediaStageResult>(
    (candidate, selectedModel) => {
      const personalKey = candidate.apiKey?.trim() || null;
      return runAdaptivePersonalOrServer<TranscribedMediaStageResult>(
        personalKey,
        async (apiKey, sig) =>
          (await loadClientGeminiEngine()).clientTranscribeMediaAudioInline(apiKey, {
            mediaBase64: params.mediaBase64,
            mimeType: params.mimeType,
            analysisModel: selectedModel,
            forcedSpeakerMode: params.forcedSpeakerMode,
            speakerContextHint: params.speakerContextHint,
            visualKeyframes: params.visualKeyframes,
            strictModel: true,
            clientManagedOverload: true,
            signal: sig,
          }),
        (apiKey, sig) =>
          postServerJson<TranscribedMediaStageResult>(
            '/api/transcribe-media',
            {
              mediaBase64: params.mediaBase64,
              mimeType: params.mimeType,
              analysisModel: selectedModel,
              forcedSpeakerMode: params.forcedSpeakerMode,
              speakerContextHint: params.speakerContextHint,
              mediaDurationSec: params.mediaDurationSec,
              visualKeyframes: params.visualKeyframes,
              strictModel: true,
            },
            apiKey,
            selectedModel,
            sig
          ),
        'transcribe-media',
        params.timeoutMs ?? TIMEOUT_MEDIA_ANALYSIS_MS,
        params.signal,
        selectedModel
      );
    },
    {
      kind: 'analysis',
      purpose: 'transcribe_diarize',
      preferredModel: params.analysisModel,
    },
    undefined,
    params.loadBalance || params.signal
      ? { loadBalance: params.loadBalance, signal: params.signal }
      : undefined
  );
}

/**
 * Stage 1B: Colloquial Khmer translation & editing.
 */
export function translateTranscriptToKhmer(params: {
  transcript: TranscribedMediaStageResult;
  context: ScriptContextId;
  analysisModel?: string;
  speakerContextHint?: string;
  glossary?: GlossaryEntry[];
  inferCharactersFromTranscript?: boolean;
  visualKeyframes?: VisualKeyframe[];
  forcedSpeakerMode?: 'single' | 'duo';
  loadBalance?: 'round_robin';
  signal?: AbortSignal;
}): Promise<MediaAnalysisApiResponse> {
  // Preserve 1-4 speaker detection via Gemini + keyframes when inferring multi-speaker from Groq STT.
  // Only allow proactive Groq LLM offload when speakers are already diarized or single-speaker mode is forced;
  // Groq LLM still rescues automatically if Gemini hits 429/overload/timeout.
  const allowProactiveGroqOffload =
    !params.inferCharactersFromTranscript || params.forcedSpeakerMode === 'single';

  return runWithOptionalAzure<MediaAnalysisApiResponse>(
    'translate-transcript',
    { transcript: params.transcript },
    () =>
      runWithOptionalGroqLlmOffload<MediaAnalysisApiResponse>(
        'translate-transcript',
        async (groqKey) => {
          const { translateTranscriptWithGroqLlm } = await import('./groqLlmTranslator');
          return translateTranscriptWithGroqLlm({
            apiKey: groqKey,
            transcript: params.transcript,
            context: params.context,
            glossary: params.glossary,
            speakerContextHint: params.speakerContextHint,
            signal: params.signal,
          });
        },
        () =>
          executeWithProPriorityAcrossKeys<MediaAnalysisApiResponse>(
            (candidate, selectedModel) => {
              const personalKey = candidate.apiKey?.trim() || null;
              return runAdaptivePersonalOrServer<MediaAnalysisApiResponse>(
                personalKey,
                async (apiKey, sig) =>
                  (await loadClientGeminiEngine()).clientTranslateTranscriptToKhmer(apiKey, {
                    transcript: params.transcript,
                    context: params.context,
                    analysisModel: selectedModel,
                    speakerContextHint: params.speakerContextHint,
                    glossary: params.glossary,
                    inferCharactersFromTranscript: params.inferCharactersFromTranscript,
                    visualKeyframes: params.visualKeyframes,
                    forcedSpeakerMode: params.forcedSpeakerMode,
                    strictModel: true,
                    clientManagedOverload: true,
                    signal: sig,
                  }),
                (apiKey, sig) =>
                  postServerJson<MediaAnalysisApiResponse>(
                    '/api/translate-transcript',
                    {
                      transcript: params.transcript,
                      context: params.context,
                      analysisModel: selectedModel,
                      speakerContextHint: params.speakerContextHint,
                      glossary: params.glossary,
                      inferCharactersFromTranscript: params.inferCharactersFromTranscript,
                      visualKeyframes: params.visualKeyframes,
                      forcedSpeakerMode: params.forcedSpeakerMode,
                      strictModel: true,
                    },
                    apiKey,
                    selectedModel,
                    sig
                  ),
                'translate-transcript',
                TIMEOUT_TEXT_MS,
                params.signal,
                selectedModel
              );
            },
            {
              kind: 'analysis',
              purpose: 'translate_khmer',
              preferredModel: params.analysisModel,
            },
            undefined,
            params.loadBalance || params.signal
              ? { loadBalance: params.loadBalance, signal: params.signal }
              : undefined
          ),
        params.signal,
        allowProactiveGroqOffload
      ),
    params.signal
  );
}

export function detectMediaSpeakersInline(params: {
  mediaBase64: string;
  mimeType: string;
  analysisModel?: string;
  visualKeyframes?: VisualKeyframe[];
  signal?: AbortSignal;
}): Promise<SpeakerDetectionApiResponse> {
  return executeWithProPriorityAcrossKeys<SpeakerDetectionApiResponse>(
    (candidate, selectedModel) => {
      const personalKey = candidate.apiKey?.trim() || null;
      return runAdaptivePersonalOrServer<SpeakerDetectionApiResponse>(
        personalKey,
        async (apiKey, sig) =>
          (await loadClientGeminiEngine()).clientDetectMediaSpeakersInline(apiKey, {
            mediaBase64: params.mediaBase64,
            mimeType: params.mimeType,
            analysisModel: selectedModel,
            visualKeyframes: params.visualKeyframes,
            strictModel: true,
            clientManagedOverload: true,
            signal: sig,
          }),
        (apiKey, sig) =>
          postServerJson<SpeakerDetectionApiResponse>(
            '/api/detect-speakers',
            {
              mediaBase64: params.mediaBase64,
              mimeType: params.mimeType,
              analysisModel: selectedModel,
              visualKeyframes: params.visualKeyframes,
              strictModel: true,
            },
            apiKey,
            selectedModel,
            sig
          ),
        'detect-speakers',
        TIMEOUT_MEDIA_ANALYSIS_MS,
        params.signal,
        selectedModel
      );
    },
    { kind: 'analysis', purpose: 'transcribe_diarize', preferredModel: params.analysisModel },
    undefined,
    params.signal ? { signal: params.signal } : undefined
  );
}

export function detectMediaSpeakersFileUpload(params: {
  blob: Blob;
  mimeType: string;
  fileName: string;
  analysisModel?: string;
  visualKeyframes?: VisualKeyframe[];
  signal?: AbortSignal;
}): Promise<SpeakerDetectionApiResponse> {
  return executeWithProPriorityAcrossKeys<SpeakerDetectionApiResponse>(
    (candidate, selectedModel) => {
      const personalKey = candidate.apiKey?.trim() || null;
      return runAdaptivePersonalOrServer<SpeakerDetectionApiResponse>(
        personalKey,
        async (apiKey, sig) =>
          (await loadClientGeminiEngine()).clientDetectMediaSpeakersFileUpload(apiKey, {
            blob: params.blob,
            mimeType: params.mimeType,
            analysisModel: selectedModel,
            visualKeyframes: params.visualKeyframes,
            strictModel: true,
            clientManagedOverload: true,
            signal: sig,
          }),
        async (apiKey, sig) =>
          postServerJson<SpeakerDetectionApiResponse>(
            '/api/detect-speakers',
            { mediaBase64: await encodeProxyMediaBlob(params.blob), mimeType: params.mimeType,
              analysisModel: selectedModel, visualKeyframes: params.visualKeyframes, strictModel: true },
            apiKey, selectedModel, sig
          ),
        'detect-speakers/upload',
        TIMEOUT_MEDIA_ANALYSIS_MS,
        params.signal,
        selectedModel
      );
    },
    { kind: 'analysis', purpose: 'transcribe_diarize', preferredModel: params.analysisModel },
    undefined,
    params.signal ? { signal: params.signal } : undefined
  );
}
