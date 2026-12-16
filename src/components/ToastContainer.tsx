import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
  XCircle,
} from 'lucide-react';
import type { ToastItem } from '../types';

interface ToastContainerProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export const ToastContainer: React.FC<ToastContainerProps> = ({
  toasts,
  onDismiss,
}) => {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      aria-label="Thông báo hệ thống"
      className="fixed bottom-32 right-5 z-50 flex flex-col gap-2 max-w-sm w-[calc(100vw-2.5rem)] pointer-events-none"
    >
      {toasts.map((toast) => {
        const toneStyles = {
          success:
            'bg-white dark:bg-slate-900 border-emerald-500/40 text-slate-900 dark:text-slate-100',
          info:
            'bg-white dark:bg-slate-900 border-cyan-500/40 text-slate-900 dark:text-slate-100',
          warning:
            'bg-white dark:bg-slate-900 border-amber-500/50 text-slate-900 dark:text-slate-100',
          error:
            'bg-white dark:bg-slate-900 border-red-500/50 text-slate-900 dark:text-slate-100',
        }[toast.tone];

        const Icon = {
          success: CheckCircle2,
          info: Info,
          warning: AlertTriangle,
          error: XCircle,
        }[toast.tone];

        const iconColor = {
          success: 'text-emerald-500',
          info: 'text-cyan-500',
          warning: 'text-amber-500',
          error: 'text-red-500',
        }[toast.tone];

        return (
          <div
            key={toast.id}
            role="status"
            data-testid="studio-toast"
            className={`pointer-events-auto rounded-xl border shadow-lg px-3.5 py-3 flex items-start gap-2.5 ${toneStyles}`}
          >
            <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${iconColor}`} aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs font-semibold leading-snug break-words [overflow-wrap:anywhere]">
                {toast.title}
              </p>
              {toast.description ? (
                <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed break-words [overflow-wrap:anywhere]">
                  {toast.description}
                </p>
              ) : null}
              {toast.actionLabel && toast.onAction ? (
                <button
                  type="button"
                  onClick={() => {
                    toast.onAction?.();
                    onDismiss(toast.id);
                  }}
                  className="inline-flex items-center mt-1 text-[11px] font-semibold text-amber-600 dark:text-amber-400 hover:underline"
                >
                  {toast.actionLabel}
                </button>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="Đóng thông báo"
              className="p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
