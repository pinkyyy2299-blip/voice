import type { IncomingMessage, ServerResponse } from 'http';
import { verifyAdminRequest } from '../server/adminAuthGuard.ts';
import { fetchReplicateUsageSummary } from '../server/vocalRemovalEngine.ts';

export const config = {
  maxDuration: 30,
};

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

export default async function handler(
  req: IncomingMessage,
  res: VercelLikeResponse
): Promise<void> {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return;
  }

  const auth = await verifyAdminRequest(req.headers, process.env);
  if (auth.ok === false) {
    const code =
      auth.status === 403
        ? 'FORBIDDEN'
        : auth.status === 503
          ? 'AUTH_NOT_CONFIGURED'
          : auth.status >= 500
            ? 'AUTH_UPSTREAM_ERROR'
            : 'UNAUTHORIZED';
    sendJson(res, auth.status, {
      ok: false,
      code,
      error: auth.error,
      ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
    });
    return;
  }

  const summary = await fetchReplicateUsageSummary({ maxPages: 4 }, process.env);
  if (summary.ok === false) {
    sendJson(res, summary.status, {
      ok: false,
      code: summary.code,
      error: summary.error,
    });
    return;
  }

  sendJson(res, 200, summary);
}
