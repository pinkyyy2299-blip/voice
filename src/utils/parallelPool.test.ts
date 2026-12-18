import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTrialAwareConcurrency,
  computeTrialAwareLaunchStaggerMs,
  computeTtsConcurrency,
  computeTtsLaunchStaggerMs,
  runAdaptiveParallelPool,
  SINGLE_KEY_LAUNCH_STAGGER_MS,
  SYSTEM_TRIAL_LARGE_POOL_KEY_THRESHOLD,
  SYSTEM_TRIAL_LARGE_POOL_LAUNCH_STAGGER_MS,
  SYSTEM_TRIAL_MAX_CONCURRENCY,
  SYSTEM_TRIAL_MID_POOL_KEY_THRESHOLD,
  SYSTEM_TRIAL_MIN_LAUNCH_STAGGER_MS,
  SYSTEM_TRIAL_STAGGER_XL_KEY_THRESHOLD,
  SYSTEM_TRIAL_XL_POOL_KEY_THRESHOLD,
  SYSTEM_TRIAL_XL_POOL_LAUNCH_STAGGER_MS,
} from './parallelPool';

test('computeTtsConcurrency enforces strictly 1 sequential stream for 1 key (250ms stagger) and max 1 per distinct key up to 6', () => {
  assert.equal(computeTtsConcurrency(0), 1);
  assert.equal(computeTtsConcurrency(1), 1);
  assert.equal(computeTtsConcurrency(2), 2);
  assert.equal(computeTtsConcurrency(3), 3);
  assert.equal(computeTtsConcurrency(4), 4);
  assert.equal(computeTtsConcurrency(5), 5);
  assert.equal(computeTtsConcurrency(6), 6);
  assert.equal(computeTtsConcurrency(10), 6);
  assert.equal(SINGLE_KEY_LAUNCH_STAGGER_MS, 250);
  assert.equal(computeTtsLaunchStaggerMs(1), 250);
  assert.equal(computeTtsLaunchStaggerMs(3), 0);
});

test('computeTrialAwareConcurrency & stagger enforce 4/3/2/1 concurrency (>=40/>=20/>=10/<10) and 350/550/900ms stagger (>=30/>=10/<10)', () => {
  assert.equal(SYSTEM_TRIAL_MAX_CONCURRENCY, 4);
  assert.equal(SYSTEM_TRIAL_LARGE_POOL_KEY_THRESHOLD, 10);
  assert.equal(SYSTEM_TRIAL_MID_POOL_KEY_THRESHOLD, 20);
  assert.equal(SYSTEM_TRIAL_XL_POOL_KEY_THRESHOLD, 40);
  assert.equal(SYSTEM_TRIAL_STAGGER_XL_KEY_THRESHOLD, 30);
  assert.equal(SYSTEM_TRIAL_MIN_LAUNCH_STAGGER_MS, 900);
  assert.equal(SYSTEM_TRIAL_LARGE_POOL_LAUNCH_STAGGER_MS, 550);
  assert.equal(SYSTEM_TRIAL_XL_POOL_LAUNCH_STAGGER_MS, 350);

  // Shared trial pool concurrency tiers
  assert.equal(computeTrialAwareConcurrency(1, true), 1);
  assert.equal(computeTrialAwareConcurrency(9, true), 1);
  assert.equal(computeTrialAwareConcurrency(10, true), 2);
  assert.equal(computeTrialAwareConcurrency(19, true), 2);
  assert.equal(computeTrialAwareConcurrency(20, true), 3);
  assert.equal(computeTrialAwareConcurrency(39, true), 3);
  assert.equal(computeTrialAwareConcurrency(40, true), 4);
  assert.equal(computeTrialAwareConcurrency(69, true), 4);

  // BYOK concurrency remains unchanged
  assert.equal(computeTrialAwareConcurrency(1, false), 1);
  assert.equal(computeTrialAwareConcurrency(3, false), 3);
  assert.equal(computeTrialAwareConcurrency(6, false), 6);
  assert.equal(computeTrialAwareConcurrency(12, false), 6);

  // Shared trial pool stagger tiers
  assert.equal(computeTrialAwareLaunchStaggerMs(1, true), 900);
  assert.equal(computeTrialAwareLaunchStaggerMs(9, true, 200), 900);
  assert.equal(computeTrialAwareLaunchStaggerMs(10, true, 200), 550);
  assert.equal(computeTrialAwareLaunchStaggerMs(29, true, 200), 550);
  assert.equal(computeTrialAwareLaunchStaggerMs(30, true, 200), 350);
  assert.equal(computeTrialAwareLaunchStaggerMs(69, true, 200), 350);

  // BYOK stagger passthrough
  assert.equal(computeTrialAwareLaunchStaggerMs(10, false, 200), 200);
  assert.equal(computeTrialAwareLaunchStaggerMs(1, false), 250);
  assert.equal(computeTrialAwareLaunchStaggerMs(4, false), 0);
});

test('runAdaptiveParallelPool executes concurrently up to limit, preserves exact item order, and reports progress', async () => {
  const items = [10, 20, 30, 40, 50, 60];
  const progressEvents: Array<{ done: number; total: number }> = [];

  const outcome = await runAdaptiveParallelPool(
    items,
    async (val, idx) => {
      // Deliberately finish later indices faster to verify order preservation
      await new Promise((r) => setTimeout(r, (items.length - idx) * 8));
      return val * 2;
    },
    {
      initialConcurrency: 3,
      onItemComplete: (done, total) => {
        progressEvents.push({ done, total });
      },
    }
  );

  assert.deepEqual(outcome.results, [20, 40, 60, 80, 100, 120]);
  assert.equal(outcome.wasThrottled, false);
  assert.ok(outcome.maxConcurrentObserved >= 2 && outcome.maxConcurrentObserved <= 3);
  assert.equal(progressEvents.length, 6);
  assert.equal(progressEvents[progressEvents.length - 1].done, 6);
  assert.equal(progressEvents[progressEvents.length - 1].total, 6);
});

test('runAdaptiveParallelPool dynamically throttles concurrency to 1 when shouldThrottle signals a 429', async () => {
  let saw429 = false;
  let throttleCount = 0;
  let activeAfterThrottle = 0;
  let maxObservedAfterThrottle = 0;

  const outcome = await runAdaptiveParallelPool(
    [1, 2, 3, 4, 5, 6],
    async (item) => {
      if (saw429) {
        activeAfterThrottle += 1;
        maxObservedAfterThrottle = Math.max(maxObservedAfterThrottle, activeAfterThrottle);
      }
      await new Promise((r) => setTimeout(r, 15));
      if (item === 1) {
        saw429 = true;
      }
      if (saw429 && activeAfterThrottle > 0) {
        activeAfterThrottle -= 1;
      }
      return item * 10;
    },
    {
      initialConcurrency: 3,
      shouldThrottle: () => saw429,
      onThrottleDown: () => {
        throttleCount += 1;
      },
    }
  );

  assert.deepEqual(outcome.results, [10, 20, 30, 40, 50, 60]);
  assert.equal(outcome.wasThrottled, true);
  assert.equal(throttleCount, 1);
  assert.ok(maxObservedAfterThrottle <= 2); // In-flight batch drains then remaining run strictly at 1
});

test('runAdaptiveParallelPool steps down gently with getDynamicConcurrencyCap when many keys remain ready', async () => {
  let saw429Once = false;
  const reportedLimits: number[] = [];

  const outcome = await runAdaptiveParallelPool(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    async (item) => {
      await new Promise((r) => setTimeout(r, 8));
      if (item === 1) {
        saw429Once = true;
      }
      return item;
    },
    {
      initialConcurrency: 6,
      getDynamicConcurrencyCap: () => 30, // 30 ready keys remain in pool
      shouldThrottle: () => {
        if (saw429Once) {
          saw429Once = false;
          return true;
        }
        return false;
      },
      onItemComplete: (_done, _total, _idx, _res, activeConcurrency) => {
        reportedLimits.push(activeConcurrency);
      },
    }
  );

  assert.equal(outcome.results.length, 12);
  assert.equal(outcome.wasThrottled, true);
  // Steps down gently from 6 -> 5 instead of slamming to 1 when 30 keys remain ready
  assert.ok(reportedLimits.includes(5));
  assert.equal(reportedLimits.includes(1), false);
});

test('runAdaptiveParallelPool aborts immediately on external AbortSignal and notifies in-flight workers', async () => {
  const controller = new AbortController();
  let abortedWorkers = 0;

  const start = Date.now();
  const abortTimer = setTimeout(() => controller.abort(), 20);
  try {
    await assert.rejects(
      () =>
        runAdaptiveParallelPool(
          [1, 2, 3, 4],
          async (_item, _idx, workerSignal) =>
            await new Promise<number>((resolve, reject) => {
              const onAbort = () => {
                abortedWorkers += 1;
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              };
              if (workerSignal.aborted) {
                onAbort();
                return;
              }
              workerSignal.addEventListener('abort', onAbort, { once: true });
              const timer = setTimeout(() => {
                workerSignal.removeEventListener('abort', onAbort);
                resolve(1);
              }, 5000);
              workerSignal.addEventListener('abort', () => clearTimeout(timer), { once: true });
            }),
          {
            initialConcurrency: 3,
            signal: controller.signal,
          }
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
  } finally {
    clearTimeout(abortTimer);
  }
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 500, `Expected fast abort (<500ms), got ${elapsed}ms`);
  assert.ok(abortedWorkers >= 1, `Expected at least 1 in-flight worker to receive abort signal`);
});
