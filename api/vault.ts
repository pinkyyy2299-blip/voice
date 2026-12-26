import type { IncomingMessage, ServerResponse } from 'http';
import { handleVaultHttpRequest } from '../server/vaultEngine.ts';
import { redactServerErrorText } from '../server/errorRedaction.ts';

export const config = {
  maxDuration: 15,
};

interface VercelLikeRequest extends IncomingMessage {
  body?: unknown;
}

interface VercelLikeResponse extends ServerResponse {
  status?: (code: number) => VercelLikeResponse;
  json?: (payload: unknown) => void;
}

const MAX_BODY_BYTES = 280 * 1024;

function sendJson(res: VercelLikeResponse, statusCode: number, payload: unknown): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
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

async function readJsonBody(req: VercelLikeRequest): Promise<unknown> {
  const rawContentLength = Array.isArray(req.headers['content-length'])
    ? req.headers['content-length'][0]
    : req.headers['content-length'];
  const declaredLength = rawContentLength ? Number(rawContentLength) : NaN;
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }

  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) {
        throw new Error('PAYLOAD_TOO_LARGE');
      }
      return req.body.trim() ? JSON.parse(req.body) : {};
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > MAX_BODY_BYTES) {
        throw new Error('PAYLOAD_TOO_LARGE');
      }
      const str = req.body.toString('utf8').trim();
      return str ? JSON.parse(str) : {};
    }
    if (typeof req.body === 'object') {
      if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > MAX_BODY_BYTES) {
        throw new Error('PAYLOAD_TOO_LARGE');
      }
    }
    return req.body;
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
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
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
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
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST' && method !== 'PUT') {
    res.setHeader('Allow', 'GET, POST, PUT');
    sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method Not Allowed' });
    return;
  }

  let parsedBody: unknown = undefined;
  if (method === 'POST' || method === 'PUT') {
    try {
      parsedBody = await readJsonBody(req);
    } catch (err) {
      const isTooLarge = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE';
      sendJson(res, isTooLarge ? 413 : 400, {
        ok: false,
        code: isTooLarge ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON',
        error: isTooLarge
          ? 'Dữ liệu Kho API Key vượt quá giới hạn cho phép.'
          : 'Không thể đọc JSON yêu cầu.',
      });
      return;
    }
  }

  try {
    const result = await handleVaultHttpRequest({
      method,
      headers: req.headers,
      body: parsedBody,
      env: process.env,
    });

    sendJson(res, result.status, result.body);
  } catch (err) {
    console.error(
      '[API_VAULT_ERROR]',
      redactServerErrorText(err instanceof Error ? err.message : String(err))
    );
    sendJson(res, 500, {
      ok: false,
      code: 'VAULT_INTERNAL_ERROR',
      error: 'Lỗi xử lý nội bộ khi truy cập Kho API Key.',
    });
  }
}
