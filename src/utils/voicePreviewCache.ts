export interface CachedVoicePreview {
  cacheKey: string;
  voiceId: string;
  blob: Blob;
  buffer: AudioBuffer;
  createdAt: number;
}

/**
 * In-memory browser cache for Character Voice Previews so repeated previews
 * for the same Voice ID + greeting play immediately from memory without
 * spending another Gemini API request.
 */
export class VoicePreviewCache {
  private readonly store = new Map<string, CachedVoicePreview>();

  buildKey(voiceId: string, greetingText: string): string {
    return `${voiceId}::${greetingText.trim()}`;
  }

  get(voiceId: string, greetingText: string): CachedVoicePreview | undefined {
    return this.store.get(this.buildKey(voiceId, greetingText));
  }

  has(voiceId: string, greetingText: string): boolean {
    return this.store.has(this.buildKey(voiceId, greetingText));
  }

  hasAnyForVoice(voiceId: string): boolean {
    for (const item of this.store.values()) {
      if (item.voiceId === voiceId) return true;
    }
    return false;
  }

  set(voiceId: string, greetingText: string, blob: Blob, buffer: AudioBuffer): CachedVoicePreview {
    const cacheKey = this.buildKey(voiceId, greetingText);
    const entry: CachedVoicePreview = {
      cacheKey,
      voiceId,
      blob,
      buffer,
      createdAt: Date.now(),
    };
    this.store.set(cacheKey, entry);
    return entry;
  }

  size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}

export const voicePreviewCache = new VoicePreviewCache();
