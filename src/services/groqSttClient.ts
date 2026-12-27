import { sanitizeRawApiError } from '../utils/modelSelector';
import { recordApiQuotaEvent } from '../utils/dailyQuotaTracker';

export const GROQ_WHISPER_API_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
export const GROQ_WHISPER_DEFAULT_MODEL = 'whisper-large-v3-turbo';
export const GROQ_MAX_AUDIO_BYTES = 24 * 1024 * 1024;
export const GROQ_DEFAULT_TIMEOUT_MS = 35_000;

export interface GroqWhisperSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface GroqWhisperTranscriptResult {
  text: string;
  language: string;
  durationSec: number;
  segments: GroqWhisperSegment[];
  modelUsed: string;
}

export interface GroqStep1BTranscriptLine {
  s: string;
  e: string;
  text: string;
}

export interface TranscribeWithGroqWhisperParams {
  apiKey: string;
  audioBlob: Blob;
  fileName?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  model?: string;
}

const KNOWN_WHISPER_WATERMARK_PATTERNS: RegExp[] = [
  /^\s*(subtitles?\s+by|transcribed\s+by|amara\.org|sous-titres\s+r[eé]alis[eé]s)/i,
  /^\s*(h[aã]y\s+subscribe\s+cho\s+k[eê]nh|đăng\s+k[yý]\s+k[eê]nh\s+để\s+kh[oô]ng\s+bỏ\s+lỡ)/i,
  /^\s*(mbc\s*뉴스|시청해\s*주셔서\s*감사합니다|ご視聴ありがとうございました)\s*[.!?。]*$/i,
];

/**
 * Scrubs any Groq API key (`gsk_...`) or raw bearer secret from error text
 * so personal credentials can never leak into logs, diagnostics, or UI errors.
 */
export function scrubGroqErrorText(input: string, apiKey?: string): string {
  let out = typeof input === 'string' ? input : String(input ?? '');
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 6) {
    out = out.split(trimmedKey).join('[REDACTED]');
  }
  out = out.replace(/\bgsk_[A-Za-z0-9_-]{8,}\b/g, 'gsk_[REDACTED]');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1[REDACTED]');
  return sanitizeRawApiError(out);
}

function isWhisperHallucinationText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  // Must contain at least one letter or number (Unicode-aware for Khmer, Vietnamese, CJK, Latin).
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return true;

  for (const pattern of KNOWN_WHISPER_WATERMARK_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }

  // Detect single-character spam (e.g., "aaaaaa" or "........") dominating the segment.
  const compactChars = trimmed.replace(/\s+/g, '');
  if (compactChars.length >= 6) {
    const repeatedCharMatch = compactChars.match(/(.)\1{5,}/u);
    if (repeatedCharMatch && repeatedCharMatch[0].length / compactChars.length >= 0.7) {
      return true;
    }
  }

  // Detect repeated short token sequences (1-3 words repeated >= 4 consecutive times).
  const tokens = trimmed
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length >= 4) {
    for (let phraseLen = 1; phraseLen <= 3; phraseLen++) {
      if (tokens.length < phraseLen * 4) continue;
      let runCount = 1;
      for (let i = phraseLen; i + phraseLen <= tokens.length; i += phraseLen) {
        let same = true;
        for (let k = 0; k < phraseLen; k++) {
          if (tokens[i + k] !== tokens[i - phraseLen + k]) {
            same = false;
            break;
          }
        }
        if (same) {
          runCount += 1;
          if (runCount >= 4) {
            return true;
          }
        } else {
          runCount = 1;
        }
      }
    }
  }

  return false;
}

/**
 * Pure parser for Groq Whisper `verbose_json` responses.
 * Filters empty text, high `no_speech_prob` (> 0.85), and repetition hallucinations,
 * clamps `startSec >= 0`, and enforces `endSec > startSec + 0.15`.
 */
export function parseGroqVerboseJsonResponse(raw: unknown): GroqWhisperTranscriptResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const obj = raw as Record<string, unknown>;
  const rawSegments = Array.isArray(obj.segments) ? obj.segments : [];
  const segments: GroqWhisperSegment[] = [];

  for (const item of rawSegments) {
    if (!item || typeof item !== 'object') continue;
    const seg = item as Record<string, unknown>;

    const noSpeechProb =
      typeof seg.no_speech_prob === 'number'
        ? seg.no_speech_prob
        : typeof seg.no_speech_prob === 'string'
          ? Number(seg.no_speech_prob)
          : NaN;
    if (Number.isFinite(noSpeechProb) && noSpeechProb > 0.85) {
      continue;
    }

    const rawText = typeof seg.text === 'string' ? seg.text.replace(/\s+/g, ' ').trim() : '';
    if (!rawText || isWhisperHallucinationText(rawText)) {
      continue;
    }

    const rawStart = Number(seg.start);
    const rawEnd = Number(seg.end);
    const startSec = Number.isFinite(rawStart) ? Math.max(0, Number(rawStart.toFixed(3))) : 0;
    const minValidEnd = Number((startSec + 0.2).toFixed(3));
    const endSec =
      Number.isFinite(rawEnd) && rawEnd > startSec + 0.15
        ? Number(rawEnd.toFixed(3))
        : minValidEnd;

    segments.push({
      startSec,
      endSec,
      text: rawText,
    });
  }

  if (segments.length === 0) {
    return null;
  }

  const rawDuration = Number(obj.duration);
  const lastEndSec = segments[segments.length - 1].endSec;
  const durationSec =
    Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.max(Number(rawDuration.toFixed(3)), lastEndSec)
      : lastEndSec;

  const language =
    typeof obj.language === 'string' && obj.language.trim() ? obj.language.trim() : 'unknown';
  const modelUsed =
    typeof obj.model === 'string' && obj.model.trim()
      ? obj.model.trim()
      : GROQ_WHISPER_DEFAULT_MODEL;
  const text = segments
    .map((s) => s.text)
    .join(' ')
    .trim();

  return {
    text,
    language,
    durationSec,
    segments,
    modelUsed,
  };
}

/**
 * Formats seconds into `MM:SS.s` (e.g. `00:01.2`, `01:05.8`) with safe carry-over on `.96+`.
 */
export function formatGroqTimecode(sec: number): string {
  const safeSec = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  const totalTenths = Math.round(safeSec * 10);
  const mins = Math.floor(totalTenths / 600);
  const remTenths = totalTenths % 600;
  const secs = Math.floor(remTenths / 10);
  const tenths = remTenths % 10;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

/**
 * Maps normalized Groq Whisper segments into compact `MM:SS.s` items ready for Gemini Step 1B.
 */
export function buildGroqTranscriptForGeminiStep1B(
  groqRes: GroqWhisperTranscriptResult
): GroqStep1BTranscriptLine[] {
  if (!groqRes || !Array.isArray(groqRes.segments)) {
    return [];
  }
  return groqRes.segments
    .filter((seg) => Boolean(seg?.text?.trim()))
    .map((seg) => {
      const startSec = Math.max(0, Number.isFinite(seg.startSec) ? seg.startSec : 0);
      const endSec =
        Number.isFinite(seg.endSec) && seg.endSec > startSec + 0.15 ? seg.endSec : startSec + 0.2;
      return {
        s: formatGroqTimecode(startSec),
        e: formatGroqTimecode(endSec),
        text: seg.text.trim(),
      };
    });
}

function createAbortError(message = 'Đã hủy yêu cầu Groq Whisper.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Direct browser-to-Groq Whisper transcription using the user's personal Groq API key (BYOK).
 * Never stores, logs, or leaks the plaintext API key in thrown errors.
 */
export async function transcribeAudioWithGroqWhisper(
  params: TranscribeWithGroqWhisperParams
): Promise<GroqWhisperTranscriptResult> {
  const cleanKey = typeof params.apiKey === 'string' ? params.apiKey.trim() : '';
  if (!cleanKey) {
    throw new Error('Thiếu Groq API Key hợp lệ.');
  }

  if (!params.audioBlob || params.audioBlob.size <= 0) {
    throw new Error('Tệp âm thanh gửi Groq Whisper bị rỗng.');
  }
  if (params.audioBlob.size > GROQ_MAX_AUDIO_BYTES) {
    throw new Error(
      `Âm thanh vượt giới hạn ${Math.round(GROQ_MAX_AUDIO_BYTES / (1024 * 1024))} MB của Groq Whisper.`
    );
  }

  if (params.signal?.aborted) {
    throw createAbortError();
  }

  const modelName = params.model?.trim() || GROQ_WHISPER_DEFAULT_MODEL;
  const fileName = params.fileName?.trim() || 'audio.wav';
  const timeoutMs =
    typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs
      : GROQ_DEFAULT_TIMEOUT_MS;
  const fetchFn = params.fetchImpl ?? globalThis.fetch;

  const formData = new FormData();
  formData.append('file', params.audioBlob, fileName);
  formData.append('model', modelName);
  formData.append('response_format', 'verbose_json');
  formData.append('temperature', '0');

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    controller.abort();
  };
  params.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchFn(GROQ_WHISPER_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cleanKey}`,
      },
      body: formData,
      signal: controller.signal,
    });

    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        bodyText = '';
      }
      let extractedDetail = bodyText;
      try {
        const parsedErr = JSON.parse(bodyText) as { error?: { message?: string }; message?: string };
        if (parsedErr?.error?.message) {
          extractedDetail = parsedErr.error.message;
        } else if (parsedErr?.message) {
          extractedDetail = parsedErr.message;
        }
      } catch {
        // Keep plain text response
      }
      const safeDetail = scrubGroqErrorText(extractedDetail || response.statusText || 'Request failed', cleanKey);
      if (response.status === 401 || response.status === 403) {
        recordApiQuotaEvent({ provider: 'groqStt', outcome: 'error' });
        throw new Error(`[Groq HTTP ${response.status}] Groq API Key không hợp lệ hoặc đã bị thu hồi: ${safeDetail}`);
      }
      if (response.status === 429) {
        recordApiQuotaEvent({ provider: 'groqStt', outcome: '429' });
        throw new Error(`[Groq HTTP 429] Groq Whisper tạm chạm giới hạn tần suất (429): ${safeDetail}`);
      }
      recordApiQuotaEvent({ provider: 'groqStt', outcome: 'error' });
      throw new Error(`[Groq HTTP ${response.status}] ${safeDetail}`);
    }

    const jsonPayload = (await response.json()) as unknown;
    const normalized = parseGroqVerboseJsonResponse(jsonPayload);
    if (!normalized) {
      recordApiQuotaEvent({ provider: 'groqStt', outcome: 'error' });
      throw new Error('Groq Whisper không trích xuất được câu thoại hợp lệ từ tệp âm thanh.');
    }
    recordApiQuotaEvent({ provider: 'groqStt', outcome: 'ok' });
    return {
      ...normalized,
      modelUsed: modelName,
    };
  } catch (err) {
    if (params.signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new Error(`Groq Whisper quá thời gian phản hồi (${Math.round(timeoutMs / 1000)}s).`);
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw createAbortError();
    }
    const rawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown Groq error');
    throw new Error(scrubGroqErrorText(rawMsg, cleanKey));
  } finally {
    clearTimeout(timeoutId);
    params.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export const GROQ_MODELS_API_URL = 'https://api.groq.com/openai/v1/models';
const GROQ_KEY_429_COOLDOWN_MS = 60_000;
const groqKeyCooldownMap = new Map<string, number>();

export function resetGroqKeyCooldownsForTesting(): void {
  groqKeyCooldownMap.clear();
}

export function markGroqKeyCooldown(apiKey: string, cooldownMs = GROQ_KEY_429_COOLDOWN_MS, nowMs = Date.now()): void {
  const clean = apiKey.trim();
  if (!clean) return;
  groqKeyCooldownMap.set(clean, nowMs + Math.max(5_000, cooldownMs));
}

export function getGroqKeyCooldownRemainingMs(apiKey: string, nowMs = Date.now()): number {
  const clean = apiKey.trim();
  if (!clean) return 0;
  const until = groqKeyCooldownMap.get(clean) ?? 0;
  if (until <= nowMs) {
    if (until > 0) groqKeyCooldownMap.delete(clean);
    return 0;
  }
  return until - nowMs;
}

/**
 * Orders a list of Groq API keys with non-cooling keys first and cooling keys last (earliest expiry first).
 */
export function getReadyOrderedGroqKeys(apiKeys: string[], nowMs = Date.now()): string[] {
  const unique = Array.from(new Set(apiKeys.map((k) => k.trim()).filter(Boolean)));
  const ready: string[] = [];
  const cooling: Array<{ key: string; until: number }> = [];
  for (const key of unique) {
    const until = groqKeyCooldownMap.get(key) ?? 0;
    if (until > nowMs) {
      cooling.push({ key, until });
    } else {
      if (until > 0) groqKeyCooldownMap.delete(key);
      ready.push(key);
    }
  }
  cooling.sort((a, b) => a.until - b.until);
  return [...ready, ...cooling.map((c) => c.key)];
}

/**
 * Runs Groq Whisper transcription across a pool of 1–5 personal Groq API keys,
 * automatically rotating to the next key on HTTP 429 / auth failure / transient 5xx.
 */
export async function transcribeAudioWithGroqKeyPool(
  params: Omit<TranscribeWithGroqWhisperParams, 'apiKey'> & { apiKeys: string[] }
): Promise<GroqWhisperTranscriptResult> {
  const ordered = getReadyOrderedGroqKeys(params.apiKeys);
  if (ordered.length === 0) {
    throw new Error('Thiếu Groq API Key hợp lệ.');
  }

  let lastErr: Error | null = null;
  for (const apiKey of ordered) {
    if (params.signal?.aborted) {
      throw createAbortError();
    }
    try {
      return await transcribeAudioWithGroqWhisper({
        ...params,
        apiKey,
      });
    } catch (err) {
      if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('HTTP 429')) {
        markGroqKeyCooldown(apiKey);
      }
      lastErr = err instanceof Error ? err : new Error(msg);
    }
  }

  throw lastErr ?? new Error('Tất cả Groq API Key đều tạm không khả dụng.');
}

export interface TestGroqKeyResult {
  ok: boolean;
  modelCount?: number;
  hasWhisper?: boolean;
  hasLlama?: boolean;
  message?: string;
  error?: string;
}

/**
 * Zero-token metadata probe (`GET /openai/v1/models`) verifying a personal Groq API key.
 */
export async function testGroqApiKey(
  apiKey: string,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch
): Promise<TestGroqKeyResult> {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey || !cleanKey.startsWith('gsk_') || cleanKey.length < 20 || /[\s\r\n]/.test(cleanKey)) {
    return { ok: false, error: 'Groq API Key phải bắt đầu bằng "gsk_" và không chứa khoảng trắng.' };
  }

  const fetchFn = fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 10_000);

  try {
    const res = await fetchFn(GROQ_MODELS_API_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cleanKey}`,
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const safe = scrubGroqErrorText(bodyText || `HTTP ${res.status}`, cleanKey);
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: `Groq Key không hợp lệ hoặc đã bị thu hồi (HTTP ${res.status}).` };
      }
      if (res.status === 429) {
        return { ok: false, error: 'Groq tạm chạm giới hạn tốc độ (HTTP 429). Vui lòng thử lại sau ít giây.' };
      }
      return { ok: false, error: `Kiểm tra Groq Key thất bại (HTTP ${res.status}): ${safe}` };
    }

    const payload = (await res.json().catch(() => ({}))) as {
      data?: Array<{ id?: string }>;
    };
    const ids = Array.isArray(payload.data)
      ? payload.data.map((m) => String(m?.id || '').toLowerCase()).filter(Boolean)
      : [];
    const hasWhisper = ids.some((id) => id.includes('whisper'));
    const hasLlama = ids.some((id) => id.includes('llama'));
    return {
      ok: true,
      modelCount: ids.length,
      hasWhisper,
      hasLlama,
      message: `Groq Key hoạt động tốt (${ids.length} model · ${hasWhisper ? 'Whisper ✓' : 'Whisper —'} · ${hasLlama ? 'Llama LLM ✓' : 'LLM —'} · 0 token tiêu thụ).`,
    };
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, error: 'Đã hủy kiểm tra Groq Key.' };
    }
    if (timedOut) {
      return { ok: false, error: 'Kiểm tra Groq Key quá thời gian chờ (10s).' };
    }
    return {
      ok: false,
      error: scrubGroqErrorText(err instanceof Error ? err.message : String(err), cleanKey),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
