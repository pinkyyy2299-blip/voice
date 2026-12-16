import React, { useState } from 'react';
import {
  AlertTriangle,
  AudioWaveform,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Download,
  HardDrive,
  Loader2,
  Mic,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type {
  MixerSettings,
  RecordingHistoryItem,
  RecordingTake,
  ThemeMode,
  VoiceMode,
} from '../types';
import {
  formatTimecode,
  type TtsApiCallEstimate,
} from '../utils/scriptHelpers';
import { MAX_RECORDING_HISTORY } from '../utils/recordingHistoryHelpers';
import {
  WaveformPlayerCard,
  type WaveformPlaySignal,
} from './WaveformPlayerCard';
import { VideoExportSection } from './VideoExportSection';
import type {
  ExportedVideoAsset,
  FolderPermissionState,
} from '../utils/autoSaveFolder';

export interface RenderPanelVideoExportProps {
  videoFileName?: string;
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
  exportedVideo: ExportedVideoAsset | null;
  isSavingCopy: boolean;
  onSaveExportedVideoAgain: () => void;
  onClearExportedVideo: () => void;
}

interface RenderAndHistoryPanelProps {
  voiceMode: VoiceMode;
  theme: ThemeMode;
  settings: MixerSettings;
  apiEstimate: TtsApiCallEstimate;
  mediaDurationSec: number | null;
  hasVideoSource: boolean;
  onOpenSyncVideoPreview: () => void;
  onUpdateSettings: (patch: Partial<MixerSettings>) => void;
  onRenderMix: () => void;
  isRendering: boolean;
  canRender: boolean;
  statusMessage?: string;
  activeTake: RecordingTake | null;
  history: RecordingHistoryItem[];
  isLoadingHistory?: boolean;
  playingHistoryTakeId: string | null;
  waveformPlaySignal: WaveformPlaySignal | null;
  onWaveformPlaybackChange: (takeId: string, isPlaying: boolean) => void;
  onSelectTake: (take: RecordingHistoryItem) => void;
  onPlayPauseTake: (take: RecordingHistoryItem) => void;
  onDownloadTake: (take: RecordingHistoryItem, variant: 'mix' | 'voice') => void;
  onRestoreScript: (take: RecordingHistoryItem) => void;
  onRenameTake: (id: string, nextTitle: string) => void;
  onDeleteTake: (id: string) => void;
  onClearAllTakes: () => void;
  videoExport: RenderPanelVideoExportProps;
  // Commercial Plan Gating
  isCreationLocked?: boolean;
  canExportMp4?: boolean;
  canUseAutoSaveFolder?: boolean;
  isPlanExpired?: boolean;
  onOpenUpgradeModal?: () => void;
  isAdmin?: boolean;
  collapsibleInStep3?: boolean;
}

export const RenderAndHistoryPanel: React.FC<RenderAndHistoryPanelProps> = React.memo(({
  voiceMode,
  theme,
  settings,
  apiEstimate,
  mediaDurationSec,
  hasVideoSource,
  onOpenSyncVideoPreview,
  onUpdateSettings,
  onRenderMix,
  isRendering,
  canRender,
  statusMessage,
  activeTake,
  history,
  isLoadingHistory,
  playingHistoryTakeId,
  waveformPlaySignal,
  onWaveformPlaybackChange,
  onSelectTake,
  onPlayPauseTake,
  onDownloadTake,
  onRestoreScript,
  onRenameTake,
  onDeleteTake,
  onClearAllTakes,
  videoExport,
  isCreationLocked = false,
  canExportMp4 = true,
  canUseAutoSaveFolder = true,
  isPlanExpired = false,
  onOpenUpgradeModal,
  isAdmin = false,
  collapsibleInStep3 = false,
}) => {
  const isSplitMode = settings.synthesisMode === 'segmented';
  const isTimeSync = settings.videoTimeSync;
  const usesMultipleCalls = apiEstimate.requestCount > 1;

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<string>('');
  const [downloadMenuId, setDownloadMenuId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState<boolean>(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(!collapsibleInStep3);

  const startRename = (item: RecordingHistoryItem) => {
    setEditingId(item.id);
    setEditingDraft(item.title);
    setDownloadMenuId(null);
  };

  const commitRename = () => {
    if (!editingId) return;
    const trimmed = editingDraft.trim();
    if (trimmed) {
      onRenameTake(editingId, trimmed);
    }
    setEditingId(null);
    setEditingDraft('');
  };

  const cancelRename = () => {
    setEditingId(null);
    setEditingDraft('');
  };

  return (
    <section
      id="render-studio"
      aria-labelledby="heading-render"
      className="scroll-mt-20 rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-[0_12px_36px_rgba(2,6,23,0.4)] overflow-hidden transition-colors"
    >
      <div
        className={`px-4 py-3.5 flex items-center justify-between gap-2 ${
          isDrawerOpen ? 'border-b border-slate-200/80 dark:border-white/10' : ''
        }`}
      >
        <div className="min-w-0">
          <h2
            id="heading-render"
            className="text-sm font-bold text-slate-900 dark:text-white truncate"
          >
            Thành phẩm MP4, Thư mục lưu &amp; Lịch sử ({history.length}/{MAX_RECORDING_HISTORY})
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
            {videoExport.exportedVideo
              ? `Đã xuất: ${videoExport.exportedVideo.fileName}`
              : isTimeSync
                ? 'Khớp chuẩn mốc thời gian Video • Lưu tự động tối đa 10 bản thu'
                : 'Quản lý file WAV, thư mục tự động lưu và lịch sử bản thu'}
          </p>
        </div>

        {collapsibleInStep3 ? (
          <button
            type="button"
            data-testid="toggle-step3-history-drawer"
            onClick={() => setIsDrawerOpen((v) => !v)}
            aria-expanded={isDrawerOpen}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-[#16213A] hover:bg-slate-200 dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-cyan-200 transition-colors whitespace-nowrap shrink-0"
          >
            <span>{isDrawerOpen ? 'Thu gọn' : 'Mở rộng'}</span>
            {isDrawerOpen ? (
              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
        ) : null}
      </div>

      {isDrawerOpen ? (
        <div className="p-4 space-y-4">

      {/* Prominent Video Time-Sync Toggle Card */}
      <div
        className={`rounded-xl border p-3 space-y-2.5 transition-colors ${
          isTimeSync
            ? 'bg-cyan-50/80 dark:bg-cyan-500/10 border-cyan-500/50 dark:border-cyan-400/45'
            : 'bg-slate-50/80 dark:bg-slate-800/60 border-slate-200 dark:border-white/10'
        }`}
      >
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <label
              htmlFor="video-time-sync-toggle"
              className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-slate-100 cursor-pointer"
            >
              <Clock
                className={`w-3.5 h-3.5 shrink-0 ${
                  isTimeSync
                    ? 'text-cyan-600 dark:text-cyan-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
                aria-hidden="true"
              />
              <span>Khớp chuẩn mốc thời gian Video (Video Time-Sync)</span>
            </label>
            <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5 leading-relaxed">
              Tự cắt im lặng thừa, đặt từng câu đúng mốc <span className="font-mono">startTime</span> và xuất WAV khớp từ <span className="font-mono">00:00</span> cho CapCut/Premiere.
            </p>
          </div>
          <button
            id="video-time-sync-toggle"
            type="button"
            role="switch"
            aria-checked={isTimeSync}
            data-testid="video-time-sync-toggle"
            onClick={() => onUpdateSettings({ videoTimeSync: !isTimeSync })}
            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors mt-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
              isTimeSync
                ? 'bg-cyan-600 dark:bg-cyan-500 border-cyan-600 dark:border-cyan-400'
                : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
            }`}
          >
            <span
              aria-hidden="true"
              className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                isTimeSync ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>

        {/* Auto-Fit Speed & Anti-Overlap Sub-Option when Video Time-Sync is ON */}
        {isTimeSync ? (
          <div className="pt-2 border-t border-cyan-500/20 dark:border-cyan-400/20 space-y-2">
            <label className="flex items-start justify-between gap-2.5 cursor-pointer">
              <div className="min-w-0">
                <span className="block text-[11px] font-semibold text-slate-800 dark:text-slate-100">
                  Tự co tốc độ giữ nguyên cao độ giọng (tối đa 1.4x)
                </span>
                <span className="block text-[10px] text-slate-500 dark:text-slate-400 leading-snug">
                  Tự động nén mượt câu quá dài giữ nguyên tông giọng để không bị tràn hoặc chồng tiếng sang câu kế tiếp.
                </span>
              </div>
              <input
                type="checkbox"
                data-testid="auto-fit-slot-checkbox"
                checked={settings.autoFitToSlot}
                onChange={(e) =>
                  onUpdateSettings({ autoFitToSlot: e.target.checked })
                }
                className="h-3.5 w-3.5 mt-0.5 accent-cyan-600 dark:accent-cyan-400 rounded shrink-0"
              />
            </label>

            {mediaDurationSec && mediaDurationSec > 0 ? (
              <p className="text-[11px] font-mono tabular-nums text-cyan-800 dark:text-cyan-300">
                Độ dài Video gốc: <strong>{formatTimecode(mediaDurationSec)}</strong>
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Quota-Saving Toggle (Classic Mode) + Smart Cache / API Cost Indicator */}
      {!isTimeSync || (isAdmin && canRender) ? (
        <div className="rounded-xl bg-slate-50/80 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 p-3 space-y-2">
          {!isTimeSync ? (
            <label className="flex items-start justify-between gap-2.5 cursor-pointer">
              <div className="min-w-0">
                <span className="block text-xs font-semibold text-slate-800 dark:text-slate-100">
                  Tách từng câu để tinh chỉnh nhịp đọc
                </span>
                <span className="block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                  {isAdmin ? (
                    <>
                      Tắt (mặc định): Gộp toàn bộ kịch bản vào <strong>1 lượt gọi API</strong> duy nhất. Bật: Gọi riêng từng câu để điều chỉnh khoảng nghỉ giữa các đoạn.
                    </>
                  ) : (
                    'Tắt (mặc định): Đọc liền mạch tự nhiên cả đoạn. Bật: Tách riêng từng câu để điều chỉnh khoảng nghỉ.'
                  )}
                </span>
              </div>
              <input
                type="checkbox"
                checked={isSplitMode}
                onChange={(e) =>
                  onUpdateSettings({
                    synthesisMode: e.target.checked ? 'segmented' : 'seamless',
                  })
                }
                className="h-4 w-4 mt-0.5 accent-amber-500 rounded shrink-0"
              />
            </label>
          ) : null}

          {/* Clear API Request & Smart Cache Indicator (Admin Only) */}
          {isAdmin && canRender ? (
            <div
              data-testid="api-cost-indicator"
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium border ${
                apiEstimate.requestCount === 0
                  ? 'bg-emerald-50 dark:bg-emerald-500/12 border-emerald-300 dark:border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
                  : usesMultipleCalls
                    ? 'bg-amber-50 dark:bg-amber-500/12 border-amber-300 dark:border-amber-500/40 text-amber-800 dark:text-amber-200'
                    : 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/35 text-emerald-700 dark:text-emerald-300'
              }`}
            >
              {apiEstimate.requestCount === 0 ? (
                <>
                  <Database className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Dùng lại 100% cache ({apiEstimate.cachedLineCount} câu) · <strong>0 lượt gọi API</strong>
                  </span>
                </>
              ) : usesMultipleCalls ? (
                <>
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Sẽ dùng <strong>{apiEstimate.requestCount} lượt gọi API</strong>
                    {apiEstimate.cachedLineCount > 0
                      ? ` (đã lưu sẵn ${apiEstimate.cachedLineCount} câu)`
                      : isTimeSync
                        ? ' (tách từng câu để khớp mốc giờ)'
                        : !isSplitMode && apiEstimate.hasSingleModeOverride
                          ? ' (do có đoạn đổi giọng riêng)'
                          : ''}
                  </span>
                </>
              ) : (
                <>
                  <Zap className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {apiEstimate.cachedLineCount > 0 ? (
                      <>
                        Chỉ gọi <strong>1 lượt API</strong> (tái sử dụng {apiEstimate.cachedLineCount} câu từ cache)
                      </>
                    ) : (
                      <>
                        Tiết kiệm hạn mức: <strong>Chỉ dùng 1 lượt gọi API</strong>
                      </>
                    )}
                  </span>
                </>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Prominent Subtle-Gradient Render CTA */}
      <div className="space-y-1.5">
        <button
          type="button"
          data-testid="render-mix-button"
          onClick={onRenderMix}
          disabled={isRendering || !canRender || isCreationLocked}
          className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 disabled:opacity-55 disabled:cursor-not-allowed text-slate-950 font-bold text-sm shadow-md shadow-amber-500/15 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          {isRendering ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              Đang tổng hợp &amp; Mix âm thanh...
            </>
          ) : isCreationLocked ? (
            <>
              <Mic className="w-4 h-4" aria-hidden="true" />
              Gói đã hết hạn — Gia hạn để tạo mới
            </>
          ) : (
            <>
              <Mic className="w-4 h-4" aria-hidden="true" />
              {isTimeSync
                ? 'Tạo lồng tiếng khớp Video & Xuất WAV'
                : 'Tạo lồng tiếng & Mix âm thanh'}
            </>
          )}
        </button>
        {isRendering && statusMessage ? (
          <p className="text-[11px] text-cyan-700 dark:text-amber-300 text-center">
            {statusMessage}
          </p>
        ) : isCreationLocked ? (
          <p className="text-[11px] text-amber-700 dark:text-amber-300 text-center">
            Bạn vẫn có thể nghe &amp; tải lại toàn bộ bản thu .WAV trong Lịch sử bên dưới.
          </p>
        ) : !canRender ? (
          <p
            data-testid="render-empty-hint"
            className="text-[11px] text-slate-500 dark:text-slate-400 text-center"
          >
            Vui lòng thêm hoặc dịch ít nhất 1 đoạn lời thoại tiếng Khmer ở Bước 3 để tạo âm thanh.
          </p>
        ) : null}
      </div>

      {/* Active Waveform Player or Empty State */}
      {activeTake ? (
        <WaveformPlayerCard
          take={activeTake}
          theme={theme}
          hasVideoSource={hasVideoSource}
          onOpenSyncVideoPreview={onOpenSyncVideoPreview}
          externalPlaySignal={waveformPlaySignal}
          onPlaybackStateChange={onWaveformPlaybackChange}
        />
      ) : (
        <div className="rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-dashed border-slate-300 dark:border-white/15 p-5 text-center space-y-1.5">
          <AudioWaveform
            className="w-6 h-6 text-slate-400 dark:text-slate-500 mx-auto"
            aria-hidden="true"
          />
          <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
            Chưa có bản thu nào đang chọn
          </p>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 max-w-xs mx-auto">
            Bấm &ldquo;{isTimeSync ? 'Tạo lồng tiếng khớp Video & Xuất WAV' : 'Tạo lồng tiếng & Mix âm thanh'}&rdquo; để xem sóng âm, tự lưu vào lịch sử và tải file{' '}
            {isAdmin ? 'WAV 16-bit PCM' : 'âm thanh .WAV chất lượng cao'}.
          </p>
        </div>
      )}

      {/* Video Muxing Export + Auto-Save Folder Module */}
      <VideoExportSection
        hasVideoSource={hasVideoSource}
        hasActiveAudio={Boolean(activeTake)}
        hasVoiceOnlyAudio={Boolean(activeTake?.hasVoiceOnlyAudio || activeTake?.voiceOnlyBlob)}
        hasOriginalVideoAudioMixed={Boolean(activeTake?.hasOriginalVideoAudioMixed)}
        canExportMp4={canExportMp4}
        canUseAutoSaveFolder={canUseAutoSaveFolder}
        isPlanExpired={isPlanExpired}
        onOpenUpgradeModal={onOpenUpgradeModal}
        isAdmin={isAdmin}
        {...videoExport}
      />

      {/* Persistent IndexedDB History (Up to 10 Most Recent Recordings) */}
      <div
        data-testid="persistent-history-section"
        className="pt-3 border-t border-slate-200 dark:border-white/10 space-y-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <HardDrive
              className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400 shrink-0"
              aria-hidden="true"
            />
            <h3
              data-testid="history-count-heading"
              className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate"
            >
              Lịch sử bản thu ({history.length}/{MAX_RECORDING_HISTORY})
            </h3>
          </div>

          {history.length > 0 && !confirmClearAll ? (
            <button
              type="button"
              data-testid="clear-all-history-button"
              onClick={() => setConfirmClearAll(true)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-500/10 border border-transparent hover:border-red-500/25 transition-colors whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3 h-3" aria-hidden="true" />
              Xóa tất cả
            </button>
          ) : null}
        </div>

        {/* Safe Inline Clear-All Confirmation Bar */}
        {confirmClearAll && history.length > 0 ? (
          <div
            role="alertdialog"
            aria-label="Xác nhận xóa toàn bộ lịch sử bản thu"
            data-testid="confirm-clear-all-bar"
            className="rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/35 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2"
          >
            <span className="text-[11px] font-medium text-red-800 dark:text-red-200">
              Xóa vĩnh viễn cả {history.length} bản thu đã lưu?
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="cancel-clear-all-button"
                onClick={() => setConfirmClearAll(false)}
                className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                Hủy
              </button>
              <button
                type="button"
                data-testid="confirm-clear-all-button"
                onClick={() => {
                  setConfirmClearAll(false);
                  setDownloadMenuId(null);
                  setEditingId(null);
                  onClearAllTakes();
                }}
                className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white text-[11px] font-semibold transition-colors"
              >
                Xác nhận xóa
              </button>
            </div>
          </div>
        ) : null}

        {isLoadingHistory ? (
          <div className="flex items-center gap-2 py-4 justify-center text-xs text-slate-500 dark:text-slate-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            <span>Đang tải lịch sử bản thu đã lưu...</span>
          </div>
        ) : history.length === 0 ? (
          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
            Lưu bền vững tối đa 10 bản thu WAV gần nhất trên trình duyệt (kể cả khi tải lại trang F5) kèm kịch bản để nạp lại chỉnh sửa bất cứ lúc nào.
          </p>
        ) : (
          <ul
            data-testid="history-list"
            className="max-h-[340px] overflow-y-auto studio-scroll space-y-2 pr-0.5"
          >
            {history.map((item) => {
              const isSelected = activeTake?.id === item.id;
              const isPlayingThis = playingHistoryTakeId === item.id;
              const isEditing = editingId === item.id;
              const hasVoiceOnly = Boolean(item.hasVoiceOnlyAudio);
              const isDownloadOpen = downloadMenuId === item.id;

              return (
                <li
                  key={item.id}
                  data-testid="history-take-card"
                  className={`rounded-xl border p-2.5 space-y-2 transition-colors ${
                    isSelected
                      ? 'bg-cyan-50/70 dark:bg-amber-500/10 border-cyan-500/50 dark:border-amber-500/45'
                      : 'bg-slate-50/80 dark:bg-slate-950/50 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
                  }`}
                >
                  {/* Title Row + Inline Rename */}
                  {isEditing ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        commitRename();
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <label htmlFor={`rename-input-${item.id}`} className="sr-only">
                        Tên mới cho bản thu
                      </label>
                      <input
                        id={`rename-input-${item.id}`}
                        data-testid="rename-take-input"
                        type="text"
                        autoFocus
                        maxLength={80}
                        value={editingDraft}
                        onChange={(e) => setEditingDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            cancelRename();
                          }
                        }}
                        className="flex-1 min-w-0 rounded-lg bg-white dark:bg-slate-900 border border-cyan-500 dark:border-amber-500 px-2 py-1 text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none"
                      />
                      <button
                        type="submit"
                        data-testid="save-rename-button"
                        aria-label="Lưu tên mới"
                        title="Lưu tên mới"
                        className="p-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-colors shrink-0"
                      >
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={cancelRename}
                        aria-label="Hủy đổi tên"
                        title="Hủy đổi tên"
                        className="p-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-300 dark:hover:bg-slate-700 transition-colors shrink-0"
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </form>
                  ) : (
                    <div className="flex items-start justify-between gap-1.5">
                      <button
                        type="button"
                        onClick={() => onSelectTake(item)}
                        className="flex-1 min-w-0 text-left group"
                      >
                        <span
                          data-testid="history-take-title"
                          className={`block text-xs font-bold truncate transition-colors ${
                            isSelected
                              ? 'text-cyan-800 dark:text-amber-200'
                              : 'text-slate-900 dark:text-slate-100 group-hover:text-cyan-700 dark:group-hover:text-amber-200'
                          }`}
                        >
                          {item.title}
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid="rename-take-button"
                        onClick={() => startRename(item)}
                        aria-label={`Đổi tên bản thu ${item.title}`}
                        title="Đổi tên bản thu"
                        className="p-1 rounded-md text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors shrink-0"
                      >
                        <Pencil className="w-3 h-3" aria-hidden="true" />
                      </button>
                    </div>
                  )}

                  {/* Metadata Row: Timestamp, MM:SS Duration, Voice Mode Tag */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {item.createdAt}
                    </span>
                    <span className="text-slate-300 dark:text-slate-600">·</span>
                    <span className="font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-200">
                      {item.duration}
                    </span>
                    <span
                      className={`inline-flex items-center px-1.5 py-0.5 rounded font-semibold border ${
                        item.voiceMode === 'single'
                          ? 'bg-cyan-500/12 border-cyan-500/30 text-cyan-700 dark:text-cyan-300'
                          : 'bg-amber-500/12 border-amber-500/30 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      {item.voiceMode === 'single' ? '1 giọng' : '2 giọng'}
                    </span>
                    {item.videoTimeSync ? (
                      <span className="inline-flex items-center px-1.5 py-0.5 rounded font-medium bg-emerald-500/12 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300">
                        Khớp Video
                      </span>
                    ) : null}
                  </div>

                  {/* 4 Action Buttons: Play/Pause, Download WAV, Restore Script, Delete */}
                  <div className="flex items-center justify-between gap-1 pt-1 border-t border-slate-200/70 dark:border-white/5">
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        data-testid="history-play-button"
                        onClick={() => onPlayPauseTake(item)}
                        aria-label={
                          isPlayingThis
                            ? `Tạm dừng ${item.title}`
                            : `Nghe thử ${item.title}`
                        }
                        title={
                          isPlayingThis
                            ? 'Tạm dừng phát'
                            : 'Phát trực tiếp trên trình phát sóng âm'
                        }
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold border transition-colors whitespace-nowrap ${
                          isPlayingThis
                            ? 'bg-cyan-600 dark:bg-amber-500 text-white dark:text-slate-950 border-transparent'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 hover:border-cyan-500/60 dark:hover:border-amber-500/60'
                        }`}
                      >
                        {isPlayingThis ? (
                          <>
                            <Pause className="w-3 h-3" aria-hidden="true" />
                            Dừng
                          </>
                        ) : (
                          <>
                            <Play className="w-3 h-3 fill-current" aria-hidden="true" />
                            Nghe
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        data-testid="history-download-button"
                        onClick={() => {
                          if (hasVoiceOnly) {
                            setDownloadMenuId(isDownloadOpen ? null : item.id);
                          } else {
                            onDownloadTake(item, 'mix');
                          }
                        }}
                        aria-expanded={hasVoiceOnly ? isDownloadOpen : undefined}
                        aria-label={`Tải xuống WAV cho ${item.title}`}
                        title={
                          hasVoiceOnly
                            ? 'Chọn tải Bản Mix hoặc Chỉ giọng đọc (.WAV)'
                            : 'Tải file hoàn chỉnh (.WAV)'
                        }
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold border transition-colors whitespace-nowrap ${
                          isDownloadOpen
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-white/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10 hover:border-emerald-500/40'
                        }`}
                      >
                        <Download className="w-3 h-3" aria-hidden="true" />
                        .WAV
                      </button>

                      <button
                        type="button"
                        data-testid="history-restore-button"
                        onClick={() => onRestoreScript(item)}
                        aria-label={`Nạp lại kịch bản của ${item.title}`}
                        title="Khôi phục nhân vật và các thẻ thoại Khmer về Bước 2 & Bước 3"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/10 hover:border-cyan-500/40 transition-colors whitespace-nowrap"
                      >
                        <RotateCcw className="w-3 h-3" aria-hidden="true" />
                        Nạp kịch bản
                      </button>
                    </div>

                    <button
                      type="button"
                      data-testid="history-delete-button"
                      onClick={() => {
                        if (downloadMenuId === item.id) setDownloadMenuId(null);
                        if (editingId === item.id) setEditingId(null);
                        onDeleteTake(item.id);
                      }}
                      aria-label={`Xóa bản thu ${item.title}`}
                      title="Xóa bản thu này"
                      className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-500/10 transition-colors shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  {/* Quick Download Picker Strip (Mix vs Voice-Only WAV) */}
                  {isDownloadOpen && hasVoiceOnly ? (
                    <div
                      data-testid="history-download-choices"
                      className="grid grid-cols-2 gap-1.5 pt-1"
                    >
                      <button
                        type="button"
                        data-testid="history-download-mix"
                        onClick={() => {
                          onDownloadTake(item, 'mix');
                          setDownloadMenuId(null);
                        }}
                        className="inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold transition-colors whitespace-nowrap"
                      >
                        <Download className="w-3 h-3" aria-hidden="true" />
                        Bản Mix (.WAV)
                      </button>
                      <button
                        type="button"
                        data-testid="history-download-voice"
                        onClick={() => {
                          onDownloadTake(item, 'voice');
                          setDownloadMenuId(null);
                        }}
                        className="inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition-colors whitespace-nowrap"
                      >
                        <Download className="w-3 h-3" aria-hidden="true" />
                        Chỉ giọng (.WAV)
                      </button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
        </div>
      ) : null}
    </section>
  );
});
RenderAndHistoryPanel.displayName = 'RenderAndHistoryPanel';
