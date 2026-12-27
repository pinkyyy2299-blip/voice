import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Gauge,
  KeyRound,
  ListChecks,
  ListPlus,
  Loader2,
  Pencil,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  AccountSyncState,
  ApiKeyState,
  AuthBackendMode,
  KeyEffectiveVisualState,
  KeyPoolStatus,
  StoredApiKey,
} from '../types';
import {
  type ApiKeyStatusFilter,
  buildApiKeysBackupJson,
  estimateKeyPoolDailyCapacity,
  filterCustomApiKeys,
  formatCountdownMs,
  getKeyVisualState,
  getOrderedGroqApiKeys,
  isValidAzureSpeechKeyFormat,
  isValidAzureSpeechRegion,
  maskApiKey,
  MAX_CONCURRENT_KEY_TESTS,
  MAX_GROQ_POOL_KEYS,
  parseApiKeysBackupJson,
  parseBulkApiKeys,
  parseGroqApiKeysInput,
  partitionProblemCustomKeyIds,
  resolvePoolStatus,
  runConcurrentKeyTests,
  shouldShowSystemKeyInFilter,
  summarizeApiKeyVaultCounts,
  SYSTEM_KEY_ID,
  TEST_KEY_429_COOLDOWN_SEC,
} from '../utils/apiKeyManager';
import {
  classifyCooldownSeconds,
  ANALYSIS_SECONDARY_FLASH_MODEL,
  isZeroQuotaFreeTierModelError,
  isProjectWideZeroQuotaError,
  isKeyProjectQuotaBlocked,
  markKeyProjectQuotaBlocked,
  PROJECT_QUOTA_BLOCK_REASON,
  markKeyModelCooldown,
  markKeyModelReady,
  markKeyModelUnavailable,
  rememberVerifiedTranslationModel,
  clearAllKeyModelQuotas,
  clearKeyModelQuotasForKey,
  getKeyDailyCooldownSummary,
  getKeyTierBadgeStatus,
  subscribeKeyModelQuotas,
  type KeyTierBadgeStatus,
} from '../utils/geminiModelSelector';
import {
  fetchFreeAiQuotaStatus,
  fetchZeroConfigStatus,
  geminiKeyFingerprint,
  getPreferGroqLlmOffload,
  getPreferPersonalAzureTts,
  getStrictManagedProjectLock,
  refreshManagedGeminiBudget,
  setManagedGeminiProjectBlock,
  setPreferGroqLlmOffload,
  setPreferPersonalAzureTts,
  setStrictManagedProjectLock,
  testGeminiApiKey,
  type FreeAiProviderAvailability,
  type FreeAiQuotaStatus,
  type GeminiBudgetStatus,
} from '../services/studioApi';
import { getGroqKeyCooldownRemainingMs, testGroqApiKey } from '../services/groqSttClient';
import {
  getDailyQuotaSnapshot,
  resetDailyQuotaTracker,
  subscribeDailyQuota,
} from '../utils/dailyQuotaTracker';

const AZURE_SPEECH_REGION_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'southeastasia', label: 'Southeast Asia (Singapore)' },
  { id: 'eastasia', label: 'East Asia (Hong Kong)' },
  { id: 'eastus', label: 'East US' },
  { id: 'westus2', label: 'West US 2' },
  { id: 'japaneast', label: 'Japan East' },
  { id: 'koreacentral', label: 'Korea Central' },
  { id: 'westeurope', label: 'West Europe' },
];

export type ApiKeyModalTab = 'single' | 'bulk';

interface ApiKeyManagerModalProps {
  open: boolean;
  initialTab?: ApiKeyModalTab;
  expandGuideOnOpen?: boolean;
  onClose: () => void;
  apiKeyState: ApiKeyState;
  hasSystemEnvKey: boolean;
  isPaidByokRequired?: boolean;
  guideVideoUrl?: string | null;
  onUpdateGroqApiKey?: (groqKey: string) => void;
  onUpdateGroqApiKeys?: (groqKeys: string[]) => void;
  onUpdateAzureSpeechConfig?: (apiKey: string, region: string) => void;
  preferGroqLlmOffload?: boolean;
  onTogglePreferGroqLlmOffload?: (enabled: boolean) => void;
  preferPersonalAzureTts?: boolean;
  onTogglePreferPersonalAzureTts?: (enabled: boolean) => void;
  isAdmin?: boolean;
  onAddKey: (label: string, key: string) => void;
  onBulkAddKeys: (
    added: StoredApiKey[],
    options?: { autoRotateOn429?: boolean; activateFirstIfSystemInactive?: boolean }
  ) => void;
  onSelectActiveKey: (keyId: string) => void;
  onDeleteKey: (keyId: string) => void;
  onDeleteKeys?: (keyIds: string[]) => void;
  onRenameKey?: (keyId: string, nextLabel: string) => void;
  onMoveKey?: (keyId: string, direction: 'up' | 'down') => void;
  onToggleAutoRotate: (enabled: boolean) => void;
  onUpdateKeyStatus: (
    keyId: string,
    status: KeyPoolStatus,
    options?: { cooldownUntil?: number; lastError?: string; clearModelCooldowns?: boolean }
  ) => void;
  onResetAllStatuses: () => void;
  syncState?: AccountSyncState;
  authMode?: AuthBackendMode;
  freeAiStatus?: Partial<FreeAiProviderAvailability>;
  geminiBudgetStatus?: GeminiBudgetStatus;
  azureFallbackConsent?: boolean;
  onAzureFallbackConsent?: (enabled:boolean)=>void;
  onNotify: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

const COMPACT_STATE_STYLES: Record<
  KeyEffectiveVisualState,
  {
    rowClass: string;
    dotClass: string;
    badgeClass: string;
    badgeLabel: string;
  }
> = {
  active: {
    rowClass:
      'bg-cyan-500/8 dark:bg-cyan-500/10 border-cyan-500/45 dark:border-[#22D3EE]/45',
    dotClass: 'bg-cyan-500 dark:bg-[#22D3EE]',
    badgeClass:
      'bg-cyan-500/15 text-cyan-800 dark:text-[#22D3EE] border border-cyan-500/35',
    badgeLabel: 'Đang dùng',
  },
  ready: {
    rowClass:
      'bg-white dark:bg-[#0D1629]/80 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20',
    dotClass: 'bg-emerald-500',
    badgeClass:
      'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30',
    badgeLabel: 'Sẵn sàng',
  },
  cooldown: {
    rowClass:
      'bg-rose-500/5 border-rose-500/40 dark:bg-rose-500/8 dark:border-rose-500/40',
    dotClass: 'bg-rose-500',
    badgeClass:
      'bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/35',
    badgeLabel: 'Lỗi 429',
  },
  invalid: {
    rowClass:
      'bg-rose-500/5 border-rose-500/40 dark:bg-rose-500/8 dark:border-rose-500/40',
    dotClass: 'bg-rose-500',
    badgeClass:
      'bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/35',
    badgeLabel: 'Key lỗi',
  },
};

export const ApiKeyManagerModal: React.FC<ApiKeyManagerModalProps> = ({
  open,
  initialTab = 'single',
  expandGuideOnOpen = false,
  onClose,
  apiKeyState,
  hasSystemEnvKey,
  isPaidByokRequired = false,
  guideVideoUrl = null,
  onUpdateGroqApiKey,
  onUpdateGroqApiKeys,
  onUpdateAzureSpeechConfig,
  preferGroqLlmOffload: preferGroqLlmProp,
  onTogglePreferGroqLlmOffload,
  preferPersonalAzureTts: preferPersonalAzureTtsProp,
  onTogglePreferPersonalAzureTts,
  isAdmin = false,
  onAddKey,
  onBulkAddKeys,
  onSelectActiveKey,
  onDeleteKey,
  onDeleteKeys,
  onRenameKey,
  onMoveKey,
  onToggleAutoRotate,
  onUpdateKeyStatus,
  onResetAllStatuses,
  syncState = 'synced',
  authMode = 'local',
  freeAiStatus = {},
  geminiBudgetStatus,
  azureFallbackConsent = false,
  onAzureFallbackConsent,
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<ApiKeyModalTab>(initialTab);
  const [labelInput, setLabelInput] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [showKeyInput, setShowKeyInput] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  // Personal Groq API Key Pool state (up to MAX_GROQ_POOL_KEYS keys encrypted in Vault)
  // Input box stays visible in plain text while pasting/filling and clears/hides immediately on Save.
  const activeGroqKeys = useMemo(() => getOrderedGroqApiKeys(apiKeyState), [apiKeyState]);
  const [groqInput, setGroqInput] = useState<string>('');
  const [isGroqListOpen, setIsGroqListOpen] = useState(false);
  const [revealedGroqKeys, setRevealedGroqKeys] = useState<Set<string>>(() => new Set());
  const [groqError, setGroqError] = useState<string | null>(null);
  const [isTestingGroq, setIsTestingGroq] = useState(false);
  const [testingSingleGroqKey, setTestingSingleGroqKey] = useState<string | null>(null);
  const [groqTestFeedback, setGroqTestFeedback] = useState<{ ok: boolean; text: string } | null>(
    null
  );

  // Personal Azure Speech F0 BYOK state (optional advanced card, collapsed by default unless configured)
  const hasPersonalAzureSpeech = Boolean(
    apiKeyState.azureSpeechKey && apiKeyState.azureSpeechRegion
  );
  const [isAzurePanelOpen, setIsAzurePanelOpen] = useState<boolean>(() =>
    Boolean(apiKeyState.azureSpeechKey && apiKeyState.azureSpeechRegion)
  );
  const [azureSpeechKeyInput, setAzureSpeechKeyInput] = useState<string>(
    () => apiKeyState.azureSpeechKey ?? ''
  );
  const [azureSpeechRegionInput, setAzureSpeechRegionInput] = useState<string>(
    () => apiKeyState.azureSpeechRegion || 'southeastasia'
  );
  const [showAzureSpeechKey, setShowAzureSpeechKey] = useState<boolean>(
    () => !apiKeyState.azureSpeechKey
  );
  const [azureSpeechError, setAzureSpeechError] = useState<string | null>(null);
  const [isTestingAzureSpeech, setIsTestingAzureSpeech] = useState(false);
  const [azureSpeechTestFeedback, setAzureSpeechTestFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  // Bulk import state
  const [bulkInput, setBulkInput] = useState('');
  const [bulkFeedback, setBulkFeedback] = useState<string | null>(null);

  const safeGuideVideoUrl = useMemo(() => {
    const trimmed = typeof guideVideoUrl === 'string' ? guideVideoUrl.trim() : '';
    return trimmed && /^https?:\/\//i.test(trimmed) && trimmed.length <= 500 ? trimmed : null;
  }, [guideVideoUrl]);

  // Filter Pills & Instant Search
  const [statusFilter, setStatusFilter] = useState<ApiKeyStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [confirmDeleteErrors, setConfirmDeleteErrors] = useState(false);

  // Collapsible Add Panel & 60s Guide (auto-open when 0 keys or explicitly requested)
  const [isAddPanelOpen, setIsAddPanelOpen] = useState<boolean>(
    () => apiKeyState.keys.length === 0 || initialTab === 'bulk'
  );
  const [isGuideExpanded, setIsGuideExpanded] = useState<boolean>(
    () => apiKeyState.keys.length === 0 || expandGuideOnOpen
  );

  // Inline rename state
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');

  // Testing & ticking clock for live cooldown countdowns
  const [testingKeyId, setTestingKeyId] = useState<string | null>(null);
  const [strictManagedLock, setStrictManagedLock] = useState<boolean>(() =>
    getStrictManagedProjectLock()
  );
  const [isBatchTesting, setIsBatchTesting] = useState(false);
  const [batchTestModeLabel, setBatchTestModeLabel] = useState<'all' | 'errors'>('all');
  const [lastBatch429Count, setLastBatch429Count] = useState(0);
  const [batchProgress, setBatchProgress] = useState<{
    completed: number;
    total: number;
    ready: number;
    cooldown: number;
    invalid: number;
    skipped: number;
  } | null>(null);
  const batchAbortRef = useRef<AbortController | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [quotaVersion, setQuotaVersion] = useState<number>(0);
  const [dailyQuotaVersion, setDailyQuotaVersion] = useState<number>(0);
  const [preferGroqLlm, setPreferGroqLlmState] = useState<boolean>(
    () => preferGroqLlmProp ?? getPreferGroqLlmOffload()
  );
  const [preferPersonalAzureTts, setPreferPersonalAzureTtsState] = useState<boolean>(
    () => preferPersonalAzureTtsProp ?? getPreferPersonalAzureTts()
  );
  const [azureQuotaStatus, setAzureQuotaStatus] = useState<FreeAiQuotaStatus | null>(null);
  const [isLoadingAzureQuota, setIsLoadingAzureQuota] = useState(false);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);
  const wasOpenRef = useRef(false);

  const handleTogglePreferGroqLlm = (enabled: boolean) => {
    if (onTogglePreferGroqLlmOffload) {
      onTogglePreferGroqLlmOffload(enabled);
    } else {
      setPreferGroqLlmOffload(enabled);
    }
    setPreferGroqLlmState(enabled);
    onNotify(
      'info',
      enabled
        ? 'Đã bật ưu tiên Groq LLM giảm tải dịch & phân vai khỏi Gemini'
        : 'Đã tắt ưu tiên Groq LLM (vẫn tự động cứu hộ khi Gemini 429)',
      enabled
        ? 'Dịch kịch bản, tự phân vai và dịch transcript đã tách vai sẽ chạy qua Groq miễn phí trước để tiết kiệm RPD Gemini.'
        : 'Hệ thống chạy Gemini trước; khi chạm 429/quá tải sẽ tự động chuyển sang Groq LLM.'
    );
  };

  const handleTogglePreferPersonalAzure = (enabled: boolean) => {
    if (onTogglePreferPersonalAzureTts) {
      onTogglePreferPersonalAzureTts(enabled);
    } else {
      setPreferPersonalAzureTts(enabled);
    }
    setPreferPersonalAzureTtsState(enabled);
    onNotify(
      'info',
      enabled
        ? 'Đã bật ưu tiên Azure Speech F0 cá nhân cho TTS tiếng Khmer'
        : 'Đã tắt ưu tiên Azure Speech F0 cá nhân (vẫn tự động cứu hộ khi Gemini TTS 429)',
      enabled
        ? 'Tạo giọng đọc Khmer sẽ ưu tiên dùng Azure Speech F0 cá nhân (0 lượt Gemini TTS RPD).'
        : 'Hệ thống chạy Gemini TTS trước; khi chạm 429/quá tải sẽ tự động cứu hộ bằng Azure Speech cá nhân.'
    );
  };

  const handleRefreshAzureQuotaStatus = async () => {
    if (!freeAiStatus.azureTranslate && !freeAiStatus.azureSpeech) return;
    setIsLoadingAzureQuota(true);
    try {
      const status = await fetchFreeAiQuotaStatus();
      setAzureQuotaStatus(status);
    } finally {
      setIsLoadingAzureQuota(false);
    }
  };

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      setActiveTab(initialTab);
      setNowMs(Date.now());
      setPreferGroqLlmState(preferGroqLlmProp ?? getPreferGroqLlmOffload());
      setPreferPersonalAzureTtsState(preferPersonalAzureTtsProp ?? getPreferPersonalAzureTts());
      setFormError(null);
      setBulkFeedback(null);
      setGroqError(null);
      setGroqTestFeedback(null);
      setGroqInput('');
      setRevealedGroqKeys(new Set());
      setIsGroqListOpen(false);
      setShowKeyInput(true);
      setAzureSpeechError(null);
      setAzureSpeechTestFeedback(null);
      setAzureSpeechKeyInput(apiKeyState.azureSpeechKey ?? '');
      setAzureSpeechRegionInput(apiKeyState.azureSpeechRegion || 'southeastasia');
      setShowAzureSpeechKey(!apiKeyState.azureSpeechKey);
      setIsAzurePanelOpen(Boolean(apiKeyState.azureSpeechKey && apiKeyState.azureSpeechRegion));
      setStatusFilter('all');
      setSearchQuery('');
      setConfirmDeleteErrors(false);
      setIsGuideExpanded(apiKeyState.keys.length === 0 || expandGuideOnOpen);
      setIsAddPanelOpen(
        apiKeyState.keys.length === 0 || initialTab === 'bulk' || expandGuideOnOpen
      );
      if (freeAiStatus.azureTranslate || freeAiStatus.azureSpeech) {
        void handleRefreshAzureQuotaStatus();
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      batchAbortRef.current?.abort();
      batchAbortRef.current = null;
      setIsBatchTesting(false);
      setConfirmDeleteErrors(false);
      setRevealedGroqKeys(new Set());
    }
  }, [
    open,
    initialTab,
    expandGuideOnOpen,
    apiKeyState,
    preferGroqLlmProp,
    preferPersonalAzureTtsProp,
    freeAiStatus.azureTranslate,
    freeAiStatus.azureSpeech,
  ]);

  useEffect(() => {
    if (open) {
      setAzureSpeechKeyInput(apiKeyState.azureSpeechKey ?? '');
      setAzureSpeechRegionInput(apiKeyState.azureSpeechRegion || 'southeastasia');
    }
  }, [open, apiKeyState.azureSpeechKey, apiKeyState.azureSpeechRegion]);

  useEffect(() => {
    return () => {
      batchAbortRef.current?.abort();
      batchAbortRef.current = null;
    };
  }, []);

  // Subscribe to per-(Key + Model) quota changes + daily app quota telemetry + tick every second while open
  useEffect(() => {
    if (!open) return;
    const unsubscribe = subscribeKeyModelQuotas(() => {
      setQuotaVersion((v) => v + 1);
      setNowMs(Date.now());
    });
    const unsubscribeDaily = subscribeDailyQuota(() => {
      setDailyQuotaVersion((v) => v + 1);
      setNowMs(Date.now());
    });
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      unsubscribe();
      unsubscribeDaily();
      window.clearInterval(timer);
    };
  }, [open]);

  const dailyQuotaSnapshot = useMemo(
    () => getDailyQuotaSnapshot(nowMs),
    [nowMs, dailyQuotaVersion]
  );

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (confirmDeleteErrors) {
          setConfirmDeleteErrors(false);
          return;
        }
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose, confirmDeleteErrors]);

  const vaultCounts = useMemo(
    () => {
      const counts=summarizeApiKeyVaultCounts(apiKeyState,hasSystemEnvKey,nowMs);
      const blockedReady=apiKeyState.keys.filter(k=>isKeyProjectQuotaBlocked(k.id)&&resolvePoolStatus(k.status,k.cooldownUntil,nowMs)==='ready').length;
      return {...counts,readyCount:Math.max(0,counts.readyCount-blockedReady),errorCount:counts.errorCount+blockedReady};
    },
    [apiKeyState, hasSystemEnvKey, nowMs, quotaVersion]
  );

  const capacityEstimate = useMemo(
    () => estimateKeyPoolDailyCapacity(vaultCounts.readyCount),
    [vaultCounts.readyCount]
  );

  const filteredCustomKeys = useMemo(
    () =>
      filterCustomApiKeys(apiKeyState.keys.map(k=>isKeyProjectQuotaBlocked(k.id)?{...k,status:'invalid' as const}:k), {
        statusFilter,
        searchQuery,
        nowMs,
      }),
    [apiKeyState.keys, statusFilter, searchQuery, nowMs, quotaVersion]
  );

  const showSystemRow = useMemo(
    () =>
      shouldShowSystemKeyInFilter({
        hasSystemEnvKey,
        systemKeyMeta: apiKeyState.systemKeyMeta,
        statusFilter,
        searchQuery,
        nowMs,
      }),
    [hasSystemEnvKey, apiKeyState.systemKeyMeta, statusFilter, searchQuery, nowMs]
  );

  const {
    invalidKeyIds: invalidCustomKeyIds,
    cooldownKeyIds: cooldownCustomKeyIds,
  } = useMemo(
    () => partitionProblemCustomKeyIds(apiKeyState.keys, nowMs),
    [apiKeyState.keys, nowMs]
  );

  const includeSystemInBulkTest =
    hasSystemEnvKey && apiKeyState.keys.length === 0 && Boolean(isAdmin);
  const testableKeyCount = apiKeyState.keys.length + (includeSystemInBulkTest ? 1 : 0);
  const showSharedQuotaWarning = lastBatch429Count >= 1;

  const hasAnyPerModelCooldown = useMemo(() => {
    void quotaVersion;
    const allIds: Array<{ id: string; status: KeyPoolStatus; cooldownUntil?: number }> = [
      ...(hasSystemEnvKey
        ? [
            {
              id: SYSTEM_KEY_ID,
              status: apiKeyState.systemKeyMeta?.status ?? 'ready',
              cooldownUntil: apiKeyState.systemKeyMeta?.cooldownUntil,
            },
          ]
        : []),
      ...apiKeyState.keys.map((k) => ({
        id: k.id,
        status: k.status,
        cooldownUntil: k.cooldownUntil,
      })),
    ];
    return allIds.some((item) => {
      const pro = getKeyTierBadgeStatus(item.id, 'pro', item.status, item.cooldownUntil, nowMs);
      const flash = getKeyTierBadgeStatus(item.id, 'flash', item.status, item.cooldownUntil, nowMs);
      return pro.state !== 'ready' || flash.state !== 'ready';
    });
  }, [apiKeyState, hasSystemEnvKey, nowMs, quotaVersion]);

  const bulkNonEmptyLineCount = useMemo(
    () =>
      bulkInput
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean).length,
    [bulkInput]
  );

  if (!open) return null;

  const visibleRowCount = filteredCustomKeys.length + (showSystemRow ? 1 : 0);
  const totalPoolRows = vaultCounts.totalCount;
  const footerVisibleCount = hasSystemEnvKey
    ? visibleRowCount
    : filteredCustomKeys.length;

  const toggleStatusFilter = (target: ApiKeyStatusFilter) => {
    setConfirmDeleteErrors(false);
    setStatusFilter((prev) => (prev === target ? 'all' : target));
  };

  const handleSingleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedKey = keyInput.trim();
    const trimmedLabel = labelInput.trim();

    if (!trimmedKey) {
      setFormError('Vui lòng nhập Gemini API Key.');
      return;
    }
    if (trimmedKey.length < 16 || /\s/.test(trimmedKey)) {
      setFormError('API Key không đúng định dạng (quá ngắn hoặc chứa khoảng trắng).');
      return;
    }
    if (apiKeyState.keys.some((k) => k.key === trimmedKey)) {
      setFormError('API Key này đã có trong kho danh sách.');
      return;
    }

    onAddKey(
      trimmedLabel || `Key #${apiKeyState.keys.length + 1}`,
      trimmedKey
    );
    setLabelInput('');
    setKeyInput('');
    setShowKeyInput(true);
  };

  const handleBulkSave = () => {
    setBulkFeedback(null);
    if (!bulkInput.trim()) {
      setBulkFeedback('Vui lòng dán ít nhất 1 Gemini API Key vào ô phía trên.');
      return;
    }

    const result = parseBulkApiKeys(bulkInput, apiKeyState.keys);
    if (result.added.length === 0) {
      const parts: string[] = [];
      if (result.duplicateCount > 0) {
        parts.push(`${result.duplicateCount} key bị trùng`);
      }
      if (result.invalidLineCount > 0) {
        parts.push(`${result.invalidLineCount} dòng không hợp lệ`);
      }
      setBulkFeedback(
        parts.length > 0
          ? `Không có key mới nào được thêm (${parts.join(', ')}).`
          : 'Không tìm thấy API Key hợp lệ nào.'
      );
      return;
    }

    onBulkAddKeys(result.added, {
      activateFirstIfSystemInactive: !hasSystemEnvKey,
    });
    setBulkInput('');

    const extras: string[] = [];
    if (result.duplicateCount > 0) {
      extras.push(`đã bỏ qua ${result.duplicateCount} key trùng`);
    }
    if (result.invalidLineCount > 0) {
      extras.push(`${result.invalidLineCount} dòng không hợp lệ`);
    }
    const detail =
      extras.length > 0
        ? `Đã lưu vĩnh viễn vào trình duyệt (${extras.join(', ')}).`
        : 'Toàn bộ danh sách đã được lưu vào trình duyệt để tự động xoay vòng.';

    onNotify('success', `Đã thêm ${result.added.length} API Key vào kho`, detail);
  };

  const handleExportBackup = () => {
    if (apiKeyState.keys.length === 0) {
      onNotify(
        'warning',
        'Chưa có Key cá nhân nào để sao lưu',
        'Key mặc định của hệ thống nằm trên máy chủ và không cần sao lưu.'
      );
      return;
    }

    const jsonStr = buildApiKeysBackupJson(apiKeyState);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const d = new Date();
    const dateStamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(
      2,
      '0'
    )}${String(d.getDate()).padStart(2, '0')}`;

    const a = document.createElement('a');
    a.href = url;
    a.download = `khmer-studio-api-keys-${dateStamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    onNotify(
      'success',
      `Đã xuất file sao lưu (${apiKeyState.keys.length} Key)`,
      'Hãy bảo quản file .json cẩn thận và không chia sẻ công khai.'
    );
  };

  const processRestoreFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = parseApiKeysBackupJson(text, apiKeyState.keys);
      if (!parsed.ok) {
        onNotify('error', 'Không thể khôi phục file JSON', parsed.error);
        return;
      }

      const restoredGroqList = parsed.groqApiKeys ?? (parsed.groqApiKey ? [parsed.groqApiKey] : []);
      const restoredGroq = Boolean(
        restoredGroqList.length > 0 && (onUpdateGroqApiKeys || onUpdateGroqApiKey)
      );
      if (restoredGroqList.length > 0) {
        if (onUpdateGroqApiKeys) {
          onUpdateGroqApiKeys(restoredGroqList);
        } else if (onUpdateGroqApiKey) {
          onUpdateGroqApiKey(restoredGroqList[0]);
        }
      }

      const restoredAzure = Boolean(
        parsed.azureSpeechKey && parsed.azureSpeechRegion && onUpdateAzureSpeechConfig
      );
      if (parsed.azureSpeechKey && parsed.azureSpeechRegion && onUpdateAzureSpeechConfig) {
        onUpdateAzureSpeechConfig(parsed.azureSpeechKey, parsed.azureSpeechRegion);
      }

      if (parsed.added.length === 0) {
        if (restoredGroq || restoredAzure) {
          onNotify(
            'success',
            'Đã khôi phục khóa bổ trợ (Groq / Azure BYOK) từ JSON',
            'Các khóa đã được mã hóa AES-256-GCM và lưu vào Kho tài khoản.'
          );
          return;
        }
        onNotify(
          'info',
          'Không có Key mới cần khôi phục',
          parsed.duplicateCount > 0
            ? `Toàn bộ ${parsed.duplicateCount} key trong file đã tồn tại trong kho.`
            : 'File không chứa API Key hợp lệ nào.'
        );
        return;
      }

      onBulkAddKeys(parsed.added, {
        autoRotateOn429: parsed.autoRotateOn429,
        activateFirstIfSystemInactive: !hasSystemEnvKey,
      });
      const extraLabel = [restoredGroq ? 'Groq' : '', restoredAzure ? 'Azure Speech' : '']
        .filter(Boolean)
        .join(' & ');
      const note =
        parsed.duplicateCount > 0
          ? `Đã lọc bỏ ${parsed.duplicateCount} key trùng lặp.${extraLabel ? ` Đã khôi phục cả ${extraLabel}.` : ''}`
          : extraLabel
            ? `Đã lưu Gemini Key & ${extraLabel} mã hóa vào tài khoản.`
            : 'Đã lưu toàn bộ vào trình duyệt.';
      onNotify('success', `Đã khôi phục ${parsed.added.length} API Key từ JSON`, note);
    } catch {
      onNotify('error', 'Đọc file sao lưu thất bại', 'Vui lòng chọn file .json hợp lệ.');
    }
  };

  const handleSaveGroqKey = (e: React.FormEvent) => {
    e.preventDefault();
    if (!onUpdateGroqApiKeys && !onUpdateGroqApiKey) return;
    const trimmed = groqInput.trim();
    if (!trimmed) {
      setGroqError(
        `Vui lòng dán 1–${MAX_GROQ_POOL_KEYS} Groq API Key (bắt đầu bằng gsk_..., mỗi dòng 1 key) rồi bấm Lưu.`
      );
      return;
    }
    const parsed = parseGroqApiKeysInput(trimmed);
    if (parsed.keys.length === 0) {
      setGroqError(
        'Không tìm thấy Groq API Key hợp lệ (cần bắt đầu bằng gsk_, dài tối thiểu 20 ký tự và không chứa khoảng trắng).'
      );
      return;
    }
    setGroqError(null);
    setGroqTestFeedback(null);

    const existingSet = new Set(activeGroqKeys);
    const merged: string[] = [...activeGroqKeys];
    let addedCount = 0;
    let alreadyInPoolCount = 0;
    let poolOverflowCount = parsed.overflowCount;

    for (const k of parsed.keys) {
      if (existingSet.has(k)) {
        alreadyInPoolCount += 1;
        continue;
      }
      if (merged.length >= MAX_GROQ_POOL_KEYS) {
        poolOverflowCount += 1;
        continue;
      }
      existingSet.add(k);
      merged.push(k);
      addedCount += 1;
    }

    if (onUpdateGroqApiKeys) {
      onUpdateGroqApiKeys(merged);
    } else if (onUpdateGroqApiKey) {
      onUpdateGroqApiKey(merged[0] ?? parsed.keys[0]);
    }

    // Hide raw keys immediately after saving
    setGroqInput('');
    setRevealedGroqKeys(new Set());

    const extraParts: string[] = [];
    if (alreadyInPoolCount > 0) extraParts.push(`${alreadyInPoolCount} key đã có sẵn`);
    if (parsed.duplicateCount > 0) extraParts.push(`${parsed.duplicateCount} key trùng lặp`);
    if (parsed.invalidCount > 0) extraParts.push(`bỏ qua ${parsed.invalidCount} dòng sai định dạng`);
    if (poolOverflowCount > 0) extraParts.push(`giới hạn tối đa ${MAX_GROQ_POOL_KEYS} key`);

    onNotify(
      addedCount > 0 ? 'success' : 'info',
      addedCount > 0
        ? merged.length > 1
          ? `Đã thêm ${addedCount} Groq Key (tổng ${merged.length} key trong Pool)`
          : 'Đã lưu Groq API Key'
        : `Toàn bộ key dán vào đã có sẵn trong Pool (${merged.length} key)`,
      extraParts.length > 0
        ? `Mã hóa AES-256-GCM trong Vault (${extraParts.join(', ')}).`
        : 'Các khóa đã được ẩn an toàn, mã hóa AES-256-GCM và đồng bộ theo tài khoản của bạn.'
    );
  };

  const handleDeleteSingleGroqKey = (targetKey: string) => {
    if (!onUpdateGroqApiKeys && !onUpdateGroqApiKey) return;
    const next = activeGroqKeys.filter((k) => k !== targetKey);
    setRevealedGroqKeys((prev) => {
      if (!prev.has(targetKey)) return prev;
      const copy = new Set(prev);
      copy.delete(targetKey);
      return copy;
    });
    if (onUpdateGroqApiKeys) {
      onUpdateGroqApiKeys(next);
    } else if (onUpdateGroqApiKey) {
      onUpdateGroqApiKey(next[0] ?? '');
    }
    onNotify('info', `Đã xóa 1 Groq Key (còn ${next.length} key trong Pool)`);
  };

  const handleToggleRevealGroqKey = (targetKey: string) => {
    setRevealedGroqKeys((prev) => {
      const next = new Set(prev);
      if (next.has(targetKey)) next.delete(targetKey);
      else next.add(targetKey);
      return next;
    });
  };

  const handleToggleRevealAllGroqKeys = () => {
    setRevealedGroqKeys((prev) =>
      prev.size >= activeGroqKeys.length ? new Set() : new Set(activeGroqKeys)
    );
  };

  const handleTestSingleGroqKey = async (targetKey: string, index: number) => {
    setGroqError(null);
    setTestingSingleGroqKey(targetKey);
    try {
      const res = await testGroqApiKey(targetKey);
      if (res.ok) {
        const msg = `Groq #${index + 1} (${maskApiKey(targetKey)}): ${res.message || 'Hoạt động tốt (0 token).'}`;
        setGroqTestFeedback({ ok: true, text: msg });
        onNotify('success', `Groq #${index + 1} hoạt động tốt`, msg);
      } else {
        const msg = `Groq #${index + 1} (${maskApiKey(targetKey)}): ${res.error || 'Key không hợp lệ.'}`;
        setGroqTestFeedback({ ok: false, text: msg });
        onNotify('error', `Groq #${index + 1} gặp lỗi`, msg);
      }
    } finally {
      setTestingSingleGroqKey(null);
    }
  };

  const handleTestGroqKey = async () => {
    const parsed = parseGroqApiKeysInput(groqInput);
    const candidateKeys = parsed.keys.length > 0 ? parsed.keys : activeGroqKeys;
    if (candidateKeys.length === 0) {
      setGroqError('Vui lòng nhập ít nhất 1 Groq Key (gsk_...) trước khi kiểm tra.');
      return;
    }
    setGroqError(null);
    setIsTestingGroq(true);
    setGroqTestFeedback(null);
    try {
      const results = await runConcurrentKeyTests(
        candidateKeys,
        async (key) => testGroqApiKey(key),
        { concurrency: 4, delayBetweenStartsMs: 80 }
      );
      let okCount = 0;
      let lastMessage = '';
      let firstError = '';
      for (const res of results) {
        if (res.ok) {
          okCount += 1;
          lastMessage = res.message || 'Groq Key hoạt động tốt.';
        } else if (!firstError) {
          firstError = res.error || 'Groq Key không hợp lệ.';
        }
      }
      if (okCount === candidateKeys.length) {
        const msg =
          candidateKeys.length > 1
            ? `Cả ${okCount}/${candidateKeys.length} Groq Key đều hoạt động tốt (0 token tiêu thụ).`
            : lastMessage;
        setGroqTestFeedback({ ok: true, text: msg });
        onNotify('success', 'Kiểm tra Groq Key thành công', msg);
      } else if (okCount > 0) {
        const msg = `${okCount}/${candidateKeys.length} Groq Key hoạt động · có key lỗi: ${firstError}`;
        setGroqTestFeedback({ ok: false, text: msg });
        onNotify('warning', 'Một số Groq Key gặp lỗi', msg);
      } else {
        setGroqTestFeedback({ ok: false, text: firstError });
        onNotify('error', 'Groq Key không hoạt động', firstError);
      }
    } finally {
      setIsTestingGroq(false);
    }
  };

  const handleClearGroqKey = () => {
    if (!onUpdateGroqApiKeys && !onUpdateGroqApiKey) return;
    setGroqInput('');
    setRevealedGroqKeys(new Set());
    setIsGroqListOpen(false);
    setGroqError(null);
    setGroqTestFeedback(null);
    if (onUpdateGroqApiKeys) {
      onUpdateGroqApiKeys([]);
    } else if (onUpdateGroqApiKey) {
      onUpdateGroqApiKey('');
    }
    onNotify('info', 'Đã xóa toàn bộ Groq API Key khỏi Kho tài khoản');
  };

  const handleSaveAzureSpeech = (e: React.FormEvent) => {
    e.preventDefault();
    if (!onUpdateAzureSpeechConfig) return;
    const cleanKey = azureSpeechKeyInput.trim();
    const cleanRegion = azureSpeechRegionInput.trim().toLowerCase();
    if (!cleanKey) {
      setAzureSpeechError('Vui lòng nhập Azure Speech Subscription Key hoặc bấm nút Xóa.');
      return;
    }
    if (!isValidAzureSpeechKeyFormat(cleanKey)) {
      setAzureSpeechError('Azure Speech Key chưa hợp lệ (tối thiểu 16 ký tự, không chứa khoảng trắng).');
      return;
    }
    if (!isValidAzureSpeechRegion(cleanRegion)) {
      setAzureSpeechError('Region chưa hợp lệ (chỉ gồm chữ thường/số, ví dụ: southeastasia, eastus).');
      return;
    }
    setAzureSpeechError(null);
    setAzureSpeechTestFeedback(null);
    setShowAzureSpeechKey(false);
    onUpdateAzureSpeechConfig(cleanKey, cleanRegion);
    onNotify(
      'success',
      `Đã lưu Azure Speech F0 cá nhân (${cleanRegion})`,
      'Khóa đã được ẩn an toàn và mã hóa AES-256-GCM trong Vault.'
    );
  };

  const handleTestAzureSpeech = async () => {
    const cleanKey = azureSpeechKeyInput.trim() || apiKeyState.azureSpeechKey || '';
    const cleanRegion =
      azureSpeechRegionInput.trim().toLowerCase() || apiKeyState.azureSpeechRegion || 'southeastasia';
    if (!cleanKey) {
      setAzureSpeechError('Vui lòng nhập Azure Speech Key trước khi kiểm tra.');
      return;
    }
    setAzureSpeechError(null);
    setAzureSpeechTestFeedback(null);
    setIsTestingAzureSpeech(true);
    try {
      const { testPersonalAzureSpeechKey } = await import('../services/azureSpeechClient');
      const res = await testPersonalAzureSpeechKey({ apiKey: cleanKey, region: cleanRegion });
      if (res.ok) {
        const msg = res.message || `Kết nối Azure Speech (${cleanRegion}) thành công.`;
        setAzureSpeechTestFeedback({ ok: true, text: msg });
        onNotify('success', 'Kiểm tra Azure Speech thành công', msg);
      } else {
        const msg = res.error || 'Không thể kết nối Azure Speech.';
        setAzureSpeechTestFeedback({ ok: false, text: msg });
        onNotify('error', 'Kiểm tra Azure Speech thất bại', msg);
      }
    } finally {
      setIsTestingAzureSpeech(false);
    }
  };

  const handleClearAzureSpeech = () => {
    if (!onUpdateAzureSpeechConfig) return;
    setAzureSpeechKeyInput('');
    setShowAzureSpeechKey(true);
    setAzureSpeechError(null);
    setAzureSpeechTestFeedback(null);
    onUpdateAzureSpeechConfig('', '');
    onNotify('info', 'Đã xóa Azure Speech F0 cá nhân khỏi Kho tài khoản');
  };

  const handleRestoreFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.currentTarget;
    const file = inputEl.files?.[0] ?? null;
    inputEl.blur();
    inputEl.value = '';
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
        void processRestoreFile(file);
      }, 60);
    });
  };

  const lastGenerationProbeRef = useRef(new Map<string, number>());
  const handleTestKey = async (
    keyId: string,
    rawKey: string | null,
    displayName: string
  ) => {
    const existing = keyId === SYSTEM_KEY_ID ? apiKeyState.systemKeyMeta : apiKeyState.keys.find((k) => k.id === keyId);
    if (existing?.status === 'cooldown' && existing.cooldownUntil && existing.cooldownUntil > Date.now()) {
      onNotify('info', 'Key đang trong thời gian chờ hạn mức', 'Đợi hết thời gian chờ để không tăng lỗi 429.');
      return;
    }
    if (rawKey) {
      const last = lastGenerationProbeRef.current.get(keyId);
      if (last !== undefined && Date.now() - last < 65_000) {
        onNotify('info', 'Đã kiểm tra quota gần đây', 'Chờ ít nhất 65 giây trước khi kiểm tra lại.');
        return;
      }
      lastGenerationProbeRef.current.set(keyId, Date.now());
    }
    setTestingKeyId(keyId);
    try {
      if (keyId === SYSTEM_KEY_ID && !isAdmin) {
        const trialStatus = await fetchZeroConfigStatus();
        if (trialStatus && trialStatus.enabled && trialStatus.poolKeyCount > 0) {
          clearKeyModelQuotasForKey(SYSTEM_KEY_ID);
          onUpdateKeyStatus(SYSTEM_KEY_ID, 'ready');
          onNotify(
            'success',
            'Kho API dùng thử hệ thống sẵn sàng',
            `${trialStatus.poolKeyCount} Key trên máy chủ · Hạn mức hôm nay: ${trialStatus.dailyUsed}/${trialStatus.dailyLimit} video.`
          );
        } else if (trialStatus) {
          onNotify(
            'warning',
            'Kho API dùng thử hệ thống tạm chưa sẵn sàng',
            'Bạn có thể thêm Gemini API Key cá nhân miễn phí (60 giây) để chạy ngay.'
          );
        } else {
          onNotify(
            'error',
            'Không thể kiểm tra Kho API dùng thử hệ thống',
            'Vui lòng thử lại sau ít giây hoặc thêm Gemini API Key cá nhân.'
          );
        }
        return;
      }

      if (rawKey && isKeyProjectQuotaBlocked(keyId)) {
        onNotify('warning','Project đang bị cách ly',PROJECT_QUOTA_BLOCK_REASON);
        return;
      }
      const probeModel = rawKey ? ANALYSIS_SECONDARY_FLASH_MODEL : undefined;
      const res = await testGeminiApiKey(rawKey, undefined, probeModel);
      if (res.ok) {
        if (probeModel) {
          markKeyModelReady(keyId, probeModel);
          rememberVerifiedTranslationModel(keyId, probeModel);
        }
        onUpdateKeyStatus(keyId, 'ready');
        onNotify('success', probeModel ? `${displayName}: quota dịch đã được kiểm tra` : `${displayName}: kết nối hợp lệ`, res.message);
      } else if (res.code === 'KEY_CHECK_RATE_LIMITED') {
        onNotify(
          'warning',
          'Đang kiểm tra API Key quá nhanh',
          res.error || 'Vui lòng chờ vài giây rồi thử lại — trạng thái Key được giữ nguyên.'
        );
      } else if (res.isRateLimit) {
        const waitSec = classifyCooldownSeconds(`${res.error ?? ''} ${res.detail ?? ''} ${res.rawError ?? ''}`, res.retryAfterSec);
        if (isProjectWideZeroQuotaError({isRateLimit:true,message:res.error,detail:res.detail,rawError:res.rawError})) {
          markKeyProjectQuotaBlocked(keyId);
          if(rawKey&&isAdmin&&freeAiStatus.geminiOpsEnabled)await setManagedGeminiProjectBlock(rawKey,true).catch(()=>undefined);
          onNotify('warning',`${displayName}: quota toàn project = 0`,PROJECT_QUOTA_BLOCK_REASON);
          return;
        }
        const zeroQuota = isZeroQuotaFreeTierModelError({ isRateLimit: true, message: res.error, detail: res.detail, rawError: res.rawError });
        if (probeModel) {
          const reason = res.rawError || res.detail || res.error;
          if (zeroQuota) markKeyModelUnavailable(keyId, probeModel, Date.now(), reason);
          else markKeyModelCooldown(keyId, probeModel, waitSec, Date.now(), reason);
        }
        onNotify('warning', zeroQuota ? `${displayName}: project/model có quota = 0` : `${displayName}: bị giới hạn yêu cầu (429)`,
          zeroQuota ? 'Kiểm tra hạn mức đúng project/model và vùng. Không phải hết lượt ngày.' : 'Không kết luận các model khác hết quota. Kiểm tra RPM, TPM và RPD.');
      } else if (res.isInvalidKey && (!probeModel || /API_KEY_INVALID|API key not valid|API_KEY_REVOKED|UNAUTHENTICATED/i.test(`${res.error} ${res.detail} ${res.rawError}`))) {
        onUpdateKeyStatus(keyId, 'invalid', {
          lastError: res.error || 'Key không hợp lệ (400/403)',
        });
        onNotify(
          'error',
          `${displayName} bị lỗi (400/403)`,
          'Key đã được đánh dấu lỗi và tự động bỏ qua khi xoay vòng.'
        );
      } else {
        onNotify('error', `Kiểm tra ${displayName} thất bại`, res.detail || res.error);
      }
    } catch (err) {
      onNotify(
        'error',
        `Kiểm tra ${displayName} thất bại`,
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setTestingKeyId(null);
    }
  };

  const runBatchTestForTargets = async (
    targets: Array<{ id: string; rawKey: string | null; label: string }>,
    mode: 'all' | 'errors'
  ) => {
    if (targets.length === 0) {
      onNotify(
        'warning',
        mode === 'errors' ? 'Không có Key lỗi cần kiểm tra lại' : 'Chưa có API Key để kiểm tra',
        mode === 'errors'
          ? 'Tất cả Key trong kho đều đang sẵn sàng.'
          : 'Hãy thêm ít nhất 1 Gemini API Key cá nhân trước khi chạy kiểm tra hàng loạt.'
      );
      return;
    }

    batchAbortRef.current?.abort();
    const controller = new AbortController();
    batchAbortRef.current = controller;
    // Metadata-only checks (0 generation tokens). Pace gently (2 workers / 350ms stagger) so
    // testing 70–100 keys avoids burst 429s and never locks healthy keys for hours.
    const effectiveConcurrency = Math.min(2, MAX_CONCURRENT_KEY_TESTS);
    const effectiveDelayMs = 350;
    const orderedTargets = targets;
    let stopProbing = false;

    setBatchTestModeLabel(mode);
    setIsBatchTesting(true);
    let readyCount = 0;
    let cooldownCount = 0;
    let invalidCount = 0;
    let skippedCount = 0;
    let proxyRateLimitSkippedCount = 0;
    setLastBatch429Count(0);
    setBatchProgress({
      completed: 0,
      total: orderedTargets.length,
      ready: 0,
      cooldown: 0,
      invalid: 0,
      skipped: 0,
    });

    try {
      await runConcurrentKeyTests(
        orderedTargets,
        async (target) => {
          if (controller.signal.aborted) {
            return 'aborted' as const;
          }
          if (stopProbing) {
            return 'skipped' as const;
          }
          try {
            const res = await testGeminiApiKey(target.rawKey, controller.signal);
            if (controller.signal.aborted) return 'aborted' as const;
            if (res.ok) {
              if (isKeyProjectQuotaBlocked(target.id)) {
                clearKeyModelQuotasForKey(target.id);
              }
              onUpdateKeyStatus(target.id, 'ready');
              return 'ready' as const;
            }
            if (res.code === 'KEY_CHECK_RATE_LIMITED') {
              // Proxy rate limit on /api/test-key: NEVER mark the real API Key as cooldown; keep its true status untouched
              proxyRateLimitSkippedCount += 1;
              stopProbing = true;
              return 'skipped' as const;
            }
            if (res.isRateLimit) {
              // Individual key hit 429 on metadata check: record short cooldown and CONTINUE testing remaining keys!
              if (
                target.rawKey &&
                isProjectWideZeroQuotaError({
                  isRateLimit: true,
                  message: res.error,
                  detail: res.detail,
                  rawError: res.rawError,
                })
              ) {
                markKeyProjectQuotaBlocked(target.id);
                onUpdateKeyStatus(target.id, 'cooldown', {
                  cooldownUntil: Date.now() + 24 * 60 * 60 * 1000,
                  lastError: PROJECT_QUOTA_BLOCK_REASON,
                });
              } else {
                const waitSec =
                  typeof res.retryAfterSec === 'number' &&
                  Number.isFinite(res.retryAfterSec) &&
                  res.retryAfterSec >= 10 &&
                  res.retryAfterSec <= 120
                    ? Math.round(res.retryAfterSec)
                    : TEST_KEY_429_COOLDOWN_SEC;
                onUpdateKeyStatus(target.id, 'cooldown', {
                  cooldownUntil: Date.now() + waitSec * 1000,
                  lastError: res.error || 'Chạm nhịp kiểm tra 429 (tự mở lại sau 60s)',
                });
              }
              return 'cooldown' as const;
            }
            if (res.isInvalidKey) {
              onUpdateKeyStatus(target.id, 'invalid', {
                lastError: res.error || 'Key không hợp lệ (400/403)',
              });
              return 'invalid' as const;
            }
            // Transient server/network failure (500/503/504/timeout): do NOT falsely mark a valid key as invalid
            return 'skipped' as const;
          } catch {
            if (controller.signal.aborted) return 'aborted' as const;
            // Connection error or aborted proxy request: preserve existing key status untouched
            return 'skipped' as const;
          }
        },
        {
          concurrency: effectiveConcurrency,
          delayBetweenStartsMs: effectiveDelayMs,
          shouldPace: () => !stopProbing,
          signal: controller.signal,
          onItemComplete: (completed, total, outcome) => {
            if (outcome === 'ready') readyCount += 1;
            else if (outcome === 'cooldown') cooldownCount += 1;
            else if (outcome === 'invalid') invalidCount += 1;
            else if (outcome === 'skipped') skippedCount += 1;
            setLastBatch429Count(cooldownCount);
            setBatchProgress({
              completed,
              total,
              ready: readyCount,
              cooldown: cooldownCount,
              invalid: invalidCount,
              skipped: skippedCount,
            });
          },
        }
      );

      if (!controller.signal.aborted) {
        const skippedSuffix = skippedCount > 0 ? ` · Tạm lỗi/Bỏ qua: ${skippedCount}` : '';
        const rateLimitHint =
          proxyRateLimitSkippedCount > 0
            ? ` (${proxyRateLimitSkippedCount} Key tạm bỏ qua do vượt nhịp kiểm tra của máy chủ — giữ nguyên trạng thái gốc)`
            : '';
        onNotify(
          readyCount > 0 ? 'success' : 'warning',
          `Đã kiểm tra xong ${orderedTargets.length} Key`,
          `Xác minh truy cập: ${readyCount} · Đang nghỉ 429: ${cooldownCount} · Key hỏng: ${invalidCount}${skippedSuffix}${rateLimitHint}`
        );
      }
    } finally {
      if (batchAbortRef.current === controller) {
        batchAbortRef.current = null;
      }
      setIsBatchTesting(false);
    }
  };

  const handleTestAllKeys = async () => {
    const targets: Array<{ id: string; rawKey: string | null; label: string }> = [
      ...(includeSystemInBulkTest
        ? [
            {
              id: SYSTEM_KEY_ID,
              rawKey: null,
              label: 'Key mặc định của hệ thống',
            },
          ]
        : []),
      ...apiKeyState.keys.map((k) => ({
        id: k.id,
        rawKey: k.key,
        label: k.label,
      })),
    ];
    await runBatchTestForTargets(targets, 'all');
  };

  const handleRecheckErrorKeys = async () => {
    const targets: Array<{ id: string; rawKey: string | null; label: string }> = [];
    if (
      includeSystemInBulkTest &&
      (vaultCounts.systemStatus === 'cooldown' || vaultCounts.systemStatus === 'invalid')
    ) {
      targets.push({
        id: SYSTEM_KEY_ID,
        rawKey: null,
        label: 'Key mặc định của hệ thống',
      });
    }
    for (const k of apiKeyState.keys) {
      const eff = resolvePoolStatus(k.status, k.cooldownUntil, nowMs);
      if (eff === 'cooldown' || eff === 'invalid' || isKeyProjectQuotaBlocked(k.id)) {
        targets.push({ id: k.id, rawKey: k.key, label: k.label });
      }
    }
    await runBatchTestForTargets(targets, 'errors');
  };

  const handleConfirmDeleteErrorKeys = () => {
    if (invalidCustomKeyIds.length === 0) {
      setConfirmDeleteErrors(false);
      return;
    }
    const count = invalidCustomKeyIds.length;
    if (onDeleteKeys) {
      onDeleteKeys(invalidCustomKeyIds);
    } else {
      for (const id of invalidCustomKeyIds) {
        onDeleteKey(id);
      }
    }
    setConfirmDeleteErrors(false);
    if (statusFilter === 'error' && cooldownCustomKeyIds.length === 0) {
      setStatusFilter('all');
    }
    onNotify(
      'info',
      `Đã xóa ${count} Key hỏng (400/403) khỏi kho`,
      'Đã giữ nguyên toàn bộ Key sẵn sàng và Key đang tạm nghỉ 429.'
    );
  };

  const renderCompactTierIndicator = (
    tierLabel: 'Pro' | 'Flash',
    badge: KeyTierBadgeStatus
  ) => {
    if (badge.state === 'ready') {
      return (
        <span
          title={`${tierLabel}: Sẵn sàng`}
          className="inline-flex items-center gap-1 text-[10px] font-mono text-emerald-700 dark:text-emerald-400 whitespace-nowrap"
        >
          <span>{tierLabel}</span>
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
        </span>
      );
    }
    if (badge.state === 'cooldown') {
      return (
        <span
          title={`${tierLabel}: Đang nghỉ 429 (${formatCountdownMs(badge.remainingMs)})`}
          className="inline-flex items-center gap-0.5 text-[10px] font-mono tabular-nums text-rose-600 dark:text-rose-400 whitespace-nowrap"
        >
          <span>{tierLabel}</span>
          <span aria-hidden="true">×</span>
        </span>
      );
    }
    return (
      <span
        title={`${tierLabel}: Key lỗi (400/403)`}
        className="inline-flex items-center gap-0.5 text-[10px] font-mono text-rose-600 dark:text-rose-400 whitespace-nowrap"
      >
        <span>{tierLabel}</span>
        <span aria-hidden="true">×</span>
      </span>
    );
  };

  const formatLocalResetClock = (epochMs: number): string => {
    try {
      return new Intl.DateTimeFormat('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(epochMs));
    } catch {
      return '';
    }
  };

  const renderCompactRow = (params: {
    id: string;
    label: string;
    hoverTitle: string;
    maskedKey?: string;
    rawKey: string | null;
    poolStatus: KeyPoolStatus;
    cooldownUntil?: number;
    lastError?: string;
    modelCooldowns?: Record<string, number>;
    isSystem?: boolean;
    customIndex?: number;
    customTotal?: number;
  }) => {
    void quotaVersion;
    const isUnconfiguredSystem = Boolean(params.isSystem && !hasSystemEnvKey);
    const isActive = apiKeyState.activeKeyId === params.id && !isUnconfiguredSystem;
    const effectivePoolStatus = resolvePoolStatus(
      params.poolStatus,
      params.cooldownUntil,
      nowMs
    );
    const visualState = getKeyVisualState(
      isActive,
      params.poolStatus,
      params.cooldownUntil,
      nowMs
    );
    const style = COMPACT_STATE_STYLES[visualState];
    const isTesting = testingKeyId === params.id;
    const remainingMs =
      effectivePoolStatus === 'cooldown' && params.cooldownUntil
        ? Math.max(0, params.cooldownUntil - nowMs)
        : 0;
    const isEditing = !params.isSystem && editingKeyId === params.id;

    const proBadge = !isUnconfiguredSystem
      ? getKeyTierBadgeStatus(
          params.id,
          'pro',
          params.poolStatus,
          params.cooldownUntil,
          nowMs
        )
      : null;
    const flashBadge = !isUnconfiguredSystem
      ? getKeyTierBadgeStatus(
          params.id,
          'flash',
          params.poolStatus,
          params.cooldownUntil,
          nowMs
        )
      : null;
    const dailyCooldownSummary =
      !isUnconfiguredSystem && !(params.isSystem && !isAdmin)
        ? getKeyDailyCooldownSummary(params.id, nowMs, params.modelCooldowns)
        : null;
    const dailyResetMs = dailyCooldownSummary?.longestResetUntilMs
      ? Math.max(0, dailyCooldownSummary.longestResetUntilMs - nowMs)
      : 0;
    const dailyResetClock = dailyCooldownSummary?.longestResetUntilMs
      ? formatLocalResetClock(dailyCooldownSummary.longestResetUntilMs)
      : '';
    const wholeKeyResetClock =
      visualState === 'cooldown' && remainingMs >= 300_000 && params.cooldownUntil
        ? formatLocalResetClock(params.cooldownUntil)
        : '';

    const projectBlocked = isKeyProjectQuotaBlocked(params.id);
    const hasErrorDetail =
      !isUnconfiguredSystem &&
      (projectBlocked || visualState === 'invalid' || visualState === 'cooldown');
    const conciseErrorText =
      projectBlocked ? PROJECT_QUOTA_BLOCK_REASON : visualState === 'cooldown'
        ? params.lastError || 'Chạm giới hạn 429 — tự động xoay vòng'
        : visualState === 'invalid'
          ? params.lastError || 'Key không hợp lệ (400/403) — tự động bỏ qua'
          : null;

    const rowClass = isUnconfiguredSystem
      ? 'bg-slate-50/90 dark:bg-slate-900/50 border-slate-200 dark:border-white/10'
      : style.rowClass;

    const dotClass = isUnconfiguredSystem
      ? 'bg-slate-400 dark:bg-slate-500'
      : style.dotClass;

    return (
      <div
        key={params.id}
        data-testid={params.isSystem ? 'api-key-row-system' : `api-key-row-${params.id}`}
        title={params.hoverTitle}
        className={`rounded-xl border px-3 py-2 transition-colors ${rowClass}`}
      >
        <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2">
          {/* Left: Status dot + Label + Masked Key + Concise Status Badge */}
          <div className="min-w-0 flex-1 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`}
              aria-hidden="true"
            />

            {isEditing ? (
              <div className="flex items-center gap-1 min-w-0">
                <input
                  type="text"
                  value={editingLabel}
                  onChange={(e) => setEditingLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && editingLabel.trim()) {
                      onRenameKey?.(params.id, editingLabel.trim());
                      setEditingKeyId(null);
                    } else if (e.key === 'Escape') {
                      setEditingKeyId(null);
                    }
                  }}
                  autoFocus
                  aria-label="Đổi tên gợi nhớ cho API Key"
                  className="w-36 sm:w-44 rounded-md bg-white dark:bg-slate-950 border border-cyan-500 px-2 py-0.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (editingLabel.trim()) {
                      onRenameKey?.(params.id, editingLabel.trim());
                    }
                    setEditingKeyId(null);
                  }}
                  aria-label="Lưu tên Key"
                  className="p-1 rounded bg-cyan-500 hover:bg-cyan-400 text-slate-950"
                >
                  <Check className="w-3 h-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setEditingKeyId(null)}
                  aria-label="Hủy đổi tên Key"
                  className="p-1 rounded bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            ) : (
              <span className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate max-w-[165px]">
                {params.label}
              </span>
            )}

            {params.maskedKey ? (
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800/80 px-1.5 py-0.5 rounded shrink-0">
                {params.maskedKey}
              </span>
            ) : null}

            {isUnconfiguredSystem ? (
              <span
                data-testid="system-key-unconfigured-badge"
                className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-md bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-300 dark:border-slate-700 whitespace-nowrap shrink-0"
              >
                Chưa cấu hình
              </span>
            ) : (
              <span
                className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-md whitespace-nowrap shrink-0 ${style.badgeClass}`}
              >
                {visualState === 'active' || visualState === 'ready' ? (
                  <CheckCircle2 className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                ) : visualState === 'cooldown' ? (
                  <Clock className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                ) : (
                  <XCircle className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                )}
                <span>
                  {visualState === 'cooldown' && remainingMs > 0
                    ? `Nghỉ 429 • ${formatCountdownMs(remainingMs)}${wholeKeyResetClock ? ` (mở ${wholeKeyResetClock})` : ''}`
                    : style.badgeLabel}
                </span>
              </span>
            )}

            {/* Persistent Daily RPD Cooldown Badge (visible across all screen sizes, synced via Cloud Vault until 00:00 Pacific) */}
            {dailyCooldownSummary?.anyDailyCooldown &&
            dailyResetMs > 0 &&
            visualState !== 'cooldown' &&
            visualState !== 'invalid' ? (
              <span
                data-testid={`api-key-daily-cooldown-${params.id}`}
                title="Đã lưu lên hệ thống để bỏ qua các model hết lượt ngày cho tới mốc reset 00:00 giờ Thái Bình Dương (tự mở lại)"
                className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35 whitespace-nowrap shrink-0"
              >
                <Clock className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                <span>
                  {dailyCooldownSummary.ttsExhausted
                    ? 'Hết lượt ngày TTS'
                    : dailyCooldownSummary.analysisExhausted
                      ? 'Hết lượt ngày Dịch'
                      : `Nghỉ ${dailyCooldownSummary.coolingModelCount} model`}
                  {' • '}
                  {formatCountdownMs(dailyResetMs)}
                  {dailyResetClock ? ` (mở ${dailyResetClock})` : ''}
                </span>
              </span>
            ) : null}

            {/* Compact Pro / Flash Indicators (Hidden when system key is unconfigured or for non-admin trial pool row) */}
            {!isUnconfiguredSystem && !(params.isSystem && !isAdmin) && proBadge && flashBadge ? (
              <div className="hidden md:inline-flex items-center gap-2 pl-1 border-l border-slate-200 dark:border-white/10 shrink-0">
                {renderCompactTierIndicator('Pro', proBadge)}
                {renderCompactTierIndicator('Flash', flashBadge)}
              </div>
            ) : null}

            {/* Per-Key Daily Usage Badge (local Pacific-day telemetry) */}
            {!isUnconfiguredSystem && !(params.isSystem && !isAdmin) && (() => {
              const keyDaily = dailyQuotaSnapshot.keys[params.id];
              if (!keyDaily || (keyDaily.ok === 0 && keyDaily.rateLimited429 === 0)) {
                return null;
              }
              return (
                <span
                  data-testid={`api-key-daily-usage-${params.id}`}
                  title={`Thống kê gọi Gemini hôm nay (giờ PT) cho ${params.label}: ${keyDaily.ok} thành công, ${keyDaily.rateLimited429} lần 429`}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-white/[0.06] border border-slate-200/80 dark:border-white/10 text-[10px] font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap shrink-0"
                >
                  <span>Hôm nay: {keyDaily.ok}✓</span>
                  {keyDaily.rateLimited429 > 0 ? (
                    <span className="text-amber-700 dark:text-amber-300 font-semibold">
                      · {keyDaily.rateLimited429}×429
                    </span>
                  ) : null}
                </span>
              );
            })()}
          </div>

          {/* Right: Compact Actions (Secondary Neutral Style) */}
          <div className="flex items-center gap-1 shrink-0">
            {!isUnconfiguredSystem &&
            (visualState === 'cooldown' ||
              visualState === 'invalid' ||
              Boolean(dailyCooldownSummary?.anyDailyCooldown) ||
              (proBadge && proBadge.state !== 'ready') ||
              (flashBadge && flashBadge.state !== 'ready')) ? (
              <button
                type="button"
                onClick={() => {
                  clearKeyModelQuotasForKey(params.id);
                  onUpdateKeyStatus(params.id, 'ready', { clearModelCooldowns: true });
                  onNotify('info', `Đã mở lại ${params.label}`);
                }}
                title="Đưa Key trở lại trạng thái Sẵn sàng"
                className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 transition-colors"
                aria-label={`Reset trạng thái ${params.label}`}
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            ) : null}

            <button
              type="button"
              disabled={isTesting || isBatchTesting}
              onClick={() => void handleTestKey(params.id, params.rawKey, params.label)}
              title={params.rawKey ? 'Kiểm tra quota thật 3.5 Flash Lite (tốn 1 lượt gọi từ trình duyệt)' : 'Kiểm tra kết nối API Key này'}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              {isTesting ? (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              ) : null}
              <span>{isTesting ? 'Đang thử...' : params.rawKey ? 'Kiểm tra quota dịch' : 'Kiểm tra kết nối'}</span>
            </button>

            <button
              type="button"
              data-testid={
                params.isSystem ? 'system-key-use-button' : `use-api-key-${params.id}`
              }
              disabled={isUnconfiguredSystem || isActive}
              onClick={() => onSelectActiveKey(params.id)}
              title={
                isUnconfiguredSystem
                  ? 'Chưa cấu hình biến môi trường GEMINI_API_KEY trên máy chủ'
                  : isActive
                    ? 'Key này đang được chọn làm ưu tiên'
                    : 'Chọn Key này làm Key ưu tiên'
              }
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-cyan-500/15 border-cyan-500/35 text-cyan-800 dark:text-[#22D3EE] cursor-default'
                  : 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border-slate-200 dark:border-white/10 text-slate-800 dark:text-slate-100 disabled:opacity-40 disabled:cursor-not-allowed'
              }`}
            >
              {isActive ? 'Đang dùng' : 'Dùng Key'}
            </button>

            {!params.isSystem ? (
              <>
                {onMoveKey &&
                typeof params.customIndex === 'number' &&
                typeof params.customTotal === 'number' &&
                params.customTotal > 1 ? (
                  <div className="hidden sm:flex items-center">
                    <button
                      type="button"
                      disabled={params.customIndex === 0}
                      onClick={() => onMoveKey(params.id, 'up')}
                      aria-label={`Đưa ${params.label} lên ưu tiên cao hơn`}
                      title="Tăng ưu tiên"
                      className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-700/70 disabled:opacity-25 transition-colors"
                    >
                      <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={params.customIndex === params.customTotal - 1}
                      onClick={() => onMoveKey(params.id, 'down')}
                      aria-label={`Đưa ${params.label} xuống ưu tiên thấp hơn`}
                      title="Giảm ưu tiên"
                      className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-700/70 disabled:opacity-25 transition-colors"
                    >
                      <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}

                {onRenameKey && !isEditing ? (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingKeyId(params.id);
                      setEditingLabel(params.label);
                    }}
                    aria-label={`Đổi tên ${params.label}`}
                    title="Đổi tên gợi nhớ"
                    className="p-1.5 rounded-lg text-slate-400 hover:text-cyan-600 dark:hover:text-[#22D3EE] hover:bg-cyan-500/10 transition-colors"
                  >
                    <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => onDeleteKey(params.id)}
                  aria-label={`Xóa ${params.label}`}
                  title="Xóa Key"
                  className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>
        </div>

        {/* Show concise concrete error reason ONLY when the key actually has an issue */}
        {hasErrorDetail && conciseErrorText ? (
          <p className="mt-1 pl-4 text-[11px] text-rose-700 dark:text-rose-300 truncate">
            {conciseErrorText}
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="api-key-modal-title"
      data-testid="api-key-manager-modal"
    >
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-2xl overflow-hidden">
        {/* ================= STICKY TOP HEADER + FILTER PILLS + SUB-TOOLBAR ================= */}
        <div className="shrink-0 border-b border-slate-200 dark:border-white/10 bg-white dark:bg-[#111A2E] z-10">
          <div className="mx-3 mt-3 rounded-lg border border-cyan-500/25 p-2 text-xs text-slate-700 dark:text-slate-300">
            <div><strong>Gemini Auto:</strong> nhận diện model hỗ trợ yêu cầu, ưu tiên Flash-Lite cho dịch và bỏ qua quota đã biết đang hết. Số RPD chưa có dữ liệu từ Google được ghi là chưa xác minh.</div>
            <div>Ngân sách theo project: {freeAiStatus.geminiManagedQuota ? 'đã cấu hình' : 'chưa cấu hình'}.
              {geminiBudgetStatus?.managed && <span> Ước tính lượt ngày còn lại (tính các lượt qua web): {geminiBudgetStatus.models?.map(m=>m.model+': '+m.remainingDay+'/'+m.rpd).join(' · ')}</span>}
              {freeAiStatus.geminiManagedQuota && !geminiBudgetStatus?.managed && <span> Project hiện tại chưa xác minh.</span>}
              {isAdmin && <button type="button" className="ml-2 underline" onClick={async ()=>{
                const active=apiKeyState.keys.find(k=>k.id===apiKeyState.activeKeyId);
                if(!active){onNotify('info','Chọn một key cá nhân trước');return;}
                try{const hash=await geminiKeyFingerprint(active.key);await navigator.clipboard.writeText(hash);onNotify('success','Đã sao chép mã SHA-256 của key','Dùng mã này khi đăng ký project, không phải API key gốc.');}
                catch{onNotify('warning','Không thể sao chép mã nhận diện');}
              }}>Sao chép mã nhận diện key</button>}
              {freeAiStatus.geminiManagedQuota && <button type="button" className="ml-2 underline" onClick={async()=>{
                const key=apiKeyState.keys.find(k=>k.id===apiKeyState.activeKeyId);
                if(!key){onNotify('warning','Chọn key cá nhân trước');return;}
                try{const status=await refreshManagedGeminiBudget(key.key);onNotify(status.managed?'success':'warning',status.managed?'Đã đọc ngân sách dùng chung':'Project chưa xác minh');}
                catch(e){onNotify('warning','Không đọc được ngân sách',e instanceof Error?e.message:String(e));}
              }}>Đọc ngân sách (không gọi model)</button>}
            </div>
            {freeAiStatus.geminiManagedQuota && (
              <label className="mt-1 flex items-start gap-2 cursor-pointer text-[11px] text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={strictManagedLock}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setStrictManagedLock(next);
                    setStrictManagedProjectLock(next);
                    onNotify(
                      'info',
                      next
                        ? 'Đã bật khóa chặt 1 Project ngân sách'
                        : 'Đã bật xoay vòng linh hoạt toàn Kho Key cá nhân',
                      next
                        ? 'Ứng dụng sẽ tạm dừng ngay khi Project đăng ký hết lượt.'
                        : 'Khi Project ngân sách hết lượt TTS/dịch, ứng dụng sẽ tự nhảy sang các Key cá nhân sẵn sàng khác trong Kho.'
                    );
                  }}
                />
                <span>
                  Khóa chặt 1 Project ngân sách (tắt = mặc định tự động nhảy sang các Key cá nhân khác trong Kho khi Project hết lượt TTS/dịch).
                </span>
              </label>
            )}
            {freeAiStatus.geminiOpsEnabled && <div className="mt-1">
              <strong>Điều phối dùng chung:</strong> {geminiBudgetStatus?.ops?.blocked?'Project đang cách ly':'Xem trạng thái bằng nút Đọc ngân sách'}.
              {geminiBudgetStatus?.ops && <span> Tổng hôm nay (lượt giữ chỗ): dịch {geminiBudgetStatus.ops.analysisAttempts}, TTS {geminiBudgetStatus.ops.ttsAttempts}. Tài khoản: dịch {geminiBudgetStatus.ops.userAnalysisAttempts}/{geminiBudgetStatus.ops.userAnalysisLimit}, TTS {geminiBudgetStatus.ops.userTtsAttempts}/{geminiBudgetStatus.ops.userTtsLimit}.</span>}
              {isAdmin && <button type="button" className="ml-2 underline" onClick={async()=>{
                const key=apiKeyState.keys.find(k=>k.id===apiKeyState.activeKeyId);
                if(!key){onNotify('warning','Chọn key cá nhân trước');return;}
                try{
                  const status=await refreshManagedGeminiBudget(key.key);
                  if(!status.managed||!status.ops){onNotify('warning','Project chưa được quản lý');return;}
                  const block=!status.ops.blocked;
                  if(!window.confirm(block?'Cách ly project đối với mọi nhân viên đang dùng bộ quản lý?':'Chỉ mở khóa sau khi đã xác minh Google khôi phục project. Bạn đã xác minh chưa?'))return;
                  await setManagedGeminiProjectBlock(key.key,block);
                  if(!block)clearKeyModelQuotasForKey(key.id);
                  await refreshManagedGeminiBudget(key.key);
                  onNotify('success',block?'Đã cách ly project dùng chung':'Đã bỏ cách ly project');
                }catch(e){onNotify('warning','Không thể cập nhật',e instanceof Error?e.message:String(e));}
              }}>Quản lý cách ly project</button>}
            </div>}

            <strong>AI miễn phí dự phòng:</strong> Azure Translator {freeAiStatus.azureTranslate ? 'đã cấu hình' : 'chưa cấu hình'} · Azure Speech {freeAiStatus.azureSpeech ? 'đã cấu hình' : 'chưa cấu hình'}.
            {(freeAiStatus.azureTranslate || freeAiStatus.azureSpeech) && (
              <button
                type="button"
                disabled={isLoadingAzureQuota}
                className="ml-2 underline disabled:opacity-50"
                onClick={() => void handleRefreshAzureQuotaStatus()}
              >
                {isLoadingAzureQuota ? 'Đang đọc Azure F0...' : 'Đọc hạn mức Azure F0'}
              </button>
            )}
            {azureQuotaStatus?.configured && (azureQuotaStatus.azureTranslate || azureQuotaStatus.azureSpeech) ? (
              <div className="mt-0.5 text-[11px] font-mono tabular-nums text-cyan-800 dark:text-cyan-300">
                {azureQuotaStatus.azureTranslate ? (
                  <span>
                    Azure Translate F0: còn {azureQuotaStatus.azureTranslate.monthlyRemaining.toLocaleString('vi-VN')}/{azureQuotaStatus.azureTranslate.monthlyLimit.toLocaleString('vi-VN')} ký tự/tháng (hôm nay: {azureQuotaStatus.azureTranslate.userDailyUsed.toLocaleString('vi-VN')}/{azureQuotaStatus.azureTranslate.userDailyLimit.toLocaleString('vi-VN')})
                  </span>
                ) : null}
                {azureQuotaStatus.azureTranslate && azureQuotaStatus.azureSpeech ? ' · ' : null}
                {azureQuotaStatus.azureSpeech ? (
                  <span>
                    Azure Speech F0: còn {azureQuotaStatus.azureSpeech.monthlyRemaining.toLocaleString('vi-VN')}/{azureQuotaStatus.azureSpeech.monthlyLimit.toLocaleString('vi-VN')} ký tự/tháng
                  </span>
                ) : null}
              </div>
            ) : null}
            {(freeAiStatus.azureTranslate||freeAiStatus.azureSpeech)&&<label className="mt-1 flex items-start gap-2"><input type="checkbox" checked={azureFallbackConsent} onChange={e=>onAzureFallbackConsent?.(e.target.checked)} />Cho phép gửi lời thoại/văn bản sang Azure để xử lý dự phòng. Chỉ bật cho nội dung có quyền xử lý.</label>}
            {isAdmin && <span> Chỉ bật khi tài nguyên Azure là F0 và đã thiết lập ngân sách Supabase. Không tự chuyển sang gói trả phí.</span>}
          </div>
          {/* Header Row: Title + 3 Clickable Filter Pills + Backup/Close */}
          <div className="px-4 sm:px-5 pt-4 pb-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-600 dark:text-[#22D3EE] shrink-0">
                <KeyRound className="w-4 h-4" aria-hidden="true" />
              </div>

              <h2
                id="api-key-modal-title"
                title={
                  apiKeyState.keys.length > 0 && hasSystemEnvKey
                    ? `${apiKeyState.keys.length} Key cá nhân + 1 dòng Key Hệ thống dự phòng (kiểm tra hàng loạt chỉ quét Key cá nhân)`
                    : undefined
                }
                className="text-sm sm:text-base font-extrabold text-slate-900 dark:text-white whitespace-nowrap"
              >
                {apiKeyState.keys.length > 0 && hasSystemEnvKey
                  ? `Kho API Key (${apiKeyState.keys.length} cá nhân)`
                  : `Kho API Key (${vaultCounts.totalCount})`}
              </h2>

              {/* 3 Interactive Filter Pills */}
              <div
                role="group"
                aria-label="Lọc trạng thái API Key"
                className="flex flex-wrap items-center gap-1.5"
              >
                <button
                  type="button"
                  data-testid="api-key-filter-all"
                  aria-pressed={statusFilter === 'all'}
                  onClick={() => setStatusFilter('all')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all whitespace-nowrap ${
                    statusFilter === 'all'
                      ? 'bg-cyan-500/15 text-cyan-800 dark:text-[#22D3EE] border-cyan-500/50 ring-1 ring-cyan-500/25'
                      : 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-white/10'
                  }`}
                >
                  Tất cả ({vaultCounts.totalCount})
                </button>

                <button
                  type="button"
                  data-testid="api-key-filter-ready"
                  aria-pressed={statusFilter === 'ready'}
                  title="Trạng thái cục bộ; không xác nhận quota thực tế của project/model"
                  onClick={() => toggleStatusFilter('ready')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all whitespace-nowrap ${
                    statusFilter === 'ready'
                      ? 'bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 border-emerald-500/60 ring-1 ring-emerald-500/35'
                      : 'bg-emerald-500/12 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-400 border-emerald-500/35'
                  }`}
                >
                  Chưa khóa: {vaultCounts.readyCount}
                </button>

                <button
                  type="button"
                  data-testid="api-key-filter-error"
                  aria-pressed={statusFilter === 'error'}
                  onClick={() => toggleStatusFilter('error')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all whitespace-nowrap ${
                    statusFilter === 'error'
                      ? 'bg-rose-500/25 text-rose-800 dark:text-rose-200 border-rose-500/65 ring-1 ring-rose-500/40'
                      : vaultCounts.errorCount > 0
                        ? 'bg-rose-500/15 hover:bg-rose-500/25 text-rose-700 dark:text-rose-400 border-rose-500/40'
                        : 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/70 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-white/10'
                  }`}
                >
                  Key lỗi: {vaultCounts.errorCount}
                </button>

                {vaultCounts.errorCount > 0 ? (
                  <span
                    data-testid="api-key-error-breakdown"
                    className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap"
                  >
                    429: {vaultCounts.cooldownCount} · Hỏng: {vaultCounts.invalidCount}
                  </span>
                ) : null}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleExportBackup}
                title="Xuất danh sách API Key ra file .json"
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-slate-100 dark:bg-slate-800/80 hover:bg-slate-200 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Sao lưu</span>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  restoreInputRef.current?.click();
                }}
                title="Khôi phục danh sách API Key từ file .json"
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-slate-100 dark:bg-slate-800/80 hover:bg-slate-200 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Khôi phục</span>
              </button>
              <input
                ref={restoreInputRef}
                type="file"
                accept=".json,application/json"
                onClick={(e) => e.stopPropagation()}
                onChange={handleRestoreFileChange}
                aria-label="Chọn file JSON sao lưu API Key"
                className="hidden"
              />
              <button
                type="button"
                onClick={onClose}
                aria-label="Đóng hộp thoại Quản lý API Key"
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Sticky Sub-toolbar: Instant Search + Quick Actions */}
          <div className="px-4 sm:px-5 py-2.5 border-t border-slate-200/80 dark:border-white/10 bg-slate-50/90 dark:bg-[#0D1629]/95 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {/* Instant Search Input */}
              <div className="relative flex-1 min-w-[200px] max-w-sm">
                <Search
                  className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  data-testid="api-key-search-input"
                  placeholder="Tìm theo #số hoặc 4 ký tự cuối..."
                  aria-label="Tìm kiếm API Key theo số thứ tự hoặc 4 ký tự cuối"
                  className="w-full rounded-lg bg-white dark:bg-[#111A2E] border border-slate-300 dark:border-white/10 pl-8 pr-7 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500 dark:focus:border-[#22D3EE]"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Xóa từ khóa tìm kiếm"
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              {/* Right Quick Actions */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="toggle-add-key-panel-button"
                  onClick={() => setIsAddPanelOpen((v) => !v)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold transition-colors whitespace-nowrap ${
                    isAddPanelOpen
                      ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-800 dark:text-[#22D3EE]'
                      : 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200'
                  }`}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Thêm Key</span>
                </button>

                {vaultCounts.errorCount > 0 ? (
                  <>
                    <button
                      type="button"
                      data-testid="api-key-recheck-errors"
                      disabled={isBatchTesting || testingKeyId !== null}
                      onClick={() => void handleRecheckErrorKeys()}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap"
                    >
                      <RefreshCw className="w-3 h-3" aria-hidden="true" />
                      <span>Kiểm tra lại Key lỗi</span>
                    </button>

                    {invalidCustomKeyIds.length > 0 ? (
                      <button
                        type="button"
                        data-testid="api-key-delete-errors"
                        disabled={isBatchTesting}
                        onClick={() => setConfirmDeleteErrors((v) => !v)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/40 text-[11px] font-semibold text-rose-700 dark:text-rose-300 disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <Trash2 className="w-3 h-3" aria-hidden="true" />
                        <span>Xóa Key hỏng ({invalidCustomKeyIds.length})</span>
                      </button>
                    ) : null}
                  </>
                ) : null}

                {vaultCounts.errorCount > 0 || hasAnyPerModelCooldown ? (
                  <button
                    type="button"
                    disabled={isBatchTesting}
                    onClick={() => {
                      clearAllKeyModelQuotas();
                      onResetAllStatuses();
                      onNotify(
                        'info',
                        'Đã reset toàn bộ trạng thái kho Key',
                        'Đã xóa trạng thái cục bộ; quota Google không thay đổi.'
                      );
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    <RotateCcw className="w-3 h-3" aria-hidden="true" />
                    <span>Reset tất cả</span>
                  </button>
                ) : null}

                <button
                  type="button"
                  data-testid="test-all-api-keys-button"
                  disabled={isBatchTesting || testingKeyId !== null || testableKeyCount === 0}
                  onClick={() => void handleTestAllKeys()}
                  title="Chỉ kiểm tra kết nối thông tin model, không xác minh quota tạo nội dung"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-[11px] font-extrabold disabled:opacity-50 transition-all whitespace-nowrap shadow-xs"
                >
                  {isBatchTesting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <ListChecks className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {isBatchTesting
                      ? `Đang kiểm tra (${batchProgress?.completed ?? 0}/${batchProgress?.total ?? testableKeyCount})`
                      : 'Kiểm tra kết nối tất cả Key'}
                  </span>
                </button>
              </div>
            </div>

            {/* Inline Confirmation Bar for Deleting Invalid (400/403) Keys Only */}
            {confirmDeleteErrors && invalidCustomKeyIds.length > 0 ? (
              <div
                data-testid="api-key-delete-errors-confirm"
                role="alertdialog"
                aria-label="Xác nhận xóa Key hỏng"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-rose-500/12 border border-rose-500/40 px-3 py-2 text-xs text-rose-800 dark:text-rose-200"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" aria-hidden="true" />
                  <span className="font-semibold">
                    Xóa vĩnh viễn {invalidCustomKeyIds.length} Key hỏng? Chỉ xóa các Key hỏng (400/403), giữ nguyên toàn bộ Key đang tạm nghỉ 429.
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    data-testid="api-key-delete-errors-cancel"
                    onClick={() => setConfirmDeleteErrors(false)}
                    className="px-2.5 py-1 rounded-md bg-white dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
                  >
                    Hủy
                  </button>
                  <button
                    type="button"
                    data-testid="api-key-delete-errors-confirm-btn"
                    onClick={handleConfirmDeleteErrorKeys}
                    className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold"
                  >
                    Xác nhận xóa ({invalidCustomKeyIds.length})
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {/* ================= SCROLLABLE MIDDLE BODY ================= */}
        <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-4 sm:p-5 space-y-3.5">
          {/* Paid Pro/Agency Mandatory BYOK Notice */}
          {isPaidByokRequired && apiKeyState.keys.length === 0 ? (
            <div
              data-testid="paid-byok-required-banner"
              className="rounded-xl border border-amber-400/50 bg-amber-50/90 dark:bg-amber-500/10 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-amber-950 dark:text-amber-100"
            >
              <AlertTriangle
                className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1 leading-relaxed">
                <strong className="font-bold">
                  Gói Pro/Agency chạy bằng API Key cá nhân (miễn phí, tốc độ cao không giới hạn).
                </strong>{' '}
                Hãy thêm tối thiểu 1 Gemini API Key theo hướng dẫn 60 giây bên dưới để bắt đầu xử lý video.
              </div>
            </div>
          ) : null}

          {/* 60-Second Gemini & Groq API Key Assistant Card */}
          <div
            data-testid="api-key-60s-guide"
            className={`rounded-xl border overflow-hidden transition-colors ${
              apiKeyState.keys.length === 0
                ? 'bg-cyan-50/90 dark:bg-cyan-500/10 border-cyan-300/80 dark:border-cyan-500/35'
                : 'bg-slate-50 dark:bg-slate-800/40 border-slate-200 dark:border-white/10'
            }`}
          >
            <div className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                data-testid="toggle-api-key-guide-button"
                aria-expanded={isGuideExpanded}
                onClick={() => setIsGuideExpanded((v) => !v)}
                className="flex items-center gap-2 text-left min-w-0 flex-1"
              >
                <Sparkles
                  className="w-3.5 h-3.5 text-cyan-600 dark:text-[#22D3EE] shrink-0"
                  aria-hidden="true"
                />
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                  Trợ lý lấy API Key miễn phí trong 60 giây (Gemini + Groq)
                </span>
                {isGuideExpanded ? (
                  <ChevronUp className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />
                )}
              </button>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {safeGuideVideoUrl ? (
                  <a
                    href={safeGuideVideoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="guide-video-drive-link"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-bold transition-colors whitespace-nowrap"
                  >
                    <PlayCircle className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Xem Video hướng dẫn (Google Drive)</span>
                  </a>
                ) : null}

                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="open-aistudio-apikey-link"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-[11px] font-bold transition-colors whitespace-nowrap"
                >
                  <span>Mở Google AI Studio</span>
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                </a>
              </div>
            </div>

            {isGuideExpanded ? (
              <div className="px-3.5 pb-3 pt-1 border-t border-cyan-200/70 dark:border-white/10 space-y-2">
                {!safeGuideVideoUrl ? (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Admin chưa gắn link video — làm theo 3 bước bên dưới.
                  </p>
                ) : null}
                <ol className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] text-slate-700 dark:text-slate-200">
                  <li className="rounded-lg bg-white/80 dark:bg-[#0B1120]/80 border border-slate-200/80 dark:border-white/10 p-2.5">
                    <span className="font-bold text-cyan-700 dark:text-[#22D3EE] block mb-0.5">
                      Bước 1 · Mở Google AI Studio
                    </span>
                    Bấm nút <strong>Mở Google AI Studio</strong> ở trên và đăng nhập bằng Gmail cá nhân.
                  </li>
                  <li className="rounded-lg bg-white/80 dark:bg-[#0B1120]/80 border border-slate-200/80 dark:border-white/10 p-2.5">
                    <span className="font-bold text-cyan-700 dark:text-[#22D3EE] block mb-0.5">
                      Bước 2 · Tạo Gemini Key miễn phí
                    </span>
                    Chọn <strong>Create API key</strong> → tạo dự án riêng (<strong>Create a project</strong>) → chọn <strong>Create key</strong>.
                    <span className="block mt-1 text-amber-700 dark:text-amber-300">
                      Lưu ý: Mỗi API Key cần tạo trong 1 <strong>Project riêng biệt</strong> — nhiều Key chung 1 Project sẽ dùng chung hạn mức ngày.
                    </span>
                  </li>
                  <li className="rounded-lg bg-white/80 dark:bg-[#0B1120]/80 border border-slate-200/80 dark:border-white/10 p-2.5">
                    <span className="font-bold text-cyan-700 dark:text-[#22D3EE] block mb-0.5">
                      Bước 3 · Dán Gemini Key &amp; Groq (Tùy chọn)
                    </span>
                    Dán các Gemini Key vào khung bên dưới để xoay vòng tự động. Có thể lấy thêm{' '}
                    <a
                      href="https://console.groq.com/keys"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline font-semibold text-cyan-700 dark:text-[#22D3EE]"
                    >
                      Groq API Key miễn phí
                    </a>{' '}
                    để tăng tốc tách thoại Whisper nhanh gấp 5 lần.
                  </li>
                </ol>
              </div>
            ) : null}
          </div>

          {/* Collapsible Add / Bulk Import Card */}
          {isAddPanelOpen ? (
            <div className="rounded-xl bg-slate-50 dark:bg-[#0D1629]/75 border border-slate-200 dark:border-white/10 overflow-hidden">
              <div
                role="tablist"
                aria-label="Chế độ nhập API Key"
                className="grid grid-cols-2 border-b border-slate-200 dark:border-white/10 bg-slate-100/70 dark:bg-slate-900/50"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'single'}
                  onClick={() => setActiveTab('single')}
                  className={`px-4 py-2 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors border-b-2 ${
                    activeTab === 'single'
                      ? 'border-cyan-500 text-cyan-700 dark:text-[#22D3EE] bg-white dark:bg-[#111A2E]'
                      : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  Thêm từng Key
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'bulk'}
                  onClick={() => setActiveTab('bulk')}
                  className={`px-4 py-2 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors border-b-2 ${
                    activeTab === 'bulk'
                      ? 'border-cyan-500 text-cyan-700 dark:text-[#22D3EE] bg-white dark:bg-[#111A2E]'
                      : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  <ListPlus className="w-3.5 h-3.5" aria-hidden="true" />
                  Nhập danh sách hàng loạt
                </button>
              </div>

              {activeTab === 'single' ? (
                <form onSubmit={handleSingleSubmit} className="p-3.5 space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label
                        htmlFor="new-api-key-label"
                        className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                      >
                        Tên gợi nhớ
                      </label>
                      <input
                        id="new-api-key-label"
                        type="text"
                        value={labelInput}
                        onChange={(e) => setLabelInput(e.target.value)}
                        placeholder="VD: Key #1, Gmail phụ, Project 2..."
                        className="w-full rounded-lg bg-white dark:bg-[#0B1120] border border-slate-300 dark:border-white/10 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="new-api-key-value"
                        className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                      >
                        Gemini API Key
                      </label>
                      <div className="relative">
                        <input
                          id="new-api-key-value"
                          type={showKeyInput ? 'text' : 'password'}
                          value={keyInput}
                          onChange={(e) => {
                            setKeyInput(e.target.value);
                            if (formError) setFormError(null);
                          }}
                          placeholder="AIzaSy..."
                          autoComplete="off"
                          className="w-full rounded-lg bg-white dark:bg-[#0B1120] border border-slate-300 dark:border-white/10 pl-3 pr-9 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                        />
                        <button
                          type="button"
                          onClick={() => setShowKeyInput((v) => !v)}
                          aria-label={showKeyInput ? 'Ẩn API Key' : 'Hiện API Key'}
                          title={showKeyInput ? 'Ẩn API Key' : 'Hiện API Key'}
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                        >
                          {showKeyInput ? (
                            <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                          ) : (
                            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  {formError ? (
                    <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
                      {formError}
                    </p>
                  ) : null}

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-xs font-bold transition-colors"
                    >
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                      Lưu &amp; Thêm vào danh sách
                    </button>
                  </div>
                </form>
              ) : (
                <div className="p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="bulk-api-keys-textarea"
                      className="text-xs font-semibold text-slate-800 dark:text-slate-200"
                    >
                      Dán nhiều Gemini API Key (mỗi dòng 1 key)
                    </label>
                    <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                      {bulkNonEmptyLineCount} dòng đã dán
                    </span>
                  </div>

                  <textarea
                    id="bulk-api-keys-textarea"
                    rows={4}
                    value={bulkInput}
                    onChange={(e) => {
                      setBulkInput(e.target.value);
                      if (bulkFeedback) setBulkFeedback(null);
                    }}
                    placeholder={
                      'Hỗ trợ cả 2 định dạng (mỗi dòng 1 key):\nAIzaSyA1b2C3d4E5f6G7h8I9j0...\nKey Gmail 2 | AIzaSyX9y8Z7w6V5u4T3s2R1q0...'
                    }
                    className="w-full rounded-xl bg-white dark:bg-[#0B1120] border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500 resize-y leading-relaxed"
                  />

                  {bulkFeedback ? (
                    <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
                      {bulkFeedback}
                    </p>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      Tự động lọc dòng trống, lọc trùng key và đồng bộ mã hóa AES-GCM.
                    </span>
                    <button
                      type="button"
                      onClick={handleBulkSave}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-xs font-bold transition-colors"
                    >
                      <ListPlus className="w-3.5 h-3.5" aria-hidden="true" />
                      Lưu danh sách Key
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {/* Optional Personal Groq API Key Pool (up to MAX_GROQ_POOL_KEYS keys, AES-256-GCM Encrypted in Vault) */}
          {onUpdateGroqApiKeys || onUpdateGroqApiKey ? (
            <form
              onSubmit={handleSaveGroqKey}
              data-testid="groq-api-key-section"
              className="rounded-xl bg-slate-50 dark:bg-[#0D1629]/75 border border-slate-200 dark:border-white/10 p-3.5 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <Zap
                    className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0"
                    aria-hidden="true"
                  />
                  <label
                    htmlFor="personal-groq-api-key"
                    className="text-xs font-bold text-slate-900 dark:text-slate-100"
                  >
                    Groq API Key Pool — Tách thoại &amp; giảm tải dịch (tối đa {MAX_GROQ_POOL_KEYS} key miễn phí)
                  </label>
                  {activeGroqKeys.length > 0 ? (
                    <span
                      data-testid="groq-key-active-badge"
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold whitespace-nowrap"
                    >
                      <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                      {activeGroqKeys.length > 1
                        ? `Đã lưu Pool Groq (${activeGroqKeys.length}/${MAX_GROQ_POOL_KEYS} key)`
                        : 'Đã kích hoạt Groq (1 key)'}
                    </span>
                  ) : null}
                </div>

                <a
                  href="https://console.groq.com/keys"
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="open-groq-console-link"
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-700 dark:text-[#22D3EE] hover:underline whitespace-nowrap shrink-0"
                >
                  <span>Lấy Groq Key miễn phí</span>
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                </a>
              </div>

              {/* Plain-text entry box while filling/pasting — automatically clears & hides after clicking Save */}
              <div className="space-y-2">
                <textarea
                  id="personal-groq-api-key"
                  data-testid="personal-groq-api-key-input"
                  rows={2}
                  value={groqInput}
                  onChange={(e) => {
                    setGroqInput(e.target.value);
                    if (groqError) setGroqError(null);
                    if (groqTestFeedback) setGroqTestFeedback(null);
                  }}
                  placeholder={`Dán 1 hoặc nhiều Groq API Key miễn phí (mỗi dòng 1 key hoặc cách nhau dấu phẩy — tối đa ${MAX_GROQ_POOL_KEYS} key)\ngsk_...`}
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-lg bg-white dark:bg-[#0B1120] border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500 resize-y leading-relaxed"
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {groqInput.trim() ? (
                      (() => {
                        const preview = parseGroqApiKeysInput(groqInput);
                        return preview.keys.length > 0 ? (
                          <span className="text-emerald-700 dark:text-emerald-300 font-semibold">
                            Đã nhận diện {preview.keys.length} Groq Key hợp lệ — bấm Lưu để thêm vào Pool &amp; ẩn an toàn
                          </span>
                        ) : (
                          <span className="text-amber-700 dark:text-amber-300">
                            Chưa thấy key bắt đầu bằng gsk_ hợp lệ
                          </span>
                        );
                      })()
                    ) : (
                      <span>
                        Hiển thị rõ khi dán/nhập, tự động ẩn ngay sau khi bấm Lưu và nối thêm vào Pool hiện có.
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {activeGroqKeys.length > 0 ? (
                      <button
                        type="button"
                        data-testid="toggle-groq-key-list-button"
                        onClick={() => setIsGroqListOpen((v) => !v)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 text-xs font-semibold transition-colors whitespace-nowrap"
                      >
                        <ListChecks className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>
                          {isGroqListOpen
                            ? `Ẩn danh sách (${activeGroqKeys.length})`
                            : `Xem danh sách (${activeGroqKeys.length} key)`}
                        </span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      data-testid="test-groq-key-button"
                      disabled={isTestingGroq}
                      onClick={() => void handleTestGroqKey()}
                      title="Kiểm tra kết nối qua endpoint /models (không tốn token)"
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 text-xs font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                    >
                      {isTestingGroq ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : null}
                      <span>{isTestingGroq ? 'Đang thử...' : 'Kiểm tra (0 token)'}</span>
                    </button>
                    <button
                      type="submit"
                      data-testid="save-groq-key-button"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition-colors whitespace-nowrap"
                    >
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      Lưu Groq Key
                    </button>
                    {activeGroqKeys.length > 0 ? (
                      <button
                        type="button"
                        data-testid="delete-groq-key-button"
                        onClick={handleClearGroqKey}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 text-xs font-semibold transition-colors whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Xóa hết
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>

              {groqError ? (
                <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
                  {groqError}
                </p>
              ) : groqTestFeedback ? (
                <p
                  data-testid="groq-test-feedback"
                  className={`text-xs font-medium ${
                    groqTestFeedback.ok
                      ? 'text-emerald-700 dark:text-emerald-300'
                      : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {groqTestFeedback.text}
                </p>
              ) : (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Được mã hóa AES-256-GCM cùng Kho Key tài khoản. Hỗ trợ Pool tối đa {MAX_GROQ_POOL_KEYS} Groq Key miễn phí tự xoay vòng khi 429 cho Groq Whisper tách thoại, dịch kịch bản/transcript Khmer và tự động phân vai nhân vật.
                </p>
              )}

              {/* Expandable Saved Groq Key List (masked by default, per-key reveal/test/delete) */}
              {isGroqListOpen && activeGroqKeys.length > 0 ? (
                <div
                  data-testid="groq-key-list"
                  className="rounded-lg border border-slate-200 dark:border-white/10 bg-white/80 dark:bg-[#080F1E]/80 p-2.5 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-slate-200/80 dark:border-white/10">
                    <span className="text-[11px] font-bold text-slate-700 dark:text-slate-200">
                      Danh sách Groq Key đã lưu ({activeGroqKeys.length}/{MAX_GROQ_POOL_KEYS})
                    </span>
                    <button
                      type="button"
                      data-testid="toggle-reveal-all-groq-keys-button"
                      onClick={handleToggleRevealAllGroqKeys}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-700 dark:text-[#22D3EE] hover:underline"
                    >
                      {revealedGroqKeys.size >= activeGroqKeys.length ? (
                        <>
                          <EyeOff className="w-3 h-3" aria-hidden="true" />
                          <span>Ẩn tất cả</span>
                        </>
                      ) : (
                        <>
                          <Eye className="w-3 h-3" aria-hidden="true" />
                          <span>Hiện tất cả</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="max-h-52 overflow-y-auto space-y-1.5 pr-1">
                    {activeGroqKeys.map((gKey, idx) => {
                      const isRevealed = revealedGroqKeys.has(gKey);
                      const coolRemMs = getGroqKeyCooldownRemainingMs(gKey, nowMs);
                      const isTestingThis = testingSingleGroqKey === gKey;
                      return (
                        <div
                          key={gKey}
                          data-testid={`groq-key-item-${idx}`}
                          className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-[#0D1629] border border-slate-200/80 dark:border-white/10 px-2.5 py-1.5"
                        >
                          <div className="min-w-0 flex-1 flex flex-wrap items-center gap-2">
                            <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300 shrink-0">
                              Groq #{idx + 1}
                            </span>
                            <span className="text-[11px] font-mono text-slate-800 dark:text-slate-200 bg-slate-200/70 dark:bg-slate-800 px-1.5 py-0.5 rounded break-all">
                              {isRevealed ? gKey : maskApiKey(gKey)}
                            </span>
                            {coolRemMs > 0 ? (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 whitespace-nowrap">
                                <Clock className="w-2.5 h-2.5" aria-hidden="true" />
                                Nghỉ 429 • {formatCountdownMs(coolRemMs)}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 whitespace-nowrap">
                                Sẵn sàng
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleToggleRevealGroqKey(gKey)}
                              aria-label={isRevealed ? `Ẩn Groq #${idx + 1}` : `Hiện Groq #${idx + 1}`}
                              title={isRevealed ? 'Ẩn key' : 'Hiện key'}
                              className="p-1 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300"
                            >
                              {isRevealed ? (
                                <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                              ) : (
                                <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={isTestingThis || isTestingGroq}
                              onClick={() => void handleTestSingleGroqKey(gKey, idx)}
                              title="Kiểm tra riêng key này (0 token)"
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-[10px] font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50"
                            >
                              {isTestingThis ? (
                                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                              ) : null}
                              <span>{isTestingThis ? '...' : 'Thử'}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteSingleGroqKey(gKey)}
                              aria-label={`Xóa Groq #${idx + 1}`}
                              title="Xóa riêng key này"
                              className="p-1 rounded bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {activeGroqKeys.length > 0 ? (
                <label
                  data-testid="prefer-groq-llm-offload-toggle"
                  className="mt-1 flex items-start gap-2 rounded-lg bg-emerald-500/8 border border-emerald-500/20 px-2.5 py-2 text-[11px] text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={preferGroqLlm}
                    onChange={(e) => handleTogglePreferGroqLlm(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 accent-emerald-600"
                  />
                  <span>
                    <strong className="text-emerald-800 dark:text-emerald-300">
                      Ưu tiên Groq LLM giảm tải dịch văn bản, phân vai &amp; transcript khỏi Gemini
                    </strong>{' '}
                    (tiết kiệm 100% lượt RPD Gemini cho bước dịch &amp; phân vai; đồng bộ theo tài khoản; vẫn giữ Gemini + khung hình cho bước nhận diện 1–4 nhân vật. Khi tắt, Groq LLM vẫn tự động cứu hộ lúc Gemini 429).
                  </span>
                </label>
              ) : null}
            </form>
          ) : null}

          {/* Optional Advanced Personal Azure Speech F0 BYOK Card (Collapsed by default unless configured) */}
          {onUpdateAzureSpeechConfig ? (
            <div
              data-testid="personal-azure-speech-card"
              className="rounded-xl bg-slate-50/80 dark:bg-[#0D1629]/55 border border-slate-200 dark:border-white/10 overflow-hidden"
            >
              <button
                type="button"
                data-testid="toggle-personal-azure-card"
                onClick={() => setIsAzurePanelOpen((v) => !v)}
                className="w-full px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-slate-100/70 dark:hover:bg-white/[0.03] transition-colors"
              >
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <Sparkles
                    className="w-3.5 h-3.5 text-cyan-600 dark:text-[#22D3EE] shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                    Azure Speech F0 cá nhân (Tùy chọn nâng cao — Không bắt buộc)
                  </span>
                  {hasPersonalAzureSpeech ? (
                    <span
                      data-testid="azure-speech-active-badge"
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-cyan-500/15 border border-cyan-500/35 text-cyan-800 dark:text-[#22D3EE] text-[10px] font-bold whitespace-nowrap"
                    >
                      <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                      Đã kích hoạt ({apiKeyState.azureSpeechRegion})
                    </span>
                  ) : (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-200/80 dark:bg-white/[0.06] text-slate-600 dark:text-slate-400 text-[10px] font-semibold whitespace-nowrap">
                      Chỉ dùng nếu đã có sẵn Key Azure
                    </span>
                  )}
                </div>
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 dark:text-slate-400 shrink-0">
                  <span>{isAzurePanelOpen ? 'Thu gọn' : 'Mở cấu hình'}</span>
                  {isAzurePanelOpen ? (
                    <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                </span>
              </button>

              {isAzurePanelOpen ? (
                <form
                  onSubmit={handleSaveAzureSpeech}
                  className="px-3.5 pb-3.5 pt-2 border-t border-slate-200/80 dark:border-white/10 space-y-2.5"
                >
                  <div className="rounded-lg bg-amber-500/10 border border-amber-500/25 px-2.5 py-2 text-[11px] text-amber-900 dark:text-amber-200 leading-relaxed">
                    <strong>Lưu ý:</strong> Microsoft Azure không cấp tài khoản miễn phí cho mọi email (nhiều tài khoản Gmail bị báo <em>&ldquo;không đủ điều kiện&rdquo;</em> hoặc yêu cầu thẻ Pay-As-You-Go). <strong>Bạn hoàn toàn không cần Azure</strong> — chỉ cần Kho Gemini Key (tự nhảy Key khi hết hạn mức) kết hợp Pool Groq Key miễn phí là chạy ổn định.
                  </div>

                  <div className="flex items-center justify-end">
                    <a
                      href="https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices"
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="open-azure-speech-portal-link"
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-700 dark:text-[#22D3EE] hover:underline whitespace-nowrap shrink-0"
                    >
                      <span>Mở Azure Portal (nếu đã có tài khoản)</span>
                      <ExternalLink className="w-3 h-3" aria-hidden="true" />
                    </a>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-[1fr_210px] gap-2">
                    <div className="relative min-w-0">
                      <input
                        id="personal-azure-speech-key"
                        data-testid="personal-azure-speech-key-input"
                        type={showAzureSpeechKey ? 'text' : 'password'}
                        value={azureSpeechKeyInput}
                        onChange={(e) => {
                          setAzureSpeechKeyInput(e.target.value);
                          if (azureSpeechError) setAzureSpeechError(null);
                          if (azureSpeechTestFeedback) setAzureSpeechTestFeedback(null);
                        }}
                        placeholder="Azure Speech Subscription Key (Key 1 / Key 2)..."
                        autoComplete="off"
                        className="w-full rounded-lg bg-white dark:bg-[#0B1120] border border-slate-300 dark:border-white/10 pl-3 pr-9 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                      />
                      <button
                        type="button"
                        onClick={() => setShowAzureSpeechKey((v) => !v)}
                        aria-label={showAzureSpeechKey ? 'Ẩn Azure Speech Key' : 'Hiện Azure Speech Key'}
                        title={showAzureSpeechKey ? 'Ẩn Azure Speech Key' : 'Hiện Azure Speech Key'}
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      >
                        {showAzureSpeechKey ? (
                          <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </div>

                    <select
                      id="personal-azure-speech-region"
                      data-testid="personal-azure-speech-region-select"
                      aria-label="Azure Speech Region"
                      value={azureSpeechRegionInput}
                      onChange={(e) => {
                        setAzureSpeechRegionInput(e.target.value);
                        if (azureSpeechError) setAzureSpeechError(null);
                        if (azureSpeechTestFeedback) setAzureSpeechTestFeedback(null);
                      }}
                      className="w-full rounded-lg bg-white dark:bg-[#0B1120] border border-slate-300 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    >
                      {AZURE_SPEECH_REGION_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label} ({opt.id})
                        </option>
                      ))}
                      {!AZURE_SPEECH_REGION_OPTIONS.some((o) => o.id === azureSpeechRegionInput) &&
                      azureSpeechRegionInput ? (
                        <option value={azureSpeechRegionInput}>{azureSpeechRegionInput}</option>
                      ) : null}
                    </select>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      {azureSpeechError ? (
                        <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
                          {azureSpeechError}
                        </p>
                      ) : azureSpeechTestFeedback ? (
                        <p
                          data-testid="azure-speech-test-feedback"
                          className={`text-xs font-medium ${
                            azureSpeechTestFeedback.ok
                              ? 'text-emerald-700 dark:text-emerald-300'
                              : 'text-rose-600 dark:text-rose-400'
                          }`}
                        >
                          {azureSpeechTestFeedback.text}
                        </p>
                      ) : (
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          Mã hóa AES-256-GCM trong Vault, gọi thẳng Azure Speech từ trình duyệt (giọng Khmer Neural Nam/Nữ — 500k ký tự/tháng trên gói F0).
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid="test-azure-speech-button"
                        disabled={isTestingAzureSpeech}
                        onClick={() => void handleTestAzureSpeech()}
                        title="Kiểm tra danh sách giọng Khmer qua /voices/list (0 ký tự tính phí)"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 text-xs font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        {isTestingAzureSpeech ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        ) : null}
                        <span>{isTestingAzureSpeech ? 'Đang thử...' : 'Kiểm tra (0 ký tự)'}</span>
                      </button>
                      <button
                        type="submit"
                        data-testid="save-azure-speech-button"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold transition-colors whitespace-nowrap"
                      >
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        Lưu Azure TTS
                      </button>
                      {hasPersonalAzureSpeech ? (
                        <button
                          type="button"
                          data-testid="delete-azure-speech-button"
                          onClick={handleClearAzureSpeech}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 text-xs font-semibold transition-colors whitespace-nowrap"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          Xóa
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {hasPersonalAzureSpeech ? (
                    <label
                      data-testid="prefer-personal-azure-tts-toggle"
                      className="mt-1 flex items-start gap-2 rounded-lg bg-cyan-500/8 border border-cyan-500/20 px-2.5 py-2 text-[11px] text-slate-700 dark:text-slate-200 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={preferPersonalAzureTts}
                        onChange={(e) => handleTogglePreferPersonalAzure(e.target.checked)}
                        className="mt-0.5 rounded border-slate-300 dark:border-slate-600 accent-cyan-600"
                      />
                      <span>
                        <strong className="text-cyan-800 dark:text-[#22D3EE]">
                          Ưu tiên Azure Speech F0 cá nhân cho TTS tiếng Khmer
                        </strong>{' '}
                        (tiết kiệm 100% lượt Gemini TTS RPD; đồng bộ theo tài khoản. Khi tắt, Gemini TTS chạy trước và Azure Speech cá nhân tự động cứu hộ khi Gemini TTS chạm 429).
                      </span>
                    </label>
                  ) : null}
                </form>
              ) : null}
            </div>
          ) : null}

          {/* Daily Free Quota & Gemini Offloading Telemetry Panel */}
          <div
            data-testid="daily-quota-telemetry-panel"
            className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-white/[0.02] p-3 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <Gauge
                  className="w-4 h-4 text-cyan-600 dark:text-[#22D3EE] shrink-0"
                  aria-hidden="true"
                />
                <span className="text-xs font-extrabold text-slate-900 dark:text-white">
                  Đo Quota Ngày &amp; Giảm Tải Gemini
                </span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-cyan-500/10 border border-cyan-500/25 text-cyan-800 dark:text-[#22D3EE] text-[10px] font-mono tabular-nums font-semibold">
                  <Clock className="w-3 h-3" aria-hidden="true" />
                  Reset 00:00 PT · còn {formatCountdownMs(dailyQuotaSnapshot.msUntilReset)}
                </span>
              </div>

              <button
                type="button"
                data-testid="reset-daily-quota-button"
                onClick={() => {
                  resetDailyQuotaTracker(Date.now());
                  onNotify('info', 'Đã đặt lại bộ đếm quota ngày cục bộ');
                }}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 dark:border-white/10 hover:bg-slate-200/70 dark:hover:bg-white/10 text-[11px] font-semibold text-slate-600 dark:text-slate-300 transition-colors"
              >
                <RotateCcw className="w-3 h-3" aria-hidden="true" />
                <span>Đặt lại bộ đếm</span>
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200/80 dark:border-white/10 px-2.5 py-2">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Gemini hôm nay
                </div>
                <div className="mt-0.5 text-sm font-extrabold font-mono tabular-nums text-slate-900 dark:text-white">
                  {dailyQuotaSnapshot.geminiCallsToday}
                  <span className="ml-1.5 text-[10px] font-semibold text-cyan-700 dark:text-[#22D3EE]">
                    {dailyQuotaSnapshot.geminiRpmLast60s} RPM
                  </span>
                </div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {dailyQuotaSnapshot.gemini429Today > 0 ? (
                    <span className="text-amber-700 dark:text-amber-300 font-semibold">
                      {dailyQuotaSnapshot.gemini429Today} lần 429
                    </span>
                  ) : (
                    '0 lần 429'
                  )}
                </div>
              </div>

              <div className="rounded-lg bg-white dark:bg-[#0B1120] border border-emerald-500/25 px-2.5 py-2">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
                  Giảm tải Gemini
                </div>
                <div className="mt-0.5 text-sm font-extrabold font-mono tabular-nums text-emerald-700 dark:text-emerald-300">
                  {dailyQuotaSnapshot.totalSavedFromGemini}
                  <span className="ml-1.5 text-[10px] font-bold">
                    ({dailyQuotaSnapshot.offloadRatioPct}%)
                  </span>
                </div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                  Lượt không tốn RPD Gemini
                </div>
              </div>

              <div className="rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200/80 dark:border-white/10 px-2.5 py-2">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Groq miễn phí
                </div>
                <div className="mt-0.5 text-sm font-extrabold font-mono tabular-nums text-slate-900 dark:text-white">
                  {dailyQuotaSnapshot.providers.groqStt.ok + dailyQuotaSnapshot.providers.groqLlm.ok}
                </div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {dailyQuotaSnapshot.providers.groqStt.ok} STT · {dailyQuotaSnapshot.providers.groqLlm.ok} LLM
                </div>
              </div>

              <div className="rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200/80 dark:border-white/10 px-2.5 py-2">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Cache &amp; Azure F0
                </div>
                <div className="mt-0.5 text-sm font-extrabold font-mono tabular-nums text-slate-900 dark:text-white">
                  {dailyQuotaSnapshot.cacheSavedToday +
                    dailyQuotaSnapshot.providers.azureTranslate.ok +
                    dailyQuotaSnapshot.providers.azureSpeech.ok}
                </div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {dailyQuotaSnapshot.cacheSavedToday} Cache ·{' '}
                  {dailyQuotaSnapshot.providers.azureTranslate.ok +
                    dailyQuotaSnapshot.providers.azureSpeech.ok}{' '}
                  Azure
                </div>
              </div>
            </div>

            {dailyQuotaSnapshot.models.length > 0 ? (
              <div className="space-y-1.5 pt-1 border-t border-slate-200/70 dark:border-white/10">
                <div className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Chi tiết theo model Gemini (ước tính RPD tham chiếu / 1 key)
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {dailyQuotaSnapshot.models.slice(0, 6).map((m) => {
                    const barColor =
                      m.usagePct >= 85
                        ? 'bg-rose-500'
                        : m.usagePct >= 60
                          ? 'bg-amber-500'
                          : 'bg-emerald-500';
                    return (
                      <div
                        key={m.model}
                        className="rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200/70 dark:border-white/10 px-2.5 py-1.5 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-mono font-semibold text-slate-800 dark:text-slate-200 truncate">
                            {m.model}
                          </span>
                          <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300 shrink-0">
                            {m.ok}/{m.estimatedRpdCap}
                            {m.rateLimited429 > 0 ? (
                              <span className="ml-1 text-amber-700 dark:text-amber-300 font-bold">
                                ({m.rateLimited429}×429)
                              </span>
                            ) : null}
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${barColor}`}
                            style={{ width: `${Math.max(4, Math.min(100, m.usagePct))}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <p className="text-[10px] text-slate-500 dark:text-slate-400 leading-relaxed">
              Số liệu đếm các lượt gọi từ ứng dụng này trong ngày Pacific ({dailyQuotaSnapshot.pacificDate}); mức RPD tham chiếu chỉ mang tính ước lượng vì Google Gemini không trả quota thực tế qua API key.
            </p>
          </div>

          {/* Compact Capacity + Auto-Rotate Row */}
          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-2.5">
            <div
              data-testid="key-pool-capacity-banner"
              className={`rounded-xl px-3 py-2 border flex items-center gap-2 text-xs ${
                capacityEstimate.readyKeys > 0
                  ? 'bg-emerald-500/8 dark:bg-emerald-500/10 border-emerald-500/30 text-emerald-900 dark:text-emerald-200'
                  : 'bg-amber-500/10 border-amber-500/35 text-amber-900 dark:text-amber-200'
              }`}
            >
              <Gauge className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="font-semibold text-[11px] leading-snug">
                {capacityEstimate.summaryText}
              </span>
            </div>

            <label className="flex items-center justify-between gap-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/45 border border-slate-200 dark:border-white/10 px-3 py-2 cursor-pointer">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-800 dark:text-slate-100 min-w-0">
                <RefreshCw
                  className="w-3.5 h-3.5 text-cyan-600 dark:text-[#22D3EE] shrink-0"
                  aria-hidden="true"
                />
                <span className="truncate">Tự động xoay vòng khi gặp lỗi 429 / 403</span>
              </div>
              <input
                type="checkbox"
                checked={apiKeyState.autoRotateOn429}
                onChange={(e) => onToggleAutoRotate(e.target.checked)}
                className="h-3.5 w-3.5 accent-cyan-500 rounded shrink-0"
              />
            </label>
          </div>

          {/* Show a quota advisory when a batch is stopped by 429 */}
          {showSharedQuotaWarning ? (
            <div
              data-testid="api-key-shared-quota-warning"
              className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 flex items-start gap-2 text-[11px] text-amber-900 dark:text-amber-200"
            >
              <AlertTriangle
                className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="space-y-0.5 leading-snug">
                <p>
                  Có lỗi 429 khi kiểm tra. Hạn mức Gemini tính theo project và model; không reset trạng thái để thử lại liên tục. Kiểm tra quota thực tế trong Google AI Studio.
                </p>
              </div>
            </div>
          ) : null}

          {/* Compact Batch Test Progress Bar */}
          {batchProgress ? (
            <div
              data-testid="batch-key-test-progress"
              className="rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-white/10 px-3.5 py-2 space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-slate-700 dark:text-slate-200">
                  {isBatchTesting
                    ? `Đang kiểm tra ${batchTestModeLabel === 'errors' ? 'Key lỗi' : 'tuần tự giãn nhịp (dừng khi 429)'}: ${batchProgress.completed}/${batchProgress.total} Key`
                    : `Kết quả kiểm tra (${batchProgress.completed}/${batchProgress.total} Key):`}
                </span>
                <div className="flex items-center gap-2 font-mono tabular-nums">
                  <span className="text-emerald-600 dark:text-emerald-400">
                    Sẵn sàng: {batchProgress.ready}
                  </span>
                  <span className="text-amber-600 dark:text-amber-400">
                    429: {batchProgress.cooldown}
                  </span>
                  <span className="text-rose-600 dark:text-rose-400">
                    Hỏng: {batchProgress.invalid}
                  </span>
                  {batchProgress.skipped > 0 ? (
                    <span className="text-slate-600 dark:text-slate-300">
                      Tạm lỗi/Bỏ qua: {batchProgress.skipped}
                    </span>
                  ) : null}
                  {isBatchTesting ? (
                    <button
                      type="button"
                      onClick={() => batchAbortRef.current?.abort()}
                      className="ml-1 text-rose-600 dark:text-rose-400 hover:underline font-sans font-semibold"
                    >
                      Dừng
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setBatchProgress(null)}
                      aria-label="Ẩn thanh kết quả kiểm tra"
                      className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
              <progress
                value={batchProgress.completed}
                max={Math.max(1, batchProgress.total)}
                aria-label="Tiến độ kiểm tra hàng loạt API Key"
                className={`block w-full h-1.5 rounded-full overflow-hidden [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-slate-200 dark:[&::-webkit-progress-bar]:bg-slate-700 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:transition-all ${
                  isBatchTesting
                    ? '[&::-webkit-progress-value]:bg-cyan-500 [&::-moz-progress-bar]:bg-cyan-500'
                    : '[&::-webkit-progress-value]:bg-emerald-500 [&::-moz-progress-bar]:bg-emerald-500'
                }`}
              />
            </div>
          ) : null}

          {/* Compact Key List (7–10 keys visible per screen) */}
          <div className="space-y-1.5" data-testid="api-key-list">
            {showSystemRow
              ? renderCompactRow({
                  id: SYSTEM_KEY_ID,
                  label: isAdmin ? 'Key mặc định của hệ thống' : 'Kho API dùng thử hệ thống',
                  hoverTitle: !isAdmin
                    ? 'Tài khoản dùng thử sử dụng Kho API chung trên máy chủ'
                    : hasSystemEnvKey
                      ? 'Sử dụng GEMINI_API_KEY cấu hình sẵn trên máy chủ'
                      : 'Chưa phát hiện biến môi trường GEMINI_API_KEY trên máy chủ',
                  rawKey: null,
                  poolStatus: apiKeyState.systemKeyMeta?.status ?? 'ready',
                  cooldownUntil: apiKeyState.systemKeyMeta?.cooldownUntil,
                  lastError: apiKeyState.systemKeyMeta?.lastError,
                  isSystem: true,
                })
              : null}

            {filteredCustomKeys.map((entry) =>
              renderCompactRow({
                id: entry.item.id,
                label: entry.item.label,
                hoverTitle:
                  'Sẵn sàng thay thế tự động khi Key khác chạm giới hạn 429',
                maskedKey: entry.maskedKey,
                rawKey: entry.item.key,
                poolStatus: entry.item.status,
                cooldownUntil: entry.item.cooldownUntil,
                lastError: entry.item.lastError,
                modelCooldowns: entry.item.modelCooldowns,
                customIndex: entry.index,
                customTotal: apiKeyState.keys.length,
              })
            )}

            {visibleRowCount === 0 ? (
              <div
                data-testid="api-key-empty-filter"
                className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 bg-slate-50/70 dark:bg-[#0D1629]/50 px-4 py-5 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <span className="text-slate-600 dark:text-slate-300 font-medium">
                  Không tìm thấy Key nào khớp bộ lọc hoặc từ khóa hiện tại.
                </span>
                <button
                  type="button"
                  data-testid="api-key-reset-filter-button"
                  onClick={() => {
                    setStatusFilter('all');
                    setSearchQuery('');
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Xem tất cả Key</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>

        {/* ================= STICKY FOOTER ================= */}
        <div
          data-testid="api-key-modal-footer"
          className="shrink-0 px-4 sm:px-5 py-2.5 border-t border-slate-200 dark:border-white/10 bg-slate-50/95 dark:bg-[#0D1629] flex flex-wrap items-center justify-between gap-2 text-[11px]"
        >
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            <span
              data-testid="api-key-footer-count"
              title={
                apiKeyState.keys.length > 0 && hasSystemEnvKey
                  ? `Danh sách gồm ${apiKeyState.keys.length} Key cá nhân và 1 dòng Key Hệ thống dự phòng.`
                  : undefined
              }
              className="font-mono tabular-nums font-bold text-slate-800 dark:text-slate-100"
            >
              {apiKeyState.keys.length > 0 && hasSystemEnvKey
                ? `Hiển thị ${footerVisibleCount} / ${totalPoolRows} dòng (${apiKeyState.keys.length} Key cá nhân + 1 Hệ thống)`
                : `Hiển thị ${footerVisibleCount} / ${totalPoolRows} Key`}
            </span>

            <span
              data-testid="modal-key-sync-status"
              className="hidden sm:inline-flex items-center gap-1.5 text-slate-500 dark:text-slate-400 truncate"
            >
              {syncState === 'syncing' ? (
                <Loader2 className="w-3 h-3 animate-spin text-cyan-500 shrink-0" aria-hidden="true" />
              ) : (
                <ShieldCheck className="w-3 h-3 text-emerald-500 shrink-0" aria-hidden="true" />
              )}
              <span>
                {syncState === 'syncing'
                  ? 'Đang đồng bộ mã hóa AES-GCM...'
                  : authMode === 'supabase'
                    ? 'Đồng bộ Cloud AES-GCM'
                    : 'Lưu mã hóa AES-GCM cục bộ'}
              </span>
            </span>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors"
          >
            Đóng
          </button>
        </div>
      </div>
    </div>
  );
};
