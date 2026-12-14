import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Clock,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  ListPlus,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AccountSyncState,
  ApiKeyState,
  AuthBackendMode,
  KeyEffectiveVisualState,
  KeyPoolStatus,
  ModelPriorityMode,
  StoredApiKey,
} from '../types';
import {
  buildApiKeysBackupJson,
  DEFAULT_COOLDOWN_SEC,
  formatCountdownMs,
  getKeyVisualState,
  maskApiKey,
  parseApiKeysBackupJson,
  parseBulkApiKeys,
  summarizePoolHealth,
  SYSTEM_KEY_ID,
} from '../utils/apiKeyManager';
import {
  clearAllKeyModelQuotas,
  clearKeyModelQuotasForKey,
  getKeyTierBadgeStatus,
  MODEL_PRIORITY_MODE_OPTIONS,
  subscribeKeyModelQuotas,
  type KeyTierBadgeStatus,
} from '../utils/geminiModelSelector';
import { testGeminiApiKey } from '../services/studioApi';

export type ApiKeyModalTab = 'single' | 'bulk';

interface ApiKeyManagerModalProps {
  open: boolean;
  initialTab?: ApiKeyModalTab;
  onClose: () => void;
  apiKeyState: ApiKeyState;
  hasSystemEnvKey: boolean;
  onAddKey: (label: string, key: string) => void;
  onBulkAddKeys: (
    added: StoredApiKey[],
    options?: { autoRotateOn429?: boolean; activateFirstIfSystemInactive?: boolean }
  ) => void;
  onSelectActiveKey: (keyId: string) => void;
  onDeleteKey: (keyId: string) => void;
  onRenameKey?: (keyId: string, nextLabel: string) => void;
  onMoveKey?: (keyId: string, direction: 'up' | 'down') => void;
  onToggleAutoRotate: (enabled: boolean) => void;
  onUpdateKeyStatus: (
    keyId: string,
    status: KeyPoolStatus,
    options?: { cooldownUntil?: number; lastError?: string }
  ) => void;
  onResetAllStatuses: () => void;
  modelPriorityMode?: ModelPriorityMode;
  onChangeModelPriorityMode?: (mode: ModelPriorityMode) => void;
  syncState?: AccountSyncState;
  authMode?: AuthBackendMode;
  onNotify: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

const STATE_STYLES: Record<
  KeyEffectiveVisualState,
  {
    cardClass: string;
    dotClass: string;
    badgeClass: string;
    badgeLabel: string;
  }
> = {
  active: {
    cardClass:
      'bg-blue-500/8 dark:bg-blue-500/10 border-blue-500/50 dark:border-blue-400/50',
    dotClass: 'bg-blue-500',
    badgeClass:
      'bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30',
    badgeLabel: 'Đang dùng',
  },
  ready: {
    cardClass:
      'bg-white dark:bg-slate-950/60 border-slate-200 dark:border-white/10',
    dotClass: 'bg-emerald-500',
    badgeClass:
      'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30',
    badgeLabel: 'Sẵn sàng',
  },
  cooldown: {
    cardClass:
      'bg-orange-500/8 dark:bg-orange-500/10 border-orange-500/45 dark:border-orange-400/45',
    dotClass: 'bg-orange-500',
    badgeClass:
      'bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/35',
    badgeLabel: 'Đang nghỉ / Hết lượt',
  },
  invalid: {
    cardClass:
      'bg-slate-100/90 dark:bg-slate-900/90 border-slate-300 dark:border-slate-700/80 opacity-85',
    dotClass: 'bg-slate-400 dark:bg-slate-500',
    badgeClass:
      'bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-300 dark:border-slate-700',
    badgeLabel: 'Key lỗi',
  },
};

export const ApiKeyManagerModal: React.FC<ApiKeyManagerModalProps> = ({
  open,
  initialTab = 'single',
  onClose,
  apiKeyState,
  hasSystemEnvKey,
  onAddKey,
  onBulkAddKeys,
  onSelectActiveKey,
  onDeleteKey,
  onRenameKey,
  onMoveKey,
  onToggleAutoRotate,
  onUpdateKeyStatus,
  onResetAllStatuses,
  modelPriorityMode = 'smart_auto',
  onChangeModelPriorityMode,
  syncState = 'synced',
  authMode = 'local',
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<ApiKeyModalTab>(initialTab);
  const [labelInput, setLabelInput] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [showKeyInput, setShowKeyInput] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Bulk import state
  const [bulkInput, setBulkInput] = useState('');
  const [bulkFeedback, setBulkFeedback] = useState<string | null>(null);

  // Inline rename state
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');

  // Testing & ticking clock for live cooldown countdowns
  const [testingKeyId, setTestingKeyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [quotaVersion, setQuotaVersion] = useState<number>(0);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setNowMs(Date.now());
      setFormError(null);
      setBulkFeedback(null);
    }
  }, [open, initialTab]);

  // Subscribe to per-(Key + Model) quota changes + tick every second while modal is open
  useEffect(() => {
    if (!open) return;
    const unsubscribe = subscribeKeyModelQuotas(() => {
      setQuotaVersion((v) => v + 1);
      setNowMs(Date.now());
    });
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const poolSummary = useMemo(
    () => summarizePoolHealth(apiKeyState, nowMs),
    [apiKeyState, nowMs]
  );

  const hasAnyPerModelCooldown = useMemo(() => {
    void quotaVersion;
    const allIds: Array<{ id: string; status: KeyPoolStatus; cooldownUntil?: number }> = [
      {
        id: SYSTEM_KEY_ID,
        status: apiKeyState.systemKeyMeta?.status ?? 'ready',
        cooldownUntil: apiKeyState.systemKeyMeta?.cooldownUntil,
      },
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
  }, [apiKeyState, nowMs, quotaVersion]);

  const bulkNonEmptyLineCount = useMemo(
    () =>
      bulkInput
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean).length,
    [bulkInput]
  );

  if (!open) return null;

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
    setShowKeyInput(false);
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

      if (parsed.added.length === 0) {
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
      const note =
        parsed.duplicateCount > 0
          ? `Đã lọc bỏ ${parsed.duplicateCount} key trùng lặp.`
          : 'Đã lưu toàn bộ vào trình duyệt.';
      onNotify('success', `Đã khôi phục ${parsed.added.length} API Key từ JSON`, note);
    } catch {
      onNotify('error', 'Đọc file sao lưu thất bại', 'Vui lòng chọn file .json hợp lệ.');
    }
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

  const handleTestKey = async (
    keyId: string,
    rawKey: string | null,
    displayName: string
  ) => {
    setTestingKeyId(keyId);
    try {
      const res = await testGeminiApiKey(rawKey);
      if (res.ok) {
        onUpdateKeyStatus(keyId, 'ready');
        onNotify('success', `${displayName} sẵn sàng hoạt động`, res.message);
      } else if (res.isRateLimit) {
        const waitSec = res.retryAfterSec ?? DEFAULT_COOLDOWN_SEC;
        onUpdateKeyStatus(keyId, 'cooldown', {
          cooldownUntil: Date.now() + waitSec * 1000,
          lastError: res.error,
        });
        onNotify(
          'warning',
          `${displayName} đang hết lượt (429)`,
          `Tạm nghỉ ${formatCountdownMs(waitSec * 1000)} trước khi xoay lại.`
        );
      } else if (res.isInvalidKey) {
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

  const renderStatusCard = (params: {
    id: string;
    label: string;
    subtitle: string;
    maskedKey?: string;
    rawKey: string | null;
    poolStatus: KeyPoolStatus;
    cooldownUntil?: number;
    lastError?: string;
    isSystem?: boolean;
    customIndex?: number;
    customTotal?: number;
  }) => {
    const isActive = apiKeyState.activeKeyId === params.id;
    const isTesting = testingKeyId === params.id;
    const isEditingName = editingKeyId === params.id;
    const visualState = getKeyVisualState(
      isActive,
      params.poolStatus,
      params.cooldownUntil,
      nowMs
    );
    const style = STATE_STYLES[visualState];
    const remainingMs =
      visualState === 'cooldown' && params.cooldownUntil
        ? Math.max(0, params.cooldownUntil - nowMs)
        : 0;
    const proBadge: KeyTierBadgeStatus = getKeyTierBadgeStatus(
      params.id,
      'pro',
      params.poolStatus,
      params.cooldownUntil,
      nowMs
    );
    const flashBadge: KeyTierBadgeStatus = getKeyTierBadgeStatus(
      params.id,
      'flash',
      params.poolStatus,
      params.cooldownUntil,
      nowMs
    );
    const hasTierWarning = proBadge.state !== 'ready' || flashBadge.state !== 'ready';

    const renderTierBadge = (tierName: 'Pro' | 'Flash', badge: KeyTierBadgeStatus) => {
      const colorClass =
        badge.state === 'ready'
          ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
          : badge.state === 'cooldown'
            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35'
            : 'bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700';
      return (
        <span
          data-testid={`key-tier-badge-${tierName.toLowerCase()}`}
          data-tier-state={badge.state}
          title={badge.reason || `${tierName}: ${badge.label}`}
          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-semibold tabular-nums ${colorClass}`}
        >
          <span className="font-bold">{tierName}:</span>
          {badge.state === 'cooldown' && badge.remainingMs > 0 ? (
            <>
              <Clock className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
              <span>Nghỉ {formatCountdownMs(badge.remainingMs)}</span>
            </>
          ) : badge.state === 'ready' ? (
            <span>Sẵn sàng</span>
          ) : badge.state === 'unavailable' ? (
            <span>Không hỗ trợ</span>
          ) : (
            <span>Key lỗi</span>
          )}
        </span>
      );
    };

    const commitRename = () => {
      const cleaned = editingLabel.trim().slice(0, 60);
      if (cleaned && onRenameKey) {
        onRenameKey(params.id, cleaned);
      }
      setEditingKeyId(null);
      setEditingLabel('');
    };

    return (
      <div
        key={params.id}
        data-testid={params.isSystem ? 'system-api-key-row' : 'custom-api-key-row'}
        data-key-state={visualState}
        className={`rounded-xl border px-3.5 py-3 flex flex-wrap items-center justify-between gap-2.5 transition-colors ${style.cardClass}`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${style.dotClass}`}
              aria-hidden="true"
            />
            {isEditingName ? (
              <div className="inline-flex items-center gap-1">
                <input
                  type="text"
                  value={editingLabel}
                  onChange={(e) => setEditingLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitRename();
                    } else if (e.key === 'Escape') {
                      setEditingKeyId(null);
                    }
                  }}
                  aria-label="Sửa tên gợi nhớ cho Key"
                  data-testid="rename-api-key-input"
                  autoFocus
                  className="w-36 rounded-md bg-white dark:bg-slate-950 border border-blue-500 px-2 py-0.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={commitRename}
                  aria-label="Lưu tên Key"
                  data-testid="save-rename-api-key-button"
                  className="p-1 rounded bg-blue-600 hover:bg-blue-500 text-white"
                >
                  <Check className="w-3 h-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setEditingKeyId(null)}
                  aria-label="Hủy sửa tên Key"
                  className="p-1 rounded bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            ) : (
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                {params.label}
              </span>
            )}
            {params.maskedKey ? (
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                {params.maskedKey}
              </span>
            ) : null}
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold ${style.badgeClass}`}
            >
              {visualState === 'cooldown' ? (
                <>
                  <Clock className="w-2.5 h-2.5" aria-hidden="true" />
                  Đang nghỉ · {formatCountdownMs(remainingMs)}
                </>
              ) : visualState === 'active' ? (
                <>
                  <Check className="w-2.5 h-2.5" aria-hidden="true" />
                  Đang dùng
                </>
              ) : (
                style.badgeLabel
              )}
            </span>
          </div>

          {/* Dual Independent Pro & Flash Quota Badges */}
          <div className="mt-1.5 pl-4 flex flex-wrap items-center gap-1.5">
            {renderTierBadge('Pro', proBadge)}
            {renderTierBadge('Flash', flashBadge)}
          </div>

          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 pl-4">
            {visualState === 'cooldown'
              ? `Hết lượt (429) — Tự động mở lại sau ${formatCountdownMs(remainingMs)}.`
              : visualState === 'invalid'
                ? params.lastError ||
                  'Lỗi 401/403 (sai key hoặc chưa bật quyền) — Tự động bỏ qua khi xoay vòng.'
                : params.subtitle}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {(visualState === 'cooldown' || visualState === 'invalid' || hasTierWarning) ? (
            <button
              type="button"
              onClick={() => {
                clearKeyModelQuotasForKey(params.id);
                onUpdateKeyStatus(params.id, 'ready');
                onNotify('info', `Đã reset trạng thái "${params.label}"`, 'Cả tầng Pro và Flash của Key đã sẵn sàng xoay vòng trở lại.');
              }}
              aria-label={`Reset trạng thái ${params.label}`}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-orange-500/35 bg-orange-500/10 hover:bg-orange-500/20 text-orange-700 dark:text-orange-300 text-[11px] font-semibold transition-colors"
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              Reset trạng thái
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => handleTestKey(params.id, params.rawKey, params.label)}
            disabled={isTesting}
            aria-label={`Kiểm tra Key ${params.label}`}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-[11px] font-medium text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors"
          >
            {isTesting ? (
              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
            ) : visualState === 'ready' || visualState === 'active' ? (
              <CheckCircle2 className="w-3 h-3 text-emerald-500" aria-hidden="true" />
            ) : visualState === 'invalid' ? (
              <XCircle className="w-3 h-3 text-slate-400" aria-hidden="true" />
            ) : null}
            Kiểm tra Key
          </button>

          {!isActive && visualState !== 'invalid' ? (
            <button
              type="button"
              onClick={() => onSelectActiveKey(params.id)}
              aria-label={`Chọn ${params.label} làm Key đang dùng`}
              className="px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-[11px] font-semibold transition-colors"
            >
              Dùng Key này
            </button>
          ) : null}

          {!params.isSystem && onMoveKey && (params.customTotal ?? 0) > 1 ? (
            <div className="inline-flex items-center gap-0.5">
              <button
                type="button"
                disabled={(params.customIndex ?? 0) === 0}
                onClick={() => onMoveKey(params.id, 'up')}
                aria-label={`Đưa Key ${params.label} lên trên`}
                title="Đưa lên trên"
                data-testid="move-api-key-up-button"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-30 transition-colors"
              >
                <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={(params.customIndex ?? 0) >= (params.customTotal ?? 1) - 1}
                onClick={() => onMoveKey(params.id, 'down')}
                aria-label={`Đưa Key ${params.label} xuống dưới`}
                title="Đưa xuống dưới"
                data-testid="move-api-key-down-button"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-30 transition-colors"
              >
                <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {!params.isSystem && onRenameKey ? (
            <button
              type="button"
              onClick={() => {
                setEditingKeyId(params.id);
                setEditingLabel(params.label);
              }}
              aria-label={`Sửa tên Key ${params.label}`}
              title="Sửa tên gợi nhớ"
              data-testid="rename-api-key-button"
              className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-blue-500/10 transition-colors"
            >
              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          ) : null}

          {!params.isSystem ? (
            <button
              type="button"
              onClick={() => onDeleteKey(params.id)}
              aria-label={`Xóa Key ${params.label}`}
              title="Xóa Key"
              className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-500/10 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="api-key-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-white/10 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-600 dark:text-blue-400 shrink-0">
                <KeyRound className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2
                  id="api-key-modal-title"
                  className="text-base font-bold text-slate-900 dark:text-slate-100 truncate"
                >
                  Kho API Key &amp; Tự động xoay vòng (Auto-Failover)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Lưu sẵn nhiều Gemini API Key — tự đổi Key chạy tiếp liền mạch khi chạm lỗi 429
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng hộp thoại Quản lý API Key"
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
              {syncState === 'syncing' ? (
                <Loader2
                  className="w-3.5 h-3.5 animate-spin text-cyan-600 dark:text-cyan-400 shrink-0"
                  aria-hidden="true"
                />
              ) : (
                <ShieldCheck
                  className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                  aria-hidden="true"
                />
              )}
              <span data-testid="modal-key-sync-status">
                {syncState === 'syncing'
                  ? 'Đang đồng bộ mã hóa AES-GCM theo tài khoản...'
                  : authMode === 'supabase'
                    ? 'Đã đồng bộ Cloud (Mã hóa AES-GCM theo tài khoản)'
                    : 'Mã hóa AES-GCM & lưu cô lập theo tài khoản cục bộ'}
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleExportBackup}
                title="Xuất danh sách API Key ra file .json"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Sao lưu (.json)
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  restoreInputRef.current?.click();
                }}
                title="Khôi phục danh sách API Key từ file .json"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                Khôi phục (.json)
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
            </div>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="p-5 space-y-4 overflow-y-auto studio-scroll">

          {/* Add / Bulk Import Card with Tabs */}
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-white/10 overflow-hidden">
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
                className={`px-4 py-2.5 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors border-b-2 ${
                  activeTab === 'single'
                    ? 'border-blue-500 text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-900/80'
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
                className={`px-4 py-2.5 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors border-b-2 ${
                  activeTab === 'bulk'
                    ? 'border-blue-500 text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-900/80'
                    : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                <ListPlus className="w-3.5 h-3.5" aria-hidden="true" />
                Nhập danh sách hàng loạt
              </button>
            </div>

            {activeTab === 'single' ? (
              <form onSubmit={handleSingleSubmit} className="p-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
                      className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-blue-500"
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
                        className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-3 pr-9 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-blue-500"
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
                  <p role="alert" className="text-xs text-red-500 dark:text-red-400">
                    {formError}
                  </p>
                ) : null}

                <div className="flex justify-end">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    Lưu &amp; Thêm vào danh sách
                  </button>
                </div>
              </form>
            ) : (
              <div className="p-4 space-y-3">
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
                  rows={5}
                  value={bulkInput}
                  onChange={(e) => {
                    setBulkInput(e.target.value);
                    if (bulkFeedback) setBulkFeedback(null);
                  }}
                  placeholder={
                    'Hỗ trợ cả 2 định dạng (mỗi dòng 1 key):\nAIzaSyA1b2C3d4E5f6G7h8I9j0...\nKey Gmail 2 | AIzaSyX9y8Z7w6V5u4T3s2R1q0...\nProject Studio | AIzaSyM4n5B6v7C8x9Z0a1S2d3...'
                  }
                  className="w-full rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3.5 py-2.5 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-blue-500 resize-y leading-relaxed"
                />

                {bulkFeedback ? (
                  <p role="alert" className="text-xs text-orange-600 dark:text-orange-400">
                    {bulkFeedback}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Tự động lọc dòng trống, lọc trùng key và lưu bền vững vào localStorage.
                  </span>
                  <button
                    type="button"
                    onClick={handleBulkSave}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition-colors"
                  >
                    <ListPlus className="w-3.5 h-3.5" aria-hidden="true" />
                    Lưu danh sách Key
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Auto-Rotate Failover Toggle */}
          <label className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-white/10 px-4 py-3 cursor-pointer">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                <RefreshCw
                  className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0"
                  aria-hidden="true"
                />
                <span>Tự động xoay vòng Key khi gặp lỗi 429 / hết lượt</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                Đánh dấu Key hết lượt tạm nghỉ, tự bỏ qua Key lỗi (400/403) và chạy lại ngay đúng câu lệnh bằng Key sẵn sàng kế tiếp.
              </p>
            </div>
            <input
              type="checkbox"
              checked={apiKeyState.autoRotateOn429}
              onChange={(e) => onToggleAutoRotate(e.target.checked)}
              className="h-4 w-4 accent-blue-600 rounded shrink-0"
            />
          </label>

          {/* 3-Mode Pro-Priority Model Strategy Selector */}
          <div
            data-testid="model-priority-selector"
            className="rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-white/10 p-3.5 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-slate-100">
                  Chế độ ưu tiên Model AI (Phân tích Video &amp; Giọng đọc TTS)
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Tách biệt hạn mức theo từng cặp (API Key + Model) — hết Pro trên Key #1 sẽ xoay sang Key #2 giữ nguyên Pro.
                </p>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2" role="radiogroup" aria-label="Chế độ ưu tiên Model AI">
              {MODEL_PRIORITY_MODE_OPTIONS.map((opt) => {
                const selected = modelPriorityMode === opt.id;
                return (
                  <label
                    key={opt.id}
                    data-testid={`model-priority-option-${opt.id}`}
                    className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 cursor-pointer transition-colors ${
                      selected
                        ? 'bg-blue-500/10 dark:bg-blue-500/15 border-blue-500/60 dark:border-blue-400/60'
                        : 'bg-white dark:bg-slate-900/60 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
                    }`}
                  >
                    <input
                      type="radio"
                      name="model-priority-mode"
                      value={opt.id}
                      checked={selected}
                      onChange={() => onChangeModelPriorityMode?.(opt.id)}
                      className="mt-0.5 h-3.5 w-3.5 accent-blue-600 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {opt.title}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            opt.id === 'pro_only'
                              ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                              : opt.id === 'pro_first'
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                          }`}
                        >
                          {opt.badge}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                        {opt.description}
                      </p>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Pool Health Summary + List */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-semibold text-slate-800 dark:text-slate-200">
                  Kho API Key ({poolSummary.total})
                </span>
                <span className="text-[11px] px-2 py-0.5 rounded-md bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium">
                  Sẵn sàng: {poolSummary.ready}
                </span>
                {poolSummary.cooldown > 0 ? (
                  <span className="text-[11px] px-2 py-0.5 rounded-md bg-orange-500/15 text-orange-700 dark:text-orange-300 font-medium">
                    Đang nghỉ: {poolSummary.cooldown}
                  </span>
                ) : null}
                {poolSummary.invalid > 0 ? (
                  <span className="text-[11px] px-2 py-0.5 rounded-md bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400 font-medium">
                    Key lỗi: {poolSummary.invalid}
                  </span>
                ) : null}
              </div>

              {poolSummary.cooldown > 0 || poolSummary.invalid > 0 || hasAnyPerModelCooldown ? (
                <button
                  type="button"
                  onClick={() => {
                    clearAllKeyModelQuotas();
                    onResetAllStatuses();
                    onNotify('info', 'Đã reset toàn bộ trạng thái kho Key', 'Cả hạn mức Pro & Flash của tất cả Key đã trở về trạng thái Sẵn sàng.');
                  }}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                >
                  <RotateCcw className="w-3 h-3" aria-hidden="true" />
                  Reset tất cả
                </button>
              ) : (
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Xanh dương: Đang dùng · Xanh lá: Sẵn sàng
                </span>
              )}
            </div>

            <div className="space-y-2" data-testid="api-key-list">
              {/* System Default Key Card */}
              {renderStatusCard({
                id: SYSTEM_KEY_ID,
                label: 'Key mặc định của hệ thống',
                subtitle: hasSystemEnvKey
                  ? 'Sử dụng GEMINI_API_KEY cấu hình sẵn trên máy chủ'
                  : 'Chưa phát hiện biến môi trường GEMINI_API_KEY trên máy chủ',
                rawKey: null,
                poolStatus: apiKeyState.systemKeyMeta?.status ?? 'ready',
                cooldownUntil: apiKeyState.systemKeyMeta?.cooldownUntil,
                lastError: apiKeyState.systemKeyMeta?.lastError,
                isSystem: true,
              })}

              {/* Custom Pool Key Cards */}
              {apiKeyState.keys.map((item, idx) =>
                renderStatusCard({
                  id: item.id,
                  label: item.label,
                  subtitle: 'Sẵn sàng thay thế tự động khi Key khác chạm giới hạn 429',
                  maskedKey: maskApiKey(item.key),
                  rawKey: item.key,
                  poolStatus: item.status,
                  cooldownUntil: item.cooldownUntil,
                  lastError: item.lastError,
                  customIndex: idx,
                  customTotal: apiKeyState.keys.length,
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
