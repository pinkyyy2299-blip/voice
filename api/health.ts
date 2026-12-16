import type { IncomingMessage, ServerResponse } from 'http';
import { hasConfiguredVocalRemovalApi } from '../server/vocalRemovalEngine.ts';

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

export default function handler(req: IncomingMessage, res: VercelLikeResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return;
  }

  if (req.method === 'HEAD') {
    res.statusCode = 200;
    res.setHeader('Cache-Control', 'no-store');
    res.end();
    return;
  }

  // Never exposes raw GEMINI_API_KEY or REPLICATE_API_TOKEN — booleans only
  sendJson(res, 200, {
    ok: true,
    hasApiKey: Boolean(process.env.GEMINI_API_KEY?.trim()),
    hasVocalRemovalApi: hasConfiguredVocalRemovalApi(process.env),
  });
}
