import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_BATCH_QUEUE_FILES,
  canUseBatchQueueAccess,
  enqueueBatchFiles,
  executeBatchQueue,
  requeueFailedBatchItems,
  summarizeBatchQueue,
  type BatchQueueItem,
} from './batchQueue.ts';

function makeMockFile(name: string, size = 1024, type = 'video/mp4', lastModified = 1000): File {
  const bytes = new Uint8Array(Math.min(size, 16));
  const f = new File([bytes], name, { type, lastModified });
  Object.defineProperty(f, 'size', { value: size });
  return f;
}

describe('batchQueue', () => {
  it('gates Batch Queue strictly to active Pro / Agency / Admin and locks expired Free accounts', () => {
    assert.equal(
      canUseBatchQueueAccess({ isAdmin: true, isLocked: false, isExpired: false, isPaidActive: true }).allowed,
      true
    );
    assert.equal(
      canUseBatchQueueAccess({ isAdmin: false, isLocked: false, isExpired: false, isPaidActive: true }).allowed,
      true
    );

    const freeExpired = canUseBatchQueueAccess({
      isAdmin: false,
      isLocked: false,
      isExpired: true,
      isPaidActive: false,
    });
    assert.equal(freeExpired.allowed, false);
    assert.match(freeExpired.reason || '', /hết hạn/i);

    const freeActive = canUseBatchQueueAccess({
      isAdmin: false,
      isLocked: false,
      isExpired: false,
      isPaidActive: false,
    });
    assert.equal(freeActive.allowed, false);
    assert.match(freeActive.reason || '', /Pro \/ Agency/);

    const locked = canUseBatchQueueAccess({
      isAdmin: false,
      isLocked: true,
      isExpired: false,
      isPaidActive: false,
    });
    assert.equal(locked.allowed, false);
  });

  it('enforces 10-file batch limit, deduplicates, and reports invalid files', () => {
    const files = Array.from({ length: 12 }, (_, idx) =>
      makeMockFile(`clip-${idx + 1}.mp4`, 2048 + idx, 'video/mp4', 1000 + idx)
    );
    files.unshift(makeMockFile('notes.txt', 500, 'text/plain', 500));

    const result = enqueueBatchFiles([], files, {
      validateFile: (f) =>
        f.name.endsWith('.mp4') ? { ok: true } : { ok: false, error: 'Chỉ hỗ trợ video/audio' },
    });

    assert.equal(result.items.length, MAX_BATCH_QUEUE_FILES);
    assert.equal(result.addedCount, 10);
    assert.equal(result.skippedInvalid.length, 1);
    assert.equal(result.skippedOverflow, 2);

    // Adding a duplicate file should be skipped cleanly
    const dupRes = enqueueBatchFiles(result.items.slice(0, 3), [result.items[0].file]);
    assert.equal(dupRes.addedCount, 0);
    assert.equal(dupRes.skippedDuplicates, 1);
  });

  it('continues processing remaining videos even when 1 video fails', async () => {
    const f1 = makeMockFile('video-1.mp4', 1000, 'video/mp4', 1);
    const f2 = makeMockFile('video-2.mp4', 2000, 'video/mp4', 2);
    const f3 = makeMockFile('video-3.mp4', 3000, 'video/mp4', 3);

    let items: BatchQueueItem[] = enqueueBatchFiles([], [f1, f2, f3], {
      createId: (idx) => `item-${idx + 1}`,
    }).items;

    const stageTransitions: Record<string, string[]> = {};

    const summary = await executeBatchQueue({
      getItems: () => items,
      updateItem: (id, patch) => {
        items = items.map((it) => (it.id === id ? { ...it, ...patch } : it));
      },
      processItem: async (item, setStage) => {
        stageTransitions[item.id] = [];
        setStage('analyzing');
        stageTransitions[item.id].push('analyzing');
        if (item.fileName === 'video-2.mp4') {
          throw new Error('Lỗi tách âm thanh video-2');
        }
        setStage('dubbing');
        stageTransitions[item.id].push('dubbing');
        setStage('exporting');
        stageTransitions[item.id].push('exporting');
        return {
          ok: true,
          outputFileName: `${item.fileName}-khmer.mp4`,
          savedToFolder: true,
        };
      },
      isPaused: () => false,
      isCanceled: () => false,
      waitWhilePaused: async () => {},
    });

    assert.equal(summary.processed, 3);
    assert.equal(summary.succeeded, 2);
    assert.equal(summary.failed, 1);
    assert.equal(summary.canceled, false);

    assert.equal(items[0].status, 'done');
    assert.equal(items[0].outputFileName, 'video-1.mp4-khmer.mp4');
    assert.equal(items[1].status, 'error');
    assert.match(items[1].errorMessage || '', /Lỗi tách âm thanh video-2/);
    assert.equal(items[2].status, 'done');
    assert.deepEqual(stageTransitions['item-1'], ['analyzing', 'dubbing', 'exporting']);

    const counts = summarizeBatchQueue(items);
    assert.equal(counts.done, 2);
    assert.equal(counts.error, 1);
    assert.equal(counts.completed, 3);
  });

  it('supports pause/resume and cancel cleanly without processing canceled items', async () => {
    const f1 = makeMockFile('a.mp4', 1000, 'video/mp4', 1);
    const f2 = makeMockFile('b.mp4', 2000, 'video/mp4', 2);
    const f3 = makeMockFile('c.mp4', 3000, 'video/mp4', 3);

    let items: BatchQueueItem[] = enqueueBatchFiles([], [f1, f2, f3], {
      createId: (idx) => `q-${idx + 1}`,
    }).items;

    let paused = false;
    let canceled = false;
    let resumeResolve: () => void = () => {};
    const executedFiles: string[] = [];

    const runPromise = executeBatchQueue({
      getItems: () => items,
      updateItem: (id, patch) => {
        items = items.map((it) => (it.id === id ? { ...it, ...patch } : it));
      },
      processItem: async (item, setStage) => {
        executedFiles.push(item.fileName);
        setStage('analyzing');
        if (item.fileName === 'a.mp4') {
          paused = true;
        }
        return { ok: true, outputFileName: `${item.fileName}.mp4` };
      },
      isPaused: () => paused,
      isCanceled: () => canceled,
      waitWhilePaused: () =>
        new Promise<void>((resolve) => {
          resumeResolve = resolve;
        }),
    });

    // Wait briefly until item 1 finishes and loop pauses before item 2
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(executedFiles, ['a.mp4']);
    assert.equal(items[0].status, 'done');
    assert.equal(items[1].status, 'queued');

    // Cancel while paused and wake waiter
    canceled = true;
    paused = false;
    resumeResolve();

    const result = await runPromise;
    assert.equal(result.canceled, true);
    assert.equal(result.succeeded, 1);
    assert.equal(items[1].status, 'canceled');
    assert.equal(items[2].status, 'canceled');
    assert.deepEqual(executedFiles, ['a.mp4']);
  });
});

it('pauses on a provider quota failure, leaving all unfinished files queued and resumable', async () => {
  let items = enqueueBatchFiles([], [makeMockFile('a.mp4'), makeMockFile('b.mp4')]).items;
  let calls = 0;
  const callbacks = {
    getItems: () => items,
    updateItem: (id: string, patch: Partial<BatchQueueItem>) => {
      items = items.map((item) => item.id === id ? {...item, ...patch} : item);
    },
    isPaused: () => false,
    isCanceled: () => false,
    waitWhilePaused: async () => {},
  };
  const first = await executeBatchQueue({
    ...callbacks,
    processItem: async (_item, stage) => {
      calls++;
      stage('analyzing');
      return {ok: false, pauseReason: 'Quota = 0'};
    },
  });
  assert.equal(calls, 1);
  assert.equal(first.failed, 0);
  assert.equal(first.pauseReason, 'Quota = 0');
  assert.deepEqual(items.map(item => item.status), ['queued', 'queued']);
  const resumed = await executeBatchQueue({
    ...callbacks,
    processItem: async (_item, stage) => {
      stage('analyzing');
      return {ok: true, outputFileName: 'result.mp4'};
    },
  });
  assert.equal(resumed.succeeded, 2);
  assert.equal(resumed.pauseReason, undefined);
});

it('requeueFailedBatchItems resets error and canceled items to queued while keeping done items intact', () => {
  const base = enqueueBatchFiles([], [
    makeMockFile('done.mp4', 1000, 'video/mp4', 1),
    makeMockFile('err.mp4', 2000, 'video/mp4', 2),
    makeMockFile('cancel.mp4', 3000, 'video/mp4', 3),
    makeMockFile('wait.mp4', 4000, 'video/mp4', 4),
  ]).items;
  base[0] = { ...base[0], status: 'done', outputFileName: 'done-km.mp4', elapsedMs: 1200 };
  base[1] = { ...base[1], status: 'error', errorMessage: '429', elapsedMs: 800 };
  base[2] = { ...base[2], status: 'canceled', elapsedMs: 500 };

  const res = requeueFailedBatchItems(base);
  assert.equal(res.requeuedCount, 2);
  assert.equal(res.items[0].status, 'done');
  assert.equal(res.items[0].outputFileName, 'done-km.mp4');
  assert.equal(res.items[1].status, 'queued');
  assert.equal(res.items[1].errorMessage, undefined);
  assert.equal(res.items[2].status, 'queued');
  assert.equal(res.items[3].status, 'queued');
});
