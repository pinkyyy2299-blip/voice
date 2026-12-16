import type {
  RecordingHistoryItem,
  RecordingScriptSnapshot,
  StoredRecordingRecord,
} from '../types';
import type { FileSystemDirectoryHandleLike } from './autoSaveFolder';
import {
  enforceHistoryLimit,
  MAX_RECORDING_HISTORY,
} from './recordingHistoryHelpers';

const DB_NAME = 'khmer_ai_voice_studio_db';
const DB_VERSION = 2;
const STORE_NAME = 'recordings';
const SETTINGS_STORE_NAME = 'settings';
const AUTO_SAVE_DIR_KEY = 'auto_save_dir_handle';

interface StoredFolderRecord {
  key: string;
  handle: FileSystemDirectoryHandleLike;
  folderName: string;
  savedAtMs: number;
}

export interface RecordingDbResult<T> {
  ok: boolean;
  data: T;
  unavailable?: boolean;
  error?: string;
}

function isIndexedDbSupported(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

function openRecordingDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isIndexedDbSupported()) {
      reject(new Error('IndexedDB không khả dụng trên trình duyệt này.'));
      return;
    }
    try {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('createdAtMs', 'createdAtMs', { unique: false });
        }
        if (!db.objectStoreNames.contains(SETTINGS_STORE_NAME)) {
          db.createObjectStore(SETTINGS_STORE_NAME, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error('Không thể mở cơ sở dữ liệu IndexedDB.'));
    } catch (err) {
      reject(err);
    }
  });
}

function runStoreTransaction<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  executor: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = executor(store);
      let resultValue: T;
      req.onsuccess = () => {
        resultValue = req.result;
      };
      req.onerror = () => {
        reject(req.error ?? new Error('Lỗi thao tác IndexedDB.'));
      };
      tx.oncomplete = () => resolve(resultValue);
      tx.onerror = () => reject(tx.error ?? new Error('Giao dịch IndexedDB thất bại.'));
      tx.onabort = () => reject(tx.error ?? new Error('Giao dịch IndexedDB bị hủy.'));
    } catch (err) {
      reject(err);
    }
  });
}

function runTransaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  executor: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return runStoreTransaction(db, STORE_NAME, mode, executor);
}

/**
 * Loads up to 10 most recent recordings for a specific userId from IndexedDB (sorted newest-first).
 * Backward-compatibility: legacy recordings missing `userId` are seamlessly claimed for the first
 * logged-in account (persisted back with `userId`) so existing data is never lost or broken.
 * Enforces MAX_RECORDING_HISTORY (10) strictly within the active account's recordings.
 */
export async function loadRecordingsFromDb(
  userId?: string
): Promise<RecordingDbResult<StoredRecordingRecord[]>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: [], unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    const allRaw = await runTransaction<StoredRecordingRecord[]>(db, 'readonly', (store) =>
      store.getAll()
    );
    const allValid = (Array.isArray(allRaw) ? allRaw : [])
      .filter(
        (item): item is StoredRecordingRecord =>
          Boolean(item && typeof item.id === 'string' && item.audioBlob instanceof Blob)
      )
      .map((item) => ({
        ...item,
        mixedPeaks: Array.isArray(item.mixedPeaks) ? item.mixedPeaks : [],
        voicePeaks: Array.isArray(item.voicePeaks) ? item.voicePeaks : [],
      }));

    let scopedRecords: StoredRecordingRecord[];
    if (userId && userId.trim()) {
      const legacyToClaim: StoredRecordingRecord[] = [];
      scopedRecords = [];
      for (const rec of allValid) {
        if (!rec.userId) {
          const claimed: StoredRecordingRecord = { ...rec, userId };
          legacyToClaim.push(claimed);
          scopedRecords.push(claimed);
        } else if (rec.userId === userId) {
          scopedRecords.push(rec);
        }
      }
      // Persist claimed legacy records with userId so subsequent accounts never inherit them
      if (legacyToClaim.length > 0) {
        await Promise.all(
          legacyToClaim.map((claimed) =>
            runTransaction(db!, 'readwrite', (store) => store.put(claimed)).catch(() => {
              // Best-effort legacy claim
            })
          )
        );
      }
    } else {
      scopedRecords = allValid;
    }

    const { kept, evictedIds } = enforceHistoryLimit(scopedRecords, MAX_RECORDING_HISTORY);

    if (evictedIds.length > 0) {
      await Promise.all(
        evictedIds.map((evictedId) =>
          runTransaction(db!, 'readwrite', (store) => store.delete(evictedId)).catch(() => {
            // Best-effort prune
          })
        )
      );
    }

    return { ok: true, data: kept };
  } catch (err) {
    return {
      ok: false,
      data: [],
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

/**
 * Strips heavy audioBlob/voiceOnlyBlob references from a StoredRecordingRecord
 * so React state keeps only lightweight metadata + waveform peaks in RAM.
 */
export function stripRecordingBlobs(
  record: StoredRecordingRecord | (RecordingHistoryItem & { audioBlob?: Blob; voiceOnlyBlob?: Blob })
): RecordingHistoryItem {
  const { audioBlob: _audioBlob, voiceOnlyBlob, ...rest } = record as StoredRecordingRecord;
  return {
    ...rest,
    hasVoiceOnlyAudio: Boolean(voiceOnlyBlob || record.hasVoiceOnlyAudio),
  };
}

/**
 * Loads up to 10 most recent recording metadata entries (WITHOUT retaining audio Blobs in RAM).
 * Blobs remain stored on disk in IndexedDB and are fetched on-demand via `loadRecordingBlobsFromDb`.
 */
export async function loadRecordingHistoryMetaFromDb(
  userId?: string
): Promise<RecordingDbResult<RecordingHistoryItem[]>> {
  const res = await loadRecordingsFromDb(userId);
  if (!res.ok) {
    return {
      ok: false,
      data: [],
      unavailable: res.unavailable,
      error: res.error,
    };
  }
  return {
    ok: true,
    data: res.data.map(stripRecordingBlobs),
  };
}

/**
 * Fetches audioBlob & optional voiceOnlyBlob on-demand for a single recording ID from IndexedDB.
 */
export async function loadRecordingBlobsFromDb(
  id: string
): Promise<RecordingDbResult<{ audioBlob: Blob; voiceOnlyBlob?: Blob } | null>> {
  if (!id || !isIndexedDbSupported()) {
    return { ok: false, data: null, unavailable: !isIndexedDbSupported() };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    const record = await runTransaction<StoredRecordingRecord | undefined>(
      db,
      'readonly',
      (store) => store.get(id)
    );
    if (!record || !(record.audioBlob instanceof Blob)) {
      return { ok: true, data: null };
    }
    const hydratedVoiceOnlyBlob =
      record.voiceOnlySameAsMixed === true
        ? record.audioBlob
        : record.voiceOnlyBlob instanceof Blob
          ? record.voiceOnlyBlob
          : undefined;
    return {
      ok: true,
      data: {
        audioBlob: record.audioBlob,
        voiceOnlyBlob: hydratedVoiceOnlyBlob,
      },
    };
  } catch (err) {
    return {
      ok: false,
      data: null,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return true;
  }
  if (e.code === 22 || e.code === 1014) {
    return true;
  }
  if (typeof e.message === 'string' && /QuotaExceededError|quota/i.test(e.message)) {
    return true;
  }
  return false;
}

/**
 * Saves a new recording Blob + metadata + scriptSnapshot into IndexedDB scoped to `userId`,
 * enforcing the strict MAX_RECORDING_HISTORY (10) cap within that user's recordings.
 */
export async function saveRecordingToDb(
  record: StoredRecordingRecord,
  userId?: string
): Promise<RecordingDbResult<{ evictedIds: string[] }>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: { evictedIds: [] }, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  const quotaEvictedIds: string[] = [];
  try {
    db = await openRecordingDb();
    const effectiveUserId = userId || record.userId;
    const isSameVoiceAsMixed = Boolean(
      record.voiceOnlyBlob && record.voiceOnlyBlob === record.audioBlob
    );
    const scopedRecord: StoredRecordingRecord = {
      ...record,
      ...(effectiveUserId ? { userId: effectiveUserId } : {}),
      ...(isSameVoiceAsMixed
        ? {
            voiceOnlyBlob: undefined,
            hasVoiceOnlyAudio: true,
            voiceOnlySameAsMixed: true,
          }
        : {}),
    };

    const MAX_QUOTA_RETRIES = 2;
    let saved = false;
    for (let attempt = 0; attempt <= MAX_QUOTA_RETRIES; attempt++) {
      try {
        await runTransaction(db, 'readwrite', (store) => store.put(scopedRecord));
        saved = true;
        break;
      } catch (putErr) {
        if (!isQuotaExceededError(putErr) || attempt >= MAX_QUOTA_RETRIES) {
          throw putErr;
        }
        const existingAll = await runTransaction<StoredRecordingRecord[]>(db, 'readonly', (store) =>
          store.getAll()
        );
        const oldestCandidate = (Array.isArray(existingAll) ? existingAll : [])
          .filter(
            (item) =>
              item &&
              typeof item.id === 'string' &&
              item.id !== scopedRecord.id &&
              (effectiveUserId ? item.userId === effectiveUserId : true)
          )
          .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0))[0];

        if (!oldestCandidate) {
          throw putErr;
        }
        await runTransaction(db, 'readwrite', (store) => store.delete(oldestCandidate.id));
        quotaEvictedIds.push(oldestCandidate.id);
      }
    }

    if (!saved) {
      return { ok: false, data: { evictedIds: quotaEvictedIds }, unavailable: true };
    }

    const allRecords = await runTransaction<StoredRecordingRecord[]>(db, 'readonly', (store) =>
      store.getAll()
    );
    const sameUserRecords = (Array.isArray(allRecords) ? allRecords : []).filter((item) =>
      effectiveUserId ? item.userId === effectiveUserId : true
    );
    const { evictedIds } = enforceHistoryLimit(sameUserRecords, MAX_RECORDING_HISTORY);

    if (evictedIds.length > 0) {
      await Promise.all(
        evictedIds.map((evictedId) =>
          runTransaction(db!, 'readwrite', (store) => store.delete(evictedId)).catch(() => {
            // Best-effort cleanup of oldest record for this account
          })
        )
      );
    }

    const allEvictedIds = Array.from(new Set([...quotaEvictedIds, ...evictedIds]));
    return { ok: true, data: { evictedIds: allEvictedIds } };
  } catch (err) {
    return {
      ok: false,
      data: { evictedIds: quotaEvictedIds },
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

/**
 * Updates the custom title of an existing recording in IndexedDB.
 */
export async function renameRecordingInDb(
  id: string,
  nextTitle: string
): Promise<RecordingDbResult<boolean>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: false, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    const existing = await runTransaction<StoredRecordingRecord | undefined>(
      db,
      'readonly',
      (store) => store.get(id)
    );
    if (!existing) {
      return { ok: false, data: false };
    }
    const updated: StoredRecordingRecord = {
      ...existing,
      title: nextTitle,
    };
    await runTransaction(db, 'readwrite', (store) => store.put(updated));
    return { ok: true, data: true };
  } catch (err) {
    return {
      ok: false,
      data: false,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

/**
 * Syncs live edits of character profiles / script snapshot into an existing IndexedDB recording.
 */
export async function updateRecordingScriptSnapshotInDb(
  id: string,
  scriptSnapshot: RecordingScriptSnapshot
): Promise<RecordingDbResult<boolean>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: false, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    const existing = await runTransaction<StoredRecordingRecord | undefined>(
      db,
      'readonly',
      (store) => store.get(id)
    );
    if (!existing) {
      return { ok: false, data: false };
    }
    const updated: StoredRecordingRecord = {
      ...existing,
      scriptSnapshot,
    };
    await runTransaction(db, 'readwrite', (store) => store.put(updated));
    return { ok: true, data: true };
  } catch (err) {
    return {
      ok: false,
      data: false,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

/**
 * Deletes a single recording by ID from IndexedDB.
 */
export async function deleteRecordingFromDb(
  id: string
): Promise<RecordingDbResult<boolean>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: false, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    await runTransaction(db, 'readwrite', (store) => store.delete(id));
    return { ok: true, data: true };
  } catch (err) {
    return {
      ok: false,
      data: false,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

/**
 * Clears stored recordings from IndexedDB strictly for the specified userId
 * (or all recordings if userId is omitted).
 */
export async function clearAllRecordingsFromDb(
  userId?: string
): Promise<RecordingDbResult<boolean>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: false, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    if (userId && userId.trim()) {
      const all = await runTransaction<StoredRecordingRecord[]>(db, 'readonly', (store) =>
        store.getAll()
      );
      const ownedIds = (Array.isArray(all) ? all : [])
        .filter((item) => item.userId === userId)
        .map((item) => item.id);
      await Promise.all(
        ownedIds.map((id) =>
          runTransaction(db!, 'readwrite', (store) => store.delete(id)).catch(() => {
            // Best-effort per-record delete
          })
        )
      );
    } else {
      await runTransaction(db, 'readwrite', (store) => store.clear());
    }
    return { ok: true, data: true };
  } catch (err) {
    return {
      ok: false,
      data: false,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

/**
 * Persists the user's chosen FileSystemDirectoryHandle into IndexedDB (same DB as recording history)
 * so the folder name & handle survive page reloads (F5).
 */
export async function saveAutoSaveFolderHandle(
  handle: FileSystemDirectoryHandleLike
): Promise<RecordingDbResult<boolean>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: false, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    const record: StoredFolderRecord = {
      key: AUTO_SAVE_DIR_KEY,
      handle,
      folderName: handle.name || 'Thư mục đã chọn',
      savedAtMs: Date.now(),
    };
    await runStoreTransaction(db, SETTINGS_STORE_NAME, 'readwrite', (store) =>
      store.put(record)
    );
    return { ok: true, data: true };
  } catch (err) {
    return {
      ok: false,
      data: false,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

/**
 * Loads the persisted FileSystemDirectoryHandle from IndexedDB if previously configured.
 */
export async function loadAutoSaveFolderHandle(): Promise<
  RecordingDbResult<{
    handle: FileSystemDirectoryHandleLike;
    folderName: string;
  } | null>
> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: null, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    const row = await runStoreTransaction<StoredFolderRecord | undefined>(
      db,
      SETTINGS_STORE_NAME,
      'readonly',
      (store) => store.get(AUTO_SAVE_DIR_KEY)
    );
    if (!row || !row.handle || typeof row.handle.name !== 'string') {
      return { ok: true, data: null };
    }
    return {
      ok: true,
      data: {
        handle: row.handle,
        folderName: row.folderName || row.handle.name,
      },
    };
  } catch (err) {
    return {
      ok: false,
      data: null,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

/**
 * Removes the stored Auto-Save FileSystemDirectoryHandle from IndexedDB.
 */
export async function clearAutoSaveFolderHandle(): Promise<RecordingDbResult<boolean>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: false, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    await runStoreTransaction(db, SETTINGS_STORE_NAME, 'readwrite', (store) =>
      store.delete(AUTO_SAVE_DIR_KEY)
    );
    return { ok: true, data: true };
  } catch (err) {
    return {
      ok: false,
      data: false,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

