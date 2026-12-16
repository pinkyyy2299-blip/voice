import React, { useState } from 'react';
import {
  ArrowUpRight,
  AudioLines,
  CalendarClock,
  CheckCircle2,
  LogOut,
  Mail,
  Moon,
  Send,
  ShieldAlert,
  Sun,
} from 'lucide-react';
import type { ThemeMode, UserProfile } from '../types';
import type { AccountAccessEvaluation } from '../utils/authCrypto';
import {
  AUTHOR_SUPPORT_NAME,
  AUTHOR_SUPPORT_TELEGRAM_URL,
  AUTHOR_SUPPORT_ZALO_URL,
} from '../utils/commercialPlan';

interface AccountStatusGateProps {
  profile: UserProfile;
  evaluation: AccountAccessEvaluation;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onSignOut: () => Promise<void>;
}

export const AccountStatusGate: React.FC<AccountStatusGateProps> = ({
  profile,
  evaluation,
  theme,
  onToggleTheme,
  onSignOut,
}) => {
  const [contactNotified, setContactNotified] = useState(false);
  const isLocked = evaluation.reason === 'locked';

  return (
    <div
      data-testid={isLocked ? 'account-locked-screen' : 'account-expired-screen'}
      className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col"
    >
      <header className="w-full border-b border-slate-200 dark:border-white/10 bg-white/85 dark:bg-slate-950/85">
        <div className="max-w-[1200px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
          <div className="inline-flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-xl bg-gradient-to-br from-cyan-500 to-amber-500 flex items-center justify-center text-slate-950 shrink-0">
              <AudioLines className="w-4 h-4" aria-hidden="true" />
            </span>
            <span className="text-sm sm:text-base font-bold tracking-tight">
              Khmer AI Voice Studio Pro
            </span>
          </div>

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Chuyển sang giao diện Sáng' : 'Chuyển sang giao diện Tối'}
            className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-900 dark:hover:bg-slate-800 border border-slate-200 dark:border-white/10"
          >
            {theme === 'dark' ? (
              <Sun className="w-4 h-4 text-amber-400" aria-hidden="true" />
            ) : (
              <Moon className="w-4 h-4 text-slate-700" aria-hidden="true" />
            )}
          </button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-4">
        <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-xl p-6 sm:p-7 space-y-5 text-center">
          <div
            className={`w-12 h-12 rounded-2xl mx-auto flex items-center justify-center ${
              isLocked
                ? 'bg-red-500/12 text-red-600 dark:text-red-400 border border-red-500/30'
                : 'bg-amber-500/12 text-amber-600 dark:text-amber-400 border border-amber-500/30'
            }`}
          >
            {isLocked ? (
              <ShieldAlert className="w-6 h-6" aria-hidden="true" />
            ) : (
              <CalendarClock className="w-6 h-6" aria-hidden="true" />
            )}
          </div>

          <div className="space-y-2">
            <h1 className="text-lg font-bold text-slate-900 dark:text-slate-50">
              {isLocked ? 'Tài khoản đã bị tạm khóa' : 'Gói dịch vụ của bạn đã hết hạn'}
            </h1>
            <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              {isLocked
                ? `Tài khoản ${profile.email} hiện đang ở trạng thái tạm khóa (locked). Vui lòng liên hệ quản trị viên để được kiểm tra và mở khóa lại quyền truy cập phòng thu.`
                : `Gói ${profile.plan.toUpperCase()} của tài khoản ${profile.email} đã hết hạn vào ngày ${evaluation.expiredAtFormatted || 'trước đó'}. Vui lòng gia hạn gói để tiếp tục sử dụng đầy đủ tính năng.`}
            </p>
          </div>

          {contactNotified ? (
            <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                Đã sao chép thông tin hỗ trợ: gửi mã tài khoản ({profile.email}) cho quản trị viên để xử lý nhanh.
              </span>
            </div>
          ) : null}

          <div className="space-y-2.5 pt-1">
            <button
              type="button"
              onClick={() => {
                if (typeof navigator !== 'undefined' && navigator.clipboard) {
                  void navigator.clipboard
                    .writeText(
                      isLocked
                        ? `Yêu cầu mở khóa tài khoản Khmer AI Voice Studio Pro: ${profile.email}`
                        : `Yêu cầu gia hạn gói (${profile.plan.toUpperCase()}) Khmer AI Voice Studio Pro: ${profile.email}`
                    )
                    .catch(() => {});
                }
                setContactNotified(true);
              }}
              className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors"
            >
              <Mail className="w-4 h-4" aria-hidden="true" />
              <span>{isLocked ? 'Liên hệ quản trị viên' : 'Liên hệ gia hạn gói'}</span>
            </button>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <a
                href={AUTHOR_SUPPORT_ZALO_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="account-status-zalo-support-link"
                title={`Zalo hỗ trợ (${AUTHOR_SUPPORT_NAME})`}
                className="w-full py-2.5 px-4 rounded-xl bg-[#0068FF] hover:bg-[#0057D9] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors shadow-sm shadow-blue-500/25"
              >
                <span className="w-4 h-4 rounded-full bg-white text-[#0068FF] text-[7px] tracking-tighter font-extrabold inline-flex items-center justify-center shrink-0 leading-none">
                  Zalo
                </span>
                <span>Zalo hỗ trợ</span>
                <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              </a>

              <a
                href={AUTHOR_SUPPORT_TELEGRAM_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="account-status-telegram-support-link"
                title={`Telegram hỗ trợ (${AUTHOR_SUPPORT_NAME})`}
                className="w-full py-2.5 px-4 rounded-xl bg-[#0EA5E9] hover:bg-[#0284C7] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors shadow-sm shadow-sky-500/25"
              >
                <Send className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Telegram hỗ trợ</span>
                <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              </a>
            </div>

            <button
              type="button"
              onClick={() => void onSignOut()}
              className="w-full py-2.5 px-4 rounded-xl border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs sm:text-sm font-semibold text-slate-700 dark:text-slate-200 inline-flex items-center justify-center gap-2 transition-colors"
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
              <span>Đăng xuất / Đổi tài khoản khác</span>
            </button>
          </div>
        </div>
      </main>
    </div>
  );
};
