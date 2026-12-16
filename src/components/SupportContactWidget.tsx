import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Copy,
  Headphones,
  Send,
  X,
} from 'lucide-react';
import {
  AUTHOR_SUPPORT_NAME,
  AUTHOR_SUPPORT_TELEGRAM_URL,
  AUTHOR_SUPPORT_ZALO_URL,
} from '../utils/commercialPlan';

interface SupportContactWidgetProps {
  userEmail?: string | null;
}

type SupportPanelMode = 'collapsed' | 'compact' | 'expanded';

export const SupportContactWidget: React.FC<SupportContactWidgetProps> = ({
  userEmail,
}) => {
  const [panelMode, setPanelMode] = useState<SupportPanelMode>(() => {
    if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
      return 'compact';
    }
    return 'collapsed';
  });
  const [copiedEmail, setCopiedEmail] = useState(false);

  // Close floating panel when pressing Escape
  useEffect(() => {
    if (panelMode === 'collapsed') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPanelMode('collapsed');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [panelMode]);

  const handleTogglePill = useCallback(() => {
    setPanelMode((prev) => (prev === 'expanded' ? 'collapsed' : 'expanded'));
  }, []);

  const handleCopyEmail = useCallback(async () => {
    const cleanEmail = (userEmail || '').trim();
    if (!cleanEmail) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(cleanEmail);
      }
      setCopiedEmail(true);
      window.setTimeout(() => setCopiedEmail(false), 2000);
    } catch {
      setCopiedEmail(false);
    }
  }, [userEmail]);

  const isExpanded = panelMode === 'expanded';
  const isCardVisible = panelMode !== 'collapsed';

  return (
    <div
      data-testid="floating-support-widget"
      className="fixed bottom-5 right-5 z-40 flex flex-col items-end gap-2 max-w-[calc(100vw-2.5rem)]"
    >
      {isCardVisible ? (
        <div
          data-testid="floating-support-card"
          role="region"
          aria-label="Kênh hỗ trợ CSKH 24/7"
          className="rounded-xl bg-white/95 dark:bg-[#0F172A]/95 backdrop-blur-md border border-slate-200 dark:border-white/10 shadow-xl px-3.5 py-2.5 text-xs text-slate-700 dark:text-slate-200 transition-all"
        >
          {/* Compact 24/7 header row */}
          <div className="flex items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-1.5 leading-tight">
              <span className="font-semibold text-slate-800 dark:text-slate-100">
                Hỗ trợ 24/7:
              </span>
              <a
                href={AUTHOR_SUPPORT_ZALO_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="floating-zalo-support-link"
                className="inline-flex items-center gap-0.5 font-bold text-[#0068FF] dark:text-sky-400 hover:underline"
              >
                <span>Zalo ↗</span>
              </a>
              <span className="text-slate-300 dark:text-slate-600 select-none" aria-hidden="true">
                |
              </span>
              <a
                href={AUTHOR_SUPPORT_TELEGRAM_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="floating-telegram-support-link"
                className="inline-flex items-center gap-0.5 font-bold text-[#0EA5E9] dark:text-cyan-400 hover:underline"
              >
                <span>Telegram ↗</span>
              </a>
            </div>

            <button
              type="button"
              onClick={() => setPanelMode('collapsed')}
              data-testid="floating-support-close-button"
              aria-label="Thu gọn thẻ hỗ trợ"
              title="Thu gọn"
              className="p-1 -mr-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-white/10 transition-colors shrink-0"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>

          {/* Expanded action drawer: full Zalo & Telegram buttons + 1-click Copy Email */}
          {isExpanded ? (
            <div
              data-testid="floating-support-expanded-actions"
              className="mt-2.5 pt-2.5 border-t border-slate-200/80 dark:border-white/10 space-y-2 w-64 max-w-[calc(100vw-4.5rem)]"
            >
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                CSKH trực tiếp: <strong className="text-slate-800 dark:text-slate-100">{AUTHOR_SUPPORT_NAME}</strong>
              </p>

              <div className="grid grid-cols-1 gap-1.5">
                <a
                  href={AUTHOR_SUPPORT_ZALO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="floating-expanded-zalo-button"
                  className="inline-flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs font-semibold bg-[#0068FF] hover:bg-[#0057D9] text-white shadow-sm shadow-blue-500/25 transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <span className="w-4 h-4 rounded-full bg-white text-[#0068FF] text-[7px] tracking-tighter font-extrabold inline-flex items-center justify-center shrink-0 leading-none">
                      Zalo
                    </span>
                    <span>Zalo hỗ trợ</span>
                  </span>
                  <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                </a>

                <a
                  href={AUTHOR_SUPPORT_TELEGRAM_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="floating-expanded-telegram-button"
                  className="inline-flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs font-semibold bg-[#0EA5E9] hover:bg-[#0284C7] text-white shadow-sm shadow-sky-500/25 transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <Send className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>Telegram hỗ trợ</span>
                  </span>
                  <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                </a>
              </div>

              {userEmail ? (
                <div className="pt-1.5 border-t border-slate-200/70 dark:border-white/10 space-y-1.5">
                  <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate font-mono" title={userEmail}>
                    {userEmail}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyEmail()}
                    data-testid="floating-copy-email-button"
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                  >
                    {copiedEmail ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                        <span>Đã sao chép Email</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Sao chép Email</span>
                      </>
                    )}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Floating Glowing CSKH Pill Button */}
      <button
        type="button"
        onClick={handleTogglePill}
        aria-expanded={isExpanded}
        aria-label="Hỗ trợ CSKH qua Zalo và Telegram"
        data-testid="floating-support-button"
        className="rounded-full bg-gradient-to-r from-[#22D3EE] to-[#0EA5E9] hover:from-[#38BDF8] hover:to-[#0284C7] text-white font-bold text-xs sm:text-sm px-4 py-2.5 shadow-[0_0_24px_rgba(34,211,238,0.45)] inline-flex items-center gap-2 transition-all cursor-pointer"
      >
        <Headphones className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>Hỗ trợ CSKH</span>
      </button>
    </div>
  );
};
