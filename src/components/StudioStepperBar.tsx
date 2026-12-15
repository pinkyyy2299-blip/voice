import React from 'react';
import {
  Check,
  Film,
  SlidersHorizontal,
  Users,
} from 'lucide-react';
import type { VoiceMode } from '../types';

export type StudioStepNumber = 1 | 2 | 3;

interface StudioStepperBarProps {
  activeStep: StudioStepNumber;
  onSelectStep: (step: StudioStepNumber) => void;
  hasStep1Done: boolean;
  hasStep2Done: boolean;
  hasStep3Done: boolean;
  voiceMode: VoiceMode;
  lineCount: number;
  hasMediaFile: boolean;
  onOpenClearCache?: () => void;
  isClearingCache?: boolean;
  /** 'header' renders inline inside desktop header; 'mobile-bar' renders below header on mobile/tablet */
  variant?: 'header' | 'mobile-bar';
}

export const StudioStepperBar: React.FC<StudioStepperBarProps> = ({
  activeStep,
  onSelectStep,
  hasStep1Done,
  hasStep2Done,
  hasStep3Done,
  voiceMode,
  lineCount,
  hasMediaFile,
  onOpenClearCache,
  isClearingCache = false,
  variant = 'header',
}) => {
  const speakerBadgeFull = voiceMode === 'dual' ? '2 Nhân vật' : '1 Nhân vật';
  const speakerBadgeCompact = voiceMode === 'dual' ? '2 vai' : '1 vai';

  const steps: Array<{
    num: StudioStepNumber;
    fullTitle: string;
    mediumTitle: string;
    shortTitle: string;
    done: boolean;
    testId: string;
    Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  }> = [
    {
      num: 1,
      fullTitle: 'Bước 1: Nhập / Tách thoại',
      mediumTitle: 'Bước 1: Tách thoại',
      shortTitle: 'B1: Tách thoại',
      done: hasStep1Done,
      testId: 'stepper-step-1',
      Icon: Film,
    },
    {
      num: 2,
      fullTitle: 'Bước 2: Chọn giọng & Nhân vật',
      mediumTitle: 'Bước 2: Chọn giọng',
      shortTitle: 'B2: Chọn giọng',
      done: hasStep2Done,
      testId: 'stepper-step-2',
      Icon: Users,
    },
    {
      num: 3,
      fullTitle: 'Bước 3: Chỉnh thoại & Xuất MP4',
      mediumTitle: 'Bước 3: Xuất MP4',
      shortTitle: 'B3: Xuất MP4',
      done: hasStep3Done,
      testId: 'stepper-step-3',
      Icon: SlidersHorizontal,
    },
  ];

  const isHeader = variant === 'header';

  return (
    <nav
      aria-label="Thanh chuyển đổi 3 bước phòng thu"
      data-testid={isHeader ? 'studio-stepper-bar' : 'studio-stepper-bar-mobile'}
      className={
        isHeader
          ? 'inline-flex items-center gap-0.5 p-1 rounded-xl bg-slate-100/90 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 max-w-full'
          : 'flex items-center gap-1.5 px-2.5 py-2 bg-white/95 dark:bg-[#0D1629]/95 border-b border-slate-200 dark:border-white/10'
      }
    >
      <div className={`flex items-center gap-1 ${isHeader ? '' : 'w-full'}`}>
        {steps.map((step, idx) => {
          const isActive = activeStep === step.num;
          const Icon = step.Icon;
          return (
            <React.Fragment key={step.num}>
              <button
                type="button"
                data-testid={isHeader ? step.testId : `${step.testId}-mobile`}
                aria-current={isActive ? 'step' : undefined}
                onClick={() => onSelectStep(step.num)}
                title={step.fullTitle}
                className={`group inline-flex items-center gap-1.5 rounded-lg transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                  isHeader
                    ? 'px-2 2xl:px-2.5 py-1.5 text-[11px] 2xl:text-xs shrink-0'
                    : 'px-2 py-1.5 text-[11px] flex-1 min-w-0 justify-center'
                } ${
                  isActive
                    ? 'bg-cyan-500/15 dark:bg-cyan-500/15 text-cyan-800 dark:text-cyan-200 border border-cyan-500/45 dark:border-cyan-400/45 font-bold shadow-[0_0_18px_rgba(34,211,238,0.18)]'
                    : 'border border-transparent text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-white/70 dark:hover:bg-white/5 font-semibold'
                }`}
              >
                <span
                  className={`w-4 h-4 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 transition-colors ${
                    isActive
                      ? 'bg-cyan-600 dark:bg-cyan-400 text-white dark:text-slate-950'
                      : step.done
                        ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-500/40'
                        : 'bg-slate-200 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {step.done && !isActive ? (
                    <Check className="w-2.5 h-2.5 stroke-[3]" aria-hidden="true" />
                  ) : (
                    step.num
                  )}
                </span>

                <Icon
                  className={`w-3.5 h-3.5 hidden 2xl:inline shrink-0 ${
                    isActive
                      ? 'text-cyan-700 dark:text-cyan-300'
                      : 'text-slate-400 dark:text-slate-500'
                  }`}
                  aria-hidden={true}
                />

                {isHeader ? (
                  <>
                    <span className="hidden 2xl:inline">{step.fullTitle}</span>
                    <span className="hidden xl:inline 2xl:hidden">{step.mediumTitle}</span>
                    <span className="xl:hidden">{step.shortTitle}</span>
                  </>
                ) : (
                  <>
                    <span className="hidden sm:inline truncate">{step.mediumTitle}</span>
                    <span className="sm:hidden truncate">{step.shortTitle}</span>
                  </>
                )}

                {step.num === 2 ? (
                  <span
                    className={`hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-bold border shrink-0 ${
                      isActive
                        ? 'bg-emerald-500/20 border-emerald-400/45 text-emerald-800 dark:text-emerald-300'
                        : 'bg-emerald-500/12 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    <span className="hidden 2xl:inline">{speakerBadgeFull}</span>
                    <span className="2xl:hidden">{speakerBadgeCompact}</span>
                  </span>
                ) : null}
              </button>

              {idx < steps.length - 1 ? (
                <span
                  aria-hidden="true"
                  className="hidden xl:block w-2 h-px bg-slate-300 dark:bg-white/15 shrink-0"
                />
              ) : null}
            </React.Fragment>
          );
        })}
      </div>
    </nav>
  );
};
