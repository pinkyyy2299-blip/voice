import { encodeWav16BitPcm } from './wavEncoder';
import { encodeWav16BitPcmAsync } from './dspWorkerClient';
import { computeAudioAmplitudeMetrics } from '../utils/mediaResponseParser';
import { seedDecodedAudioCache } from './mixer';
import { extractCompressedAudioViaFfmpeg, isFfmpegWasmReady, isValidMp3Bytes } from './videoMuxer';
import { addDiagnosticLog } from '../utils/diagnosticsLog';
import type { VisualKeyframe } from '../types';

export { isValidMp3Bytes };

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

export const MEDIA_EXTRACT_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MB legacy threshold (kept for compatibility)
export const AUDIO_CHUNKING_EXTRACT_THRESHOLD_BYTES = 400 * 1024; // 400 KB: decode audio files > 400KB via Web Audio so >40s clips also split into 25–35s chunks
export const MAX_DIRECT_INLINE_BYTES = 12 * 1024 * 1024; // 12 MB raw (~16 MB Base64, safely < 20 MB Gemini inlineData limit)
export const VERCEL_PROXY_SAFE_BINARY_BYTES = Math.floor(2.6 * 1024 * 1024); // 2.6 MB raw (~3.47 MB Base64, safely < 4.2 MB Vercel /api/ai JSON ceiling)
export const WAV_ADAPTIVE_DOWNSAMPLE_CEILING_BYTES = Math.floor(11.5 * 1024 * 1024); // 11.5 MB: auto-step WAV down 16kHz -> 12kHz -> 8kHz
export const MAX_ORIGINAL_VIDEO_RETRY_BYTES = 12 * 1024 * 1024; // 12 MB ceiling for automatic original-video retry when extracted audio yields 0 lines
export const MAX_UPLOAD_MEDIA_BYTES = 60 * 1024 * 1024; // 60 MB ceiling for Files API fallback
export const EXTRACT_TARGET_SAMPLE_RATE = 16000; // Primary 16kHz Mono 16-bit PCM WAV (~1.92 MB/min)
export const WAV_FALLBACK_SAMPLE_RATES = [16000, 12000, 8000] as const;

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
  monoSamples?: Float32Array;
}

export class SilentMediaError extends Error {
  readonly code = 'SILENT_MEDIA';
  constructor(message = 'Video không có âm thanh để tách thoại.') {
    super(message);
    this.name = 'SilentMediaError';
  }
}

/**
 * Verifies a 44-byte RIFF/WAVE header and ensures PCM payload data exists (> 44 bytes).
 */
export function isValidWavHeader(buffer: ArrayBuffer | Uint8Array): boolean {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength <= 44) return false;
  return (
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
 * Chooses the optimal WAV sample rate (16kHz -> 12kHz -> 8kHz) so Mono 16-bit PCM WAV
 * stays under `ceilingBytes` (default 11.5 MB, or 2.6 MB in 0-Config Vercel proxy mode) whenever possible.
 */
export function selectAdaptiveWavSampleRate(
  durationSec: number,
  ceilingBytes: number = WAV_ADAPTIVE_DOWNSAMPLE_CEILING_BYTES
): number {
  const safeDur = Math.max(0.1, Number.isFinite(durationSec) ? durationSec : 0.1);
  const safeCeiling =
    Number.isFinite(ceilingBytes) && ceilingBytes > 0
      ? ceilingBytes
      : WAV_ADAPTIVE_DOWNSAMPLE_CEILING_BYTES;
  for (const rate of WAV_FALLBACK_SAMPLE_RATES) {
    const estimatedBytes = Math.ceil(safeDur * rate) * 2 + 44;
    if (estimatedBytes <= safeCeiling) {
      return rate;
    }
  }
  return 8000;
}

/**
 * Extracts audio from a video or audio File in-browser using Web Audio API,
 * resamples to compact Mono 16-bit PCM WAV (16kHz, automatically stepping down to 12kHz / 8kHz if > ceiling),
 * validates RMS/peak amplitude + RIFF/WAVE header so silent/corrupted audio never triggers HTTP 400.
 */
export async function extractMono16kWavFromFile(
  file: File,
  options?: { maxWavBytes?: number; skipWavEncodeIfDurationExceedsSec?: number }
): Promise<ExtractedAudioResult> {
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
    throw new SilentMediaError('Video không có âm thanh để tách thoại.');
  }

  // Cache original decoded AudioBuffer in session RAM so Step 3/preview never decodes the file twice
  seedDecodedAudioCache(file, decoded);

  const chosenSampleRate = selectAdaptiveWavSampleRate(decoded.duration, options?.maxWavBytes);
  const targetFrames = Math.max(1, Math.ceil(decoded.duration * chosenSampleRate));
  const offlineCtx = new OfflineAudioContext(1, targetFrames, chosenSampleRate);

  const source = offlineCtx.createBufferSource();
  source.buffer = decoded;
  source.connect(offlineCtx.destination);
  source.start(0);

  const renderedMono = await offlineCtx.startRendering();
  const monoData = renderedMono.getChannelData(0);

  // Anti-silence guard: reject completely mute / silent audio cleanly
  const metrics = computeAudioAmplitudeMetrics(monoData);
  if (metrics.isSilent) {
    throw new SilentMediaError('Video không có âm thanh để tách thoại.');
  }

  if (
    typeof options?.skipWavEncodeIfDurationExceedsSec === 'number' &&
    options.skipWavEncodeIfDurationExceedsSec > 0 &&
    renderedMono.duration > options.skipWavEncodeIfDurationExceedsSec
  ) {
    return {
      wavBlob: new Blob([], { type: 'audio/wav' }),
      durationSec: renderedMono.duration,
      sizeBytes: 0,
      sampleRate: chosenSampleRate,
      peak: metrics.peak,
      rms: metrics.rms,
      monoSamples: monoData,
    };
  }

  const wavArrayBuffer = await encodeWav16BitPcmAsync([monoData], chosenSampleRate);
  if (!isValidWavHeader(wavArrayBuffer)) {
    throw new Error('Dữ liệu WAV tách ra không hợp lệ (thiếu header RIFF/WAVE hoặc không có mẫu âm thanh).');
  }

  const wavBlob = new Blob([wavArrayBuffer], { type: 'audio/wav' });

  return {
    wavBlob,
    durationSec: renderedMono.duration,
    sizeBytes: wavBlob.size,
    sampleRate: chosenSampleRate,
    peak: metrics.peak,
    rms: metrics.rms,
    monoSamples: monoData,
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
      sampleRate?: number;
      monoSamples?: Float32Array;
      extractionMethod?: 'ffmpeg_compressed' | 'webaudio_wav' | 'original';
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
      sampleRate?: number;
      monoSamples?: Float32Array;
      extractionMethod?: 'ffmpeg_compressed' | 'webaudio_wav' | 'original';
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

export const CONTAINER_VS_WEBAUDIO_DURATION_DRIFT_THRESHOLD_SEC = 0.05;

/**
 * Probes container-reported duration via HTMLMediaElement (`<video>` or `<audio>` loadedmetadata).
 * Safely returns `null` in Node/SSR environments or if metadata cannot be probed within timeout.
 */
export async function probeContainerMediaDurationSec(
  file: File,
  timeoutMs = 4500
): Promise<number | null> {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    !file
  ) {
    return null;
  }

  const isVideo = isVideoMedia(file.name, file.type);
  const el = document.createElement(isVideo ? 'video' : 'audio');
  el.preload = 'metadata';
  if (isVideo) {
    (el as HTMLVideoElement).muted = true;
    (el as HTMLVideoElement).playsInline = true;
  }

  const objectUrl = URL.createObjectURL(file);
  return new Promise<number | null>((resolve) => {
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      el.removeEventListener('loadedmetadata', onLoaded);
      el.removeEventListener('error', onError);
      try {
        el.removeAttribute('src');
        el.load();
      } catch {
        // ignore cleanup error
      }
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore revoke error
      }
      resolve(value);
    };

    const onLoaded = () => {
      const dur = Number(el.duration);
      finish(Number.isFinite(dur) && dur > 0 ? dur : null);
    };
    const onError = () => finish(null);
    const timer = window.setTimeout(() => finish(null), Math.max(500, timeoutMs));

    el.addEventListener('loadedmetadata', onLoaded, { once: true });
    el.addEventListener('error', onError, { once: true });
    try {
      el.src = objectUrl;
      el.load();
    } catch {
      finish(null);
    }
  });
}

/**
 * Reconciles Web Audio decoded duration with container `<video>`/`<audio>` metadata duration.
 * If the discrepancy exceeds 0.05s (e.g. MP4 edit-list / AAC priming / trailing video frames),
 * logs a diagnostic warning and returns the authoritative container duration.
 */
export function resolveAuthoritativeMediaDuration(
  webAudioDurationSec: number,
  containerDurationSec: number | null,
  fileName: string
): number {
  const safeWebAudio =
    Number.isFinite(webAudioDurationSec) && webAudioDurationSec > 0 ? webAudioDurationSec : 0;
  const safeContainer =
    containerDurationSec !== null &&
    Number.isFinite(containerDurationSec) &&
    containerDurationSec > 0
      ? containerDurationSec
      : null;

  if (safeContainer !== null && safeWebAudio > 0) {
    const driftSec = Math.abs(safeContainer - safeWebAudio);
    if (driftSec > CONTAINER_VS_WEBAUDIO_DURATION_DRIFT_THRESHOLD_SEC) {
      addDiagnosticLog({
        level: 'warn',
        category: 'media',
        message: `Chênh lệch thời lượng container vs Web Audio (${driftSec.toFixed(3)}s) trên "${fileName}" — ưu tiên mốc container ${safeContainer.toFixed(2)}s (Web Audio: ${safeWebAudio.toFixed(2)}s)`,
        detail: `containerDurationSec=${safeContainer.toFixed(4)}, webAudioDurationSec=${safeWebAudio.toFixed(4)}, driftSec=${driftSec.toFixed(4)}`,
      });
      return safeContainer;
    }
  }
  return safeWebAudio > 0 ? safeWebAudio : safeContainer ?? 0;
}

/**
 * Smart Audio-First media payload optimizer:
 * - For EVERY video & audio file when browser Web Audio decoding is available (including videos < 10MB):
 *   ALWAYS decodes via Web Audio to extract exact `durationSec`, 16kHz Mono `monoSamples`, and `sampleRate`
 *   so Gemini always receives an absolute duration anchor, videos > 30s always split into 18–24s chunks,
 *   and `snapSegmentsToSpeechOnset` always aligns dialogue to real speech onsets.
 * - Cross-checks decoded duration against container `<video>`/`<audio>` metadata duration; if delta > 0.05s,
 *   logs to `diagnosticsLog` and returns container `durationSec`.
 * - Any final payload <= effective inline ceiling -> `inlineData`; larger payloads -> Gemini Files API.
 */
export async function prepareMediaPayloadForAnalysis(
  file: File,
  options?: { compactForServerProxy?: boolean; skipFullInlineEncodingForLongMedia?: boolean }
): Promise<PreparedMediaPayload> {
  const validation = validateMediaFile(file);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  const compactForServerProxy = Boolean(options?.compactForServerProxy);
  const skipFullInlineEncodingForLongMedia = Boolean(options?.skipFullInlineEncodingForLongMedia);
  const effectiveInlineCeilingBytes = compactForServerProxy
    ? VERCEL_PROXY_SAFE_BINARY_BYTES
    : MAX_DIRECT_INLINE_BYTES;
  const effectiveWavCeilingBytes = compactForServerProxy
    ? VERCEL_PROXY_SAFE_BINARY_BYTES
    : WAV_ADAPTIVE_DOWNSAMPLE_CEILING_BYTES;

  const hasBrowserAudioDecode =
    typeof window !== 'undefined' &&
    Boolean(
      window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    );

  // Audio-First Pipeline: ALWAYS decode via Web Audio in browser for EVERY video (even < 10MB) and audio file
  // so `durationSec`, `monoSamples` (16kHz Mono), and `sampleRate` are always available for anchoring,
  // >30s chunking, and onset snapping.
  const shouldExtractAudioFirst = hasBrowserAudioDecode;

  if (!shouldExtractAudioFirst) {
    const containerDurationSec = await probeContainerMediaDurationSec(file);
    if (file.size <= effectiveInlineCeilingBytes) {
      const base64 = await blobToBase64(file);
      return {
        transport: 'inline',
        base64,
        mimeType: validation.mimeType,
        extractedAudio: false,
        originalSizeBytes: file.size,
        payloadSizeBytes: file.size,
        durationSec: containerDurationSec ?? undefined,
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
        durationSec: containerDurationSec ?? undefined,
      };
    }
  }

  const containerDurationPromise = probeContainerMediaDurationSec(file).catch(() => null);

  // Helper: FFmpeg WASM MP3 32kbps compression fallback — ONLY used when Web Audio decoding fails
  // (e.g., unsupported container/codec) OR when even an 8kHz WAV still exceeds the effective inline ceiling.
  const tryFfmpegMp3Fallback = async (
    cachedDurationSec?: number,
    cachedMonoSamples?: Float32Array,
    cachedSampleRate?: number
  ): Promise<PreparedMediaPayload | null> => {
    if (!validation.isVideo || !isFfmpegWasmReady()) return null;
    try {
      const ffmpegAudio = await extractCompressedAudioViaFfmpeg(file);
      if (!ffmpegAudio || ffmpegAudio.sizeBytes <= 1024) return null;
      const rawMp3Bytes = new Uint8Array(await ffmpegAudio.blob.arrayBuffer());
      if (!isValidMp3Bytes(rawMp3Bytes)) {
        return null;
      }

      let durationSec = cachedDurationSec;
      let monoSamples = cachedMonoSamples;
      let sampleRate = cachedSampleRate;

      if ((durationSec === undefined || !monoSamples || !sampleRate) && hasBrowserAudioDecode) {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const decodeCtx = new AudioCtx();
        try {
          const decoded = await decodeCtx.decodeAudioData(rawMp3Bytes.slice().buffer);
          const containerDur = await containerDurationPromise;
          durationSec = resolveAuthoritativeMediaDuration(
            decoded.duration,
            containerDur,
            file.name
          );
          const ch0 = decoded.getChannelData(0);
          const metrics = computeAudioAmplitudeMetrics(ch0);
          if (metrics.isSilent) {
            throw new SilentMediaError('Video không có âm thanh để tách thoại.');
          }
          // Always extract 16kHz Mono PCM samples so both >30s chunking AND onset snapping work reliably
          const targetRate = EXTRACT_TARGET_SAMPLE_RATE;
          const frames = Math.max(1, Math.ceil(decoded.duration * targetRate));
          const off = new OfflineAudioContext(1, frames, targetRate);
          const src = off.createBufferSource();
          src.buffer = decoded;
          src.connect(off.destination);
          src.start(0);
          const rendered = await off.startRendering();
          monoSamples = rendered.getChannelData(0);
          sampleRate = targetRate;
        } finally {
          await decodeCtx.close().catch(() => {});
        }
      }

      if (ffmpegAudio.sizeBytes <= effectiveInlineCeilingBytes) {
        const base64 = await blobToBase64(ffmpegAudio.blob);
        return {
          transport: 'inline',
          base64,
          mimeType: ffmpegAudio.mimeType,
          extractedAudio: true,
          originalSizeBytes: file.size,
          payloadSizeBytes: ffmpegAudio.sizeBytes,
          durationSec,
          sampleRate,
          monoSamples,
          extractionMethod: 'ffmpeg_compressed',
        };
      }

      if (ffmpegAudio.sizeBytes <= MAX_UPLOAD_MEDIA_BYTES) {
        return {
          transport: 'files_api',
          blob: ffmpegAudio.blob,
          mimeType: ffmpegAudio.mimeType,
          fileName: ffmpegAudio.fileName,
          extractedAudio: true,
          originalSizeBytes: file.size,
          payloadSizeBytes: ffmpegAudio.sizeBytes,
          durationSec,
          sampleRate,
          monoSamples,
          extractionMethod: 'ffmpeg_compressed',
        };
      }
      return null;
    } catch (ffErr) {
      if (ffErr instanceof SilentMediaError) {
        throw ffErr;
      }
      return null;
    }
  };

  // 1. Native Web Audio OfflineAudioContext FIRST (C++ decoder is 5-10x faster than FFmpeg WASM,
  //    rejects mute videos in <0.5s, produces monoSamples for RMS chunker + onset snapper, and seeds decoded audio cache for Step 3).
  try {
    const [extracted, containerDurationSec] = await Promise.all([
      extractMono16kWavFromFile(file, {
        maxWavBytes: effectiveWavCeilingBytes,
        skipWavEncodeIfDurationExceedsSec: skipFullInlineEncodingForLongMedia ? 60 : undefined,
      }),
      containerDurationPromise,
    ]);

    const authoritativeDurationSec = resolveAuthoritativeMediaDuration(
      extracted.durationSec,
      containerDurationSec,
      file.name
    );

    if (
      skipFullInlineEncodingForLongMedia &&
      (authoritativeDurationSec > 60 || extracted.sizeBytes === 0) &&
      extracted.monoSamples &&
      extracted.sampleRate > 0
    ) {
      return {
        transport: 'inline',
        base64: '',
        mimeType: 'audio/wav',
        extractedAudio: true,
        originalSizeBytes: file.size,
        payloadSizeBytes: 0,
        durationSec: authoritativeDurationSec,
        sampleRate: extracted.sampleRate,
        monoSamples: extracted.monoSamples,
        extractionMethod: 'webaudio_wav',
      };
    }

    // Fits comfortably under the effective WAV / inline ceiling -> send directly via inlineData without touching FFmpeg!
    if (
      extracted.sizeBytes <= effectiveWavCeilingBytes &&
      extracted.sizeBytes <= effectiveInlineCeilingBytes
    ) {
      const base64 = await blobToBase64(extracted.wavBlob);
      return {
        transport: 'inline',
        base64,
        mimeType: 'audio/wav',
        extractedAudio: true,
        originalSizeBytes: file.size,
        payloadSizeBytes: extracted.sizeBytes,
        durationSec: authoritativeDurationSec,
        sampleRate: extracted.sampleRate,
        monoSamples: extracted.monoSamples,
        extractionMethod: 'webaudio_wav',
      };
    }

    // Even 8kHz WAV exceeded ceiling -> try FFmpeg 32kbps MP3 to keep payload compact & inline-eligible
    const compressedFallback = await tryFfmpegMp3Fallback(
      authoritativeDurationSec,
      extracted.monoSamples,
      extracted.sampleRate
    );
    if (compressedFallback) {
      return compressedFallback;
    }

    if (extracted.sizeBytes <= effectiveInlineCeilingBytes) {
      const base64 = await blobToBase64(extracted.wavBlob);
      return {
        transport: 'inline',
        base64,
        mimeType: 'audio/wav',
        extractedAudio: true,
        originalSizeBytes: file.size,
        payloadSizeBytes: extracted.sizeBytes,
        durationSec: authoritativeDurationSec,
        sampleRate: extracted.sampleRate,
        monoSamples: extracted.monoSamples,
        extractionMethod: 'webaudio_wav',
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
        durationSec: authoritativeDurationSec,
        sampleRate: extracted.sampleRate,
        monoSamples: extracted.monoSamples,
        extractionMethod: 'webaudio_wav',
      };
    }
    throw new Error(
      `Âm thanh tách ra quá dài (${formatFileSize(extracted.sizeBytes)}). Vui lòng cắt ngắn video/âm thanh xuống dưới 60 phút.`
    );
  } catch (extractErr) {
    // Re-throw explicit SilentMediaError immediately so mute videos fail fast (<0.5s) with 0 API calls
    if (extractErr instanceof SilentMediaError) {
      throw extractErr;
    }

    // 2. Web Audio failed (e.g. MKV / AC-3 codec) -> try FFmpeg WASM MP3 compression if ready
    const ffmpegRecovered = await tryFfmpegMp3Fallback();
    if (ffmpegRecovered) {
      return ffmpegRecovered;
    }

    // 3. Final fallback: send original file cleanly when browser codec decoding fails
    const containerDurationSec = await containerDurationPromise;
    if (file.size <= effectiveInlineCeilingBytes) {
      const base64 = await blobToBase64(file);
      return {
        transport: 'inline',
        base64,
        mimeType: validation.mimeType,
        extractedAudio: false,
        originalSizeBytes: file.size,
        payloadSizeBytes: file.size,
        durationSec: containerDurationSec ?? undefined,
        extractionMethod: 'original',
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
        durationSec: containerDurationSec ?? undefined,
        extractionMethod: 'original',
      };
    }
    const reason =
      extractErr instanceof Error ? extractErr.message : 'Trình duyệt không giải mã được codec video.';
    throw new Error(
      `File "${file.name}" (${formatFileSize(file.size)}) vượt quá giới hạn tải trực tiếp 60 MB và trình duyệt không thể tách âm thanh (${reason}). Vui lòng chuyển sang MP3/WAV hoặc video MP4 nhỏ hơn 60 MB.`
    );
  }
}

/**
 * Alias matching the Step 1 audio-extraction pipeline contract (`extractAudioForGemini`).
 */
export const extractAudioForGemini = prepareMediaPayloadForAnalysis;

const DEFAULT_KEYFRAME_RATIOS = [0.15, 0.5, 0.8] as const;

/**
 * Extracts up to 3 lightweight JPEG keyframes (at 15%, 50%, 80% of video duration, maxWidth=320px, quality=0.55)
 * to give Gemini visual context for speaker age, gender, and social role without sending the full video file.
 * Strictly bounded by `totalTimeoutMs` (default 2500ms) and safely returns `[]` for audio files, SSR/Node, or decode errors.
 */
export async function extractVideoKeyframesBase64(
  file: File,
  options?: {
    maxWidth?: number;
    quality?: number;
    totalTimeoutMs?: number;
  }
): Promise<VisualKeyframe[]> {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    !file ||
    !isVideoMedia(file.name, file.type)
  ) {
    return [];
  }

  const maxWidth = Math.max(160, Math.min(640, Math.round(options?.maxWidth ?? 320)));
  const quality = Math.max(0.35, Math.min(0.85, options?.quality ?? 0.55));
  const totalTimeoutMs = Math.max(600, Math.min(8000, Math.round(options?.totalTimeoutMs ?? 2500)));
  const deadline = Date.now() + totalTimeoutMs;

  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';

  const waitForEvent = (eventName: string, timeoutMs: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (timeoutMs <= 50) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        video.removeEventListener(eventName, onOk);
        video.removeEventListener('error', onErr);
        resolve(ok);
      };
      const onOk = () => done(true);
      const onErr = () => done(false);
      const timer = window.setTimeout(() => done(false), timeoutMs);
      video.addEventListener(eventName, onOk, { once: true });
      video.addEventListener('error', onErr, { once: true });
    });

  const frames: VisualKeyframe[] = [];

  try {
    const metadataReady = waitForEvent('loadedmetadata', Math.max(200, deadline - Date.now()));
    video.src = objectUrl;
    video.load();
    const okMeta = await metadataReady;
    if (!okMeta) return [];

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const rawW = video.videoWidth || 0;
    const rawH = video.videoHeight || 0;
    if (duration <= 0.1 || rawW <= 0 || rawH <= 0) {
      return [];
    }

    const scale = rawW > maxWidth ? maxWidth / rawW : 1;
    const targetW = Math.max(16, Math.round(rawW * scale));
    const targetH = Math.max(16, Math.round(rawH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];

    const targetTimes = DEFAULT_KEYFRAME_RATIOS.map((ratio) =>
      Math.max(0.05, Math.min(duration - 0.05, duration * ratio))
    );

    for (const targetTime of targetTimes) {
      const remaining = deadline - Date.now();
      if (remaining < 150) break;

      const seekPromise = waitForEvent('seeked', Math.min(900, remaining));
      try {
        video.currentTime = targetTime;
      } catch {
        break;
      }
      const seekOk = await seekPromise;
      if (!seekOk) continue;

      try {
        ctx.drawImage(video, 0, 0, targetW, targetH);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const commaIdx = dataUrl.indexOf(',');
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1).trim() : '';
        if (base64.length >= 100 && base64.length <= 350_000) {
          frames.push({ base64, mimeType: 'image/jpeg' });
        }
      } catch {
        // Ignore tainted/unreadable frame and continue
      }
    }

    return frames;
  } catch {
    return frames;
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore cleanup error
    }
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Extracts 1 lightweight JPEG frame at each timestamp in `targetTimesSec` (clamped into
 * `[0.05, duration - 0.05]`) by loading `<video>` ONCE.
 * Strictly bounded by `totalTimeoutMs` (default 3000ms) and fails open by returning
 * an array of `null` with the exact same length as `targetTimesSec` for audio files,
 * SSR/Node environments, or seek/decode errors.
 */
export async function extractVideoFramesAtTimesBase64(
  file: File,
  targetTimesSec: number[],
  options?: {
    maxWidth?: number;
    quality?: number;
    totalTimeoutMs?: number;
  }
): Promise<Array<VisualKeyframe | null>> {
  if (!Array.isArray(targetTimesSec) || targetTimesSec.length === 0) {
    return [];
  }

  const results: Array<VisualKeyframe | null> = new Array(targetTimesSec.length).fill(null);

  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    !file ||
    !isVideoMedia(file.name, file.type)
  ) {
    return results;
  }

  const maxWidth = Math.max(160, Math.min(640, Math.round(options?.maxWidth ?? 320)));
  const quality = Math.max(0.35, Math.min(0.85, options?.quality ?? 0.5));
  const totalTimeoutMs = Math.max(600, Math.min(8000, Math.round(options?.totalTimeoutMs ?? 3000)));
  const deadline = Date.now() + totalTimeoutMs;

  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';

  const waitForEvent = (eventName: string, timeoutMs: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (timeoutMs <= 50) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        video.removeEventListener(eventName, onOk);
        video.removeEventListener('error', onErr);
        resolve(ok);
      };
      const onOk = () => done(true);
      const onErr = () => done(false);
      const timer = window.setTimeout(() => done(false), timeoutMs);
      video.addEventListener(eventName, onOk, { once: true });
      video.addEventListener(eventName, onErr, { once: true });
    });

  try {
    const metadataReady = waitForEvent('loadedmetadata', Math.max(200, deadline - Date.now()));
    video.src = objectUrl;
    video.load();
    const okMeta = await metadataReady;
    if (!okMeta) return results;

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const rawW = video.videoWidth || 0;
    const rawH = video.videoHeight || 0;
    if (duration <= 0.1 || rawW <= 0 || rawH <= 0) {
      return results;
    }

    const scale = rawW > maxWidth ? maxWidth / rawW : 1;
    const targetW = Math.max(16, Math.round(rawW * scale));
    const targetH = Math.max(16, Math.round(rawH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return results;

    const minT = 0.05;
    const maxT = Math.max(minT, duration - 0.05);

    for (let i = 0; i < targetTimesSec.length; i++) {
      const remaining = deadline - Date.now();
      if (remaining < 150) break;

      const rawTime = targetTimesSec[i];
      const safeTime = Number.isFinite(rawTime)
        ? Math.max(minT, Math.min(maxT, rawTime))
        : minT;

      const seekPromise = waitForEvent('seeked', Math.min(900, remaining));
      try {
        video.currentTime = safeTime;
      } catch {
        break;
      }
      const seekOk = await seekPromise;
      if (!seekOk) continue;

      try {
        ctx.drawImage(video, 0, 0, targetW, targetH);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const commaIdx = dataUrl.indexOf(',');
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1).trim() : '';
        if (base64.length >= 100 && base64.length <= 350_000) {
          results[i] = { base64, mimeType: 'image/jpeg' };
        }
      } catch {
        // Ignore tainted/unreadable frame and leave slot null
      }
    }

    return results;
  } catch {
    return results;
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore cleanup error
    }
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // ignore cleanup error
    }
  }
}
