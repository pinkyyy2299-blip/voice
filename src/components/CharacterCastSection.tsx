import React, { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Database,
  Info,
  Loader2,
  Sparkles,
  Square,
  Users,
  Volume2,
} from 'lucide-react';
import type {
  CharacterAgeGroup,
  CharacterGender,
  CharacterProfile,
  GeminiVoiceId,
  VoiceMode,
} from '../types';
import { AGE_GROUP_OPTIONS, GEMINI_VOICES } from '../data/presets';
import {
  getCharacterInitial,
  resolveCharacterLiveActingPrompt,
  resolveCharacterPreviewGreeting,
} from '../utils/scriptHelpers';
import {
  ageGroupCodeToVietnamese,
  buildRelationshipSummaryLine,
  getGroupedGeminiVoices,
  normalizeAgeGroupCode,
} from '../utils/voiceProfileEngine';

interface CharacterCastSectionProps {
  voiceMode: VoiceMode;
  characters: CharacterProfile[];
  relationshipSummary?: string;
  onUpdateCharacter: (id: string, patch: Partial<CharacterProfile>) => void;
  onAutoCast: () => void;
  isAutoCasting: boolean;
  castingRationale: string;
  onPreviewCharacterVoice: (character: CharacterProfile) => void;
  previewingCharacterId: string | null;
  playingPreviewCharacterId: string | null;
  cachedPreviewKeys: Set<string>;
  isCreationLocked?: boolean;
  isAdmin?: boolean;
}

export const CharacterCastSection: React.FC<CharacterCastSectionProps> = ({
  voiceMode,
  characters,
  relationshipSummary,
  onUpdateCharacter,
  onAutoCast,
  isAutoCasting,
  castingRationale,
  onPreviewCharacterVoice,
  previewingCharacterId,
  playingPreviewCharacterId,
  cachedPreviewKeys,
  isCreationLocked = false,
  isAdmin = false,
}) => {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const relationshipLine =
    voiceMode === 'dual' && characters.length >= 2
      ? buildRelationshipSummaryLine(characters, relationshipSummary)
      : '';

  return (
    <section
      id="step-2-characters"
      aria-labelledby="heading-step-2"
      className="scroll-mt-20 rounded-2xl bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-none p-5 space-y-4 transition-colors"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <span className="w-7 h-7 rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 flex items-center justify-center text-xs font-bold shrink-0">
            2
          </span>
          <div className="min-w-0">
            <h2
              id="heading-step-2"
              className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100"
            >
              {voiceMode === 'single'
                ? 'Bước 2: Nhân vật chính & Giọng đọc'
                : 'Bước 2: Nhân vật & Giọng đọc (2 vai)'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {voiceMode === 'single'
                ? 'Khóa chuẩn Giới tính · Độ tuổi · Vai vế để tự chọn giọng đọc và tông diễn xuất Khmer tự nhiên.'
                : 'Khóa chuẩn Giới tính · Độ tuổi · Vai vế cho từng vai; đổi giới tính hoặc độ tuổi sẽ tự cập nhật giọng đọc khớp nhất.'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onAutoCast}
          disabled={isAutoCasting || isCreationLocked}
          title="Để Gemini AI phân tích Giới tính, Độ tuổi, Vai vế và tự động chọn giọng đọc tối ưu"
          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-amber-500/35 text-slate-800 dark:text-amber-300 disabled:opacity-60 text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
        >
          {isAutoCasting ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              Đang phân vai...
            </>
          ) : (
            <>
              <Sparkles className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400" aria-hidden="true" />
              AI Tự chọn giọng
            </>
          )}
        </button>
      </div>

      {castingRationale ? (
        <p className="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 rounded-xl px-3.5 py-2.5">
          Gợi ý phân vai từ AI: {castingRationale}
        </p>
      ) : null}

      {/* Concise 1-line Relationship Summary in 2-speaker mode */}
      {relationshipLine ? (
        <div
          data-testid="relationship-summary-bar"
          className="flex items-start sm:items-center gap-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-white/10 px-3.5 py-2 text-xs text-slate-700 dark:text-slate-200"
        >
          <Users className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5 sm:mt-0" aria-hidden="true" />
          <p className="min-w-0 leading-relaxed sm:truncate" title={relationshipLine}>
            <span className="font-semibold text-slate-800 dark:text-slate-100 mr-1.5">
              Vai vế:
            </span>
            {relationshipLine}
          </p>
        </div>
      ) : null}

      {/* Character Cards */}
      <div
        data-testid="character-cast-list"
        className="space-y-3"
      >
        {characters.map((char, idx) => {
          const isExpanded = expandedId === char.id;
          const isLoadingPreview = previewingCharacterId === char.id;
          const isPlayingPreview = playingPreviewCharacterId === char.id;
          const voiceMeta = GEMINI_VOICES.find((v) => v.id === char.voiceId);
          const groupedVoices = getGroupedGeminiVoices(char.gender);
          const isSecond = voiceMode === 'dual' && idx === 1;
          const roleLabel =
            voiceMode === 'single'
              ? 'Nhân vật chính'
              : idx === 0
                ? 'Nhân vật 1'
                : 'Nhân vật 2';
          const initial = getCharacterInitial(char.name);
          const greetingText = resolveCharacterPreviewGreeting(char);
          const isCached = cachedPreviewKeys.has(`${char.voiceId}::${greetingText}`);
          const isMale = char.gender === 'Nam';
          const liveActingPrompt = resolveCharacterLiveActingPrompt(char);

          const avatarStyle = isSecond
            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40'
            : 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/40';
          const roleTextStyle = isSecond
            ? 'text-amber-600 dark:text-amber-400'
            : 'text-cyan-600 dark:text-cyan-400';

          const genderBadgeStyle = isMale
            ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/35'
            : 'bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-300 border-fuchsia-500/35';

          return (
            <div
              key={char.id}
              data-testid="character-card"
              className="rounded-xl bg-slate-50/80 dark:bg-slate-800/55 border border-slate-200 dark:border-white/10 p-3.5 space-y-3 transition-colors"
            >
              {/* Top Row: Identity + Gender/Age Quick Summary + Preview & Expand Actions */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div
                    aria-hidden="true"
                    className={`w-9 h-9 rounded-xl border flex items-center justify-center text-sm font-bold shrink-0 ${avatarStyle}`}
                  >
                    {initial}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className={`text-[11px] font-bold uppercase tracking-wide ${roleTextStyle}`}>
                        {roleLabel}
                      </span>
                      <span className="text-sm font-bold font-khmer leading-relaxed text-slate-900 dark:text-slate-100 truncate">
                        {char.name}
                      </span>
                      <span
                        data-testid="character-gender-badge"
                        className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-semibold ${genderBadgeStyle}`}
                      >
                        {char.gender}
                      </span>
                      {char.ageRange ? (
                        <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          {char.ageRange}
                        </span>
                      ) : null}
                      {char.analysisReason ? (
                        <span
                          tabIndex={0}
                          role="note"
                          aria-label={`Lý do AI nhận diện: ${char.analysisReason}`}
                          title={`Lý do AI nhận diện: ${char.analysisReason}`}
                          className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 cursor-help focus:outline-none focus:ring-1 focus:ring-cyan-500 dark:focus:ring-amber-500 rounded"
                        >
                          <Info className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        </span>
                      ) : null}
                    </div>
                    {char.analysisReason ? (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5" title={char.analysisReason}>
                        AI: {char.analysisReason}
                      </p>
                    ) : null}
                  </div>
                </div>

                {/* Right: Preview Voice + Advanced Toggle */}
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onPreviewCharacterVoice(char)}
                    disabled={previewingCharacterId !== null}
                    aria-label={`Nghe thử giọng ${char.name}`}
                    title={
                      isCached
                        ? isAdmin
                          ? 'Nghe thử giọng (đã lưu sẵn bộ nhớ tạm, không tốn lượt API)'
                          : 'Nghe thử giọng (đã lưu sẵn, phát ngay)'
                        : 'Nghe thử một câu chào tiếng Khmer ngắn'
                    }
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${
                      isPlayingPreview
                        ? 'bg-cyan-500/15 border-cyan-500 text-cyan-700 dark:bg-amber-500/20 dark:border-amber-500 dark:text-amber-200'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 hover:border-cyan-500/60 dark:hover:border-amber-500/60'
                    }`}
                  >
                    {isLoadingPreview ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        Đang tạo...
                      </>
                    ) : isPlayingPreview ? (
                      <>
                        <Square className="w-3 h-3 fill-current" aria-hidden="true" />
                        Dừng
                      </>
                    ) : (
                      <>
                        <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Nghe thử
                        {isCached ? (
                          <Database
                            className="w-3 h-3 text-emerald-500"
                            aria-label="Đã lưu bộ nhớ tạm"
                          />
                        ) : null}
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setExpandedId(isExpanded ? null : char.id)}
                    aria-expanded={isExpanded}
                    aria-label={`Tùy chỉnh nâng cao nhân vật ${char.name}`}
                    title="Chỉnh tên nhân vật, khoảng tuổi cụ thể, hướng dẫn diễn xuất và câu chào mẫu"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-700/70 transition-colors whitespace-nowrap"
                  >
                    Nâng cao
                    {isExpanded ? (
                      <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              {/* Direct Inline Profile Controls: Gender (Color-Coded) + Age Group + Grouped Voice ID */}
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                {/* Gender Toggle: Nam (Sky Blue) / Nữ (Fuchsia Pink) */}
                <div className="sm:col-span-3">
                  <span className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    Giới tính
                  </span>
                  <div
                    role="group"
                    aria-label={`Chọn giới tính cho ${char.name}`}
                    className="grid grid-cols-2 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950 p-0.5 gap-0.5"
                  >
                    {(['Nam', 'Nữ'] as CharacterGender[]).map((g) => {
                      const active = char.gender === g;
                      const activeClass =
                        g === 'Nam'
                          ? 'bg-sky-600 text-white shadow-xs'
                          : 'bg-fuchsia-600 text-white shadow-xs';
                      return (
                        <button
                          key={g}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            if (char.gender !== g) {
                              onUpdateCharacter(char.id, { gender: g });
                            }
                          }}
                          className={`py-1 px-2 rounded-md text-xs font-semibold transition-colors ${
                            active
                              ? activeClass
                              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/80'
                          }`}
                        >
                          {g}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Age Group Quick Selector */}
                <div className="sm:col-span-4">
                  <label
                    htmlFor={`char-age-${char.id}`}
                    className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1"
                  >
                    Khoảng độ tuổi
                  </label>
                  <select
                    id={`char-age-${char.id}`}
                    value={ageGroupCodeToVietnamese(
                      normalizeAgeGroupCode(char.ageGroup, char.ageRange, char.socialRole)
                    )}
                    onChange={(e) =>
                      onUpdateCharacter(char.id, {
                        ageGroup: e.target.value as CharacterAgeGroup,
                      })
                    }
                    className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs font-medium text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                  >
                    {AGE_GROUP_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Grouped Voice ID Selector (Matching Gender Group Always First) */}
                <div className="sm:col-span-5">
                  <div className="flex items-center justify-between gap-1 mb-1">
                    <label
                      htmlFor={`char-voice-${char.id}`}
                      className="text-[11px] font-medium text-slate-500 dark:text-slate-400"
                    >
                      {isAdmin ? 'Giọng đọc (Voice ID)' : 'Giọng đọc'}
                    </label>
                    {voiceMeta ? (
                      <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 truncate">
                        {voiceMeta.ageRangeLabel}
                      </span>
                    ) : null}
                  </div>
                  <select
                    id={`char-voice-${char.id}`}
                    value={char.voiceId}
                    onChange={(e) =>
                      onUpdateCharacter(char.id, {
                        voiceId: e.target.value as GeminiVoiceId,
                      })
                    }
                    className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                  >
                    {groupedVoices.map((group) => (
                      <optgroup key={group.gender} label={group.groupLabel}>
                        {group.voices.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.label} · {v.ageRangeLabel} ({v.character})
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>
              </div>

              {/* Direct Inline Editable Short Inputs: Vai vế (socialRole) + Tông giọng (toneStyle) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor={`char-role-${char.id}`}
                    className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1"
                  >
                    Vai vế / Vị trí
                  </label>
                  <input
                    id={`char-role-${char.id}`}
                    type="text"
                    value={char.socialRole ?? ''}
                    onChange={(e) =>
                      onUpdateCharacter(char.id, { socialRole: e.target.value })
                    }
                    placeholder="VD: Chú lớn tuổi, Cô bán hàng, Người kể chuyện..."
                    className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                  />
                </div>

                <div>
                  <label
                    htmlFor={`char-tone-${char.id}`}
                    className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1"
                  >
                    Tông giọng / Cách đọc
                  </label>
                  <input
                    id={`char-tone-${char.id}`}
                    type="text"
                    value={char.toneStyle ?? char.defaultTone}
                    onChange={(e) =>
                      onUpdateCharacter(char.id, {
                        toneStyle: e.target.value,
                        defaultTone: e.target.value,
                      })
                    }
                    placeholder="VD: Trầm ấm, hiền hậu, nhịp chậm rãi..."
                    className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                  />
                </div>
              </div>

              {/* Advanced Expandable Drawer: Name, Custom Age Range, Acting Direction, Greeting & TTS Acting Prompt */}
              {isExpanded ? (
                <div className="pt-3 border-t border-slate-200 dark:border-white/10 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <div>
                    <label
                      htmlFor={`char-name-${char.id}`}
                      className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                    >
                      Tên nhân vật
                    </label>
                    <input
                      id={`char-name-${char.id}`}
                      type="text"
                      value={char.name}
                      onChange={(e) => onUpdateCharacter(char.id, { name: e.target.value })}
                      className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor={`char-age-range-${char.id}`}
                      className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                    >
                      Độ tuổi ước lượng chi tiết
                    </label>
                    <input
                      id={`char-age-range-${char.id}`}
                      type="text"
                      value={char.ageRange ?? ''}
                      onChange={(e) => onUpdateCharacter(char.id, { ageRange: e.target.value })}
                      placeholder="VD: 55–65 tuổi, 22–28 tuổi..."
                      className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label
                      htmlFor={`char-dir-${char.id}`}
                      className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                    >
                      Hướng dẫn diễn xuất riêng
                    </label>
                    <input
                      id={`char-dir-${char.id}`}
                      type="text"
                      value={char.actingDirection}
                      onChange={(e) =>
                        onUpdateCharacter(char.id, { actingDirection: e.target.value })
                      }
                      placeholder="VD: Nói chậm rãi, thân mật kiểu hàng xóm..."
                      className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                    />
                  </div>

                  <div className="sm:col-span-2 lg:col-span-4">
                    <label
                      htmlFor={`char-greeting-${char.id}`}
                      className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                    >
                      Câu chào tiếng Khmer dùng để nghe thử giọng
                    </label>
                    <input
                      id={`char-greeting-${char.id}`}
                      type="text"
                      value={char.previewGreetingKhmer}
                      onChange={(e) =>
                        onUpdateCharacter(char.id, {
                          previewGreetingKhmer: e.target.value,
                        })
                      }
                      className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-3 py-1.5 text-sm font-khmer leading-relaxed text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
                    />
                    {char.previewGreetingVi ? (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                        Nghĩa: {char.previewGreetingVi}
                      </p>
                    ) : null}
                  </div>

                  {isAdmin ? (
                    <div
                      data-testid="character-tts-acting-prompt-box"
                      className="sm:col-span-2 lg:col-span-4 rounded-lg bg-slate-100/80 dark:bg-slate-900/80 border border-slate-200 dark:border-white/10 px-3 py-2"
                    >
                      <p className="text-[11px] text-slate-600 dark:text-slate-300">
                        <span className="font-semibold text-slate-800 dark:text-slate-100">
                          Chỉ dẫn TTS tự động:
                        </span>{' '}
                        {liveActingPrompt}
                      </p>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
};
