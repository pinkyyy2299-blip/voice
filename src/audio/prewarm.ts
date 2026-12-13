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

/**
 * Pre-warms heavy background resources (AudioContext, default BGM/SFX synth cache, FFmpeg WASM core,
 * and optional model discovery callback) during idle browser frames so Steps 1–4 feel instantaneous.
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

  if (options?.includeFfmpeg !== false && !ffmpegPrewarmStarted) {
    ffmpegPrewarmStarted = true;
    schedule(() => {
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
    }, 1400);
  }
}
