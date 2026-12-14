import React, { useRef } from 'react';
import {
  Cpu,
  Gauge,
  Music,
  Play,
  Sliders,
  Square,
  Upload,
  Volume2,
} from 'lucide-react';
import type { CustomAudioAsset, MixerSettings, TtsModelId } from '../types';
import {
  BUILTIN_BGM_LIST,
  BUILTIN_SFX_LIST,
  TTS_MODEL_OPTIONS,
} from '../data/presets';

interface AudioMixerPanelProps {
  settings: MixerSettings;
  onUpdateSettings: (patch: Partial<MixerSettings>) => void;
  customBgmList: CustomAudioAsset[];
  customSfxList: CustomAudioAsset[];
  onUploadBgm: (file: File) => void;
  onUploadSfx: (file: File) => void;
  onAuditionBgm: (bgmId: string) => void;
  onAuditionSfx: (sfxId: string) => void;
  playingAudioKey: string | null;
  uploadError: string | null;
}

export const AudioMixerPanel: React.FC<AudioMixerPanelProps> = ({
  settings,
  onUpdateSettings,
  customBgmList,
  customSfxList,
  onUploadBgm,
  onUploadSfx,
  onAuditionBgm,
  onAuditionSfx,
  playingAudioKey,
  uploadError,
}) => {
  const bgmInputRef = useRef<HTMLInputElement | null>(null);
  const sfxInputRef = useRef<HTMLInputElement | null>(null);
  const lastPickerOpenRef = useRef<number>(0);

  const openPickerSafely = (
    ref: React.RefObject<HTMLInputElement | null>,
    e?: React.MouseEvent
  ) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    const now = Date.now();
    if (now - lastPickerOpenRef.current < 450) return;
    lastPickerOpenRef.current = now;
    ref.current?.click();
  };

  const handleDeferredFileChange = (
    e: React.ChangeEvent<HTMLInputElement>,
    onFile: (file: File) => void
  ) => {
    const inputEl = e.currentTarget;
    const file = inputEl.files?.[0] ?? null;
    inputEl.blur();
    inputEl.value = '';
    lastPickerOpenRef.current = Date.now();
    if (typeof window !== 'undefined') {
      window.focus();
    }
    if (!file) return;
    const scheduleFrame =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : (cb: FrameRequestCallback) => window.setTimeout(cb, 0);
    scheduleFrame(() => {
      window.setTimeout(() => {
        onFile(file);
      }, 60);
    });
  };

  const selectedModelMeta =
    TTS_MODEL_OPTIONS.find((m) => m.id === settings.ttsModel) ?? TTS_MODEL_OPTIONS[0];

  const isPlayingSelectedBgm =
    settings.bgmSelection !== 'none' &&
    playingAudioKey === `bgm:${settings.bgmSelection}`;

  return (
    <section
      id="studio-mixer"
      aria-labelledby="heading-mixer"
      className="rounded-2xl bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-none p-4 space-y-4 transition-colors"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2
            id="heading-mixer"
            className="text-sm font-bold text-slate-900 dark:text-slate-100"
          >
            Phòng thu &amp; Mixer
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Nhạc nền Auto-Ducking, SFX, tốc độ đọc &amp; Model TTS
          </p>
        </div>
      </div>

      {uploadError ? (
        <p
          role="alert"
          className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-lg px-3 py-2"
        >
          {uploadError}
        </p>
      ) : null}

      {/* Card 1: BGM + Auto-Ducking + Volume */}
      <div className="rounded-xl bg-slate-50/80 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
            <Music className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
            <span>Nhạc nền (BGM)</span>
          </div>
          <input
            ref={bgmInputRef}
            type="file"
            accept=".mp3,.wav,audio/mpeg,audio/wav"
            className="hidden"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => handleDeferredFileChange(e, onUploadBgm)}
          />
          <button
            type="button"
            onClick={(e) => openPickerSafely(bgmInputRef, e)}
            title="Tải file nhạc nền MP3 hoặc WAV từ máy"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-[11px] font-medium text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <Upload className="w-3 h-3" aria-hidden="true" />
            Tải MP3/WAV
          </button>
        </div>

        {/* Compact BGM Dropdown + Audition Button */}
        <div className="flex items-center gap-2">
          <label htmlFor="bgm-track-select" className="sr-only">
            Chọn nhạc nền
          </label>
          <select
            id="bgm-track-select"
            value={settings.bgmSelection}
            onChange={(e) => onUpdateSettings({ bgmSelection: e.target.value })}
            className="flex-1 min-w-0 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
          >
            {BUILTIN_BGM_LIST.map((track) => (
              <option key={track.id} value={track.id}>
                {track.name} ({track.mood})
              </option>
            ))}
            {customBgmList.map((asset) => (
              <option key={asset.id} value={asset.id}>
                [Tự tải] {asset.name} ({asset.duration.toFixed(1)}s)
              </option>
            ))}
          </select>

          {settings.bgmSelection !== 'none' ? (
            <button
              type="button"
              onClick={() => onAuditionBgm(settings.bgmSelection)}
              aria-label={isPlayingSelectedBgm ? 'Dừng nghe thử nhạc nền' : 'Nghe thử nhạc nền'}
              title={isPlayingSelectedBgm ? 'Dừng nghe thử' : 'Nghe thử nhạc nền'}
              className={`p-2 rounded-lg border transition-colors shrink-0 ${
                isPlayingSelectedBgm
                  ? 'bg-cyan-600 dark:bg-amber-500 text-white dark:text-slate-950 border-transparent'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-white/10 hover:border-cyan-500/60 dark:hover:border-amber-500/60'
              }`}
            >
              {isPlayingSelectedBgm ? (
                <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              )}
            </button>
          ) : null}
        </div>

        {/* BGM Volume Slider */}
        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="bgm-volume-slider" className="text-slate-600 dark:text-slate-300">
              Âm lượng nhạc nền
            </label>
            <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-amber-300">
              {settings.bgmVolume}%
            </span>
          </div>
          <input
            id="bgm-volume-slider"
            type="range"
            min={0}
            max={100}
            step={1}
            value={settings.bgmVolume}
            onChange={(e) => onUpdateSettings({ bgmVolume: Number(e.target.value) })}
            className="w-full studio-slider"
          />
        </div>

        {/* Auto-Ducking & Fade Toggles */}
        <div className="grid grid-cols-2 gap-2">
          <label className="flex items-center justify-between gap-2 rounded-lg bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 cursor-pointer">
            <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
              Fade-in/out
            </span>
            <input
              type="checkbox"
              checked={settings.fadeInOut}
              onChange={(e) => onUpdateSettings({ fadeInOut: e.target.checked })}
              className="h-3.5 w-3.5 accent-cyan-600 dark:accent-amber-500 rounded shrink-0"
            />
          </label>
          <label className="flex items-center justify-between gap-2 rounded-lg bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 cursor-pointer">
            <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
              Auto-Ducking
            </span>
            <input
              type="checkbox"
              checked={settings.autoDucking}
              onChange={(e) => onUpdateSettings({ autoDucking: e.target.checked })}
              className="h-3.5 w-3.5 accent-cyan-600 dark:accent-amber-500 rounded shrink-0"
            />
          </label>
        </div>
      </div>

      {/* Card 2: SFX Library & Volume */}
      <div className="rounded-xl bg-slate-50/80 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
            <Sliders className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
            <span>Hiệu ứng âm thanh (SFX)</span>
          </div>
          <input
            ref={sfxInputRef}
            type="file"
            accept=".mp3,.wav,audio/mpeg,audio/wav"
            className="hidden"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => handleDeferredFileChange(e, onUploadSfx)}
          />
          <button
            type="button"
            onClick={(e) => openPickerSafely(sfxInputRef, e)}
            title="Tải thêm file SFX MP3 hoặc WAV"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-[11px] font-medium text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <Upload className="w-3 h-3" aria-hidden="true" />
            Tải SFX
          </button>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          {BUILTIN_SFX_LIST.filter((s) => s.id !== 'none').map((sfx) => {
            const isPlaying = playingAudioKey === `sfx:${sfx.id}`;
            return (
              <button
                key={sfx.id}
                type="button"
                onClick={() => onAuditionSfx(sfx.id)}
                title={`Nghe thử ${sfx.name}`}
                className={`flex items-center justify-between gap-1 px-2 py-1.5 rounded-lg text-[11px] border transition-colors ${
                  isPlaying
                    ? 'bg-cyan-500/15 border-cyan-500 text-cyan-700 dark:bg-amber-500/20 dark:border-amber-500 dark:text-amber-200'
                    : 'bg-white dark:bg-slate-900/80 border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:border-cyan-500/50 dark:hover:border-amber-500/50'
                }`}
              >
                <span className="truncate">{sfx.shortLabel}</span>
                <Volume2 className="w-3 h-3 shrink-0 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
              </button>
            );
          })}
          {customSfxList.map((sfx) => {
            const isPlaying = playingAudioKey === `sfx:${sfx.id}`;
            return (
              <button
                key={sfx.id}
                type="button"
                onClick={() => onAuditionSfx(sfx.id)}
                className={`flex items-center justify-between gap-1 px-2 py-1.5 rounded-lg text-[11px] border transition-colors ${
                  isPlaying
                    ? 'bg-cyan-500/15 border-cyan-500 text-cyan-700 dark:bg-amber-500/20 dark:border-amber-500 dark:text-amber-200'
                    : 'bg-white dark:bg-slate-900/80 border-slate-200 dark:border-white/10 text-slate-700 dark:text-amber-200'
                }`}
              >
                <span className="truncate">{sfx.name}</span>
                <Volume2 className="w-3 h-3 shrink-0" aria-hidden="true" />
              </button>
            );
          })}
        </div>

        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="sfx-volume-slider" className="text-slate-600 dark:text-slate-300">
              Âm lượng SFX
            </label>
            <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-amber-300">
              {settings.sfxVolume}%
            </span>
          </div>
          <input
            id="sfx-volume-slider"
            type="range"
            min={0}
            max={100}
            step={1}
            value={settings.sfxVolume}
            onChange={(e) => onUpdateSettings({ sfxVolume: Number(e.target.value) })}
            className="w-full studio-slider"
          />
        </div>
      </div>

      {/* Card 3: Speed, Pause & Flexible TTS Model Selector */}
      <div className="rounded-xl bg-slate-50/80 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 p-3.5 space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="flex items-center justify-between text-xs mb-1">
              <label
                htmlFor="speed-slider"
                className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300"
              >
                <Gauge className="w-3 h-3 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
                Tốc độ
              </label>
              <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-amber-300">
                {Math.round(settings.playbackSpeed * 100)}%
              </span>
            </div>
            <input
              id="speed-slider"
              type="range"
              min={0.85}
              max={1.25}
              step={0.05}
              value={settings.playbackSpeed}
              onChange={(e) =>
                onUpdateSettings({ playbackSpeed: Number(e.target.value) })
              }
              className="w-full studio-slider"
            />
          </div>

          <div>
            <div className="flex items-center justify-between text-xs mb-1">
              <label htmlFor="pause-slider" className="text-slate-600 dark:text-slate-300">
                Nghỉ giữa câu
              </label>
              <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-amber-300">
                {settings.linePauseSec.toFixed(1)}s
              </span>
            </div>
            <input
              id="pause-slider"
              type="range"
              min={0.2}
              max={1.5}
              step={0.1}
              value={settings.linePauseSec}
              onChange={(e) =>
                onUpdateSettings({ linePauseSec: Number(e.target.value) })
              }
              className="w-full studio-slider"
            />
          </div>
        </div>

        {/* TTS Model Selector Dropdown */}
        <div className="pt-2 border-t border-slate-200 dark:border-white/10 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="tts-model-select"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200"
            >
              <Cpu className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
              Model TTS Gemini
            </label>
            <span className="text-[10px] text-slate-500 dark:text-slate-400">
              Đổi khi chạm hạn mức ngày
            </span>
          </div>
          <select
            id="tts-model-select"
            value={settings.ttsModel}
            onChange={(e) =>
              onUpdateSettings({ ttsModel: e.target.value as TtsModelId })
            }
            className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
          >
            {TTS_MODEL_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {selectedModelMeta.hint}
          </p>
        </div>
      </div>
    </section>
  );
};
