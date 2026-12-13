import React from 'react';
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import type { SystemAnnouncement } from '../types';

interface SystemAnnouncementBannerProps {
  announcement: SystemAnnouncement | null;
  dismissedKey: string | null;
  onDismiss: (updatedAtKey: string) => void;
}

export const SystemAnnouncementBanner: React.FC<SystemAnnouncementBannerProps> = ({
  announcement,
  dismissedKey,
  onDismiss,
}) => {
  if (!announcement || !announcement.isActive || !announcement.message.trim()) {
    return null;
  }

  const key = `${announcement.updatedAt}:${announcement.message}`;
  if (dismissedKey === key) {
    return null;
  }

  const toneStyles =
    announcement.tone === 'warning'
      ? {
          wrap: 'bg-amber-50 dark:bg-amber-500/12 border-b border-amber-300/80 dark:border-amber-500/35 text-amber-950 dark:text-amber-100',
          icon: 'text-amber-600 dark:text-amber-400',
          label: 'Lưu ý',
          Icon: AlertTriangle,
        }
      : announcement.tone === 'success'
        ? {
            wrap: 'bg-emerald-50 dark:bg-emerald-500/12 border-b border-emerald-300/80 dark:border-emerald-500/35 text-emerald-950 dark:text-emerald-100',
            icon: 'text-emerald-600 dark:text-emerald-400',
            label: 'Cập nhật',
            Icon: CheckCircle2,
          }
        : {
            wrap: 'bg-cyan-50 dark:bg-cyan-500/12 border-b border-cyan-300/80 dark:border-cyan-500/35 text-cyan-950 dark:text-cyan-100',
            icon: 'text-cyan-700 dark:text-cyan-400',
            label: 'Thông báo',
            Icon: Info,
          };

  const ToneIcon = toneStyles.Icon;

  return (
    <div
      role="status"
      data-testid="system-announcement-banner"
      className={`w-full transition-colors ${toneStyles.wrap}`}
    >
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-2 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0 text-xs sm:text-[13px]">
          <ToneIcon className={`w-4 h-4 shrink-0 ${toneStyles.icon}`} aria-hidden="true" />
          <span className="font-semibold shrink-0">{toneStyles.label}:</span>
          <p className="leading-snug break-words">{announcement.message}</p>
        </div>
        <button
          type="button"
          onClick={() => onDismiss(key)}
          aria-label="Đóng thông báo hệ thống"
          className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
