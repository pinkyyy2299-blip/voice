/**
 * Server-side log redaction helper — scrubs environment secrets and known API key / token formats
 * (Gemini AIza..., Google AQ..., Groq gsk_..., Replicate r8_..., Supabase sb_secret_..., JWTs, Bearer/Apikey)
 * before writing error messages to logs.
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
    'AZURE_TRANSLATOR_KEY',
    'AZURE_SPEECH_KEY',
  ];
  let out = input;
  for (const key of secretKeys) {
    const val = process.env[key]?.trim();
    if (val && val.length >= 6) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  const multiGemini = process.env.GEMINI_API_KEYS?.trim();
  if (multiGemini) {
    for (const part of multiGemini.split(/[\s,;]+/)) {
      const clean = part.trim();
      if (clean.length >= 6) {
        out = out.split(clean).join('[REDACTED]');
      }
    }
  }
  out = out
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/AQ\.[0-9A-Za-z._-]{8,}/g, '[REDACTED]')
    .replace(/gsk_[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/\br8_[0-9A-Za-z_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bsb_secret_[0-9A-Za-z._-]{8,}\b/gi, '[REDACTED]')
    .replace(/\beyJ[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\b/g, '[REDACTED]')
    .replace(/\b(Bearer|Apikey|Api[_-]?Key)\s+[0-9A-Za-z._-]{8,}/gi, '$1 [REDACTED]');
  return out;
}

