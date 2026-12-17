import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Cloud,
  Crown,
  Eraser,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Moon,
  RefreshCw,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import type { AccountPlan, AccountSyncState, ThemeMode, UserProfile } from '../types';
import { getUserAvatarInitials } from '../utils/authCrypto';
import { evaluateCommercialAccess } from '../utils/commercialPlan';
import { updateAccountPassword } from '../services/authService';

interface AccountMenuHeaderProps {
  profile: UserProfile;
  syncState: AccountSyncState;
  lastSyncedAtIso: string | null;
  onSyncNow: () => Promise<void>;
  onOpenLicenseModal: () => void;
  onOpenClearCache?: () => void;
  onOpenDiagnosticsModal?: () => void;
  theme?: ThemeMode;
  onToggleTheme?: () => void;
  isAdmin?: boolean;
  onSignOut: () => Promise<void>;
  onNotify: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

const PLAN_LABELS: Record<AccountPlan, { label: string; className: string }> = {
  free: {
    label: 'Free',
    className: 'text-slate-600 dark:text-slate-300 bg-slate-200/80 dark:bg-slate-800',
  },
  pro: {
    label: 'Pro',
    className: 'text-amber-800 dark:text-amber-300 bg-amber-500/15',
  },
  agency: {
    label: 'Agency',
    className: 'text-cyan-800 dark:text-cyan-300 bg-cyan-500/15',
  },
};

export const AccountMenuHeader: React.FC<AccountMenuHeaderProps> = ({
  profile,
  syncState,
  lastSyncedAtIso,
  onSyncNow,
  onOpenLicenseModal,
  onOpenClearCache,
  onOpenDiagnosticsModal,
  theme = 'dark',
  onToggleTheme,
  isAdmin = false,
  onSignOut,
  onNotify,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [isUpdatingPass, setIsUpdatingPass] = useState(false);
  const [passError, setPassError] = useState<string | null>(null);
  const [passFieldErrors, setPassFieldErrors] = useState<
    Partial<Record<'currentPassword' | 'password' | 'confirmPassword', string>>
  >({});

  const menuContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const initials = getUserAvatarInitials(profile.fullName, profile.email);
  const commercialAccess = evaluateCommercialAccess(profile);
  const planBadge = commercialAccess.isAdmin
    ? {
        label: 'Admin',
        className:
          'text-amber-800 dark:text-amber-300 bg-gradient-to-r from-amber-500/20 to-cyan-500/20 border border-amber-500/30',
      }
    : commercialAccess.isLifetime
      ? {
          label: profile.plan === 'agency' ? 'AGENCY Vĩnh viễn' : 'PRO Vĩnh viễn',
          className: 'text-amber-800 dark:text-amber-300 bg-amber-500/20',
        }
      : (PLAN_LABELS[profile.plan] ?? PLAN_LABELS.free);

  const syncLabel =
    syncState === 'syncing'
      ? 'Đang đồng bộ...'
      : syncState === 'error'
        ? 'Lỗi đồng bộ Key'
        : profile.authMode === 'supabase'
          ? 'Đã đồng bộ Cloud'
          : 'Lưu cục bộ';

  const openChangePasswordModal = () => {
    setMenuOpen(false);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPassError(null);
    setPassFieldErrors({});
    setShowPasswords(false);
    setPasswordModalOpen(true);
  };

  const handleChangePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPassError(null);
    setPassFieldErrors({});
    setIsUpdatingPass(true);
    try {
      const res = await updateAccountPassword({
        userId: profile.id,
        currentPassword: profile.authMode === 'local' ? currentPassword : undefined,
        newPassword,
        confirmPassword,
      });
      if (!res.ok) {
        setPassError(res.error || 'Không thể đổi mật khẩu.');
        if (res.fieldErrors) setPassFieldErrors(res.fieldErrors);
        return;
      }
      setPasswordModalOpen(false);
      onNotify('success', 'Đã đổi mật khẩu thành công', 'Tài khoản đã được cập nhật mật khẩu mới.');
    } catch (err) {
      setPassError(err instanceof Error ? err.message : 'Lỗi kết nối khi đổi mật khẩu.');
    } finally {
      setIsUpdatingPass(false);
    }
  };

  const formattedSyncTime = lastSyncedAtIso
    ? new Date(lastSyncedAtIso).toLocaleTimeString('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : null;

  return (
    <>
      <div className="relative" ref={menuContainerRef}>
        <button
          type="button"
          data-testid="account-menu-button"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          onClick={() => setMenuOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#16213A] dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-left transition-colors max-w-[175px] 2xl:max-w-[230px]"
        >
          <span
            aria-hidden="true"
            className="w-7 h-7 rounded-lg bg-gradient-to-br from-cyan-500 to-blue-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0"
          >
            {initials}
          </span>

          <div className="min-w-0 hidden md:block">
            <div className="flex items-center gap-1 min-w-0">
              <span
                data-testid="account-display-name"
                className="text-[11px] font-semibold text-slate-800 dark:text-slate-100 truncate max-w-[76px] 2xl:max-w-[115px]"
              >
                {profile.fullName}
              </span>
              <span
                data-testid="account-plan-badge"
                className={`text-[9px] font-semibold px-1 py-0.5 rounded shrink-0 ${planBadge.className}`}
              >
                {planBadge.label}
              </span>
            </div>
            <div
              data-testid="account-sync-status"
              className="flex items-center gap-1 text-[9.5px] text-slate-500 dark:text-slate-400 leading-none mt-0.5 whitespace-nowrap"
            >
              {syncState === 'syncing' ? (
                <Loader2 className="w-2.5 h-2.5 animate-spin text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
              ) : syncState === 'error' ? (
                <AlertCircle className="w-2.5 h-2.5 text-red-500 shrink-0" aria-hidden="true" />
              ) : profile.authMode === 'supabase' ? (
                <Cloud className="w-2.5 h-2.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              ) : (
                <HardDrive className="w-2.5 h-2.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate max-w-[92px] 2xl:max-w-[130px]">{syncLabel}</span>
            </div>
          </div>

          <ChevronDown
            className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform ${
              menuOpen ? 'rotate-180' : ''
            }`}
            aria-hidden="true"
          />
        </button>

        {menuOpen ? (
          <div
            role="menu"
            data-testid="account-dropdown-menu"
            className="absolute right-0 mt-2 w-72 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-xl py-2 z-50"
          >
            {/* Profile Info */}
            <div className="px-4 py-2.5 border-b border-slate-200 dark:border-white/10 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                  {profile.fullName}
                </span>
                <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${planBadge.className}`}>
                  {planBadge.label}
                  {profile.role === 'admin' && !commercialAccess.isAdmin ? ' · Admin' : ''}
                </span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {profile.email}
              </p>
              <p className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                {commercialAccess.isLifetime
                  ? `${commercialAccess.planDisplayLabel} · Thời hạn: Vĩnh viễn`
                  : commercialAccess.planDisplayLabel}
                {!commercialAccess.isLifetime && commercialAccess.expiresAtFormatted && !commercialAccess.isAdmin
                  ? ` · Hạn: ${commercialAccess.expiresAtFormatted}`
                  : ''}
              </p>
              {profile.authMode === 'local' && profile.role === 'admin' ? (
                <p
                  data-testid="local-demo-admin-caption"
                  className="text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                >
                  Chế độ Demo Cục bộ — Đã cấp quyền Admin để test
                </p>
              ) : null}
              <div className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300 pt-1">
                {syncState === 'syncing' ? (
                  <Loader2 className="w-3 h-3 animate-spin text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                ) : syncState === 'synced' ? (
                  <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                ) : (
                  <KeyRound className="w-3 h-3 text-slate-400 shrink-0" aria-hidden="true" />
                )}
                <span>
                  {profile.authMode === 'supabase'
                    ? isAdmin
                      ? 'Đã đồng bộ Cloud (AES-GCM)'
                      : 'Đã đồng bộ Cloud'
                    : 'Lưu theo tài khoản cục bộ'}
                </span>
                {formattedSyncTime ? (
                  <span className="text-[10px] font-mono tabular-nums text-slate-400 ml-auto">
                    {formattedSyncTime}
                  </span>
                ) : null}
              </div>
            </div>

            {/* Menu Actions */}
            <div className="py-1 px-1.5 space-y-0.5">
              <button
                type="button"
                role="menuitem"
                data-testid="menu-open-license"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenLicenseModal();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-semibold text-amber-700 dark:text-amber-300 hover:bg-amber-500/10 transition-colors"
              >
                <Crown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Nâng cấp gói / VietQR / Mã kích hoạt</span>
              </button>

              <button
                type="button"
                role="menuitem"
                data-testid="menu-change-password"
                onClick={openChangePasswordModal}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <Lock className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                <span>Đổi mật khẩu</span>
              </button>

              <button
                type="button"
                role="menuitem"
                data-testid="menu-sync-keys-now"
                disabled={syncState === 'syncing'}
                onClick={() => {
                  setMenuOpen(false);
                  void onSyncNow();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 ${
                    syncState === 'syncing' ? 'animate-spin' : ''
                  }`}
                  aria-hidden="true"
                />
                <span>Đồng bộ Key ngay</span>
              </button>

              <div className="my-1 border-t border-slate-200 dark:border-white/10" />

              {isAdmin && onOpenDiagnosticsModal ? (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="menu-open-diagnostics"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenDiagnosticsModal();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                >
                  <Terminal className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                  <span>Nhật ký hệ thống</span>
                </button>
              ) : null}

              {onToggleTheme ? (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="menu-toggle-theme"
                  onClick={() => {
                    onToggleTheme();
                  }}
                  className="w-full flex items-center justify-between gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                >
                  <span className="inline-flex items-center gap-2.5">
                    {theme === 'dark' ? (
                      <Sun className="w-3.5 h-3.5 text-amber-400" aria-hidden="true" />
                    ) : (
                      <Moon className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
                    )}
                    <span>Giao diện: Tối / Sáng</span>
                  </span>
                  <span className="text-[10px] font-semibold text-cyan-700 dark:text-[#22D3EE]">
                    {theme === 'dark' ? 'Tối' : 'Sáng'}
                  </span>
                </button>
              ) : null}

              {onOpenClearCache ? (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="menu-clear-cache"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenClearCache();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                >
                  <Eraser className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                  <span>Xóa bộ nhớ đệm (Cache)</span>
                </button>
              ) : null}

              <div className="my-1 border-t border-slate-200 dark:border-white/10" />

              <button
                type="button"
                role="menuitem"
                data-testid="menu-sign-out"
                onClick={() => {
                  setMenuOpen(false);
                  void onSignOut();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Đăng xuất</span>
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Change Password Modal */}
      {passwordModalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="change-password-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPasswordModalOpen(false);
          }}
        >
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-white/10 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Lock className="w-4 h-4 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                <h2
                  id="change-password-title"
                  className="text-sm font-bold text-slate-900 dark:text-slate-100"
                >
                  Đổi mật khẩu tài khoản
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setPasswordModalOpen(false)}
                aria-label="Đóng cửa sổ đổi mật khẩu"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleChangePasswordSubmit} className="p-5 space-y-3.5">
              {passError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl bg-red-500/10 border border-red-500/30 px-3 py-2 text-xs text-red-700 dark:text-red-300"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{passError}</span>
                </div>
              ) : null}

              {profile.authMode === 'local' ? (
                <div>
                  <label
                    htmlFor="modal-current-password"
                    className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Mật khẩu hiện tại
                  </label>
                  <input
                    id="modal-current-password"
                    type={showPasswords ? 'text' : 'password'}
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    autoComplete="current-password"
                    className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                  {passFieldErrors.currentPassword ? (
                    <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                      {passFieldErrors.currentPassword}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="modal-new-password"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                >
                  Mật khẩu mới
                </label>
                <input
                  id="modal-new-password"
                  type={showPasswords ? 'text' : 'password'}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Tối thiểu 6 ký tự"
                  autoComplete="new-password"
                  className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                />
                {passFieldErrors.password ? (
                  <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                    {passFieldErrors.password}
                  </p>
                ) : null}
              </div>

              <div>
                <label
                  htmlFor="modal-confirm-password"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                >
                  Nhập lại mật khẩu mới
                </label>
                <input
                  id="modal-confirm-password"
                  type={showPasswords ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                />
                {passFieldErrors.confirmPassword ? (
                  <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                    {passFieldErrors.confirmPassword}
                  </p>
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => setShowPasswords((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
              >
                {showPasswords ? (
                  <>
                    <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Ẩn mật khẩu</span>
                  </>
                ) : (
                  <>
                    <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Hiện mật khẩu</span>
                  </>
                )}
              </button>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPasswordModalOpen(false)}
                  className="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={isUpdatingPass}
                  data-testid="submit-change-password"
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-xs font-bold disabled:opacity-60 transition-all"
                >
                  {isUpdatingPass ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Check className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>Lưu mật khẩu</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </>
  );
};
