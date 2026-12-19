import type { FFmpeg } from '@ffmpeg/ffmpeg';
import type { ExportAspectRatio, VideoFitMode } from '../types';
import { detectVideoExportMimeSupport } from '../utils/autoSaveFolder';
import {
  buildFfmpegAspectVideoFilter,
  buildFfmpegRemuxArgs,
  buildFfmpegUltrafastTranscodeArgs,
  clampOriginalVolumeRatio,
  inferVideoInputExtension,
  isMissingAudioStreamFfmpegLog,
  parseTargetFpsFromFfmpegLog,
  resolveAspectExportDimensions,
  shouldForceCfrTranscodeFromFfmpegLog,
  shouldKeepStreamCopyForAspectRatio,
} from './ffmpegCommandBuilder';

export type VideoMuxEngine = 'ffmpeg' | 'browser_fallback';
export type VideoMuxMode =
  | 'stream_copy'
  | 'ultrafast_transcode'
  | 'browser_recorder'
  | 'webcodecs_1pass'
  | 'webcodecs_ffmpeg_mux'
  | 'ffmpeg_hardsub';

export interface MuxVideoOptions {
  videoUrl: string;
  videoFile?: File | null;
  videoFileName?: string;
  videoDurationSec?: number;
  audioBlob: Blob;
  originalVolume?: number; // 0..0.3 (default 0: replace original audio cleanly with Khmer dub)
  dubbedVolume?: number; // 0..1 (default 1)
  forceCfrSync?: boolean; // Lock output video frames to CFR starting at PTS 0.000s (anti-desync for TikTok/iPhone VFR)
  exportAspectRatio?: ExportAspectRatio;
  videoFitMode?: VideoFitMode;
  /** Internal recursion guard when WebCodecs 2-pass delegates audio muxing back to FFmpeg `-c:v copy`. */
  _disableWebCodecsGpuShortcut?: boolean;
  signal?: AbortSignal;
  onProgress?: (percent: number, label: string) => void;
}

export interface MuxVideoResult {
  blob: Blob;
  mimeType: string;
  extension: 'mp4' | 'webm';
  engine: VideoMuxEngine;
  muxMode?: VideoMuxMode;
  durationSec: number;
  width: number;
  height: number;
  sizeBytes: number;
}

// Singleton single-threaded FFmpeg.wasm instance cache (NEVER @ffmpeg/core-mt, zero SharedArrayBuffer)
let cachedFfmpeg: FFmpeg | null = null;
let cachedFfmpegLoadPromise: Promise<FFmpeg> | null = null;
let cachedCoreBlobUrl: string | null = null;
let cachedWasmBlobUrl: string | null = null;
let runCounter = 0;

export function resetCachedFfmpegInstance(): void {
  const inst = cachedFfmpeg;
  cachedFfmpeg = null;
  cachedFfmpegLoadPromise = null;
  if (inst) {
    try {
      inst.terminate();
    } catch {
      // Best-effort worker termination
    }
  }
}

export async function getSingleThreadedFfmpeg(
  signal: AbortSignal | undefined,
  onProgress?: (percent: number, label: string) => void
): Promise<FFmpeg> {
  if (signal?.aborted) {
    throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
  }
  if (cachedFfmpeg && cachedFfmpeg.loaded) {
    return cachedFfmpeg;
  }
  if (cachedFfmpegLoadPromise) {
    return cachedFfmpegLoadPromise;
  }

  cachedFfmpegLoadPromise = (async () => {
    onProgress?.(6, 'Đang nạp lõi FFmpeg đơn luồng (lần đầu)...');
    const [{ FFmpeg: FFmpegCtor }, { toBlobURL }] = await Promise.all([
      import('@ffmpeg/ffmpeg'),
      import('@ffmpeg/util'),
    ]);

    if (signal?.aborted) {
      throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
    }

    const baseOrigin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : '';

    // Load single-threaded @ffmpeg/core from same-origin static `/ffmpeg-core/` first (copied into dist/ for Vercel & served by Express),
    // with automatic single-threaded CDN fallback if same-origin returns 404 or SPA HTML.
    if (!cachedCoreBlobUrl || !cachedWasmBlobUrl) {
      const candidateBases = [
        baseOrigin ? `${baseOrigin}/ffmpeg-core` : '',
        'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
        'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
      ].filter(Boolean);

      let loadedCore: string | null = null;
      let loadedWasm: string | null = null;
      let lastCoreErr: unknown = null;

      for (const base of candidateBases) {
        try {
          const coreUrl = `${base}/ffmpeg-core.js`;
          const wasmUrl = `${base}/ffmpeg-core.wasm`;
          // Quick content-type verification to avoid passing Vercel SPA index.html to Worker
          const probe = await fetch(coreUrl, { method: 'GET', signal });
          if (!probe.ok) {
            throw new Error(`HTTP ${probe.status} for ${coreUrl}`);
          }
          const ct = (probe.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('text/html')) {
            throw new Error(`Received HTML instead of JS for ${coreUrl}`);
          }
          const jsBytes = await probe.arrayBuffer();
          if (jsBytes.byteLength < 1024) {
            throw new Error(`Invalid ffmpeg-core.js payload (${jsBytes.byteLength} bytes)`);
          }
          const coreBlobUrl = URL.createObjectURL(
            new Blob([jsBytes], { type: 'text/javascript' })
          );
          try {
            const wasmBlobUrl = await toBlobURL(wasmUrl, 'application/wasm');
            loadedCore = coreBlobUrl;
            loadedWasm = wasmBlobUrl;
            break;
          } catch (wasmErr) {
            URL.revokeObjectURL(coreBlobUrl);
            throw wasmErr;
          }
        } catch (candidateErr) {
          lastCoreErr = candidateErr;
        }
      }

      if (!loadedCore || !loadedWasm) {
        throw lastCoreErr instanceof Error
          ? lastCoreErr
          : new Error('Không thể tải lõi FFmpeg đơn luồng.');
      }

      cachedCoreBlobUrl = loadedCore;
      cachedWasmBlobUrl = loadedWasm;
    }

    const ffmpeg = new FFmpegCtor();
    await ffmpeg.load({
      coreURL: cachedCoreBlobUrl,
      wasmURL: cachedWasmBlobUrl,
    });

    cachedFfmpeg = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await cachedFfmpegLoadPromise;
  } catch (err) {
    if (cachedCoreBlobUrl) {
      URL.revokeObjectURL(cachedCoreBlobUrl);
      cachedCoreBlobUrl = null;
    }
    if (cachedWasmBlobUrl) {
      URL.revokeObjectURL(cachedWasmBlobUrl);
      cachedWasmBlobUrl = null;
    }
    cachedFfmpegLoadPromise = null;
    cachedFfmpeg = null;
    throw err;
  }
}

/**
 * Returns true when single-threaded FFmpeg WASM is already warm in memory.
 */
export function isFfmpegWasmReady(): boolean {
  return Boolean(cachedFfmpeg && cachedFfmpeg.loaded);
}

/**
 * Quietly pre-loads single-threaded FFmpeg WASM in the background during idle frames
 * so Step 1 audio compression and Step 4 MP4 export start immediately with zero cold-load wait.
 */
export async function prewarmFfmpegWasm(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (cachedFfmpeg && cachedFfmpeg.loaded) return true;
  try {
    await getSingleThreadedFfmpeg(undefined);
    return true;
  } catch {
    return false;
  }
}

export interface FfmpegExtractedAudioResult {
  blob: Blob;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  codecLabel: string;
}

/**
 * Validates that extracted bytes are genuine MP3 audio:
 * - Size strictly > 1024 bytes
 * - Valid MP3 leading magic bytes: `ID3` (0x49 0x44 0x33) or MPEG frame sync `0xFF`
 */
export function isValidMp3Bytes(bytes: Uint8Array): boolean {
  if (!bytes || bytes.byteLength <= 1024) return false;
  const isId3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
  const isMpegSync = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
  return isId3 || isMpegSync;
}

/**
 * Extracts a genuine 32kbps Mono 16kHz MP3 audio track via warm FFmpeg WASM (`libmp3lame -f mp3`).
 * NEVER uses `-c:a copy` labeled as `audio/mpeg`.
 * Strictly validates size > 1024 bytes and leading MP3 header (`ID3` or `0xFF`).
 * Returns null if FFmpeg WASM is not ready, lacks `libmp3lame`, or validation fails,
 * immediately falling back to standard 44-byte RIFF/WAVE Mono WAV via `OfflineAudioContext`.
 */
export async function extractCompressedAudioViaFfmpeg(
  file: File
): Promise<FfmpegExtractedAudioResult | null> {
  if (typeof window === 'undefined') return null;
  if (!cachedFfmpeg || !cachedFfmpeg.loaded) return null;

  const ffmpeg = cachedFfmpeg;
  const runId = ++runCounter;
  const inputExt = inferVideoInputExtension(file.name, file.type);
  const inputPath = `in_ext_${runId}.${inputExt}`;
  const outMp3Path = `out_ext_${runId}.mp3`;

  let wroteInput = false;
  let wroteMp3 = false;

  try {
    const inputBytes = new Uint8Array(await file.arrayBuffer());
    await ffmpeg.writeFile(inputPath, inputBytes);
    wroteInput = true;

    // Genuine MP3 re-encode: -vn -ac 1 -ar 16000 -c:a libmp3lame -b:a 32k -f mp3
    const exitCode = await ffmpeg.exec([
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '32k',
      '-f',
      'mp3',
      outMp3Path,
    ]);

    if (exitCode === 0) {
      wroteMp3 = true;
      const raw = await ffmpeg.readFile(outMp3Path);
      if (typeof raw !== 'string' && isValidMp3Bytes(raw)) {
        const copy = new Uint8Array(raw.byteLength);
        copy.set(raw);
        const blob = new Blob([copy.buffer], { type: 'audio/mpeg' });
        return {
          blob,
          mimeType: 'audio/mpeg',
          fileName: 'extracted-audio.mp3',
          sizeBytes: blob.size,
          codecLabel: 'MP3 32kbps Mono (libmp3lame)',
        };
      }
    }

    // Do NOT fall back to `-c:a copy` (AAC mislabeled as MP3/corrupt container):
    // return null so caller immediately uses OfflineAudioContext 44-byte RIFF/WAVE Mono WAV.
    return null;
  } catch {
    return null;
  } finally {
    if (cachedFfmpeg === ffmpeg && ffmpeg.loaded) {
      const toDelete: string[] = [];
      if (wroteMp3) toDelete.push(outMp3Path);
      else toDelete.push(outMp3Path);
      if (wroteInput) toDelete.push(inputPath);
      for (const p of Array.from(new Set(toDelete))) {
        try {
          await ffmpeg.deleteFile(p);
        } catch {
          // Ignore missing temp files
        }
      }
    }
  }
}

async function readSourceVideoBytes(
  videoFile: File | null | undefined,
  videoUrl: string
): Promise<Uint8Array> {
  if (videoFile) {
    const ab = await videoFile.arrayBuffer();
    return new Uint8Array(ab);
  }
  const resp = await fetch(videoUrl);
  if (!resp.ok) {
    throw new Error('Không đọc được dữ liệu nhị phân của file video gốc.');
  }
  const ab = await resp.arrayBuffer();
  return new Uint8Array(ab);
}

async function probeVideoDimensionsFromUrl(
  videoUrl: string,
  signal?: AbortSignal
): Promise<{ width: number; height: number } | null> {
  if (typeof document === 'undefined' || !videoUrl) return null;
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    let settled = false;
    const finish = (dims: { width: number; height: number } | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
      try {
        video.removeAttribute('src');
        video.load();
      } catch {
        // Ignore cleanup errors
      }
      resolve(dims);
    };
    const onMeta = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        finish({ width: video.videoWidth, height: video.videoHeight });
      } else {
        finish(null);
      }
    };
    const onErr = () => finish(null);
    const onAbort = () => finish(null);

    const timer = window.setTimeout(() => finish(null), 3500);
    video.addEventListener('loadedmetadata', onMeta, { once: true });
    video.addEventListener('error', onErr, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    video.src = videoUrl;
    video.load();
  });
}

function drawAspectFittedFrameOnCanvas(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  srcW: number,
  srcH: number,
  targetW: number,
  targetH: number,
  fitMode: VideoFitMode,
  bgBlurScratchCanvas?: HTMLCanvasElement | null
): void {
  const safeSrcW = Math.max(2, srcW);
  const safeSrcH = Math.max(2, srcH);
  const srcRatio = safeSrcW / safeSrcH;
  const targetRatio = targetW / targetH;
  if (Math.abs(srcRatio - targetRatio) / targetRatio <= 0.01) {
    ctx.drawImage(video, 0, 0, targetW, targetH);
    return;
  }

  if (fitMode === 'crop_fill') {
    const scaleCover = Math.max(targetW / safeSrcW, targetH / safeSrcH);
    const cropW = targetW / scaleCover;
    const cropH = targetH / scaleCover;
    const sx = Math.max(0, (safeSrcW - cropW) / 2);
    const sy = Math.max(0, (safeSrcH - cropH) / 2);
    ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, targetW, targetH);
    return;
  }

  // blur_pad: 1/8 downsampled blur (30–50x faster than full-frame blur(24px)) + dark scrim + sharp centered foreground
  let drewDownsampledBlur = false;
  if (bgBlurScratchCanvas) {
    const smallW = Math.max(64, Math.round(targetW / 8));
    const smallH = Math.max(64, Math.round(targetH / 8));
    if (bgBlurScratchCanvas.width !== smallW || bgBlurScratchCanvas.height !== smallH) {
      bgBlurScratchCanvas.width = smallW;
      bgBlurScratchCanvas.height = smallH;
    }
    const bctx =
      bgBlurScratchCanvas.getContext('2d', { alpha: false }) ??
      bgBlurScratchCanvas.getContext('2d');
    if (bctx) {
      const scaleCoverSmall = Math.max(smallW / safeSrcW, smallH / safeSrcH) * 1.06;
      const smallBgW = safeSrcW * scaleCoverSmall;
      const smallBgH = safeSrcH * scaleCoverSmall;
      const smallBgX = (smallW - smallBgW) / 2;
      const smallBgY = (smallH - smallBgH) / 2;

      bctx.save();
      try {
        bctx.filter = 'blur(3px)';
      } catch {
        // Ignore if canvas filter is unsupported
      }
      bctx.drawImage(video, smallBgX, smallBgY, smallBgW, smallBgH);
      bctx.restore();

      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(bgBlurScratchCanvas, 0, 0, smallW, smallH, 0, 0, targetW, targetH);
      ctx.restore();
      drewDownsampledBlur = true;
    }
  }

  if (!drewDownsampledBlur) {
    const scaleCover = Math.max(targetW / safeSrcW, targetH / safeSrcH) * 1.06;
    const bgW = safeSrcW * scaleCover;
    const bgH = safeSrcH * scaleCover;
    const bgX = (targetW - bgW) / 2;
    const bgY = (targetH - bgH) / 2;

    ctx.save();
    try {
      ctx.filter = 'blur(24px)';
    } catch {
      // Ignore if canvas filter is unsupported
    }
    ctx.drawImage(video, bgX, bgY, bgW, bgH);
    ctx.restore();
  }

  ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
  ctx.fillRect(0, 0, targetW, targetH);

  const scaleContain = Math.min(targetW / safeSrcW, targetH / safeSrcH);
  const fgW = safeSrcW * scaleContain;
  const fgH = safeSrcH * scaleContain;
  const fgX = (targetW - fgW) / 2;
  const fgY = (targetH - fgH) / 2;
  ctx.drawImage(video, fgX, fgY, fgW, fgH);
}

/**
 * Layer 1: Single-threaded FFmpeg.wasm lossless-video remuxing (`-c:v copy`).
 * - Uses ONLY `@ffmpeg/core` single-threaded (no SharedArrayBuffer required in iframes).
 * - Preserves original video quality untouched (`-c:v copy`) when aspect ratio matches.
 * - Automatically reframes via `libx264 -preset ultrafast` when target aspect ratio differs (e.g. 16:9 -> 9:16).
 * - At 0% original audio: replaces audio track directly (`-map 0:v:0 -map 1:a:0 -c:a aac`).
 * - At 1%–30% original audio: blends via `amix`, automatically falling back to direct audio
 *   replacement if the source video has NO audio stream (prevents `filter_complex` crash).
 * - Always cleans up every virtual FS temp file in `try/finally` to prevent RAM growth.
 */
async function muxVideoViaFfmpegWasm(options: MuxVideoOptions): Promise<MuxVideoResult> {
  const {
    videoUrl,
    videoFile,
    videoFileName,
    videoDurationSec,
    audioBlob,
    originalVolume = 0,
    dubbedVolume = 1,
    forceCfrSync = false,
    exportAspectRatio = 'original',
    videoFitMode = 'blur_pad',
    signal,
    onProgress,
  } = options;

  const origVolClamped = clampOriginalVolumeRatio(originalVolume);
  const sourceDims =
    exportAspectRatio !== 'original'
      ? await probeVideoDimensionsFromUrl(videoUrl, signal)
      : null;
  const canKeepAspectStreamCopy = sourceDims
    ? shouldKeepStreamCopyForAspectRatio(
        sourceDims.width,
        sourceDims.height,
        exportAspectRatio
      )
    : true;
  const targetDims =
    !canKeepAspectStreamCopy && sourceDims
      ? resolveAspectExportDimensions(
          sourceDims.width,
          sourceDims.height,
          exportAspectRatio
        )
      : null;
  const aspectVideoFilter = targetDims
    ? buildFfmpegAspectVideoFilter(targetDims.width, targetDims.height, videoFitMode)
    : undefined;
  const needsAspectReframe = Boolean(aspectVideoFilter);

  const tryWebCodecsGpuExport = async (
    preferredTargetFps?: number
  ): Promise<MuxVideoResult | null> => {
    if (origVolClamped > 0.001 || options._disableWebCodecsGpuShortcut) {
      return null;
    }
    try {
      const { exportVideoViaWebCodecsGpu, isWebCodecsHardsubSupported } = await import(
        '../services/hardsubExporter'
      );
      if (!isWebCodecsHardsubSupported()) {
        return null;
      }
      return await exportVideoViaWebCodecsGpu({
        videoUrl,
        videoFile,
        videoFileName,
        videoDurationSec,
        audioBlob,
        originalVolume: 0,
        dubbedVolume,
        cues: [],
        exportAspectRatio,
        videoFitMode,
        targetFps: preferredTargetFps,
        signal,
        onProgress,
      });
    } catch (gpuErr) {
      if (
        signal?.aborted ||
        (gpuErr instanceof DOMException && gpuErr.name === 'AbortError')
      ) {
        throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
      }
      // Automatically fall back to FFmpeg libx264 ultrafast on any WebCodecs incompatibility
      return null;
    }
  };

  // GPU Fast Path: Aspect reframing or forced CFR lock without original-audio mix runs 5-8x faster via WebCodecs 1-Pass
  if ((needsAspectReframe || forceCfrSync) && origVolClamped <= 0.001) {
    const gpuResult = await tryWebCodecsGpuExport();
    if (gpuResult) {
      return gpuResult;
    }
  }

  const ffmpeg = await getSingleThreadedFfmpeg(signal, onProgress);

  if (signal?.aborted) {
    throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
  }

  const runId = ++runCounter;
  const inputExt = inferVideoInputExtension(videoFileName || videoFile?.name, videoFile?.type);
  const videoInputPath = `in_vid_${runId}.${inputExt}`;
  const audioInputPath = `in_aud_${runId}.wav`;
  const outputPath = `out_dub_${runId}.mp4`;

  let logBuffer = '';
  let activeProgressLabel = forceCfrSync
    ? 'FFmpeg đang khóa đồng bộ khung hình CFR...'
    : 'FFmpeg đang ghép hình gốc (-c:v copy)...';
  const handleLog = ({ message }: { message: string }) => {
    logBuffer += `${message}\n`;
    if (logBuffer.length > 24_000) {
      logBuffer = logBuffer.slice(-12_000);
    }
  };
  const handleProgress = ({ progress }: { progress: number }) => {
    if (!Number.isFinite(progress)) return;
    const clamped = Math.max(0, Math.min(1, progress));
    const pct = Math.min(96, Math.max(18, Math.round(18 + clamped * 78)));
    onProgress?.(pct, `${activeProgressLabel} ${pct}%`);
  };
  const handleAbort = () => {
    // Immediately stop active WASM worker & clear cached singleton so next export reloads cleanly
    resetCachedFfmpegInstance();
  };

  ffmpeg.on('log', handleLog);
  ffmpeg.on('progress', handleProgress);
  signal?.addEventListener('abort', handleAbort, { once: true });

  let wroteVideo = false;
  let wroteAudio = false;
  let wroteOutput = false;

  try {
    onProgress?.(12, 'Đang nạp video gốc và âm thanh Khmer vào FFmpeg...');
    const [videoBytes, audioAb] = await Promise.all([
      readSourceVideoBytes(videoFile, videoUrl),
      audioBlob.arrayBuffer(),
    ]);
    const audioBytes = new Uint8Array(audioAb);

    if (signal?.aborted) {
      throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
    }

    await ffmpeg.writeFile(videoInputPath, videoBytes);
    wroteVideo = true;
    await ffmpeg.writeFile(audioInputPath, audioBytes);
    wroteAudio = true;

    let usedMuxMode: VideoMuxMode =
      forceCfrSync || needsAspectReframe ? 'ultrafast_transcode' : 'stream_copy';
    let effectiveHasOrigAudio = origVolClamped > 0.001;
    let exitCode = -1;
    let needsCfrTranscode = forceCfrSync || needsAspectReframe;

    if (!forceCfrSync && !needsAspectReframe) {
      activeProgressLabel = 'FFmpeg đang ghép hình gốc (-c:v copy)...';
      onProgress?.(20, 'FFmpeg đang ghép âm thanh Khmer (giữ nguyên hình gốc)...');

      // Attempt 1: Ultra-fast lossless stream copy (-c:v copy -c:a aac -b:a 192k -ar 44100 -ac 2)
      let args = buildFfmpegRemuxArgs({
        videoInputPath,
        audioInputPath,
        outputPath,
        originalVolume: origVolClamped,
        dubbedVolume,
        hasOriginalAudioTrack: effectiveHasOrigAudio,
      });

      logBuffer = '';
      exitCode = await ffmpeg.exec(args);

      if (signal?.aborted) {
        throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
      }

      // Attempt 2 (Silent-video safety guard): if user requested 1%–30% original audio on a video WITHOUT an audio track,
      // retry cleanly with direct stream-copy audio replacement.
      if (exitCode !== 0 && origVolClamped > 0.001) {
        const noOrigAudio = isMissingAudioStreamFfmpegLog(logBuffer);
        if (noOrigAudio) {
          effectiveHasOrigAudio = false;
          onProgress?.(35, 'Video gốc không có track âm thanh — đang ghép thẳng giọng Khmer (-c:v copy)...');
          args = buildFfmpegRemuxArgs({
            videoInputPath,
            audioInputPath,
            outputPath,
            originalVolume: 0,
            dubbedVolume,
            hasOriginalAudioTrack: false,
          });
          logBuffer = '';
          exitCode = await ffmpeg.exec(args);
        }
      }

      if (signal?.aborted) {
        throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
      }

      // Parse source target FPS from Input #0 metadata before potential CFR lock pass
      const detectedTargetFps = parseTargetFpsFromFfmpegLog(logBuffer);

      // Auto-detect TikTok/CapCut/iPhone VFR, edit-list (`elst`), non-zero start PTS (>0.03s), fps!=tbr, or non-monotonous DTS
      if (exitCode === 0 && shouldForceCfrTranscodeFromFfmpegLog(logBuffer)) {
        needsCfrTranscode = true;
      } else if (exitCode !== 0) {
        needsCfrTranscode = true;
      }

      if (needsCfrTranscode) {
        // When FFmpeg detected VFR/PTS drift or non-copyable codec and original audio is muted, prefer WebCodecs GPU 1-Pass first
        if (origVolClamped <= 0.001) {
          const gpuResult = await tryWebCodecsGpuExport(detectedTargetFps);
          if (gpuResult) {
            return gpuResult;
          }
        }
        const reasonMsg = needsAspectReframe && targetDims
          ? `Đang căn khung ${exportAspectRatio} (${targetDims.width}×${targetDims.height}, ${videoFitMode === 'blur_pad' ? 'Nền mờ' : 'Cắt đầy'})...`
          : forceCfrSync
            ? `Đang khóa đồng bộ khung hình tuyệt đối CFR ${detectedTargetFps}fps (libx264 ultrafast)...`
            : exitCode === 0
              ? `Phát hiện video VFR / lệch PTS gốc — tự động khóa CFR ${detectedTargetFps}fps (libx264 ultrafast)...`
              : `Định dạng hình gốc cần tương thích MP4 — tự chuyển mã siêu tốc CFR ${detectedTargetFps}fps (libx264 ultrafast)...`;
        activeProgressLabel = needsAspectReframe
          ? `FFmpeg đang xuất khung ${exportAspectRatio} (libx264 ultrafast)...`
          : `FFmpeg đang khóa khung hình CFR ${detectedTargetFps}fps (libx264 ultrafast)...`;
        onProgress?.(forceCfrSync || needsAspectReframe ? 22 : 40, reasonMsg);
        usedMuxMode = 'ultrafast_transcode';
        let args = buildFfmpegUltrafastTranscodeArgs({
          videoInputPath,
          audioInputPath,
          outputPath,
          originalVolume: effectiveHasOrigAudio ? origVolClamped : 0,
          dubbedVolume,
          hasOriginalAudioTrack: effectiveHasOrigAudio,
          videoFilter: aspectVideoFilter,
          targetFps: detectedTargetFps,
        });
        logBuffer = '';
        exitCode = await ffmpeg.exec(args);

        // If ultrafast transcode failed because a WebM/MKV/MP4 source has no audio stream, retry without original audio
        if (exitCode !== 0 && effectiveHasOrigAudio && isMissingAudioStreamFfmpegLog(logBuffer)) {
          effectiveHasOrigAudio = false;
          args = buildFfmpegUltrafastTranscodeArgs({
            videoInputPath,
            audioInputPath,
            outputPath,
            originalVolume: 0,
            dubbedVolume,
            hasOriginalAudioTrack: false,
            videoFilter: aspectVideoFilter,
            targetFps: detectedTargetFps,
          });
          logBuffer = '';
          exitCode = await ffmpeg.exec(args);
        }
        needsCfrTranscode = false;
      }
    }

    // Attempt 3 / Direct CFR Lock / Aspect Reframe (when Attempt 1 stream-copy was skipped)
    if (needsCfrTranscode) {
      const detectedTargetFps = parseTargetFpsFromFfmpegLog(logBuffer);
      const reasonMsg = needsAspectReframe && targetDims
        ? `Đang căn khung ${exportAspectRatio} (${targetDims.width}×${targetDims.height}, ${videoFitMode === 'blur_pad' ? 'Nền mờ' : 'Cắt đầy'})...`
        : forceCfrSync
          ? `Đang khóa đồng bộ khung hình tuyệt đối CFR ${detectedTargetFps}fps (libx264 ultrafast)...`
          : `Định dạng hình gốc cần tương thích MP4 — tự chuyển mã siêu tốc CFR ${detectedTargetFps}fps (libx264 ultrafast)...`;
      activeProgressLabel = needsAspectReframe
        ? `FFmpeg đang xuất khung ${exportAspectRatio} (libx264 ultrafast)...`
        : `FFmpeg đang khóa khung hình CFR ${detectedTargetFps}fps (libx264 ultrafast)...`;
      onProgress?.(forceCfrSync || needsAspectReframe ? 22 : 40, reasonMsg);
      usedMuxMode = 'ultrafast_transcode';
      let args = buildFfmpegUltrafastTranscodeArgs({
        videoInputPath,
        audioInputPath,
        outputPath,
        originalVolume: effectiveHasOrigAudio ? origVolClamped : 0,
        dubbedVolume,
        hasOriginalAudioTrack: effectiveHasOrigAudio,
        videoFilter: aspectVideoFilter,
        targetFps: detectedTargetFps,
      });
      logBuffer = '';
      exitCode = await ffmpeg.exec(args);

      // If ultrafast transcode failed because a WebM/MKV/MP4 source has no audio stream, retry without original audio
      if (exitCode !== 0 && effectiveHasOrigAudio && isMissingAudioStreamFfmpegLog(logBuffer)) {
        effectiveHasOrigAudio = false;
        args = buildFfmpegUltrafastTranscodeArgs({
          videoInputPath,
          audioInputPath,
          outputPath,
          originalVolume: 0,
          dubbedVolume,
          hasOriginalAudioTrack: false,
          videoFilter: aspectVideoFilter,
          targetFps: detectedTargetFps,
        });
        logBuffer = '';
        exitCode = await ffmpeg.exec(args);
      }
    }

    if (signal?.aborted) {
      throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
    }

    if (exitCode !== 0) {
      throw new Error(
        `FFmpeg không xuất được luồng video này (exit=${exitCode}).`
      );
    }

    const rawOut = await ffmpeg.readFile(outputPath);
    wroteOutput = true;

    if (typeof rawOut === 'string') {
      throw new Error('Dữ liệu đầu ra FFmpeg không đúng định dạng nhị phân.');
    }

    // Copy into standalone ArrayBuffer-backed Uint8Array so WASM memory can be freed safely
    const copyBytes = new Uint8Array(rawOut.byteLength);
    copyBytes.set(rawOut);

    if (copyBytes.byteLength === 0) {
      throw new Error('File MP4 xuất từ FFmpeg bị rỗng.');
    }

    const outBlob = new Blob([copyBytes.buffer], { type: 'video/mp4' });
    onProgress?.(
      98,
      usedMuxMode === 'stream_copy'
        ? 'Hoàn tất ghép MP4 siêu tốc (-c:v copy, giữ 100% độ nét gốc)!'
        : 'Hoàn tất xuất MP4 (libx264 ultrafast)!'
    );

    return {
      blob: outBlob,
      mimeType: 'video/mp4',
      extension: 'mp4',
      engine: 'ffmpeg',
      muxMode: usedMuxMode,
      durationSec: videoDurationSec && videoDurationSec > 0 ? videoDurationSec : 0,
      width: targetDims?.width ?? sourceDims?.width ?? 0,
      height: targetDims?.height ?? sourceDims?.height ?? 0,
      sizeBytes: outBlob.size,
    };
  } finally {
    signal?.removeEventListener('abort', handleAbort);
    try {
      ffmpeg.off('log', handleLog);
      ffmpeg.off('progress', handleProgress);
    } catch {
      // Ignore if terminated
    }

    // Strict virtual FS cleanup to prevent RAM leaks across consecutive exports
    if (cachedFfmpeg === ffmpeg && ffmpeg.loaded) {
      const filesToDelete: string[] = [];
      if (wroteOutput) filesToDelete.push(outputPath);
      if (wroteAudio) filesToDelete.push(audioInputPath);
      if (wroteVideo) filesToDelete.push(videoInputPath);
      // Also attempt deleting outputPath even if readFile failed midway
      if (!wroteOutput) filesToDelete.push(outputPath);

      for (const path of filesToDelete) {
        try {
          await ffmpeg.deleteFile(path);
        } catch {
          // File may not exist if exec aborted early
        }
      }
    }
  }
}

function getAudioContextConstructor(): typeof AudioContext {
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) {
    throw new Error('Trình duyệt không hỗ trợ Web Audio API để ghép âm thanh vào video.');
  }
  return Ctor;
}

function loadVideoMetadata(video: HTMLVideoElement, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Đã hủy quá trình ghép video.', 'AbortError'));
      return;
    }
    const cleanup = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('loadedmetadata', onMetadata);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onMetadata = () => {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        cleanup();
        resolve();
      }
    };
    const onError = () => {
      cleanup();
      reject(new Error('Không thể giải mã khung hình từ file video gốc.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Đã hủy quá trình ghép video.', 'AbortError'));
    };

    if (video.readyState >= 2 && video.videoWidth > 0) {
      resolve();
      return;
    }
    video.addEventListener('loadeddata', onLoaded);
    video.addEventListener('loadedmetadata', onMetadata);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Layer 2: Native Browser Fallback (`<video>` + `<canvas>` + `Web Audio API` + `MediaRecorder`).
 * Automatically engaged whenever FFmpeg.wasm fails to load, is blocked by sandbox,
 * or encounters a non-MP4-copyable codec (such as VP8/VP9 WebM).
 */
export async function muxVideoViaBrowserRecorder(
  options: MuxVideoOptions
): Promise<MuxVideoResult> {
  const {
    videoUrl,
    audioBlob,
    originalVolume = 0,
    dubbedVolume = 1,
    exportAspectRatio = 'original',
    videoFitMode = 'blur_pad',
    signal,
    onProgress,
  } = options;

  const origVolClamped = clampOriginalVolumeRatio(originalVolume);

  if (typeof MediaRecorder === 'undefined') {
    throw new Error(
      'Trình duyệt hiện tại không hỗ trợ MediaRecorder để ghép video trực tiếp. Vui lòng dùng Chrome/Edge bản mới.'
    );
  }

  onProgress?.(5, 'Đang tải video gốc và giải mã âm thanh Khmer WAV...');

  const AudioCtx = getAudioContextConstructor();
  const audioCtx = new AudioCtx();
  const video = document.createElement('video');
  if (!videoUrl.startsWith('blob:') && !videoUrl.startsWith('data:')) {
    video.crossOrigin = 'anonymous';
  }
  video.playsInline = true;
  video.preload = 'auto';
  video.muted = origVolClamped <= 0.001;
  video.src = videoUrl;

  let canvasStream: MediaStream | null = null;
  let combinedStream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let dubSource: AudioBufferSourceNode | null = null;
  let rafId = 0;

  try {
    const [audioArrayBuffer] = await Promise.all([
      audioBlob.arrayBuffer(),
      loadVideoMetadata(video, signal),
    ]);

    if (signal?.aborted) {
      throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
    }

    const decodedAudio = await audioCtx.decodeAudioData(audioArrayBuffer.slice(0));
    const videoDuration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : decodedAudio.duration;
    const targetDuration = Math.max(videoDuration, decodedAudio.duration);

    const srcW = Math.max(2, video.videoWidth || 1280);
    const srcH = Math.max(2, video.videoHeight || 720);
    const { width, height } = resolveAspectExportDimensions(
      srcW,
      srcH,
      exportAspectRatio
    );

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx2d = canvas.getContext('2d', { alpha: false });
    if (!ctx2d) {
      throw new Error('Không thể khởi tạo bộ vẽ khung hình Canvas 2D.');
    }

    // Build isolated Web Audio mix graph -> MediaStreamAudioDestinationNode (silent to speakers during export)
    const audioDest = audioCtx.createMediaStreamDestination();

    dubSource = audioCtx.createBufferSource();
    dubSource.buffer = decodedAudio;
    const dubGain = audioCtx.createGain();
    dubGain.gain.value = Math.max(0, Math.min(1.5, dubbedVolume));
    dubSource.connect(dubGain);
    dubGain.connect(audioDest);

    if (origVolClamped > 0.001) {
      try {
        const videoAudioSource = audioCtx.createMediaElementSource(video);
        const origGain = audioCtx.createGain();
        origGain.gain.value = origVolClamped;
        videoAudioSource.connect(origGain);
        origGain.connect(audioDest);
      } catch {
        // Fallback safely if media element audio capture is restricted
        video.muted = true;
      }
    }

    canvasStream = canvas.captureStream(30);
    combinedStream = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...audioDest.stream.getAudioTracks(),
    ]);

    const preferred = detectVideoExportMimeSupport();
    const candidateMimes = Array.from(
      new Set<string>([
        preferred.mimeType,
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm',
        '',
      ])
    );

    let chosenMime = preferred.mimeType;
    let lastRecorderErr: unknown = null;
    for (const candidateMime of candidateMimes) {
      if (candidateMime && !MediaRecorder.isTypeSupported(candidateMime)) {
        continue;
      }
      const opts: MediaRecorderOptions = {
        videoBitsPerSecond: 4_500_000,
        audioBitsPerSecond: 192_000,
      };
      if (candidateMime) {
        opts.mimeType = candidateMime;
      }
      try {
        recorder = new MediaRecorder(combinedStream, opts);
        chosenMime = recorder.mimeType || candidateMime || 'video/webm';
        break;
      } catch (err) {
        lastRecorderErr = err;
        recorder = null;
      }
    }
    if (!recorder) {
      throw lastRecorderErr instanceof Error
        ? lastRecorderErr
        : new Error('Trình duyệt không khởi tạo được MediaRecorder cho luồng video/âm thanh này.');
    }

    const mimeType = chosenMime;
    const extension: 'mp4' | 'webm' = mimeType.toLowerCase().includes('mp4') ? 'mp4' : 'webm';
    const chunks: Blob[] = [];

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunks.push(ev.data);
      }
    };

    const recordedPromise = new Promise<Blob>((resolve, reject) => {
      recorder!.onstop = () => {
        const actualMime = recorder?.mimeType || mimeType || 'video/webm';
        resolve(new Blob(chunks, { type: actualMime }));
      };
      recorder!.onerror = () => {
        reject(new Error('Lỗi MediaRecorder trong quá trình ghi file video thành phẩm.'));
      };
    });

    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const bgBlurScratchCanvas =
      videoFitMode === 'blur_pad' ? document.createElement('canvas') : null;

    // Draw initial frame before starting recording so frame 0 is never black
    video.currentTime = 0;
    await new Promise<void>((r) => {
      const onSeeked = () => {
        video.removeEventListener('seeked', onSeeked);
        r();
      };
      video.addEventListener('seeked', onSeeked, { once: true });
      window.setTimeout(r, 120);
    });
    drawAspectFittedFrameOnCanvas(
      ctx2d,
      video,
      srcW,
      srcH,
      width,
      height,
      videoFitMode,
      bgBlurScratchCanvas
    );

    onProgress?.(10, `Đang ghép hình & giọng Khmer (${extension.toUpperCase()})...`);

    let stopped = false;

    const finishRecording = () => {
      if (stopped) return;
      stopped = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      try {
        video.pause();
      } catch {
        // Ignore
      }
      try {
        dubSource?.stop();
      } catch {
        // Ignore
      }
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Ignore
        }
      }
    };

    const onAbort = () => {
      finishRecording();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    // Lock A/V startup: await video.play() first so dubbed audio never starts ahead of video decoding
    await video.play();
    const playbackStartWallMs = performance.now();
    recorder.start(250);
    dubSource.start(audioCtx.currentTime, Math.max(0, video.currentTime));

    const drawLoop = () => {
      if (stopped) return;
      if (video.readyState >= 2) {
        drawAspectFittedFrameOnCanvas(
          ctx2d,
          video,
          srcW,
          srcH,
          width,
          height,
          videoFitMode,
          bgBlurScratchCanvas
        );
      }
      const elapsedSec = (performance.now() - playbackStartWallMs) / 1000;
      const pct = Math.min(96, Math.max(10, Math.round((elapsedSec / Math.max(0.2, targetDuration)) * 90 + 8)));
      onProgress?.(
        pct,
        `Đang ghép video ${Math.min(elapsedSec, targetDuration).toFixed(1)}s / ${targetDuration.toFixed(1)}s...`
      );

      if (elapsedSec >= targetDuration || (video.ended && elapsedSec >= decodedAudio.duration)) {
        finishRecording();
        return;
      }
      rafId = requestAnimationFrame(drawLoop);
    };
    rafId = requestAnimationFrame(drawLoop);

    // Hard safety timeout so recording can never hang indefinitely
    const hardTimeoutId = window.setTimeout(() => {
      finishRecording();
    }, Math.ceil((targetDuration + 5) * 1000));

    let finalBlob: Blob;
    try {
      finalBlob = await recordedPromise;
    } finally {
      window.clearTimeout(hardTimeoutId);
      signal?.removeEventListener('abort', onAbort);
    }

    if (signal?.aborted) {
      throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
    }
    if (!finalBlob || finalBlob.size === 0) {
      throw new Error('File video xuất ra bị rỗng. Vui lòng thử lại.');
    }

    const actualMime = finalBlob.type || mimeType;
    const actualExt: 'mp4' | 'webm' = actualMime.toLowerCase().includes('mp4')
      ? 'mp4'
      : extension;

    onProgress?.(100, 'Ghép video hoàn tất!');

    return {
      blob: finalBlob,
      mimeType: actualMime,
      extension: actualExt,
      engine: 'browser_fallback',
      muxMode: 'browser_recorder',
      durationSec: targetDuration,
      width,
      height,
      sizeBytes: finalBlob.size,
    };
  } finally {
    if (rafId) {
      cancelAnimationFrame(rafId);
    }
    try {
      if (recorder && recorder.state !== 'inactive') {
        recorder.stop();
      }
    } catch {
      // Ignore recorder stop errors during cleanup
    }
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // Ignore cleanup errors
    }
    try {
      dubSource?.stop();
    } catch {
      // Ignore already stopped source
    }
    try {
      dubSource?.disconnect();
    } catch {
      // Ignore
    }
    canvasStream?.getTracks().forEach((t) => t.stop());
    combinedStream?.getTracks().forEach((t) => t.stop());
    await audioCtx.close().catch(() => {});
  }
}

/**
 * Dual-Layer Video Export Orchestrator:
 * - Layer 1 (Primary): Single-threaded FFmpeg.wasm (`@ffmpeg/core`, lossless `-c:v copy`, AAC 192k, virtual FS cleanup).
 * - Layer 2 (Fallback): Native Browser `<video>` + `<canvas>` + `Web Audio` + `MediaRecorder` if FFmpeg fails or is sandboxed.
 */
export async function muxVideoWithDubbedAudio(
  options: MuxVideoOptions
): Promise<MuxVideoResult> {
  if (options.signal?.aborted) {
    throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
  }

  try {
    return await muxVideoViaFfmpegWasm(options);
  } catch (ffmpegErr) {
    if (
      options.signal?.aborted ||
      (ffmpegErr instanceof DOMException && ffmpegErr.name === 'AbortError')
    ) {
      throw new DOMException('Đã hủy quá trình ghép video.', 'AbortError');
    }

    // Seamless transition to Layer 2 (Native Browser Fallback) without crashing or freezing UI
    options.onProgress?.(
      8,
      'Đang chuyển sang bộ ghép trực tiếp của trình duyệt (Fallback)...'
    );
    return muxVideoViaBrowserRecorder(options);
  }
}
