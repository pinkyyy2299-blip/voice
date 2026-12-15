/**
 * Shared server-side Demucs AI Vocal Separation engine for both Express (`server.ts`)
 * and Vercel Serverless (`api/remove-vocals.ts`).
 *
 * Uses Replicate's `cjwbw/demucs` (fallback `ryan5453/demucs`) with `stem: "vocals"`
 * so only 2 stems (`vocals` & `no_vocals`) are computed (2x faster) and the full
 * accompaniment/SFX track (`no_vocals`) is returned cleanly.
 */

export const MAX_VOCAL_REMOVAL_BYTES = 20 * 1024 * 1024; // 20 MB binary ceiling
const MAX_DOWNLOADED_STEM_BYTES = 35 * 1024 * 1024; // 35 MB safety cap
const POLL_INTERVAL_MS = 1500;
const MAX_POLL_DURATION_MS = 90_000;
const SINGLE_FETCH_TIMEOUT_MS = 25_000;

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

export interface VocalRemovalRequest {
  audioBuffer: Buffer;
  mimeType: string;
}

export interface VocalRemovalSuccess {
  ok: true;
  audioBase64: string;
  mimeType: string;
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
}

export type VocalRemovalResult = VocalRemovalSuccess | VocalRemovalFailure;

export function hasConfiguredVocalRemovalApi(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(env.REPLICATE_API_TOKEN?.trim());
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

/**
 * Validates that outbound poll/download URLs returned by Replicate strictly target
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
    const lastUrl = [...output].reverse().find((i) => typeof i === 'string' && i.startsWith('https://'));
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

async function createDemucsPrediction(
  token: string,
  dataUri: string
): Promise<{ id?: string; status?: string; output?: unknown; urls?: { get?: string }; error?: unknown }> {
  let lastErrorText = 'Không thể khởi tạo tác vụ tách giọng Demucs.';

  for (const modelSlug of DEMUCS_MODELS) {
    const [owner, name] = modelSlug.split('/');
    // First try official Replicate model predictions endpoint (uses latest version automatically)
    const modelEndpoint = `https://api.replicate.com/v1/models/${owner}/${name}/predictions`;
    const res = await fetchWithTimeout(modelEndpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Prefer: 'wait=15',
      },
      body: JSON.stringify({
        input: {
          audio: dataUri,
          stem: 'vocals',
          output_format: 'wav',
        },
      }),
    });

    if (res.ok) {
      return (await res.json()) as {
        id?: string;
        status?: string;
        output?: unknown;
        urls?: { get?: string };
        error?: unknown;
      };
    }

    // Fallback: look up latest version ID and call /v1/predictions for community models that require version hash
    if (res.status === 404 || res.status === 422) {
      const metaRes = await fetchWithTimeout(`https://api.replicate.com/v1/models/${owner}/${name}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (metaRes.ok) {
        const meta = (await metaRes.json()) as { latest_version?: { id?: string } };
        const versionId = meta?.latest_version?.id;
        if (versionId) {
          const verRes = await fetchWithTimeout('https://api.replicate.com/v1/predictions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Prefer: 'wait=15',
            },
            body: JSON.stringify({
              version: versionId,
              input: {
                audio: dataUri,
                stem: 'vocals',
                output_format: 'wav',
              },
            }),
          });
          if (verRes.ok) {
            return (await verRes.json()) as {
              id?: string;
              status?: string;
              output?: unknown;
              urls?: { get?: string };
              error?: unknown;
            };
          }
          lastErrorText = `Replicate HTTP ${verRes.status}`;
          continue;
        }
      }
    }

    lastErrorText = `Replicate HTTP ${res.status}`;
  }

  throw new Error(lastErrorText);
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
        code: decoded.length > MAX_VOCAL_REMOVAL_BYTES ? 'PAYLOAD_TOO_LARGE' : 'INVALID_AUDIO_PAYLOAD',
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

/**
 * Runs 2-stem AI Demucs vocal separation on Replicate and returns the `no_vocals` track as Base64.
 */
export async function runDemucsVocalRemoval(
  input: VocalRemovalRequest,
  env: Record<string, string | undefined> = process.env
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

  try {
    const safeMime = normalizeAudioMimeType(input.mimeType);
    const dataUri = `data:${safeMime};base64,${input.audioBuffer.toString('base64')}`;

    const startedAt = Date.now();
    let prediction = await createDemucsPrediction(token, dataUri);

    while (
      prediction.status !== 'succeeded' &&
      prediction.status !== 'failed' &&
      prediction.status !== 'canceled'
    ) {
      if (Date.now() - startedAt >= MAX_POLL_DURATION_MS) {
        return {
          ok: false,
          status: 504,
          code: 'DEMUCS_TIMEOUT',
          error: 'Tác vụ tách giọng AI Demucs vượt quá thời gian chờ 90 giây.',
        };
      }

      const pollUrl =
        prediction.urls?.get ||
        (prediction.id ? `https://api.replicate.com/v1/predictions/${encodeURIComponent(prediction.id)}` : '');
      if (!pollUrl || !isAllowedReplicateUrl(pollUrl)) {
        return {
          ok: false,
          status: 502,
          code: 'DEMUCS_FAILED',
          error: 'URL kiểm tra trạng thái Replicate không hợp lệ.',
        };
      }

      await delay(POLL_INTERVAL_MS);
      const pollRes = await fetchWithTimeout(pollUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!pollRes.ok) {
        return {
          ok: false,
          status: 502,
          code: 'DEMUCS_FAILED',
          error: `Không thể kiểm tra trạng thái Demucs (HTTP ${pollRes.status}).`,
        };
      }
      prediction = (await pollRes.json()) as typeof prediction;
    }

    if (prediction.status !== 'succeeded') {
      return {
        ok: false,
        status: 502,
        code: 'DEMUCS_FAILED',
        error:
          typeof prediction.error === 'string' && prediction.error.trim()
            ? prediction.error
            : `Tác vụ Demucs kết thúc với trạng thái: ${prediction.status || 'failed'}.`,
      };
    }

    const noVocalsUrl = extractNoVocalsUrlFromOutput(prediction.output);
    if (!noVocalsUrl || !isAllowedReplicateUrl(noVocalsUrl)) {
      return {
        ok: false,
        status: 502,
        code: 'DEMUCS_FAILED',
        error: 'Demucs không trả về đường dẫn track no_vocals hợp lệ.',
      };
    }

    const downloadRes = await fetchWithTimeout(noVocalsUrl, { method: 'GET' }, 30_000);
    if (!downloadRes.ok) {
      return {
        ok: false,
        status: 502,
        code: 'DEMUCS_FAILED',
        error: `Không thể tải file no_vocals từ Demucs (HTTP ${downloadRes.status}).`,
      };
    }

    const contentLength = Number(downloadRes.headers.get('content-length') || '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOADED_STEM_BYTES) {
      return {
        ok: false,
        status: 502,
        code: 'DEMUCS_FAILED',
        error: 'File nhạc nền trả về từ Demucs vượt kích thước tối đa cho phép.',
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
    const outMime = guessMimeFromUrlOrHeader(noVocalsUrl, downloadRes.headers.get('content-type'));

    return {
      ok: true,
      audioBase64: outBuffer.toString('base64'),
      mimeType: outMime,
      engine: 'demucs',
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: 'DEMUCS_FAILED',
      error: err instanceof Error ? err.message : 'Lỗi kết nối dịch vụ tách giọng AI Demucs.',
    };
  }
}
