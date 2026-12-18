/**
 * Shared server-side Demucs AI Vocal Separation engine for both Express (`server.ts`)
 * and Vercel Serverless (`api/remove-vocals.ts`).
 *
 * Uses Replicate Files API (`POST /v1/files`) + cached `latest_version.id` (6h RAM TTL)
 * on `cjwbw/demucs` (fallback `ryan5453/demucs`) with `stem: "vocals"`,
 * `output_format: "mp3"`, `mp3_bitrate: 96` so both upload & response stay well under
 * Vercel Serverless's 4.5 MB payload limit while preserving full music/SFX in `no_vocals`.
 */

import crypto from 'node:crypto';
import { notifyReplicateOutOfCredit } from './telegramNotifier.ts';

export const MAX_VOCAL_REMOVAL_BYTES = 20 * 1024 * 1024; // 20 MB binary ceiling
export const MAX_DIRECT_BINARY_RESPONSE_BYTES = 4_100_000; // Safe ceiling under Vercel 4.5 MB response limit
const MAX_DATA_URI_FALLBACK_BYTES = 1.5 * 1024 * 1024; // Only fallback to data URI below 1.5 MB
const MAX_DOWNLOADED_STEM_BYTES = 35 * 1024 * 1024; // 35 MB safety cap
const POLL_INTERVAL_MS = 1500;
const DEFAULT_MAX_POLL_DURATION_MS = 90_000;
const SINGLE_FETCH_TIMEOUT_MS = 25_000;
const VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours in-RAM cache
const MAX_REPLICATE_ERROR_CHARS = 300;

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/ogg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
  'audio/flac',
]);

const DEMUCS_MODELS = ['cjwbw/demucs', 'ryan5453/demucs'] as const;

interface CachedModelVersion {
  versionId: string;
  cachedAtMs: number;
}

const modelVersionCache = new Map<string, CachedModelVersion>();

export function clearDemucsVersionCache(): void {
  modelVersionCache.clear();
}

export interface VocalRemovalRequest {
  audioBuffer: Buffer;
  mimeType: string;
}

export interface VocalRemovalRunOptions {
  maxPollMs?: number;
  /** When false, skips Base64 encoding to halve RAM when returning binary or direct URL. Defaults to true. */
  includeBase64?: boolean;
  /** Optional direct-binary byte cap (e.g. 4_100_000 on Vercel); if Content-Length exceeds it and includeBase64 is false, skips server-side download and returns `noVocalsUrl`. */
  maxDirectBinaryBytes?: number;
}

export const DEMUCS_PREDICTION_ID_REGEX = /^[a-zA-Z0-9_-]{4,80}$/;

export interface VocalRemovalSuccess {
  ok: true;
  pending?: false;
  audioBase64: string;
  audioBuffer?: Buffer;
  noVocalsUrl?: string;
  mimeType: string;
  engine: 'demucs';
}

export interface VocalRemovalPending {
  ok: true;
  pending: true;
  predictionId: string;
  engine: 'demucs';
}

export interface VocalRemovalFailure {
  ok: false;
  status: number;
  code:
    | 'VOCAL_API_NOT_CONFIGURED'
    | 'INVALID_AUDIO_PAYLOAD'
    | 'PAYLOAD_TOO_LARGE'
    | 'DEMUCS_FAILED'
    | 'DEMUCS_TIMEOUT';
  error: string;
  /** True when the failure happened before Replicate accepted/started a GPU prediction (safe to refund rate-limit quota). */
  failedBeforeGpu?: boolean;
}

export type VocalRemovalResult =
  | VocalRemovalSuccess
  | VocalRemovalPending
  | VocalRemovalFailure;

class ReplicateApiError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ReplicateApiError';
    this.status = status;
  }
}

export function hasConfiguredVocalRemovalApi(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(env.REPLICATE_API_TOKEN?.trim());
}

/**
 * Returns true when the caller explicitly requests raw binary audio (`Accept: audio/mpeg` or `audio/*`),
 * allowing `/api/remove-vocals` to stream binary bytes directly and avoid 33% Base64 JSON overhead on Vercel.
 */
export function wantsBinaryAudioResponse(
  acceptHeader: string | string[] | undefined
): boolean {
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(',') : acceptHeader || '';
  return /(?:^|[,\s])audio\/(?:mpeg|mp3|\*)(?=$|[\s;,])/i.test(raw);
}

export function normalizeAudioMimeType(rawMime?: string | null): string {
  const cleaned = (rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (ALLOWED_AUDIO_MIMES.has(cleaned)) {
    return cleaned === 'audio/x-wav' || cleaned === 'audio/wave' ? 'audio/wav' : cleaned;
  }
  return 'audio/wav';
}

function getFileExtensionForMime(mimeType: string): string {
  if (mimeType === 'audio/mpeg' || mimeType === 'audio/mp3') return 'mp3';
  if (mimeType === 'audio/ogg') return 'ogg';
  if (mimeType === 'audio/flac') return 'flac';
  if (mimeType === 'audio/webm') return 'webm';
  if (mimeType === 'audio/mp4' || mimeType === 'audio/x-m4a' || mimeType === 'audio/aac') {
    return 'm4a';
  }
  return 'wav';
}

/**
 * Validates that outbound poll/download/file URLs returned by Replicate strictly target
 * HTTPS Replicate hosts (blocks private networks, localhost, and non-Replicate origins).
 */
export function isAllowedReplicateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'api.replicate.com' ||
      host === 'replicate.delivery' ||
      host.endsWith('.replicate.delivery') ||
      host.endsWith('.replicate.com')
    );
  } catch {
    return false;
  }
}

export function extractNoVocalsUrlFromOutput(output: unknown): string | null {
  if (!output) return null;
  if (typeof output === 'string' && output.startsWith('https://')) {
    return output;
  }
  if (Array.isArray(output)) {
    for (const item of output) {
      if (typeof item === 'string' && /no_vocals|accompaniment|other/i.test(item)) {
        return item;
      }
    }
    const lastUrl = [...output]
      .reverse()
      .find((i) => typeof i === 'string' && i.startsWith('https://'));
    return typeof lastUrl === 'string' ? lastUrl : null;
  }
  if (typeof output === 'object') {
    const obj = output as Record<string, unknown>;
    const candidateKeys = ['no_vocals', 'accompaniment', 'instrumental', 'other'];
    for (const key of candidateKeys) {
      const val = obj[key];
      if (typeof val === 'string' && val.startsWith('https://')) {
        return val;
      }
    }
  }
  return null;
}

function guessMimeFromUrlOrHeader(url: string, contentTypeHeader?: string | null): string {
  const headerMime = (contentTypeHeader || '').split(';')[0].trim().toLowerCase();
  if (headerMime.startsWith('audio/')) {
    return normalizeAudioMimeType(headerMime);
  }
  const lower = url.toLowerCase();
  if (lower.includes('.mp3')) return 'audio/mpeg';
  if (lower.includes('.flac')) return 'audio/flac';
  if (lower.includes('.ogg')) return 'audio/ogg';
  return 'audio/wav';
}

function sanitizeAndTrimReplicateError(rawText: string, status: number): string {
  const scrubbed = rawText
    .replace(/\br8_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!scrubbed) {
    return `Replicate HTTP ${status}`;
  }
  const clipped =
    scrubbed.length > MAX_REPLICATE_ERROR_CHARS
      ? `${scrubbed.slice(0, MAX_REPLICATE_ERROR_CHARS - 1)}…`
      : scrubbed;
  return `Replicate HTTP ${status}: ${clipped}`;
}

async function readTrimmedErrorText(res: Response): Promise<string> {
  try {
    const raw = await res.text();
    return sanitizeAndTrimReplicateError(raw, res.status);
  } catch {
    return `Replicate HTTP ${res.status}`;
  }
}

function isNonRetryableAccountStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = SINGLE_FETCH_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Uploads the raw audio Buffer to Replicate Files API (`POST /v1/files`) and returns
 * the hosted `urls.get` URL. Only falls back to an inline data URI if upload fails
 * AND the audio is `< 1.5 MB` (never falls back on 401/402/403/429 account errors).
 */
async function resolveReplicateAudioInputUrl(
  token: string,
  audioBuffer: Buffer,
  safeMime: string
): Promise<string> {
  let uploadFailure: ReplicateApiError | null = null;

  try {
    const form = new FormData();
    const bytesCopy = new Uint8Array(audioBuffer.byteLength);
    bytesCopy.set(audioBuffer);
    const blob = new Blob([bytesCopy], { type: safeMime });
    form.append('content', blob, `input.${getFileExtensionForMime(safeMime)}`);

    const uploadRes = await fetchWithTimeout(
      'https://api.replicate.com/v1/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        body: form,
      },
      SINGLE_FETCH_TIMEOUT_MS
    );

    if (uploadRes.ok) {
      const fileJson = (await uploadRes.json()) as { urls?: { get?: unknown } };
      const hostedUrl = typeof fileJson?.urls?.get === 'string' ? fileJson.urls.get.trim() : '';
      if (hostedUrl && isAllowedReplicateUrl(hostedUrl)) {
        return hostedUrl;
      }
      uploadFailure = new ReplicateApiError(
        502,
        'Replicate Files API không trả về đường dẫn tệp âm thanh hợp lệ.'
      );
    } else {
      const detail = await readTrimmedErrorText(uploadRes);
      uploadFailure = new ReplicateApiError(uploadRes.status, detail);
      if (isNonRetryableAccountStatus(uploadRes.status)) {
        throw uploadFailure;
      }
    }
  } catch (err) {
    if (err instanceof ReplicateApiError && isNonRetryableAccountStatus(err.status)) {
      throw err;
    }
    if (err instanceof ReplicateApiError) {
      uploadFailure = err;
    } else {
      uploadFailure = new ReplicateApiError(
        502,
        err instanceof Error ? err.message : 'Lỗi tải âm thanh lên Replicate Files API.'
      );
    }
  }

  // Only allow inline base64 data URI fallback when buffer is small (< 1.5 MB)
  if (audioBuffer.length < MAX_DATA_URI_FALLBACK_BYTES) {
    return `data:${safeMime};base64,${audioBuffer.toString('base64')}`;
  }

  throw (
    uploadFailure ??
    new ReplicateApiError(502, 'Không thể tải tệp âm thanh lên Replicate Files API.')
  );
}

async function resolveDemucsModelVersionId(
  token: string,
  modelSlug: string
): Promise<string> {
  const cached = modelVersionCache.get(modelSlug);
  if (cached && Date.now() - cached.cachedAtMs < VERSION_CACHE_TTL_MS) {
    return cached.versionId;
  }

  const [owner, name] = modelSlug.split('/');
  const metaRes = await fetchWithTimeout(
    `https://api.replicate.com/v1/models/${owner}/${name}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    },
    SINGLE_FETCH_TIMEOUT_MS
  );

  if (!metaRes.ok) {
    const detail = await readTrimmedErrorText(metaRes);
    throw new ReplicateApiError(metaRes.status, detail);
  }

  const meta = (await metaRes.json()) as { latest_version?: { id?: unknown } };
  const versionId =
    typeof meta?.latest_version?.id === 'string' ? meta.latest_version.id.trim() : '';
  if (!versionId) {
    throw new ReplicateApiError(
      502,
      `Không tìm thấy latest_version.id hợp lệ cho model ${modelSlug}.`
    );
  }

  modelVersionCache.set(modelSlug, {
    versionId,
    cachedAtMs: Date.now(),
  });
  return versionId;
}

interface ReplicatePredictionPayload {
  id?: string;
  status?: string;
  output?: unknown;
  urls?: { get?: string };
  error?: unknown;
}

async function createDemucsPrediction(
  token: string,
  audioUrl: string,
  maxPollMs: number,
  startedAt: number
): Promise<ReplicatePredictionPayload> {
  let lastError: ReplicateApiError | null = null;

  for (const modelSlug of DEMUCS_MODELS) {
    let versionId: string;
    try {
      versionId = await resolveDemucsModelVersionId(token, modelSlug);
    } catch (err) {
      if (err instanceof ReplicateApiError) {
        lastError = err;
        if (isNonRetryableAccountStatus(err.status)) {
          throw err;
        }
        continue;
      }
      lastError = new ReplicateApiError(
        502,
        err instanceof Error ? err.message : `Lỗi lấy phiên bản ${modelSlug}`
      );
      continue;
    }

    // Dynamically reserve 8s for download & response serialization inside Vercel's maxDuration budget
    const elapsedMs = Date.now() - startedAt;
    const remainingTotalMs = Math.max(0, maxPollMs - elapsedMs);
    const remainingForWaitMs = Math.max(0, remainingTotalMs - 8_000);
    const preferWaitSec = Math.min(50, Math.max(5, Math.floor(remainingForWaitMs / 1000)));
    const createFetchTimeoutMs = Math.max(
      6_000,
      Math.min(preferWaitSec * 1000 + 4_000, Math.max(6_000, remainingTotalMs - 4_000))
    );

    const res = await fetchWithTimeout(
      'https://api.replicate.com/v1/predictions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Prefer: `wait=${preferWaitSec}`,
        },
        body: JSON.stringify({
          version: versionId,
          input: {
            audio: audioUrl,
            stem: 'vocals',
            output_format: 'mp3',
            mp3_bitrate: 96,
          },
        }),
      },
      createFetchTimeoutMs
    );

    if (res.ok) {
      return (await res.json()) as ReplicatePredictionPayload;
    }

    const detail = await readTrimmedErrorText(res);
    lastError = new ReplicateApiError(res.status, detail);

    if (res.status === 404 || res.status === 422) {
      // Cached version may be stale or model schema changed — evict before trying fallback model
      modelVersionCache.delete(modelSlug);
    }
    if (isNonRetryableAccountStatus(res.status)) {
      throw lastError;
    }
  }

  throw (
    lastError ??
    new ReplicateApiError(502, 'Không thể khởi tạo tác vụ tách giọng Demucs trên Replicate.')
  );
}

/**
 * Parses either a JSON body `{ audioBase64, mimeType }` or raw Buffer payload (`<= 20 MB`).
 */
export function parseVocalRemovalInput(params: {
  rawBuffer?: Buffer | null;
  jsonBody?: { audioBase64?: unknown; mimeType?: unknown } | null;
  contentTypeHeader?: string | null;
}): { ok: true; data: VocalRemovalRequest } | { ok: false; failure: VocalRemovalFailure } {
  const { rawBuffer, jsonBody, contentTypeHeader } = params;

  if (rawBuffer && Buffer.isBuffer(rawBuffer) && rawBuffer.length > 0) {
    if (rawBuffer.length > MAX_VOCAL_REMOVAL_BYTES) {
      return {
        ok: false,
        failure: {
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'File âm thanh vượt quá giới hạn 20 MB cho tách giọng AI.',
        },
      };
    }
    return {
      ok: true,
      data: {
        audioBuffer: rawBuffer,
        mimeType: normalizeAudioMimeType(contentTypeHeader),
      },
    };
  }

  const rawBase64 = typeof jsonBody?.audioBase64 === 'string' ? jsonBody.audioBase64.trim() : '';
  if (!rawBase64) {
    return {
      ok: false,
      failure: {
        ok: false,
        status: 400,
        code: 'INVALID_AUDIO_PAYLOAD',
        error: 'Thiếu dữ liệu âm thanh audioBase64 hợp lệ.',
      },
    };
  }

  const stripped = rawBase64.replace(/^data:[^;]+;base64,/, '').trim();
  const approxDecodedBytes = Math.floor((stripped.length * 3) / 4);
  if (approxDecodedBytes <= 0) {
    return {
      ok: false,
      failure: {
        ok: false,
        status: 400,
        code: 'INVALID_AUDIO_PAYLOAD',
        error: 'Dữ liệu âm thanh rỗng.',
      },
    };
  }
  if (approxDecodedBytes > MAX_VOCAL_REMOVAL_BYTES) {
    return {
      ok: false,
      failure: {
        ok: false,
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        error: 'File âm thanh vượt quá giới hạn 20 MB cho tách giọng AI.',
      },
    };
  }

  const decoded = Buffer.from(stripped, 'base64');
  if (decoded.length === 0 || decoded.length > MAX_VOCAL_REMOVAL_BYTES) {
    return {
      ok: false,
      failure: {
        ok: false,
        status: decoded.length > MAX_VOCAL_REMOVAL_BYTES ? 413 : 400,
        code:
          decoded.length > MAX_VOCAL_REMOVAL_BYTES
            ? 'PAYLOAD_TOO_LARGE'
            : 'INVALID_AUDIO_PAYLOAD',
        error:
          decoded.length > MAX_VOCAL_REMOVAL_BYTES
            ? 'File âm thanh vượt quá giới hạn 20 MB.'
            : 'Không thể giải mã dữ liệu Base64 âm thanh.',
      },
    };
  }

  const mime = normalizeAudioMimeType(
    typeof jsonBody?.mimeType === 'string' ? jsonBody.mimeType : contentTypeHeader
  );
  return {
    ok: true,
    data: {
      audioBuffer: decoded,
      mimeType: mime,
    },
  };
}

async function finalizeSucceededDemucsPrediction(
  prediction: ReplicatePredictionPayload,
  options: {
    includeBase64: boolean;
    maxDirectBinaryBytes?: number;
    remainingDownloadMs: number;
  }
): Promise<VocalRemovalSuccess | VocalRemovalFailure> {
  const noVocalsUrl = extractNoVocalsUrlFromOutput(prediction.output);
  if (!noVocalsUrl || !isAllowedReplicateUrl(noVocalsUrl)) {
    return {
      ok: false,
      status: 502,
      code: 'DEMUCS_FAILED',
      error: 'Demucs không trả về đường dẫn track no_vocals hợp lệ.',
    };
  }

  const downloadRes = await fetchWithTimeout(
    noVocalsUrl,
    { method: 'GET' },
    Math.max(4_000, Math.min(30_000, options.remainingDownloadMs))
  );
  if (!downloadRes.ok) {
    const detail = await readTrimmedErrorText(downloadRes);
    return {
      ok: false,
      status: downloadRes.status,
      code: 'DEMUCS_FAILED',
      error: detail,
    };
  }

  const outMime = guessMimeFromUrlOrHeader(noVocalsUrl, downloadRes.headers.get('content-type'));
  const contentLength = Number(downloadRes.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOADED_STEM_BYTES) {
    return {
      ok: false,
      status: 502,
      code: 'DEMUCS_FAILED',
      error: 'File nhạc nền trả về từ Demucs vượt kích thước tối đa cho phép.',
    };
  }

  // If caller can consume a direct Replicate URL and file exceeds Vercel's binary response cap,
  // skip buffering the whole file in serverless RAM and return `noVocalsUrl` immediately.
  if (
    !options.includeBase64 &&
    options.maxDirectBinaryBytes &&
    Number.isFinite(contentLength) &&
    contentLength > options.maxDirectBinaryBytes
  ) {
    try {
      await downloadRes.body?.cancel();
    } catch {
      // Ignore stream cancellation errors
    }
    return {
      ok: true,
      audioBase64: '',
      noVocalsUrl,
      mimeType: outMime,
      engine: 'demucs',
    };
  }

  const arrayBuf = await downloadRes.arrayBuffer();
  if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_DOWNLOADED_STEM_BYTES) {
    return {
      ok: false,
      status: 502,
      code: 'DEMUCS_FAILED',
      error: 'Dữ liệu file no_vocals trả về từ Demucs không hợp lệ.',
    };
  }

  const outBuffer = Buffer.from(arrayBuf);

  return {
    ok: true,
    audioBase64: options.includeBase64 ? outBuffer.toString('base64') : '',
    audioBuffer: outBuffer,
    noVocalsUrl,
    mimeType: outMime,
    engine: 'demucs',
  };
}

function buildPendingOrTimeoutResult(
  prediction: ReplicatePredictionPayload,
  maxPollMs: number
): VocalRemovalPending | VocalRemovalFailure {
  const status = typeof prediction.status === 'string' ? prediction.status.toLowerCase() : '';
  const predId = typeof prediction.id === 'string' ? prediction.id.trim() : '';
  if (
    (status === 'starting' || status === 'processing') &&
    DEMUCS_PREDICTION_ID_REGEX.test(predId)
  ) {
    return {
      ok: true,
      pending: true,
      predictionId: predId,
      engine: 'demucs',
    };
  }
  return {
    ok: false,
    status: 504,
    code: 'DEMUCS_TIMEOUT',
    error: `Tác vụ tách giọng AI Demucs vượt quá thời gian chờ (${Math.round(maxPollMs / 1000)} giây).`,
  };
}

/**
 * Polls an existing Replicate Demucs prediction by ID (for async 202 polling without Vercel 60s timeout).
 * Strictly validates `predictionId` against `/^[a-zA-Z0-9_-]{4,80}$/` to prevent path injection / SSRF.
 */
export async function pollDemucsPredictionById(
  predictionId: string,
  env: Record<string, string | undefined> = process.env,
  options: VocalRemovalRunOptions = {}
): Promise<VocalRemovalResult> {
  const token = env.REPLICATE_API_TOKEN?.trim();
  if (!token) {
    return {
      ok: false,
      status: 501,
      code: 'VOCAL_API_NOT_CONFIGURED',
      error: 'REPLICATE_API_TOKEN chưa được cấu hình trên máy chủ.',
    };
  }

  const cleanId = typeof predictionId === 'string' ? predictionId.trim() : '';
  if (!DEMUCS_PREDICTION_ID_REGEX.test(cleanId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AUDIO_PAYLOAD',
      error: 'Mã tiến trình Demucs (predictionId) không hợp lệ.',
    };
  }

  const includeBase64 = options.includeBase64 !== false;
  const maxDirectBinaryBytes =
    typeof options.maxDirectBinaryBytes === 'number' &&
    Number.isFinite(options.maxDirectBinaryBytes) &&
    options.maxDirectBinaryBytes > 0
      ? options.maxDirectBinaryBytes
      : undefined;

  try {
    const pollUrl = `https://api.replicate.com/v1/predictions/${cleanId}`;
    const pollRes = await fetchWithTimeout(
      pollUrl,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      SINGLE_FETCH_TIMEOUT_MS
    );

    if (!pollRes.ok) {
      const detail = await readTrimmedErrorText(pollRes);
      if (pollRes.status === 402) {
        await notifyReplicateOutOfCredit({ source: 'demucs', detail }, env);
      }
      return {
        ok: false,
        status: pollRes.status,
        code: 'DEMUCS_FAILED',
        error: detail,
      };
    }

    const prediction = (await pollRes.json()) as ReplicatePredictionPayload;
    const status = typeof prediction.status === 'string' ? prediction.status.toLowerCase() : '';

    if (status === 'starting' || status === 'processing') {
      return {
        ok: true,
        pending: true,
        predictionId: cleanId,
        engine: 'demucs',
      };
    }

    if (status !== 'succeeded') {
      return {
        ok: false,
        status: 502,
        code: 'DEMUCS_FAILED',
        error:
          typeof prediction.error === 'string' && prediction.error.trim()
            ? sanitizeAndTrimReplicateError(prediction.error, 502)
            : `Tác vụ Demucs kết thúc với trạng thái: ${prediction.status || 'failed'}.`,
      };
    }

    return await finalizeSucceededDemucsPrediction(prediction, {
      includeBase64,
      maxDirectBinaryBytes,
      remainingDownloadMs: 25_000,
    });
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: 'DEMUCS_FAILED',
      error: err instanceof Error ? err.message : 'Lỗi kiểm tra trạng thái tách giọng AI Demucs.',
    };
  }
}

/**
 * Runs 2-stem AI Demucs vocal separation on Replicate and returns the `no_vocals` MP3 track
 * (or `{ ok: true, pending: true, predictionId }` if still processing at `maxPollMs` so client can poll).
 */
export async function runDemucsVocalRemoval(
  input: VocalRemovalRequest,
  env: Record<string, string | undefined> = process.env,
  options: VocalRemovalRunOptions = {}
): Promise<VocalRemovalResult> {
  const token = env.REPLICATE_API_TOKEN?.trim();
  if (!token) {
    return {
      ok: false,
      status: 501,
      code: 'VOCAL_API_NOT_CONFIGURED',
      error: 'REPLICATE_API_TOKEN chưa được cấu hình trên máy chủ.',
    };
  }

  if (input.audioBuffer.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AUDIO_PAYLOAD',
      error: 'Dữ liệu âm thanh rỗng.',
    };
  }
  if (input.audioBuffer.length > MAX_VOCAL_REMOVAL_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'Dung lượng âm thanh vượt giới hạn 20 MB.',
    };
  }

  const maxPollMs = Math.max(
    1_000,
    typeof options.maxPollMs === 'number' && Number.isFinite(options.maxPollMs)
      ? options.maxPollMs
      : DEFAULT_MAX_POLL_DURATION_MS
  );

  const includeBase64 = options.includeBase64 !== false;
  const maxDirectBinaryBytes =
    typeof options.maxDirectBinaryBytes === 'number' &&
    Number.isFinite(options.maxDirectBinaryBytes) &&
    options.maxDirectBinaryBytes > 0
      ? options.maxDirectBinaryBytes
      : undefined;

  let predictionCreatedOnReplicate = false;

  try {
    const safeMime = normalizeAudioMimeType(input.mimeType);
    const startedAt = Date.now();
    const audioUrl = await resolveReplicateAudioInputUrl(token, input.audioBuffer, safeMime);
    let prediction = await createDemucsPrediction(token, audioUrl, maxPollMs, startedAt);
    predictionCreatedOnReplicate = true;

    while (
      prediction.status !== 'succeeded' &&
      prediction.status !== 'failed' &&
      prediction.status !== 'canceled'
    ) {
      const remainingBeforeDelayMs = maxPollMs - (Date.now() - startedAt);
      if (remainingBeforeDelayMs <= 0) {
        return buildPendingOrTimeoutResult(prediction, maxPollMs);
      }

      const pollUrl =
        prediction.urls?.get ||
        (prediction.id
          ? `https://api.replicate.com/v1/predictions/${encodeURIComponent(prediction.id)}`
          : '');
      if (!pollUrl || !isAllowedReplicateUrl(pollUrl)) {
        return {
          ok: false,
          status: 502,
          code: 'DEMUCS_FAILED',
          error: 'URL kiểm tra trạng thái Replicate không hợp lệ.',
        };
      }

      await delay(Math.min(POLL_INTERVAL_MS, Math.max(100, remainingBeforeDelayMs)));
      const remainingPollMs = maxPollMs - (Date.now() - startedAt);
      if (remainingPollMs <= 0) {
        return buildPendingOrTimeoutResult(prediction, maxPollMs);
      }

      const pollTimeoutMs = Math.max(4_000, Math.min(SINGLE_FETCH_TIMEOUT_MS, remainingPollMs));
      const pollRes = await fetchWithTimeout(
        pollUrl,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
        pollTimeoutMs
      );
      if (!pollRes.ok) {
        const detail = await readTrimmedErrorText(pollRes);
        if (pollRes.status === 402) {
          await notifyReplicateOutOfCredit({ source: 'demucs', detail }, env);
        }
        return {
          ok: false,
          status: pollRes.status,
          code: 'DEMUCS_FAILED',
          error: detail,
        };
      }
      prediction = (await pollRes.json()) as ReplicatePredictionPayload;
    }

    if (prediction.status !== 'succeeded') {
      return {
        ok: false,
        status: 502,
        code: 'DEMUCS_FAILED',
        error:
          typeof prediction.error === 'string' && prediction.error.trim()
            ? sanitizeAndTrimReplicateError(prediction.error, 502)
            : `Tác vụ Demucs kết thúc với trạng thái: ${prediction.status || 'failed'}.`,
      };
    }

    return await finalizeSucceededDemucsPrediction(prediction, {
      includeBase64,
      maxDirectBinaryBytes,
      remainingDownloadMs: Math.max(4_000, Math.min(30_000, maxPollMs - (Date.now() - startedAt))),
    });
  } catch (err) {
    if (err instanceof ReplicateApiError) {
      if (err.status === 402) {
        await notifyReplicateOutOfCredit({ source: 'demucs', detail: err.message }, env);
      }
      return {
        ok: false,
        status: err.status,
        code: 'DEMUCS_FAILED',
        error: err.message,
        failedBeforeGpu: !predictionCreatedOnReplicate,
      };
    }
    return {
      ok: false,
      status: 502,
      code: 'DEMUCS_FAILED',
      error: err instanceof Error ? err.message : 'Lỗi kết nối dịch vụ tách giọng AI Demucs.',
      failedBeforeGpu: !predictionCreatedOnReplicate,
    };
  }
}

// ============================================================================
// Replicate Credit & Usage Aggregation (Admin Dashboard)
// ============================================================================

/** Official Replicate Nvidia T4 rate used by `cjwbw/demucs` ($0.000225/sec = $0.81/hour). */
export const DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC = 0.000225;

export const REPLICATE_HARDWARE_RATES_USD_PER_SEC: Readonly<Record<string, number>> = {
  'gpu-t4': 0.000225,
  'gpu-l40s': 0.000975,
  'gpu-a100-large': 0.0014,
  'gpu-h100': 0.001525,
  cpu: 0.0001,
};

export interface ReplicateAccountInfo {
  username: string;
  name: string;
  type: string;
}

export interface ReplicateUsageBucket {
  totalRuns: number;
  succeededRuns: number;
  failedRuns: number;
  totalPredictSec: number;
  estimatedCostUsd: number;
  avgCostPerRunUsd: number;
}

export interface ReplicatePredictionSummaryItem {
  id: string;
  model: string;
  version: string;
  hardware: string | null;
  status: string;
  createdAt: string;
  completedAt: string | null;
  predictTimeSec: number;
  rateUsdPerSec: number;
  estimatedCostUsd: number;
  error: string | null;
}

export interface ReplicateUsageCostEntry {
  createdAt: string;
  estimatedCostUsd: number;
  predictTimeSec: number;
  status: string;
}

export interface ReplicateUsageSummarySuccess {
  ok: true;
  account: ReplicateAccountInfo | null;
  pricePerSecUsd: number;
  fetchedAtIso: string;
  pagesScanned: number;
  hasMorePages: boolean;
  note: string;
  buckets: {
    today: ReplicateUsageBucket;
    last7Days: ReplicateUsageBucket;
    last30Days: ReplicateUsageBucket;
  };
  recentPredictions: ReplicatePredictionSummaryItem[];
  costEntries: ReplicateUsageCostEntry[];
}

export interface ReplicateUsageSummaryFailure {
  ok: false;
  status: number;
  code: 'VOCAL_API_NOT_CONFIGURED' | 'REPLICATE_API_ERROR';
  error: string;
}

export type ReplicateUsageSummaryResult =
  | ReplicateUsageSummarySuccess
  | ReplicateUsageSummaryFailure;

export interface FetchReplicateUsageOptions {
  maxPages?: number;
  pricePerSecUsd?: number;
  nowMs?: number;
}

export function resolveReplicateHardwareRate(
  hardware?: string | null,
  fallbackRate = DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC
): number {
  const safeFallback =
    typeof fallbackRate === 'number' && Number.isFinite(fallbackRate) && fallbackRate > 0
      ? fallbackRate
      : DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC;
  if (!hardware || typeof hardware !== 'string') return safeFallback;
  const norm = hardware.trim().toLowerCase();
  if (!norm) return safeFallback;
  if (Object.prototype.hasOwnProperty.call(REPLICATE_HARDWARE_RATES_USD_PER_SEC, norm)) {
    return REPLICATE_HARDWARE_RATES_USD_PER_SEC[norm];
  }
  if (norm.includes('h100')) return REPLICATE_HARDWARE_RATES_USD_PER_SEC['gpu-h100'];
  if (norm.includes('a100')) return REPLICATE_HARDWARE_RATES_USD_PER_SEC['gpu-a100-large'];
  if (norm.includes('l40s')) return REPLICATE_HARDWARE_RATES_USD_PER_SEC['gpu-l40s'];
  if (norm.includes('t4')) return REPLICATE_HARDWARE_RATES_USD_PER_SEC['gpu-t4'];
  if (norm.includes('cpu')) return REPLICATE_HARDWARE_RATES_USD_PER_SEC.cpu;
  return safeFallback;
}

function createEmptyUsageBucket(): ReplicateUsageBucket {
  return {
    totalRuns: 0,
    succeededRuns: 0,
    failedRuns: 0,
    totalPredictSec: 0,
    estimatedCostUsd: 0,
    avgCostPerRunUsd: 0,
  };
}

function finalizeUsageBucket(bucket: ReplicateUsageBucket): ReplicateUsageBucket {
  const totalPredictSec = Math.round(bucket.totalPredictSec * 1000) / 1000;
  const estimatedCostUsd = Math.round(bucket.estimatedCostUsd * 1_000_000) / 1_000_000;
  const avgCostPerRunUsd =
    bucket.totalRuns > 0
      ? Math.round((estimatedCostUsd / bucket.totalRuns) * 1_000_000) / 1_000_000
      : 0;
  return {
    ...bucket,
    totalPredictSec,
    estimatedCostUsd,
    avgCostPerRunUsd,
  };
}

function addItemToBucket(bucket: ReplicateUsageBucket, item: ReplicatePredictionSummaryItem): void {
  bucket.totalRuns += 1;
  const st = item.status.toLowerCase();
  if (st === 'succeeded') {
    bucket.succeededRuns += 1;
  } else if (st === 'failed' || st === 'canceled' || st === 'cancelled') {
    bucket.failedRuns += 1;
  }
  bucket.totalPredictSec += item.predictTimeSec;
  bucket.estimatedCostUsd += item.estimatedCostUsd;
}

interface RawReplicatePredictionRow {
  id?: unknown;
  model?: unknown;
  version?: unknown;
  hardware?: unknown;
  status?: unknown;
  created_at?: unknown;
  completed_at?: unknown;
  error?: unknown;
  metrics?: { predict_time?: unknown } | null;
}

interface RawReplicatePredictionsPage {
  next?: unknown;
  results?: unknown;
}

function computeVietnamStartOfDayMs(nowMs: number): number {
  const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
  const shifted = new Date(nowMs + VN_OFFSET_MS);
  const vnMidnightUtcMs = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    0,
    0,
    0,
    0
  );
  return vnMidnightUtcMs - VN_OFFSET_MS;
}

/**
 * Queries Replicate Account + paginated Predictions (up to `maxPages`, default 4, last 30 days)
 * and computes real GPU compute cost from `metrics.predict_time`. Never exposes `REPLICATE_API_TOKEN`.
 */
export async function fetchReplicateUsageSummary(
  options: FetchReplicateUsageOptions = {},
  env: Record<string, string | undefined> = process.env
): Promise<ReplicateUsageSummaryResult> {
  const token = env.REPLICATE_API_TOKEN?.trim();
  if (!token) {
    return {
      ok: false,
      status: 501,
      code: 'VOCAL_API_NOT_CONFIGURED',
      error: 'REPLICATE_API_TOKEN chưa được cấu hình trên máy chủ.',
    };
  }

  const maxPages = Math.max(1, Math.min(10, Math.round(options.maxPages ?? 4)));
  const defaultRate =
    typeof options.pricePerSecUsd === 'number' &&
    Number.isFinite(options.pricePerSecUsd) &&
    options.pricePerSecUsd > 0
      ? options.pricePerSecUsd
      : DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC;
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  const todayStartMs = computeVietnamStartOfDayMs(nowMs);
  const last7DaysCutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;
  const last30DaysCutoffMs = nowMs - 30 * 24 * 60 * 60 * 1000;

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };

  const REPLICATE_USAGE_PAGE_TIMEOUT_MS = 7_000;
  const REPLICATE_USAGE_TOTAL_BUDGET_MS = 23_000;
  const requestStartedAtMs = Date.now();

  try {
    const fetchAccountTask = async (): Promise<ReplicateAccountInfo | null> => {
      const res = await fetchWithTimeout(
        'https://api.replicate.com/v1/account',
        { method: 'GET', headers: authHeaders },
        REPLICATE_USAGE_PAGE_TIMEOUT_MS
      );
      if (!res.ok) {
        const detail = await readTrimmedErrorText(res);
        throw new ReplicateApiError(res.status, detail);
      }
      const data = (await res.json()) as {
        username?: unknown;
        name?: unknown;
        type?: unknown;
      };
      return {
        username: typeof data?.username === 'string' ? data.username.trim() : '',
        name: typeof data?.name === 'string' ? data.name.trim() : '',
        type: typeof data?.type === 'string' ? data.type.trim() : 'user',
      };
    };

    const fetchPredictionsTask = async (): Promise<{
      items: ReplicatePredictionSummaryItem[];
      pagesScanned: number;
      hasMorePages: boolean;
    }> => {
      const items: ReplicatePredictionSummaryItem[] = [];
      let nextUrl: string | null = 'https://api.replicate.com/v1/predictions';
      let pagesScanned = 0;
      let hasMorePages = false;

      while (nextUrl && pagesScanned < maxPages) {
        if (!isAllowedReplicateUrl(nextUrl)) {
          break;
        }
        const remainingBudgetMs =
          REPLICATE_USAGE_TOTAL_BUDGET_MS - (Date.now() - requestStartedAtMs);
        if (remainingBudgetMs < 1_500 && pagesScanned > 0) {
          hasMorePages = true;
          break;
        }
        const pageTimeoutMs = Math.min(
          REPLICATE_USAGE_PAGE_TIMEOUT_MS,
          Math.max(1_500, remainingBudgetMs)
        );
        const res = await fetchWithTimeout(
          nextUrl,
          { method: 'GET', headers: authHeaders },
          pageTimeoutMs
        );
        if (!res.ok) {
          const detail = await readTrimmedErrorText(res);
          throw new ReplicateApiError(res.status, detail);
        }

        const page = (await res.json()) as RawReplicatePredictionsPage;
        pagesScanned += 1;

        const rows = Array.isArray(page?.results)
          ? (page.results as RawReplicatePredictionRow[])
          : [];

        let hitOlderThan30Days = false;
        for (const row of rows) {
          const createdAt = typeof row?.created_at === 'string' ? row.created_at.trim() : '';
          const createdMs = createdAt ? Date.parse(createdAt) : NaN;
          if (Number.isFinite(createdMs) && createdMs < last30DaysCutoffMs) {
            hitOlderThan30Days = true;
            continue;
          }

          const rawPredictTime = row?.metrics?.predict_time;
          const predictTimeSec =
            typeof rawPredictTime === 'number' && Number.isFinite(rawPredictTime) && rawPredictTime > 0
              ? Math.round(rawPredictTime * 1000) / 1000
              : 0;
          const hardware =
            typeof row?.hardware === 'string' && row.hardware.trim() ? row.hardware.trim() : null;
          const rateUsdPerSec = resolveReplicateHardwareRate(hardware, defaultRate);
          const estimatedCostUsd =
            Math.round(predictTimeSec * rateUsdPerSec * 1_000_000) / 1_000_000;

          const rawErr = typeof row?.error === 'string' ? row.error.trim() : '';
          const safeErr = rawErr
            ? rawErr
                .replace(/\br8_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
                .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
                .slice(0, 200)
            : null;

          items.push({
            id: typeof row?.id === 'string' ? row.id : `pred_${items.length}`,
            model: typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : 'demucs',
            version: typeof row?.version === 'string' ? row.version.trim() : '',
            hardware,
            status: typeof row?.status === 'string' ? row.status.trim() : 'unknown',
            createdAt: createdAt || new Date(nowMs).toISOString(),
            completedAt:
              typeof row?.completed_at === 'string' && row.completed_at.trim()
                ? row.completed_at.trim()
                : null,
            predictTimeSec,
            rateUsdPerSec,
            estimatedCostUsd,
            error: safeErr,
          });
        }

        const candidateNext =
          typeof page?.next === 'string' && page.next.trim() ? page.next.trim() : null;
        if (hitOlderThan30Days || !candidateNext || !isAllowedReplicateUrl(candidateNext)) {
          nextUrl = null;
          hasMorePages = false;
        } else {
          nextUrl = candidateNext;
          hasMorePages = pagesScanned >= maxPages;
        }
      }

      // Sort newest first deterministically
      items.sort((a, b) => {
        const ta = Date.parse(a.createdAt) || 0;
        const tb = Date.parse(b.createdAt) || 0;
        return tb - ta;
      });

      return { items, pagesScanned, hasMorePages };
    };

    const [account, predictionsData] = await Promise.all([
      fetchAccountTask(),
      fetchPredictionsTask(),
    ]);

    const todayBucket = createEmptyUsageBucket();
    const last7Bucket = createEmptyUsageBucket();
    const last30Bucket = createEmptyUsageBucket();

    for (const item of predictionsData.items) {
      const createdMs = Date.parse(item.createdAt);
      addItemToBucket(last30Bucket, item);
      if (Number.isFinite(createdMs)) {
        if (createdMs >= last7DaysCutoffMs) {
          addItemToBucket(last7Bucket, item);
        }
        if (createdMs >= todayStartMs) {
          addItemToBucket(todayBucket, item);
        }
      }
    }

    return {
      ok: true,
      account,
      pricePerSecUsd: defaultRate,
      fetchedAtIso: new Date(nowMs).toISOString(),
      pagesScanned: predictionsData.pagesScanned,
      hasMorePages: predictionsData.hasMorePages,
      note: 'Chi phí được tính chuẩn từ thời gian GPU thực chạy (metrics.predict_time) trên Replicate Nvidia T4 ($0.000225/giây).',
      buckets: {
        today: finalizeUsageBucket(todayBucket),
        last7Days: finalizeUsageBucket(last7Bucket),
        last30Days: finalizeUsageBucket(last30Bucket),
      },
      recentPredictions: predictionsData.items.slice(0, 30),
      costEntries: predictionsData.items.map((item) => ({
        createdAt: item.createdAt,
        estimatedCostUsd: item.estimatedCostUsd,
        predictTimeSec: item.predictTimeSec,
        status: item.status,
      })),
    };
  } catch (err) {
    if (err instanceof ReplicateApiError) {
      if (err.status === 402) {
        await notifyReplicateOutOfCredit({ source: 'usage', detail: err.message }, env);
      }
      return {
        ok: false,
        status: err.status,
        code: 'REPLICATE_API_ERROR',
        error: err.message,
      };
    }
    return {
      ok: false,
      status: 502,
      code: 'REPLICATE_API_ERROR',
      error:
        err instanceof Error
          ? err.message
          : 'Không thể kết nối Replicate API để tải thống kê chi phí.',
    };
  }
}

const DEFAULT_DEMUCS_POLL_TOKEN_TTL_MS = 15 * 60 * 1000;
const DEMUCS_POLL_EXP_REGEX = /^\d{1,16}$/;
const DEMUCS_POLL_HKDF_SALT = 'khmer-ai-voice-studio:demucs-poll-secret:v1';
const DEMUCS_POLL_HKDF_INFO = 'demucs-poll-token-hmac-sha256';

/**
 * Resolves the HMAC signing secret for Demucs async poll tokens.
 * Prefers `DEMUCS_POLL_SECRET` directly; otherwise derives a domain-separated 32-byte key
 * from `SUPABASE_SERVICE_ROLE_KEY` via HKDF-SHA256 so the raw service-role key is never reused directly.
 */
export function resolveDemucsPollSecret(
  env: Record<string, string | undefined> = process.env
): string {
  const explicit = typeof env.DEMUCS_POLL_SECRET === 'string' ? env.DEMUCS_POLL_SECRET.trim() : '';
  if (explicit) {
    return explicit;
  }
  const serviceRoleKey =
    typeof env.SUPABASE_SERVICE_ROLE_KEY === 'string' ? env.SUPABASE_SERVICE_ROLE_KEY.trim() : '';
  if (!serviceRoleKey) {
    return '';
  }
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(serviceRoleKey, 'utf8'),
    Buffer.from(DEMUCS_POLL_HKDF_SALT, 'utf8'),
    Buffer.from(DEMUCS_POLL_HKDF_INFO, 'utf8'),
    32
  );
  return Buffer.from(derived).toString('hex');
}

/**
 * Signs an HMAC-SHA256 poll token binding a Replicate `predictionId` to its owning `userId`
 * and an expiration timestamp (`<predictionId>.<exp>.<sig>`).
 * Fails closed (throws) when `secret`, `userId`, or `predictionId` is missing/invalid.
 */
export function signDemucsPollToken(
  predictionId: string,
  userId: string,
  secret: string,
  ttlMs = DEFAULT_DEMUCS_POLL_TOKEN_TTL_MS
): string {
  const cleanPredictionId = typeof predictionId === 'string' ? predictionId.trim() : '';
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  const cleanSecret = typeof secret === 'string' ? secret.trim() : '';

  if (!DEMUCS_PREDICTION_ID_REGEX.test(cleanPredictionId)) {
    throw new Error('Mã tiến trình Demucs (predictionId) không hợp lệ.');
  }
  if (!cleanUserId) {
    throw new Error('Thiếu mã người dùng hợp lệ để ký mã theo dõi Demucs.');
  }
  if (!cleanSecret) {
    throw new Error('DEMUCS_POLL_SECRET chưa được cấu hình trên máy chủ.');
  }

  const effectiveTtlMs =
    typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? ttlMs : DEFAULT_DEMUCS_POLL_TOKEN_TTL_MS;
  const exp = Math.floor(Date.now() + effectiveTtlMs);
  const payload = `${cleanPredictionId}.${exp}`;
  const sig = crypto
    .createHmac('sha256', cleanSecret)
    .update(`${cleanUserId}:${payload}`)
    .digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * Verifies an HMAC-SHA256 Demucs poll token for the authenticated `userId` using
 * constant-time comparison (`crypto.timingSafeEqual`).
 * Returns the verified `predictionId`, or `null` if invalid, expired, mismatched, or secret is unset.
 */
export function verifyDemucsPollToken(
  token: string,
  userId: string,
  secret: string,
  nowMs = Date.now()
): string | null {
  if (typeof token !== 'string' || typeof userId !== 'string' || typeof secret !== 'string') {
    return null;
  }
  const cleanSecret = secret.trim();
  const cleanUserId = userId.trim();
  const cleanToken = token.trim();
  if (!cleanSecret || !cleanUserId || !cleanToken) {
    return null;
  }

  const parts = cleanToken.split('.');
  if (parts.length !== 3) return null;
  const [predictionId, expStr, sig] = parts;
  if (!DEMUCS_PREDICTION_ID_REGEX.test(predictionId)) return null;
  if (!DEMUCS_POLL_EXP_REGEX.test(expStr)) return null;
  if (!sig) return null;

  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp) || !Number.isFinite(nowMs) || exp < nowMs) {
    return null;
  }

  const expectedSig = crypto
    .createHmac('sha256', cleanSecret)
    .update(`${cleanUserId}:${predictionId}.${expStr}`)
    .digest('base64url');
  const bufA = Buffer.from(sig, 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }
  return predictionId;
}

