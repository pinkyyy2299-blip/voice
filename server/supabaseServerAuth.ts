/**
 * Shared server-side Supabase authentication header & secret-redaction helpers
 * used across both `server/adminAuthGuard.ts` and `server/vietqrWebhookEngine.ts`.
 */

/**
 * Returns true ONLY for legacy JWT-formatted Supabase keys:
 * - starts with `eyJ`
 * - does NOT start with `sb_secret_`
 * - has exactly 3 non-empty dot-separated segments (`header.payload.signature`)
 *
 * Modern Supabase opaque secret keys (`sb_secret_...`) return false and MUST NOT
 * be placed in `Authorization: Bearer`, otherwise Supabase API Gateway returns HTTP 400.
 */
export function isJwtLikeSupabaseKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed || trimmed.startsWith('sb_secret_')) return false;
  if (!trimmed.startsWith('eyJ')) return false;
  const parts = trimmed.split('.');
  return parts.length === 3 && parts.every((part) => part.trim().length > 0);
}

/**
 * Builds standard Supabase REST/RPC service-role headers compatible with both
 * modern opaque secret keys (`sb_secret_...`) and legacy JWT `service_role` keys (`eyJ...`).
 * - Always sends `apikey: serviceRoleKey` and `Accept: application/json`.
 * - ONLY attaches `Authorization: Bearer ${serviceRoleKey}` when `isJwtLikeSupabaseKey` is true.
 */
export function buildSupabaseServiceHeaders(
  serviceRoleKey: string,
  extraHeaders?: Record<string, string>
): Record<string, string> {
  const cleanKey = serviceRoleKey.trim();
  const headers: Record<string, string> = {
    apikey: cleanKey,
    Accept: 'application/json',
    ...(extraHeaders ?? {}),
  };
  if (isJwtLikeSupabaseKey(cleanKey)) {
    headers.Authorization = `Bearer ${cleanKey}`;
  }
  return headers;
}

/**
 * Strips any raw Supabase secret keys, JWT tokens, or Authorization credentials
 * before surfacing upstream error diagnostics.
 */
export function redactSupabaseSecrets(text: string, secrets: string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  out = out
    .replace(/\bsb_secret_[A-Za-z0-9._-]+\b/gi, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(/\b(?:Bearer|Apikey|Api[_-]?Key)\s+[A-Za-z0-9._-]+\b/gi, '[REDACTED]');
  return out.trim().slice(0, 400);
}
