import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioWaveform,
  Check,
  CheckCircle2,
  Download,
  Film,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  Subtitles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  CharacterProfile,
  DialogueLine,
  ExportAspectRatio,
  LineTimingMetrics,
  RecordingTake,
  VideoFitMode,
  VoiceMode,
} from '../types';
import { formatTimecode } from '../utils/scriptHelpers';
import {
  buildNleTimelineBlocks,
  buildTimeRulerTicks,
  findActiveLineIdAtTime,
} from '../utils/studioUiHelpers';
import { sanitizeWavDownloadFilename } from '../utils/recordingHistoryHelpers';
import {
  QUICK_SUBTITLE_PRESETS,
  SUBTITLE_PRESET_META,
  buildHardsubCues,
  findActiveHardsubCue,
  type SubtitlePresetId,
  type SubtitleStyleConfig,
} from '../utils/khmerSubtitleRenderer';
import { SubtitlePreviewOverlay } from './SubtitlePreviewOverlay';

interface SyncVideoPreviewModalProps {
  open: boolean;
  onClose: () => void;
  videoUrl: string | null;
  videoFileName: string;
  take: RecordingTake | null;
  lines: DialogueLine[];
  characters?: CharacterProfile[];
  voiceMode?: VoiceMode;
  lineTimingMetrics: Record<string, LineTimingMetrics>;
  originalSpeechDuckLevel?: number;
  isExportingVideo?: boolean;
  exportProgressPercent?: number;
  canExportMp4?: boolean;
  onExportVideo?: () => void;
  onOpenUpgradeModal?: () => void;
  subtitleStyle?: SubtitleStyleConfig;
  onChangeSubtitleStyle?: (patch: Partial<SubtitleStyleConfig>) => void;
  onSelectSubtitlePreset?: (preset: SubtitlePresetId) => void;
  exportAspectRatio?: ExportAspectRatio;
  videoFitMode?: VideoFitMode;
}

const NLE_BG_BARS = [
  28, 42, 36, 58, 46, 32, 52, 40, 34, 56, 66, 48, 38, 60, 44, 30, 50, 62, 42,
  36, 54, 58, 40, 34, 48, 60, 46, 32, 54, 42, 36, 46, 38, 52, 44, 34, 56, 48,
  40, 36,
];

export const SyncVideoPreviewModal: React.FC<SyncVideoPreviewModalProps> = ({
  open,
  onClose,
  videoUrl,
  videoFileName,
  take,
  lines,
  characters = [],
  voiceMode = 'single',
  lineTimingMetrics,
  originalSpeechDuckLevel = 25,
  isExportingVideo = false,
  exportProgressPercent = 0,
  canExportMp4 = true,
  onExportVideo,
  onOpenUpgradeModal,
  subtitleStyle,
  onChangeSubtitleStyle,
  onSelectSubtitlePreset,
  exportAspectRatio = '9:16',
  videoFitMode = 'blur_pad',
}) => {
  const modalStageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const bgVideoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const cueRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const timelineContainerRef = useRef<HTMLDivElement | null>(null);

  const [audioSourceMode, setAudioSourceMode] = useState<'dub' | 'original'>('dub');
  const [showKhmerSub, setShowKhmerSub] = useState(true);
  const [showVietnameseSub, setShowVietnameseSub] = useState(
    Boolean(subtitleStyle?.showVietnamese)
  );
  const [videoNaturalDimensions, setVideoNaturalDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const [audioDuration, setAudioDuration] = useState(0);
  const [volume, setVolume] = useState(100);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [takeAudioUrl, setTakeAudioUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setTakeAudioUrl(null);
      return;
    }
    if (take?.mixedWavUrl) {
      setTakeAudioUrl(take.mixedWavUrl);
      return;
    }
    if (!take?.audioBlob) {
      setTakeAudioUrl(null);
      return;
    }
    const url = URL.createObjectURL(take.audioBlob);
    setTakeAudioUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [open, take?.id, take?.mixedWavUrl, take?.audioBlob]);

  // Strictly enforce mutual exclusion between dubbed audio and original video track
  const applyExclusiveAudio = (mode: 'dub' | 'original', volPercent: number) => {
    const vid = videoRef.current;
    const aud = audioRef.current;
    const norm = Math.max(0, Math.min(1, volPercent / 100));

    if (mode === 'dub') {
      if (vid) {
        vid.muted = true;
        vid.volume = 0;
      }
      if (aud) {
        aud.muted = false;
        aud.volume = norm;
      }
    } else {
      if (aud) {
        aud.muted = true;
        aud.volume = 0;
      }
      if (vid) {
        vid.muted = false;
        vid.volume = norm;
      }
    }
  };

  useEffect(() => {
    setShowVietnameseSub(Boolean(subtitleStyle?.showVietnamese));
  }, [subtitleStyle?.showVietnamese]);

  useEffect(() => {
    if (!open) {
      videoRef.current?.pause();
      bgVideoRef.current?.pause();
      audioRef.current?.pause();
      setIsPlaying(false);
      setPlaybackError(null);
      return;
    }

    setAudioSourceMode('dub');
    setShowVietnameseSub(Boolean(subtitleStyle?.showVietnamese));
    setCurrentTime(0);
    setIsPlaying(false);
    setPlaybackError(null);

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
    };
  }, [open, onClose]);

  useEffect(() => {
    applyExclusiveAudio(audioSourceMode, volume);
  }, [audioSourceMode, volume, open]);

  const effectiveDuration = Math.max(
    1,
    videoDuration,
    audioDuration,
    take?.durationSec ?? 0
  );

  const timelineBlocks = useMemo(
    () => buildNleTimelineBlocks(lines, characters, effectiveDuration, voiceMode),
    [lines, characters, effectiveDuration, voiceMode]
  );

  const rulerTicks = useMemo(
    () => buildTimeRulerTicks(effectiveDuration, 8),
    [effectiveDuration]
  );

  const activeLineId = useMemo(
    () => findActiveLineIdAtTime(timelineBlocks, currentTime),
    [timelineBlocks, currentTime]
  );

  const activeLine = useMemo(
    () => lines.find((l) => l.id === activeLineId) ?? null,
    [lines, activeLineId]
  );

  const hardsubCues = useMemo(
    () =>
      buildHardsubCues({
        lines,
        lineTimingMetrics,
      }),
    [lines, lineTimingMetrics]
  );

  // Auto-scroll active transcript cue smoothly into view
  useEffect(() => {
    if (!open || !activeLineId) return;
    const el = cueRefs.current[activeLineId];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [open, activeLineId]);

  const AV_SYNC_DRIFT_THRESHOLD_SEC = 0.08;

  const syncDubAudioToVideo = (forceResume = false) => {
    const vid = videoRef.current;
    const aud = audioRef.current;
    if (!vid) return;
    const t = vid.currentTime;
    setCurrentTime(t);
    if (aud && audioSourceMode === 'dub') {
      const audDur = Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : Infinity;
      if (t < audDur && Math.abs(aud.currentTime - t) > AV_SYNC_DRIFT_THRESHOLD_SEC) {
        aud.currentTime = t;
      }
      if (forceResume && !vid.paused && aud.paused && t < audDur - 0.05) {
        void aud.play().catch(() => {});
      }
    }
  };

  // Continuous RAF sync while playing (locked to 0.08s drift tolerance)
  useEffect(() => {
    if (!open || !isPlaying) return;
    let rafId = 0;

    const tick = () => {
      const vid = videoRef.current;
      const aud = audioRef.current;
      if (vid) {
        const t = vid.currentTime;
        setCurrentTime(t);
        if (aud && audioSourceMode === 'dub') {
          const audDur = Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : Infinity;
          const drift = Math.abs(aud.currentTime - t);
          if (drift > AV_SYNC_DRIFT_THRESHOLD_SEC && t < audDur) {
            aud.currentTime = t;
          }
          if (!vid.paused && vid.readyState >= 3 && aud.paused && t < audDur - 0.05) {
            void aud.play().catch(() => {});
          }
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [open, isPlaying, audioSourceMode]);

  if (!open || !videoUrl || !take) return null;

  const seekBoth = (targetSec: number) => {
    const clamped = Math.max(0, Math.min(effectiveDuration, targetSec));
    const vid = videoRef.current;
    const bgVid = bgVideoRef.current;
    const aud = audioRef.current;
    if (vid) {
      vid.currentTime = Math.min(clamped, vid.duration || clamped);
    }
    if (bgVid) {
      bgVid.currentTime = Math.min(clamped, bgVid.duration || clamped);
    }
    if (aud) {
      aud.currentTime = Math.min(clamped, aud.duration || clamped);
    }
    setCurrentTime(clamped);
  };

  const handleTogglePlay = async () => {
    const vid = videoRef.current;
    const bgVid = bgVideoRef.current;
    const aud = audioRef.current;
    if (!vid || !aud) return;
    setPlaybackError(null);

    if (isPlaying) {
      vid.pause();
      bgVid?.pause();
      aud.pause();
      setIsPlaying(false);
      return;
    }

    if (vid.ended || vid.currentTime >= effectiveDuration - 0.08) {
      seekBoth(0);
    } else {
      aud.currentTime = Math.min(vid.currentTime, aud.duration || vid.currentTime);
      if (bgVid) bgVid.currentTime = vid.currentTime;
    }

    applyExclusiveAudio(audioSourceMode, volume);

    try {
      if (bgVid) {
        void bgVid.play().catch(() => {});
      }
      await Promise.all([vid.play(), aud.play()]);
      setIsPlaying(true);
    } catch {
      setPlaybackError(
        'Trình duyệt chặn tự phát đồng bộ. Hãy bấm nút Phát lại một lần nữa.'
      );
      vid.pause();
      bgVid?.pause();
      aud.pause();
      setIsPlaying(false);
    }
  };

  const handleTimelineClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const container = timelineContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekBoth(ratio * effectiveDuration);
  };

  const handleDownloadWav = () => {
    const filename = sanitizeWavDownloadFilename(take.title || videoFileName, 'mix');
    if (take.audioBlob) {
      const url = URL.createObjectURL(take.audioBlob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }
    if (take.mixedWavUrl) {
      const link = document.createElement('a');
      link.href = take.mixedWavUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  };

  const playheadPercent = Math.max(
    0,
    Math.min(100, (currentTime / effectiveDuration) * 100)
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-preview-title"
      data-testid="sync-video-preview-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4 bg-slate-950/85 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-6xl max-h-[94vh] flex flex-col rounded-2xl bg-white dark:bg-[#0B1120] border border-slate-200 dark:border-white/15 shadow-2xl overflow-hidden">
        {/* Hidden Dubbed WAV Audio Element */}
        {takeAudioUrl ? (
          <audio
            ref={audioRef}
            src={takeAudioUrl}
            preload="auto"
            onLoadedMetadata={(e) => {
              if (Number.isFinite(e.currentTarget.duration)) {
                setAudioDuration(e.currentTarget.duration);
              }
              applyExclusiveAudio(audioSourceMode, volume);
            }}
          />
        ) : null}

        {/* SECTION 1: TOP MODAL HEADER & EXCLUSIVE AUDIO / SUBTITLE TOOLBAR */}
        <div className="px-4 sm:px-5 py-3 border-b border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-[#111A2E] space-y-2.5 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-8 h-8 rounded-xl bg-cyan-500/15 border border-cyan-400/40 text-cyan-700 dark:text-cyan-300 flex items-center justify-center shrink-0">
                <Film className="w-4 h-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h2
                  id="sync-preview-title"
                  className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate"
                >
                  Trình xem đồng bộ Video &amp; Lồng tiếng Khmer (NLE Studio)
                </h2>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {videoFileName} · Bản thu: {take.title} ({take.duration})
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng trình xem đồng bộ"
              className="p-2 rounded-xl text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-white/10 transition-colors shrink-0"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {/* Exclusive Audio Switcher + Independent Subtitle Toggles + Volume Summary */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1 border-t border-slate-200/70 dark:border-white/10">
            {/* Mutually Exclusive Track Switcher */}
            <div
              role="radiogroup"
              aria-label="Chọn nguồn âm thanh xem trước"
              className="inline-flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                role="radio"
                aria-checked={audioSourceMode === 'dub'}
                data-testid="nle-switch-dub"
                onClick={() => setAudioSourceMode('dub')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-all whitespace-nowrap ${
                  audioSourceMode === 'dub'
                    ? 'bg-cyan-500/18 border-cyan-400/70 text-cyan-800 dark:text-cyan-200 shadow-[0_0_14px_rgba(34,211,238,0.2)]'
                    : 'bg-white dark:bg-[#16213A] border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <span>Bản lồng tiếng Khmer (Mới)</span>
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                    audioSourceMode === 'dub'
                      ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                      : 'bg-slate-200 dark:bg-slate-800 text-slate-500'
                  }`}
                >
                  {audioSourceMode === 'dub' ? '✓ Hoạt động' : 'Muted'}
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={audioSourceMode === 'original'}
                data-testid="nle-switch-original"
                onClick={() => setAudioSourceMode('original')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-all whitespace-nowrap ${
                  audioSourceMode === 'original'
                    ? 'bg-emerald-500/18 border-emerald-400/70 text-emerald-800 dark:text-emerald-200'
                    : 'bg-white dark:bg-[#16213A] border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <span>Video gốc (Tiếng gốc)</span>
                <span
                  data-testid="sync-preview-muted-guard"
                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                    audioSourceMode === 'original'
                      ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                      : 'bg-slate-200 dark:bg-slate-800 text-slate-500'
                  }`}
                >
                  {audioSourceMode === 'original' ? '✓ Hoạt động' : 'Muted'}
                </span>
              </button>
            </div>

            {/* Independent Subtitle Checkboxes & NLE Hardsub Quick Switch */}
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              {subtitleStyle && onChangeSubtitleStyle ? (
                <button
                  type="button"
                  role="switch"
                  aria-checked={subtitleStyle.enabled}
                  data-testid="nle-hardsub-toggle"
                  onClick={() =>
                    onChangeSubtitleStyle({ enabled: !subtitleStyle.enabled })
                  }
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-bold transition-all whitespace-nowrap ${
                    subtitleStyle.enabled
                      ? 'bg-cyan-500/18 border-cyan-400/70 text-cyan-800 dark:text-[#22D3EE] shadow-[0_0_12px_rgba(34,211,238,0.18)]'
                      : 'bg-white dark:bg-[#16213A] border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-cyan-400/50'
                  }`}
                >
                  <Subtitles className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>Gắn cứng phụ đề (Hardsub)</span>
                  <span
                    aria-hidden="true"
                    className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors ${
                      subtitleStyle.enabled
                        ? 'bg-cyan-500 border-cyan-400'
                        : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                    }`}
                  >
                    <span
                      className={`inline-block h-2.5 w-2.5 rounded-full bg-white transition-transform ${
                        subtitleStyle.enabled ? 'translate-x-3.5' : 'translate-x-0.5'
                      }`}
                    />
                  </span>
                </button>
              ) : null}

              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-semibold text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={showKhmerSub}
                  onChange={(e) => setShowKhmerSub(e.target.checked)}
                  className="w-3.5 h-3.5 rounded accent-cyan-500"
                />
                <span>
                  Phụ đề Khmer:{' '}
                  <strong className={showKhmerSub ? 'text-cyan-600 dark:text-cyan-300' : 'text-slate-400'}>
                    {showKhmerSub ? 'BẬT' : 'TẮT'}
                  </strong>
                </span>
              </label>

              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-semibold text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  data-testid="nle-vietnamese-sub-checkbox"
                  checked={showVietnameseSub}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setShowVietnameseSub(checked);
                    onChangeSubtitleStyle?.({ showVietnamese: checked });
                  }}
                  className="w-3.5 h-3.5 rounded accent-cyan-500"
                />
                <span>
                  Phụ đề Tiếng Việt:{' '}
                  <strong className={showVietnameseSub ? 'text-cyan-600 dark:text-cyan-300' : 'text-slate-400'}>
                    {showVietnameseSub ? 'BẬT' : 'TẮT'}
                  </strong>
                </span>
              </label>

              <span className="hidden xl:inline-flex items-center gap-1 text-[11px] font-mono text-slate-500 dark:text-slate-400 pl-2 border-l border-slate-200 dark:border-white/10">
                Âm lượng lồng tiếng: <strong className="text-cyan-700 dark:text-cyan-300">{volume}%</strong>
                {' | '}
                Nền video: <strong className="text-emerald-700 dark:text-emerald-300">{Math.round(originalSpeechDuckLevel)}%</strong>
              </span>
            </div>
          </div>

          {/* NLE Hardsub Quick Cover Preset Strip (visible when Hardsub is ON) */}
          {subtitleStyle?.enabled && onChangeSubtitleStyle ? (
            <div
              data-testid="nle-hardsub-preset-bar"
              className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200/70 dark:border-white/10"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-bold text-cyan-700 dark:text-[#22D3EE] mr-0.5">
                  Mẫu che sub:
                </span>
                {QUICK_SUBTITLE_PRESETS.map((presetId) => {
                  const meta = SUBTITLE_PRESET_META[presetId];
                  const active = subtitleStyle.preset === presetId;
                  return (
                    <button
                      key={presetId}
                      type="button"
                      data-testid={`nle-hardsub-preset-${presetId}`}
                      aria-pressed={active}
                      onClick={() =>
                        onSelectSubtitlePreset
                          ? onSelectSubtitlePreset(presetId)
                          : onChangeSubtitleStyle({
                              preset: presetId,
                              bgOpacity: meta.defaultBgOpacity,
                              showVietnamese: meta.defaultShowVietnamese,
                            })
                      }
                      className={`px-2 py-1 rounded-md text-[11px] font-bold border transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-cyan-600 dark:bg-[#22D3EE] text-white dark:text-slate-950 border-cyan-600 dark:border-[#22D3EE]'
                          : 'bg-white dark:bg-[#16213A] text-slate-700 dark:text-slate-200 border-slate-200 dark:border-white/10 hover:border-cyan-400/60'
                      }`}
                    >
                      {meta.label}
                    </button>
                  );
                })}
              </div>

              {SUBTITLE_PRESET_META[subtitleStyle.preset].usesBackgroundBox ? (
                <div className="flex items-center gap-2 min-w-[165px]">
                  <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 whitespace-nowrap">
                    Độ đục nền:
                  </span>
                  <input
                    type="range"
                    data-testid="nle-hardsub-opacity-slider"
                    aria-label="Độ đục nền phụ đề trong NLE Studio"
                    min={0}
                    max={100}
                    step={5}
                    value={Math.round(subtitleStyle.bgOpacity * 100)}
                    onChange={(e) =>
                      onChangeSubtitleStyle({
                        bgOpacity: Number(e.target.value) / 100,
                      })
                    }
                    className="w-20 studio-slider"
                  />
                  <span className="text-[11px] font-mono font-bold text-cyan-700 dark:text-[#22D3EE] w-8 text-right">
                    {Math.round(subtitleStyle.bgOpacity * 100)}%
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* SCROLLABLE BODY (MIDDLE 2-COL + BOTTOM NLE TIMELINE) */}
        <div className="flex-1 overflow-y-auto studio-scroll p-4 space-y-4">
          {playbackError ? (
            <p
              role="alert"
              className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-500/10 border border-amber-300 dark:border-amber-500/35 rounded-xl px-3 py-2"
            >
              {playbackError}
            </p>
          ) : null}

          {/* SECTION 2: MIDDLE 2-COLUMN SPLIT (VIDEO PLAYER ~64% + SYNCED TRANSCRIPT ~36%) */}
          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.75fr)_minmax(300px,1fr)] gap-4 items-stretch">
            {/* LEFT: TARGET-ASPECT VIDEO + SUBTITLES + TRANSPORT */}
            <div className="rounded-xl bg-[#060A14] border border-slate-200 dark:border-white/10 overflow-hidden flex flex-col">
              <div className="bg-black flex-1 flex items-center justify-center p-2 overflow-hidden">
                {(() => {
                  const frameClass =
                    exportAspectRatio === '9:16'
                      ? 'aspect-[9/16] h-[360px] sm:h-[400px] w-auto mx-auto'
                      : exportAspectRatio === '1:1'
                        ? 'aspect-square h-[360px] sm:h-[400px] w-auto mx-auto'
                        : 'aspect-video w-full';
                  const useBlurBackdrop =
                    exportAspectRatio !== 'original' && videoFitMode === 'blur_pad';
                  const useCropCover =
                    exportAspectRatio !== 'original' && videoFitMode === 'crop_fill';
                  const effectiveModalStyle: SubtitleStyleConfig | null =
                    subtitleStyle && subtitleStyle.enabled
                      ? {
                          ...subtitleStyle,
                          showVietnamese: showVietnameseSub,
                        }
                      : null;
                  const exactActiveCue = findActiveHardsubCue(hardsubCues, currentTime);
                  const fallbackModalCue =
                    hardsubCues[0] ??
                    (activeLine
                      ? {
                          khmerText: activeLine.khmerText,
                          vietnameseText: activeLine.vietnameseMeaning,
                        }
                      : lines[0]
                        ? {
                            khmerText: lines[0].khmerText,
                            vietnameseText: lines[0].vietnameseMeaning,
                          }
                        : null);
                  const modalActiveCue = exactActiveCue ?? fallbackModalCue;
                  const isModalPlaceholderCue = Boolean(!exactActiveCue && modalActiveCue);

                  return (
                    <div
                      ref={modalStageRef}
                      data-testid="nle-video-aspect-frame"
                      data-aspect-ratio={exportAspectRatio}
                      className={`relative bg-black rounded-lg ${frameClass}`}
                    >
                      <div className="absolute inset-0 overflow-hidden rounded-lg">
                        {useBlurBackdrop ? (
                          <video
                            ref={bgVideoRef}
                            src={videoUrl}
                            muted
                            playsInline
                            preload="auto"
                            aria-hidden="true"
                            className="absolute inset-0 w-full h-full object-cover scale-110 blur-xl opacity-65 brightness-75 pointer-events-none"
                          />
                        ) : null}
                        <video
                          ref={videoRef}
                          src={videoUrl}
                          muted={audioSourceMode === 'dub'}
                          playsInline
                          preload="auto"
                          onLoadedMetadata={(e) => {
                            if (Number.isFinite(e.currentTarget.duration)) {
                              setVideoDuration(e.currentTarget.duration);
                            }
                            if (
                              e.currentTarget.videoWidth > 0 &&
                              e.currentTarget.videoHeight > 0
                            ) {
                              setVideoNaturalDimensions({
                                width: e.currentTarget.videoWidth,
                                height: e.currentTarget.videoHeight,
                              });
                            }
                            applyExclusiveAudio(audioSourceMode, volume);
                          }}
                          onTimeUpdate={() => syncDubAudioToVideo(false)}
                          onPlaying={() => syncDubAudioToVideo(true)}
                          onSeeked={() => syncDubAudioToVideo(false)}
                          onWaiting={() => {
                            bgVideoRef.current?.pause();
                            audioRef.current?.pause();
                          }}
                          onEnded={() => {
                            bgVideoRef.current?.pause();
                            audioRef.current?.pause();
                            setIsPlaying(false);
                          }}
                          onClick={() => void handleTogglePlay()}
                          className={`relative z-10 w-full h-full cursor-pointer ${
                            useCropCover ? 'object-cover' : 'object-contain'
                          }`}
                        />
                      </div>

                      {/* Interactive WYSIWYG Hardsub Overlay (drag + 2-axis resize right inside NLE Studio) */}
                      {effectiveModalStyle && (showKhmerSub || showVietnameseSub) && modalActiveCue ? (
                        <SubtitlePreviewOverlay
                          readOnly={!onChangeSubtitleStyle}
                          stageRef={modalStageRef}
                          videoDimensions={videoNaturalDimensions}
                          cue={{
                            khmerText: showKhmerSub ? modalActiveCue.khmerText : '',
                            vietnameseText: showVietnameseSub ? modalActiveCue.vietnameseText : '',
                          }}
                          styleConfig={effectiveModalStyle}
                          onChangeStyle={onChangeSubtitleStyle}
                          exportAspectRatio={exportAspectRatio}
                          isPreviewPlaceholder={isModalPlaceholderCue}
                        />
                      ) : activeLine && (showKhmerSub || showVietnameseSub) ? (
                        <div className="absolute bottom-3.5 left-4 right-4 z-20 pointer-events-none flex justify-center">
                          <div className="max-w-[92%] rounded-xl bg-slate-950/82 backdrop-blur-sm border border-white/15 px-4 py-2.5 text-center shadow-xl space-y-1">
                            {showKhmerSub ? (
                              <p className="font-khmer text-sm sm:text-base font-bold text-white leading-snug">
                                {activeLine.khmerText}
                              </p>
                            ) : null}
                            {showVietnameseSub && activeLine.vietnameseMeaning ? (
                              <p className="text-xs italic text-cyan-200/95 leading-snug">
                                {activeLine.vietnameseMeaning}
                              </p>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })()}
              </div>

              {/* Transport Controls */}
              <div className="px-3.5 py-2.5 bg-slate-100 dark:bg-[#111A2E] border-t border-slate-200 dark:border-white/10 space-y-2">
                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] font-mono tabular-nums font-bold text-cyan-700 dark:text-cyan-300 w-10 shrink-0">
                    {formatTimecode(currentTime)}
                  </span>
                  <input
                    type="range"
                    data-testid="sync-preview-seekbar"
                    aria-label="Thanh tua video và âm thanh lồng tiếng"
                    min={0}
                    max={effectiveDuration}
                    step={0.05}
                    value={Math.min(currentTime, effectiveDuration)}
                    onChange={(e) => seekBoth(Number(e.target.value))}
                    className="flex-1 studio-slider"
                  />
                  <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 w-10 text-right shrink-0">
                    {formatTimecode(effectiveDuration)}
                  </span>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="sync-preview-play-button"
                      onClick={() => void handleTogglePlay()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-cyan-600 dark:bg-cyan-500 hover:bg-cyan-500 dark:hover:bg-cyan-400 text-white dark:text-slate-950 font-bold text-xs transition-colors"
                    >
                      {isPlaying ? (
                        <>
                          <Pause className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                          Tạm dừng
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                          Phát đồng bộ
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => seekBoth(currentTime - 5)}
                      title="Lùi 5 giây"
                      className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-white dark:bg-[#16213A] hover:bg-slate-200 dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200"
                    >
                      <SkipBack className="w-3.5 h-3.5" aria-hidden="true" />
                      -5s
                    </button>
                    <button
                      type="button"
                      onClick={() => seekBoth(currentTime + 5)}
                      title="Tới 5 giây"
                      className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-white dark:bg-[#16213A] hover:bg-slate-200 dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200"
                    >
                      +5s
                      <SkipForward className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => seekBoth(0)}
                      title="Về đầu 00:00"
                      className="p-1.5 rounded-lg bg-white dark:bg-[#16213A] hover:bg-slate-200 dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200"
                    >
                      <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <div className="flex items-center gap-2 min-w-[130px]">
                    {volume === 0 ? (
                      <VolumeX className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    ) : (
                      <Volume2 className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                    )}
                    <input
                      type="range"
                      aria-label="Âm lượng trình xem đồng bộ"
                      min={0}
                      max={100}
                      step={1}
                      value={volume}
                      onChange={(e) => setVolume(Number(e.target.value))}
                      className="w-24 studio-slider"
                    />
                    <span className="text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300 w-8 text-right">
                      {volume}%
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* RIGHT: SYNCED AUTO-SCROLLING TRANSCRIPT */}
            <div className="rounded-xl bg-slate-50 dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 flex flex-col max-h-[380px] lg:max-h-[430px] overflow-hidden">
              <div className="px-3.5 py-2.5 border-b border-slate-200 dark:border-white/10 flex items-center justify-between gap-2 shrink-0 bg-white/70 dark:bg-[#16213A]/70">
                <span className="text-[11px] font-extrabold uppercase tracking-wider text-cyan-700 dark:text-cyan-300">
                  LỜI THOẠI THEO DÕI ĐỒNG BỘ ({timelineBlocks.length})
                </span>
                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                  Bấm câu để tua tới
                </span>
              </div>

              <div className="flex-1 overflow-y-auto studio-scroll p-2.5 space-y-2">
                {timelineBlocks.map((block) => {
                  const isActive = activeLineId === block.lineId;
                  const metric = lineTimingMetrics[block.lineId];
                  return (
                    <button
                      key={block.lineId}
                      ref={(el) => {
                        cueRefs.current[block.lineId] = el;
                      }}
                      type="button"
                      onClick={() => seekBoth(block.startSec)}
                      className={`w-full text-left rounded-xl border p-2.5 transition-all space-y-1 ${
                        isActive
                          ? 'bg-cyan-50 dark:bg-cyan-500/15 border-cyan-500 dark:border-cyan-400 shadow-[0_0_16px_rgba(34,211,238,0.18)]'
                          : 'bg-white dark:bg-[#16213A]/60 border-slate-200 dark:border-white/10 hover:border-cyan-400/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono">
                        <span
                          className={`font-bold ${
                            isActive
                              ? 'text-cyan-700 dark:text-cyan-300'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          #{block.index + 1} · {formatTimecode(block.startSec)} →{' '}
                          {formatTimecode(block.endSec)}
                        </span>
                        {isActive ? (
                          <span className="inline-flex items-center gap-1 text-cyan-600 dark:text-cyan-300 font-bold">
                            <AudioWaveform className="w-3 h-3 animate-pulse" aria-hidden="true" />
                            Đang phát
                          </span>
                        ) : metric && metric.playbackRate > 1.02 ? (
                          <span className="text-amber-600 dark:text-amber-300 font-semibold">
                            {metric.playbackRate.toFixed(2)}x
                          </span>
                        ) : null}
                      </div>
                      <p className="font-khmer text-xs sm:text-[13px] font-semibold text-slate-900 dark:text-white leading-relaxed line-clamp-2">
                        {block.khmerText}
                      </p>
                      {block.vietnameseText ? (
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-1">
                          {block.vietnameseText}
                        </p>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* SECTION 3: BOTTOM 2-TRACK NLE TIMELINE (~64%) + QUICK EXPORT BLOCK (~36%) */}
          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.75fr)_minmax(300px,1fr)] gap-4 items-stretch">
            {/* LEFT: 2-TRACK INTERACTIVE NLE TIMELINE */}
            <div className="rounded-xl bg-slate-50 dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 p-3.5 space-y-2.5">
              {/* Time Ruler */}
              <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 px-0.5">
                {rulerTicks.map((tick) => (
                  <span key={tick}>{formatTimecode(tick)}</span>
                ))}
              </div>

              {/* Clickable Multi-Track Canvas with Red Playhead */}
              <div
                ref={timelineContainerRef}
                data-testid="nle-interactive-timeline"
                onClick={handleTimelineClick}
                className="relative rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 p-2.5 space-y-2.5 cursor-pointer select-none overflow-hidden"
              >
                {/* Red Vertical Playhead */}
                <div
                  aria-hidden="true"
                  style={{ left: `${playheadPercent}%` }}
                  className="absolute top-0 bottom-0 w-0.5 bg-red-500 z-20 pointer-events-none shadow-[0_0_8px_rgba(239,68,68,0.8)]"
                >
                  <span className="absolute -top-0.5 -left-1.5 w-3.5 h-2.5 rounded-b-sm bg-red-500 block" />
                </div>

                {/* Track 1: Original Audio & BGM */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] font-semibold">
                    <span className="text-slate-600 dark:text-slate-300">
                      Track 1: Âm thanh gốc &amp; Nhạc nền
                    </span>
                    <span className="text-slate-400">
                      {audioSourceMode === 'original' ? 'Đang nghe gốc' : 'Nền tự động'}
                    </span>
                  </div>
                  <div className="flex items-end gap-0.5 h-6 px-1 rounded bg-slate-100 dark:bg-[#16213A]/90 py-1">
                    {NLE_BG_BARS.map((h, i) => (
                      <span
                        key={i}
                        style={{ height: `${h}%` }}
                        className="flex-1 rounded-full bg-slate-400/70 dark:bg-sky-500/40"
                      />
                    ))}
                  </div>
                </div>

                {/* Track 2: Khmer AI Voice Over Dialogue Blocks */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] font-semibold">
                    <span className="text-cyan-700 dark:text-cyan-300">
                      Track 2: Khmer AI Voice Over (Bấm thẻ để tua)
                    </span>
                    <span className="font-mono text-slate-400">
                      {timelineBlocks.length} đoạn thoại
                    </span>
                  </div>
                  <div className="relative h-8 rounded bg-slate-100 dark:bg-[#16213A]/90 overflow-hidden">
                    {timelineBlocks.map((block) => {
                      const isActive = activeLineId === block.lineId;
                      const isSpk2 = block.speakerSlot === 2;
                      return (
                        <button
                          key={block.lineId}
                          type="button"
                          title={`#${block.index + 1} (${formatTimecode(block.startSec)} - ${formatTimecode(block.endSec)}): ${block.khmerText}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            seekBoth(block.startSec);
                          }}
                          style={{
                            left: `${block.leftPercent}%`,
                            width: `${block.widthPercent}%`,
                          }}
                          className={`absolute top-1 bottom-1 rounded px-1 text-[9px] font-bold truncate border transition-all ${
                            isActive
                              ? 'bg-cyan-400 text-slate-950 border-white z-10 shadow-[0_0_10px_rgba(34,211,238,0.65)]'
                              : isSpk2
                                ? 'bg-amber-500/35 hover:bg-amber-500/55 text-amber-950 dark:text-amber-100 border-amber-400/60'
                                : 'bg-cyan-500/35 hover:bg-cyan-500/55 text-cyan-950 dark:text-cyan-100 border-cyan-400/60'
                          }`}
                        >
                          #{block.index + 1}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            {/* RIGHT: QUICK EXPORT BLOCK */}
            <div className="rounded-xl bg-slate-50 dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 p-3.5 flex flex-col justify-between gap-3">
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-500/12 border border-emerald-500/35 text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Lồng tiếng khớp 100% • Sẵn sàng đóng gói MP4</span>
              </div>

              <div className="space-y-2">
                {onExportVideo ? (
                  <button
                    type="button"
                    data-testid="nle-export-mp4-button"
                    disabled={isExportingVideo}
                    onClick={() => {
                      if (!canExportMp4 && onOpenUpgradeModal) {
                        onOpenUpgradeModal();
                        return;
                      }
                      onExportVideo();
                    }}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-[#F59E0B] to-[#EA580C] hover:from-amber-400 hover:to-orange-500 disabled:opacity-55 text-slate-950 font-extrabold text-xs sm:text-sm shadow-lg shadow-orange-500/20 transition-all"
                  >
                    {isExportingVideo ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>Đang xuất MP4 ({exportProgressPercent}%)...</span>
                      </>
                    ) : (
                      <>
                        <Download className="w-4 h-4" aria-hidden="true" />
                        <span>Ghép &amp; Xuất Video (.MP4) — Tải về máy</span>
                      </>
                    )}
                  </button>
                ) : null}

                <button
                  type="button"
                  data-testid="nle-download-wav-button"
                  onClick={handleDownloadWav}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-[#16213A] hover:bg-slate-100 dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/15 text-xs font-bold text-slate-700 dark:text-cyan-200 transition-colors"
                >
                  <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
                  <span>Tải riêng Audio (.WAV)</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
