import type { IncomingMessage, ServerResponse } from 'http';
import { verifyActiveUserRequest } from '../server/adminAuthGuard.ts';
import { getZeroConfigTrialStatus } from '../server/zeroConfigTrialGuard.ts';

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

  const auth = await verifyActiveUserRequest(req.headers, process.env, {
    enforceRateLimit: false,
    allowExpired: true,
  });
  if (auth.ok === false) {
    sendJson(res, auth.status, {
      ok: false,
      code: auth.code,
      error: auth.error,
    });
    return;
  }

  const status = await getZeroConfigTrialStatus(auth, process.env);
  sendJson(res, 200, {
    ok: true,
    ...status,
  });
}
