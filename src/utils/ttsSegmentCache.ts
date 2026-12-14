import { sanitizeTtsText } from './ttsHelpers';

export type TtsCacheModelTier = 'pro' | 'flash';

export interface TtsSegmentCacheKeyParams {
  khmerText: string;
  voiceName: string;
  speakingRate?: number;
  ttsModel?: string;
  emotion?: string;
  actingNote?: string;
  voiceProfileStyle?: string;
}

export interface CachedTtsSegmentEntry<TBuffer = AudioBuffer> {
  buffer: TBuffer;
  modelUsed: string;
  cachedAtMs: number;
}

/**
 * Normalizes a requested or resolved TTS model ID to its cache tier ('pro' | 'flash')
 * so Pro-tier audio and Flash-tier audio never collide in RAM cache.
 */
export function resolveTtsCacheModelTier(ttsModel?: string): TtsCacheModelTier {
  const clean = (ttsModel || '').trim().toLowerCase();
  if (!clean || clean === 'auto' || clean.includes('pro')) {
    return 'pro';
  }
  return 'flash';
}

/**
 * Formats speaking rate consistently (e.g. 1.00) for cache keying.
 */
export function normalizeSpeakingRateForCache(speakingRate?: number): string {
  const safe =
    typeof speakingRate === 'number' && Number.isFinite(speakingRate) && speakingRate > 0
      ? Math.max(0.5, Math.min(2.0, speakingRate))
      : 1.0;
  return safe.toFixed(2);
}

function normalizeTtsStyleSignature(params: {
  emotion?: string;
  actingNote?: string;
  voiceProfileStyle?: string;
}): string {
  const parts = [
    (params.emotion || '').trim().toLowerCase(),
    (params.actingNote || '').trim().toLowerCase(),
    (params.voiceProfileStyle || '').trim().toLowerCase(),
  ];
  return parts.some(Boolean) ? parts.join('|') : '';
}

/**
 * Builds persistent IndexedDB cache key:
 * `${cleanKhmerText}::${voiceName}::${modelTier}[::${emotion}|${actingNote}|${voiceProfileStyle}]`
 * Surviving page reloads (F5) and BGM/SFX/speed edits while invalidating when emotion or acting style changes.
 */
export function buildPersistentTtsCacheKey(params: {
  khmerText: string;
  voiceName: string;
  ttsModel?: string;
  emotion?: string;
  actingNote?: string;
  voiceProfileStyle?: string;
}): string {
  const cleanKhmerText = sanitizeTtsText(params.khmerText || '') || (params.khmerText || '').trim();
  const voiceName = (params.voiceName || '').trim();
  const modelTier = resolveTtsCacheModelTier(params.ttsModel);
  const baseKey = `${cleanKhmerText}::${voiceName}::${modelTier}`;
  const styleSig = normalizeTtsStyleSignature(params);
  return styleSig ? `${baseKey}::${styleSig}` : baseKey;
}

/**
 * Builds deterministic RAM cache key:
 * `${cleanKhmerText}::${voiceName}::${modelTier}[::${emotion}|${actingNote}|${voiceProfileStyle}]`
 * Deliberately excludes `speakingRate` because playback speed is applied locally in `mixer.ts`,
 * so adjusting speed reuses cached TTS AudioBuffers with 0 extra API calls.
 */
export function buildTtsSegmentCacheKey(params: TtsSegmentCacheKeyParams): string {
  const cleanKhmerText = sanitizeTtsText(params.khmerText || '') || (params.khmerText || '').trim();
  const voiceName = (params.voiceName || '').trim();
  const modelTier = resolveTtsCacheModelTier(params.ttsModel);

  const baseKey = `${cleanKhmerText}::${voiceName}::${modelTier}`;
  const styleSig = normalizeTtsStyleSignature(params);

  return styleSig ? `${baseKey}::${styleSig}` : baseKey;
}

/**
 * Bounded LRU RAM cache for synthesized per-line AudioBuffers (300 segments) so editing 1 line,
 * changing 1 character voice, or tweaking BGM/SFX reuses all unchanged lines in 0ms.
 */
export class TtsSegmentCache<TBuffer = AudioBuffer> {
  private readonly maxEntries: number;
  private readonly store = new Map<string, CachedTtsSegmentEntry<TBuffer>>();

  constructor(maxEntries = 300) {
    this.maxEntries = Math.max(10, Math.floor(maxEntries));
  }

  get size(): number {
    return this.store.size;
  }

  get(key: string): CachedTtsSegmentEntry<TBuffer> | undefined {
    const existing = this.store.get(key);
    if (!existing) return undefined;
    // Refresh LRU recency
    this.store.delete(key);
    this.store.set(key, existing);
    return existing;
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  set(key: string, buffer: TBuffer, modelUsed: string): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, {
      buffer,
      modelUsed,
      cachedAtMs: Date.now(),
    });
  }

  clear(): void {
    this.store.clear();
  }
}
