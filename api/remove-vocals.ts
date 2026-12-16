import type { IncomingMessage, ServerResponse } from 'http';
import { verifyActiveUserRequest } from '../server/adminAuthGuard.ts';
import {
  MAX_VOCAL_REMOVAL_BYTES,
  parseVocalRemovalInput,
  runDemucsVocalRemoval,
  wantsBinaryAudioResponse,
} from '../server/vocalRemovalEngine.ts';

export const config = {
  api: {
    bodyParser: false,
  },
  maxDuration: 60,
};

interface VercelLikeRequest extends IncomingMessage {
  body?: unknown;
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

export default async function handler(
  req: VercelLikeRequest,
  res: VercelLikeResponse
): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return;
  }

  const auth = await verifyActiveUserRequest(req.headers, process.env, {
    requireSessionToken: true,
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

  if (!process.env.REPLICATE_API_TOKEN?.trim()) {
    sendJson(res, 501, {
      ok: false,
      code: 'VOCAL_API_NOT_CONFIGURED',
      error: 'REPLICATE_API_TOKEN chưa được cấu hình.',
    });
    return;
  }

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

  const result = await runDemucsVocalRemoval(parsed.data, process.env, { maxPollMs: 52_000 });
  if (result.ok === false) {
    sendJson(res, result.status, {
      ok: false,
      code: result.code,
      error: result.error,
    });
    return;
  }

  if (wantsBinaryAudioResponse(req.headers.accept)) {
    const binaryBuf = Buffer.from(result.audioBase64, 'base64');
    res.statusCode = 200;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', result.mimeType || 'audio/mpeg');
    res.setHeader('Content-Length', String(binaryBuf.length));
    res.setHeader('X-Vocal-Removal-Engine', result.engine);
    res.end(binaryBuf);
    return;
  }

  sendJson(res, 200, result);
}
