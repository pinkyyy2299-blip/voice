export type ScriptContextId =
  | 'daily_family'
  | 'market_sales'
  | 'close_friends'
  | 'folktale'
  | 'friendly_review';

export type GeminiVoiceId =
  | 'Puck'
  | 'Charon'
  | 'Kore'
  | 'Fenrir'
  | 'Aoede'
  | 'Zephyr'
  | 'Leda'
  | 'Orus';

export type CharacterGender = 'Nam' | 'Nữ';
export type GenderCode = 'male' | 'female';

export type CharacterAgeGroup =
  | 'Trẻ em'
  | 'Thanh niên'
  | 'Trung niên'
  | 'Lớn tuổi';
export type AgeGroupCode = 'child' | 'young' | 'middle' | 'elder';

export type LineEmotion =
  | 'Tự nhiên'
  | 'Vui vẻ'
  | 'Thân thiện'
  | 'Ngạc nhiên'
  | 'Trầm lắng'
  | 'Cười nhẹ'
  | 'Hào hứng'
  | 'Ấm áp'
  | 'Hài hước';

export type BuiltinBgmId =
  | 'none'
  | 'bgm_khmer_lofi'
  | 'bgm_gentle_rain'
  | 'bgm_countryside_wind'
  | 'bgm_upbeat_market';

export type BuiltinSfxId =
  | 'none'
  | 'sfx_ting'
  | 'sfx_doorbell'
  | 'sfx_knock'
  | 'sfx_chuckle'
  | 'sfx_applause'
  | 'sfx_whoosh';

export type VoiceMode = 'single' | 'dual';

export type Step1InputTab = 'text' | 'media';

export type ThemeMode = 'dark' | 'light';

export type TtsModelId =
  | 'auto'
  | 'gemini-3.8-flash-lite-tts'
  | 'gemini-3.8-flash-tts'
  | 'gemini-2.5-flash-preview-tts'
  | 'gemini-2.5-pro-preview-tts';

export type KeyPoolStatus = 'ready' | 'cooldown' | 'invalid';

export type KeyEffectiveVisualState = 'active' | 'ready' | 'cooldown' | 'invalid';

export interface SystemKeyMeta {
  status: KeyPoolStatus;
  cooldownUntil?: number; // epoch ms
  lastError?: string;
}

export interface StoredApiKey {
  id: string;
  label: string;
  key: string;
  addedAt: string;
  status: KeyPoolStatus;
  cooldownUntil?: number; // epoch ms when 429 cooldown ends
  lastError?: string;
}

export interface ApiKeyState {
  keys: StoredApiKey[];
  activeKeyId: string; // 'system' | StoredApiKey.id
  autoRotateOn429: boolean;
  systemKeyMeta: SystemKeyMeta;
}

export interface CharacterProfile {
  id: string;
  name: string;
  voiceId: GeminiVoiceId;
  gender: CharacterGender;
  ageGroup: CharacterAgeGroup;
  ageRange?: string; // e.g. "22–28 tuổi", "55–65 tuổi"
  socialRole?: string; // e.g. "Cô nhân viên bán hàng", "Chú lớn tuổi (Khách hàng)"
  relationship?: string; // e.g. "Chú lớn tuổi (bề trên) nói chuyện với Cô bán hàng trẻ (bề dưới, lễ phép)"
  toneStyle?: string; // e.g. "Tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa"
  analysisReason?: string; // 1 short sentence explaining AI's multi-signal detection
  ttsActingPrompt?: string; // Auto-generated TTS acting directive injected into Gemini TTS
  defaultTone: string;
  actingDirection: string;
  previewGreetingKhmer: string;
  previewGreetingVi: string;
}

export interface DialogueLine {
  id: string;
  characterId: string;
  characterName: string;
  khmerText: string;
  vietnameseMeaning: string;
  emotion: LineEmotion;
  actingNote: string;
  startTime?: string; // e.g. '00:05'
  endTime?: string;   // e.g. '00:11'
  voiceOverride?: GeminiVoiceId | '';
  sfxBefore: string; // 'none' | BuiltinSfxId | custom sfx id
  sfxAfter: string;  // 'none' | BuiltinSfxId | custom sfx id
}

export interface AnalyzedMediaCharacter {
  id?: string;
  name: string;
  gender: string;
  ageGroup: string;
  ageRange?: string;
  socialRole?: string;
  relationship?: string;
  toneStyle?: string;
  analysisReason?: string;
  voiceId?: string;
  voiceName?: string;
  defaultTone?: string;
  actingDirection?: string;
  previewGreetingKhmer?: string;
  previewGreetingVi?: string;
}

export interface AnalyzedMediaSegment {
  speakerId?: string;
  characterName?: string;
  startTime?: string;
  endTime?: string;
  khmerText: string;
  vietnameseText?: string;
  vietnameseMeaning?: string;
  emotion?: string;
  actingNote?: string;
}

export interface AnalyzedMediaLine {
  speakerId?: string;
  characterName: string;
  startTime?: string;
  endTime?: string;
  khmerText: string;
  vietnameseText?: string;
  vietnameseMeaning: string;
  emotion?: string;
  actingNote?: string;
}

export type SpeakerDetectionMode = 'single' | 'duo';

export interface SpeakerDetectionProfile {
  name?: string;
  gender?: string;
  ageGroup?: string;
  ageRange?: string;
  socialRole?: string;
  relationship?: string;
  toneStyle?: string;
  analysisReason?: string;
  voiceName?: string;
  voiceId?: string;
}

export interface SpeakerDetectionApiResponse {
  detectedMode: SpeakerDetectionMode;
  speakerCount: number;
  speakersSummary: string;
  relationship?: string;
  reason: string;
  speakers?: SpeakerDetectionProfile[];
  modelUsed?: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

export interface AiSpeakerDetectionBadge {
  voiceMode: VoiceMode;
  detectedMode: SpeakerDetectionMode;
  speakerCount: number;
  speakersSummary: string;
  reason: string;
  source: 'quick_scan' | 'full_analysis';
}

export interface MediaAnalysisApiResponse {
  speakerMode?: SpeakerDetectionMode;
  detectedMode?: SpeakerDetectionMode;
  speakerCount?: number;
  speakersSummary?: string;
  relationship?: string;
  reason?: string;
  title?: string;
  contextSummary?: string;
  detectedLanguage?: string;
  characters: AnalyzedMediaCharacter[];
  segments?: AnalyzedMediaSegment[];
  lines?: AnalyzedMediaLine[];
  usedPlainTextFallback?: boolean;
  rescueStepUsed?: string;
  apiFinishReason?: string | null;
  blockReason?: string | null;
  rawModelText?: string;
  modelUsed?: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

export interface CustomAudioAsset {
  id: string;
  name: string;
  duration: number;
  buffer: AudioBuffer;
}

export type SynthesisMode = 'segmented' | 'seamless';

export interface MixerSettings {
  bgmSelection: string; // BuiltinBgmId | custom bgm id
  bgmVolume: number; // 0 to 100
  sfxVolume: number; // 0 to 100
  fadeInOut: boolean;
  autoDucking: boolean;
  playbackSpeed: number; // 0.85 to 1.25
  linePauseSec: number; // 0.2 to 1.5
  synthesisMode: SynthesisMode;
  ttsModel: TtsModelId;
  videoTimeSync: boolean;
  autoFitToSlot: boolean;
}

export interface LineTimingMetrics {
  rawDurationSec: number;
  trimmedDurationSec: number;
  fittedDurationSec: number;
  playbackRate: number;
  actualStartSec: number;
  actualEndSec: number;
  wasPushed: boolean;
}

export type PipelineStage =
  | 'idle'
  | 'translating'
  | 'casting'
  | 'synthesizing'
  | 'mixing'
  | 'done'
  | 'error';

export interface PipelineTimingSummary {
  translateMs?: number;
  ttsMs?: number;
  mixMs?: number;
  exportMs?: number;
  totalMs: number;
  cacheHits?: number;
  totalLines?: number;
  concurrencyUsed?: number;
  muxMode?: 'stream_copy' | 'ultrafast_transcode' | 'browser_recorder';
  isAutoPilot?: boolean;
  apiCallsUsed?: number;
  apiCallsSaved?: number;
  savedByCache?: number;
  savedByMerge?: number;
  savedBySkipEmpty?: number;
  analysisCacheHit?: boolean;
  mergedTtsGroups?: number;
}

export interface PipelineProgress {
  stage: PipelineStage;
  message: string;
  detail?: string;
  rawError?: string;
  statusCode?: number;
  currentStep?: number;
  totalSteps?: number;
  isRateLimit?: boolean;
  isTransientOverload?: boolean;
  triedModels?: string[];
  retryAfterSec?: number;
  exhaustedPool?: boolean;
  triedKeyCount?: number;
  earliestRecoveryMs?: number;
  activeKeyLabel?: string;
  activeModelName?: string;
  activeModelTier?: 'pro' | 'flash' | 'compat';
  timingSummary?: PipelineTimingSummary;
}

export interface RecordingScriptSnapshot {
  voiceMode: VoiceMode;
  scriptTitle: string;
  contextSummary: string;
  relationshipSummary?: string;
  characters: CharacterProfile[];
  lines: DialogueLine[];
  videoTimeSync?: boolean;
}

export interface StoredRecordingRecord {
  id: string;
  userId?: string;
  title: string;
  createdAt: string; // HH:mm · DD/MM/YYYY
  createdAtMs: number;
  duration: string; // MM:SS
  durationSec: number;
  voiceMode: VoiceMode;
  lineCount: number;
  mode: SynthesisMode;
  videoTimeSync?: boolean;
  bgmLabel: string;
  modelUsed?: string;
  audioBlob: Blob;
  voiceOnlyBlob?: Blob;
  mixedPeaks: number[];
  voicePeaks: number[];
  scriptSnapshot: RecordingScriptSnapshot;
}

export interface RecordingTake extends StoredRecordingRecord {
  mixedWavUrl: string;
  voiceOnlyWavUrl: string;
}

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastItem {
  id: string;
  tone: ToastTone;
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
}

export type AuthBackendMode = 'supabase' | 'local';

export type AccountRole = 'user' | 'admin';

export type AccountPlan = 'free' | 'pro' | 'agency';

export type AccountStatus = 'active' | 'locked';

export interface UserProfile {
  id: string;
  email: string;
  fullName: string;
  role: AccountRole;
  plan: AccountPlan;
  expiresAt: string | null; // ISO date string or null for non-expiring
  status: AccountStatus;
  createdAt: string;
  authMode: AuthBackendMode;
  activeSessionToken?: string | null;
}

export type AccountSyncState = 'idle' | 'syncing' | 'synced' | 'error';

export type ModelPriorityMode = 'smart_auto' | 'pro_first' | 'pro_only' | 'flash_first';

export interface AccountSettingsSnapshot {
  analysisModel?: string;
  modelPriorityMode?: ModelPriorityMode;
  autoAnalyzeOnDrop?: boolean;
  autoSaveVideoEnabled?: boolean;
  theme?: ThemeMode;
}

export type AnnouncementTone = 'info' | 'warning' | 'success';

export interface SystemAnnouncement {
  id: string;
  message: string;
  tone: AnnouncementTone;
  isActive: boolean;
  updatedAt: string;
  updatedBy?: string | null;
}

export type LicensePlanType = 'pro' | 'agency';

export interface LicenseKeyRecord {
  id: string;
  code: string;
  plan: LicensePlanType;
  durationDays: number;
  note: string;
  isUsed: boolean;
  usedByUserId?: string | null;
  usedByEmail?: string | null;
  usedAt?: string | null;
  createdAt: string;
  createdBy?: string | null;
}

export type UsageActionType =
  | 'analyze_video'
  | 'translate_script'
  | 'generate_tts'
  | 'export_video';

export interface UsageLogEntry {
  id: string;
  userId: string;
  userEmail: string;
  action: UsageActionType;
  videoDurationSec?: number | null;
  detail?: string;
  createdAt: string;
}

export type VietQrBankCode =
  | 'MB'
  | 'VCB'
  | 'ACB'
  | 'TCB'
  | 'TPB'
  | 'BIDV'
  | 'ICB'
  | 'VPB'
  | 'VIB'
  | 'OCB';

export interface PaymentSettings {
  id: string;
  bankCode: VietQrBankCode;
  accountNumber: string;
  accountName: string;
  isEnabled: boolean;
  updatedAt: string;
  updatedBy?: string | null;
}

export interface PricingPlanRecord {
  id: string;
  name: string;
  plan: AccountPlan;
  durationDays: number;
  priceVnd: number;
  badge: string;
  description: string;
  isActive: boolean;
  sortOrder: number;
  updatedAt?: string;
}

export type PaymentOrderStatus = 'pending' | 'paid' | 'expired';

export interface PaymentOrderRecord {
  id: string;
  orderCode: string;
  userId: string;
  userEmail: string;
  planId: string;
  planName: string;
  plan: AccountPlan;
  durationDays: number;
  amountVnd: number;
  status: PaymentOrderStatus;
  createdAt: string;
  expiresAt: string;
  paidAt?: string | null;
  approvedBy?: string | null;
}

export interface RevenueSummary {
  monthRevenueVnd: number;
  totalRevenueVnd: number;
  paidOrdersCount: number;
  pendingOrdersCount: number;
}
