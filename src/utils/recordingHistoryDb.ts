import type { RecordingScriptSnapshot, StoredRecordingRecord } from '../types';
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
 * Loads up to 10 most recent recordings from IndexedDB (sorted newest-first).
 * Automatically prunes any stray records past MAX_RECORDING_HISTORY.
 * Wrapped completely in try/catch so incognito / restricted browsers never crash.
 */
export async function loadRecordingsFromDb(): Promise<
  RecordingDbResult<StoredRecordingRecord[]>
> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: [], unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    const allRaw = await runTransaction<StoredRecordingRecord[]>(db, 'readonly', (store) =>
      store.getAll()
    );
    const validRecords = (Array.isArray(allRaw) ? allRaw : [])
      .filter(
        (item): item is StoredRecordingRecord =>
          Boolean(item && typeof item.id === 'string' && item.audioBlob instanceof Blob)
      )
      .map((item) => ({
        ...item,
        mixedPeaks: Array.isArray(item.mixedPeaks) ? item.mixedPeaks : [],
        voicePeaks: Array.isArray(item.voicePeaks) ? item.voicePeaks : [],
      }));
    const { kept, evictedIds } = enforceHistoryLimit(validRecords, MAX_RECORDING_HISTORY);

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
 * Saves a new recording Blob + metadata + scriptSnapshot into IndexedDB,
 * enforcing the strict MAX_RECORDING_HISTORY (10) cap by deleting the oldest record (#11+).
 */
export async function saveRecordingToDb(
  record: StoredRecordingRecord
): Promise<RecordingDbResult<{ evictedIds: string[] }>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: { evictedIds: [] }, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    await runTransaction(db, 'readwrite', (store) => store.put(record));

    const allRecords = await runTransaction<StoredRecordingRecord[]>(db, 'readonly', (store) =>
      store.getAll()
    );
    const { evictedIds } = enforceHistoryLimit(
      Array.isArray(allRecords) ? allRecords : [],
      MAX_RECORDING_HISTORY
    );

    if (evictedIds.length > 0) {
      await Promise.all(
        evictedIds.map((evictedId) =>
          runTransaction(db!, 'readwrite', (store) => store.delete(evictedId)).catch(() => {
            // Best-effort cleanup of oldest record
          })
        )
      );
    }

    return { ok: true, data: { evictedIds } };
  } catch (err) {
    return {
      ok: false,
      data: { evictedIds: [] },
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
 * Clears all stored recordings from IndexedDB.
 */
export async function clearAllRecordingsFromDb(): Promise<RecordingDbResult<boolean>> {
  if (!isIndexedDbSupported()) {
    return { ok: false, data: false, unavailable: true };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openRecordingDb();
    await runTransaction(db, 'readwrite', (store) => store.clear());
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

