import React, { useEffect, useState } from 'react';
import { CheckCircle2, Eraser, Loader2, ShieldCheck, X } from 'lucide-react';
import { getStudioCacheStats, type StudioCacheStats } from '../utils/studioCacheDb';

interface ClearCacheModalProps {
  open: boolean;
  onClose: () => void;
  onConfirmClear: () => Promise<void>;
  isClearing: boolean;
  inMemoryVoiceCount: number;
  inMemoryPreviewCount: number;
  hasInstrumentalCache: boolean;
  isAdmin?: boolean;
}

function formatCacheSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const ClearCacheModal: React.FC<ClearCacheModalProps> = ({
  open,
  onClose,
  onConfirmClear,
  isClearing,
  inMemoryVoiceCount,
  inMemoryPreviewCount,
  hasInstrumentalCache,
  isAdmin = false,
}) => {
  const [stats, setStats] = useState<StudioCacheStats | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoadingStats(true);
    void getStudioCacheStats()
      .then((res) => {
        if (active) setStats(res);
      })
      .finally(() => {
        if (active) setLoadingStats(false);
      });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isClearing) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      active = false;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, isClearing, onClose]);

  if (!open) return null;

  const totalSavedItems =
    (stats?.analysisCount ?? 0) +
    Math.max(stats?.ttsAudioCount ?? 0, inMemoryVoiceCount) +
    inMemoryPreviewCount +
    (hasInstrumentalCache ? 1 : 0);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="clear-cache-modal-title"
      data-testid="clear-cache-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isClearing) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-white/10 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Eraser className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" aria-hidden="true" />
            <h2
              id="clear-cache-modal-title"
              className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate"
            >
              Xóa bộ nhớ đệm (Cache)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isClearing}
            aria-label="Đóng hộp thoại xóa bộ nhớ đệm"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
            {isAdmin
              ? 'Xóa toàn bộ dữ liệu đệm tạm thời (IndexedDB phân tích video & TTS, RAM AudioBuffer, nghe thử giọng và bản tách nền vocal) để buộc hệ thống chạy mới hoàn toàn.'
              : 'Xóa toàn bộ dữ liệu tạm thời đã lưu trên trình duyệt để làm mới hoàn toàn quá trình phân tích video và tạo giọng đọc tiếng Khmer.'}
          </p>

          {/* Cache Summary Box */}
          <div
            data-testid="clear-cache-summary"
            className="rounded-xl bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-white/10 px-3.5 py-3 space-y-1.5 text-xs"
          >
            {loadingStats ? (
              <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                <span>Đang kiểm tra dung lượng bộ nhớ đệm...</span>
              </div>
            ) : isAdmin ? (
              <div className="space-y-1 text-slate-700 dark:text-slate-300 tabular-nums">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-slate-400">Phân tích video/audio (IndexedDB):</span>
                  <span className="font-mono font-semibold">{stats?.analysisCount ?? 0} mục</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-slate-400">Giọng đọc TTS (IndexedDB / RAM):</span>
                  <span className="font-mono font-semibold">
                    {stats?.ttsAudioCount ?? 0} / {inMemoryVoiceCount} câu
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-slate-400">Nghe thử giọng &amp; Tách nền:</span>
                  <span className="font-mono font-semibold">
                    {inMemoryPreviewCount} giọng · {hasInstrumentalCache ? 'Có nền tách' : 'Trống'}
                  </span>
                </div>
                <div className="pt-1.5 mt-1 border-t border-slate-200 dark:border-white/10 flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-slate-400">Dung lượng lưu trữ tạm:</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100">
                    {formatCacheSize(stats?.totalBytes ?? 0)}
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 tabular-nums">
                <span>Dữ liệu tạm đang lưu trên máy:</span>
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {totalSavedItems > 0
                    ? `${totalSavedItems} mục (${formatCacheSize(stats?.totalBytes ?? 0)})`
                    : 'Đang trống'}
                </span>
              </div>
            )}
          </div>

          {/* Safe Preservation Notice */}
          <div className="flex items-start gap-2 rounded-xl bg-emerald-50/80 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 px-3 py-2.5 text-[11px] text-emerald-800 dark:text-emerald-200 leading-relaxed">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <span>
              <strong>An toàn tuyệt đối:</strong> Tài khoản, Kho API Key, kịch bản bạn đang chỉnh sửa và toàn bộ Lịch sử bản thu đã lưu sẽ được <strong>giữ nguyên 100%</strong>.
            </span>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              data-testid="cancel-clear-cache-button"
              onClick={onClose}
              disabled={isClearing}
              className="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors"
            >
              Hủy
            </button>
            <button
              type="button"
              data-testid="confirm-clear-cache-button"
              disabled={isClearing}
              onClick={() => void onConfirmClear()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-semibold disabled:opacity-60 transition-colors"
            >
              {isClearing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>Đang xóa...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Xác nhận xóa bộ nhớ đệm</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
