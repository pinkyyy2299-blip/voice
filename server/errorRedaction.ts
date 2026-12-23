/**
 * Server-side log redaction helper — scrubs environment secrets and known API key formats
 * (Gemini AIza..., Google AQ..., Groq gsk_...) before writing error messages to logs.
 */
export function redactServerErrorText(input: string): string {
  const secretKeys = [
    'GEMINI_API_KEY',
    'GROQ_API_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'VAULT_MASTER_SECRET',
    'REPLICATE_API_TOKEN',
    'VIETQR_WEBHOOK_SECRET',
    'DEMUCS_POLL_SECRET',
    'TELEGRAM_BOT_TOKEN',
  ];
  let out = input;
  for (const key of secretKeys) {
    const val = process.env[key]?.trim();
    if (val && val.length >= 6) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  out = out
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/AQ\.[0-9A-Za-z._-]{8,}/g, '[REDACTED]')
    .replace(/gsk_[0-9A-Za-z_-]{10,}/g, '[REDACTED]');
  return out;
}
