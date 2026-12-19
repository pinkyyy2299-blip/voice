/**
 * Pure adaptive concurrency pool for parallel Gemini TTS synthesis & Step 1 media chunks.
 * - Strict anti-429 policy: at most 1 concurrent stream per distinct active API Key (`Math.min(readyKeyCount, 6)`).
 * - Single-key mode (1 ready key): runs strictly sequential (concurrency = 1) with 250ms spacing
 *   so 1 key never spams RPM and wastes retries.
 * - Preserves exact item order in the returned array.
 * - Fires real-time progress callbacks with active worker count as each item finishes.
 * - Supports AbortSignal propagation: aborts all in-flight workers and rejects immediately on cancel or fatal error.
 * - Smart 429 throttling: steps down concurrency smoothly based on remaining ready keys instead of dropping 6 -> 1 unnecessarily.
 */

export const SINGLE_KEY_LAUNCH_STAGGER_MS = 250;
export const SYSTEM_TRIAL_MAX_CONCURRENCY = 4;
export const SYSTEM_TRIAL_LOW_POOL_KEY_THRESHOLD = 9;
export const SYSTEM_TRIAL_LARGE_POOL_KEY_THRESHOLD = 10;
export const SYSTEM_TRIAL_MID_POOL_KEY_THRESHOLD = 20;
export const SYSTEM_TRIAL_XL_POOL_KEY_THRESHOLD = 40;
export const SYSTEM_TRIAL_STAGGER_XL_KEY_THRESHOLD = 30;
export const SYSTEM_TRIAL_LOW_POOL_LAUNCH_STAGGER_MS = 900;
export const SYSTEM_TRIAL_MIN_LAUNCH_STAGGER_MS = 900;
export const SYSTEM_TRIAL_LARGE_POOL_LAUNCH_STAGGER_MS = 550;
export const SYSTEM_TRIAL_XL_POOL_LAUNCH_STAGGER_MS = 350;

export function computeTtsConcurrency(readyKeyCount: number): number {
  const safeCount =
    Number.isFinite(readyKeyCount) && readyKeyCount > 0 ? Math.floor(readyKeyCount) : 1;
  if (safeCount <= 1) {
    return 1;
  }
  return Math.min(6, safeCount);
}

export function computeTtsLaunchStaggerMs(readyKeyCount: number): number {
  const safeCount =
    Number.isFinite(readyKeyCount) && readyKeyCount > 0 ? Math.floor(readyKeyCount) : 1;
  return safeCount <= 1 ? SINGLE_KEY_LAUNCH_STAGGER_MS : 0;
}

export function computeTrialAwareConcurrency(
  readyKeyCount: number,
  isSystemTrialPool: boolean,
  maxNonTrialCap = 6
): number {
  const safeCount =
    Number.isFinite(readyKeyCount) && readyKeyCount > 0 ? Math.floor(readyKeyCount) : 1;
  if (isSystemTrialPool) {
    if (safeCount >= SYSTEM_TRIAL_XL_POOL_KEY_THRESHOLD) return 4;
    if (safeCount >= SYSTEM_TRIAL_MID_POOL_KEY_THRESHOLD) return 3;
    if (safeCount >= SYSTEM_TRIAL_LARGE_POOL_KEY_THRESHOLD) return 2;
    return 1;
  }
  if (safeCount <= 1) {
    return 1;
  }
  const safeCap =
    Number.isFinite(maxNonTrialCap) && maxNonTrialCap >= 1 ? Math.floor(maxNonTrialCap) : 6;
  return Math.min(safeCap, safeCount);
}

export function computeTrialAwareLaunchStaggerMs(
  readyKeyCount: number,
  isSystemTrialPool: boolean,
  byokFallbackMs?: number
): number {
  const safeCount =
    Number.isFinite(readyKeyCount) && readyKeyCount > 0 ? Math.floor(readyKeyCount) : 1;
  if (isSystemTrialPool) {
    if (safeCount >= SYSTEM_TRIAL_STAGGER_XL_KEY_THRESHOLD) {
      return SYSTEM_TRIAL_XL_POOL_LAUNCH_STAGGER_MS;
    }
    if (safeCount >= SYSTEM_TRIAL_LARGE_POOL_KEY_THRESHOLD) {
      return SYSTEM_TRIAL_LARGE_POOL_LAUNCH_STAGGER_MS;
    }
    return SYSTEM_TRIAL_MIN_LAUNCH_STAGGER_MS;
  }
  return typeof byokFallbackMs === 'number' &&
    Number.isFinite(byokFallbackMs) &&
    byokFallbackMs >= 0
    ? Math.floor(byokFallbackMs)
    : computeTtsLaunchStaggerMs(safeCount);
}

export interface AdaptiveParallelPoolOptions<R> {
  initialConcurrency: number;
  launchStaggerMs?: number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Returns current count of ready API keys so 429 throttling steps down smoothly instead of slamming 6 -> 1. */
  getDynamicConcurrencyCap?: () => number;
  isRateLimitError?: (err: unknown) => boolean;
  shouldThrottle?: () => boolean;
  onItemComplete?: (
    completedCount: number,
    totalCount: number,
    index: number,
    result: R,
    activeConcurrency: number
  ) => void;
  onThrottleDown?: (newConcurrency: number, reason: string) => void;
}

export interface AdaptiveParallelPoolResult<R> {
  results: R[];
  wasThrottled: boolean;
  maxConcurrentObserved: number;
  effectiveConcurrency: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function createPoolAbortError(message = 'The operation was aborted.'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export async function runAdaptiveParallelPool<T, R>(
  items: T[],
  worker: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  options: AdaptiveParallelPoolOptions<R>
): Promise<AdaptiveParallelPoolResult<R>> {
  const total = items.length;
  if (options.signal?.aborted) {
    throw createPoolAbortError();
  }
  if (total === 0) {
    return {
      results: [],
      wasThrottled: false,
      maxConcurrentObserved: 0,
      effectiveConcurrency: 0,
    };
  }

  let activeLimit = Math.max(1, Math.min(total, Math.floor(options.initialConcurrency || 1)));
  const launchStaggerMs =
    typeof options.launchStaggerMs === 'number' &&
    Number.isFinite(options.launchStaggerMs) &&
    options.launchStaggerMs > 0
      ? Math.floor(options.launchStaggerMs)
      : 0;
  const sleepFn = options.sleep ?? defaultSleep;

  const internalController = new AbortController();
  let nextIndex = 0;
  let inFlight = 0;
  let completed = 0;
  let maxConcurrentObserved = 0;
  let wasThrottled = false;
  let fatalError: unknown = null;
  let settled = false;
  let nextAllowedLaunchMs = 0;

  const results = new Array<R>(total);

  const triggerThrottleDown = () => {
    if (activeLimit <= 1) return;

    const dynamicCap = options.getDynamicConcurrencyCap?.();
    if (typeof dynamicCap === 'number' && Number.isFinite(dynamicCap)) {
      const safeReady = Math.max(0, Math.floor(dynamicCap));
      const nextLimit =
        safeReady <= 1 ? 1 : Math.max(1, Math.min(activeLimit - 1, safeReady));
      if (nextLimit < activeLimit) {
        activeLimit = nextLimit;
        wasThrottled = true;
        options.onThrottleDown?.(
          nextLimit,
          nextLimit === 1
            ? 'Phát hiện giới hạn 429 — tự động hạ luồng song song về 1 để chạy ổn định.'
            : `Phát hiện giới hạn 429 — tự động hạ luồng song song xuống ${nextLimit} (còn ${safeReady} Key sẵn sàng).`
        );
      }
      return;
    }

    if (!wasThrottled) {
      activeLimit = 1;
      wasThrottled = true;
      options.onThrottleDown?.(
        1,
        'Phát hiện giới hạn 429 — tự động hạ luồng song song về 1 để chạy ổn định.'
      );
    }
  };

  return new Promise<AdaptiveParallelPoolResult<R>>((resolve, reject) => {
    const cleanup = () => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    };

    const failNow = (err: unknown) => {
      if (settled) return;
      settled = true;
      fatalError = err;
      cleanup();
      if (!internalController.signal.aborted) {
        internalController.abort();
      }
      reject(err);
    };

    const succeedNow = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        results,
        wasThrottled,
        maxConcurrentObserved,
        effectiveConcurrency: activeLimit,
      });
    };

    const onExternalAbort = () => {
      failNow(createPoolAbortError());
    };

    if (options.signal) {
      if (options.signal.aborted) {
        failNow(createPoolAbortError());
        return;
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const pump = () => {
      if (settled) return;
      if (fatalError) {
        failNow(fatalError);
        return;
      }

      if (completed === total) {
        succeedNow();
        return;
      }

      if (options.shouldThrottle?.()) {
        triggerThrottleDown();
      }

      while (!settled && !fatalError && inFlight < activeLimit && nextIndex < total) {
        const currentIndex = nextIndex++;
        inFlight += 1;
        if (inFlight > maxConcurrentObserved) {
          maxConcurrentObserved = inFlight;
        }

        const now = Date.now();
        const scheduledAt = Math.max(now, nextAllowedLaunchMs);
        nextAllowedLaunchMs = scheduledAt + launchStaggerMs;
        const staggerDelay =
          launchStaggerMs > 0
            ? Math.min(Math.max(0, scheduledAt - now), launchStaggerMs * 2)
            : 0;

        void (async () => {
          try {
            if (staggerDelay > 0) {
              await sleepFn(staggerDelay);
            }
            if (settled || fatalError || internalController.signal.aborted) {
              return;
            }
            const value = await worker(
              items[currentIndex],
              currentIndex,
              internalController.signal
            );
            if (settled || fatalError || internalController.signal.aborted) {
              return;
            }
            results[currentIndex] = value;
            completed += 1;
            if (options.shouldThrottle?.()) {
              triggerThrottleDown();
            }
            options.onItemComplete?.(completed, total, currentIndex, value, activeLimit);
          } catch (err) {
            if (settled) return;
            const is429 = Boolean(options.isRateLimitError?.(err));
            if (is429) {
              triggerThrottleDown();
            }
            failNow(err);
          } finally {
            inFlight -= 1;
            pump();
          }
        })();
      }
    };

    pump();
  });
}
