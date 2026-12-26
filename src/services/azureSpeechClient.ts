import { sanitizeRawApiError } from '../utils/modelSelector';
import {
  isValidAzureSpeechKeyFormat,
  isValidAzureSpeechRegion,
  sanitizeAzureSpeechKey,
  sanitizeAzureSpeechRegion,
} from '../utils/apiKeyManager';
import { recordApiQuotaEvent } from '../utils/dailyQuotaTracker';

/**
 * Browser-direct Personal Azure Speech F0 BYOK Khmer TTS client.
 *
 * Purpose:
 * - Offloads Khmer TTS synthesis (`km-KH-SreymomNeural` / `km-KH-PisethNeural`) from Gemini
 *   TTS Free Tier (~10–15 RPD/key) using the user's own free Azure Speech F0 key (500,000 chars/month),
 *   with zero impact on any shared server budget.
 * - Strictly validates region slug (prevents SSRF/hostname injection), escapes SSML XML,
 *   splits long inputs cleanly into <= 550-char chunks, concatenates 24kHz PCM16 buffers,
 *   and scrubs the raw subscription key from all errors.
 */

export const AZURE_SPEECH_SAMPLE_RATE = 24000;
export const AZURE_SPEECH_OUTPUT_FORMAT = 'raw-24khz-16bit-mono-pcm';
export const AZURE_SPEECH_CHUNK_MAX_CHARS = 550;
export const AZURE_SPEECH_MAX_TOTAL_CHARS = 6000;
export const AZURE_SPEECH_MAX_PCM_BYTES = 8 * 1024 * 1024;
export const AZURE_SPEECH_TIMEOUT_MS = 28_000;
export const AZURE_SPEECH_TEST_TIMEOUT_MS = 10_000;

export const COMMON_AZURE_SPEECH_REGIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'southeastasia', label: 'Southeast Asia (Singapore)' },
  { id: 'eastasia', label: 'East Asia (Hong Kong)' },
  { id: 'eastus', label: 'East US' },
  { id: 'westus2', label: 'West US 2' },
  { id: 'japaneast', label: 'Japan East' },
  { id: 'koreacentral', label: 'Korea Central' },
  { id: 'westeurope', label: 'West Europe' },
];

export interface PersonalAzureTtsLine {
  text: string;
  gender?: string;
}

export interface PersonalAzureTtsResult {
  audioBase64: string;
  mimeType: string;
  sampleRate: number;
  modelUsed: string;
  autoFallbackUsed: boolean;
}

export interface TestPersonalAzureSpeechResult {
  ok: boolean;
  khmerVoiceCount?: number;
  message?: string;
  error?: string;
}

function createAbortError(message = 'Đã hủy yêu cầu Azure Speech.'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function scrubAzureSpeechErrorText(input: string, apiKey?: string): string {
  let out = typeof input === 'string' ? input : String(input ?? '');
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 8) {
    out = out.split(trimmedKey).join('[REDACTED]');
  }
  out = out.replace(/(Ocp-Apim-Subscription-Key\s*[:=]\s*)\S+/gi, '$1[REDACTED]');
  return sanitizeRawApiError(out);
}

function escapeXmlText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function resolveAzureKhmerVoice(gender?: string): string {
  return /female|nữ|woman/i.test(gender || '') ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
}

export function buildPersonalAzureKhmerSsml(lines: PersonalAzureTtsLine[]): string {
  return (
    '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="km-KH">' +
    lines
      .map((line) => {
        const voice = resolveAzureKhmerVoice(line.gender);
        return `<voice name="${voice}">${escapeXmlText(line.text.trim())}</voice>`;
      })
      .join('') +
    '</speak>'
  );
}

function splitLongTextForAzure(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean ? [clean] : [];
  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let splitIdx = Math.max(
      window.lastIndexOf('។'),
      window.lastIndexOf('.'),
      window.lastIndexOf('!'),
      window.lastIndexOf('?'),
      window.lastIndexOf('\n')
    );
    if (splitIdx < Math.floor(maxChars * 0.35)) {
      splitIdx = window.lastIndexOf(' ');
    }
    if (splitIdx <= 0) {
      splitIdx = maxChars;
    } else {
      splitIdx += 1;
    }
    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Packs dialogue lines into sequential SSML batches of at most `AZURE_SPEECH_CHUNK_MAX_CHARS` chars.
 */
export function partitionAzureSpeechBatches(
  lines: PersonalAzureTtsLine[],
  maxChars = AZURE_SPEECH_CHUNK_MAX_CHARS
): PersonalAzureTtsLine[][] {
  const expanded: PersonalAzureTtsLine[] = [];
  for (const line of lines) {
    if (!line || typeof line.text !== 'string' || !line.text.trim()) continue;
    for (const piece of splitLongTextForAzure(line.text, maxChars)) {
      expanded.push({ text: piece, gender: line.gender });
    }
  }

  const batches: PersonalAzureTtsLine[][] = [];
  let current: PersonalAzureTtsLine[] = [];
  let currentLen = 0;

  for (const item of expanded) {
    if (current.length > 0 && currentLen + item.text.length > maxChars) {
      batches.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(item);
    currentLen += item.text.length;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const step = 8192;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Synthesizes Khmer audio directly via the user's personal Azure Speech F0 subscription.
 */
export async function synthesizeWithPersonalAzureSpeech(params: {
  apiKey: string;
  region: string;
  lines: PersonalAzureTtsLine[];
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<PersonalAzureTtsResult> {
  const cleanKey = sanitizeAzureSpeechKey(params.apiKey);
  const cleanRegion = sanitizeAzureSpeechRegion(params.region);
  if (!cleanKey || !isValidAzureSpeechKeyFormat(cleanKey)) {
    throw new Error('Azure Speech Key cá nhân chưa đúng định dạng.');
  }
  if (!cleanRegion || !isValidAzureSpeechRegion(cleanRegion)) {
    throw new Error('Region Azure Speech không hợp lệ (ví dụ: southeastasia, eastus).');
  }

  const batches = partitionAzureSpeechBatches(params.lines);
  if (batches.length === 0) {
    throw new Error('Nội dung lời thoại gửi Azure Speech bị trống.');
  }

  const totalChars = batches.reduce(
    (sum, batch) => sum + batch.reduce((s, item) => s + item.text.length, 0),
    0
  );
  if (totalChars > AZURE_SPEECH_MAX_TOTAL_CHARS) {
    throw new Error(
      `Lời thoại quá dài (${totalChars} ký tự; tối đa ${AZURE_SPEECH_MAX_TOTAL_CHARS} ký tự mỗi lượt Azure BYOK).`
    );
  }

  if (params.signal?.aborted) {
    throw createAbortError();
  }

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = params.timeoutMs ?? AZURE_SPEECH_TIMEOUT_MS;
  const endpoint = `https://${cleanRegion}.tts.speech.microsoft.com/cognitiveservices/v1`;
  const pcmChunks: Uint8Array[] = [];
  let totalBytes = 0;

  for (const batch of batches) {
    if (params.signal?.aborted) {
      throw createAbortError();
    }
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': cleanKey,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': AZURE_SPEECH_OUTPUT_FORMAT,
        },
        body: buildPersonalAzureKhmerSsml(batch),
        signal: controller.signal,
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const safeDetail = scrubAzureSpeechErrorText(bodyText || `HTTP ${res.status}`, cleanKey);
        if (res.status === 429) {
          recordApiQuotaEvent({ provider: 'azureSpeech', outcome: '429' });
          throw new Error(`[Azure Speech BYOK HTTP 429] Chạm giới hạn tốc độ/hạn mức F0: ${safeDetail}`);
        }
        recordApiQuotaEvent({ provider: 'azureSpeech', outcome: 'error' });
        if (res.status === 401 || res.status === 403) {
          throw new Error(
            `[Azure Speech BYOK HTTP ${res.status}] Key hoặc Region Azure Speech không hợp lệ: ${safeDetail}`
          );
        }
        throw new Error(`[Azure Speech BYOK HTTP ${res.status}] ${safeDetail}`);
      }

      const pcm = new Uint8Array(await res.arrayBuffer());
      if (pcm.byteLength < 2 || pcm.byteLength % 2 !== 0) {
        recordApiQuotaEvent({ provider: 'azureSpeech', outcome: 'error' });
        throw new Error('Azure Speech trả về dữ liệu PCM không hợp lệ.');
      }
      totalBytes += pcm.byteLength;
      if (totalBytes > AZURE_SPEECH_MAX_PCM_BYTES) {
        recordApiQuotaEvent({ provider: 'azureSpeech', outcome: 'error' });
        throw new Error('Âm thanh Azure Speech vượt dung lượng an toàn cho phép.');
      }
      pcmChunks.push(pcm);
    } catch (err) {
      if (params.signal?.aborted) {
        throw createAbortError();
      }
      if (timedOut) {
        recordApiQuotaEvent({ provider: 'azureSpeech', outcome: 'error' });
        throw new Error(`Azure Speech quá thời gian phản hồi (${Math.round(timeoutMs / 1000)}s).`);
      }
      if (err instanceof Error && err.message.startsWith('[Azure Speech BYOK')) {
        throw err;
      }
      recordApiQuotaEvent({ provider: 'azureSpeech', outcome: 'error' });
      throw new Error(
        scrubAzureSpeechErrorText(err instanceof Error ? err.message : String(err), cleanKey)
      );
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of pcmChunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  recordApiQuotaEvent({ provider: 'azureSpeech', outcome: 'ok' });
  return {
    audioBase64: bytesToBase64(combined),
    mimeType: `audio/pcm;rate=${AZURE_SPEECH_SAMPLE_RATE}`,
    sampleRate: AZURE_SPEECH_SAMPLE_RATE,
    modelUsed: 'azure-speech-byok',
    autoFallbackUsed: true,
  };
}

/**
 * Zero-cost metadata probe (`GET /cognitiveservices/voices/list`) verifying the user's
 * personal Azure Speech key + region and confirming Khmer neural voices are available.
 */
export async function testPersonalAzureSpeechKey(params: {
  apiKey: string;
  region: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<TestPersonalAzureSpeechResult> {
  const cleanKey = sanitizeAzureSpeechKey(params.apiKey);
  const cleanRegion = sanitizeAzureSpeechRegion(params.region);
  if (!cleanKey) {
    return { ok: false, error: 'Azure Speech Key chưa đúng định dạng (tối thiểu 16 ký tự, không khoảng trắng).' };
  }
  if (!cleanRegion) {
    return { ok: false, error: 'Region không hợp lệ (ví dụ: southeastasia, eastus).' };
  }

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  params.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, AZURE_SPEECH_TEST_TIMEOUT_MS);

  try {
    const res = await fetchFn(
      `https://${cleanRegion}.tts.speech.microsoft.com/cognitiveservices/voices/list`,
      {
        method: 'GET',
        headers: {
          'Ocp-Apim-Subscription-Key': cleanKey,
        },
        signal: controller.signal,
      }
    );

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          error: `Azure từ chối kết nối (HTTP ${res.status}). Hãy kiểm tra lại Subscription Key và Region (${cleanRegion}).`,
        };
      }
      if (res.status === 429) {
        return {
          ok: false,
          error: 'Azure Speech đang tạm chạm giới hạn tốc độ (HTTP 429). Vui lòng thử lại sau ít phút.',
        };
      }
      return {
        ok: false,
        error: `Kiểm tra Azure Speech thất bại (HTTP ${res.status}).`,
      };
    }

    const voices = (await res.json().catch(() => [])) as Array<{ Locale?: string; ShortName?: string }>;
    const khmerVoices = Array.isArray(voices)
      ? voices.filter((v) => typeof v?.Locale === 'string' && v.Locale.toLowerCase() === 'km-kh')
      : [];
    return {
      ok: true,
      khmerVoiceCount: khmerVoices.length,
      message:
        khmerVoices.length > 0
          ? `Kết nối thành công (${cleanRegion}) · hỗ trợ ${khmerVoices.length} giọng Khmer Neural (0 ký tự tiêu thụ).`
          : `Kết nối thành công (${cleanRegion}).`,
    };
  } catch (err) {
    if (params.signal?.aborted) {
      return { ok: false, error: 'Đã hủy kiểm tra Azure Speech.' };
    }
    if (timedOut) {
      return { ok: false, error: 'Kiểm tra Azure Speech quá thời gian chờ (10s).' };
    }
    return {
      ok: false,
      error: scrubAzureSpeechErrorText(err instanceof Error ? err.message : String(err), cleanKey),
    };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onAbort);
  }
}
