import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadRecordingBlobsFromDb,
  saveRecordingToDb,
} from './recordingHistoryDb';
import type { StoredRecordingRecord } from '../types';

function makeRecord(id: string, createdAtMs: number, sharedBlob: Blob, sameRef = true): StoredRecordingRecord {
  return {
    id,
    userId: 'user-idb-1',
    title: `Take ${id}`,
    createdAt: '10:00 · 16/12/2026',
    createdAtMs,
    duration: '00:10',
    durationSec: 10,
    voiceMode: 'single',
    lineCount: 1,
    mode: 'seamless',
    bgmLabel: 'Không nhạc nền',
    audioBlob: sharedBlob,
    voiceOnlyBlob: sameRef ? sharedBlob : new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
    mixedPeaks: [0.5],
    voicePeaks: [0.5],
    scriptSnapshot: {
      voiceMode: 'single',
      scriptTitle: 'Test',
      contextSummary: '',
      characters: [],
      lines: [],
    },
  };
}

function installMockIndexedDb(options: { quotaFailuresRemaining: number }) {
  const storeMap = new Map<string, StoredRecordingRecord>();
  let quotaFailures = options.quotaFailuresRemaining;

  function makeReq<T>(runner: () => { ok: true; value: T } | { ok: false; error: Error }) {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    return {
      req: req as unknown as IDBRequest<T>,
      fire(tx: { oncomplete?: (() => void) | null; onerror?: (() => void) | null; error?: Error | null }) {
        queueMicrotask(() => {
          const outcome = runner();
          if (outcome.ok) {
            req.result = outcome.value;
            if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
            if (typeof tx.oncomplete === 'function') tx.oncomplete();
          } else {
            req.error = outcome.error;
            tx.error = outcome.error;
            if (typeof req.onerror === 'function') (req.onerror as () => void)();
            if (typeof tx.onerror === 'function') tx.onerror();
          }
        });
      },
    };
  }

  const fakeDb = {
    objectStoreNames: { contains: () => true },
    close() {},
    transaction(_storeName: string, _mode: IDBTransactionMode) {
      const tx: {
        oncomplete: (() => void) | null;
        onerror: (() => void) | null;
        onabort: (() => void) | null;
        error: Error | null;
        objectStore: () => unknown;
      } = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        objectStore() {
          return {
            put(value: StoredRecordingRecord) {
              const { req, fire } = makeReq<IDBValidKey>(() => {
                if (quotaFailures > 0) {
                  quotaFailures -= 1;
                  const err = new Error('Storage quota exceeded');
                  err.name = 'QuotaExceededError';
                  return { ok: false, error: err };
                }
                storeMap.set(value.id, value);
                return { ok: true, value: value.id };
              });
              fire(tx);
              return req;
            },
            get(key: string) {
              const { req, fire } = makeReq<StoredRecordingRecord | undefined>(() => ({
                ok: true,
                value: storeMap.get(key),
              }));
              fire(tx);
              return req;
            },
            getAll() {
              const { req, fire } = makeReq<StoredRecordingRecord[]>(() => ({
                ok: true,
                value: Array.from(storeMap.values()),
              }));
              fire(tx);
              return req;
            },
            delete(key: string) {
              const { req, fire } = makeReq<undefined>(() => {
                storeMap.delete(key);
                return { ok: true, value: undefined };
              });
              fire(tx);
              return req;
            },
          };
        },
      };
      return tx;
    },
  };

  const fakeIndexedDb = {
    open() {
      const openReq: Record<string, unknown> = {
        result: fakeDb,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        if (typeof openReq.onsuccess === 'function') (openReq.onsuccess as () => void)();
      });
      return openReq;
    },
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { indexedDB: fakeIndexedDb };

  return {
    storeMap,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    },
  };
}

test('saveRecordingToDb deduplicates identical voiceOnlyBlob/audioBlob and loadRecordingBlobsFromDb rehydrates both', async () => {
  const mock = installMockIndexedDb({ quotaFailuresRemaining: 0 });
  try {
    const sharedBlob = new Blob([new Uint8Array(128)], { type: 'audio/wav' });
    const rec = makeRecord('take_dedup_1', 1000, sharedBlob, true);

    const saved = await saveRecordingToDb(rec, 'user-idb-1');
    assert.equal(saved.ok, true);

    const rawStored = mock.storeMap.get('take_dedup_1');
    assert.ok(rawStored);
    assert.equal(rawStored.voiceOnlyBlob, undefined);
    assert.equal(rawStored.hasVoiceOnlyAudio, true);
    assert.equal(rawStored.voiceOnlySameAsMixed, true);

    const loaded = await loadRecordingBlobsFromDb('take_dedup_1');
    assert.equal(loaded.ok, true);
    assert.ok(loaded.data);
    assert.equal(loaded.data.audioBlob, sharedBlob);
    assert.equal(loaded.data.voiceOnlyBlob, sharedBlob);
  } finally {
    mock.restore();
  }
});

test('saveRecordingToDb recovers from QuotaExceededError by evicting oldest same-user recording and retrying', async () => {
  const mock = installMockIndexedDb({ quotaFailuresRemaining: 0 });
  try {
    const blobOld = new Blob([new Uint8Array(64)], { type: 'audio/wav' });
    const blobMid = new Blob([new Uint8Array(64)], { type: 'audio/wav' });
    mock.storeMap.set('old_1', makeRecord('old_1', 1000, blobOld, false));
    mock.storeMap.set('mid_2', makeRecord('mid_2', 2000, blobMid, false));
  } finally {
    mock.restore();
  }

  const mockQuota = installMockIndexedDb({ quotaFailuresRemaining: 1 });
  try {
    const blobOld = new Blob([new Uint8Array(64)], { type: 'audio/wav' });
    const blobMid = new Blob([new Uint8Array(64)], { type: 'audio/wav' });
    const blobNew = new Blob([new Uint8Array(64)], { type: 'audio/wav' });
    mockQuota.storeMap.set('old_1', makeRecord('old_1', 1000, blobOld, false));
    mockQuota.storeMap.set('mid_2', makeRecord('mid_2', 2000, blobMid, false));

    const res = await saveRecordingToDb(makeRecord('new_3', 3000, blobNew, true), 'user-idb-1');
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.evictedIds, ['old_1']);
    assert.equal(mockQuota.storeMap.has('old_1'), false);
    assert.equal(mockQuota.storeMap.has('mid_2'), true);
    assert.equal(mockQuota.storeMap.has('new_3'), true);
  } finally {
    mockQuota.restore();
  }
});
