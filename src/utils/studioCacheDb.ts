import type { MediaAnalysisApiResponse } from '../types';

const DB_NAME = 'khmer_studio_perf_cache_v1';
const DB_VERSION = 1;
const ANALYSIS_STORE = 'analysis_cache';
const TTS_AUDIO_STORE = 'tts_audio_cache';

export const MAX_ANALYSIS_CACHE_ENTRIES = 60;
export const MAX_TTS_IDB_CACHE_ENTRIES = 300;

export interface CachedAnalysisRecord {
  key: string;
  response: MediaAnalysisApiResponse;
  createdAtMs: number;
  lastUsedAtMs: number;
}

export interface CachedTtsAudioRecord {
  key: string;
  audioBufferBytes: ArrayBuffer;
  sampleRate: number;
  modelUsed: string;
  lastUsedAtMs: number;
}

// In-memory mirrors for non-IndexedDB environments (Node tests / private mode fallback)
const memoryAnalysisCache = new Map<string, CachedAnalysisRecord>();
const memoryTtsCache = new Map<string, CachedTtsAudioRecord>();
const TTS_PRUNE_BATCH_INTERVAL = 20;
let ttsWriteCount = 0;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

let openDbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  if (openDbPromise) return openDbPromise;

  openDbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(ANALYSIS_STORE)) {
          const store = db.createObjectStore(ANALYSIS_STORE, { keyPath: 'key' });
          store.createIndex('lastUsedAtMs', 'lastUsedAtMs', { unique: false });
        }
        if (!db.objectStoreNames.contains(TTS_AUDIO_STORE)) {
          const store = db.createObjectStore(TTS_AUDIO_STORE, { keyPath: 'key' });
          store.createIndex('lastUsedAtMs', 'lastUsedAtMs', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        openDbPromise = null;
        resolve(null);
      };
    } catch {
      openDbPromise = null;
      resolve(null);
    }
  });

  return openDbPromise;
}

/**
 * Computes a deterministic SHA-256 hex digest using Web Crypto (with fast non-crypto fallback if unavailable).
 */
export async function computeSha256Hex(input: Uint8Array | ArrayBuffer | string): Promise<string> {
  let bytes: Uint8Array;
  if (typeof input === 'string') {
    bytes = new TextEncoder().encode(input);
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else {
    bytes = input;
  }

  try {
    const subtle = globalThis.crypto?.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await subtle.digest('SHA-256', copy.buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch {
    // Fallback below
  }

  // Deterministic 64-bit FNV fallback if subtle crypto is unavailable in a restricted context
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  const step = Math.max(1, Math.floor(bytes.byteLength / 65536));
  for (let i = 0; i < bytes.byteLength; i += step) {
    const v = bytes[i];
    h1 ^= v;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= v + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `fb_${bytes.byteLength.toString(16)}_${h1.toString(16)}_${h2.toString(16)}`;
}

export const ANALYSIS_PROMPT_VERSION = 'v5';
export const ANALYSIS_CACHE_FLOW_ID = 'unified_v1';
export type TranslationQualityMode = 'fast' | 'pro';

/**
 * Computes the Step 1 IndexedDB cache key: SHA-256 of the audio/media payload + prompt version + unified flow + context.
 */
export async function buildAnalysisCacheKey(
  payloadBytes: Uint8Array | ArrayBuffer | Blob,
  meta: {
    context: string;
    forcedSpeakerMode?: string;
    analysisModel?: string;
    promptVersion?: string;
    glossaryFingerprint?: string;
    translationQuality?: TranslationQualityMode;
  }
): Promise<string> {
  const rawBytes =
    payloadBytes instanceof Blob
      ? new Uint8Array(await payloadBytes.arrayBuffer())
      : payloadBytes instanceof ArrayBuffer
        ? new Uint8Array(payloadBytes)
        : payloadBytes;

  const contentHash = await computeSha256Hex(rawBytes);
  const baseMetaSuffix = `${meta.promptVersion || ANALYSIS_PROMPT_VERSION}|${ANALYSIS_CACHE_FLOW_ID}|${meta.context}|${meta.forcedSpeakerMode || 'auto'}|${meta.analysisModel || 'auto'}`;
  const trimmedGlossary =
    typeof meta.glossaryFingerprint === 'string' ? meta.glossaryFingerprint.trim() : '';
  const withGlossary = trimmedGlossary
    ? `${baseMetaSuffix}|glossary=${trimmedGlossary}`
    : baseMetaSuffix;
  const metaSuffix =
    meta.translationQuality === 'pro' ? `${withGlossary}|quality=pro` : withGlossary;
  const metaHash = await computeSha256Hex(metaSuffix);
  return `an_${contentHash}_${metaHash.slice(0, 12)}`;
}

function enforceMemoryLru<T>(map: Map<string, T>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

async function pruneStoreLru(
  db: IDBDatabase,
  storeName: string,
  maxEntries: number
): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const countReq = store.count();
      countReq.onsuccess = () => {
        const total = countReq.result || 0;
        const toDelete = total - maxEntries;
        if (toDelete <= 0) {
          resolve();
          return;
        }
        const index = store.index('lastUsedAtMs');
        let deleted = 0;
        const cursorReq = index.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor && deleted < toDelete) {
            cursor.delete();
            deleted += 1;
            cursor.continue();
          }
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

// =============================================================================
// Step 1 Analysis Cache (IndexedDB + RAM mirror)
// =============================================================================

export async function getCachedAnalysisFromDb(
  cacheKey: string
): Promise<MediaAnalysisApiResponse | null> {
  if (!cacheKey) return null;

  const mem = memoryAnalysisCache.get(cacheKey);
  if (mem) {
    mem.lastUsedAtMs = Date.now();
    memoryAnalysisCache.delete(cacheKey);
    memoryAnalysisCache.set(cacheKey, mem);
    return mem.response;
  }

  const db = await openCacheDb();
  if (!db) return null;

  return new Promise<MediaAnalysisApiResponse | null>((resolve) => {
    try {
      const tx = db.transaction(ANALYSIS_STORE, 'readwrite');
      const store = tx.objectStore(ANALYSIS_STORE);
      const req = store.get(cacheKey);
      req.onsuccess = () => {
        const rec = req.result as CachedAnalysisRecord | undefined;
        if (!rec || !rec.response) {
          resolve(null);
          return;
        }
        const updated: CachedAnalysisRecord = {
          ...rec,
          lastUsedAtMs: Date.now(),
        };
        try {
          store.put(updated);
        } catch {
          // Ignore touch failure
        }
        memoryAnalysisCache.set(cacheKey, updated);
        enforceMemoryLru(memoryAnalysisCache, MAX_ANALYSIS_CACHE_ENTRIES);
        resolve(rec.response);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveCachedAnalysisToDb(
  cacheKey: string,
  response: MediaAnalysisApiResponse
): Promise<void> {
  if (!cacheKey || !response) return;
  const now = Date.now();
  const record: CachedAnalysisRecord = {
    key: cacheKey,
    response,
    createdAtMs: now,
    lastUsedAtMs: now,
  };

  memoryAnalysisCache.delete(cacheKey);
  memoryAnalysisCache.set(cacheKey, record);
  enforceMemoryLru(memoryAnalysisCache, MAX_ANALYSIS_CACHE_ENTRIES);

  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(ANALYSIS_STORE, 'readwrite');
      tx.objectStore(ANALYSIS_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });

  await pruneStoreLru(db, ANALYSIS_STORE, MAX_ANALYSIS_CACHE_ENTRIES);
}

// =============================================================================
// Step 2 TTS Audio Segment Cache (IndexedDB LRU 300 segments + RAM mirror)
// =============================================================================

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const clean = (base64 || '').replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes.buffer;
  }
  const buf = Buffer.from(clean, 'base64');
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out.buffer;
}

export async function getCachedTtsAudioFromDb(
  cacheKey: string
): Promise<CachedTtsAudioRecord | null> {
  if (!cacheKey) return null;

  const mem = memoryTtsCache.get(cacheKey);
  if (mem) {
    mem.lastUsedAtMs = Date.now();
    memoryTtsCache.delete(cacheKey);
    memoryTtsCache.set(cacheKey, mem);
    return mem;
  }

  const db = await openCacheDb();
  if (!db) return null;

  return new Promise<CachedTtsAudioRecord | null>((resolve) => {
    try {
      const tx = db.transaction(TTS_AUDIO_STORE, 'readwrite');
      const store = tx.objectStore(TTS_AUDIO_STORE);
      const req = store.get(cacheKey);
      req.onsuccess = () => {
        const rec = req.result as CachedTtsAudioRecord | undefined;
        if (!rec || !(rec.audioBufferBytes instanceof ArrayBuffer) || rec.audioBufferBytes.byteLength === 0) {
          resolve(null);
          return;
        }
        const updated: CachedTtsAudioRecord = {
          ...rec,
          lastUsedAtMs: Date.now(),
        };
        try {
          store.put(updated);
        } catch {
          // Ignore touch error
        }
        memoryTtsCache.set(cacheKey, updated);
        enforceMemoryLru(memoryTtsCache, MAX_TTS_IDB_CACHE_ENTRIES);
        resolve(updated);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveCachedTtsAudioToDb(
  cacheKey: string,
  audioBufferBytes: ArrayBuffer,
  sampleRate: number,
  modelUsed: string
): Promise<void> {
  if (!cacheKey || !audioBufferBytes || audioBufferBytes.byteLength === 0) return;

  // Clone into standalone ArrayBuffer so detached transfers can never corrupt the cache
  const cloned = audioBufferBytes.slice(0);
  const record: CachedTtsAudioRecord = {
    key: cacheKey,
    audioBufferBytes: cloned,
    sampleRate: sampleRate || 24000,
    modelUsed: modelUsed || 'gemini-2.5-pro-preview-tts',
    lastUsedAtMs: Date.now(),
  };

  memoryTtsCache.delete(cacheKey);
  memoryTtsCache.set(cacheKey, record);
  enforceMemoryLru(memoryTtsCache, MAX_TTS_IDB_CACHE_ENTRIES);

  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(TTS_AUDIO_STORE, 'readwrite');
      tx.objectStore(TTS_AUDIO_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });

  ttsWriteCount += 1;
  if (
    ttsWriteCount % TTS_PRUNE_BATCH_INTERVAL === 0 ||
    memoryTtsCache.size >= MAX_TTS_IDB_CACHE_ENTRIES
  ) {
    await pruneStoreLru(db, TTS_AUDIO_STORE, MAX_TTS_IDB_CACHE_ENTRIES);
  }
}

export interface StudioCacheStats {
  analysisCount: number;
  ttsAudioCount: number;
  totalBytes: number;
}

function estimateJsonByteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return 1024;
  }
}

export async function getStudioCacheStats(): Promise<StudioCacheStats> {
  const db = await openCacheDb();
  if (!db) {
    let totalBytes = 0;
    for (const rec of memoryAnalysisCache.values()) {
      totalBytes += estimateJsonByteLength(rec.response);
    }
    for (const rec of memoryTtsCache.values()) {
      totalBytes += rec.audioBufferBytes?.byteLength ?? 0;
    }
    return {
      analysisCount: memoryAnalysisCache.size,
      ttsAudioCount: memoryTtsCache.size,
      totalBytes,
    };
  }

  return new Promise<StudioCacheStats>((resolve) => {
    try {
      const tx = db.transaction([ANALYSIS_STORE, TTS_AUDIO_STORE], 'readonly');
      let analysisCount = 0;
      let ttsAudioCount = 0;
      let totalBytes = 0;

      const analysisReq = tx.objectStore(ANALYSIS_STORE).openCursor();
      analysisReq.onsuccess = () => {
        const cursor = analysisReq.result;
        if (cursor) {
          analysisCount += 1;
          const rec = cursor.value as CachedAnalysisRecord | undefined;
          if (rec?.response) {
            totalBytes += estimateJsonByteLength(rec.response);
          }
          cursor.continue();
        }
      };

      const ttsReq = tx.objectStore(TTS_AUDIO_STORE).openCursor();
      ttsReq.onsuccess = () => {
        const cursor = ttsReq.result;
        if (cursor) {
          ttsAudioCount += 1;
          const rec = cursor.value as CachedTtsAudioRecord | undefined;
          if (rec?.audioBufferBytes instanceof ArrayBuffer) {
            totalBytes += rec.audioBufferBytes.byteLength;
          }
          cursor.continue();
        }
      };

      tx.oncomplete = () =>
        resolve({
          analysisCount: Math.max(analysisCount, memoryAnalysisCache.size),
          ttsAudioCount: Math.max(ttsAudioCount, memoryTtsCache.size),
          totalBytes,
        });
      tx.onerror = () =>
        resolve({
          analysisCount: memoryAnalysisCache.size,
          ttsAudioCount: memoryTtsCache.size,
          totalBytes: 0,
        });
    } catch {
      resolve({
        analysisCount: memoryAnalysisCache.size,
        ttsAudioCount: memoryTtsCache.size,
        totalBytes: 0,
      });
    }
  });
}

export async function clearAllStudioCacheFromDb(): Promise<{
  clearedAnalysis: number;
  clearedTts: number;
}> {
  const before = await getStudioCacheStats();
  memoryAnalysisCache.clear();
  memoryTtsCache.clear();
  ttsWriteCount = 0;

  const db = await openCacheDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction([ANALYSIS_STORE, TTS_AUDIO_STORE], 'readwrite');
        tx.objectStore(ANALYSIS_STORE).clear();
        tx.objectStore(TTS_AUDIO_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  return {
    clearedAnalysis: before.analysisCount,
    clearedTts: before.ttsAudioCount,
  };
}

export function clearMemoryStudioCacheForTesting(): void {
  memoryAnalysisCache.clear();
  memoryTtsCache.clear();
  ttsWriteCount = 0;
}

