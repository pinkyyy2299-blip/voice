import type { IncomingMessage, ServerResponse } from 'http';
import {
  ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
  handleAdminUserDetailsRequest,
} from '../server/adminUserDetailsEngine.ts';

export const config = {
  maxDuration: 20,
};

interface VercelLikeRequest extends IncomingMessage {
  query?: Record<string, string | string[] | undefined>;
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
  const headersToApply = extraHeaders ?? ADMIN_USER_DETAILS_NO_CACHE_HEADERS;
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

function extractTargetUserId(req: VercelLikeRequest): string {
  const qVal = req.query?.userId;
  if (Array.isArray(qVal) && typeof qVal[0] === 'string' && qVal[0].trim()) {
    return qVal[0].trim();
  }
  if (typeof qVal === 'string' && qVal.trim()) {
    return qVal.trim();
  }
  if (typeof req.url === 'string') {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      return (parsed.searchParams.get('userId') || '').trim();
    } catch {
      return '';
    }
  }
  return '';
}

export default async function handler(
  req: VercelLikeRequest,
  res: VercelLikeResponse
): Promise<void> {
  if ((req.method || 'GET').toUpperCase() !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method Not Allowed' });
    return;
  }

  const targetUserId = extractTargetUserId(req);
  const result = await handleAdminUserDetailsRequest({
    headers: req.headers,
    targetUserId,
    env: process.env,
  });

  sendJson(res, result.status, result.body, result.headers);
}
