export type FolderPermissionState = 'granted' | 'prompt' | 'denied' | 'unknown';

export interface FileSystemPermissionDescriptorLike {
  mode?: 'read' | 'readwrite';
}

export interface FileSystemWritableLike {
  write: (data: Blob | BufferSource | string) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface FileSystemFileHandleLike {
  name: string;
  createWritable: () => Promise<FileSystemWritableLike>;
}

export interface FileSystemDirectoryHandleLike {
  kind: 'directory';
  name: string;
  queryPermission?: (
    descriptor?: FileSystemPermissionDescriptorLike
  ) => Promise<PermissionState>;
  requestPermission?: (
    descriptor?: FileSystemPermissionDescriptorLike
  ) => Promise<PermissionState>;
  getFileHandle: (
    name: string,
    options?: { create?: boolean }
  ) => Promise<FileSystemFileHandleLike>;
}

export interface ExportedVideoAsset {
  blob: Blob;
  url: string;
  fileName: string;
  mimeType: string;
  extension: 'mp4' | 'webm';
  engine?: 'ffmpeg' | 'browser_fallback';
  muxMode?:
    | 'stream_copy'
    | 'ultrafast_transcode'
    | 'browser_recorder'
    | 'webcodecs_1pass'
    | 'webcodecs_ffmpeg_mux'
    | 'ffmpeg_hardsub';
  durationSec: number;
  sizeBytes: number;
  savedMode: 'folder' | 'downloads' | 'unsaved';
  savedFolderName?: string;
}

export type FsErrorKind = 'abort' | 'iframe_blocked' | 'permission_denied' | 'unsupported' | 'unknown';

export const IFRAME_BLOCKED_HINT =
  'Khung Preview iframe không cho phép chọn thư mục cục bộ — đã tự động tải về Downloads (mở app ở tab riêng trên Chrome/Edge để chọn thư mục tùy ý).';

/**
 * Formats a Date into compact local YYYYMMDD_HHmmss timestamp for collision-free filenames.
 */
export function formatExportTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const mo = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  return `${y}${mo}${d}_${h}${mi}${s}`;
}

/**
 * Sanitizes original video filename or script title into a safe cross-platform filename stem.
 */
export function sanitizeVideoBaseName(rawName: string | undefined): string {
  if (!rawName || !rawName.trim()) return 'video';
  const withoutExt = rawName.trim().replace(/\.[a-zA-Z0-9]{2,5}$/, '');
  const withoutDuplicateMarkers = withoutExt
    .replace(/^(?:khmer_dubbed_)+/i, '')
    .replace(/(?:_\d{8}_\d{6})+$/, '');
  const ascii = withoutDuplicateMarkers
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return ascii || 'video';
}

/**
 * Builds a guaranteed unique filename: khmer_dubbed_<original_stem>_<YYYYMMDD_HHmmss>.(mp4|webm)
 */
export function buildDubbedVideoFilename(params: {
  originalVideoName?: string;
  scriptTitle?: string;
  extension: 'mp4' | 'webm';
  now?: Date;
}): string {
  const stem = sanitizeVideoBaseName(params.originalVideoName || params.scriptTitle);
  const stamp = formatExportTimestamp(params.now ?? new Date());
  const ext = params.extension === 'mp4' ? 'mp4' : 'webm';
  return `khmer_dubbed_${stem}_${stamp}.${ext}`;
}

/**
 * Selects the best MediaRecorder container/codec supported by the browser (prefers MP4, falls back to WebM).
 */
export function detectVideoExportMimeSupport(
  isTypeSupported?: (mime: string) => boolean
): { mimeType: string; extension: 'mp4' | 'webm' } {
  const checker =
    isTypeSupported ??
    ((mime: string) =>
      typeof MediaRecorder !== 'undefined' &&
      typeof MediaRecorder.isTypeSupported === 'function' &&
      MediaRecorder.isTypeSupported(mime));

  const candidates: Array<{ mimeType: string; extension: 'mp4' | 'webm' }> = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', extension: 'mp4' },
    { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', extension: 'mp4' },
    { mimeType: 'video/mp4', extension: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm' },
    { mimeType: 'video/webm', extension: 'webm' },
  ];

  for (const candidate of candidates) {
    try {
      if (checker(candidate.mimeType)) {
        return candidate;
      }
    } catch {
      // Ignore probe errors
    }
  }
  return { mimeType: 'video/webm', extension: 'webm' };
}

/**
 * Checks whether File System Access API showDirectoryPicker is exposed and whether the app runs inside an iframe.
 */
export function detectDirectoryPickerEnvironment(win?: {
  showDirectoryPicker?: unknown;
  self?: unknown;
  top?: unknown;
}): {
  hasApi: boolean;
  inIframe: boolean;
  canPickFolder: boolean;
} {
  const target =
    win ?? (typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : undefined);
  if (!target) {
    return { hasApi: false, inIframe: false, canPickFolder: false };
  }
  const hasApi = typeof target.showDirectoryPicker === 'function';
  let inIframe = false;
  try {
    inIframe = target.self !== target.top;
  } catch {
    inIframe = true;
  }
  return {
    hasApi,
    inIframe,
    canPickFolder: hasApi && !inIframe,
  };
}

/**
 * Classifies File System Access API exceptions into predictable handling buckets without crashing.
 */
export function classifyFsError(err: unknown): FsErrorKind {
  if (!err || typeof err !== 'object') return 'unknown';
  const name = String((err as { name?: unknown }).name || '');
  const message = String((err as { message?: unknown }).message || '').toLowerCase();

  if (name === 'AbortError') return 'abort';
  if (
    name === 'SecurityError' ||
    message.includes('cross origin sub frames') ||
    message.includes('cross-origin') ||
    message.includes('iframe') ||
    message.includes('sub frame')
  ) {
    return 'iframe_blocked';
  }
  if (name === 'NotAllowedError' || message.includes('permission')) {
    return 'permission_denied';
  }
  if (name === 'TypeError' && message.includes('showdirectorypicker')) {
    return 'unsupported';
  }
  return 'unknown';
}

/**
 * Queries current readwrite permission on a persisted FileSystemDirectoryHandle without triggering a prompt.
 */
export async function verifyFolderPermission(
  dirHandle: FileSystemDirectoryHandleLike | null | undefined,
  mode: 'readwrite' | 'read' = 'readwrite'
): Promise<FolderPermissionState> {
  if (!dirHandle) return 'unknown';
  try {
    if (typeof dirHandle.queryPermission !== 'function') {
      return 'granted';
    }
    const state = await dirHandle.queryPermission({ mode });
    if (state === 'granted' || state === 'prompt' || state === 'denied') {
      return state;
    }
    return 'unknown';
  } catch {
    return 'denied';
  }
}

/**
 * Requests readwrite permission for a FileSystemDirectoryHandle.
 * MUST ONLY be called directly inside a user click gesture!
 */
export async function requestFolderPermission(
  dirHandle: FileSystemDirectoryHandleLike,
  mode: 'readwrite' | 'read' = 'readwrite'
): Promise<{ state: FolderPermissionState; errorKind?: FsErrorKind }> {
  try {
    if (typeof dirHandle.requestPermission !== 'function') {
      return { state: 'granted' };
    }
    const state = await dirHandle.requestPermission({ mode });
    if (state === 'granted') return { state: 'granted' };
    if (state === 'prompt') return { state: 'prompt' };
    return { state: 'denied', errorKind: 'permission_denied' };
  } catch (err) {
    const kind = classifyFsError(err);
    return { state: 'denied', errorKind: kind };
  }
}

/**
 * Opens the native OS folder picker with readwrite mode, safely catching AbortError / SecurityError / NotAllowedError.
 */
export async function pickAutoSaveDirectory(): Promise<
  | { ok: true; handle: FileSystemDirectoryHandleLike }
  | { ok: false; kind: FsErrorKind; message: string }
> {
  const picker =
    typeof window !== 'undefined'
      ? (window as unknown as {
          showDirectoryPicker?: (opts?: {
            mode?: 'read' | 'readwrite';
          }) => Promise<FileSystemDirectoryHandleLike>;
        }).showDirectoryPicker
      : undefined;

  if (typeof picker !== 'function') {
    return {
      ok: false,
      kind: 'unsupported',
      message:
        'Trình duyệt hiện tại chưa hỗ trợ chọn thư mục cục bộ — hệ thống sẽ tự tải video về thư mục Downloads.',
    };
  }

  try {
    const handle = await picker({ mode: 'readwrite' });
    return { ok: true, handle };
  } catch (err) {
    const kind = classifyFsError(err);
    if (kind === 'abort') {
      return { ok: false, kind: 'abort', message: 'Đã hủy chọn thư mục.' };
    }
    if (kind === 'iframe_blocked') {
      return {
        ok: false,
        kind: 'iframe_blocked',
        message: IFRAME_BLOCKED_HINT,
      };
    }
    if (kind === 'permission_denied') {
      return {
        ok: false,
        kind: 'permission_denied',
        message:
          'Trình duyệt không cấp quyền ghi vào thư mục đã chọn — đã giữ chế độ tải tự động về Downloads.',
      };
    }
    return {
      ok: false,
      kind: 'unknown',
      message:
        err instanceof Error
          ? err.message
          : 'Không thể mở hộp thoại chọn thư mục trên trình duyệt này.',
    };
  }
}

/**
 * Writes a Blob straight into a FileSystemDirectoryHandle using createWritable() with strict try/finally close().
 */
export async function writeBlobToDirectory(
  dirHandle: FileSystemDirectoryHandleLike,
  fileName: string,
  blob: Blob
): Promise<void> {
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  let closed = false;
  try {
    await writable.write(blob);
    await writable.close();
    closed = true;
  } finally {
    if (!closed) {
      try {
        if (typeof writable.abort === 'function') {
          await writable.abort();
        } else {
          await writable.close();
        }
      } catch {
        // Best-effort cleanup of file stream
      }
    }
  }
}

/**
 * Triggers a standard browser file download to the user's Downloads folder and revokes the temporary Object URL.
 */
export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const tempUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = tempUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => {
    URL.revokeObjectURL(tempUrl);
  }, 1500);
}

/**
 * Formats byte size cleanly as KB or MB for exported video preview metadata.
 */
export function formatVideoFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
