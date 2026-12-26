import React from 'react';
import { AlertTriangle, Check, Copy, RefreshCw, Trash2 } from 'lucide-react';
import { sanitizeRawApiError } from '../utils/modelSelector';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorName: string;
  errorMessage: string;
  errorStack: string;
  copied: boolean;
}

const PRESERVED_LOCAL_STORAGE_PREFIXES = [
  'khmer_studio_gemini_keys_',
  'api_keys_',
  'settings_',
  'sb-',
  'khmer_studio_local_accounts_',
  'khmer_studio_local_license_keys_',
  'khmer_studio_local_payment_',
];

function shouldPreserveLocalStorageKey(key: string): boolean {
  return PRESERVED_LOCAL_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private copyResetTimerId: number | null = null;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorName: '',
      errorMessage: '',
      errorStack: '',
      copied: false,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      errorName: error?.name || 'Error',
      errorMessage:
        sanitizeRawApiError(error?.message || '') ||
        'Đã xảy ra lỗi không xác định trong quá trình hiển thị ứng dụng.',
      errorStack: typeof error?.stack === 'string' ? sanitizeRawApiError(error.stack) : '',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const componentStack = info?.componentStack ? `\n${info.componentStack}` : '';
    const fullStack = sanitizeRawApiError(
      [error?.stack || '', componentStack].filter(Boolean).join('\n').trim()
    );
    if (fullStack && fullStack !== this.state.errorStack) {
      this.setState({ errorStack: fullStack });
    }
    console.error('[ErrorBoundary] Uncaught React render error:', error, info);
  }

  componentWillUnmount(): void {
    if (this.copyResetTimerId !== null) {
      window.clearTimeout(this.copyResetTimerId);
      this.copyResetTimerId = null;
    }
  }

  handleReload = (): void => {
    window.location.reload();
  };

  handleClearStorageAndReload = (): void => {
    try {
      // Clear only temporary UI/cache entries; preserve user BYOK API keys and auth credentials
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && !shouldPreserveLocalStorageKey(key)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        window.localStorage.removeItem(key);
      }
    } catch {
      // Ignore storage access errors in restricted iframes
    }
    try {
      window.sessionStorage.clear();
    } catch {
      // Ignore storage access errors in restricted iframes
    }
    window.location.reload();
  };

  handleCopyDetails = (): void => {
    const payload = sanitizeRawApiError(
      `${this.state.errorName}: ${this.state.errorMessage}\n\n${this.state.errorStack}`.trim()
    );
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(payload)
      .then(() => {
        this.setState({ copied: true });
        if (this.copyResetTimerId !== null) {
          window.clearTimeout(this.copyResetTimerId);
        }
        this.copyResetTimerId = window.setTimeout(() => {
          this.copyResetTimerId = null;
          this.setState({ copied: false });
        }, 2000);
      })
      .catch(() => {
        // Ignore clipboard denial
      });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const shortStack = this.state.errorStack
      .split('\n')
      .slice(0, 12)
      .join('\n')
      .trim();

    return (
      <div
        role="alert"
        className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex items-center justify-center p-4 sm:p-6"
      >
        <div className="w-full max-w-xl rounded-2xl border border-rose-200 dark:border-rose-500/30 bg-white dark:bg-slate-900 shadow-xl p-6 sm:p-8 space-y-5">
          <div className="flex items-start gap-3.5">
            <div className="shrink-0 w-11 h-11 rounded-xl bg-rose-100 dark:bg-rose-500/15 text-rose-600 dark:text-rose-400 flex items-center justify-center">
              <AlertTriangle className="w-6 h-6" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white">
                Ứng dụng gặp sự cố hiển thị
              </h1>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                Khmer AI Voice Studio Pro vừa bắt được một lỗi chạy thực tế để tránh trắng/đen màn hình.
                Bạn có thể tải lại ngay hoặc xóa dữ liệu tạm nếu bộ nhớ trình duyệt bị lỗi.
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/80 p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400 font-mono">
                {this.state.errorName}
              </span>
              <button
                type="button"
                onClick={this.handleCopyDetails}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
              >
                {this.state.copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
                    <span>Đã sao chép</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Sao chép lỗi</span>
                  </>
                )}
              </button>
            </div>
            <p className="text-sm font-medium text-slate-800 dark:text-slate-100 break-words">
              {this.state.errorMessage}
            </p>
            {shortStack && (
              <details className="pt-1">
                <summary className="text-xs font-medium text-slate-500 dark:text-slate-400 cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200">
                  Xem chi tiết stack trace
                </summary>
                <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-slate-900 text-slate-200 p-3 text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-all">
                  {shortStack}
                </pre>
              </details>
            )}
          </div>

          <div className="flex flex-col sm:flex-row gap-3 pt-1">
            <button
              type="button"
              onClick={this.handleReload}
              className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 font-semibold text-sm px-4 py-2.5 transition-colors cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              <span>Tải lại ứng dụng</span>
            </button>
            <button
              type="button"
              onClick={this.handleClearStorageAndReload}
              className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-semibold text-sm px-4 py-2.5 transition-colors cursor-pointer"
            >
              <Trash2 className="w-4 h-4 text-rose-500" aria-hidden="true" />
              <span>Xóa dữ liệu tạm & Tải lại</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
