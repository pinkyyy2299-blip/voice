import React from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Clock,
  Layers,
  Plus,
  Trash2,
  Volume2,
} from 'lucide-react';
import type {
  CharacterProfile,
  CustomAudioAsset,
  DialogueLine,
  GeminiVoiceId,
  LineEmotion,
  LineTimingMetrics,
  VoiceMode,
} from '../types';
import { BUILTIN_SFX_LIST, GEMINI_VOICES, LINE_EMOTIONS } from '../data/presets';
import {
  computeLineSlotDurationSec,
  getCharacterInitial,
  normalizeTimestampValue,
} from '../utils/scriptHelpers';

interface DialogueTimelineSectionProps {
  voiceMode: VoiceMode;
  lines: DialogueLine[];
  characters: CharacterProfile[];
  customSfxList: CustomAudioAsset[];
  videoTimeSync: boolean;
  lineTimingMetrics: Record<string, LineTimingMetrics>;
  mergeAdjacentTtsEnabled?: boolean;
  onToggleMergeAdjacentTts?: (enabled: boolean) => void;
  onAddLine: () => void;
  onUpdateLine: (id: string, patch: Partial<DialogueLine>) => void;
  onDeleteLine: (id: string) => void;
  onMoveLine: (index: number, direction: 'up' | 'down') => void;
  onAuditionSfx: (sfxId: string) => void;
}

export const DialogueTimelineSection: React.FC<DialogueTimelineSectionProps> = ({
  voiceMode,
  lines,
  characters,
  customSfxList,
  videoTimeSync,
  lineTimingMetrics,
  mergeAdjacentTtsEnabled = true,
  onToggleMergeAdjacentTts,
  onAddLine,
  onUpdateLine,
  onDeleteLine,
  onMoveLine,
  onAuditionSfx,
}) => {
  const sfxOptions = [
    ...BUILTIN_SFX_LIST.map((s) => ({ id: s.id, label: s.name })),
    ...customSfxList.map((c) => ({ id: c.id, label: `[Tự tải] ${c.name}` })),
  ];

  const mainCharacter = characters[0];

  return (
    <section
      id="step-3-timeline"
      aria-labelledby="heading-step-3"
      className="rounded-2xl bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-none p-5 space-y-4 transition-colors"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start sm:items-center gap-3 min-w-0">
          <span className="w-7 h-7 rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 flex items-center justify-center text-xs font-bold shrink-0">
            3
          </span>
          <div className="min-w-0">
            <h2
              id="heading-step-3"
              className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100"
            >
              Bước 3: Dòng thời gian hội thoại (Dialogue Track)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {voiceMode === 'single'
                ? 'Chỉnh sửa chữ Khmer, sắc thái và đổi giọng riêng từng đoạn nếu cần nhấn nhá.'
                : 'Viền màu bên trái trùng màu nhân vật giúp phân biệt ngay ai đang nói trong kịch bản.'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between sm:justify-end gap-2 shrink-0">
          {onToggleMergeAdjacentTts ? (
            <button
              type="button"
              data-testid="toggle-merge-adjacent-tts"
              onClick={() => onToggleMergeAdjacentTts(!mergeAdjacentTtsEnabled)}
              title="Tự động gộp các câu thoại ngắn liên tiếp cùng 1 nhân vật (nghỉ < 0.7s, tổng ≤ 12s) thành 1 lượt gọi TTS — tiết kiệm 50%-70% lượt API"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-[11px] font-semibold transition-colors whitespace-nowrap ${
                mergeAdjacentTtsEnabled
                  ? 'bg-emerald-500/12 border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
                  : 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400'
              }`}
            >
              <Layers className="w-3.5 h-3.5" aria-hidden="true" />
              Gộp câu liền kề: {mergeAdjacentTtsEnabled ? 'BẬT' : 'TẮT'}
            </button>
          ) : null}
          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {lines.length} đoạn
          </span>
          <button
            type="button"
            onClick={onAddLine}
            title="Thêm một đoạn thoại mới vào cuối kịch bản"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            Thêm đoạn thoại
          </button>
        </div>
      </div>

      {lines.length === 0 ? (
        <div className="py-10 text-center border border-dashed border-slate-300 dark:border-white/15 rounded-xl space-y-3">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Chưa có đoạn thoại nào. Hãy dịch kịch bản ở Bước 1 hoặc thêm đoạn thoại thủ công.
          </p>
          <button
            type="button"
            onClick={onAddLine}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 dark:bg-amber-500 text-white dark:text-slate-950 text-xs font-semibold transition-colors"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            Tạo đoạn thoại đầu tiên
          </button>
        </div>
      ) : (
        <div className="space-y-3" data-testid="dialogue-list">
          {lines.map((line, index) => {
            const charIdx = Math.max(
              0,
              characters.findIndex((c) => c.id === line.characterId)
            );
            const char = characters[charIdx] ?? mainCharacter;
            const isSecondSpeaker = voiceMode === 'dual' && charIdx === 1;
            const hasVoiceOverride =
              voiceMode === 'single' &&
              Boolean(line.voiceOverride) &&
              line.voiceOverride !== mainCharacter?.voiceId;

            const leftAccentBorder = isSecondSpeaker
              ? 'border-l-4 border-l-amber-500'
              : 'border-l-4 border-l-cyan-500';
            const miniAvatarClass = isSecondSpeaker
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40'
              : 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/40';

            return (
              <article
                key={line.id}
                data-testid="dialogue-card"
                className={`rounded-xl bg-slate-50/70 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 ${leftAccentBorder} p-4 space-y-3 transition-colors`}
              >
                {/* Line Top Bar */}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                    <span className="text-xs font-mono tabular-nums text-slate-400 dark:text-slate-500 w-5 shrink-0">
                      {String(index + 1).padStart(2, '0')}
                    </span>

                    <span
                      aria-hidden="true"
                      className={`w-6 h-6 rounded-md border flex items-center justify-center text-[11px] font-bold shrink-0 ${miniAvatarClass}`}
                    >
                      {getCharacterInitial(char?.name || 'N')}
                    </span>

                    {voiceMode === 'single' ? (
                      <>
                        <label className="sr-only" htmlFor={`line-voice-override-${line.id}`}>
                          Giọng đọc đoạn {index + 1}
                        </label>
                        <select
                          id={`line-voice-override-${line.id}`}
                          value={line.voiceOverride || ''}
                          onChange={(e) =>
                            onUpdateLine(line.id, {
                              voiceOverride: e.target.value as GeminiVoiceId | '',
                            })
                          }
                          className={`min-w-0 max-w-full sm:max-w-[230px] truncate rounded-lg bg-white dark:bg-slate-900 border px-2.5 py-1 text-xs font-medium focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500 ${
                            hasVoiceOverride
                              ? 'border-amber-500/70 text-amber-700 dark:text-amber-200'
                              : 'border-slate-200 dark:border-white/10 text-slate-800 dark:text-slate-100'
                          }`}
                        >
                          <option value="">
                            Mặc định: {mainCharacter?.name || 'Nhân vật chính'} ({mainCharacter?.voiceId || 'Orus'})
                          </option>
                          {GEMINI_VOICES.map((v) => (
                            <option key={v.id} value={v.id}>
                              Đổi giọng: {v.label} ({v.suggestedGender} · {v.character})
                            </option>
                          ))}
                        </select>
                      </>
                    ) : (
                      <>
                        <label className="sr-only" htmlFor={`line-char-${line.id}`}>
                          Nhân vật câu {index + 1}
                        </label>
                        <select
                          id={`line-char-${line.id}`}
                          value={char?.id || line.characterId}
                          onChange={(e) => {
                            const nextChar = characters.find((c) => c.id === e.target.value);
                            onUpdateLine(line.id, {
                              characterId: e.target.value,
                              characterName: nextChar?.name ?? line.characterName,
                            });
                          }}
                          className={`min-w-0 max-w-full sm:max-w-[230px] truncate rounded-lg bg-white dark:bg-slate-900 border px-2.5 py-1 text-xs font-semibold focus:outline-none ${
                            isSecondSpeaker
                              ? 'border-amber-500/50 text-amber-700 dark:text-amber-300'
                              : 'border-cyan-500/50 text-cyan-700 dark:text-cyan-300'
                          }`}
                        >
                          {characters.map((c, idx) => (
                            <option key={c.id} value={c.id}>
                              Vai {idx + 1}: {c.name} ({c.voiceId})
                            </option>
                          ))}
                        </select>
                      </>
                    )}

                    <label className="sr-only" htmlFor={`line-emotion-${line.id}`}>
                      Cảm xúc câu {index + 1}
                    </label>
                    <select
                      id={`line-emotion-${line.id}`}
                      value={line.emotion}
                      onChange={(e) =>
                        onUpdateLine(line.id, {
                          emotion: e.target.value as LineEmotion,
                        })
                      }
                      className="min-w-0 max-w-full rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 px-2.5 py-1 text-xs text-slate-700 dark:text-slate-200 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                    >
                      {LINE_EMOTIONS.map((em) => (
                        <option key={em} value={em}>
                          Sắc thái: {em}
                        </option>
                      ))}
                    </select>

                    {/* Editable Start/End Timestamps & Slot/Speech Duration Feedback */}
                    {(() => {
                      const slotDur = computeLineSlotDurationSec(line.startTime, line.endTime);
                      const timing = lineTimingMetrics[line.id];
                      const readDur = timing ? timing.trimmedDurationSec : null;
                      const isOverSlot =
                        slotDur !== null && readDur !== null && readDur > slotDur + 0.08;
                      const overflowDelta =
                        slotDur !== null && readDur !== null
                          ? Math.max(0, readDur - slotDur)
                          : 0;

                      return (
                        <div
                          data-testid="line-timestamp-editor"
                          className={`inline-flex flex-wrap items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] transition-colors ${
                            isOverSlot
                              ? 'bg-amber-50 dark:bg-amber-500/10 border-amber-400/70 dark:border-amber-500/45'
                              : videoTimeSync || line.startTime || line.endTime
                                ? 'bg-slate-100/90 dark:bg-slate-900/90 border-slate-200 dark:border-white/10'
                                : 'bg-slate-100/50 dark:bg-slate-900/50 border-slate-200/70 dark:border-white/10'
                          }`}
                        >
                          <Clock
                            className={`w-3 h-3 shrink-0 ${
                              isOverSlot
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-cyan-600 dark:text-cyan-400'
                            }`}
                            aria-hidden="true"
                          />
                          <label className="sr-only" htmlFor={`line-start-${line.id}`}>
                            Bắt đầu câu {index + 1}
                          </label>
                          <input
                            id={`line-start-${line.id}`}
                            data-testid="line-start-input"
                            type="text"
                            value={line.startTime ?? ''}
                            onChange={(e) =>
                              onUpdateLine(line.id, { startTime: e.target.value })
                            }
                            onBlur={(e) => {
                              const normalized = normalizeTimestampValue(e.target.value);
                              if (normalized && normalized !== e.target.value) {
                                onUpdateLine(line.id, { startTime: normalized });
                              }
                            }}
                            placeholder="00:00.0"
                            title="Mốc bắt đầu (MM:SS.s hoặc số giây, VD: 00:02.4 hoặc 2.4)"
                            className="w-[62px] rounded bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-slate-800 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-600 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                          />
                          <span className="text-slate-400 dark:text-slate-500 select-none">–</span>
                          <label className="sr-only" htmlFor={`line-end-${line.id}`}>
                            Kết thúc câu {index + 1}
                          </label>
                          <input
                            id={`line-end-${line.id}`}
                            data-testid="line-end-input"
                            type="text"
                            value={line.endTime ?? ''}
                            onChange={(e) =>
                              onUpdateLine(line.id, { endTime: e.target.value })
                            }
                            onBlur={(e) => {
                              const normalized = normalizeTimestampValue(e.target.value);
                              if (normalized && normalized !== e.target.value) {
                                onUpdateLine(line.id, { endTime: normalized });
                              }
                            }}
                            placeholder="00:03.5"
                            title="Mốc kết thúc (MM:SS.s hoặc số giây, VD: 00:05.8 hoặc 5.8)"
                            className="w-[62px] rounded bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-slate-800 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-600 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                          />

                          {slotDur !== null ? (
                            <span
                              data-testid="line-slot-duration"
                              className="font-mono tabular-nums text-slate-600 dark:text-slate-300 font-medium whitespace-nowrap pl-0.5"
                            >
                              Khung: {slotDur.toFixed(1)}s
                            </span>
                          ) : null}

                          {readDur !== null ? (
                            <span
                              data-testid="line-read-duration"
                              className={`inline-flex items-center gap-1 font-mono tabular-nums font-semibold whitespace-nowrap ${
                                isOverSlot
                                  ? 'text-amber-700 dark:text-amber-300'
                                  : 'text-emerald-700 dark:text-emerald-400'
                              }`}
                              title={
                                isOverSlot
                                  ? `Giọng đọc thực tế dài hơn khung ${overflowDelta.toFixed(1)}s — hãy rút gọn chữ Khmer hoặc bật tự co tốc độ.`
                                  : 'Thời lượng đọc vừa khít khung thời gian gốc.'
                              }
                            >
                              <span className="text-slate-400 dark:text-slate-500 font-normal">|</span>
                              {isOverSlot ? (
                                <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                              ) : (
                                <CheckCircle2 className="w-3 h-3 shrink-0" aria-hidden="true" />
                              )}
                              Đọc: {readDur.toFixed(1)}s
                              {isOverSlot ? ` (+${overflowDelta.toFixed(1)}s)` : ''}
                              {timing && timing.playbackRate > 1.02 ? (
                                <span className="ml-0.5 px-1 py-0.2 rounded bg-cyan-500/15 dark:bg-amber-500/20 text-[10px] text-cyan-800 dark:text-amber-200">
                                  {timing.playbackRate.toFixed(2)}x
                                </span>
                              ) : null}
                            </span>
                          ) : null}
                        </div>
                      );
                    })()}
                  </div>

                  {/* Reorder & Delete Actions */}
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => onMoveLine(index, 'up')}
                      disabled={index === 0}
                      aria-label={`Di chuyển câu ${index + 1} lên`}
                      title="Đưa lên trên"
                      className="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-700/70 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    >
                      <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onMoveLine(index, 'down')}
                      disabled={index === lines.length - 1}
                      aria-label={`Di chuyển câu ${index + 1} xuống`}
                      title="Đưa xuống dưới"
                      className="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-700/70 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    >
                      <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteLine(line.id)}
                      aria-label={`Xóa câu thoại ${index + 1}`}
                      title="Xóa đoạn thoại"
                      className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-500/10 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* Large Sharp Khmer Script Editor (text-lg leading-relaxed font-khmer) */}
                <div>
                  <label htmlFor={`line-khmer-${line.id}`} className="sr-only">
                    Lời thoại tiếng Khmer câu {index + 1}
                  </label>
                  <textarea
                    id={`line-khmer-${line.id}`}
                    rows={2}
                    value={line.khmerText}
                    onChange={(e) => onUpdateLine(line.id, { khmerText: e.target.value })}
                    placeholder="Nhập lời thoại bằng chữ Khmer..."
                    className="w-full rounded-xl bg-white dark:bg-slate-950/90 border border-slate-200 dark:border-white/10 px-3.5 py-2.5 text-lg leading-relaxed font-khmer text-slate-950 dark:text-slate-50 placeholder-slate-400 dark:placeholder-slate-600 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500/80 resize-y"
                  />
                </div>

                {/* Smaller Soft-Gray Vietnamese Meaning & Acting Note right below */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  <div>
                    <label
                      htmlFor={`line-vi-${line.id}`}
                      className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1"
                    >
                      Nghĩa tiếng Việt tham khảo
                    </label>
                    <textarea
                      id={`line-vi-${line.id}`}
                      rows={2}
                      value={line.vietnameseMeaning}
                      onChange={(e) =>
                        onUpdateLine(line.id, { vietnameseMeaning: e.target.value })
                      }
                      placeholder="Nghĩa sát ngữ cảnh tiếng Việt..."
                      className="w-full rounded-lg bg-white/80 dark:bg-slate-900/70 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500/70 resize-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor={`line-note-${line.id}`}
                      className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1"
                    >
                      Ghi chú sắc thái diễn xuất
                    </label>
                    <textarea
                      id={`line-note-${line.id}`}
                      rows={2}
                      value={line.actingNote}
                      onChange={(e) =>
                        onUpdateLine(line.id, { actingNote: e.target.value })
                      }
                      placeholder="VD: Cười nhẹ cuối câu, nhấn giọng ngạc nhiên..."
                      className="w-full rounded-lg bg-white/80 dark:bg-slate-900/70 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500/70 resize-none"
                    />
                  </div>
                </div>

                {/* Before / After SFX Cue Selectors */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-200/80 dark:border-white/5">
                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor={`sfx-before-${line.id}`}
                      className="text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0"
                    >
                      SFX trước:
                    </label>
                    <select
                      id={`sfx-before-${line.id}`}
                      value={line.sfxBefore}
                      onChange={(e) => onUpdateLine(line.id, { sfxBefore: e.target.value })}
                      className="flex-1 min-w-0 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 px-2 py-1 text-xs text-slate-700 dark:text-slate-200 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                    >
                      {sfxOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {line.sfxBefore !== 'none' ? (
                      <button
                        type="button"
                        onClick={() => onAuditionSfx(line.sfxBefore)}
                        aria-label={`Nghe thử SFX trước câu ${index + 1}`}
                        title="Nghe thử SFX"
                        className="p-1 rounded-md text-amber-600 dark:text-amber-400 hover:bg-amber-500/10"
                      >
                        <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor={`sfx-after-${line.id}`}
                      className="text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0"
                    >
                      SFX sau:
                    </label>
                    <select
                      id={`sfx-after-${line.id}`}
                      value={line.sfxAfter}
                      onChange={(e) => onUpdateLine(line.id, { sfxAfter: e.target.value })}
                      className="flex-1 min-w-0 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 px-2 py-1 text-xs text-slate-700 dark:text-slate-200 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                    >
                      {sfxOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {line.sfxAfter !== 'none' ? (
                      <button
                        type="button"
                        onClick={() => onAuditionSfx(line.sfxAfter)}
                        aria-label={`Nghe thử SFX sau câu ${index + 1}`}
                        title="Nghe thử SFX"
                        className="p-1 rounded-md text-amber-600 dark:text-amber-400 hover:bg-amber-500/10"
                      >
                        <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
