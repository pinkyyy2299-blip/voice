import React, { useEffect } from 'react';
import {
  ArrowUpRight,
  AudioLines,
  BookMarked,
  Clapperboard,
  Crown,
  Headphones,
  History,
  KeyRound,
  Layers,
  QrCode,
  Shield,
  X,
} from 'lucide-react';
import {
  AUTHOR_SUPPORT_TELEGRAM_URL,
  AUTHOR_SUPPORT_ZALO_URL,
  type CommercialAccessSummary,
} from '../utils/commercialPlan';
import type { KeyPoolStatus } from '../types';

export type SidebarWorkspaceView = 'studio' | 'batch' | 'history';

interface StudioSidebarProps {
  activeView: SidebarWorkspaceView;
  onSelectView: (view: SidebarWorkspaceView) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  // Counters & live states
  batchCount: number;
  historyCount: number;
  activeGlossaryCount: number;
  poolReadyCount: number;
  poolTotalCount: number;
  activeKeyEffectiveStatus: KeyPoolStatus;
  commercialAccess: CommercialAccessSummary;
  // Modal launchers
  onOpenGlossaryModal: () => void;
  onOpenApiKeyModal: () => void;
  onOpenAdminModal: () => void;
  onOpenLicenseModal: () => void;
}

export const StudioSidebar: React.FC<StudioSidebarProps> = ({
  activeView,
  onSelectView,
  mobileOpen,
  onCloseMobile,
  batchCount,
  historyCount,
  activeGlossaryCount,
  poolReadyCount,
  poolTotalCount,
  activeKeyEffectiveStatus,
  commercialAccess,
  onOpenGlossaryModal,
  onOpenApiKeyModal,
  onOpenAdminModal,
  onOpenLicenseModal,
}) => {
  // Close mobile drawer on Escape
  useEffect(() => {
    if (!mobileOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseMobile();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [mobileOpen, onCloseMobile]);

  const handleNavSelect = (view: SidebarWorkspaceView) => {
    onSelectView(view);
    onCloseMobile();
  };

  const handleActionClick = (fn: () => void) => {
    onCloseMobile();
    fn();
  };

  const hasReadyKeys = poolReadyCount > 0;
  const keyStatusDotClass = hasReadyKeys
    ? 'bg-emerald-500'
    : poolTotalCount > 0 || activeKeyEffectiveStatus === 'invalid' || activeKeyEffectiveStatus === 'cooldown'
      ? 'bg-rose-500'
      : 'bg-amber-500';

  const keyStatusTextClass = hasReadyKeys
    ? 'text-emerald-700 dark:text-emerald-400'
    : poolTotalCount > 0
      ? 'text-rose-600 dark:text-rose-400'
      : 'text-amber-700 dark:text-amber-400';

  const keyStatusTitle = hasReadyKeys
    ? `${poolReadyCount}/${poolTotalCount} Key chưa bị tạm khóa (không xác nhận quota)`
    : poolTotalCount > 0
      ? `0/${poolTotalCount} Key chưa bị tạm khóa (cần kiểm tra)`
      : 'Chưa có Key cá nhân';

  const sidebarContent = (
    <div className="flex flex-col h-full bg-white dark:bg-[#0D1629] text-slate-800 dark:text-slate-100 select-none">
      {/* Brand Header */}
      <div className="h-14 px-4 flex items-center justify-between gap-2 border-b border-slate-200/80 dark:border-white/10 shrink-0">
        <button
          type="button"
          onClick={() => handleNavSelect('studio')}
          className="inline-flex items-center gap-2.5 min-w-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 rounded-lg"
        >
          <span className="w-8 h-8 rounded-xl bg-gradient-to-br from-cyan-400 via-sky-500 to-blue-600 flex items-center justify-center text-slate-950 shrink-0 shadow-[0_0_16px_rgba(34,211,238,0.3)]">
            <AudioLines className="w-4 h-4" aria-hidden="true" />
          </span>
          <span className="text-sm font-extrabold tracking-tight text-slate-900 dark:text-white truncate">
            KhmerVoiceAI
          </span>
        </button>

        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Đóng thanh điều hướng"
          className="lg:hidden p-1.5 rounded-lg text-slate-400 hover:text-slate-800 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10 transition-colors"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {/* Scrollable Navigation Groups */}
      <nav
        aria-label="Điều hướng chính KhmerVoiceAI"
        className="flex-1 overflow-y-auto studio-scroll px-3 py-4 space-y-6"
      >
        {/* Group 1: CÔNG CỤ */}
        <div className="space-y-1">
          <p className="px-2.5 pb-1 text-[11px] font-bold tracking-wider text-slate-400 dark:text-slate-500">
            CÔNG CỤ
          </p>

          <button
            type="button"
            data-testid="sidebar-nav-studio"
            aria-current={activeView === 'studio' ? 'page' : undefined}
            onClick={() => handleNavSelect('studio')}
            className={`w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
              activeView === 'studio'
                ? 'bg-cyan-500/12 dark:bg-[#22D3EE]/12 text-cyan-700 dark:text-[#22D3EE] border border-cyan-500/30 dark:border-[#22D3EE]/30 font-bold'
                : 'border border-transparent text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <span className="inline-flex items-center gap-2.5 min-w-0">
              <Clapperboard
                className={`w-4 h-4 shrink-0 ${
                  activeView === 'studio'
                    ? 'text-cyan-600 dark:text-[#22D3EE]'
                    : 'text-slate-400 dark:text-slate-400'
                }`}
                aria-hidden="true"
              />
              <span className="truncate">Studio AI</span>
            </span>
          </button>

          <button
            type="button"
            data-testid="sidebar-nav-batch"
            aria-current={activeView === 'batch' ? 'page' : undefined}
            onClick={() => handleNavSelect('batch')}
            className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
              activeView === 'batch'
                ? 'bg-cyan-500/12 dark:bg-[#22D3EE]/12 text-cyan-700 dark:text-[#22D3EE] border border-cyan-500/30 dark:border-[#22D3EE]/30 font-bold'
                : 'border border-transparent text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <span className="inline-flex items-center gap-2.5 min-w-0">
              <Layers
                className={`w-4 h-4 shrink-0 ${
                  activeView === 'batch'
                    ? 'text-cyan-600 dark:text-[#22D3EE]'
                    : 'text-slate-400 dark:text-slate-400'
                }`}
                aria-hidden="true"
              />
              <span className="truncate">Batch 10 video</span>
            </span>
            {batchCount > 0 ? (
              <span className="font-mono tabular-nums text-[10px] font-bold px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-700 dark:text-[#22D3EE] shrink-0">
                {batchCount}
              </span>
            ) : (
              <span className="text-[9px] font-extrabold tracking-wide px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 shrink-0">
                MỚI
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="sidebar-nav-history"
            aria-current={activeView === 'history' ? 'page' : undefined}
            onClick={() => handleNavSelect('history')}
            className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
              activeView === 'history'
                ? 'bg-cyan-500/12 dark:bg-[#22D3EE]/12 text-cyan-700 dark:text-[#22D3EE] border border-cyan-500/30 dark:border-[#22D3EE]/30 font-bold'
                : 'border border-transparent text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <span className="inline-flex items-center gap-2.5 min-w-0">
              <History
                className={`w-4 h-4 shrink-0 ${
                  activeView === 'history'
                    ? 'text-cyan-600 dark:text-[#22D3EE]'
                    : 'text-slate-400 dark:text-slate-400'
                }`}
                aria-hidden="true"
              />
              <span className="truncate">Lịch sử xuất</span>
            </span>
            {historyCount > 0 ? (
              <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400 shrink-0">
                {historyCount}
              </span>
            ) : null}
          </button>
        </div>

        {/* Group 2: HỆ THỐNG */}
        <div className="space-y-1">
          <p className="px-2.5 pb-1 text-[11px] font-bold tracking-wider text-slate-400 dark:text-slate-500">
            HỆ THỐNG
          </p>

          <button
            type="button"
            data-testid="open-glossary-modal-button"
            onClick={() => handleActionClick(onOpenGlossaryModal)}
            className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border border-transparent text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
          >
            <span className="inline-flex items-center gap-2.5 min-w-0">
              <BookMarked className="w-4 h-4 text-amber-500 dark:text-amber-400 shrink-0" aria-hidden="true" />
              <span className="truncate">Từ điển riêng</span>
            </span>
            {activeGlossaryCount > 0 ? (
              <span
                data-testid="header-glossary-badge"
                className="font-mono tabular-nums text-[11px] text-amber-700 dark:text-amber-300 shrink-0"
              >
                {activeGlossaryCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            data-testid="open-api-key-modal-button"
            onClick={() => handleActionClick(onOpenApiKeyModal)}
            title={`Kho API Key — ${keyStatusTitle}`}
            className="w-full flex items-start gap-2.5 px-3 py-2 rounded-xl border border-transparent text-left text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-900 dark:hover:text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
          >
            <KeyRound className="w-4 h-4 text-cyan-600 dark:text-[#22D3EE] shrink-0 mt-0.5" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block truncate">Kho API Key</span>
              <span
                data-testid="sidebar-api-key-status"
                className={`mt-0.5 inline-flex items-center gap-1.5 font-mono tabular-nums text-[10px] font-semibold ${keyStatusTextClass}`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${keyStatusDotClass}`}
                  aria-hidden="true"
                />
                <span className="truncate">
                  {poolReadyCount}/{poolTotalCount} Key chưa khóa
                </span>
              </span>
            </span>
          </button>

          {commercialAccess.isAdmin ? (
            <button
              type="button"
              data-testid="open-admin-dashboard-button"
              onClick={() => handleActionClick(onOpenAdminModal)}
              className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border border-transparent text-xs font-semibold text-amber-700 dark:text-amber-300 hover:bg-amber-500/10 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <span className="inline-flex items-center gap-2.5 min-w-0">
                <Shield className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="truncate">Quản trị</span>
              </span>
              <span className="text-[10px] font-semibold text-amber-600/80 dark:text-amber-400/80">
                Admin
              </span>
            </button>
          ) : null}
        </div>
      </nav>

      {/* Bottom Footer Zone: License Card + Support CSKH */}
      <div className="p-3 border-t border-slate-200/80 dark:border-white/10 space-y-2.5 shrink-0">
        {/* License / Upgrade VietQR Button Card */}
        <button
          type="button"
          data-testid={
            commercialAccess.isAdmin
              ? 'header-plan-status-button'
              : commercialAccess.isExpired
                ? 'header-renew-button'
                : commercialAccess.isTrialActive
                  ? 'header-upgrade-pro-button'
                  : 'header-plan-status-button'
          }
          onClick={() => handleActionClick(commercialAccess.isAdmin ? onOpenAdminModal : onOpenLicenseModal)}
          className={`w-full rounded-xl p-3 text-left border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
            commercialAccess.isAdmin
              ? 'bg-gradient-to-br from-amber-500/15 to-cyan-500/12 hover:from-amber-500/20 hover:to-cyan-500/18 border-amber-500/35 text-amber-800 dark:text-amber-200'
              : commercialAccess.isExpired
                ? 'bg-red-500/10 hover:bg-red-500/15 border-red-500/35 text-red-700 dark:text-red-300'
                : commercialAccess.isPaidActive
                  ? 'bg-amber-500/10 hover:bg-amber-500/15 border-amber-500/30 text-amber-800 dark:text-amber-200'
                  : 'bg-gradient-to-br from-amber-500/12 to-cyan-500/10 hover:from-amber-500/18 hover:to-cyan-500/15 border-amber-500/35 text-slate-900 dark:text-white'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold truncate">
              {commercialAccess.isAdmin ? (
                <Shield className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400 shrink-0" aria-hidden="true" />
              ) : commercialAccess.isPaidActive ? (
                <Crown className="w-3.5 h-3.5 text-amber-500 shrink-0" aria-hidden="true" />
              ) : (
                <QrCode className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">
                {commercialAccess.isAdmin
                  ? 'Quản trị viên (Admin)'
                  : commercialAccess.planDisplayLabel}
              </span>
            </span>
          </div>
          <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-1 leading-snug">
            {commercialAccess.isAdmin
              ? 'Toàn quyền hệ thống · Vĩnh viễn'
              : commercialAccess.isExpired
                ? 'Gia hạn ngay qua VietQR'
                : commercialAccess.isPaidActive
                  ? commercialAccess.isLifetime
                    ? 'Bản quyền trọn đời · Quản lý gói'
                    : 'Gia hạn / Xem giao dịch VietQR'
                  : 'Nâng cấp PRO · Thanh toán VietQR'}
          </p>
        </button>

        {/* Compact CSKH Support Links (Zalo & Telegram) */}
        <div
          data-testid="sidebar-support-section"
          className="rounded-xl bg-slate-50 dark:bg-[#0B1120]/80 border border-slate-200/80 dark:border-white/10 px-3 py-2 space-y-1.5"
        >
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200">
            <Headphones className="w-3.5 h-3.5 text-cyan-600 dark:text-[#22D3EE] shrink-0" aria-hidden="true" />
            <span>Hỗ trợ CSKH</span>
          </div>
          <div className="flex items-center gap-2 text-[11px]">
            <a
              href={AUTHOR_SUPPORT_ZALO_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="sidebar-zalo-support-link"
              className="flex-1 inline-flex items-center justify-center gap-1 py-1 px-2 rounded-lg bg-[#0068FF]/10 hover:bg-[#0068FF] text-[#0068FF] dark:text-sky-400 hover:text-white font-semibold transition-colors whitespace-nowrap"
            >
              <span>Zalo</span>
              <ArrowUpRight className="w-3 h-3 shrink-0" aria-hidden="true" />
            </a>
            <a
              href={AUTHOR_SUPPORT_TELEGRAM_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="sidebar-telegram-support-link"
              className="flex-1 inline-flex items-center justify-center gap-1 py-1 px-2 rounded-lg bg-[#0EA5E9]/10 hover:bg-[#0EA5E9] text-[#0284C7] dark:text-cyan-400 hover:text-white font-semibold transition-colors whitespace-nowrap"
            >
              <span>Telegram</span>
              <ArrowUpRight className="w-3 h-3 shrink-0" aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Sticky Left Sidebar (lg+) */}
      <aside
        data-testid="studio-sidebar-desktop"
        className="hidden lg:block w-[236px] shrink-0 sticky top-0 h-screen border-r border-slate-200/80 dark:border-white/10 z-30"
      >
        {sidebarContent}
      </aside>

      {/* Mobile Slide-Over Sidebar Drawer (< lg) */}
      {mobileOpen ? (
        <div
          data-testid="studio-sidebar-mobile-drawer"
          className="fixed inset-0 z-50 lg:hidden flex"
          role="dialog"
          aria-modal="true"
          aria-label="Menu điều hướng KhmerVoiceAI"
        >
          <div
            className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 w-[264px] max-w-[82vw] h-full shadow-2xl border-r border-slate-200 dark:border-white/10">
            {sidebarContent}
          </div>
        </div>
      ) : null}
    </>
  );
};
