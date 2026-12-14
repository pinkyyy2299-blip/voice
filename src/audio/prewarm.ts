import { addDiagnosticLog } from '../utils/diagnosticsLog';
import { getBuiltinBgmBuffer, getBuiltinSfxBuffer } from './synthLibrary';
import { prewarmFfmpegWasm } from './videoMuxer';

let audioContextWarmed = false;
let ffmpegPrewarmStarted = false;
let bgmPrewarmStarted = false;

/**
 * Quietly pre-warms Web AudioContext decoding pipeline so Step 1 extraction & Step 3 mixing start instantly.
 */
export function prewarmWebAudioContext(): void {
  if (audioContextWarmed || typeof window === 'undefined') return;
  audioContextWarmed = true;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    // Create a tiny silent 1-frame buffer to prime browser audio thread, then close cleanly
    ctx.createBuffer(1, 1, 16000);
    void ctx.close().catch(() => {});
  } catch {
    // Ignore autoplay / sandbox restrictions silently
  }
}

let ffmpegIdleTimer: number | null = null;

/**
 * Triggers FFmpeg WASM pre-warming politely:
 * - `immediate = true`: called right after Step 1 finishes analyzing a video file so Step 4 MP4 export is instant.
 * - `immediate = false`: waits 8 seconds in background idle before loading ~31MB `ffmpeg-core.wasm`.
 */
export function triggerDeferredFfmpegPrewarm(immediate = false): void {
  if (typeof window === 'undefined' || ffmpegPrewarmStarted) return;

  const runWarm = () => {
    if (ffmpegPrewarmStarted) return;
    ffmpegPrewarmStarted = true;
    if (ffmpegIdleTimer !== null) {
      window.clearTimeout(ffmpegIdleTimer);
      ffmpegIdleTimer = null;
    }
    const t0 = performance.now();
    void prewarmFfmpegWasm()
      .then((warmed) => {
        if (warmed) {
          addDiagnosticLog({
            level: 'info',
            category: 'export',
            message: 'Đã nạp sẵn lõi FFmpeg WASM ở chế độ nền (sẵn sàng xuất MP4 nhanh).',
            durationMs: performance.now() - t0,
          });
        }
      })
      .catch(() => {
        // Non-blocking background pre-warm
      });
  };

  if (immediate) {
    runWarm();
    return;
  }

  if (ffmpegIdleTimer !== null) return;
  ffmpegIdleTimer = window.setTimeout(() => {
    ffmpegIdleTimer = null;
    const ric = (window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }).requestIdleCallback;
    if (typeof ric === 'function') {
      ric(runWarm, { timeout: 2500 });
    } else {
      runWarm();
    }
  }, 8000);
}

/**
 * Pre-warms lightweight background resources (AudioContext, default BGM/SFX synth cache,
 * and optional model discovery callback) during idle frames.
 * Does NOT download FFmpeg WASM (~31MB) on initial page open unless explicitly requested (`includeFfmpeg: true`).
 */
export function prewarmStudioBackgroundResources(options?: {
  onWarmModels?: () => Promise<void> | void;
  includeFfmpeg?: boolean;
}): void {
  if (typeof window === 'undefined') return;

  const schedule = (fn: () => void, delayMs: number) => {
    const ric = (window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }).requestIdleCallback;
    if (typeof ric === 'function') {
      ric(fn, { timeout: delayMs + 1500 });
    } else {
      window.setTimeout(fn, delayMs);
    }
  };

  schedule(() => {
    prewarmWebAudioContext();

    if (!bgmPrewarmStarted) {
      bgmPrewarmStarted = true;
      void getBuiltinBgmBuffer('bgm_khmer_lofi').catch(() => {});
      void getBuiltinSfxBuffer('sfx_ting').catch(() => {});
    }

    if (options?.onWarmModels) {
      void Promise.resolve(options.onWarmModels()).catch(() => {});
    }
  }, 400);

  if (options?.includeFfmpeg === true) {
    triggerDeferredFfmpegPrewarm(false);
  }
}
