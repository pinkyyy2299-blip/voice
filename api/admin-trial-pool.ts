import type { IncomingMessage, ServerResponse } from 'http';
import {
  ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
  handleAdminTrialPoolRequest,
} from '../server/adminTrialPoolEngine.ts';
import { redactServerErrorText } from '../server/errorRedaction.ts';

export const config = {
  maxDuration: 30,
};

const MAX_BODY_BYTES = 256 * 1024; // 256 KB ceiling for Admin trial pool config

interface VercelLikeRequest extends IncomingMessage {
  body?: unknown;
}

interface VercelLikeResponse extends ServerResponse {
  status?: (code: number) => VercelLikeResponse;
  json?: (payload: unknown) => void;
}

function sendJson(
  res: VercelLikeResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  const headersToApply = extraHeaders ?? ADMIN_TRIAL_POOL_NO_CACHE_HEADERS;
  for (const [k, v] of Object.entries(headersToApply)) {
    res.setHeader(k, v);
  }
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

async function readJsonBody(
  req: VercelLikeRequest
): Promise<{ ok: true; data: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const rawContentLength = Array.isArray(req.headers['content-length'])
    ? req.headers['content-length'][0]
    : req.headers['content-length'];
  const declaredLength = rawContentLength ? Number(rawContentLength) : NaN;
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: 'Dữ liệu cấu hình vượt quá giới hạn 256 KB.' };
  }

  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: 'Dữ liệu cấu hình vượt quá giới hạn 256 KB.' };
      }
      const str = req.body.toString('utf8').trim();
      if (!str) return { ok: true, data: {} };
      try {
        return { ok: true, data: JSON.parse(str) };
      } catch {
        return { ok: false, status: 400, error: 'Dữ liệu JSON không hợp lệ.' };
      }
    }
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: 'Dữ liệu cấu hình vượt quá giới hạn 256 KB.' };
      }
      if (!req.body.trim()) return { ok: true, data: {} };
      try {
        return { ok: true, data: JSON.parse(req.body) };
      } catch {
        return { ok: false, status: 400, error: 'Dữ liệu JSON không hợp lệ.' };
      }
    }
    if (typeof req.body === 'object') {
      try {
        if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > MAX_BODY_BYTES) {
          return { ok: false, status: 413, error: 'Dữ liệu cấu hình vượt quá giới hạn 256 KB.' };
        }
      } catch {
        return { ok: false, status: 400, error: 'Dữ liệu JSON không hợp lệ.' };
      }
    }
    return { ok: true, data: req.body };
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: 'Dữ liệu cấu hình vượt quá giới hạn 256 KB.' };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, status: 400, error: 'Không thể đọc dữ liệu yêu cầu.' };
  }

  if (chunks.length === 0) return { ok: true, data: {} };
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return { ok: true, data: {} };

  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'Dữ liệu JSON không hợp lệ.' };
  }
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
    const readRes = await readJsonBody(req);
    if (readRes.ok === false) {
      sendJson(res, readRes.status, { ok: false, error: readRes.error });
      return;
    }
    parsedBody = readRes.data;
  }

  try {
    const result = await handleAdminTrialPoolRequest({
      method,
      headers: req.headers,
      body: parsedBody,
      env: process.env,
    });

    sendJson(res, result.status, result.body, result.headers);
  } catch (err) {
    console.error(
      '[API_ADMIN_TRIAL_POOL_ERROR]',
      redactServerErrorText(err instanceof Error ? err.message : String(err))
    );
    sendJson(res, 500, {
      ok: false,
      code: 'TRIAL_POOL_INTERNAL_ERROR',
      error: 'Lỗi xử lý nội bộ khi truy cập cấu hình Kho API dùng thử.',
    });
  }
}
