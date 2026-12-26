import type { CommercialAccessSummary } from './commercialPlan';

export const MAX_BATCH_QUEUE_FILES = 10;

export type BatchItemStatus =
  | 'queued'
  | 'analyzing'
  | 'dubbing'
  | 'exporting'
  | 'done'
  | 'error'
  | 'canceled';

export interface BatchQueueItem {
  id: string;
  file: File;
  fileName: string;
  fileSizeBytes: number;
  isVideo: boolean;
  status: BatchItemStatus;
  errorMessage?: string;
  outputFileName?: string;
  savedToFolder?: boolean;
  durationSec?: number | null;
  elapsedMs?: number;
  apiCallsUsed?: number;
  apiCallsSaved?: number;
}

export interface BatchStatusMeta {
  label: string;
  tone: 'slate' | 'cyan' | 'indigo' | 'amber' | 'emerald' | 'rose';
  isActive: boolean;
}

export const BATCH_STATUS_META: Readonly<Record<BatchItemStatus, BatchStatusMeta>> = {
  queued: { label: 'Chờ xử lý', tone: 'slate', isActive: false },
  analyzing: { label: 'Đang phân tích', tone: 'cyan', isActive: true },
  dubbing: { label: 'Đang lồng tiếng', tone: 'indigo', isActive: true },
  exporting: { label: 'Đang xuất MP4', tone: 'amber', isActive: true },
  done: { label: 'Hoàn tất', tone: 'emerald', isActive: false },
  error: { label: 'Lỗi', tone: 'rose', isActive: false },
  canceled: { label: 'Đã hủy', tone: 'slate', isActive: false },
};

export interface BatchQueueAccessResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Batch Queue (5-10 videos) is enabled for active Pro, Agency, and Admin accounts.
 * Locked for expired Free accounts, locked accounts, and non-Pro Free accounts.
 */
export function canUseBatchQueueAccess(
  access: Pick<CommercialAccessSummary, 'isAdmin' | 'isLocked' | 'isExpired' | 'isPaidActive'>
): BatchQueueAccessResult {
  if (access.isAdmin) {
    return { allowed: true };
  }
  if (access.isLocked) {
    return {
      allowed: false,
      reason: 'Tài khoản đang bị tạm khóa. Vui lòng liên hệ Quản trị viên.',
    };
  }
  if (access.isExpired) {
    return {
      allowed: false,
      reason:
        'Gói Free của bạn đã hết hạn — tính năng xử lý hàng loạt (Batch 5–10 video) đã bị khóa. Vui lòng nâng cấp lên gói Pro / Agency để mở khóa.',
    };
  }
  if (!access.isPaidActive) {
    return {
      allowed: false,
      reason:
        'Hàng đợi xử lý hàng loạt (Batch tối đa 10 video) dành cho gói Pro / Agency. Nâng cấp ngay để chạy tự động nhiều video liên tiếp.',
    };
  }
  return { allowed: true };
}

export interface EnqueueBatchFilesOptions {
  maxFiles?: number;
  validateFile?: (file: File) => { ok: boolean; error?: string };
  isVideoFile?: (file: File) => boolean;
  createId?: (index: number) => string;
}

export interface EnqueueBatchFilesResult {
  items: BatchQueueItem[];
  addedCount: number;
  skippedInvalid: Array<{ fileName: string; reason: string }>;
  skippedDuplicates: number;
  skippedOverflow: number;
}

function getFileSignature(file: File): string {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

/**
 * Pure helper to append up to `MAX_BATCH_QUEUE_FILES` (10) validated media files to the Batch Queue.
 */
export function enqueueBatchFiles(
  existing: BatchQueueItem[],
  incoming: File[],
  options: EnqueueBatchFilesOptions = {}
): EnqueueBatchFilesResult {
  const maxFiles = Math.max(1, Math.min(20, Math.floor(options.maxFiles ?? MAX_BATCH_QUEUE_FILES)));
  const existingSignatures = new Set(
    existing
      .filter((item) => item.status !== 'done' && item.status !== 'canceled')
      .map((item) => getFileSignature(item.file))
  );

  const next = [...existing];
  const skippedInvalid: Array<{ fileName: string; reason: string }> = [];
  let skippedDuplicates = 0;
  let skippedOverflow = 0;
  let addedCount = 0;

  for (let i = 0; i < incoming.length; i++) {
    const file = incoming[i];
    if (!file) continue;

    if (options.validateFile) {
      const check = options.validateFile(file);
      if (!check.ok) {
        skippedInvalid.push({
          fileName: file.name,
          reason: check.error || 'Định dạng file không hợp lệ.',
        });
        continue;
      }
    }

    const sig = getFileSignature(file);
    if (existingSignatures.has(sig)) {
      skippedDuplicates += 1;
      continue;
    }

    if (next.length >= maxFiles) {
      skippedOverflow += 1;
      continue;
    }

    existingSignatures.add(sig);
    const id = options.createId
      ? options.createId(i)
      : `batch_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`;
    const isVideo = options.isVideoFile
      ? options.isVideoFile(file)
      : file.type.toLowerCase().startsWith('video/') ||
        /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(file.name);

    next.push({
      id,
      file,
      fileName: file.name,
      fileSizeBytes: file.size,
      isVideo,
      status: 'queued',
    });
    addedCount += 1;
  }

  return {
    items: next,
    addedCount,
    skippedInvalid,
    skippedDuplicates,
    skippedOverflow,
  };
}

export interface BatchQueueSummary {
  total: number;
  queued: number;
  active: number;
  done: number;
  error: number;
  canceled: number;
  completed: number;
}

export function summarizeBatchQueue(items: ReadonlyArray<Pick<BatchQueueItem, 'status'>>): BatchQueueSummary {
  let queued = 0;
  let active = 0;
  let done = 0;
  let error = 0;
  let canceled = 0;

  for (const item of items) {
    if (item.status === 'queued') queued++;
    else if (item.status === 'analyzing' || item.status === 'dubbing' || item.status === 'exporting') active++;
    else if (item.status === 'done') done++;
    else if (item.status === 'error') error++;
    else if (item.status === 'canceled') canceled++;
  }

  return {
    total: items.length,
    queued,
    active,
    done,
    error,
    canceled,
    completed: done + error + canceled,
  };
}

/**
 * Resets `'error'` and `'canceled'` items back to `'queued'` so the user can retry only
 * failed/interrupted videos without re-processing completed (`'done'`) items.
 */
export function requeueFailedBatchItems(items: ReadonlyArray<BatchQueueItem>): {
  items: BatchQueueItem[];
  requeuedCount: number;
} {
  let requeuedCount = 0;
  const next = items.map((item) => {
    if (item.status === 'error' || item.status === 'canceled') {
      requeuedCount += 1;
      return {
        ...item,
        status: 'queued' as const,
        errorMessage: undefined,
        elapsedMs: undefined,
      };
    }
    return item;
  });
  return { items: next, requeuedCount };
}

export interface BatchExecutionCallbacks<TItem extends { id: string; status: BatchItemStatus }> {
  getItems: () => TItem[];
  updateItem: (id: string, patch: Partial<BatchQueueItem>) => void;
  processItem: (
    item: TItem,
    setStage: (stage: 'analyzing' | 'dubbing' | 'exporting') => void
  ) => Promise<{
    ok: boolean;
    outputFileName?: string;
    savedToFolder?: boolean;
    durationSec?: number | null;
    errorMessage?: string;
    pauseReason?: string;
    apiCallsUsed?: number;
    apiCallsSaved?: number;
  }>;
  isPaused: () => boolean;
  isCanceled: () => boolean;
  waitWhilePaused: () => Promise<void>;
  now?: () => number;
}

export interface BatchExecutionSummary {
  processed: number;
  succeeded: number;
  failed: number;
  canceled: boolean;
  pauseReason?: string;
}

/**
 * Runs queued items sequentially with pause/resume/cancel controls and strict per-file error isolation:
 * if 1 video fails, it records `'error'` on that item and automatically moves to the next video.
 */
export async function executeBatchQueue<TItem extends { id: string; status: BatchItemStatus }>(
  callbacks: BatchExecutionCallbacks<TItem>
): Promise<BatchExecutionSummary> {
  const getNow = callbacks.now ?? (() => Date.now());
  let processed = 0;
  let succeeded = 0;
  let failed = 0;

  while (true) {
    if (callbacks.isCanceled()) {
      for (const remaining of callbacks.getItems()) {
        if (remaining.status === 'queued') {
          callbacks.updateItem(remaining.id, { status: 'canceled' });
        }
      }
      return { processed, succeeded, failed, canceled: true };
    }

    if (callbacks.isPaused()) {
      await callbacks.waitWhilePaused();
      continue;
    }

    const nextItem = callbacks.getItems().find((it) => it.status === 'queued');
    if (!nextItem) {
      return { processed, succeeded, failed, canceled: false };
    }

    const startedAt = getNow();
    processed += 1;

    try {
      const outcome = await callbacks.processItem(nextItem, (stage) => {
        callbacks.updateItem(nextItem.id, { status: stage, errorMessage: undefined });
      });

      if (callbacks.isCanceled()) {
        callbacks.updateItem(nextItem.id, {
          status: 'canceled',
          elapsedMs: Math.max(0, getNow() - startedAt),
        });
        continue;
      }

      if (!outcome.ok && outcome.pauseReason) {
        // A provider-wide quota failure is not a corrupt file: leave unfinished work queued.
        callbacks.updateItem(nextItem.id, { status: 'queued', errorMessage: outcome.pauseReason });
        return { processed, succeeded, failed, canceled: false, pauseReason: outcome.pauseReason };
      }

      if (outcome.ok) {
        succeeded += 1;
        callbacks.updateItem(nextItem.id, {
          status: 'done',
          outputFileName: outcome.outputFileName,
          savedToFolder: outcome.savedToFolder,
          durationSec: outcome.durationSec,
          apiCallsUsed: outcome.apiCallsUsed,apiCallsSaved:outcome.apiCallsSaved,
          errorMessage: undefined,
          elapsedMs: Math.max(0, getNow() - startedAt),
        });
      } else {
        failed += 1;
        callbacks.updateItem(nextItem.id, {
          status: 'error',
          errorMessage: outcome.errorMessage || 'Xử lý video thất bại.',
          elapsedMs: Math.max(0, getNow() - startedAt),
        });
      }
    } catch (err) {
      if (callbacks.isCanceled()) {
        callbacks.updateItem(nextItem.id, {
          status: 'canceled',
          elapsedMs: Math.max(0, getNow() - startedAt),
        });
        continue;
      }
      failed += 1;
      callbacks.updateItem(nextItem.id, {
        status: 'error',
        errorMessage: err instanceof Error ? err.message : String(err),
        elapsedMs: Math.max(0, getNow() - startedAt),
      });
    }
  }
}
