import type { IncomingMessage, ServerResponse } from 'http';
import {
  consumeUserVocalRemovalQuota,
  refundUserVocalRemovalQuota,
  verifyActiveUserRequest,
} from '../server/adminAuthGuard.ts';
import {
  MAX_DIRECT_BINARY_RESPONSE_BYTES,
  MAX_VOCAL_REMOVAL_BYTES,
  parseVocalRemovalInput,
  pollDemucsPredictionById,
  runDemucsVocalRemoval,
  wantsBinaryAudioResponse,
  type VocalRemovalResult,
} from '../server/vocalRemovalEngine.ts';

export const config = {
  api: {
    bodyParser: false,
  },
  maxDuration: 60,
};

interface VercelLikeRequest extends IncomingMessage {
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
}

interface VercelLikeResponse extends ServerResponse {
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

async function readRawRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        if (typeof req.resume === 'function') req.resume();
        if (typeof req.destroy === 'function') req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function extractQueryId(req: VercelLikeRequest): string {
  const qId = req.query?.id;
  if (Array.isArray(qId)) return (qId[0] || '').trim();
  if (typeof qId === 'string' && qId.trim()) return qId.trim();
  if (typeof req.url === 'string') {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      return (parsed.searchParams.get('id') || '').trim();
    } catch {
      return '';
    }
  }
  return '';
}

function sendVocalRemovalSuccessOrPending(
  res: VercelLikeResponse,
  result: Extract<VocalRemovalResult, { ok: true }>,
  wantsBinary: boolean
): void {
  if ('pending' in result && result.pending === true) {
    sendJson(res, 202, {
      ok: true,
      status: 'processing',
      predictionId: result.predictionId,
    });
    return;
  }

  if (wantsBinary) {
    if (
      result.audioBuffer &&
      result.audioBuffer.length > 0 &&
      result.audioBuffer.length <= MAX_DIRECT_BINARY_RESPONSE_BYTES
    ) {
      res.statusCode = 200;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', result.mimeType || 'audio/mpeg');
      res.setHeader('Content-Length', String(result.audioBuffer.length));
      res.setHeader('X-Vocal-Removal-Engine', result.engine);
      res.end(result.audioBuffer);
      return;
    }

    // Long videos (> ~6 min) exceed Vercel's 4.5 MB response cap: return Replicate HTTPS URL for direct download
    if (result.noVocalsUrl) {
      sendJson(res, 200, {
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
  if (!audioBase64 && result.noVocalsUrl) {
    sendJson(res, 200, {
      ok: true,
      audioUrl: result.noVocalsUrl,
      mimeType: result.mimeType || 'audio/mpeg',
      engine: result.engine,
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    audioBase64,
    mimeType: result.mimeType,
    engine: result.engine,
  });
}

export default async function handler(
  req: VercelLikeRequest,
  res: VercelLikeResponse
): Promise<void> {
  if (req.method !== 'POST' && req.method !== 'GET') {
    res.setHeader('Allow', 'GET, POST');
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return;
  }

  // Step 1: Verify active user & single session WITHOUT charging rate-limit quota yet
  const auth = await verifyActiveUserRequest(req.headers, process.env, {
    requireSessionToken: true,
    enforceRateLimit: false,
  });
  if (auth.ok === false) {
    if (auth.retryAfterSec) {
      res.setHeader('Retry-After', String(auth.retryAfterSec));
    }
    sendJson(res, auth.status, {
      ok: false,
      code: auth.code,
      error: auth.error,
      ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
    });
    return;
  }

  // Async Poll Branch: GET /api/remove-vocals?id=<predictionId> (does NOT burn extra quota)
  if (req.method === 'GET') {
    const predictionId = extractQueryId(req);
    const wantsBinary = wantsBinaryAudioResponse(req.headers.accept);
    const pollResult = await pollDemucsPredictionById(predictionId, process.env, {
      includeBase64: !wantsBinary,
      maxDirectBinaryBytes: wantsBinary ? MAX_DIRECT_BINARY_RESPONSE_BYTES : undefined,
    });
    if (pollResult.ok === false) {
      sendJson(res, pollResult.status, {
        ok: false,
        code: pollResult.code,
        error: pollResult.error,
      });
      return;
    }
    sendVocalRemovalSuccessOrPending(res, pollResult, wantsBinary);
    return;
  }

  // Step 2: Check server configuration before charging quota
  if (!process.env.REPLICATE_API_TOKEN?.trim()) {
    sendJson(res, 501, {
      ok: false,
      code: 'VOCAL_API_NOT_CONFIGURED',
      error: 'REPLICATE_API_TOKEN chưa được cấu hình.',
    });
    return;
  }

  // Step 3: Read & validate audio payload before charging quota
  const contentType = String(req.headers['content-type'] || '');
  const isJson = contentType.toLowerCase().includes('application/json');

  let rawBuffer: Buffer | null = null;
  let jsonBody: { audioBase64?: unknown; mimeType?: unknown } | null = null;

  try {
    if (req.body !== undefined && req.body !== null) {
      if (Buffer.isBuffer(req.body)) {
        rawBuffer = req.body;
      } else if (typeof req.body === 'object') {
        jsonBody = req.body as { audioBase64?: unknown; mimeType?: unknown };
      } else if (typeof req.body === 'string' && isJson) {
        jsonBody = JSON.parse(req.body) as { audioBase64?: unknown; mimeType?: unknown };
      }
    } else {
      const maxReadBytes = isJson ? 30 * 1024 * 1024 : MAX_VOCAL_REMOVAL_BYTES + 1024;
      const bodyBuf = await readRawRequestBody(req, maxReadBytes);
      if (isJson) {
        jsonBody = JSON.parse(bodyBuf.toString('utf8')) as {
          audioBase64?: unknown;
          mimeType?: unknown;
        };
      } else {
        rawBuffer = bodyBuf;
      }
    }
  } catch (err) {
    const isTooLarge = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE';
    sendJson(res, isTooLarge ? 413 : 400, {
      ok: false,
      code: isTooLarge ? 'PAYLOAD_TOO_LARGE' : 'INVALID_AUDIO_PAYLOAD',
      error: isTooLarge
        ? 'Dung lượng dữ liệu vượt giới hạn cho phép.'
        : 'Không thể đọc dữ liệu yêu cầu.',
    });
    return;
  }

  const parsed = parseVocalRemovalInput({
    rawBuffer,
    jsonBody,
    contentTypeHeader: contentType,
  });

  if (parsed.ok === false) {
    sendJson(res, parsed.failure.status, {
      ok: false,
      code: parsed.failure.code,
      error: parsed.failure.error,
    });
    return;
  }

  // Step 4: Charge rate-limit quota ONLY after auth, config, and audio payload are valid
  const rawDurationHeader = req.headers['x-audio-duration-sec'];
  const parsedDurationSec = Number(
    Array.isArray(rawDurationHeader) ? rawDurationHeader[0] : rawDurationHeader
  );
  const audioDurationSec =
    Number.isFinite(parsedDurationSec) && parsedDurationSec > 0 ? parsedDurationSec : undefined;
  const quota = await consumeUserVocalRemovalQuota(auth, process.env, Date.now(), {
    audioDurationSec,
  });
  if (quota.ok === false) {
    if (quota.retryAfterSec) {
      res.setHeader('Retry-After', String(quota.retryAfterSec));
    }
    sendJson(res, quota.status, {
      ok: false,
      code: quota.code,
      error: quota.error,
      ...(quota.upstreamStatus ? { upstreamStatus: quota.upstreamStatus } : {}),
    });
    return;
  }

  const wantsBinary = wantsBinaryAudioResponse(req.headers.accept);
  const result = await runDemucsVocalRemoval(parsed.data, process.env, {
    maxPollMs: 45_000,
    includeBase64: !wantsBinary,
    maxDirectBinaryBytes: wantsBinary ? MAX_DIRECT_BINARY_RESPONSE_BYTES : undefined,
  });

  if (result.ok === false) {
    if (result.failedBeforeGpu) {
      await refundUserVocalRemovalQuota(auth, quota.usageId, process.env);
    }
    sendJson(res, result.status, {
      ok: false,
      code: result.code,
      error: result.error,
    });
    return;
  }

  sendVocalRemovalSuccessOrPending(res, result, wantsBinary);
}
