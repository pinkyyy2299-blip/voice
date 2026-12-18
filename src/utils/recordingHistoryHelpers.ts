import type {
  DialogueLine,
  LineTimingMetrics,
  RecordingScriptSnapshot,
} from '../types';

export const MAX_RECORDING_HISTORY = 10;

/**
 * Formats timestamp as exact "HH:mm · DD/MM/YYYY".
 */
export function formatRecordingTimestamp(input: Date | number): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return '00:00 · 01/01/2026';
  }
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = String(date.getFullYear());
  return `${hh}:${mm} · ${dd}/${mo}/${yyyy}`;
}

/**
 * Formats audio duration strictly as "MM:SS".
 */
export function formatRecordingDurationMMSS(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function takeFirstWords(text: string, maxWords = 6): string {
  const cleaned = text
    .replace(/\s+/g, ' ')
    .replace(/^[“"'([{•\-–—]+/, '')
    .trim();
  if (!cleaned) return '';
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length <= maxWords) return cleaned;
  return words.slice(0, maxWords).join(' ');
}

function cleanMediaFilenameToTitle(fileName: string): string {
  const withoutExt = fileName.replace(/\.[^.]+$/, '').trim();
  const spaced = withoutExt.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!spaced) return '';
  const words = spaced.split(' ').filter(Boolean);
  if (words.length > 6) {
    return words.slice(0, 6).join(' ');
  }
  return spaced.length > 48 ? `${spaced.slice(0, 47).trimEnd()}…` : spaced;
}

/**
 * Generates a memorable auto-title from either:
 * 1. The uploaded video/audio filename (when dubbing from a media file), OR
 * 2. The first 5–6 words of the script (Vietnamese meaning / scriptTitle / Khmer text).
 */
export function generateRecordingAutoTitle(params: {
  mediaFileName?: string | null;
  lines: DialogueLine[];
  scriptTitle?: string;
}): string {
  if (params.mediaFileName && params.mediaFileName.trim()) {
    const cleanedMedia = cleanMediaFilenameToTitle(params.mediaFileName);
    if (cleanedMedia) return cleanedMedia;
  }

  const firstMeaning = params.lines
    .map((l) => (l.vietnameseMeaning || '').trim())
    .find(Boolean);
  if (firstMeaning) {
    const snippet = takeFirstWords(firstMeaning, 6);
    if (snippet) return snippet;
  }

  if (params.scriptTitle && params.scriptTitle.trim()) {
    const titleSnippet = takeFirstWords(params.scriptTitle, 6);
    if (titleSnippet) return titleSnippet;
  }

  const firstKhmer = params.lines
    .map((l) => (l.khmerText || '').trim())
    .find(Boolean);
  if (firstKhmer) {
    const khmerSnippet = takeFirstWords(firstKhmer, 5);
    if (khmerSnippet) return khmerSnippet;
  }

  return 'Bản thu Khmer mới';
}

/**
 * Sanitizes a user-facing title into a safe .wav download filename.
 */
export function sanitizeWavDownloadFilename(
  title: string,
  variant: 'mix' | 'voice'
): string {
  const slug =
    (title || 'khmer-voice-studio')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'khmer-voice-studio';

  return variant === 'mix' ? `${slug}-mix-16bit.wav` : `${slug}-voice-only.wav`;
}

/**
 * Sorts items newest-first by createdAtMs and enforces the 10-recording ceiling.
 * Returns both the kept items and the IDs of evicted older items for cleanup.
 */
export function enforceHistoryLimit<T extends { id: string; createdAtMs: number }>(
  items: T[],
  maxItems: number = MAX_RECORDING_HISTORY
): { kept: T[]; evictedIds: string[] } {
  const safeMax = Math.max(1, Math.floor(maxItems));
  const sorted = [...items].sort((a, b) => b.createdAtMs - a.createdAtMs);
  const kept = sorted.slice(0, safeMax);
  const evictedIds = sorted.slice(safeMax).map((item) => item.id);
  return { kept, evictedIds };
}

export function cloneLineTimingMetrics(
  metrics?: Record<string, LineTimingMetrics>
): Record<string, LineTimingMetrics> | undefined {
  if (!metrics || typeof metrics !== 'object') return undefined;
  const entries = Object.entries(metrics);
  if (entries.length === 0) return undefined;
  const cloned: Record<string, LineTimingMetrics> = {};
  for (const [id, metric] of entries) {
    if (metric && typeof metric === 'object') {
      cloned[id] = { ...metric };
    }
  }
  return Object.keys(cloned).length > 0 ? cloned : undefined;
}

/**
 * Deeply clones a RecordingScriptSnapshot so editing current characters/lines never mutates
 * archived history snapshots and restoring a snapshot stays completely isolated.
 */
export function cloneScriptSnapshot(
  snapshot: RecordingScriptSnapshot
): RecordingScriptSnapshot {
  const clonedMetrics = cloneLineTimingMetrics(snapshot.lineTimingMetrics);
  return {
    voiceMode: snapshot.voiceMode === 'single' ? 'single' : 'dual',
    scriptTitle: snapshot.scriptTitle || '',
    contextSummary: snapshot.contextSummary || '',
    relationshipSummary: snapshot.relationshipSummary || undefined,
    videoTimeSync: Boolean(snapshot.videoTimeSync),
    ...(clonedMetrics ? { lineTimingMetrics: clonedMetrics } : {}),
    characters: (snapshot.characters || []).map((ch) => ({ ...ch })),
    lines: (snapshot.lines || []).map((line) => ({
      ...line,
      ...(line.subtitleStyleOverride
        ? { subtitleStyleOverride: { ...line.subtitleStyleOverride } }
        : {}),
    })),
  };
}
