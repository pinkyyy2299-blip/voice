/**
 * Pure adaptive concurrency pool for parallel per-line Gemini TTS synthesis.
 * - Starts with `Math.min(4, Math.max(2, readyKeyCount))` concurrent workers.
 * - Preserves exact item order in the returned array.
 * - Fires real-time progress callbacks as each item finishes.
 * - Automatically throttles active concurrency down to 1 worker if any task hits HTTP 429
 *   (rate limit) so remaining lines complete safely without storming the API.
 */

export function computeTtsConcurrency(readyKeyCount: number): number {
  const safeCount =
    Number.isFinite(readyKeyCount) && readyKeyCount > 0 ? Math.floor(readyKeyCount) : 1;
  return Math.min(4, Math.max(2, safeCount));
}

export interface AdaptiveParallelPoolOptions<R> {
  initialConcurrency: number;
  isRateLimitError?: (err: unknown) => boolean;
  shouldThrottle?: () => boolean;
  onItemComplete?: (completedCount: number, totalCount: number, index: number, result: R) => void;
  onThrottleDown?: (newConcurrency: number, reason: string) => void;
}

export interface AdaptiveParallelPoolResult<R> {
  results: R[];
  wasThrottled: boolean;
  maxConcurrentObserved: number;
}

export async function runAdaptiveParallelPool<T, R>(
  items: T[],
  worker: (item: T, index: number) => Promise<R>,
  options: AdaptiveParallelPoolOptions<R>
): Promise<AdaptiveParallelPoolResult<R>> {
  const total = items.length;
  if (total === 0) {
    return { results: [], wasThrottled: false, maxConcurrentObserved: 0 };
  }

  let activeLimit = Math.max(1, Math.min(total, Math.floor(options.initialConcurrency || 1)));
  let nextIndex = 0;
  let inFlight = 0;
  let completed = 0;
  let maxConcurrentObserved = 0;
  let wasThrottled = false;
  let fatalError: unknown = null;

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
        resolve({ results, wasThrottled, maxConcurrentObserved });
        return;
      }

      if (options.shouldThrottle?.()) {
        triggerThrottleDown();
      }

      while (!fatalError && inFlight < activeLimit && nextIndex < total) {
        const currentIndex = nextIndex++;
        inFlight += 1;
        if (inFlight > maxConcurrentObserved) {
          maxConcurrentObserved = inFlight;
        }

        void (async () => {
          try {
            const value = await worker(items[currentIndex], currentIndex);
            results[currentIndex] = value;
            completed += 1;
            if (options.shouldThrottle?.()) {
              triggerThrottleDown();
            }
            options.onItemComplete?.(completed, total, currentIndex, value);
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
