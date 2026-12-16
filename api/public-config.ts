import type { IncomingMessage, ServerResponse } from 'http';
import {
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';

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

/**
 * Vercel Serverless fallback endpoint matching Express `GET /api/public-config`.
 * Strictly exposes ONLY a validated public Supabase URL + Anon/Publishable Key
 * (never returns `sb_secret_...` or JWT `service_role` keys).
 */
export default function handler(req: IncomingMessage, res: VercelLikeResponse): void {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return;
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    process.env as Record<string, unknown>
  );
  const validated = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);

  sendJson(res, 200, {
    supabaseUrl: validated.valid ? validated.url : '',
    supabaseAnonKey: validated.valid ? validated.anonKey : '',
  });
}
