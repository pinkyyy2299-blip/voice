import { encodeWav16BitPcm } from './wavEncoder';
import { computeAudioAmplitudeMetrics } from '../utils/mediaResponseParser';

export const SUPPORTED_MEDIA_EXTENSIONS = [
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
] as const;

export const MEDIA_ACCEPT_ATTRIBUTE =
  '.mp4,.mov,.webm,.mkv,.mp3,.wav,.m4a,.ogg,video/mp4,video/quicktime,video/webm,video/x-matroska,audio/mpeg,audio/wav,audio/mp4,audio/x-m4a,audio/ogg';

export const MEDIA_EXTRACT_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MB: <=10MB sends original file directly (audio + on-screen subtitles)
export const MAX_DIRECT_INLINE_BYTES = 12 * 1024 * 1024; // 12 MB binary (~16 MB base64 JSON)
export const MAX_ORIGINAL_VIDEO_RETRY_BYTES = 15 * 1024 * 1024; // 15 MB ceiling for automatic original-video retry when extracted WAV yields 0 lines
export const MAX_UPLOAD_MEDIA_BYTES = 60 * 1024 * 1024; // 60 MB ceiling for Files API upload
export const EXTRACT_TARGET_SAMPLE_RATE = 16000; // 16kHz Mono 16-bit PCM WAV (~1.92 MB/min)

const EXTENSION_TO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
};

const ALLOWED_MIME_PREFIXES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/ogg',
  'audio/webm',
]);

export function getFileExtension(fileName: string): string {
  const clean = fileName.trim().toLowerCase();
  const dotIdx = clean.lastIndexOf('.');
  return dotIdx === -1 ? '' : clean.slice(dotIdx);
}

export function inferMediaMimeType(fileName: string, rawMime?: string): string {
  const ext = getFileExtension(fileName);
  const normalizedRaw = (rawMime || '').split(';')[0].trim().toLowerCase();

  if (normalizedRaw === 'audio/mp3') return 'audio/mpeg';
  if (normalizedRaw === 'audio/x-wav' || normalizedRaw === 'audio/wave') return 'audio/wav';
  if (normalizedRaw === 'audio/m4a' || normalizedRaw === 'audio/x-m4a') return 'audio/mp4';

  if (normalizedRaw && ALLOWED_MIME_PREFIXES.has(normalizedRaw)) {
    return normalizedRaw;
  }
  if (ext && EXTENSION_TO_MIME[ext]) {
    return EXTENSION_TO_MIME[ext];
  }
  return normalizedRaw || 'video/mp4';
}

export function isVideoMedia(fileName: string, mimeType?: string): boolean {
  const ext = getFileExtension(fileName);
  if (ext === '.mp4' || ext === '.mov' || ext === '.mkv') return true;
  if (ext === '.mp3' || ext === '.wav' || ext === '.m4a' || ext === '.ogg') return false;
  if (mimeType && mimeType.toLowerCase().startsWith('video/')) return true;
  if (ext === '.webm') return true;
  return false;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export type MediaValidationResult =
  | { ok: true; mimeType: string; isVideo: boolean }
  | { ok: false; error: string };

export function validateMediaFile(file: {
  name: string;
  size: number;
  type?: string;
}): MediaValidationResult {
  if (!file || !file.name) {
    return { ok: false, error: 'Không nhận diện được file vừa chọn.' };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: `File "${file.name}" bị rỗng (0 byte).` };
  }

  const ext = getFileExtension(file.name);
  const normalizedRaw = (file.type || '').split(';')[0].trim().toLowerCase();
  const hasSupportedExt = (SUPPORTED_MEDIA_EXTENSIONS as readonly string[]).includes(ext);
  const hasSupportedMime = ALLOWED_MIME_PREFIXES.has(normalizedRaw);

  if (!hasSupportedExt && !hasSupportedMime) {
    return {
      ok: false,
      error: `Định dạng "${ext || file.type || 'không xác định'}" chưa được hỗ trợ. Vui lòng chọn file: ${SUPPORTED_MEDIA_EXTENSIONS.join(', ')}.`,
    };
  }

  // Allow large videos up to 500MB if browser can extract audio, otherwise check hard upload cap later
  const maxLocalClientBytes = 500 * 1024 * 1024;
  if (file.size > maxLocalClientBytes) {
    return {
      ok: false,
      error: `File quá lớn (${formatFileSize(file.size)}). Vui lòng chọn file dưới 500 MB hoặc cắt ngắn bớt trước khi tải lên.`,
    };
  }

  const mimeType = inferMediaMimeType(file.name, file.type);
  return {
    ok: true,
    mimeType,
    isVideo: isVideoMedia(file.name, mimeType),
  };
}

/**
 * Pure chunked Uint8Array -> Base64 converter (works in both Browser & Node without call-stack overflow).
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    const chunkSize = 0x2000;
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      parts.push(String.fromCharCode(...sub));
    }
    return btoa(parts.join(''));
  }
  return Buffer.from(bytes).toString('base64');
}

/**
 * Extracts the raw Base64 portion after the comma in a Data URL (`data:<mime>;base64,<data>`).
 */
export function stripBase64DataUrlPrefix(dataUrl: string): string {
  const commaIdx = dataUrl.indexOf(',');
  return commaIdx === -1 ? dataUrl.trim() : dataUrl.slice(commaIdx + 1).trim();
}

/**
 * Converts a File or Blob to pure Base64 using `FileReader.readAsDataURL` in the browser
 * (zero corruption, fast native encoding), with clean fallback to `uint8ArrayToBase64` in Node/tests.
 */
export async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          const b64 = stripBase64DataUrlPrefix(reader.result);
          if (b64.length > 0) {
            resolve(b64);
            return;
          }
        }
        reject(new Error('Không thể đọc dữ liệu Base64 từ file vừa chọn.'));
      };
      reader.onerror = () => {
        reject(reader.error ?? new Error('Lỗi FileReader khi mã hóa file sang Base64.'));
      };
      reader.readAsDataURL(blob);
    });
  }

  const buf = await blob.arrayBuffer();
  return uint8ArrayToBase64(new Uint8Array(buf));
}

export interface ExtractedAudioResult {
  wavBlob: Blob;
  durationSec: number;
  sizeBytes: number;
  sampleRate: number;
  peak: number;
  rms: number;
}

/**
 * Extracts audio from a video or audio File in-browser using Web Audio API,
 * resamples to compact Mono 16kHz 16-bit PCM WAV (~1.9 MB/min),
 * and validates RMS/peak amplitude so silent/corrupted audio decodes never silently fail.
 */
export async function extractMono16kWavFromFile(file: File): Promise<ExtractedAudioResult> {
  const arrayBuffer = await file.arrayBuffer();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

  if (!AudioCtx) {
    throw new Error('Trình duyệt không hỗ trợ Web Audio API để tách âm thanh.');
  }

  const decodeCtx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await decodeCtx.close().catch(() => {
      // Ignore close errors on already closed context
    });
  }

  if (!decoded || decoded.duration <= 0 || decoded.length === 0) {
    throw new Error('File không chứa rãnh âm thanh hợp lệ.');
  }

  const targetFrames = Math.max(1, Math.ceil(decoded.duration * EXTRACT_TARGET_SAMPLE_RATE));
  const offlineCtx = new OfflineAudioContext(1, targetFrames, EXTRACT_TARGET_SAMPLE_RATE);

  const source = offlineCtx.createBufferSource();
  source.buffer = decoded;
  source.connect(offlineCtx.destination);
  source.start(0);

  const renderedMono = await offlineCtx.startRendering();
  const monoData = renderedMono.getChannelData(0);

  // Anti-silence guard: reject all-zero / silent decodes so caller falls back to original file
  const metrics = computeAudioAmplitudeMetrics(monoData);
  if (metrics.isSilent) {
    throw new Error(
      `Âm thanh tách ra bị im lặng (peak=${metrics.peak.toFixed(5)}, rms=${metrics.rms.toFixed(5)}).`
    );
  }

  const wavArrayBuffer = encodeWav16BitPcm([monoData], EXTRACT_TARGET_SAMPLE_RATE);
  const wavBlob = new Blob([wavArrayBuffer], { type: 'audio/wav' });

  return {
    wavBlob,
    durationSec: renderedMono.duration,
    sizeBytes: wavBlob.size,
    sampleRate: EXTRACT_TARGET_SAMPLE_RATE,
    peak: metrics.peak,
    rms: metrics.rms,
  };
}

export type PreparedMediaPayload =
  | {
      transport: 'inline';
      base64: string;
      mimeType: string;
      extractedAudio: boolean;
      originalSizeBytes: number;
      payloadSizeBytes: number;
      durationSec?: number;
    }
  | {
      transport: 'files_api';
      blob: Blob;
      mimeType: string;
      fileName: string;
      extractedAudio: boolean;
      originalSizeBytes: number;
      payloadSizeBytes: number;
      durationSec?: number;
    };

/**
 * Prepares the original unmodified File directly (inline if <=12MB, else Gemini Files API up to 60MB).
 * Used for <=10MB direct uploads AND for the automatic 0-segment retry when extracted WAV yielded no dialogue.
 */
export async function prepareOriginalMediaPayload(
  file: File
): Promise<PreparedMediaPayload> {
  const validation = validateMediaFile(file);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  if (file.size <= MAX_DIRECT_INLINE_BYTES) {
    const base64 = await blobToBase64(file);
    return {
      transport: 'inline',
      base64,
      mimeType: validation.mimeType,
      extractedAudio: false,
      originalSizeBytes: file.size,
      payloadSizeBytes: file.size,
    };
  }

  if (file.size <= MAX_UPLOAD_MEDIA_BYTES) {
    return {
      transport: 'files_api',
      blob: file,
      mimeType: validation.mimeType,
      fileName: file.name,
      extractedAudio: false,
      originalSizeBytes: file.size,
      payloadSizeBytes: file.size,
    };
  }

  throw new Error(
    `File "${file.name}" (${formatFileSize(file.size)}) vượt quá giới hạn tải trực tiếp 60 MB.`
  );
}

/**
 * Smart media payload optimizer (10MB threshold + anti-silence fallback):
 * - Files <= 10MB: sends the ORIGINAL file directly via FileReader Base64 (`extractedAudio: false`),
 *   so Gemini hears original audio cleanly AND reads on-screen subtitles in video frames.
 * - Files > 10MB: extracts lightweight Mono 16kHz WAV client-side + checks RMS/peak amplitude.
 *   If extraction fails OR audio is silent, automatically falls back to sending the original file
 *   (inline if <= 12MB, else Gemini Files API up to 60MB).
 */
export async function prepareMediaPayloadForAnalysis(
  file: File
): Promise<PreparedMediaPayload> {
  const validation = validateMediaFile(file);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  // Rule 1: <= 10MB -> Always send original file directly (zero unnecessary WAV re-encoding)
  if (file.size <= MEDIA_EXTRACT_THRESHOLD_BYTES) {
    const base64 = await blobToBase64(file);
    return {
      transport: 'inline',
      base64,
      mimeType: validation.mimeType,
      extractedAudio: false,
      originalSizeBytes: file.size,
      payloadSizeBytes: file.size,
    };
  }

  // Rule 2: > 10MB -> Extract lightweight Mono 16kHz WAV with RMS/peak anti-silence verification
  try {
    const extracted = await extractMono16kWavFromFile(file);
    if (extracted.sizeBytes <= MAX_DIRECT_INLINE_BYTES) {
      const base64 = await blobToBase64(extracted.wavBlob);
      return {
        transport: 'inline',
        base64,
        mimeType: 'audio/wav',
        extractedAudio: true,
        originalSizeBytes: file.size,
        payloadSizeBytes: extracted.sizeBytes,
        durationSec: extracted.durationSec,
      };
    }
    if (extracted.sizeBytes <= MAX_UPLOAD_MEDIA_BYTES) {
      return {
        transport: 'files_api',
        blob: extracted.wavBlob,
        mimeType: 'audio/wav',
        fileName: 'extracted-audio.wav',
        extractedAudio: true,
        originalSizeBytes: file.size,
        payloadSizeBytes: extracted.sizeBytes,
        durationSec: extracted.durationSec,
      };
    }
    throw new Error(
      `Âm thanh tách ra quá dài (${formatFileSize(extracted.sizeBytes)}). Vui lòng cắt ngắn video/âm thanh xuống dưới 25 phút.`
    );
  } catch (extractErr) {
    // Automatic fallback: send original file cleanly when extraction fails OR extracted PCM is silent
    if (file.size <= MAX_DIRECT_INLINE_BYTES) {
      const base64 = await blobToBase64(file);
      return {
        transport: 'inline',
        base64,
        mimeType: validation.mimeType,
        extractedAudio: false,
        originalSizeBytes: file.size,
        payloadSizeBytes: file.size,
      };
    }
    if (file.size <= MAX_UPLOAD_MEDIA_BYTES) {
      return {
        transport: 'files_api',
        blob: file,
        mimeType: validation.mimeType,
        fileName: file.name,
        extractedAudio: false,
        originalSizeBytes: file.size,
        payloadSizeBytes: file.size,
      };
    }
    const reason =
      extractErr instanceof Error ? extractErr.message : 'Trình duyệt không giải mã được codec video.';
    throw new Error(
      `File "${file.name}" (${formatFileSize(file.size)}) vượt quá giới hạn tải trực tiếp 60 MB và trình duyệt không thể tách âm thanh (${reason}). Vui lòng chuyển sang MP3/WAV hoặc video MP4 nhỏ hơn 60 MB.`
    );
  }
}
