import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Film,
  Pause,
  Play,
  RotateCcw,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { DialogueLine, LineTimingMetrics, RecordingTake } from '../types';
import {
  formatTimecode,
  parseTimestampToSeconds,
} from '../utils/scriptHelpers';
import { sanitizeWavDownloadFilename } from '../utils/recordingHistoryHelpers';

interface SyncVideoPreviewModalProps {
  open: boolean;
  onClose: () => void;
  videoUrl: string | null;
  videoFileName: string;
  take: RecordingTake | null;
  lines: DialogueLine[];
  lineTimingMetrics: Record<string, LineTimingMetrics>;
}

export const SyncVideoPreviewModal: React.FC<SyncVideoPreviewModalProps> = ({
  open,
  onClose,
  videoUrl,
  videoFileName,
  take,
  lines,
  lineTimingMetrics,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingTrackSyncRef = useRef<{ time: number; resume: boolean } | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [originalVideoVolume, setOriginalVideoVolume] = useState(0); // 0..30%
  const [dubVolume, setDubVolume] = useState(100); // 0..100%
  const [trackMode, setTrackMode] = useState<'mixed' | 'voice'>('mixed');

  const hasVoiceOnlyTrack = Boolean(take?.voiceOnlyWavUrl);
  const activeDubUrl = take
    ? trackMode === 'voice' && take.voiceOnlyWavUrl
      ? take.voiceOnlyWavUrl
      : take.mixedWavUrl
    : '';

  // Close on Escape key
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  // Reset playback cleanly when modal opens/closes or take changes
  useEffect(() => {
    const vid = videoRef.current;
    const aud = audioRef.current;
    if (!open) {
      vid?.pause();
      aud?.pause();
      pendingTrackSyncRef.current = null;
      setIsPlaying(false);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }
    setCurrentTime(0);
    setIsPlaying(false);
    pendingTrackSyncRef.current = null;
    if (trackMode === 'voice' && !take?.voiceOnlyWavUrl) {
      setTrackMode('mixed');
    }
    setDuration(take?.durationSec || 0);

    return () => {
      videoRef.current?.pause();
      audioRef.current?.pause();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [open, take?.id, take?.durationSec, take?.voiceOnlyWavUrl]);

  // Apply original video volume (0%–30%) & mute flag smoothly
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    const vol = Math.max(0, Math.min(0.3, originalVideoVolume / 100));
    vid.volume = vol;
    vid.muted = vol <= 0.001;
  }, [originalVideoVolume, open]);

  // Apply dubbed audio volume
  useEffect(() => {
    const aud = audioRef.current;
    if (!aud) return;
    aud.volume = Math.max(0, Math.min(1, dubVolume / 100));
  }, [dubVolume, open, trackMode]);

  // Recompute unified duration from current video, audio, and take metadata (no stale max from older takes)
  const syncUnifiedDuration = () => {
    const vidDur =
      videoRef.current && Number.isFinite(videoRef.current.duration)
        ? videoRef.current.duration
        : 0;
    const audDur =
      audioRef.current && Number.isFinite(audioRef.current.duration)
        ? audioRef.current.duration
        : 0;
    const nextDur = Math.max(vidDur, audDur, take?.durationSec || 0);
    if (nextDur > 0) {
      setDuration(nextDur);
    }
  };

  // Switch between Mixed / Voice-only without losing current playback position
  const handleSwitchTrackMode = (nextMode: 'mixed' | 'voice') => {
    if (nextMode === trackMode) return;
    if (nextMode === 'voice' && !hasVoiceOnlyTrack) return;
    const vid = videoRef.current;
    const aud = audioRef.current;
    const targetTime = vid?.currentTime || 0;
    const wasPlaying = Boolean(vid && !vid.paused);
    aud?.pause();
    pendingTrackSyncRef.current = { time: targetTime, resume: wasPlaying };
    setTrackMode(nextMode);
  };

  // High-precision rAF clock + drift correction (< 80ms) while playing
  useEffect(() => {
    if (!open || !isPlaying) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }

    const tick = () => {
      const vid = videoRef.current;
      const aud = audioRef.current;
      if (vid && aud) {
        const masterTime = vid.currentTime;
        setCurrentTime(masterTime);

        if (!aud.paused && Number.isFinite(aud.duration) && masterTime < aud.duration - 0.05) {
          const drift = Math.abs(aud.currentTime - masterTime);
          if (drift > 0.08) {
            aud.currentTime = masterTime;
          }
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [open, isPlaying]);

  // Active subtitle cue matching current playback time
  const activeSubtitle = useMemo(() => {
    for (const line of lines) {
      const metric = lineTimingMetrics[line.id];
      const start = metric?.actualStartSec ?? parseTimestampToSeconds(line.startTime);
      const end =
        metric?.actualEndSec ??
        parseTimestampToSeconds(line.endTime) ??
        (start !== null ? start + 3 : null);
      if (start !== null && end !== null && currentTime >= start - 0.05 && currentTime <= end + 0.1) {
        return line;
      }
    }
    return null;
  }, [lines, lineTimingMetrics, currentTime]);

  if (!open || !videoUrl || !take) return null;

  const handleTogglePlay = async () => {
    const vid = videoRef.current;
    const aud = audioRef.current;
    if (!vid || !aud) return;

    if (isPlaying) {
      vid.pause();
      aud.pause();
      setIsPlaying(false);
      return;
    }

    // If at end, restart cleanly from 00:00
    const maxDur = Math.max(vid.duration || 0, aud.duration || 0, duration || 0);
    if (maxDur > 0 && vid.currentTime >= maxDur - 0.15) {
      vid.currentTime = 0;
      aud.currentTime = 0;
      setCurrentTime(0);
    } else if (Number.isFinite(aud.duration) && vid.currentTime < aud.duration - 0.05) {
      aud.currentTime = vid.currentTime;
    }

    try {
      const shouldPlayAudio =
        !Number.isFinite(aud.duration) || vid.currentTime < aud.duration - 0.05;
      if (shouldPlayAudio) {
        await Promise.all([vid.play(), aud.play()]);
      } else {
        await vid.play();
      }
      setIsPlaying(true);
    } catch {
      vid.pause();
      aud.pause();
      setIsPlaying(false);
    }
  };

  const handleSeek = (nextSec: number) => {
    const vid = videoRef.current;
    const aud = audioRef.current;
    const clamped = Math.max(0, Math.min(duration || 0, nextSec));
    if (vid) vid.currentTime = clamped;
    if (aud) aud.currentTime = clamped;
    setCurrentTime(clamped);
  };

  const handleRestart = () => {
    handleSeek(0);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-video-preview-title"
      data-testid="sync-video-preview-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl max-h-[92vh] overflow-y-auto studio-scroll rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-2xl">
        {/* Header */}
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-5 py-3.5 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200 dark:border-white/10">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-xl bg-cyan-500/15 dark:bg-amber-500/15 border border-cyan-500/30 dark:border-amber-500/30 text-cyan-700 dark:text-amber-300 flex items-center justify-center shrink-0">
              <Film className="w-4 h-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2
                id="sync-video-preview-title"
                className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate"
              >
                Xem thử khớp hình với Video gốc (Sync Preview)
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {videoFileName} · {take.title}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng khung xem thử khớp hình"
            className="p-2 rounded-xl text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Synchronized Video Stage + Live Khmer Subtitle Overlay */}
          <div className="relative rounded-xl overflow-hidden bg-black border border-slate-200 dark:border-white/10">
            <video
              ref={videoRef}
              src={videoUrl}
              playsInline
              preload="auto"
              onClick={() => void handleTogglePlay()}
              onLoadedMetadata={() => {
                syncUnifiedDuration();
              }}
              onEnded={() => {
                audioRef.current?.pause();
                setIsPlaying(false);
              }}
              className="w-full max-h-[380px] object-contain mx-auto cursor-pointer"
            />
            <audio
              ref={audioRef}
              src={activeDubUrl}
              preload="auto"
              onLoadedMetadata={(e) => {
                syncUnifiedDuration();
                const aud = e.currentTarget;
                aud.volume = Math.max(0, Math.min(1, dubVolume / 100));
                const pending = pendingTrackSyncRef.current;
                if (pending) {
                  pendingTrackSyncRef.current = null;
                  const target = Number.isFinite(aud.duration)
                    ? Math.min(pending.time, Math.max(0, aud.duration - 0.02))
                    : pending.time;
                  aud.currentTime = Math.max(0, target);
                  if (pending.resume && (!Number.isFinite(aud.duration) || target < aud.duration - 0.05)) {
                    aud.play().catch(() => {
                      // Ignore browser autoplay block during track switch
                    });
                  }
                }
              }}
            />

            {/* Active Khmer/Vietnamese Subtitle Bar */}
            {activeSubtitle ? (
              <div className="absolute bottom-3 inset-x-3 pointer-events-none flex justify-center">
                <div className="max-w-xl rounded-xl bg-slate-950/82 backdrop-blur-sm border border-white/15 px-3.5 py-2 text-center shadow-lg">
                  <p className="text-sm sm:text-base font-khmer leading-relaxed text-amber-300 font-semibold">
                    {activeSubtitle.khmerText}
                  </p>
                  {activeSubtitle.vietnameseMeaning ? (
                    <p className="text-[11px] text-slate-200 mt-0.5 line-clamp-1">
                      {activeSubtitle.characterName}: {activeSubtitle.vietnameseMeaning}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {/* Unified Transport & Millisecond Seekbar */}
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 p-3.5 space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="sync-seekbar" className="sr-only">
                Thanh tua đồng bộ Video và Lồng tiếng
              </label>
              <input
                id="sync-seekbar"
                data-testid="sync-preview-seekbar"
                type="range"
                min={0}
                max={Math.max(0.1, duration)}
                step={0.05}
                value={Math.min(currentTime, duration || 0)}
                onChange={(e) => handleSeek(Number(e.target.value))}
                className="w-full studio-slider"
              />
              <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
                <span>{formatTimecode(currentTime)}</span>
                <span>{formatTimecode(duration)}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="sync-preview-play-button"
                  onClick={() => void handleTogglePlay()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gradient-to-r from-cyan-600 to-sky-600 hover:from-cyan-500 hover:to-sky-500 dark:from-amber-500 dark:to-orange-500 dark:hover:from-amber-400 dark:hover:to-orange-400 text-white dark:text-slate-950 font-bold text-xs shadow-xs transition-all"
                >
                  {isPlaying ? (
                    <>
                      <Pause className="w-3.5 h-3.5" aria-hidden="true" />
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
                  onClick={handleRestart}
                  title="Tua về giây 00:00"
                  className="inline-flex items-center gap-1 px-2.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  00:00
                </button>
              </div>

              {/* Track switcher: Mixed vs Voice-only */}
              <div
                role="tablist"
                aria-label="Chọn bản âm thanh lồng tiếng"
                className="inline-flex items-center p-0.5 rounded-lg bg-slate-200/80 dark:bg-slate-900 border border-slate-200 dark:border-white/10"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={trackMode === 'mixed'}
                  onClick={() => handleSwitchTrackMode('mixed')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                    trackMode === 'mixed'
                      ? 'bg-white dark:bg-amber-500 text-slate-900 dark:text-slate-950 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Bản Mix (Giọng+BGM)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={trackMode === 'voice'}
                  disabled={!hasVoiceOnlyTrack}
                  onClick={() => handleSwitchTrackMode('voice')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                    trackMode === 'voice'
                      ? 'bg-white dark:bg-amber-500 text-slate-900 dark:text-slate-950 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Chỉ giọng Khmer
                </button>
              </div>
            </div>

            {/* Volume Balance: Original Video Ambient (0%–30%) vs Khmer Dubbing (0%–100%) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-200 dark:border-white/10">
              <div>
                <div className="flex items-center justify-between text-xs mb-1">
                  <label
                    htmlFor="orig-video-volume"
                    className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium"
                  >
                    {originalVideoVolume === 0 ? (
                      <VolumeX className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                    ) : (
                      <Volume2 className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
                    )}
                    Tiếng Video gốc (giữ tiếng động nền)
                  </label>
                  <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-amber-300">
                    {originalVideoVolume}%
                  </span>
                </div>
                <input
                  id="orig-video-volume"
                  data-testid="orig-video-volume-slider"
                  type="range"
                  min={0}
                  max={30}
                  step={1}
                  value={originalVideoVolume}
                  onChange={(e) => setOriginalVideoVolume(Number(e.target.value))}
                  className="w-full studio-slider"
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs mb-1">
                  <label
                    htmlFor="dub-audio-volume"
                    className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium"
                  >
                    <Volume2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    Âm lượng lồng tiếng Khmer
                  </label>
                  <span className="font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-300">
                    {dubVolume}%
                  </span>
                </div>
                <input
                  id="dub-audio-volume"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={dubVolume}
                  onChange={(e) => setDubVolume(Number(e.target.value))}
                  className="w-full studio-slider"
                />
              </div>
            </div>
          </div>

          {/* Footer Quick Export Row */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              File WAV 16-bit PCM đã khớp từ giây <strong className="font-mono">00:00.0</strong> — chỉ cần kéo thả vào CapCut/Premiere là khớp ngay.
            </p>
            <a
              href={activeDubUrl}
              download={sanitizeWavDownloadFilename(
                take.title,
                trackMode === 'voice' ? 'voice' : 'mix'
              )}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Tải file WAV khớp hình
            </a>
          </div>
        </div>
      </div>
    </div>
  );
};
