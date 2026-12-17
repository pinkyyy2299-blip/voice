import React from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Crown,
  Download,
  Film,
  Folder,
  FolderCheck,
  FolderOpen,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  formatVideoFileSize,
  IFRAME_BLOCKED_HINT,
  type ExportedVideoAsset,
  type FolderPermissionState,
} from '../utils/autoSaveFolder';

interface VideoExportSectionProps {
  hasVideoSource: boolean;
  hasActiveAudio: boolean;
  hasVoiceOnlyAudio: boolean;
  hasOriginalVideoAudioMixed?: boolean;
  videoFileName?: string;
  // Auto-save folder state
  autoSaveEnabled: boolean;
  onToggleAutoSave: (enabled: boolean) => void;
  folderName: string | null;
  folderPermission: FolderPermissionState;
  canPickFolderInEnv: boolean;
  isIframeEnv: boolean;
  iframeBlockedHintVisible: boolean;
  onPickFolder: () => void;
  onClearFolder: () => void;
  onRegrantFolderPermission: () => void;
  // Mux / export state
  exportTrackMode: 'mix' | 'voice';
  onChangeExportTrackMode: (mode: 'mix' | 'voice') => void;
  originalAudioPercent: number;
  onChangeOriginalAudioPercent: (val: number) => void;
  forceCfrSync?: boolean;
  onToggleForceCfrSync?: (enabled: boolean) => void;
  isExportingVideo: boolean;
  exportProgressPercent: number;
  exportProgressLabel: string;
  exportError: string | null;
  onExportVideo: () => void;
  onCancelExport: () => void;
  // Finished video preview
  exportedVideo: ExportedVideoAsset | null;
  isSavingCopy: boolean;
  onSaveExportedVideoAgain: () => void;
  onClearExportedVideo: () => void;
  // Commercial Plan Gating
  canExportMp4?: boolean;
  canUseAutoSaveFolder?: boolean;
  isPlanExpired?: boolean;
  onOpenUpgradeModal?: () => void;
  isAdmin?: boolean;
  hidePrimaryExportButton?: boolean;
}

export const VideoExportSection: React.FC<VideoExportSectionProps> = ({
  hasVideoSource,
  hasActiveAudio,
  hasVoiceOnlyAudio,
  hasOriginalVideoAudioMixed = false,
  videoFileName,
  autoSaveEnabled,
  onToggleAutoSave,
  folderName,
  folderPermission,
  canPickFolderInEnv,
  isIframeEnv,
  iframeBlockedHintVisible,
  onPickFolder,
  onClearFolder,
  onRegrantFolderPermission,
  exportTrackMode,
  onChangeExportTrackMode,
  originalAudioPercent,
  onChangeOriginalAudioPercent,
  forceCfrSync = false,
  onToggleForceCfrSync,
  isExportingVideo,
  exportProgressPercent,
  exportProgressLabel,
  exportError,
  onExportVideo,
  onCancelExport,
  exportedVideo,
  isSavingCopy,
  onSaveExportedVideoAgain,
  onClearExportedVideo,
  canExportMp4 = true,
  canUseAutoSaveFolder = true,
  isPlanExpired = false,
  onOpenUpgradeModal,
  isAdmin = false,
  hidePrimaryExportButton = false,
}) => {
  const canStartExport =
    canExportMp4 && hasVideoSource && hasActiveAudio && !isExportingVideo;
  const needsPermissionRegrant = Boolean(folderName) && folderPermission !== 'granted';
  const showDefaultDownloadsCaption =
    !folderName || !canPickFolderInEnv || needsPermissionRegrant;

  return (
    <div
      id="video-export-section"
      data-testid="video-export-section"
      className="pt-3 border-t border-slate-200 dark:border-white/10 space-y-3"
    >
      {/* Section Heading */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 shrink-0">
          <Film
            className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400 shrink-0"
            aria-hidden="true"
          />
          <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100 whitespace-nowrap">
            Ghép &amp; Xuất Video (.MP4)
          </h3>
        </div>
        {hasVideoSource && videoFileName ? (
          <span
            title={videoFileName}
            className="text-[10px] font-mono text-slate-500 dark:text-slate-400 min-w-0 truncate max-w-[115px] sm:max-w-[165px]"
          >
            {videoFileName}
          </span>
        ) : null}
      </div>

      {/* Commercial Plan Gate for Free Trial / Expired Accounts */}
      {!canExportMp4 || !canUseAutoSaveFolder ? (
        <div
          data-testid="video-export-pro-gate"
          className="rounded-xl bg-amber-50/90 dark:bg-amber-500/10 border border-amber-300/80 dark:border-amber-500/35 p-3.5 space-y-2.5"
        >
          <div className="flex items-start gap-2.5">
            <span className="w-7 h-7 rounded-lg bg-amber-500/20 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0 mt-0.5">
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
            </span>
            <div className="min-w-0 space-y-1">
              <p className="text-xs font-bold text-amber-950 dark:text-amber-100">
                {isPlanExpired
                  ? 'Gói tài khoản đã hết hạn'
                  : 'Cần gia hạn gói để tiếp tục xuất Video .MP4'}
              </p>
              <p className="text-[11px] text-amber-800/90 dark:text-amber-200/85 leading-relaxed">
                {isPlanExpired
                  ? 'Hết hạn dùng thử / gói dịch vụ. Vui lòng gia hạn hoặc nhập mã kích hoạt để tiếp tục ghép xuất Video .MP4 và tự động lưu vào thư mục. Lịch sử bản thu .WAV bên dưới vẫn có thể nghe & tải bình thường.'
                  : 'Gia hạn gói để tiếp tục sử dụng tính năng Ghép & Xuất Video .MP4 và Tự động lưu vào thư mục.'}
              </p>
            </div>
          </div>
          {onOpenUpgradeModal ? (
            <button
              type="button"
              data-testid="upgrade-pro-export-button"
              onClick={onOpenUpgradeModal}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold transition-colors"
            >
              <Crown className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isPlanExpired ? 'Gia hạn / Nâng cấp ngay' : 'Nâng cấp gói ngay'}</span>
            </button>
          ) : null}
        </div>
      ) : (
        <>
          {/* 1. Auto-Save Folder Configuration Cluster (Right above Export CTA) */}
          <div
            data-testid="auto-save-folder-card"
            className="rounded-xl bg-slate-50/90 dark:bg-slate-950/60 border border-slate-200 dark:border-white/10 p-3 space-y-2.5"
          >
        {/* Toggle: Auto-save after muxing finishes */}
        <div className="flex items-center justify-between gap-2.5">
          <label
            htmlFor="auto-save-video-toggle"
            className="text-xs font-semibold text-slate-800 dark:text-slate-100 cursor-pointer select-none"
          >
            Tự động lưu sau khi ghép xong
          </label>
          <button
            id="auto-save-video-toggle"
            type="button"
            role="switch"
            aria-checked={autoSaveEnabled}
            data-testid="auto-save-video-toggle"
            onClick={() => onToggleAutoSave(!autoSaveEnabled)}
            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
              autoSaveEnabled
                ? 'bg-emerald-600 dark:bg-emerald-500 border-emerald-600 dark:border-emerald-400'
                : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
            }`}
          >
            <span
              aria-hidden="true"
              className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                autoSaveEnabled ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>

        {/* Folder Selector / Active Folder Display */}
        {folderName ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 px-2.5 py-2">
              <div className="flex items-center gap-2 min-w-0">
                {folderPermission === 'granted' ? (
                  <FolderCheck
                    className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <Folder
                    className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0"
                    aria-hidden="true"
                  />
                )}
                <div className="min-w-0">
                  <span
                    data-testid="selected-folder-name"
                    title={folderName}
                    className="block text-xs font-bold text-slate-900 dark:text-slate-100 truncate"
                  >
                    {folderName}
                  </span>
                  <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                    {folderPermission === 'granted'
                      ? 'Đã cấp quyền ghi tự động (không ghi đè file cũ)'
                      : 'Cần cấp lại quyền ghi sau khi tải lại trang'}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  data-testid="change-folder-button"
                  onClick={onPickFolder}
                  title="Đổi thư mục lưu khác"
                  className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                >
                  Đổi
                </button>
                <button
                  type="button"
                  data-testid="clear-folder-button"
                  onClick={onClearFolder}
                  aria-label="Xóa thư mục lưu"
                  title="Xóa thư mục đã chọn (quay về tải Downloads mặc định)"
                  className="inline-flex items-center gap-0.5 px-2 py-1 rounded-md text-[11px] font-medium text-red-600 dark:text-red-400 hover:bg-red-500/10 transition-colors"
                >
                  <Trash2 className="w-3 h-3" aria-hidden="true" />
                  <span className="hidden sm:inline">Xóa thư mục</span>
                </button>
              </div>
            </div>

            {/* 1-Click Re-grant Permission Button after Browser Reload (F5) */}
            {needsPermissionRegrant ? (
              <button
                type="button"
                data-testid="regrant-folder-permission-button"
                onClick={onRegrantFolderPermission}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/45 text-amber-800 dark:text-amber-200 text-[11px] font-semibold transition-colors"
              >
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  Cấp lại quyền ghi vào thư mục {folderName}
                </span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              data-testid="pick-folder-button"
              onClick={onPickFolder}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 hover:bg-cyan-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-white/15 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors shrink-0"
            >
              <Folder className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
              Chọn thư mục lưu
            </button>
            <span className="text-[10px] text-slate-500 dark:text-slate-400 text-right leading-snug">
              {canPickFolderInEnv
                ? 'Hỗ trợ Chrome / Edge'
                : isIframeEnv
                  ? 'Iframe → Downloads'
                  : 'Tự động Downloads'}
            </span>
          </div>
        )}

        {/* Default Downloads fallback note */}
        {showDefaultDownloadsCaption ? (
          <p
            data-testid="default-downloads-caption"
            className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed"
          >
            Mặc định: Tự động tải về thư mục Downloads của trình duyệt
          </p>
        ) : null}

        {/* Calm notice when blocked by cross-origin iframe */}
        {iframeBlockedHintVisible ? (
          <div
            data-testid="iframe-blocked-hint"
            className="flex items-start gap-1.5 rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/35 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200 leading-relaxed"
          >
            <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{IFRAME_BLOCKED_HINT}</span>
          </div>
        ) : null}
      </div>

      {/* Audio Source & Original Volume Mini Controls (visible when ready) */}
      {hasVideoSource && hasActiveAudio ? (
        <div className="space-y-1.5 px-0.5 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {hasVoiceOnlyAudio ? (
              <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800/90 p-0.5 border border-slate-200 dark:border-white/10">
                <button
                  type="button"
                  onClick={() => onChangeExportTrackMode('mix')}
                  className={`px-2 py-0.5 rounded-md font-semibold transition-colors ${
                    exportTrackMode === 'mix'
                      ? 'bg-cyan-600 dark:bg-amber-500 text-white dark:text-slate-950'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Bản Mix
                </button>
                <button
                  type="button"
                  onClick={() => onChangeExportTrackMode('voice')}
                  className={`px-2 py-0.5 rounded-md font-semibold transition-colors ${
                    exportTrackMode === 'voice'
                      ? 'bg-cyan-600 dark:bg-amber-500 text-white dark:text-slate-950'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Chỉ giọng đọc
                </button>
              </div>
            ) : (
              <span className="text-slate-500 dark:text-slate-400">
                Âm thanh: Bản Mix Khmer
              </span>
            )}

            {!(exportTrackMode === 'mix' && hasOriginalVideoAudioMixed) ? (
              <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
                <span>Âm gốc:</span>
                <input
                  type="range"
                  data-testid="export-orig-volume-slider"
                  min={0}
                  max={30}
                  step={1}
                  value={Math.min(30, Math.max(0, originalAudioPercent))}
                  onChange={(e) => onChangeOriginalAudioPercent(Number(e.target.value))}
                  aria-label="Âm lượng tiếng video gốc khi ghép (0% đến 30%)"
                  className="w-16 studio-slider"
                />
                <span className="font-mono tabular-nums w-7 text-right">
                  {Math.min(30, Math.max(0, originalAudioPercent))}%
                </span>
              </label>
            ) : null}
          </div>

          {exportTrackMode === 'mix' && hasOriginalVideoAudioMixed ? (
            <p
              data-testid="original-audio-already-mixed-notice"
              className="flex items-start gap-1.5 rounded-lg bg-emerald-50/90 dark:bg-emerald-500/10 border border-emerald-300/60 dark:border-emerald-500/30 px-2.5 py-1.5 text-[10.5px] text-emerald-800 dark:text-emerald-200 leading-snug"
            >
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              <span>
                Âm thanh gốc của video đã được giữ &amp; tự động thay thoại khớp mốc từ bảng Mixer
              </span>
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Compact Absolute CFR Frame-Sync Lock Option */}
      {onToggleForceCfrSync ? (
        <label className="flex items-start gap-2 rounded-lg bg-slate-50/90 dark:bg-slate-950/60 border border-slate-200 dark:border-white/10 px-2.5 py-2 cursor-pointer select-none">
          <input
            type="checkbox"
            data-testid="force-cfr-sync-checkbox"
            checked={forceCfrSync}
            onChange={(e) => onToggleForceCfrSync(e.target.checked)}
            disabled={isExportingVideo}
            className="h-3.5 w-3.5 mt-0.5 accent-cyan-600 dark:accent-cyan-400 rounded shrink-0"
          />
          <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 leading-snug">
            Khóa đồng bộ khung hình tuyệt đối (chống lệch tiếng trên video TikTok/iPhone VFR)
          </span>
        </label>
      ) : null}

      {/* 2. Primary CTA Button: Ghép & Xuất Video (.MP4) */}
      {!hidePrimaryExportButton ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="export-video-button"
              onClick={onExportVideo}
              disabled={!canStartExport}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 dark:bg-cyan-500 dark:hover:bg-cyan-400 disabled:opacity-50 disabled:cursor-not-allowed text-white dark:text-slate-950 font-bold text-xs shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
            >
              {isExportingVideo ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  <span>Đang ghép Video... {exportProgressPercent}%</span>
                </>
              ) : (
                <>
                  <Film className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Ghép &amp; Xuất Video (.MP4)</span>
                </>
              )}
            </button>

            {isExportingVideo ? (
              <button
                type="button"
                onClick={onCancelExport}
                className="px-3 py-2.5 rounded-xl bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors shrink-0"
              >
                Hủy
              </button>
            ) : null}
          </div>

          {/* Live Export Progress Bar */}
          {isExportingVideo ? (
            <div className="space-y-1">
              <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-cyan-500 transition-all duration-200"
                  style={{ width: `${Math.max(4, Math.min(100, exportProgressPercent))}%` }}
                />
              </div>
              <p className="text-[11px] text-cyan-700 dark:text-cyan-300 text-center">
                {exportProgressLabel}
              </p>
            </div>
          ) : !hasVideoSource ? (
            <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">
              Tải lên file Video ở Bước 1 (tab Kéo thả Video) và tạo bản thu Khmer để ghép xuất video.
            </p>
          ) : !hasActiveAudio ? (
            <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">
              Bấm &ldquo;Tạo lồng tiếng &amp; Mix âm thanh&rdquo; trước để có file âm thanh Khmer ghép vào video.
            </p>
          ) : null}

          {exportError ? (
            <div
              role="alert"
              data-testid="video-export-error"
              className="flex items-start gap-1.5 rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/35 px-2.5 py-2 text-[11px] text-red-700 dark:text-red-300"
            >
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{exportError}</span>
            </div>
          ) : null}
        </div>
      ) : null}
        </>
      )}

      {/* 3. Exported Video Preview Card + Persistent "Lưu vào thư mục / Tải xuống" Button */}
      {exportedVideo ? (
        <div
          data-testid="exported-video-preview-card"
          className="rounded-xl bg-slate-50 dark:bg-slate-950/75 border border-emerald-500/40 p-3 space-y-2.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <CheckCircle2
                  className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0"
                  aria-hidden="true"
                />
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                  Video thành phẩm đã sẵn sàng
                </span>
              </div>
              <p
                title={exportedVideo.fileName}
                className="text-[10px] font-mono text-slate-600 dark:text-slate-300 truncate mt-0.5"
              >
                {exportedVideo.fileName}
              </p>
              <p className="text-[10px] font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                {formatVideoFileSize(exportedVideo.sizeBytes)}
                {isAdmin
                  ? exportedVideo.muxMode === 'webcodecs_1pass'
                    ? ' · Hardsub GPU (WebCodecs 1-Pass)'
                    : exportedVideo.muxMode === 'webcodecs_ffmpeg_mux'
                      ? ' · Hardsub GPU (WebCodecs)'
                      : exportedVideo.muxMode === 'ffmpeg_hardsub'
                        ? ' · Hardsub FFmpeg'
                        : exportedVideo.engine === 'ffmpeg'
                          ? exportedVideo.muxMode === 'ultrafast_transcode'
                            ? ' · FFmpeg (libx264 ultrafast)'
                            : ' · FFmpeg (-c:v copy)'
                          : exportedVideo.engine === 'browser_fallback'
                            ? ' · Trình duyệt gốc'
                            : ''
                  : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={onClearExportedVideo}
              aria-label="Đóng khung xem lại video thành phẩm"
              title="Đóng khung xem lại & giải phóng bộ nhớ"
              className="p-1 rounded-md text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors shrink-0"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="rounded-lg overflow-hidden bg-black border border-slate-200 dark:border-white/10">
            <video
              src={exportedVideo.url}
              controls
              playsInline
              className="w-full max-h-[210px] object-contain"
            />
          </div>

          {exportedVideo.savedMode === 'folder' && exportedVideo.savedFolderName ? (
            <p className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
              <FolderOpen className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">
                Đã tự động lưu vào thư mục <strong>{exportedVideo.savedFolderName}</strong>
              </span>
            </p>
          ) : exportedVideo.savedMode === 'downloads' ? (
            <p className="flex items-center gap-1.5 text-[11px] font-medium text-cyan-700 dark:text-cyan-300">
              <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Đã tự động tải về thư mục Downloads</span>
            </p>
          ) : null}

          <button
            type="button"
            data-testid="save-exported-video-again-button"
            onClick={onSaveExportedVideoAgain}
            disabled={isSavingCopy}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-bold transition-colors"
          >
            {isSavingCopy ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                Đang lưu bản sao...
              </>
            ) : folderName ? (
              <>
                <FolderCheck className="w-3.5 h-3.5" aria-hidden="true" />
                Lưu vào thư mục / Tải xuống
              </>
            ) : (
              <>
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Lưu vào thư mục / Tải xuống
              </>
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
};
