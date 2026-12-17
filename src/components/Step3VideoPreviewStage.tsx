import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioWaveform,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Film,
  Loader2,
  Maximize2,
  Mic,
  Pause,
  Play,
  SlidersHorizontal,
  Sparkles,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  CharacterProfile,
  DialogueLine,
  LineTimingMetrics,
  MixerSettings,
  RecordingTake,
  VoiceMode,
} from '../types';
import { BUILTIN_BGM_LIST, normalizeLegacyBgmId } from '../data/presets';
import { formatTimecode } from '../utils/scriptHelpers';
import {
  buildNleTimelineBlocks,
  findActiveLineIdAtTime,
} from '../utils/studioUiHelpers';
import {
  buildHardsubCues,
  findActiveHardsubCue,
  type SubtitleStyleConfig,
} from '../utils/khmerSubtitleRenderer';
import { SubtitlePreviewOverlay } from './SubtitlePreviewOverlay';

interface Step3VideoPreviewStageProps {
  videoUrl: string | null;
  videoFileName?: string;
  hasVideoSource: boolean;
  mediaDurationSec: number | null;
  activeTake: RecordingTake | null;
  lines: DialogueLine[];
  characters: CharacterProfile[];
  voiceMode: VoiceMode;
  mixerSettings: MixerSettings;
  isRendering: boolean;
  canRender: boolean;
  renderStatusMessage?: string;
  isCreationLocked?: boolean;
  onRenderMix: () => void;
  // Video export props
  isExportingVideo: boolean;
  exportProgressPercent: number;
  exportProgressLabel: string;
  canExportMp4: boolean;
  onExportVideo: () => void;
  onOpenUpgradeModal?: () => void;
  // Controls & callbacks
  onOpenSyncVideoPreview: () => void;
  onGoToStep1?: () => void;
  onActiveLineChange?: (lineId: string | null) => void;
  hasVocalRemovalApi?: boolean;
  isAdmin?: boolean;
  /** Optional custom BGM name resolver */
  customBgmName?: string | null;
  /** Collapsible AudioMixerPanel rendered inside the Mixer drawer */
  mixerDrawerContent?: React.ReactNode;
  /** When true, hides duplicate mixer drawer & render/export CTAs (owned by Step3StudioControlPanel) */
  compactStageOnly?: boolean;
  /** Optional Hardsub configuration + updater for interactive preview drag & drop */
  subtitleStyle?: SubtitleStyleConfig;
  onChangeSubtitleStyle?: (patch: Partial<SubtitleStyleConfig>) => void;
  lineTimingMetrics?: Record<string, LineTimingMetrics>;
}

const DEFAULT_TRACK1_BARS = [
  32, 48, 42, 66, 54, 38, 60, 44, 36, 58, 70, 52, 40, 62, 48, 34, 56, 68, 46,
  38, 54, 62, 42, 36, 52, 64, 48, 34, 58, 44, 38, 50,
];

const DEFAULT_TRACK2_BARS = [
  16, 18, 72, 88, 64, 82, 48, 20, 14, 78, 92, 70, 56, 84, 32, 16, 68, 90, 74,
  58, 86, 62, 22, 16, 76, 88, 66, 52, 80, 46, 18, 14,
];

export const Step3VideoPreviewStage: React.FC<Step3VideoPreviewStageProps> = ({
  videoUrl,
  videoFileName,
  hasVideoSource,
  mediaDurationSec,
  activeTake,
  lines,
  characters,
  voiceMode,
  mixerSettings,
  isRendering,
  canRender,
  renderStatusMessage,
  isCreationLocked = false,
  onRenderMix,
  isExportingVideo,
  exportProgressPercent,
  exportProgressLabel,
  canExportMp4,
  onExportVideo,
  onOpenUpgradeModal,
  onOpenSyncVideoPreview,
  onGoToStep1,
  onActiveLineChange,
  hasVocalRemovalApi = false,
  isAdmin = false,
  customBgmName = null,
  mixerDrawerContent,
  compactStageOnly = false,
  subtitleStyle,
  onChangeSubtitleStyle,
  lineTimingMetrics,
}) => {
  const stageBoxRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const dubAudioRef = useRef<HTMLAudioElement | null>(null);

  const [audioSource, setAudioSource] = useState<'dub' | 'original'>(
    activeTake ? 'dub' : 'original'
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(
    Math.max(1, mediaDurationSec ?? activeTake?.durationSec ?? 0)
  );
  const [volume, setVolume] = useState(95);
  const [isMixerOpen, setIsMixerOpen] = useState(false);
  const [dubAudioUrl, setDubAudioUrl] = useState<string | null>(null);
  const [videoNaturalDimensions, setVideoNaturalDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    if (activeTake?.mixedWavUrl) {
      setDubAudioUrl(activeTake.mixedWavUrl);
      return;
    }
    if (!activeTake?.audioBlob) {
      setDubAudioUrl(null);
      return;
    }
    const url = URL.createObjectURL(activeTake.audioBlob);
    setDubAudioUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [activeTake?.id, activeTake?.mixedWavUrl, activeTake?.audioBlob]);

  // Switch automatically to 'dub' whenever a fresh take finishes rendering
  const prevTakeIdRef = useRef<string | null>(activeTake?.id ?? null);
  useEffect(() => {
    if (activeTake && activeTake.id !== prevTakeIdRef.current) {
      setAudioSource('dub');
    } else if (!activeTake && audioSource === 'dub') {
      setAudioSource('original');
    }
    prevTakeIdRef.current = activeTake?.id ?? null;
  }, [activeTake, audioSource]);

  const effectiveAudioSource: 'dub' | 'original' = activeTake
    ? audioSource
    : 'original';

  // Enforce strict mutual exclusion: NEVER let original video & dubbed audio play together
  const applyExclusiveAudioRouting = (
    mode: 'dub' | 'original',
    volPercent: number
  ) => {
    const vid = videoRef.current;
    const aud = dubAudioRef.current;
    const normVol = Math.max(0, Math.min(1, volPercent / 100));

    if (mode === 'dub' && activeTake) {
      if (vid) {
        vid.muted = true;
        vid.volume = 0;
      }
      if (aud) {
        aud.muted = false;
        aud.volume = normVol;
      }
    } else {
      if (aud) {
        aud.muted = true;
        aud.volume = 0;
      }
      if (vid) {
        vid.muted = false;
        vid.volume = normVol;
      }
    }
  };

  useEffect(() => {
    applyExclusiveAudioRouting(effectiveAudioSource, volume);
  }, [effectiveAudioSource, volume, activeTake]);

  // Reset playback state when media URL changes
  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setVideoNaturalDimensions(null);
    if (mediaDurationSec && mediaDurationSec > 0) {
      setDuration(mediaDurationSec);
    } else if (activeTake?.durationSec && activeTake.durationSec > 0) {
      setDuration(activeTake.durationSec);
    }
  }, [videoUrl, mediaDurationSec, activeTake?.durationSec]);

  const hardsubCues = useMemo(
    () =>
      buildHardsubCues({
        lines,
        lineTimingMetrics,
        defaultPauseSec: mixerSettings.linePauseSec,
      }),
    [lines, lineTimingMetrics, mixerSettings.linePauseSec]
  );

  // Compute NLE blocks for real-time subtitle + active line highlight
  const effectiveDuration = Math.max(
    1,
    duration,
    mediaDurationSec ?? 0,
    activeTake?.durationSec ?? 0
  );
  const timelineBlocks = useMemo(
    () => buildNleTimelineBlocks(lines, characters, effectiveDuration, voiceMode),
    [lines, characters, effectiveDuration, voiceMode]
  );

  const activeLineId = useMemo(
    () => findActiveLineIdAtTime(timelineBlocks, currentTime),
    [timelineBlocks, currentTime]
  );

  const activeLine = useMemo(
    () =>
      lines.find((l) => l.id === activeLineId) ??
      (lines.length > 0 && currentTime === 0 ? lines[0] : null),
    [lines, activeLineId, currentTime]
  );

  useEffect(() => {
    onActiveLineChange?.(isPlaying || currentTime > 0 ? activeLineId : null);
  }, [activeLineId, isPlaying, currentTime, onActiveLineChange]);

  const AV_SYNC_DRIFT_THRESHOLD_SEC = 0.08;

  const syncDubAudioToVideo = (forceResume = false) => {
    const vid = videoRef.current;
    const aud = dubAudioRef.current;
    if (!hasVideoSource || !vid) return;
    const t = vid.currentTime;
    setCurrentTime(t);
    if (effectiveAudioSource === 'dub' && aud && activeTake) {
      const audDur = Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : Infinity;
      if (t < audDur && Math.abs(aud.currentTime - t) > AV_SYNC_DRIFT_THRESHOLD_SEC) {
        aud.currentTime = t;
      }
      if (forceResume && !vid.paused && aud.paused && t < audDur - 0.05) {
        void aud.play().catch(() => {});
      }
    }
  };

  // Smooth RAF sync loop while playing (locked to 0.08s drift tolerance)
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      const vid = videoRef.current;
      const aud = dubAudioRef.current;

      if (hasVideoSource && vid) {
        const t = vid.currentTime;
        setCurrentTime(t);
        if (effectiveAudioSource === 'dub' && aud && activeTake) {
          const audDur = Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : Infinity;
          if (Math.abs(aud.currentTime - t) > AV_SYNC_DRIFT_THRESHOLD_SEC && t < audDur) {
            aud.currentTime = t;
          }
          if (!vid.paused && vid.readyState >= 3 && aud.paused && t < audDur - 0.05) {
            void aud.play().catch(() => {});
          }
        }
      } else if (aud) {
        setCurrentTime(aud.currentTime);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, hasVideoSource, effectiveAudioSource, activeTake]);

  const handleTogglePlay = async () => {
    const vid = videoRef.current;
    const aud = dubAudioRef.current;

    if (isPlaying) {
      vid?.pause();
      aud?.pause();
      setIsPlaying(false);
      return;
    }

    applyExclusiveAudioRouting(effectiveAudioSource, volume);

    try {
      if (hasVideoSource && vid) {
        if (vid.ended || vid.currentTime >= effectiveDuration - 0.08) {
          vid.currentTime = 0;
          if (aud) aud.currentTime = 0;
        }
        if (aud && activeTake) {
          aud.currentTime = Math.min(vid.currentTime, aud.duration || vid.currentTime);
          await Promise.allSettled([vid.play(), aud.play()]);
        } else {
          await vid.play();
        }
        setIsPlaying(true);
      } else if (aud && activeTake) {
        if (aud.ended || aud.currentTime >= (aud.duration || effectiveDuration) - 0.08) {
          aud.currentTime = 0;
        }
        await aud.play();
        setIsPlaying(true);
      }
    } catch {
      setIsPlaying(false);
    }
  };

  const handleSeek = (nextSec: number) => {
    const clamped = Math.max(0, Math.min(effectiveDuration, nextSec));
    setCurrentTime(clamped);
    if (videoRef.current) {
      videoRef.current.currentTime = clamped;
    }
    if (dubAudioRef.current) {
      const maxAud = dubAudioRef.current.duration || clamped;
      dubAudioRef.current.currentTime = Math.min(clamped, maxAud);
    }
  };

  const handleSwitchAudioSource = (nextMode: 'dub' | 'original') => {
    if (nextMode === 'dub' && !activeTake) return;
    setAudioSource(nextMode);
    applyExclusiveAudioRouting(nextMode, volume);
  };

  // Waveform bars for Track 2 (real take peaks downsampled to 32 bars if available)
  const track2Bars = useMemo(() => {
    if (activeTake?.voicePeaks && activeTake.voicePeaks.length > 0) {
      const src = activeTake.voicePeaks;
      const count = 32;
      const out: number[] = [];
      for (let i = 0; i < count; i++) {
        const idx = Math.min(src.length - 1, Math.floor((i / count) * src.length));
        out.push(Math.max(14, Math.min(96, Math.round(src[idx] * 100))));
      }
      return out;
    }
    return DEFAULT_TRACK2_BARS;
  }, [activeTake]);

  // Human-readable BGM summary label
  const bgmLabel = useMemo(() => {
    const normalized = normalizeLegacyBgmId(mixerSettings.bgmSelection);
    if (normalized === 'none') return 'Không';
    if (customBgmName) return customBgmName;
    const builtIn = BUILTIN_BGM_LIST.find((b) => b.id === normalized);
    return builtIn ? builtIn.name : 'Đã chọn';
  }, [mixerSettings.bgmSelection, customBgmName]);

  const progressRatio = Math.max(
    0,
    Math.min(1, effectiveDuration > 0 ? currentTime / effectiveDuration : 0)
  );

  const canClickExport =
    hasVideoSource && Boolean(activeTake) && !isExportingVideo && !isCreationLocked;

  return (
    <div
      data-testid="step3-video-preview-stage"
      className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-[0_14px_40px_rgba(2,6,23,0.45)] overflow-hidden"
    >
      {/* Hidden synced dubbed audio element */}
      {activeTake && dubAudioUrl ? (
        <audio
          ref={dubAudioRef}
          src={dubAudioUrl}
          preload="auto"
          onLoadedMetadata={(e) => {
            if (!hasVideoSource && Number.isFinite(e.currentTarget.duration)) {
              setDuration(e.currentTarget.duration);
            }
          }}
          onEnded={() => {
            if (!hasVideoSource) setIsPlaying(false);
          }}
        />
      ) : null}

      {/* 1. LIVE 16:9 VIDEO PREVIEW STAGE (or Studio Audio Stage when Text-only) */}
      <div
        ref={stageBoxRef}
        className={`relative bg-[#060A14] overflow-hidden border-b border-slate-200 dark:border-white/10 group ${
          compactStageOnly
            ? subtitleStyle?.enabled
              ? 'h-[224px] sm:h-[244px]'
              : 'h-[196px] sm:h-[212px]'
            : 'aspect-video'
        }`}
      >
        {hasVideoSource && videoUrl ? (
          <video
            ref={videoRef}
            src={videoUrl}
            playsInline
            muted={effectiveAudioSource === 'dub'}
            preload="metadata"
            onLoadedMetadata={(e) => {
              const dur = e.currentTarget.duration;
              if (Number.isFinite(dur) && dur > 0) setDuration(dur);
              if (e.currentTarget.videoWidth > 0 && e.currentTarget.videoHeight > 0) {
                setVideoNaturalDimensions({
                  width: e.currentTarget.videoWidth,
                  height: e.currentTarget.videoHeight,
                });
              }
              applyExclusiveAudioRouting(effectiveAudioSource, volume);
            }}
            onTimeUpdate={() => syncDubAudioToVideo(false)}
            onPlaying={() => syncDubAudioToVideo(true)}
            onSeeked={() => syncDubAudioToVideo(false)}
            onWaiting={() => {
              dubAudioRef.current?.pause();
            }}
            onEnded={() => {
              setIsPlaying(false);
              dubAudioRef.current?.pause();
            }}
            onClick={() => void handleTogglePlay()}
            className="w-full h-full object-contain cursor-pointer"
          />
        ) : subtitleStyle?.enabled ? (
          /* Clean Dark 16:9 Preview Canvas Backdrop so WYSIWYG Hardsub pops clearly */
          <div className="w-full h-full relative bg-gradient-to-br from-[#070B14] via-[#0E1729] to-[#081222]">
            <div
              className="absolute inset-0 opacity-20 pointer-events-none"
              style={{
                backgroundImage:
                  'radial-gradient(circle at 1px 1px, rgba(148,163,184,0.35) 1px, transparent 0)',
                backgroundSize: '20px 20px',
              }}
            />
          </div>
        ) : (
          /* Clean Text-Only Studio Stage */
          <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center bg-gradient-to-br from-[#0B1120] via-[#111A2E] to-[#0E1E36]">
            <div className="w-12 h-12 rounded-2xl bg-cyan-500/15 border border-cyan-400/35 text-cyan-300 flex items-center justify-center mb-3 shadow-[0_0_24px_rgba(34,211,238,0.2)]">
              <AudioWaveform className="w-6 h-6" aria-hidden="true" />
            </div>
            <p className="text-sm font-bold text-white">
              {activeTake
                ? 'Chế độ Phòng thu Audio (Không có Video gốc)'
                : 'Chưa tải Video gốc — Đang ở chế độ Kịch bản thoại'}
            </p>
            <p className="text-xs text-slate-400 mt-1 max-w-sm">
              {activeTake
                ? 'Bạn có thể phát ngay bản thu Khmer bên dưới hoặc tải video ở Bước 1 để ghép xuất MP4.'
                : 'Bấm "Tạo lồng tiếng & Mix" bên dưới để tạo file WAV, hoặc tải Video gốc ở Bước 1.'}
            </p>
            {onGoToStep1 ? (
              <button
                type="button"
                onClick={onGoToStep1}
                className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/40 text-xs font-bold text-cyan-200 transition-colors"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                Tải Video ở Bước 1
              </button>
            ) : null}
          </div>
        )}

        {/* Interactive WYSIWYG Hardsub Drag & Drop Overlay (only when Hardsub is enabled) */}
        {subtitleStyle?.enabled && onChangeSubtitleStyle ? (
          <SubtitlePreviewOverlay
            stageRef={stageBoxRef}
            videoDimensions={hasVideoSource ? videoNaturalDimensions : null}
            cue={
              findActiveHardsubCue(hardsubCues, currentTime) ??
              (isPlaying
                ? null
                : activeLine
                  ? {
                      khmerText: activeLine.khmerText,
                      vietnameseText: activeLine.vietnameseMeaning,
                    }
                  : hardsubCues[0] ?? null)
            }
            styleConfig={subtitleStyle}
            onChangeStyle={onChangeSubtitleStyle}
          />
        ) : null}

        {/* Top-Left Video Filename Pill & Top-Right Fullscreen NLE Button */}
        <div className="absolute top-2.5 left-2.5 right-2.5 z-20 flex items-center justify-between gap-2 pointer-events-none">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-950/75 backdrop-blur-md border border-white/10 text-[11px] font-semibold text-slate-100 max-w-[70%] truncate">
            <Film className="w-3 h-3 text-cyan-400 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {videoFileName || (hasVideoSource ? 'Video gốc' : 'Phòng thu Khmer')}
            </span>
          </span>

          {hasVideoSource && activeTake ? (
            <button
              type="button"
              data-testid="open-sync-video-preview-button"
              onClick={onOpenSyncVideoPreview}
              title="Mở trình xem đồng bộ toàn màn hình (NLE Timeline)"
              className="pointer-events-auto inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-950/80 hover:bg-cyan-500 hover:text-slate-950 backdrop-blur-md border border-white/15 hover:border-cyan-400 text-[11px] font-bold text-cyan-200 transition-colors"
            >
              <Maximize2 className="w-3 h-3" aria-hidden="true" />
              <span className="hidden sm:inline">Xem đồng bộ NLE</span>
            </button>
          ) : null}
        </div>

        {/* Synced Floating Dual-Line Subtitle Overlay (hidden when WYSIWYG Hardsub is active) */}
        {activeLine && hasVideoSource && !subtitleStyle?.enabled ? (
          <div className="absolute bottom-3 left-3 right-3 pointer-events-none flex justify-center">
            <div className="max-w-[94%] rounded-xl bg-slate-950/80 backdrop-blur-sm border border-white/10 px-3.5 py-2 text-center shadow-lg">
              <p className="font-khmer text-xs sm:text-sm font-bold text-white leading-snug line-clamp-2">
                {activeLine.khmerText}
              </p>
              {activeLine.vietnameseMeaning ? (
                <p className="text-[11px] text-cyan-200/90 mt-0.5 line-clamp-1">
                  {activeLine.vietnameseMeaning}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* Compact Video Transport Bar */}
      <div className="px-4 py-2.5 bg-slate-50 dark:bg-[#0D1629] border-b border-slate-200 dark:border-white/10 flex items-center gap-2.5">
        <button
          type="button"
          data-testid="step3-stage-play-button"
          onClick={() => void handleTogglePlay()}
          disabled={!hasVideoSource && !activeTake}
          aria-label={isPlaying ? 'Tạm dừng' : 'Phát'}
          className="w-8 h-8 rounded-full bg-cyan-600 dark:bg-cyan-500 hover:bg-cyan-500 dark:hover:bg-cyan-400 disabled:opacity-40 text-white dark:text-slate-950 flex items-center justify-center shrink-0 transition-colors shadow-sm"
        >
          {isPlaying ? (
            <Pause className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
          ) : (
            <Play className="w-3.5 h-3.5 fill-current ml-0.5" aria-hidden="true" />
          )}
        </button>

        <span className="text-[11px] font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0">
          {formatTimecode(currentTime)} / {formatTimecode(effectiveDuration)}
        </span>

        <input
          type="range"
          aria-label="Thanh tua video"
          min={0}
          max={effectiveDuration}
          step={0.05}
          value={Math.min(currentTime, effectiveDuration)}
          onChange={(e) => handleSeek(Number(e.target.value))}
          disabled={!hasVideoSource && !activeTake}
          className="flex-1 studio-slider min-w-0"
        />

        <div className="hidden sm:flex items-center gap-1.5 w-20 shrink-0">
          {volume === 0 ? (
            <VolumeX className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
          ) : (
            <Volume2 className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
          )}
          <input
            type="range"
            aria-label="Âm lượng phát xem trước"
            min={0}
            max={100}
            step={1}
            value={volume}
            onChange={(e) => setVolume(Number(e.target.value))}
            className="w-full studio-slider"
          />
        </div>
      </div>

      {/* Body Controls */}
      <div className={compactStageOnly ? 'p-3 space-y-2.5' : 'p-4 space-y-3.5'}>
        {/* 2. TWO PARALLEL MUTUALLY EXCLUSIVE AUDIO SOURCE TOGGLES */}
        <div
          role="radiogroup"
          aria-label="Chọn nguồn âm thanh phát xem trước"
          className="grid grid-cols-2 gap-2.5"
        >
          <button
            type="button"
            role="radio"
            aria-checked={effectiveAudioSource === 'dub'}
            data-testid="step3-audio-source-dub"
            disabled={!activeTake}
            onClick={() => handleSwitchAudioSource('dub')}
            className={`rounded-xl border px-3 py-2.5 text-left transition-all flex items-center justify-between gap-2 disabled:opacity-50 disabled:cursor-not-allowed ${
              effectiveAudioSource === 'dub'
                ? 'bg-cyan-50 dark:bg-cyan-500/12 border-cyan-500 dark:border-cyan-400/70 shadow-[0_0_16px_rgba(34,211,238,0.14)]'
                : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/25'
            }`}
          >
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                Bản lồng tiếng (Khmer)
              </div>
              <div
                className={`text-[10px] font-semibold mt-0.5 ${
                  effectiveAudioSource === 'dub'
                    ? 'text-cyan-700 dark:text-cyan-300'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {!activeTake
                  ? 'Chưa tạo bản thu'
                  : effectiveAudioSource === 'dub'
                    ? '• Đang bật'
                    : '• Tắt'}
              </div>
            </div>
            <span
              aria-hidden="true"
              className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors ${
                effectiveAudioSource === 'dub'
                  ? 'bg-cyan-500 border-cyan-400'
                  : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
              }`}
            >
              <span
                className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
                  effectiveAudioSource === 'dub' ? 'translate-x-4' : 'translate-x-0.5'
                }`}
              />
            </span>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={effectiveAudioSource === 'original'}
            data-testid="step3-audio-source-original"
            disabled={!hasVideoSource}
            onClick={() => handleSwitchAudioSource('original')}
            className={`rounded-xl border px-3 py-2.5 text-left transition-all flex items-center justify-between gap-2 disabled:opacity-50 disabled:cursor-not-allowed ${
              effectiveAudioSource === 'original' && hasVideoSource
                ? 'bg-emerald-50 dark:bg-emerald-500/12 border-emerald-500 dark:border-emerald-400/70'
                : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/25'
            }`}
          >
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                Video gốc
              </div>
              <div
                className={`text-[10px] font-semibold mt-0.5 ${
                  effectiveAudioSource === 'original' && hasVideoSource
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {!hasVideoSource
                  ? 'Chưa có Video'
                  : effectiveAudioSource === 'original'
                    ? '• Đang bật'
                    : '• Tắt'}
              </div>
            </div>
            <span
              aria-hidden="true"
              className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors ${
                effectiveAudioSource === 'original' && hasVideoSource
                  ? 'bg-emerald-500 border-emerald-400'
                  : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
              }`}
            >
              <span
                className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
                  effectiveAudioSource === 'original' && hasVideoSource
                    ? 'translate-x-4'
                    : 'translate-x-0.5'
                }`}
              />
            </span>
          </button>
        </div>

        {/* 3. COMPACT 1-LINE MIXER SUMMARY + COLLAPSIBLE MIXER DRAWER */}
        {!compactStageOnly ? (
          <div className="rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 overflow-hidden">
            <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-600 dark:text-slate-300 min-w-0">
                <span className="font-bold text-slate-800 dark:text-slate-100">
                  Cài đặt âm lượng:
                </span>
                <span>
                  Âm lượng gốc (
                  <strong className="font-mono text-emerald-700 dark:text-emerald-300">
                    {Math.round(mixerSettings.originalAudioVolume)}%
                  </strong>
                  )
                </span>
                <span className="text-slate-400">|</span>
                <span>
                  Giảm âm khi lồng tiếng (
                  <strong className="font-mono text-cyan-700 dark:text-cyan-300">
                    {Math.round(mixerSettings.originalSpeechDuckLevel)}%
                  </strong>
                  )
                </span>
                <span className="text-slate-400">|</span>
                <span>
                  Nhạc nền BGM:{' '}
                  <strong className="text-slate-800 dark:text-white">{bgmLabel}</strong>
                </span>
              </div>

              {mixerDrawerContent ? (
                <button
                  type="button"
                  data-testid="toggle-step3-mixer-drawer"
                  onClick={() => setIsMixerOpen((v) => !v)}
                  aria-expanded={isMixerOpen}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-[#16213A] hover:bg-slate-100 dark:hover:bg-[#1d2c4d] border border-slate-200 dark:border-white/15 text-[11px] font-bold text-cyan-700 dark:text-cyan-300 transition-colors whitespace-nowrap shrink-0"
                >
                  <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
                  <span>Tùy chỉnh Mixer</span>
                  {isMixerOpen ? (
                    <ChevronUp className="w-3 h-3" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="w-3 h-3" aria-hidden="true" />
                  )}
                </button>
              ) : null}
            </div>

            {isMixerOpen && mixerDrawerContent ? (
              <div className="border-t border-slate-200 dark:border-white/10 p-3 bg-white dark:bg-[#111A2E]">
                {mixerDrawerContent}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 4. VISUAL 2-TRACK WAVEFORM BOX (collapsed in compact Hardsub mode to keep preview + controls visible together) */}
        {!(compactStageOnly && subtitleStyle?.enabled) ? (
          <div className="rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 p-3 space-y-2.5">
            {/* Track 1: Original Audio & BGM */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] font-semibold">
                <span className="text-slate-600 dark:text-slate-300">
                  Track 1: Nhạc nền &amp; Tiếng gốc
                </span>
                <span className="font-mono text-slate-400 dark:text-slate-500">
                  {mixerSettings.keepOriginalVideoAudio
                    ? `${Math.round(mixerSettings.originalAudioVolume)}% / ${Math.round(mixerSettings.originalSpeechDuckLevel)}%`
                    : 'Đã tắt gốc'}
                </span>
              </div>
              <div className="flex items-end gap-0.5 h-6 px-1 rounded-lg bg-slate-200/60 dark:bg-[#16213A]/80 py-1">
                {DEFAULT_TRACK1_BARS.map((h, i) => {
                  const passed = i / DEFAULT_TRACK1_BARS.length <= progressRatio;
                  return (
                    <span
                      key={i}
                      style={{ height: `${h}%` }}
                      className={`flex-1 rounded-full transition-colors ${
                        passed
                          ? 'bg-indigo-500 dark:bg-sky-400/80'
                          : 'bg-slate-400/70 dark:bg-slate-600/80'
                      }`}
                    />
                  );
                })}
              </div>
            </div>

            {/* Track 2: Khmer AI Voice Over */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] font-semibold">
                <span className="text-cyan-700 dark:text-cyan-300">
                  Track 2: Lồng tiếng Khmer ({lines.length} câu)
                </span>
                <span className="font-mono text-cyan-600 dark:text-cyan-400">
                  {activeTake ? activeTake.duration : 'Chờ tạo giọng'}
                </span>
              </div>
              <div className="flex items-end gap-0.5 h-7 px-1 rounded-lg bg-cyan-500/8 dark:bg-cyan-500/10 border border-cyan-500/20 py-1">
                {track2Bars.map((h, i) => {
                  const passed = i / track2Bars.length <= progressRatio;
                  return (
                    <span
                      key={i}
                      style={{ height: `${h}%` }}
                      className={`flex-1 rounded-full transition-colors ${
                        activeTake
                          ? passed
                            ? 'bg-cyan-500 dark:bg-cyan-300'
                            : 'bg-cyan-600/55 dark:bg-cyan-500/60'
                          : 'bg-cyan-500/25 dark:bg-cyan-500/20'
                      }`}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        ) : null}

        {/* 5. TWO SIDE-BY-SIDE PRIMARY ACTION BUTTONS */}
        {!compactStageOnly ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-0.5">
            {/* Left CTA: Render Mix (Cyan -> Emerald) */}
            <button
              type="button"
              data-testid="step3-render-mix-button"
              onClick={onRenderMix}
              disabled={isRendering || !canRender || isCreationLocked}
              className="flex flex-col items-center justify-center gap-0.5 px-4 py-3 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 hover:from-cyan-400 hover:to-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-extrabold shadow-lg shadow-cyan-500/20 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
            >
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm">
                {isRendering ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Mic className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{isRendering ? 'Đang tạo lồng tiếng...' : 'Tạo lồng tiếng & Mix'}</span>
              </span>
              <span className="text-[10px] font-bold text-slate-950/75 truncate max-w-full">
                {isRendering
                  ? renderStatusMessage || 'Đang xử lý...'
                  : activeTake
                    ? 'Đã có bản thu • Bấm tạo lại'
                    : 'Sẵn sàng'}
              </span>
            </button>

            {/* Right CTA: Export MP4 (Amber -> Orange #F59E0B -> #EA580C) */}
            <button
              type="button"
              data-testid="step3-export-mp4-button"
              onClick={() => {
                if (!canExportMp4 && onOpenUpgradeModal) {
                  onOpenUpgradeModal();
                  return;
                }
                onExportVideo();
              }}
              disabled={!canClickExport && canExportMp4}
              className="flex flex-col items-center justify-center gap-0.5 px-4 py-3 rounded-xl bg-gradient-to-r from-[#F59E0B] to-[#EA580C] hover:from-amber-400 hover:to-orange-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-extrabold shadow-lg shadow-orange-500/25 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm">
                {isExportingVideo ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="w-4 h-4" aria-hidden="true" />
                )}
                <span>
                  {isExportingVideo
                    ? `Đang xuất MP4 (${exportProgressPercent}%)`
                    : 'Ghép & Xuất Video (.MP4)'}
                </span>
              </span>
              <span className="text-[10px] font-bold text-slate-950/75 truncate max-w-full">
                {isExportingVideo
                  ? exportProgressLabel || 'Đang đóng gói...'
                  : !hasVideoSource
                    ? 'Cần tải Video ở Bước 1'
                    : !activeTake
                      ? 'Tạo lồng tiếng trước'
                      : 'Sẵn sàng xuất'}
              </span>
            </button>
          </div>
        ) : null}

        {/* Emerald Status Line */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
          <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
            {activeTake ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Đã đồng bộ 100%
                  {isAdmin && hasVocalRemovalApi ? ' • AI Demucs' : ''}
                </span>
              </>
            ) : (
              <>
                <Sparkles className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                <span className="text-slate-600 dark:text-slate-300">
                  Sẵn sàng tổng hợp {lines.length} câu thoại tiếng Khmer
                </span>
              </>
            )}
          </span>

          {hasVideoSource && activeTake ? (
            <button
              type="button"
              onClick={onOpenSyncVideoPreview}
              className="text-cyan-700 dark:text-cyan-300 hover:underline font-semibold"
            >
              Mở trình xem đồng bộ →
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
};
