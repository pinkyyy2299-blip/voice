/**
 * Pure adaptive concurrency pool for parallel per-line Gemini TTS synthesis.
 * - Multi-key mode (>= 2 ready keys): runs `Math.min(readyKeyCount, 4)` concurrent workers (0ms stagger)
 *   so each worker rotates onto a distinct API key without tripping per-key RPM limits.
 * - Single-key mode (1 ready key): runs 2 gentle concurrent workers with a 150ms launch stagger.
 * - Preserves exact item order in the returned array.
 * - Fires real-time progress callbacks with active worker count as each item finishes.
 * - Automatically throttles concurrency down to 1 worker if any task hits HTTP 429.
 */

export const SINGLE_KEY_LAUNCH_STAGGER_MS = 150;

export function computeTtsConcurrency(readyKeyCount: number): number {
  const safeCount =
    Number.isFinite(readyKeyCount) && readyKeyCount > 0 ? Math.floor(readyKeyCount) : 1;
  if (safeCount <= 1) {
    return 2;
  }
  return Math.min(4, safeCount);
}

export function computeTtsLaunchStaggerMs(readyKeyCount: number): number {
  const safeCount =
    Number.isFinite(readyKeyCount) && readyKeyCount > 0 ? Math.floor(readyKeyCount) : 1;
  return safeCount <= 1 ? SINGLE_KEY_LAUNCH_STAGGER_MS : 0;
}

export interface AdaptiveParallelPoolOptions<R> {
  initialConcurrency: number;
  launchStaggerMs?: number;
  sleep?: (ms: number) => Promise<void>;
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

export async function runAdaptiveParallelPool<T, R>(
  items: T[],
  worker: (item: T, index: number) => Promise<R>,
  options: AdaptiveParallelPoolOptions<R>
): Promise<AdaptiveParallelPoolResult<R>> {
  const total = items.length;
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

  let nextIndex = 0;
  let inFlight = 0;
  let completed = 0;
  let maxConcurrentObserved = 0;
  let wasThrottled = false;
  let fatalError: unknown = null;
  let launchCount = 0;

  const results = new Array<R>(total);

  const triggerThrottleDown = () => {
    if (!wasThrottled && activeLimit > 1) {
      activeLimit = 1;
      wasThrottled = true;
      options.onThrottleDown?.(
        1,
        'Phát hiện giới hạn 429 — tự động hạ luồng song song về 1 để chạy ổn định.'
      );
    }
  };

  return new Promise<AdaptiveParallelPoolResult<R>>((resolve, reject) => {
    const pump = () => {
      if (fatalError) {
        if (inFlight === 0) {
          reject(fatalError);
        }
        return;
      }

      if (completed === total) {
        resolve({
          results,
          wasThrottled,
          maxConcurrentObserved,
          effectiveConcurrency: activeLimit,
        });
        return;
      }

      if (options.shouldThrottle?.()) {
        triggerThrottleDown();
      }

      while (!fatalError && inFlight < activeLimit && nextIndex < total) {
        const currentIndex = nextIndex++;
        const launchOrder = launchCount++;
        inFlight += 1;
        if (inFlight > maxConcurrentObserved) {
          maxConcurrentObserved = inFlight;
        }

        const staggerDelay =
          launchStaggerMs > 0 && launchOrder > 0
            ? Math.min(launchStaggerMs * Math.min(launchOrder, activeLimit), launchStaggerMs * 2)
            : 0;

        void (async () => {
          try {
            if (staggerDelay > 0) {
              await sleepFn(staggerDelay);
            }
            if (fatalError) {
              return;
            }
            const value = await worker(items[currentIndex], currentIndex);
            results[currentIndex] = value;
            completed += 1;
            if (options.shouldThrottle?.()) {
              triggerThrottleDown();
            }
            options.onItemComplete?.(completed, total, currentIndex, value, activeLimit);
          } catch (err) {
            const is429 = Boolean(options.isRateLimitError?.(err));
            if (is429) {
              triggerThrottleDown();
            }
            if (!fatalError) {
              fatalError = err;
            }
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
