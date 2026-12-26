import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  AudioLines,
  CheckCircle2,
  Code2,
  Cpu,
  FileAudio,
  FileText,
  Film,
  FolderCheck,
  Info,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  Pause,
  Play,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Sparkles,
  Square,
  Trash2,
  Upload,
  User,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  AiSpeakerDetectionBadge,
  ScriptContextId,
  Step1InputTab,
  VoiceMode,
} from '../types';
import { SAMPLE_IDEAS, SCRIPT_CONTEXTS } from '../data/presets';
import {
  formatFileSize,
  isVideoMedia,
  MEDIA_ACCEPT_ATTRIBUTE,
  MEDIA_EXTRACT_THRESHOLD_BYTES,
} from '../audio/mediaExtractor';
import { formatTimecode } from '../utils/scriptHelpers';
import { formatAiDetectionBadgeLabel } from '../utils/speakerDetection';
import {
  BATCH_STATUS_META,
  MAX_BATCH_QUEUE_FILES,
  summarizeBatchQueue,
  type BatchQueueItem,
} from '../utils/batchQueue';
import type { ZeroConfigTrialStatus } from '../services/studioApi';

interface ScriptTranslatorSectionProps {
  voiceMode: VoiceMode;
  onChangeVoiceMode: (mode: VoiceMode) => void;
  isManualVoiceModeLocked?: boolean;
  onUnlockManualVoiceMode?: () => void;
  activeTab: Step1InputTab;
  onChangeTab: (tab: Step1InputTab) => void;
  vietnameseInput: string;
  onVietnameseInputChange: (value: string) => void;
  selectedContext: ScriptContextId;
  onSelectContext: (context: ScriptContextId) => void;
  onTranslate: () => void;
  isTranslating: boolean;
  validationError: string | null;
  scriptTitle: string;
  contextSummary: string;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  // Shared Analysis / Translation Active Model Display
  lastUsedAnalysisModel: string;
  isLoadingModels: boolean;
  onRefreshModels: () => void;
  // AI Auto Speaker Detection State
  aiSpeakerBadge: AiSpeakerDetectionBadge | null;
  isDetectingSpeakers: boolean;
  onRescanSpeakers: () => void;
  // Media Drag & Drop Tab props
  mediaFile: File | null;
  mediaPreviewUrl: string | null;
  mediaDurationSec: number | null;
  onMediaDurationDetected: (durationSec: number) => void;
  mediaError: string | null;
  mediaRawError: string | null;
  isAnalyzingMedia: boolean;
  mediaStepIndex: 1 | 2 | 3 | null;
  mediaStepLabel: string;
  autoAnalyzeOnDrop: boolean;
  onToggleAutoAnalyzeOnDrop: (enabled: boolean) => void;
  autoPilotEnabled?: boolean;
  onToggleAutoPilot?: (enabled: boolean) => void;
  smartVocalRemovalEnabled?: boolean;
  onToggleSmartVocalRemoval?: (enabled: boolean) => void;
  translationQuality?: 'fast' | 'pro';
  onTranslationQualityChange?: (quality: 'fast' | 'pro') => void;
  onRunAutoPilot?: () => void;
  isRunningAutoPilot?: boolean;
  onSelectMediaFile: (file: File) => void;
  onClearMediaFile: () => void;
  onAnalyzeMedia: () => void;
  onRetryMediaAction?: () => void;
  // Commercial Plan Gating
  isCreationLocked?: boolean;
  maxVideoDurationSec?: number | null;
  onOpenUpgradeModal?: () => void;
  isAdmin?: boolean;
  // 0-Config 3-Video Free Trial (server GEMINI_API_KEY only)
  zeroConfigStatus?: ZeroConfigTrialStatus | null;
  hasPersonalApiKey?: boolean;
  effectiveReadyKeyCount?: number;
  onOpenApiKeyModal?: () => void;
  onOpenApiKeyGuide?: () => void;
  // Batch Queue (5-10 videos for Pro / Agency / Admin)
  batchAccessAllowed?: boolean;
  batchAccessReason?: string;
  batchItems?: BatchQueueItem[];
  isBatchRunning?: boolean;
  isBatchPaused?: boolean;
  autoSaveFolderName?: string | null;
  onAddBatchFiles?: (files: File[]) => void;
  onRemoveBatchItem?: (id: string) => void;
  onClearBatchQueue?: () => void;
  onStartBatchQueue?: () => void;
  onRetryFailedBatchItems?: () => void;
  onTogglePauseBatchQueue?: () => void;
  onCancelBatchQueue?: () => void;
  // Workspace view & stepper shortcuts
  viewMode?: 'studio' | 'batch';
  onOpenBatchView?: () => void;
  lineCount?: number;
  onGoToStep2?: () => void;
  onGoToStep3?: () => void;
}

const MODE_CARDS: Array<{
  id: VoiceMode;
  title: string;
  subtitle: string;
  Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
}> = [
  {
    id: 'single',
    title: 'Độc thoại',
    subtitle: 'Đơn thoại · Kể chuyện · Review',
    Icon: User,
  },
  {
    id: 'dual',
    title: 'Đối thoại',
    subtitle: 'Hội thoại · Đối đáp 2–4 nhân vật',
    Icon: Users,
  },
];

const MEDIA_PROGRESS_STEPS: Array<{ step: 1 | 2 | 3; shortLabel: string }> = [
  { step: 1, shortLabel: '1/3 Tách âm thanh' },
  { step: 2, shortLabel: '2/3 AI nghe & dịch Khmer' },
  { step: 3, shortLabel: '3/3 Điền thẻ thoại' },
];

export const ScriptTranslatorSection: React.FC<ScriptTranslatorSectionProps> = ({
  voiceMode,
  onChangeVoiceMode,
  isManualVoiceModeLocked = false,
  onUnlockManualVoiceMode,
  activeTab,
  onChangeTab,
  vietnameseInput,
  onVietnameseInputChange,
  selectedContext,
  onSelectContext,
  onTranslate,
  isTranslating,
  validationError,
  scriptTitle,
  contextSummary,
  lastUsedAnalysisModel,
  isLoadingModels,
  onRefreshModels,
  aiSpeakerBadge,
  isDetectingSpeakers,
  onRescanSpeakers,
  mediaFile,
  mediaPreviewUrl,
  mediaDurationSec,
  onMediaDurationDetected,
  mediaError,
  mediaRawError,
  isAnalyzingMedia,
  mediaStepIndex,
  mediaStepLabel,
  autoAnalyzeOnDrop,
  onToggleAutoAnalyzeOnDrop,
  autoPilotEnabled = false,
  onToggleAutoPilot,
  smartVocalRemovalEnabled = true,
  onToggleSmartVocalRemoval,
  translationQuality = 'fast',
  onTranslationQualityChange,
  onRunAutoPilot,
  isRunningAutoPilot = false,
  onSelectMediaFile,
  onClearMediaFile,
  onAnalyzeMedia,
  onRetryMediaAction,
  isCreationLocked = false,
  maxVideoDurationSec = null,
  onOpenUpgradeModal,
  isAdmin = false,
  zeroConfigStatus = null,
  hasPersonalApiKey = false,
  effectiveReadyKeyCount,
  onOpenApiKeyModal,
  onOpenApiKeyGuide,
  batchAccessAllowed = false,
  batchAccessReason,
  batchItems = [],
  isBatchRunning = false,
  isBatchPaused = false,
  autoSaveFolderName = null,
  onAddBatchFiles,
  onRemoveBatchItem,
  onClearBatchQueue,
  onStartBatchQueue,
  onRetryFailedBatchItems,
  onTogglePauseBatchQueue,
  onCancelBatchQueue,
  viewMode = 'studio',
  onOpenBatchView,
  lineCount = 0,
  onGoToStep2,
  onGoToStep3,
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const [showMediaRawError, setShowMediaRawError] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const batchFileInputRef = useRef<HTMLInputElement | null>(null);
  const lastFilePickerOpenRef = useRef<number>(0);

  const openMediaFilePicker = (e?: React.SyntheticEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (isAnalyzingMedia || isBatchRunning) return;
    const now = Date.now();
    if (now - lastFilePickerOpenRef.current < 450) return;
    lastFilePickerOpenRef.current = now;
    fileInputRef.current?.click();
  };

  const openBatchFilePicker = (e?: React.SyntheticEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (!batchAccessAllowed) {
      onOpenUpgradeModal?.();
      return;
    }
    batchFileInputRef.current?.click();
  };

  useEffect(() => {
    setShowMediaRawError(false);
  }, [mediaError, mediaRawError]);

  const activeContext =
    SCRIPT_CONTEXTS.find((c) => c.id === selectedContext) ?? SCRIPT_CONTEXTS[0];
  const modeSamples = SAMPLE_IDEAS.filter((preset) => preset.voiceMode === voiceMode);
  const isBusy = isTranslating || isAnalyzingMedia || isBatchRunning;
  const effectiveModelLabel = lastUsedAnalysisModel;
  const batchSummary = summarizeBatchQueue(batchItems);

  const isSelectedVideo = mediaFile
    ? isVideoMedia(mediaFile.name, mediaFile.type)
    : false;
  const willAutoExtract = Boolean(
    mediaFile && mediaFile.size > MEDIA_EXTRACT_THRESHOLD_BYTES
  );

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (isAnalyzingMedia || isBatchRunning) return;
    const droppedFiles = Array.from(e.dataTransfer.files ?? []);
    if (droppedFiles.length === 0) return;
    if (viewMode === 'batch' && onAddBatchFiles) {
      onAddBatchFiles(droppedFiles);
      return;
    }
    if ((droppedFiles.length > 1 || batchItems.length > 0) && onAddBatchFiles) {
      onAddBatchFiles(droppedFiles);
      onOpenBatchView?.();
      return;
    }
    onSelectMediaFile(droppedFiles[0]);
  };

  const showPaidByokBanner = Boolean(
    !hasPersonalApiKey &&
      !isAdmin &&
      zeroConfigStatus &&
      zeroConfigStatus.requiresByok
  );

  const safeGuideVideoUrl =
    typeof zeroConfigStatus?.guideVideoUrl === 'string' &&
    /^https?:\/\//i.test(zeroConfigStatus.guideVideoUrl.trim()) &&
    zeroConfigStatus.guideVideoUrl.trim().length <= 500
      ? zeroConfigStatus.guideVideoUrl.trim()
      : null;

  const showZeroConfigBanner = Boolean(
    !showPaidByokBanner &&
      !hasPersonalApiKey &&
      !isAdmin &&
      zeroConfigStatus &&
      zeroConfigStatus.enabled &&
      !zeroConfigStatus.exempt
  );

  const handlePrimaryProcessClick = () => {
    if (activeTab === 'text') {
      onTranslate();
      return;
    }
    if (!mediaFile) {
      openMediaFilePicker();
      return;
    }
    if (autoPilotEnabled && onRunAutoPilot) {
      onRunAutoPilot();
      return;
    }
    onAnalyzeMedia();
  };

  // Shared Batch Queue UI block (used in dedicated Batch view)
  const renderBatchWorkspace = () => (
    <section
      id="batch-queue-workspace"
      data-testid="batch-workspace-section"
      aria-labelledby="heading-batch-workspace"
      className="space-y-5"
    >
      <input
        ref={batchFileInputRef}
        type="file"
        multiple
        accept={MEDIA_ACCEPT_ATTRIBUTE}
        aria-label="Chọn nhiều file Video hoặc Âm thanh cho hàng đợi Batch"
        data-testid="batch-media-file-input"
        className="hidden"
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const inputEl = e.currentTarget;
          const chosenFiles = Array.from(inputEl.files ?? []);
          inputEl.value = '';
          if (chosenFiles.length > 0 && onAddBatchFiles) {
            onAddBatchFiles(chosenFiles);
          }
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1
            id="heading-batch-workspace"
            className="text-lg sm:text-xl font-extrabold tracking-tight text-slate-900 dark:text-white"
          >
            Xử lý hàng loạt · Batch {MAX_BATCH_QUEUE_FILES} video
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Tự động phân tích, dịch khẩu ngữ Khmer, lồng tiếng và xuất MP4 liên tiếp cho tối đa {MAX_BATCH_QUEUE_FILES} video mỗi lượt.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <FolderCheck className="w-4 h-4 text-emerald-500 shrink-0" aria-hidden="true" />
          <span>
            Đích lưu:{' '}
            <strong className="text-slate-800 dark:text-slate-200">
              {autoSaveFolderName ? autoSaveFolderName : 'Downloads'}
            </strong>
          </span>
        </div>
      </div>

      {!batchAccessAllowed ? (
        <div
          data-testid="batch-queue-locked-banner"
          className="rounded-2xl border border-amber-300/80 dark:border-amber-500/35 bg-amber-50/75 dark:bg-amber-500/10 p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3 min-w-0 flex-1">
            <span className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
              <Lock className="w-5 h-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-bold text-slate-900 dark:text-white">
                Tính năng Batch 5–10 video dành cho gói Pro / Agency
              </p>
              <p className="text-xs text-amber-900/90 dark:text-amber-200/90 mt-1 leading-relaxed">
                {batchAccessReason ||
                  'Nâng cấp lên gói Pro hoặc Agency để kéo thả và xử lý tự động tới 10 video liên tiếp mà không cần chờ từng file.'}
              </p>
            </div>
          </div>
          {onOpenUpgradeModal ? (
            <button
              type="button"
              data-testid="batch-upgrade-button"
              onClick={onOpenUpgradeModal}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold transition-colors whitespace-nowrap shrink-0"
            >
              <Sparkles className="w-4 h-4" aria-hidden="true" />
              <span>Nâng cấp mở khóa Batch</span>
            </button>
          ) : null}
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.45fr)_minmax(300px,1fr)] gap-6 items-start">
          {/* Left: Dropzone + Queue List */}
          <div className="space-y-4">
            <div
              role="button"
              tabIndex={0}
              data-testid="batch-dropzone"
              onDragOver={handleDragOver}
              onDragEnter={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              onClick={(e) => openBatchFilePicker(e)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') openBatchFilePicker(e);
              }}
              className={`rounded-2xl border-2 border-dashed p-8 text-center cursor-pointer transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                isDragging
                  ? 'border-cyan-400 bg-cyan-500/10'
                  : 'border-slate-300 dark:border-white/15 bg-white dark:bg-[#111A2E] hover:border-cyan-500 dark:hover:border-cyan-400/60'
              }`}
            >
              <div className="w-12 h-12 rounded-2xl bg-cyan-500/12 text-cyan-600 dark:text-[#22D3EE] flex items-center justify-center mx-auto mb-3">
                <Layers className="w-6 h-6" aria-hidden="true" />
              </div>
              <p className="text-sm font-bold text-slate-900 dark:text-white">
                Kéo thả 2–{MAX_BATCH_QUEUE_FILES} file Video / Âm thanh vào đây hoặc bấm để chọn
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Hỗ trợ .MP4, .MOV, .WEBM, .MP3, .WAV · Lỗi file lẻ không dừng hàng đợi · Giới hạn API sẽ tạm dừng
              </p>
              <button
                type="button"
                data-testid="batch-select-files-button"
                onClick={(e) => openBatchFilePicker(e)}
                disabled={isBusy}
                className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-cyan-500/12 hover:bg-cyan-500/20 text-cyan-700 dark:text-[#22D3EE] text-xs font-bold transition-colors disabled:opacity-50"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                <span>Chọn nhiều video (tối đa {MAX_BATCH_QUEUE_FILES})</span>
              </button>
            </div>

            {batchItems.length > 0 ? (
              <div
                data-testid="batch-queue-panel"
                className="rounded-2xl border border-slate-200 dark:border-white/10 bg-white dark:bg-[#111A2E]"
              >
                <div
                  data-testid="batch-sticky-toolbar"
                  className="sticky top-14 z-20 rounded-t-2xl px-4 py-3 border-b border-slate-200/80 dark:border-white/10 bg-white/95 dark:bg-[#111A2E]/95 backdrop-blur-md flex flex-wrap items-center justify-between gap-2.5"
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <h2 className="font-bold text-slate-900 dark:text-white">
                      Hàng đợi ({batchItems.length}/{MAX_BATCH_QUEUE_FILES})
                    </h2>
                    <span className="font-mono tabular-nums text-emerald-700 dark:text-emerald-300 font-semibold">
                      · {batchSummary.done} xong
                    </span>
                    {batchSummary.error > 0 ? (
                      <span className="font-mono tabular-nums text-rose-600 dark:text-rose-400 font-semibold">
                        · {batchSummary.error} lỗi
                      </span>
                    ) : null}
                    {isBatchPaused ? (
                      <span className="font-semibold text-amber-600 dark:text-amber-300">
                        · Đang tạm dừng
                      </span>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {!isBatchRunning ? (
                      <>
                        {onRetryFailedBatchItems && batchSummary.error + batchSummary.canceled > 0 ? (
                          <button
                            type="button"
                            data-testid="batch-retry-failed-button"
                            onClick={onRetryFailedBatchItems}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-400/50 bg-amber-500/15 hover:bg-amber-500/25 text-amber-800 dark:text-amber-200 text-xs font-bold transition-colors"
                          >
                            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>
                              Chạy lại lỗi ({batchSummary.error + batchSummary.canceled})
                            </span>
                          </button>
                        ) : null}
                        {batchItems.length < MAX_BATCH_QUEUE_FILES ? (
                          <button
                            type="button"
                            data-testid="batch-add-more-button"
                            onClick={openBatchFilePicker}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                          >
                            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Thêm file</span>
                          </button>
                        ) : null}
                        {onClearBatchQueue ? (
                          <button
                            type="button"
                            data-testid="batch-clear-button"
                            onClick={onClearBatchQueue}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 hover:text-rose-600 dark:hover:text-rose-400 text-xs font-semibold text-slate-600 dark:text-slate-300 transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Xóa hết</span>
                          </button>
                        ) : null}
                      </>
                    ) : (
                      <>
                        {onTogglePauseBatchQueue ? (
                          <button
                            type="button"
                            data-testid="batch-pause-resume-button"
                            onClick={onTogglePauseBatchQueue}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-400/50 bg-amber-500/15 hover:bg-amber-500/25 text-amber-800 dark:text-amber-200 text-xs font-bold transition-colors"
                          >
                            {isBatchPaused ? (
                              <>
                                <Play className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Tiếp tục</span>
                              </>
                            ) : (
                              <>
                                <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Tạm dừng</span>
                              </>
                            )}
                          </button>
                        ) : null}
                        {onCancelBatchQueue ? (
                          <button
                            type="button"
                            data-testid="batch-cancel-button"
                            onClick={onCancelBatchQueue}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 text-rose-700 dark:text-rose-300 text-xs font-bold transition-colors"
                          >
                            <Square className="w-3 h-3" aria-hidden="true" />
                            <span>Hủy</span>
                          </button>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>

                <div className="divide-y divide-slate-200/70 dark:divide-white/5 max-h-96 overflow-y-auto">
                  {batchItems.map((item, idx) => {
                    const meta = BATCH_STATUS_META[item.status];
                    const badgeToneClass =
                      meta.tone === 'emerald'
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : meta.tone === 'cyan'
                          ? 'text-cyan-700 dark:text-cyan-300'
                          : meta.tone === 'indigo'
                            ? 'text-indigo-700 dark:text-indigo-300'
                            : meta.tone === 'amber'
                              ? 'text-amber-700 dark:text-amber-300'
                              : meta.tone === 'rose'
                                ? 'text-rose-600 dark:text-rose-400'
                                : 'text-slate-500 dark:text-slate-400';
                    const canRemoveItem = !meta.isActive && onRemoveBatchItem;

                    return (
                      <div
                        key={item.id}
                        data-testid="batch-queue-item"
                        className="px-4 py-3 flex items-center justify-between gap-3 text-xs hover:bg-slate-50/70 dark:hover:bg-white/[0.02]"
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <span className="text-[11px] font-mono tabular-nums text-slate-400 w-5 shrink-0">
                            #{idx + 1}
                          </span>
                          {item.isVideo ? (
                            <Film className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                          ) : (
                            <FileAudio className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                                {item.fileName}
                              </span>
                              <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                                {formatFileSize(item.fileSizeBytes)}
                              </span>
                            </div>
                            {item.status === 'error' && item.errorMessage ? (
                              <p className="text-[11px] text-rose-600 dark:text-rose-400 truncate mt-0.5" title={item.errorMessage}>
                                {item.errorMessage}
                              </p>
                            ) : item.status === 'done' && item.outputFileName ? (
                              <p className="text-[11px] text-emerald-700 dark:text-emerald-300 truncate mt-0.5">
                                {item.savedToFolder ? 'Đã lưu Auto-Save: ' : 'Đã tải về: '}
                                {item.outputFileName}
                                {typeof item.apiCallsUsed==='number' ? ` · ~${item.apiCallsUsed} lượt API${item.apiCallsSaved ? ` (tiết kiệm ${item.apiCallsSaved})` : ''}` : ''}
                                {typeof item.elapsedMs === 'number'
                                  ? ` (${(item.elapsedMs / 1000).toFixed(1)}s)`
                                  : ''}
                              </p>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <span
                            data-testid="batch-item-status"
                            className={`inline-flex items-center gap-1 text-[11px] font-semibold whitespace-nowrap ${badgeToneClass}`}
                          >
                            {meta.isActive ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                            ) : item.status === 'done' ? (
                              <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                            ) : null}
                            <span>{meta.label}</span>
                          </span>
                          {canRemoveItem ? (
                            <button
                              type="button"
                              onClick={() => onRemoveBatchItem(item.id)}
                              aria-label={`Xóa ${item.fileName} khỏi hàng đợi`}
                              className="p-1 rounded-md text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-slate-200/60 dark:hover:bg-white/10 transition-colors"
                            >
                              <X className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>

          {/* Right: Batch Quick Settings & Primary Run CTA */}
          <div className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200/80 dark:border-white/10 p-5 space-y-5">
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                Cài đặt chung cho hàng loạt
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Áp dụng cho toàn bộ video trong danh sách
              </p>
            </div>

            {/* Context Chips */}
            <div className="space-y-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                Phong cách dịch Khmer
              </span>
              <div className="flex flex-wrap gap-1.5">
                {SCRIPT_CONTEXTS.map((ctx) => {
                  const active = ctx.id === selectedContext;
                  return (
                    <button
                      key={ctx.id}
                      type="button"
                      onClick={() => onSelectContext(ctx.id)}
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors border whitespace-nowrap ${
                        active
                          ? 'bg-cyan-600 text-white border-cyan-600 dark:bg-[#22D3EE]/15 dark:text-[#22D3EE] dark:border-[#22D3EE]/50'
                          : 'bg-slate-50 dark:bg-[#0B1120] border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {ctx.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {onTranslationQualityChange ? (
              <div className="space-y-1.5 pt-3 border-t border-slate-200/70 dark:border-white/10">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                  Chất lượng dịch Khmer
                </span>
                <div
                  role="radiogroup"
                  aria-label="Chọn chất lượng dịch hàng loạt"
                  className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-100 dark:bg-[#0B1120] border border-slate-200/80 dark:border-white/10"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={translationQuality === 'fast'}
                    onClick={() => onTranslationQualityChange('fast')}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap ${
                      translationQuality === 'fast'
                        ? 'bg-white dark:bg-[#16213A] text-cyan-700 dark:text-[#22D3EE] shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    Nhanh
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={translationQuality === 'pro'}
                    onClick={() => onTranslationQualityChange('pro')}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap ${
                      translationQuality === 'pro'
                        ? 'bg-white dark:bg-[#16213A] text-amber-700 dark:text-amber-300 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    Khẩu ngữ Pro
                  </button>
                </div>
              </div>
            ) : null}

            {onToggleSmartVocalRemoval ? (
              <div className="flex items-center justify-between gap-3 pt-3 border-t border-slate-200/70 dark:border-white/10">
                <div className="min-w-0">
                  <span className="text-xs font-semibold text-slate-900 dark:text-white block">
                    Tách giọng AI thông minh
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Giữ nhạc nền gốc, thay lời thoại mới
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={smartVocalRemovalEnabled}
                  onClick={() => onToggleSmartVocalRemoval(!smartVocalRemovalEnabled)}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
                    smartVocalRemovalEnabled
                      ? 'bg-emerald-500 border-emerald-400'
                      : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                      smartVocalRemovalEnabled ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            ) : null}

            <button
              type="button"
              data-testid="batch-start-button"
              onClick={batchItems.length === 0 ? openBatchFilePicker : onStartBatchQueue}
              disabled={isBatchRunning || isAnalyzingMedia || isTranslating || isCreationLocked}
              className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-gradient-to-r from-[#22D3EE] to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 disabled:opacity-55 disabled:cursor-not-allowed text-slate-950 font-extrabold text-sm shadow-md shadow-cyan-500/20 transition-all"
            >
              {isBatchRunning ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>Đang xử lý hàng loạt...</span>
                </>
              ) : batchItems.length === 0 ? (
                <>
                  <Plus className="w-4 h-4" aria-hidden="true" />
                  <span>Chọn video để bắt đầu</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 fill-current" aria-hidden="true" />
                  <span>Bắt đầu chạy hàng loạt ({batchSummary.queued})</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </section>
  );

  if (viewMode === 'batch') {
    return renderBatchWorkspace();
  }

  return (
    <section
      id="step-1-script"
      aria-labelledby="heading-step-1"
      className="w-full space-y-5"
    >
      {/* Hidden File Pickers */}
      <input
        ref={fileInputRef}
        type="file"
        multiple={Boolean(onAddBatchFiles)}
        accept={MEDIA_ACCEPT_ATTRIBUTE}
        aria-label="Chọn file Video hoặc Âm thanh từ máy"
        data-testid="media-file-input"
        className="hidden"
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const inputEl = e.currentTarget;
          const chosenFiles = Array.from(inputEl.files ?? []);
          inputEl.blur();
          inputEl.value = '';
          lastFilePickerOpenRef.current = Date.now();
          if (typeof window !== 'undefined') window.focus();
          if (chosenFiles.length === 0) return;
          const scheduleFrame =
            typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
              ? window.requestAnimationFrame.bind(window)
              : (cb: FrameRequestCallback) => window.setTimeout(cb, 0);
          scheduleFrame(() => {
            window.setTimeout(() => {
              if ((chosenFiles.length > 1 || batchItems.length > 0) && onAddBatchFiles) {
                onAddBatchFiles(chosenFiles);
                onOpenBatchView?.();
              } else {
                onSelectMediaFile(chosenFiles[0]);
              }
            }, 60);
          });
        }}
      />

      {/* Clean Header Row (No Heavy Outer Box) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1
            id="heading-step-1"
            className="text-lg sm:text-xl font-extrabold tracking-tight text-slate-900 dark:text-white"
          >
            Nhập Video hoặc Kịch bản
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Kéo thả video để AI tự tách thoại &amp; dịch khẩu ngữ Khmer, hoặc dán văn bản tiếng Việt.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {/* Segmented Input Mode Switcher */}
          <div
            role="tablist"
            aria-label="Nguồn đầu vào kịch bản"
            className="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-[#0D1629] border border-slate-200/80 dark:border-white/10 gap-1"
          >
            <button
              type="button"
              role="tab"
              id="tab-input-media"
              aria-selected={activeTab === 'media'}
              aria-controls="panel-input-media"
              onClick={() => onChangeTab('media')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap ${
                activeTab === 'media'
                  ? 'bg-white dark:bg-[#16213A] text-cyan-700 dark:text-[#22D3EE] shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Film className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Video / Âm thanh</span>
            </button>
            <button
              type="button"
              role="tab"
              id="tab-input-text"
              aria-selected={activeTab === 'text'}
              aria-controls="panel-input-text"
              onClick={() => onChangeTab('text')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap ${
                activeTab === 'text'
                  ? 'bg-white dark:bg-[#16213A] text-cyan-700 dark:text-[#22D3EE] shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <FileText className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Văn bản tiếng Việt</span>
            </button>
          </div>
        </div>
      </div>

      {/* Paid Pro/Agency Mandatory BYOK Banner or 3-Day Free Trial Shared API Pool Strip */}
      {showPaidByokBanner ? (
        <div
          data-testid="paid-byok-step1-banner"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-400/50 bg-amber-50/90 dark:bg-amber-500/10 px-4 py-2.5 text-xs text-amber-950 dark:text-amber-100"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <KeyRound
              className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400"
              aria-hidden="true"
            />
            <p className="font-medium leading-snug">
              <strong>Tài khoản Pro/Agency chạy bằng Gemini API Key cá nhân (miễn phí).</strong>{' '}
              Thêm tối thiểu 1 Key cá nhân để xử lý video không giới hạn với tốc độ cao nhất.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {safeGuideVideoUrl ? (
              <a
                href={safeGuideVideoUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="paid-byok-guide-video-link"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-[#0B1120] border border-amber-500/45 text-amber-900 dark:text-amber-200 hover:bg-amber-100/80 dark:hover:bg-amber-500/20 text-[11px] font-bold transition-colors whitespace-nowrap"
              >
                <PlayCircle className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Xem Video hướng dẫn</span>
              </a>
            ) : null}
            {onOpenApiKeyGuide || onOpenApiKeyModal ? (
              <button
                type="button"
                data-testid="paid-byok-add-key-button"
                onClick={() => (onOpenApiKeyGuide ?? onOpenApiKeyModal)?.()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-[11px] font-extrabold transition-all whitespace-nowrap shadow-xs"
              >
                <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Thêm Gemini API Key (60s)</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : showZeroConfigBanner && zeroConfigStatus ? (
        <div
          data-testid="zero-config-trial-banner"
          className={`flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-4 py-2.5 text-xs ${
            zeroConfigStatus.exhausted
              ? 'bg-amber-50/95 dark:bg-amber-500/10 border-amber-300 dark:border-amber-500/35 text-amber-900 dark:text-amber-100'
              : 'bg-emerald-50/85 dark:bg-emerald-500/10 border-emerald-300/70 dark:border-emerald-500/30 text-emerald-900 dark:text-emerald-100'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <Sparkles className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <p className="font-medium leading-snug">
              {zeroConfigStatus.exhausted ? (
                <>
                  <strong>
                    Đã dùng hết {zeroConfigStatus.dailyUsed}/{zeroConfigStatus.dailyLimit} video dùng thử hôm nay.
                  </strong>{' '}
                  Hạn mức sẽ làm mới lúc 00:00 giờ Việt Nam, hoặc thêm Gemini API Key cá nhân miễn phí để chạy ngay không giới hạn.
                </>
              ) : (
                <>
                  <strong>Dùng thử 3 ngày (Kho API hệ thống)</strong> · Video hôm nay:{' '}
                  <span className="font-mono tabular-nums font-bold">
                    {zeroConfigStatus.dailyUsed}/{zeroConfigStatus.dailyLimit}
                  </span>
                  {zeroConfigStatus.demucsDailyLimit > 0 ? (
                    <>
                      {' '}· Tách giọng AI Demucs:{' '}
                      <span className="font-mono tabular-nums font-bold">
                        {zeroConfigStatus.demucsUsedToday}/{zeroConfigStatus.demucsDailyLimit}
                      </span>
                    </>
                  ) : null}
                  {zeroConfigStatus.maxDurationSec > 0 ? (
                    <> · Tối đa {zeroConfigStatus.maxDurationSec}s/video</>
                  ) : null}
                </>
              )}
            </p>
          </div>
          {onOpenApiKeyModal || onOpenApiKeyGuide ? (
            <button
              type="button"
              data-testid="zero-config-add-key-button"
              onClick={() => (onOpenApiKeyGuide ?? onOpenApiKeyModal)?.()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-[#0B1120] border border-emerald-500/35 text-emerald-800 dark:text-emerald-200 hover:bg-emerald-100/70 dark:hover:bg-emerald-500/20 text-[11px] font-bold transition-colors whitespace-nowrap shrink-0"
            >
              <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Thêm Key riêng</span>
            </button>
          ) : null}
        </div>
      ) : effectiveReadyKeyCount === 0 && (onOpenApiKeyGuide || onOpenApiKeyModal) ? (
        <div
          data-testid="step1-zero-key-banner"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-cyan-500/35 bg-cyan-50/85 dark:bg-cyan-500/10 px-4 py-2.5 text-xs text-cyan-950 dark:text-cyan-100"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <KeyRound
              className="w-4 h-4 shrink-0 text-cyan-600 dark:text-[#22D3EE]"
              aria-hidden="true"
            />
            <p className="font-medium leading-snug">
              <strong>Kho đang có 0 API Key sẵn sàng.</strong>{' '}
              Thêm Gemini API Key miễn phí để tách thoại, dịch khẩu ngữ Khmer &amp; lồng tiếng mượt mà.
            </p>
          </div>
          <button
            type="button"
            data-testid="step1-zero-key-guide-button"
            onClick={() => (onOpenApiKeyGuide ?? onOpenApiKeyModal)?.()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-[11px] font-extrabold transition-all whitespace-nowrap shrink-0 shadow-xs"
          >
            <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Lấy Key miễn phí (60s)</span>
          </button>
        </div>
      ) : null}

      {/* MAIN 2-COLUMN PROGRESSIVE DISCLOSURE WORKSPACE */}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.45fr)_minmax(310px,1fr)] gap-6 items-start">
        {/* LEFT COLUMN: Large Video Dropzone (or Script Input) + 2 Quick Switches */}
        <div className="space-y-4 min-w-0">
          {activeTab === 'media' ? (
            <div
              id="panel-input-media"
              role="tabpanel"
              aria-labelledby="tab-input-media"
              className="space-y-4"
            >
              {!mediaFile ? (
                <div
                  role="button"
                  tabIndex={0}
                  data-testid="media-dropzone"
                  onDragOver={handleDragOver}
                  onDragEnter={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onClick={(e) => openMediaFilePicker(e)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') openMediaFilePicker(e);
                  }}
                  className={`rounded-2xl border-2 border-dashed min-h-[270px] flex flex-col items-center justify-center p-8 sm:p-10 text-center cursor-pointer transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                    isDragging
                      ? 'border-[#22D3EE] bg-cyan-500/10'
                      : 'border-slate-300 dark:border-white/15 bg-white dark:bg-[#111A2E] hover:border-cyan-500 dark:hover:border-[#22D3EE]/60 hover:bg-cyan-50/30 dark:hover:bg-[#16213A]/70'
                  }`}
                >
                  <div className="w-14 h-14 rounded-2xl bg-cyan-500/12 border border-cyan-500/25 text-cyan-600 dark:text-[#22D3EE] flex items-center justify-center mb-4">
                    <Upload className="w-6 h-6" aria-hidden="true" />
                  </div>
                  <p className="text-base font-bold text-slate-900 dark:text-white">
                    {isDragging
                      ? 'Thả file Video hoặc Âm thanh vào đây ngay'
                      : 'Kéo thả Video / Âm thanh vào đây hoặc bấm để chọn'}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 max-w-md leading-relaxed">
                    AI tự nhận diện ngôn ngữ gốc (Việt, Trung, Anh, Thái...), phân biệt 1–4 nhân vật và căn sẵn mốc thời gian tiếng Khmer.
                  </p>
                  <p className="text-[11px] font-mono text-slate-400 dark:text-slate-500 mt-4">
                    .MP4 · .MOV · .WEBM · .MP3 · .WAV
                  </p>
                </div>
              ) : (
                <div
                  data-testid="media-preview-card"
                  className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200/80 dark:border-white/10 p-5 space-y-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="w-10 h-10 rounded-xl bg-cyan-500/12 text-cyan-700 dark:text-[#22D3EE] flex items-center justify-center shrink-0">
                        {isSelectedVideo ? (
                          <Film className="w-5 h-5" aria-hidden="true" />
                        ) : (
                          <FileAudio className="w-5 h-5" aria-hidden="true" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-bold text-slate-900 dark:text-white truncate">
                          {mediaFile.name}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                          <span className="font-mono tabular-nums">
                            {formatFileSize(mediaFile.size)}
                          </span>
                          <span>·</span>
                          <span>{isSelectedVideo ? 'Video' : 'Âm thanh'}</span>
                          {mediaDurationSec && mediaDurationSec > 0 ? (
                            <>
                              <span>·</span>
                              <span
                                data-testid="media-duration-badge"
                                className="font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-300"
                              >
                                {formatTimecode(mediaDurationSec)}
                              </span>
                            </>
                          ) : null}
                          {isAdmin ? (
                            <>
                              <span>·</span>
                              <span className="text-cyan-700 dark:text-cyan-300">
                                {isSelectedVideo
                                  ? 'Audio-First 12kHz'
                                  : willAutoExtract
                                    ? 'Tự nén nhẹ'
                                    : 'Gửi trực tiếp'}
                              </span>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={onRescanSpeakers}
                        disabled={isAnalyzingMedia || isDetectingSpeakers || isCreationLocked}
                        data-testid="rescan-speakers-button"
                        title="Quét lại số người nói"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-xs font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        {isDetectingSpeakers ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <ScanSearch className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>Quét vai</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => openMediaFilePicker(e)}
                        disabled={isAnalyzingMedia}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        Đổi file
                      </button>
                      <button
                        type="button"
                        onClick={onClearMediaFile}
                        disabled={isAnalyzingMedia}
                        aria-label="Xóa file đang chọn"
                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 disabled:opacity-50 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {isDetectingSpeakers && !isAnalyzingMedia ? (
                    <div
                      role="status"
                      aria-live="polite"
                      data-testid="quick-speaker-scan-status"
                      className="flex items-center gap-2 rounded-xl bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-800 dark:text-emerald-200"
                    >
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                      <span>AI đang nhận diện số người nói...</span>
                    </div>
                  ) : null}

                  {mediaPreviewUrl ? (
                    isSelectedVideo ? (
                      <video
                        src={mediaPreviewUrl}
                        controls
                        playsInline
                        preload="metadata"
                        onLoadedMetadata={(e) => {
                          const dur = e.currentTarget.duration;
                          if (Number.isFinite(dur) && dur > 0) onMediaDurationDetected(dur);
                        }}
                        className="w-full max-h-72 rounded-xl bg-black"
                      />
                    ) : (
                      <audio
                        src={mediaPreviewUrl}
                        controls
                        preload="metadata"
                        onLoadedMetadata={(e) => {
                          const dur = e.currentTarget.duration;
                          if (Number.isFinite(dur) && dur > 0) onMediaDurationDetected(dur);
                        }}
                        className="w-full h-10"
                      />
                    )
                  ) : null}
                </div>
              )}

              {/* 2 Quick Switches Directly Under Dropzone */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {onToggleAutoPilot ? (
                  <div
                    className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 transition-colors ${
                      autoPilotEnabled
                        ? 'bg-cyan-500/10 border-cyan-500/40 dark:border-[#22D3EE]/45'
                        : 'bg-white dark:bg-[#111A2E] border-slate-200/80 dark:border-white/10'
                    }`}
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <Zap
                        className={`w-4 h-4 mt-0.5 shrink-0 ${
                          autoPilotEnabled
                            ? 'text-cyan-600 dark:text-[#22D3EE]'
                            : 'text-slate-400'
                        }`}
                        aria-hidden="true"
                      />
                      <div className="min-w-0">
                        <label
                          htmlFor="auto-pilot-pipeline-toggle"
                          className="text-xs font-bold text-slate-900 dark:text-white cursor-pointer block"
                        >
                          Chế độ Auto-Pilot 1 chạm
                        </label>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">
                          Tự động Dịch → Lồng tiếng → Xuất MP4
                        </p>
                      </div>
                    </div>
                    <button
                      id="auto-pilot-pipeline-toggle"
                      type="button"
                      role="switch"
                      aria-checked={autoPilotEnabled}
                      data-testid="auto-pilot-toggle"
                      onClick={() => onToggleAutoPilot(!autoPilotEnabled)}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                        autoPilotEnabled
                          ? 'bg-cyan-500 border-cyan-400'
                          : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                          autoPilotEnabled ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>
                ) : null}

                {onToggleSmartVocalRemoval ? (
                  <div
                    className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 transition-colors ${
                      smartVocalRemovalEnabled
                        ? 'bg-emerald-500/8 border-emerald-500/35 dark:border-emerald-400/40'
                        : 'bg-white dark:bg-[#111A2E] border-slate-200/80 dark:border-white/10'
                    }`}
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <AudioLines
                        className={`w-4 h-4 mt-0.5 shrink-0 ${
                          smartVocalRemovalEnabled
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-slate-400'
                        }`}
                        aria-hidden="true"
                      />
                      <div className="min-w-0">
                        <label
                          htmlFor="smart-vocal-removal-toggle"
                          className="text-xs font-bold text-slate-900 dark:text-white cursor-pointer block"
                        >
                          Tách giọng AI thông minh
                        </label>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">
                          Giữ nhạc nền gốc, thay lời thoại Khmer
                        </p>
                      </div>
                    </div>
                    <button
                      id="smart-vocal-removal-toggle"
                      type="button"
                      role="switch"
                      aria-checked={smartVocalRemovalEnabled}
                      data-testid="step1-smart-vocal-removal-toggle"
                      onClick={() => onToggleSmartVocalRemoval(!smartVocalRemovalEnabled)}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${
                        smartVocalRemovalEnabled
                          ? 'bg-emerald-500 border-emerald-400'
                          : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                          smartVocalRemovalEnabled ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>
                ) : null}
              </div>

              {/* Error & Live Analysis Progress */}
              {mediaError ? (
                <div
                  role="alert"
                  data-testid="media-error-box"
                  className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-xl px-4 py-3 space-y-2"
                >
                  <p className="font-medium leading-relaxed">{mediaError}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    {mediaFile && !isAnalyzingMedia && !isDetectingSpeakers ? (
                      <button
                        type="button"
                        data-testid="retry-media-analysis-button"
                        onClick={() =>
                          onRetryMediaAction ? onRetryMediaAction() : onAnalyzeMedia()
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors"
                      >
                        <RotateCcw className="w-3 h-3" aria-hidden="true" />
                        Thử lại ngay
                      </button>
                    ) : null}
                    {isAdmin && mediaRawError ? (
                      <button
                        type="button"
                        data-testid="toggle-media-raw-error"
                        onClick={() => setShowMediaRawError((v) => !v)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-red-300/70 dark:border-red-500/40 text-xs font-semibold text-red-700 dark:text-red-200 transition-colors"
                      >
                        <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
                        {showMediaRawError ? 'Ẩn lỗi gốc' : 'Xem lỗi gốc'}
                      </button>
                    ) : null}
                  </div>
                  {isAdmin && showMediaRawError && mediaRawError ? (
                    <pre
                      data-testid="media-raw-error-pre"
                      className="rounded-lg bg-slate-900 text-red-200 dark:bg-[#0B1120] border border-red-500/30 p-2.5 text-[11px] font-mono whitespace-pre-wrap break-words max-h-36 overflow-y-auto"
                    >
                      {mediaRawError}
                    </pre>
                  ) : null}
                </div>
              ) : null}

              {isAnalyzingMedia && mediaStepIndex ? (
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="media-analysis-progress"
                  className="rounded-xl bg-cyan-50/80 dark:bg-cyan-500/10 border border-cyan-500/30 p-4 space-y-2.5"
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-cyan-800 dark:text-cyan-200">
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                    <span>{mediaStepLabel}</span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {MEDIA_PROGRESS_STEPS.map((item) => {
                      const isDone = mediaStepIndex > item.step;
                      const isCurrent = mediaStepIndex === item.step;
                      return (
                        <div
                          key={item.step}
                          className={`rounded-lg px-2 py-1.5 text-[11px] font-medium text-center border truncate ${
                            isCurrent
                              ? 'bg-cyan-500 text-slate-950 border-transparent font-bold'
                              : isDone
                                ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-700 dark:text-emerald-300'
                                : 'bg-white/70 dark:bg-[#0B1120]/70 border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {item.shortLabel}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {maxVideoDurationSec !== null && !isCreationLocked ? (
                <div
                  data-testid="free-trial-video-limit-note"
                  className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-200 px-1"
                >
                  <span>
                    Gói Dùng thử hỗ trợ tối đa{' '}
                    <strong className="font-mono tabular-nums">{maxVideoDurationSec} giây</strong>.
                  </span>
                  {onOpenUpgradeModal ? (
                    <button
                      type="button"
                      onClick={onOpenUpgradeModal}
                      className="font-bold underline underline-offset-2 whitespace-nowrap"
                    >
                      Nâng cấp Pro
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            /* TAB 2: VIETNAMESE SCRIPT INPUT */
            <div
              id="panel-input-text"
              role="tabpanel"
              aria-labelledby="tab-input-text"
              className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200/80 dark:border-white/10 p-5 space-y-4"
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                <span className="text-slate-500 dark:text-slate-400 font-medium">
                  {voiceMode === 'single' ? 'Mẫu độc thoại:' : 'Mẫu đối thoại 2–4 vai:'}
                </span>
                {modeSamples.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      onSelectContext(preset.context);
                      onVietnameseInputChange(preset.vietnameseScript);
                    }}
                    className="text-cyan-700 dark:text-[#22D3EE] hover:underline underline-offset-4 transition-colors whitespace-nowrap"
                  >
                    {preset.title}
                  </button>
                ))}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="vietnamese-script-input"
                    className="text-xs font-semibold text-slate-700 dark:text-slate-200"
                  >
                    {voiceMode === 'single'
                      ? 'Nội dung tiếng Việt (Độc thoại)'
                      : 'Hội thoại tiếng Việt (Đối thoại 2–4 nhân vật)'}
                  </label>
                  <span className="text-[11px] font-mono tabular-nums text-slate-400">
                    {vietnameseInput.trim().length} ký tự
                  </span>
                </div>
                <textarea
                  id="vietnamese-script-input"
                  rows={8}
                  value={vietnameseInput}
                  onChange={(e) => onVietnameseInputChange(e.target.value)}
                  placeholder={
                    voiceMode === 'single'
                      ? 'Nhập nội dung kể chuyện, review hoặc lời dẫn tiếng Việt để chuyển thể sang tiếng Khmer bản xứ...'
                      : 'Nhập các câu đối đáp 2–4 nhân vật bằng tiếng Việt để AI tự phân vai và chuyển thể sang tiếng Khmer...'
                  }
                  className="w-full rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-4 py-3 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500 dark:focus:border-[#22D3EE] transition-colors resize-y"
                />
                {validationError ? (
                  <p role="alert" className="text-xs text-red-500 dark:text-red-400">
                    {validationError}
                  </p>
                ) : null}
              </div>

              <p className="text-xs text-slate-500 dark:text-slate-400">
                {contextSummary ? (
                  <>
                    Ghi chú chuyển thể:{' '}
                    <span className="font-khmer text-slate-700 dark:text-slate-200">
                      {contextSummary}
                    </span>
                  </>
                ) : (
                  <>
                    Tự động thêm từ đệm khẩu ngữ bản xứ{' '}
                    <span className="font-khmer text-slate-700 dark:text-slate-200">
                      ណា, ហ្នឹង, ទៅ, ម៉េចដែរ
                    </span>
                  </>
                )}
              </p>
            </div>
          )}
        </div>

        {/* RIGHT COLUMN: "Cài đặt nhanh đầu vào" + 1 Prominent Primary CTA */}
        <aside
          data-testid="step1-quick-settings-panel"
          className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200/80 dark:border-white/10 p-5 space-y-5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              Cài đặt nhanh đầu vào
            </h2>
            {scriptTitle ? (
              <span className="text-[11px] text-slate-400 truncate max-w-[140px]" title={scriptTitle}>
                {scriptTitle}
              </span>
            ) : null}
          </div>

          {/* Core Choice 1: Voice Mode (1 Speaker vs 2 Speakers) */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                Chế độ thoại
              </span>
              {isManualVoiceModeLocked ? (
                <div
                  data-testid="manual-voice-mode-lock-badge"
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-amber-500/12 border border-amber-500/35 text-[11px] font-semibold text-amber-800 dark:text-amber-200"
                >
                  <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span>
                    Đang khóa tay: {voiceMode === 'single' ? 'Độc thoại' : 'Đối thoại'}
                  </span>
                  {onUnlockManualVoiceMode ? (
                    <button
                      type="button"
                      data-testid="unlock-manual-voice-mode-btn"
                      onClick={onUnlockManualVoiceMode}
                      title="Mở khóa để AI tự nhận diện số người nói cho video tiếp theo"
                      className="ml-0.5 px-1.5 py-0.5 rounded bg-amber-600/15 hover:bg-amber-600/25 dark:bg-amber-400/20 dark:hover:bg-amber-400/30 text-[10px] font-bold text-amber-900 dark:text-amber-100 transition-colors"
                    >
                      Tự động
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <div
              role="radiogroup"
              aria-label="Chọn chế độ giọng đọc"
              className="grid grid-cols-2 gap-2.5"
            >
              {MODE_CARDS.map((card) => {
                const active = voiceMode === card.id;
                const Icon = card.Icon;
                return (
                  <button
                    key={card.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`voice-mode-${card.id}`}
                    onClick={() => onChangeVoiceMode(card.id)}
                    className={`rounded-xl p-3 text-left border transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                      active
                        ? card.id === 'single'
                          ? 'border-cyan-500 dark:border-[#22D3EE]/70 bg-cyan-50/70 dark:bg-[#22D3EE]/10'
                          : 'border-emerald-500 dark:border-emerald-400/70 bg-emerald-50/70 dark:bg-emerald-500/10'
                        : 'bg-slate-50/70 dark:bg-[#0B1120]/70 border-slate-200/80 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <Icon
                        className={`w-4 h-4 shrink-0 ${
                          active
                            ? card.id === 'single'
                              ? 'text-cyan-600 dark:text-[#22D3EE]'
                              : 'text-emerald-600 dark:text-emerald-400'
                            : 'text-slate-400'
                        }`}
                        aria-hidden={true}
                      />
                      <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                        {card.title}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-snug">
                      {card.subtitle}
                    </p>
                  </button>
                );
              })}
            </div>

            {aiSpeakerBadge ? (
              <div
                data-testid="ai-speaker-detection-badge"
                title={aiSpeakerBadge.reason}
                className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 pt-0.5"
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{formatAiDetectionBadgeLabel(aiSpeakerBadge)}</span>
                <Info className="w-3 h-3 shrink-0 opacity-70" aria-hidden="true" />
              </div>
            ) : null}
          </div>

          {/* Core Choice 2: Khmer Context / Style */}
          <div className="space-y-2 pt-4 border-t border-slate-200/70 dark:border-white/10">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                Phong cách dịch Khmer
              </span>
              <span className="text-[11px] text-slate-400 font-khmer truncate max-w-[150px]" title={activeContext.pronounHint}>
                {activeContext.pronounHint}
              </span>
            </div>
            <div
              role="radiogroup"
              aria-label="Chọn bối cảnh hội thoại"
              className="flex flex-wrap gap-1.5"
            >
              {SCRIPT_CONTEXTS.map((ctx) => {
                const active = ctx.id === selectedContext;
                return (
                  <button
                    key={ctx.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onSelectContext(ctx.id)}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors border whitespace-nowrap ${
                      active
                        ? 'bg-cyan-600 text-white border-cyan-600 dark:bg-[#22D3EE]/15 dark:text-[#22D3EE] dark:border-[#22D3EE]/50'
                        : 'bg-slate-50 dark:bg-[#0B1120] border-slate-200/80 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {ctx.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Core Choice 3: Translation Quality (Nhanh 1-pass vs Khẩu ngữ Pro 2-tier) */}
          {onTranslationQualityChange ? (
            <div className="space-y-2 pt-4 border-t border-slate-200/70 dark:border-white/10">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Chất lượng dịch
                </span>
                <span className="text-[11px] text-slate-400 truncate">
                  {translationQuality === 'pro'
                    ? '2 tầng · Tự nhiên nhất'
                    : '1 lượt · Tốc độ tối đa'}
                </span>
              </div>
              <div
                role="radiogroup"
                aria-label="Chọn chế độ chất lượng dịch"
                className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-100 dark:bg-[#0B1120] border border-slate-200/80 dark:border-white/10"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={translationQuality === 'fast'}
                  data-testid="translation-quality-fast"
                  onClick={() => onTranslationQualityChange('fast')}
                  className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap ${
                    translationQuality === 'fast'
                      ? 'bg-white dark:bg-[#16213A] text-cyan-700 dark:text-[#22D3EE] shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Zap className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>Nhanh</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={translationQuality === 'pro'}
                  data-testid="translation-quality-pro"
                  onClick={() => onTranslationQualityChange('pro')}
                  className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap ${
                    translationQuality === 'pro'
                      ? 'bg-white dark:bg-[#16213A] text-amber-700 dark:text-amber-300 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>Khẩu ngữ Pro</span>
                </button>
              </div>
            </div>
          ) : null}

          {/* Auto-analyze on drop compact switch (Media tab) */}
          {activeTab === 'media' ? (
            <div className="flex items-center justify-between gap-3 pt-4 border-t border-slate-200/70 dark:border-white/10">
              <div className="min-w-0">
                <label
                  htmlFor="auto-analyze-media-toggle"
                  className="text-xs font-semibold text-slate-800 dark:text-slate-100 cursor-pointer block"
                >
                  Tự tách thoại khi thả file
                </label>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {autoPilotEnabled
                    ? 'Auto-Pilot đang bật tự chạy trọn gói'
                    : autoAnalyzeOnDrop
                      ? 'Tự nghe & tạo thoại ngay khi thả file'
                      : 'Chỉ quét nhanh vai, chờ bấm nút'}
                </p>
              </div>
              <button
                id="auto-analyze-media-toggle"
                type="button"
                role="switch"
                aria-checked={autoAnalyzeOnDrop || autoPilotEnabled}
                data-testid="auto-analyze-toggle"
                onClick={() => onToggleAutoAnalyzeOnDrop(!autoAnalyzeOnDrop)}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                  autoAnalyzeOnDrop || autoPilotEnabled
                    ? 'bg-cyan-500 border-cyan-400'
                    : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                    autoAnalyzeOnDrop || autoPilotEnabled ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
          ) : null}

          {/* Admin-only Active Model Row */}
          {isAdmin ? (
            <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-200/70 dark:border-white/10 text-[11px]">
              <span
                data-testid="active-analysis-model-label"
                className="inline-flex items-center gap-1.5 font-mono text-cyan-700 dark:text-cyan-300 truncate"
                title={`Model đang dùng: ${effectiveModelLabel}`}
              >
                <Cpu className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{effectiveModelLabel}</span>
              </span>
              <button
                type="button"
                onClick={onRefreshModels}
                disabled={isLoadingModels || isBusy}
                data-testid="refresh-models-button"
                title="Làm mới danh sách Model Gemini"
                className="inline-flex items-center gap-1 text-slate-500 hover:text-cyan-600 dark:hover:text-cyan-300 font-semibold shrink-0 disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${isLoadingModels ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>Làm mới</span>
              </button>
            </div>
          ) : null}

          {/* 1 Prominent Primary CTA Button */}
          <div className="pt-2 space-y-2.5">
            <button
              type="button"
              data-testid={
                activeTab === 'text' ? 'translate-script-button' : 'analyze-media-button'
              }
              onClick={handlePrimaryProcessClick}
              disabled={isBusy || isRunningAutoPilot || isCreationLocked}
              className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 disabled:opacity-55 disabled:cursor-not-allowed text-slate-950 font-extrabold text-sm shadow-lg shadow-cyan-500/20 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
            >
              {isAnalyzingMedia || isTranslating || isRunningAutoPilot ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>
                    {isRunningAutoPilot
                      ? 'Đang chạy Auto-Pilot...'
                      : isTranslating
                        ? 'Đang chuyển thể Khmer...'
                        : 'Đang tách thoại & dịch...'}
                  </span>
                </>
              ) : isCreationLocked ? (
                <span>Gói đã hết hạn — Cần gia hạn</span>
              ) : (
                <>
                  {autoPilotEnabled && activeTab === 'media' ? (
                    <Zap className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <Sparkles className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>Bắt đầu xử lý ngay</span>
                </>
              )}
            </button>

            {/* Quick Step Links if a script is already loaded */}
            {lineCount > 0 && (onGoToStep2 || onGoToStep3) ? (
              <div className="flex items-center justify-between gap-2 text-xs pt-1">
                {onGoToStep2 ? (
                  <button
                    type="button"
                    onClick={onGoToStep2}
                    className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:text-cyan-600 dark:hover:text-[#22D3EE] font-semibold transition-colors"
                  >
                    <span>Chọn giọng ({voiceMode === 'dual' ? 'Đối thoại' : 'Độc thoại'})</span>
                    <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                ) : null}
                {onGoToStep3 ? (
                  <button
                    type="button"
                    onClick={onGoToStep3}
                    className="inline-flex items-center gap-1 text-cyan-700 dark:text-[#22D3EE] hover:underline font-bold transition-colors ml-auto"
                  >
                    <span>Mở {lineCount} câu thoại →</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </aside>
      </div>
    </section>
  );
};
