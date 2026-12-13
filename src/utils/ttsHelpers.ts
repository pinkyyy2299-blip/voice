/**
 * Pure TTS sanitization, voice validation, and WAV/PCM audio wrapping helpers.
 * Designed for Gemini 2.5 TTS models (`gemini-2.5-flash-preview-tts`,
 * `gemini-2.5-pro-preview-tts`) to prevent `finishReason: "OTHER"` errors
 * and guarantee valid RIFF/WAV playback even when Gemini returns raw PCM.
 */

export const VALID_TTS_VOICES = [
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Aoede',
  'Leda',
  'Orus',
  'Zephyr',
] as const;

export type ValidTtsVoice = (typeof VALID_TTS_VOICES)[number];

const VALID_VOICE_SET = new Set<string>(VALID_TTS_VOICES);

/**
 * Resolve a safe prebuilt Gemini TTS voice name.
 * Falls back to 'Puck' for male speakers and 'Kore' for female/unknown speakers.
 */
export function resolveSafeTtsVoice(
  voiceName?: string | null,
  gender?: string | null
): ValidTtsVoice {
  const trimmed = (voiceName ?? '').trim();
  if (trimmed && VALID_VOICE_SET.has(trimmed)) {
    return trimmed as ValidTtsVoice;
  }
  const g = (gender ?? '').trim().toLowerCase();
  if (
    g === 'male' ||
    g === 'nam' ||
    g === 'm' ||
    g === 'boy' ||
    g === 'man' ||
    g.includes('nam') ||
    /\bmale\b/.test(g)
  ) {
    return 'Puck';
  }
  return 'Kore';
}

/**
 * Clean Khmer/dialogue text before sending to Gemini TTS models.
 * - Removes zero-width and invisible control characters
 * - Strips bracketed stage directions `[...]` and parenthetical cues `(...)`
 * - Strips Markdown syntax tokens (`*`, `#`, `_`, `` ` ``, `~`, `>`)
 * - Normalizes whitespace
 */
export function sanitizeTtsText(rawText: string): string {
  if (!rawText) return '';
  return (
    rawText
      // Remove invisible Unicode format/directional characters (except Khmer ZWJ/ZWNJ inside clusters? Actually keep \u200C/\u200D ONLY if between Khmer chars; safer to remove BOM & LTR/RTL marks & ZWSP)
      .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
      // Remove ASCII control chars except newline and tab
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
      // Strip bracketed stage directions / sound notes like [nhạc], [music], [cười]
      .replace(/\[[^\]]*\]/g, ' ')
      // Strip parenthetical stage directions like (cười), (nhỏ giọng)
      .replace(/\([^)]*\)/g, ' ')
      // Strip Markdown formatting symbols
      .replace(/[*#_`~>|]+/g, '')
      // Collapse repeated punctuation noise that can trip TTS
      .replace(/([.!?,;:។៕៖]){4,}/g, '$1')
      // Normalize whitespace and remove stray space before punctuation
      .replace(/\s+/g, ' ')
      .replace(/\s+([.!?,;:។៕៖])/g, '$1')
      .trim()
  );
}

/**
 * Check whether sanitized text contains at least one pronounceable letter or digit
 * (Khmer Unicode block U+1780..U+17FF, Latin/Vietnamese letters, or numbers).
 */
export function hasPronounceableContent(text: string): boolean {
  if (!text) return false;
  return /[\p{L}\p{N}\u1780-\u17FF]/u.test(text);
}

/**
 * Extract sample rate from Gemini audio MIME types such as
 * `audio/L16;codec=pcm;rate=24000` or `audio/pcm;rate=16000`.
 */
export function parsePcmSampleRateFromMime(
  mimeType?: string | null,
  fallbackRate = 24000
): number {
  const m = String(mimeType ?? '').match(/rate\s*=\s*(\d{4,6})/i);
  if (m) {
    const parsed = parseInt(m[1], 10);
    if (Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000) {
      return parsed;
    }
  }
  return fallbackRate;
}

/**
 * Detect whether a byte buffer already starts with a valid RIFF/WAVE header.
 */
export function isRiffWavBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 44 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  );
}

/**
 * Wrap raw 16-bit signed little-endian PCM bytes in a standard 44-byte RIFF/WAVE header.
 */
export function wrapPcm16AsWavBytes(
  pcmBytes: Uint8Array,
  sampleRate = 24000,
  numChannels = 1
): Uint8Array {
  // Ensure even byte length for 16-bit PCM
  const dataSize = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  out.set(pcmBytes.subarray(0, dataSize), 44);
  return out;
}

/**
 * Ensure Gemini audio bytes are a valid RIFF/WAVE buffer (or pass through non-PCM
 * encoded formats like MP3/OGG/MP4 untouched).
 */
export function ensureWavBytes(
  bytes: Uint8Array,
  mimeType?: string | null,
  defaultSampleRate = 24000
): { wavBytes: Uint8Array; wasRawPcm: boolean; sampleRate: number; mimeType: string } {
  const sampleRate = parsePcmSampleRateFromMime(mimeType, defaultSampleRate);
  if (isRiffWavBytes(bytes)) {
    return {
      wavBytes: bytes,
      wasRawPcm: false,
      sampleRate,
      mimeType: 'audio/wav',
    };
  }

  const lowerMime = String(mimeType ?? '').toLowerCase();
  const isCompressedAudio =
    lowerMime.includes('mpeg') ||
    lowerMime.includes('mp3') ||
    lowerMime.includes('ogg') ||
    lowerMime.includes('webm') ||
    lowerMime.includes('mp4') ||
    lowerMime.includes('aac');

  if (isCompressedAudio) {
    return {
      wavBytes: bytes,
      wasRawPcm: false,
      sampleRate,
      mimeType: mimeType || 'audio/mpeg',
    };
  }

  // Raw PCM (`audio/L16;codec=pcm;rate=24000`, `audio/pcm`, or headerless audio/wav)
  return {
    wavBytes: wrapPcm16AsWavBytes(bytes, sampleRate, 1),
    wasRawPcm: true,
    sampleRate,
    mimeType: 'audio/wav',
  };
}

/**
 * Encode bytes to base64 safely in both browser and Node.js runtimes.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * Generate a valid silent RIFF/WAVE base64 payload for unpronounceable lines
 * or per-line fallback so batch dubbing never aborts mid-video.
 */
export function createSilentWavBase64(
  durationSec = 1.0,
  sampleRate = 24000
): string {
  const safeDuration = Math.max(0.25, Math.min(12, Number.isFinite(durationSec) ? durationSec : 1.0));
  const numSamples = Math.max(1, Math.round(safeDuration * sampleRate));
  const pcmBytes = new Uint8Array(numSamples * 2); // zero-filled 16-bit PCM silence
  const wavBytes = wrapPcm16AsWavBytes(pcmBytes, sampleRate, 1);
  return uint8ArrayToBase64(wavBytes);
}
