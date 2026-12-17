import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Crown,
  Download,
  FileText,
  Film,
  Gauge,
  History,
  Loader2,
  Mic,
  Move,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Subtitles,
  Volume2,
  X,
} from 'lucide-react';
import type {
  CustomAudioAsset,
  DialogueLine,
  ExportAspectRatio,
  LineTimingMetrics,
  MixerSettings,
  RecordingTake,
  SubtitleFormat,
  SubtitleLanguageMode,
  ThemeMode,
  ToastTone,
  VideoFitMode,
  VoiceMode,
} from '../types';
import { BUILTIN_BGM_LIST, normalizeLegacyBgmId } from '../data/presets';
import { formatTimecode, type TtsApiCallEstimate } from '../utils/scriptHelpers';
import {
  buildSubtitleFilename,
  exportSubtitles,
} from '../utils/subtitleExporter';
import { AudioMixerPanel } from './AudioMixerPanel';
import {
  WaveformPlayerCard,
  type WaveformPlaySignal,
} from './WaveformPlayerCard';
import { VideoExportSection } from './VideoExportSection';
import type { RenderPanelVideoExportProps } from './RenderAndHistoryPanel';
import {
  KHMER_SUBTITLE_FONTS,
  QUICK_SUBTITLE_PRESETS,
  SUBTITLE_MAX_BOX_HEIGHT_PERCENT,
  SUBTITLE_MAX_MAX_WIDTH_PERCENT,
  SUBTITLE_MIN_BOX_HEIGHT_PERCENT,
  SUBTITLE_MIN_MAX_WIDTH_PERCENT,
  SUBTITLE_PRESET_META,
  hasSubtitleStyleOverride,
  resolveSubtitleStyleForSegment,
  type KhmerSubtitleFontFamily,
  type SubtitleStyleConfig,
} from '../utils/khmerSubtitleRenderer';

export type Step3ControlTab = 'voice_mix' | 'export';

interface Step3StudioControlPanelProps {
  voiceMode: VoiceMode;
  theme: ThemeMode;
  lines: DialogueLine[];
  lineTimingMetrics: Record<string, LineTimingMetrics>;
  scriptTitle: string;
  settings: MixerSettings;
  onUpdateSettings: (patch: Partial<MixerSettings>) => void;
  apiEstimate: TtsApiCallEstimate;
  mediaDurationSec: number | null;
  hasVideoSource: boolean;
  hasSourceMedia: boolean;
  hasVocalRemovalApi?: boolean;
  customBgmList: CustomAudioAsset[];
  customBgmName?: string | null;
  onUploadBgm: (file: File) => void;
  onAuditionBgm: (bgmId: string) => void;
  playingAudioKey: string | null;
  uploadError: string | null;
  // Render state
  onRenderMix: () => void;
  isRendering: boolean;
  canRender: boolean;
  statusMessage?: string;
  // Active take & playback
  activeTake: RecordingTake | null;
  historyCount: number;
  waveformPlaySignal: WaveformPlaySignal | null;
  onWaveformPlaybackChange: (takeId: string, isPlaying: boolean) => void;
  onDownloadTake: (take: RecordingTake, variant: 'mix' | 'voice') => void;
  onOpenHistoryView?: () => void;
  // Video export
  videoExport: RenderPanelVideoExportProps;
  // Plan & Role
  isCreationLocked?: boolean;
  canExportMp4?: boolean;
  canUseAutoSaveFolder?: boolean;
  isPlanExpired?: boolean;
  onOpenUpgradeModal?: () => void;
  isAdmin?: boolean;
  onNotify?: (tone: ToastTone, title: string, description?: string) => void;
  // Hardsub configuration (defaults OFF to keep ultra-fast -c:v copy exports)
  subtitleStyle?: SubtitleStyleConfig;
  onChangeSubtitleStyle?: (patch: Partial<SubtitleStyleConfig>) => void;
  onSelectSubtitlePreset?: (preset: SubtitleStyleConfig['preset']) => void;
  subtitleEditScope?: 'global' | 'segment';
  onChangeSubtitleEditScope?: (scope: 'global' | 'segment') => void;
  selectedSubtitleSegmentId?: string | null;
  customSubtitleOverrideCount?: number;
  onResetSegmentSubtitleStyle?: (segmentId: string) => void;
  onApplySegmentStyleToAll?: (segmentId: string) => void;
  onResetAllSegmentSubtitleOverrides?: () => void;
  // Target Export Aspect Ratio & Fit Mode (defaults to 9:16 Reels/TikTok + blur_pad)
  exportAspectRatio?: ExportAspectRatio;
  onChangeExportAspectRatio?: (ratio: ExportAspectRatio) => void;
  videoFitMode?: VideoFitMode;
  onChangeVideoFitMode?: (mode: VideoFitMode) => void;
}

export const Step3StudioControlPanel: React.FC<Step3StudioControlPanelProps> = ({
  voiceMode,
  theme,
  lines,
  lineTimingMetrics,
  scriptTitle,
  settings,
  onUpdateSettings,
  apiEstimate,
  mediaDurationSec,
  hasVideoSource,
  hasSourceMedia,
  hasVocalRemovalApi = false,
  customBgmList,
  customBgmName = null,
  onUploadBgm,
  onAuditionBgm,
  playingAudioKey,
  uploadError,
  onRenderMix,
  isRendering,
  canRender,
  statusMessage,
  activeTake,
  historyCount,
  waveformPlaySignal,
  onWaveformPlaybackChange,
  onDownloadTake,
  onOpenHistoryView,
  videoExport,
  isCreationLocked = false,
  canExportMp4 = true,
  canUseAutoSaveFolder = true,
  isPlanExpired = false,
  onOpenUpgradeModal,
  isAdmin = false,
  onNotify,
  subtitleStyle,
  onChangeSubtitleStyle,
  onSelectSubtitlePreset,
  subtitleEditScope = 'global',
  onChangeSubtitleEditScope,
  selectedSubtitleSegmentId = null,
  customSubtitleOverrideCount = 0,
  onResetSegmentSubtitleStyle,
  onApplySegmentStyleToAll,
  onResetAllSegmentSubtitleOverrides,
  exportAspectRatio = '9:16',
  onChangeExportAspectRatio,
  videoFitMode = 'blur_pad',
  onChangeVideoFitMode,
}) => {
  const [activeTab, setActiveTab] = useState<Step3ControlTab>('voice_mix');
  const [isVoiceAdvancedOpen, setIsVoiceAdvancedOpen] = useState(false);
  const [isExportAdvancedOpen, setIsExportAdvancedOpen] = useState(false);
  const [subtitleLangMode, setSubtitleLangMode] =
    useState<SubtitleLanguageMode>('khmer');

  const bgmLabel = useMemo(() => {
    const normalized = normalizeLegacyBgmId(settings.bgmSelection);
    if (normalized === 'none') return 'Không dùng nhạc nền';
    if (customBgmName) return customBgmName;
    const builtIn = BUILTIN_BGM_LIST.find((b) => b.id === normalized);
    return builtIn ? builtIn.name : 'Nhạc nền đã chọn';
  }, [settings.bgmSelection, customBgmName]);

  const selectedSegmentInfo = useMemo(() => {
    if (!lines.length) return { line: null as DialogueLine | null, index: 1 };
    const idx = selectedSubtitleSegmentId
      ? lines.findIndex((l) => l.id === selectedSubtitleSegmentId)
      : 0;
    const safeIdx = idx >= 0 ? idx : 0;
    return { line: lines[safeIdx] ?? null, index: safeIdx + 1 };
  }, [lines, selectedSubtitleSegmentId]);

  const activeSubtitleControls = useMemo(() => {
    if (!subtitleStyle) return undefined;
    if (subtitleEditScope === 'segment' && selectedSegmentInfo.line) {
      return resolveSubtitleStyleForSegment(
        subtitleStyle,
        selectedSegmentInfo.line.subtitleStyleOverride
      );
    }
    return subtitleStyle;
  }, [subtitleStyle, subtitleEditScope, selectedSegmentInfo.line]);

  const selectedSegmentHasOverride = hasSubtitleStyleOverride(
    selectedSegmentInfo.line?.subtitleStyleOverride
  );

  const handleExportSubtitle = (format: SubtitleFormat) => {
    const result = exportSubtitles({
      lines,
      format,
      languageMode: subtitleLangMode,
      lineTimingMetrics,
      defaultPauseSec: settings.linePauseSec,
    });
    if (result.cueCount === 0) {
      onNotify?.(
        'error',
        'Chưa có câu thoại để xuất phụ đề',
        'Vui lòng tạo kịch bản tiếng Khmer trước khi tải phụ đề.'
      );
      return;
    }

    const fileName = buildSubtitleFilename(scriptTitle, format, subtitleLangMode);
    const blob = new Blob([result.content], { type: result.mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    onNotify?.(
      'success',
      `Đã tải phụ đề ${result.extension.toUpperCase()}`,
      `${result.cueCount} dòng phụ đề • ${fileName}`
    );
  };

  const canClickExportMp4 =
    hasVideoSource &&
    Boolean(activeTake) &&
    !videoExport.isExportingVideo &&
    !isCreationLocked;

  const hasVoiceOnlyAudio = Boolean(activeTake?.voiceOnlyWavUrl);

  const exportFormatSummary = useMemo(() => {
    const aspectSummary =
      exportAspectRatio === '9:16'
        ? '9:16 (1080×1920) · Reels/TikTok'
        : exportAspectRatio === '16:9'
          ? '16:9 (1920×1080) · YouTube'
          : exportAspectRatio === '1:1'
            ? '1:1 (1080×1080) · Vuông'
            : 'Tỷ lệ gốc · Giữ nguyên khung';
    const subSummary = subtitleStyle?.enabled
      ? subtitleStyle.showVietnamese
        ? 'Phụ đề Song ngữ (KM + VI)'
        : 'Chỉ phụ đề Khmer'
      : 'Không gắn chữ';
    return `${aspectSummary} · ${subSummary}`;
  }, [exportAspectRatio, subtitleStyle?.enabled, subtitleStyle?.showVietnamese]);

  return (
    <section
      data-testid="step3-studio-control-panel"
      aria-label="Bảng điều khiển giọng và xuất file"
      className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 overflow-hidden"
    >
      {/* Clean 2-Tab Navigation Header */}
      <div
        role="tablist"
        aria-label="Chế độ điều chỉnh phòng thu"
        className="grid grid-cols-2 border-b border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-[#0D1629]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'voice_mix'}
          data-testid="step3-tab-voice-mix"
          onClick={() => setActiveTab('voice_mix')}
          className={`flex items-center justify-center gap-2 px-3 py-3 text-xs font-bold border-b-2 transition-colors whitespace-nowrap ${
            activeTab === 'voice_mix'
              ? 'border-[#22D3EE] text-slate-900 dark:text-[#22D3EE] bg-white dark:bg-[#111A2E]'
              : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>Giọng &amp; Tách nhạc</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'export'}
          data-testid="step3-tab-export"
          onClick={() => setActiveTab('export')}
          className={`flex items-center justify-center gap-2 px-3 py-3 text-xs font-bold border-b-2 transition-colors whitespace-nowrap ${
            activeTab === 'export'
              ? 'border-[#22D3EE] text-slate-900 dark:text-[#22D3EE] bg-white dark:bg-[#111A2E]'
              : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
          }`}
        >
          <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>Xuất file</span>
          {videoExport.exportedVideo ? (
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
          ) : null}
        </button>
      </div>

      {/* Tab Body */}
      <div className="p-4 space-y-4">
        {activeTab === 'voice_mix' ? (
          <>
            {/* Quick Primary Render Mix Trigger */}
            <div className="flex items-center justify-between gap-2.5">
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-900 dark:text-white">
                  Tổng hợp giọng đọc Khmer
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                  {isRendering
                    ? statusMessage || 'Đang tổng hợp & trộn âm thanh...'
                    : activeTake
                      ? `Bản thu mới nhất: ${activeTake.duration} • Đã đồng bộ`
                      : `Sẵn sàng đọc ${lines.length} câu thoại`}
                </p>
              </div>
              <button
                type="button"
                data-testid="step3-render-mix-button"
                onClick={onRenderMix}
                disabled={isRendering || !canRender || isCreationLocked}
                className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl disabled:opacity-50 disabled:cursor-not-allowed text-xs font-bold transition-all whitespace-nowrap shrink-0 ${
                  activeTake
                    ? 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-slate-800 dark:text-slate-100'
                    : 'bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 shadow-xs'
                }`}
              >
                {isRendering ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                ) : (
                  <Mic className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{isRendering ? 'Đang tạo...' : activeTake ? 'Tạo lại Mix' : 'Tạo lồng tiếng'}</span>
              </button>
            </div>

            {/* 2 CORE MAIN VOLUME SLIDERS (Always visible upfront) */}
            <div
              data-testid="step3-main-volume-sliders"
              className="space-y-3.5 pt-3 border-t border-slate-200 dark:border-white/10"
            >
              {/* Main Slider 1: Original Video Background Audio Volume */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Volume2
                      className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0"
                      aria-hidden="true"
                    />
                    <label
                      htmlFor="step3-orig-volume-slider"
                      className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate"
                    >
                      Âm lượng nền gốc
                    </label>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={settings.keepOriginalVideoAudio}
                      aria-label="Bật tắt giữ âm thanh gốc"
                      data-testid="step3-keep-original-audio-switch"
                      onClick={() =>
                        onUpdateSettings({
                          keepOriginalVideoAudio: !settings.keepOriginalVideoAudio,
                        })
                      }
                      className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors ${
                        settings.keepOriginalVideoAudio
                          ? 'bg-emerald-500 border-emerald-400'
                          : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                      }`}
                    >
                      <span
                        className={`inline-block h-2.5 w-2.5 rounded-full bg-white transition-transform ${
                          settings.keepOriginalVideoAudio ? 'translate-x-3.5' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>
                  <span className="text-xs font-mono tabular-nums font-bold text-emerald-700 dark:text-emerald-300 shrink-0">
                    {settings.keepOriginalVideoAudio
                      ? `${Math.round(settings.originalAudioVolume)}%`
                      : 'Tắt'}
                  </span>
                </div>
                <input
                  id="step3-orig-volume-slider"
                  data-testid="step3-orig-volume-slider"
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  disabled={!settings.keepOriginalVideoAudio}
                  value={Math.round(settings.originalAudioVolume)}
                  onChange={(e) =>
                    onUpdateSettings({ originalAudioVolume: Number(e.target.value) })
                  }
                  className="w-full studio-slider disabled:opacity-40"
                />
              </div>

              {/* Main Slider 2: Background Music (BGM) Volume */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <label
                      htmlFor="step3-bgm-volume-slider"
                      className="text-xs font-semibold text-slate-800 dark:text-slate-100 block truncate"
                    >
                      Âm lượng nhạc nền (BGM)
                    </label>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 block truncate">
                      {bgmLabel}
                    </span>
                  </div>
                  <span className="text-xs font-mono tabular-nums font-bold text-cyan-700 dark:text-cyan-300 shrink-0">
                    {Math.round(settings.bgmVolume)}%
                  </span>
                </div>
                <input
                  id="step3-bgm-volume-slider"
                  data-testid="step3-bgm-volume-slider"
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={Math.round(settings.bgmVolume)}
                  onChange={(e) =>
                    onUpdateSettings({ bgmVolume: Number(e.target.value) })
                  }
                  className="w-full studio-slider"
                />
              </div>
            </div>

            {/* COLLAPSIBLE ADVANCED VOICE & MIXER SETTINGS (WSOLA, Vocal Removal, BGM Library) */}
            <div className="pt-2 border-t border-slate-200 dark:border-white/10">
              <button
                type="button"
                data-testid="step3-advanced-voice-toggle"
                onClick={() => setIsVoiceAdvancedOpen((v) => !v)}
                aria-expanded={isVoiceAdvancedOpen}
                className="w-full flex items-center justify-between gap-2 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Gauge className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                  <span>Tùy chỉnh nâng cao (WSOLA, Tách giọng, Nhạc nền)</span>
                </span>
                {isVoiceAdvancedOpen ? (
                  <ChevronUp className="w-4 h-4 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
              </button>

              {isVoiceAdvancedOpen ? (
                <div
                  data-testid="step3-advanced-voice-content"
                  className="mt-3 space-y-4 pt-3 border-t border-slate-100 dark:border-white/10"
                >
                  {/* WSOLA Speed, Line Pause & Time-Sync Controls */}
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-semibold text-slate-700 dark:text-slate-200">
                            Tốc độ đọc
                          </span>
                          <span className="font-mono tabular-nums text-cyan-700 dark:text-cyan-300 font-bold">
                            {settings.playbackSpeed.toFixed(2)}x
                          </span>
                        </div>
                        <input
                          type="range"
                          min={0.75}
                          max={1.35}
                          step={0.05}
                          value={settings.playbackSpeed}
                          onChange={(e) =>
                            onUpdateSettings({ playbackSpeed: Number(e.target.value) })
                          }
                          aria-label="Tốc độ đọc WSOLA"
                          className="w-full studio-slider"
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-semibold text-slate-700 dark:text-slate-200">
                            Nghỉ giữa câu
                          </span>
                          <span className="font-mono tabular-nums text-cyan-700 dark:text-cyan-300 font-bold">
                            {settings.linePauseSec.toFixed(2)}s
                          </span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={1.5}
                          step={0.05}
                          value={settings.linePauseSec}
                          onChange={(e) =>
                            onUpdateSettings({ linePauseSec: Number(e.target.value) })
                          }
                          aria-label="Khoảng nghỉ giữa câu"
                          className="w-full studio-slider"
                        />
                      </div>
                    </div>

                    <div className="space-y-2">
                      <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={settings.videoTimeSync}
                          onChange={(e) =>
                            onUpdateSettings({ videoTimeSync: e.target.checked })
                          }
                          className="h-3.5 w-3.5 accent-cyan-600 dark:accent-cyan-400 rounded shrink-0"
                        />
                        <span>Khớp mốc thời gian chính xác theo Video gốc</span>
                      </label>

                      <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={settings.autoFitToSlot}
                          onChange={(e) =>
                            onUpdateSettings({ autoFitToSlot: e.target.checked })
                          }
                          className="h-3.5 w-3.5 accent-cyan-600 dark:accent-cyan-400 rounded shrink-0"
                        />
                        <span>Tự nén tốc độ WSOLA (giữ nguyên cao độ, tối đa 1.4x)</span>
                      </label>
                    </div>
                  </div>

                  {/* Full AudioMixerPanel (Vocal Removal Mode, Ducking, BGM Library, Admin TTS Model) */}
                  <div className="pt-3 border-t border-slate-100 dark:border-white/10">
                    <AudioMixerPanel
                      embedded
                      settings={settings}
                      onUpdateSettings={onUpdateSettings}
                      customBgmList={customBgmList}
                      onUploadBgm={onUploadBgm}
                      onAuditionBgm={onAuditionBgm}
                      playingAudioKey={playingAudioKey}
                      uploadError={uploadError}
                      hasSourceMedia={hasSourceMedia}
                      hasVocalRemovalApi={hasVocalRemovalApi}
                      isAdmin={isAdmin}
                    />
                  </div>

                  {isAdmin ? (
                    <div className="flex items-center justify-between text-[11px] font-mono text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-100 dark:border-white/10">
                      <span>
                        Ước tính TTS: {apiEstimate.requestCount} lượt ({voiceMode === 'single' ? '1 giọng' : 'Đa nhân vật'})
                      </span>
                      {mediaDurationSec ? (
                        <span>Video: {formatTimecode(mediaDurationSec)}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </>
        ) : (
          /* TAB 2: XUẤT FILE (WAV, MP4, Subtitles, Auto-Save Folder, CFR Sync) */
          <>
            {/* Active Take Waveform + Quick WAV Export */}
            {activeTake ? (
              <div className="space-y-2.5">
                <WaveformPlayerCard
                  take={activeTake}
                  theme={theme}
                  hasVideoSource={hasVideoSource}
                  externalPlaySignal={waveformPlaySignal}
                  onPlaybackStateChange={onWaveformPlaybackChange}
                />

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onDownloadTake(activeTake, 'mix')}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#16213A] dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors"
                  >
                    <Download className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                    <span>Tải bản Mix (.WAV)</span>
                  </button>
                  {hasVoiceOnlyAudio ? (
                    <button
                      type="button"
                      onClick={() => onDownloadTake(activeTake, 'voice')}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#16213A] dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors"
                    >
                      <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                      <span>Chỉ giọng (.WAV)</span>
                    </button>
                  ) : null}
                </div>

                {/* Quick Export Track Mode */}
                {hasVideoSource ? (
                  <div className="flex items-center justify-between gap-2 text-xs pt-1">
                    <span className="font-semibold text-slate-700 dark:text-slate-200">
                      Âm thanh ghép vào MP4:
                    </span>
                    <div className="inline-flex rounded-lg bg-slate-100 dark:bg-[#0D1629] p-0.5 border border-slate-200 dark:border-white/10">
                      <button
                        type="button"
                        onClick={() => videoExport.onChangeExportTrackMode('mix')}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors ${
                          videoExport.exportTrackMode === 'mix'
                            ? 'bg-cyan-600 dark:bg-cyan-500 text-white dark:text-slate-950'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Bản Mix
                      </button>
                      <button
                        type="button"
                        disabled={!hasVoiceOnlyAudio}
                        onClick={() => videoExport.onChangeExportTrackMode('voice')}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors disabled:opacity-40 ${
                          videoExport.exportTrackMode === 'voice'
                            ? 'bg-cyan-600 dark:bg-cyan-500 text-white dark:text-slate-950'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Chỉ giọng
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-4 text-center space-y-2">
                <Sparkles
                  className="w-5 h-5 text-cyan-600 dark:text-cyan-400 mx-auto"
                  aria-hidden="true"
                />
                <p className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                  Chưa có bản thu Khmer để xuất file
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Bấm tạo lồng tiếng ở tab Giọng &amp; Tách nhạc để tạo file WAV &amp; ghép MP4.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab('voice_mix')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-700 dark:text-cyan-300 text-xs font-bold transition-colors"
                >
                  <Mic className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Qua tab Giọng &amp; Tách nhạc</span>
                </button>
              </div>
            )}

            {/* Quick Link to Full History View */}
            {onOpenHistoryView ? (
              <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-white/10 text-xs">
                <span className="text-slate-600 dark:text-slate-300">
                  Lịch sử bản thu đã lưu ({historyCount})
                </span>
                <button
                  type="button"
                  onClick={onOpenHistoryView}
                  className="inline-flex items-center gap-1 font-bold text-cyan-700 dark:text-cyan-300 hover:underline whitespace-nowrap"
                >
                  <History className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Xem lịch sử xuất</span>
                </button>
              </div>
            ) : null}

            {/* Finished Exported MP4 Quick Card (when ready, show immediately) */}
            {videoExport.exportedVideo ? (
              <div
                data-testid="step3-exported-video-ready"
                className="rounded-xl bg-emerald-50/70 dark:bg-emerald-500/10 border border-emerald-300/70 dark:border-emerald-500/35 p-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-800 dark:text-emerald-200 truncate">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{videoExport.exportedVideo.fileName}</span>
                  </span>
                  <button
                    type="button"
                    onClick={videoExport.onClearExportedVideo}
                    aria-label="Đóng thông báo video thành phẩm"
                    className="p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-white"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={videoExport.onSaveExportedVideoAgain}
                  disabled={videoExport.isSavingCopy}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition-colors disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>
                    {videoExport.isSavingCopy
                      ? 'Đang lưu bản sao...'
                      : 'Tải lại bản MP4 thành phẩm'}
                  </span>
                </button>
              </div>
            ) : null}

            {/* EXPORT ASPECT RATIO & FIT MODE (Default 9:16 Reels/TikTok + blur_pad) */}
            {onChangeExportAspectRatio ? (
              <div
                data-testid="export-aspect-ratio-card"
                className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-[#0D1629] p-3 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-900 dark:text-white">
                    Tỷ lệ khung hình xuất
                  </span>
                  <span className="text-[10px] font-mono font-semibold text-cyan-700 dark:text-[#22D3EE]">
                    {exportAspectRatio === '9:16'
                      ? '1080×1920'
                      : exportAspectRatio === '16:9'
                        ? '1920×1080'
                        : exportAspectRatio === '1:1'
                          ? '1080×1080'
                          : 'Gốc'}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { id: '9:16', label: '9:16 Reels/TikTok', testId: 'export-aspect-9-16' },
                      { id: '16:9', label: '16:9 Ngang', testId: 'export-aspect-16-9' },
                      { id: '1:1', label: '1:1 Vuông', testId: 'export-aspect-1-1' },
                      { id: 'original', label: 'Gốc (Tự động)', testId: 'export-aspect-original' },
                    ] as Array<{ id: ExportAspectRatio; label: string; testId: string }>
                  ).map((item) => {
                    const active = exportAspectRatio === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-testid={item.testId}
                        aria-pressed={active}
                        onClick={() => onChangeExportAspectRatio(item.id)}
                        className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold border transition-colors text-center ${
                          active
                            ? 'bg-cyan-500/15 border-cyan-500 dark:border-[#22D3EE] text-cyan-900 dark:text-[#22D3EE]'
                            : 'bg-white dark:bg-[#111A2E] border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:border-cyan-400/60'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>

                {exportAspectRatio !== 'original' && onChangeVideoFitMode ? (
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200/80 dark:border-white/10">
                    <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                      Kiểu lấp khung
                    </span>
                    <div className="inline-flex rounded-lg bg-white dark:bg-[#111A2E] p-0.5 border border-slate-200 dark:border-white/10">
                      <button
                        type="button"
                        data-testid="export-fit-blur_pad"
                        aria-pressed={videoFitMode === 'blur_pad'}
                        onClick={() => onChangeVideoFitMode('blur_pad')}
                        className={`px-2 py-1 rounded-md text-[10px] font-bold transition-colors ${
                          videoFitMode === 'blur_pad'
                            ? 'bg-cyan-600 dark:bg-[#22D3EE] text-white dark:text-slate-950'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        Nền mờ đủ khung
                      </button>
                      <button
                        type="button"
                        data-testid="export-fit-crop_fill"
                        aria-pressed={videoFitMode === 'crop_fill'}
                        onClick={() => onChangeVideoFitMode('crop_fill')}
                        className={`px-2 py-1 rounded-md text-[10px] font-bold transition-colors ${
                          videoFitMode === 'crop_fill'
                            ? 'bg-cyan-600 dark:bg-[#22D3EE] text-white dark:text-slate-950'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        Cắt đầy khung
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* HARDSUB KHMER CONTROL CARD (Default OFF -> keeps -c:v copy instant export) */}
            {subtitleStyle && onChangeSubtitleStyle ? (
              <div
                data-testid="hardsub-control-card"
                className={`rounded-xl border transition-colors p-3 space-y-3 ${
                  subtitleStyle.enabled
                    ? 'bg-cyan-50/50 dark:bg-cyan-500/8 border-cyan-300/80 dark:border-cyan-400/35'
                    : 'bg-slate-50/70 dark:bg-[#0D1629] border-slate-200 dark:border-white/10'
                }`}
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <Subtitles
                      className={`w-4 h-4 shrink-0 ${
                        subtitleStyle.enabled
                          ? 'text-cyan-600 dark:text-[#22D3EE]'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                          Gắn cứng phụ đề vào video (Hardsub)
                        </span>
                        {subtitleStyle.enabled ? (
                          <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 text-[9px] font-extrabold text-cyan-800 dark:text-[#22D3EE] uppercase tracking-wider shrink-0">
                            GPU
                          </span>
                        ) : null}
                      </div>
                      <p className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                        {subtitleStyle.enabled
                          ? 'Áp dụng cho cả Xuất lẻ & Batch 10 video'
                          : 'Đang tắt — giữ tốc độ xuất MP4 siêu nhanh (-c:v copy)'}
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={subtitleStyle.enabled}
                    aria-label="Bật tắt gắn cứng phụ đề Khmer vào video"
                    data-testid="hardsub-toggle"
                    onClick={() =>
                      onChangeSubtitleStyle({ enabled: !subtitleStyle.enabled })
                    }
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                      subtitleStyle.enabled
                        ? 'bg-[#06B6D4] border-cyan-400'
                        : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                        subtitleStyle.enabled ? 'translate-x-4' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>

                {subtitleStyle.enabled && activeSubtitleControls ? (
                  <div
                    data-testid="hardsub-controls-body"
                    className="space-y-3 pt-2.5 border-t border-cyan-200/70 dark:border-white/10"
                  >
                    {/* 0. Per-Segment Override Summary & Scope Status */}
                    {customSubtitleOverrideCount > 0 ? (
                      <div
                        data-testid="export-custom-override-summary"
                        className="rounded-lg bg-amber-500/12 border border-amber-500/40 px-2.5 py-2 flex flex-wrap items-center justify-between gap-2"
                      >
                        <span className="text-[11px] font-semibold text-amber-800 dark:text-amber-200">
                          Đang có <strong>{customSubtitleOverrideCount}</strong> câu dùng kiểu riêng · Các câu còn lại dùng kiểu chung
                        </span>
                        {onResetAllSegmentSubtitleOverrides ? (
                          <button
                            type="button"
                            data-testid="reset-all-segment-overrides"
                            onClick={onResetAllSegmentSubtitleOverrides}
                            className="px-2 py-1 rounded-md bg-amber-500/20 hover:bg-amber-500/35 border border-amber-500/45 text-[10px] font-bold text-amber-900 dark:text-amber-100 transition-colors whitespace-nowrap"
                          >
                            Đặt lại tất cả về đồng bộ chung
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {subtitleEditScope === 'segment' && selectedSegmentInfo.line ? (
                      <div className="rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-400/50 px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-1.5">
                        <span className="text-[10px] font-extrabold text-amber-800 dark:text-amber-300">
                          Đang chỉnh riêng: Câu #{selectedSegmentInfo.index}
                        </span>
                        <div className="flex items-center gap-1">
                          {selectedSegmentHasOverride && onResetSegmentSubtitleStyle ? (
                            <button
                              type="button"
                              onClick={() =>
                                onResetSegmentSubtitleStyle(selectedSegmentInfo.line!.id)
                              }
                              className="px-1.5 py-0.5 rounded bg-amber-500/20 text-[9px] font-bold text-amber-900 dark:text-amber-200"
                            >
                              Đặt lại
                            </button>
                          ) : null}
                          {onApplySegmentStyleToAll ? (
                            <button
                              type="button"
                              onClick={() =>
                                onApplySegmentStyleToAll(selectedSegmentInfo.line!.id)
                              }
                              className="px-1.5 py-0.5 rounded bg-cyan-500/20 text-[9px] font-bold text-cyan-800 dark:text-cyan-200"
                            >
                              Áp dụng cho tất cả
                            </button>
                          ) : null}
                          {onChangeSubtitleEditScope ? (
                            <button
                              type="button"
                              onClick={() => onChangeSubtitleEditScope('global')}
                              className="px-1.5 py-0.5 rounded bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/15 text-[9px] font-bold text-slate-700 dark:text-slate-200"
                            >
                              Về tất cả câu
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}

                    {/* 1. 6 One-Tap Cover & Highlight Presets */}
                    <div className="space-y-1.5">
                      <span className="text-[11px] font-bold text-slate-700 dark:text-slate-200">
                        Mẫu hiển thị &amp; che sub gốc
                      </span>
                      <div className="grid grid-cols-2 gap-1.5">
                        {QUICK_SUBTITLE_PRESETS.map((presetId) => {
                          const meta = SUBTITLE_PRESET_META[presetId];
                          const isActive = activeSubtitleControls.preset === presetId;
                          return (
                            <button
                              key={presetId}
                              type="button"
                              data-testid={`hardsub-preset-${presetId}`}
                              onClick={() =>
                                onSelectSubtitlePreset
                                  ? onSelectSubtitlePreset(presetId)
                                  : onChangeSubtitleStyle({
                                      preset: presetId,
                                      bgOpacity: meta.defaultBgOpacity,
                                      showVietnamese: meta.defaultShowVietnamese,
                                    })
                              }
                              className={`text-left px-2.5 py-1.5 rounded-lg border transition-all ${
                                isActive
                                  ? subtitleEditScope === 'segment'
                                    ? 'bg-amber-500/15 border-amber-500 text-amber-900 dark:text-amber-100 shadow-xs'
                                    : 'bg-cyan-500/15 border-cyan-500 dark:border-[#22D3EE] text-cyan-900 dark:text-white shadow-xs'
                                  : 'bg-white/80 dark:bg-[#111A2E] border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:border-cyan-400/60'
                              }`}
                            >
                              <div className="text-[11px] font-bold leading-tight">
                                {meta.label}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                                {meta.shortDesc}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* 1b. Optional Bilingual Vietnamese Subtitle Toggle (Default OFF) */}
                    <div className="flex items-center justify-between gap-2.5 rounded-lg bg-white/80 dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 px-2.5 py-2">
                      <div className="min-w-0">
                        <span className="text-[11px] font-bold text-slate-800 dark:text-slate-100 block truncate">
                          Hiện phụ đề tiếng Việt (Song ngữ)
                        </span>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 block truncate">
                          {activeSubtitleControls.showVietnamese
                            ? 'Đang hiện thêm dòng dịch Việt bên dưới chữ Khmer'
                            : 'Đang tắt — chỉ hiển thị phụ đề tiếng Khmer sạch đẹp'}
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={activeSubtitleControls.showVietnamese}
                        aria-label="Hiện phụ đề tiếng Việt (Song ngữ)"
                        data-testid="hardsub-vietnamese-toggle"
                        onClick={() =>
                          onChangeSubtitleStyle({
                            showVietnamese: !activeSubtitleControls.showVietnamese,
                          })
                        }
                        className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors ${
                          activeSubtitleControls.showVietnamese
                            ? 'bg-[#06B6D4] border-cyan-400'
                            : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                        }`}
                      >
                        <span
                          className={`inline-block h-3 w-3 rounded-full bg-white shadow-xs transition-transform ${
                            activeSubtitleControls.showVietnamese ? 'translate-x-3.5' : 'translate-x-0.5'
                          }`}
                        />
                      </button>
                    </div>

                    {/* 2. Quick Position Row + Safe Zone Toggle */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="text-[11px] font-bold text-slate-700 dark:text-slate-200">
                          Vị trí nhanh
                        </span>
                        <span className="text-[10px] font-mono text-cyan-700 dark:text-[#22D3EE]">
                          Y: {Math.round(activeSubtitleControls.posY * 100)}% ·{' '}
                          {Math.abs(activeSubtitleControls.posX - 0.5) < 0.005
                            ? 'Giữa'
                            : `X: ${Math.round(activeSubtitleControls.posX * 100)}%`}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {[
                          { label: 'Trên', posY: 0.15, testId: 'hardsub-pos-top' },
                          { label: 'Giữa', posY: 0.5, testId: 'hardsub-pos-middle' },
                          { label: 'Dưới', posY: 0.8, testId: 'hardsub-pos-bottom' },
                        ].map((btn) => {
                          const active = Math.abs(activeSubtitleControls.posY - btn.posY) < 0.02;
                          return (
                            <button
                              key={btn.testId}
                              type="button"
                              data-testid={btn.testId}
                              onClick={() => onChangeSubtitleStyle({ posY: btn.posY })}
                              className={`px-2 py-1 rounded-md text-[11px] font-bold border transition-colors ${
                                active
                                  ? 'bg-cyan-600 dark:bg-[#22D3EE] text-white dark:text-slate-950 border-cyan-600 dark:border-[#22D3EE]'
                                  : 'bg-white dark:bg-[#111A2E] text-slate-700 dark:text-slate-200 border-slate-200 dark:border-white/10 hover:border-cyan-400/60'
                              }`}
                            >
                              {btn.label}
                            </button>
                          );
                        })}

                        <button
                          type="button"
                          data-testid="hardsub-pos-center-x"
                          onClick={() => onChangeSubtitleStyle({ posX: 0.5 })}
                          className="px-2 py-1 rounded-md text-[11px] font-semibold bg-white dark:bg-[#111A2E] text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-white/10 hover:border-cyan-400/60 transition-colors"
                        >
                          Căn giữa
                        </button>

                        <button
                          type="button"
                          data-testid="hardsub-safe-zone-toggle"
                          aria-pressed={subtitleStyle.showSafeZone}
                          onClick={() =>
                            onChangeSubtitleStyle({
                              showSafeZone: !subtitleStyle.showSafeZone,
                            })
                          }
                          className={`ml-auto inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-bold border transition-colors ${
                            subtitleStyle.showSafeZone
                              ? 'bg-rose-500/15 border-rose-400/70 text-rose-700 dark:text-rose-300'
                              : 'bg-white dark:bg-[#111A2E] border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-rose-400/50'
                          }`}
                        >
                          <Shield className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>Safe Zone</span>
                        </button>
                      </div>

                      <p className="flex items-center gap-1 text-[10px] text-slate-500 dark:text-slate-400">
                        <Move className="w-3 h-3 text-cyan-600 dark:text-[#22D3EE] shrink-0" aria-hidden="true" />
                        <span>
                          Mẹo: Kéo thả trực tiếp khung chữ trên video để đặt vị trí bất kỳ
                        </span>
                      </p>
                    </div>

                    {/* 3. Font Selector + 3 Compact Sliders */}
                    <div className="space-y-2.5 pt-2 border-t border-cyan-200/60 dark:border-white/10">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="hardsub-font-select"
                          className="text-[11px] font-semibold text-slate-700 dark:text-slate-200"
                        >
                          Font chữ Khmer
                        </label>
                        <select
                          id="hardsub-font-select"
                          data-testid="hardsub-font-select"
                          value={activeSubtitleControls.fontFamily}
                          onChange={(e) =>
                            onChangeSubtitleStyle({
                              fontFamily: e.target.value as KhmerSubtitleFontFamily,
                            })
                          }
                          className="px-2 py-1 rounded-lg bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/15 text-[11px] font-semibold text-slate-800 dark:text-slate-100"
                        >
                          {KHMER_SUBTITLE_FONTS.map((font) => (
                            <option key={font} value={font}>
                              {font}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="grid grid-cols-1 gap-2">
                        <div className="space-y-0.5">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                              Cỡ chữ
                            </span>
                            <span className="font-mono tabular-nums text-cyan-700 dark:text-[#22D3EE] font-bold">
                              {activeSubtitleControls.fontSizePercent.toFixed(1)}%
                            </span>
                          </div>
                          <input
                            type="range"
                            data-testid="hardsub-font-size-slider"
                            aria-label="Cỡ chữ phụ đề Khmer"
                            min={2.2}
                            max={8.5}
                            step={0.1}
                            value={activeSubtitleControls.fontSizePercent}
                            onChange={(e) =>
                              onChangeSubtitleStyle({
                                fontSizePercent: Number(e.target.value),
                              })
                            }
                            className="w-full studio-slider"
                          />
                        </div>

                        <div className="space-y-0.5">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                              Vị trí dọc (Y%)
                            </span>
                            <span className="font-mono tabular-nums text-cyan-700 dark:text-[#22D3EE] font-bold">
                              {Math.round(activeSubtitleControls.posY * 100)}%
                            </span>
                          </div>
                          <input
                            type="range"
                            data-testid="hardsub-pos-y-slider"
                            aria-label="Vị trí dọc phụ đề"
                            min={8}
                            max={92}
                            step={1}
                            value={Math.round(activeSubtitleControls.posY * 100)}
                            onChange={(e) =>
                              onChangeSubtitleStyle({
                                posY: Number(e.target.value) / 100,
                              })
                            }
                            className="w-full studio-slider"
                          />
                        </div>

                        <div className="space-y-0.5">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                              Độ rộng khung
                            </span>
                            <span className="font-mono tabular-nums text-cyan-700 dark:text-[#22D3EE] font-bold">
                              {activeSubtitleControls.preset === 'full_band'
                                ? '100% (Tràn)'
                                : `${Math.round(activeSubtitleControls.maxWidthPercent)}%`}
                            </span>
                          </div>
                          <input
                            type="range"
                            data-testid="hardsub-max-width-slider"
                            aria-label="Độ rộng khung phụ đề"
                            min={SUBTITLE_MIN_MAX_WIDTH_PERCENT}
                            max={SUBTITLE_MAX_MAX_WIDTH_PERCENT}
                            step={1}
                            disabled={activeSubtitleControls.preset === 'full_band'}
                            value={
                              activeSubtitleControls.preset === 'full_band'
                                ? 100
                                : Math.round(activeSubtitleControls.maxWidthPercent)
                            }
                            onChange={(e) =>
                              onChangeSubtitleStyle({
                                maxWidthPercent: Number(e.target.value),
                              })
                            }
                            className="w-full studio-slider disabled:opacity-45"
                          />
                        </div>

                        <div className="space-y-0.5">
                          <div className="flex items-center justify-between text-[11px] gap-2">
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                              Chiều cao khung
                            </span>
                            <div className="flex items-center gap-1.5">
                              {activeSubtitleControls.boxHeightPercent > 0 ? (
                                <button
                                  type="button"
                                  data-testid="hardsub-box-height-reset"
                                  onClick={() =>
                                    onChangeSubtitleStyle({ boxHeightPercent: 0 })
                                  }
                                  className="px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-white/10 hover:bg-cyan-500/20 text-[9px] font-bold text-slate-700 dark:text-cyan-200 transition-colors"
                                >
                                  Khít chữ
                                </button>
                              ) : null}
                              <span className="font-mono tabular-nums text-cyan-700 dark:text-[#22D3EE] font-bold">
                                {activeSubtitleControls.boxHeightPercent > 0
                                  ? `${Math.round(activeSubtitleControls.boxHeightPercent)}%`
                                  : 'Khít chữ'}
                              </span>
                            </div>
                          </div>
                          <input
                            type="range"
                            data-testid="hardsub-box-height-slider"
                            aria-label="Chiều cao khung phụ đề"
                            min={0}
                            max={SUBTITLE_MAX_BOX_HEIGHT_PERCENT}
                            step={1}
                            value={Math.round(activeSubtitleControls.boxHeightPercent)}
                            onChange={(e) => {
                              const raw = Number(e.target.value);
                              if (raw <= 0) {
                                onChangeSubtitleStyle({ boxHeightPercent: 0 });
                              } else if (raw < SUBTITLE_MIN_BOX_HEIGHT_PERCENT) {
                                onChangeSubtitleStyle({
                                  boxHeightPercent:
                                    activeSubtitleControls.boxHeightPercent === 0
                                      ? SUBTITLE_MIN_BOX_HEIGHT_PERCENT
                                      : 0,
                                });
                              } else {
                                onChangeSubtitleStyle({ boxHeightPercent: raw });
                              }
                            }}
                            className="w-full studio-slider"
                          />
                        </div>

                        {SUBTITLE_PRESET_META[activeSubtitleControls.preset]
                          .usesBackgroundBox || activeSubtitleControls.bgOpacity > 0.01 ? (
                          <div className="space-y-0.5">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="font-semibold text-slate-700 dark:text-slate-200">
                                Độ đục nền
                              </span>
                              <span className="font-mono tabular-nums text-cyan-700 dark:text-[#22D3EE] font-bold">
                                {Math.round(activeSubtitleControls.bgOpacity * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              data-testid="hardsub-bg-opacity-slider"
                              aria-label="Độ đục nền phụ đề"
                              min={0}
                              max={100}
                              step={5}
                              value={Math.round(activeSubtitleControls.bgOpacity * 100)}
                              onChange={(e) =>
                                onChangeSubtitleStyle({
                                  bgOpacity: Number(e.target.value) / 100,
                                })
                              }
                              className="w-full studio-slider"
                            />
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* COLLAPSIBLE ADVANCED EXPORT (Subtitles .SRT/.VTT, Auto-Save Folder, CFR Sync Lock) */}
            <div className="pt-2 border-t border-slate-200 dark:border-white/10">
              <button
                type="button"
                data-testid="step3-advanced-export-toggle"
                onClick={() => setIsExportAdvancedOpen((v) => !v)}
                aria-expanded={isExportAdvancedOpen}
                className="w-full flex items-center justify-between gap-2 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
              >
                <span className="inline-flex items-center gap-1.5">
                  <FileText className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                  <span>Tùy chỉnh nâng cao (Phụ đề .SRT/.VTT, Thư mục lưu, CFR)</span>
                </span>
                {isExportAdvancedOpen ? (
                  <ChevronUp className="w-4 h-4 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
              </button>

              {isExportAdvancedOpen ? (
                <div
                  data-testid="step3-advanced-export-content"
                  className="mt-3 space-y-4 pt-3 border-t border-slate-100 dark:border-white/10"
                >
                  {/* Bilingual Subtitle Exporter (.SRT / .VTT — 0đ API) */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                        Xuất phụ đề song ngữ (0đ API)
                      </span>
                      <select
                        value={subtitleLangMode}
                        onChange={(e) =>
                          setSubtitleLangMode(e.target.value as SubtitleLanguageMode)
                        }
                        aria-label="Ngôn ngữ phụ đề"
                        className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-[#0D1629] border border-slate-200 dark:border-white/15 text-[11px] font-semibold text-slate-800 dark:text-slate-100"
                      >
                        <option value="bilingual">Song ngữ (KM + VI)</option>
                        <option value="khmer">Chỉ tiếng Khmer</option>
                        <option value="vietnamese">Chỉ tiếng Việt</option>
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        data-testid="step3-export-srt-button"
                        onClick={() => handleExportSubtitle('srt')}
                        disabled={lines.length === 0}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#16213A] dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors disabled:opacity-40"
                      >
                        <Download className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                        <span>Tải .SRT</span>
                      </button>
                      <button
                        type="button"
                        data-testid="step3-export-vtt-button"
                        onClick={() => handleExportSubtitle('vtt')}
                        disabled={lines.length === 0}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#16213A] dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors disabled:opacity-40"
                      >
                        <Download className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                        <span>Tải .VTT</span>
                      </button>
                    </div>
                  </div>

                  {/* Auto-Save Folder & CFR Sync Lock via VideoExportSection (without duplicating Export CTA) */}
                  <VideoExportSection
                    hidePrimaryExportButton
                    hasVideoSource={hasVideoSource}
                    hasActiveAudio={Boolean(activeTake)}
                    hasVoiceOnlyAudio={hasVoiceOnlyAudio}
                    hasOriginalVideoAudioMixed={
                      settings.keepOriginalVideoAudio && hasVideoSource
                    }
                    videoFileName={videoExport.videoFileName}
                    autoSaveEnabled={videoExport.autoSaveEnabled}
                    onToggleAutoSave={videoExport.onToggleAutoSave}
                    folderName={videoExport.folderName}
                    folderPermission={videoExport.folderPermission}
                    canPickFolderInEnv={videoExport.canPickFolderInEnv}
                    isIframeEnv={videoExport.isIframeEnv}
                    iframeBlockedHintVisible={videoExport.iframeBlockedHintVisible}
                    onPickFolder={videoExport.onPickFolder}
                    onClearFolder={videoExport.onClearFolder}
                    onRegrantFolderPermission={videoExport.onRegrantFolderPermission}
                    exportTrackMode={videoExport.exportTrackMode}
                    onChangeExportTrackMode={videoExport.onChangeExportTrackMode}
                    originalAudioPercent={videoExport.originalAudioPercent}
                    onChangeOriginalAudioPercent={videoExport.onChangeOriginalAudioPercent}
                    forceCfrSync={videoExport.forceCfrSync}
                    onToggleForceCfrSync={videoExport.onToggleForceCfrSync}
                    isExportingVideo={videoExport.isExportingVideo}
                    exportProgressPercent={videoExport.exportProgressPercent}
                    exportProgressLabel={videoExport.exportProgressLabel}
                    exportError={videoExport.exportError}
                    onExportVideo={videoExport.onExportVideo}
                    onCancelExport={videoExport.onCancelExport}
                    exportedVideo={videoExport.exportedVideo}
                    isSavingCopy={videoExport.isSavingCopy}
                    onSaveExportedVideoAgain={videoExport.onSaveExportedVideoAgain}
                    onClearExportedVideo={videoExport.onClearExportedVideo}
                    canExportMp4={canExportMp4}
                    canUseAutoSaveFolder={canUseAutoSaveFolder}
                    isPlanExpired={isPlanExpired}
                    onOpenUpgradeModal={onOpenUpgradeModal}
                    isAdmin={isAdmin}
                  />
                </div>
              ) : null}
            </div>
          </>
        )}
      </div>

      {/* PINNED BOTTOM PRIMARY CTA: Xuất Video MP4 */}
      <div className="px-4 py-3.5 border-t border-slate-200 dark:border-white/10 bg-slate-50/90 dark:bg-[#0D1629] space-y-2">
        {videoExport.exportError ? (
          <div
            role="alert"
            data-testid="step3-export-error"
            className="flex items-start gap-1.5 rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/35 px-2.5 py-2 text-[11px] text-red-700 dark:text-red-300"
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{videoExport.exportError}</span>
          </div>
        ) : null}

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="step3-export-mp4-button"
            onClick={() => {
              if (!canExportMp4 && onOpenUpgradeModal) {
                onOpenUpgradeModal();
                return;
              }
              videoExport.onExportVideo();
            }}
            disabled={!canClickExportMp4 && canExportMp4}
            className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-extrabold text-sm shadow-md shadow-cyan-500/20 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
          >
            {videoExport.isExportingVideo ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                <span>Đang xuất MP4 ({videoExport.exportProgressPercent}%)</span>
              </>
            ) : !canExportMp4 ? (
              <>
                <Crown className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Nâng cấp để Xuất Video MP4</span>
              </>
            ) : (
              <>
                <Film className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Xuất Video MP4</span>
              </>
            )}
          </button>

          {videoExport.isExportingVideo ? (
            <button
              type="button"
              onClick={videoExport.onCancelExport}
              className="px-3 py-3 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-xs font-bold text-slate-700 dark:text-slate-200 transition-colors shrink-0"
            >
              Hủy
            </button>
          ) : null}
        </div>

        {/* Live Export Format Summary */}
        <p
          data-testid="export-format-summary"
          className="text-[11px] font-medium text-slate-600 dark:text-slate-300 text-center"
        >
          {exportFormatSummary}
        </p>

        {videoExport.isExportingVideo ? (
          <div className="space-y-1">
            <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-cyan-500 transition-all duration-200"
                style={{
                  width: `${Math.max(4, Math.min(100, videoExport.exportProgressPercent))}%`,
                }}
              />
            </div>
            <p className="text-[11px] text-cyan-700 dark:text-[#22D3EE] text-center">
              {videoExport.exportProgressLabel || 'Đang đóng gói video MP4...'}
            </p>
          </div>
        ) : subtitleStyle?.enabled ? (
          <p
            data-testid="hardsub-gpu-export-note"
            className="text-[11px] text-cyan-700 dark:text-[#22D3EE] text-center"
          >
            Đang bật Hardsub GPU — xuất video sẽ mất thêm vài giây để ghi chữ vào khung hình.
          </p>
        ) : !hasVideoSource ? (
          <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">
            Tải video ở Bước 1 để bật xuất MP4 (vẫn có thể tải file âm thanh .WAV).
          </p>
        ) : !activeTake ? (
          <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">
            Bấm &ldquo;Tạo lồng tiếng&rdquo; trước để có âm thanh Khmer ghép vào MP4.
          </p>
        ) : null}
      </div>
    </section>
  );
};
