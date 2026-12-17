import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  AudioLines,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Mail,
  Moon,
  RefreshCw,
  Sun,
  X,
} from 'lucide-react';
import type { AuthBackendMode, ThemeMode, UserProfile } from '../types';
import {
  requestPasswordReset,
  resendSignupConfirmationEmail,
  signInAccount,
  signUpAccount,
  updateAccountPassword,
  verifyLocalOtpAndResetPassword,
} from '../services/authService';
import {
  formatSupabaseDiagnosticLine,
  getSupabaseConnectionDiagnostics,
  type SupabaseConnectionDiagnostics,
} from '../services/supabaseClient';

export type AuthTab = 'login' | 'register' | 'forgot';

interface AuthGateScreenProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  authMode: AuthBackendMode;
  supabaseDiagnostics?: SupabaseConnectionDiagnostics;
  isPasswordRecoveryMode: boolean;
  onCompleteRecovery: () => void;
  onAuthenticated: (profile: UserProfile) => void;
  sessionNotice?: string | null;
  onDismissSessionNotice?: () => void;
}

export const AuthGateScreen: React.FC<AuthGateScreenProps> = ({
  theme,
  onToggleTheme,
  authMode,
  supabaseDiagnostics,
  isPasswordRecoveryMode,
  onCompleteRecovery,
  onAuthenticated,
  sessionNotice,
  onDismissSessionNotice,
}) => {
  const effectiveDiagnostics =
    supabaseDiagnostics ?? getSupabaseConnectionDiagnostics();
  const isCloudConnected =
    effectiveDiagnostics.connected && authMode === 'supabase';
  const diagnosticText = formatSupabaseDiagnosticLine(effectiveDiagnostics);
  const [activeTab, setActiveTab] = useState<AuthTab>('login');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Shared form fields
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);

  // Forgot password / OTP state
  const [forgotStep, setForgotStep] = useState<'request' | 'verify'>('request');
  const [otpInput, setOtpInput] = useState('');
  const [simulatedOtpCode, setSimulatedOtpCode] = useState<string | null>(null);

  // Visibility toggles
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  // Feedback state
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<'email' | 'password' | 'confirmPassword' | 'otp', string>>
  >({});

  // Email verification confirmation banner & 60s resend cooldown
  const [pendingConfirmation, setPendingConfirmation] = useState<{
    email: string;
    message: string;
    tone: 'success' | 'warning';
  } | null>(null);
  const [isResendingConfirmation, setIsResendingConfirmation] = useState(false);
  const [resendCooldownSec, setResendCooldownSec] = useState(0);
  const [resendFeedback, setResendFeedback] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    setFormError(null);
    setFormSuccess(null);
    setFieldErrors({});
  }, [activeTab, isPasswordRecoveryMode]);

  const isResendCoolingDown = resendCooldownSec > 0;
  useEffect(() => {
    if (!isResendCoolingDown) return;
    const timer = window.setInterval(() => {
      setResendCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isResendCoolingDown]);

  const switchTab = (next: AuthTab) => {
    setActiveTab(next);
    setPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    setShowConfirmPassword(false);
    if (next !== 'login') {
      setPendingConfirmation(null);
      setResendFeedback(null);
    }
    if (next === 'forgot') {
      setForgotStep('request');
      setOtpInput('');
      setSimulatedOtpCode(null);
    }
  };

  const handleResendConfirmation = async () => {
    const targetEmail = (pendingConfirmation?.email || email).trim().toLowerCase();
    if (!targetEmail || isResendingConfirmation || resendCooldownSec > 0) return;
    setIsResendingConfirmation(true);
    setResendFeedback(null);
    try {
      const res = await resendSignupConfirmationEmail(targetEmail);
      if (res.ok) {
        setResendCooldownSec(60);
        setResendFeedback({
          tone: 'success',
          text:
            res.message ||
            `Đã gửi lại liên kết xác minh tới ${targetEmail}. Vui lòng kiểm tra hộp thư.`,
        });
      } else {
        if ((res.error || '').toLowerCase().includes('quá nhanh')) {
          setResendCooldownSec(60);
        }
        setResendFeedback({
          tone: 'error',
          text: res.error || 'Không thể gửi lại email xác nhận. Vui lòng thử lại sau.',
        });
      }
    } finally {
      setIsResendingConfirmation(false);
    }
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    setFieldErrors({});
    setResendFeedback(null);
    setIsSubmitting(true);
    const trimmedEmail = email.trim().toLowerCase();
    try {
      const res = await signInAccount({ email, password, rememberMe });
      if (!res.ok || !res.data) {
        if (res.requiresEmailConfirmation) {
          setEmail(trimmedEmail || email);
          setPendingConfirmation({
            email: trimmedEmail || email.trim(),
            message:
              res.error ||
              'Tài khoản chưa được xác minh email. Vui lòng mở hộp thư bấm link xác nhận hoặc bấm "Gửi lại email xác nhận" bên dưới.',
            tone: 'warning',
          });
          return;
        }
        setPendingConfirmation(null);
        setFormError(res.error || 'Đăng nhập thất bại.');
        if (res.fieldErrors) setFieldErrors(res.fieldErrors);
        return;
      }
      setPendingConfirmation(null);
      onAuthenticated(res.data);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    setFieldErrors({});
    setResendFeedback(null);
    setIsSubmitting(true);
    const trimmedEmail = email.trim().toLowerCase();
    try {
      const res = await signUpAccount({
        email,
        password,
        confirmPassword,
      });
      if (!res.ok) {
        setPendingConfirmation(null);
        setFormError(res.error || 'Đăng ký tài khoản thất bại.');
        if (res.fieldErrors) setFieldErrors(res.fieldErrors);
        return;
      }
      if (res.requiresEmailConfirmation) {
        setEmail(trimmedEmail || email);
        setPendingConfirmation({
          email: trimmedEmail || email.trim(),
          message:
            res.message ||
            'Đăng ký thành công! Chúng tôi đã gửi liên kết xác minh tới email của bạn. Vui lòng mở hộp thư (kiểm tra cả mục Spam/Quảng cáo) và bấm xác nhận trước khi đăng nhập.',
          tone: 'success',
        });
        setResendCooldownSec(0);
        setActiveTab('login');
        setPassword('');
        setConfirmPassword('');
        return;
      }
      if (res.data) {
        setPendingConfirmation(null);
        onAuthenticated(res.data);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRequestResetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    setFieldErrors({});
    setIsSubmitting(true);
    try {
      const res = await requestPasswordReset(email);
      if (!res.ok) {
        setFormError(res.error || 'Không thể gửi yêu cầu đặt lại mật khẩu.');
        if (res.fieldErrors) setFieldErrors(res.fieldErrors);
        return;
      }
      if (res.simulatedOtpCode) {
        setSimulatedOtpCode(res.simulatedOtpCode);
        setForgotStep('verify');
        setFormSuccess(
          res.message || 'Đã tạo mã OTP 6 số cho chế độ cục bộ. Nhập mã bên dưới để đặt lại mật khẩu.'
        );
      } else {
        setFormSuccess(
          res.message || 'Đã gửi liên kết đặt lại mật khẩu tới email của bạn. Vui lòng kiểm tra hộp thư.'
        );
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyOtpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    setFieldErrors({});
    setIsSubmitting(true);
    try {
      const res = await verifyLocalOtpAndResetPassword({
        email,
        otp: otpInput,
        newPassword: password,
        confirmPassword,
      });
      if (!res.ok) {
        setFormError(res.error || 'Không thể đặt lại mật khẩu.');
        if (res.fieldErrors) setFieldErrors(res.fieldErrors);
        return;
      }
      setSimulatedOtpCode(null);
      setOtpInput('');
      setPassword('');
      setConfirmPassword('');
      setForgotStep('request');
      setActiveTab('login');
      setFormSuccess(
        res.message || 'Đặt lại mật khẩu thành công! Hãy đăng nhập bằng mật khẩu mới.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSupabaseRecoverySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    setFieldErrors({});
    setIsSubmitting(true);
    try {
      const res = await updateAccountPassword({
        newPassword: password,
        confirmPassword,
        isRecoveryFlow: true,
      });
      if (!res.ok) {
        setFormError(res.error || 'Không thể cập nhật mật khẩu mới.');
        if (res.fieldErrors) setFieldErrors(res.fieldErrors);
        return;
      }
      setFormSuccess('Cập nhật mật khẩu mới thành công! Đang đưa bạn vào phòng thu...');
      setPassword('');
      setConfirmPassword('');
      window.setTimeout(() => {
        onCompleteRecovery();
      }, 900);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      data-testid="auth-gate-screen"
      className="relative min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col items-center justify-center px-4 py-10 transition-colors"
    >
      {/* Minimal Corner Light / Dark Toggle */}
      <button
        type="button"
        onClick={onToggleTheme}
        aria-label={
          theme === 'dark' ? 'Chuyển sang giao diện Sáng' : 'Chuyển sang giao diện Tối'
        }
        title={theme === 'dark' ? 'Giao diện Sáng' : 'Giao diện Tối'}
        className="fixed top-4 right-4 sm:top-6 sm:right-6 p-2.5 rounded-xl bg-white hover:bg-slate-100 dark:bg-slate-900 dark:hover:bg-slate-800 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 shadow-xs transition-colors"
      >
        {theme === 'dark' ? (
          <Sun className="w-4 h-4 text-amber-400" aria-hidden="true" />
        ) : (
          <Moon className="w-4 h-4 text-slate-700" aria-hidden="true" />
        )}
      </button>

      {/* Centered Single-Column Auth Container */}
      <main className="w-full max-w-[420px] flex flex-col items-center gap-6">
        {/* Brand Logo & App Name Only */}
        <div className="flex flex-col items-center gap-3 text-center">
          <span className="w-12 h-12 rounded-2xl bg-gradient-to-br from-cyan-500 to-amber-500 flex items-center justify-center text-slate-950 shadow-md">
            <AudioLines className="w-6 h-6" aria-hidden="true" />
          </span>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
            Khmer AI Voice Studio Pro
          </h1>
        </div>

        {/* Forced-logout / Single Active Session Notice */}
        {sessionNotice ? (
          <div
            role="alert"
            data-testid="auth-session-notice"
            className="w-full flex items-start gap-2.5 rounded-xl bg-amber-50 dark:bg-amber-500/12 border border-amber-300 dark:border-amber-500/40 px-3.5 py-3 text-xs text-amber-950 dark:text-amber-100 shadow-xs"
          >
            <AlertCircle
              className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <span className="flex-1 leading-relaxed font-medium">{sessionNotice}</span>
            {onDismissSessionNotice ? (
              <button
                type="button"
                onClick={onDismissSessionNotice}
                aria-label="Đóng thông báo phiên đăng nhập"
                className="p-0.5 rounded text-amber-700 dark:text-amber-300 hover:bg-amber-500/15 shrink-0"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Auth Form Card */}
        <section className="w-full rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-lg p-6 sm:p-7 space-y-5">
          {isPasswordRecoveryMode ? (
            <form onSubmit={handleSupabaseRecoverySubmit} className="space-y-4">
              <div className="space-y-1 text-center">
                <h2 className="text-lg font-bold text-slate-900 dark:text-slate-50">
                  Đặt mật khẩu mới
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Nhập mật khẩu mới cho tài khoản của bạn (tối thiểu 6 ký tự).
                </p>
              </div>

              {formError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl bg-red-500/10 border border-red-500/30 px-3 py-2.5 text-xs text-red-700 dark:text-red-300"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{formError}</span>
                </div>
              ) : null}

              {formSuccess ? (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3 py-2.5 text-xs text-emerald-700 dark:text-emerald-300"
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{formSuccess}</span>
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="recovery-new-password"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Mật khẩu mới
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                  <input
                    id="recovery-new-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Tối thiểu 6 ký tự"
                    autoComplete="new-password"
                    className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-10 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {fieldErrors.password ? (
                  <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.password}
                  </p>
                ) : null}
              </div>

              <div>
                <label
                  htmlFor="recovery-confirm-password"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Nhập lại mật khẩu mới
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                  <input
                    id="recovery-confirm-password"
                    type={showConfirmPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Nhập lại mật khẩu mới"
                    autoComplete="new-password"
                    className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-10 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((v) => !v)}
                    aria-label={showConfirmPassword ? 'Ẩn mật khẩu xác nhận' : 'Hiện mật khẩu xác nhận'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {fieldErrors.confirmPassword ? (
                  <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.confirmPassword}
                  </p>
                ) : null}
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
              >
                {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : null}
                <span>Cập nhật mật khẩu mới</span>
              </button>
            </form>
          ) : (
            <>
              {/* 3-Tab Segmented Switcher */}
              <div
                role="tablist"
                aria-label="Chế độ xác thực tài khoản"
                className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-white/10"
              >
                {(
                  [
                    { id: 'login', label: 'Đăng nhập' },
                    { id: 'register', label: 'Đăng ký' },
                    { id: 'forgot', label: 'Quên mật khẩu' },
                  ] as const
                ).map((tab) => {
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={`auth-tab-${tab.id}`}
                      onClick={() => switchTab(tab.id)}
                      className={`py-2 px-2 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
                        active
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* Alerts */}
              {formError ? (
                <div
                  role="alert"
                  data-testid="auth-form-error"
                  className="flex items-start gap-2 rounded-xl bg-red-500/10 border border-red-500/30 px-3 py-2.5 text-xs text-red-700 dark:text-red-300"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{formError}</span>
                </div>
              ) : null}

              {formSuccess ? (
                <div
                  role="status"
                  data-testid="auth-form-success"
                  className="flex items-start gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3 py-2.5 text-xs text-emerald-700 dark:text-emerald-300"
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{formSuccess}</span>
                </div>
              ) : null}

              {pendingConfirmation && activeTab !== 'forgot' ? (
                <div
                  role={pendingConfirmation.tone === 'warning' ? 'alert' : 'status'}
                  data-testid="auth-email-confirmation-box"
                  className={`rounded-xl border px-3.5 py-3 text-xs space-y-2.5 ${
                    pendingConfirmation.tone === 'warning'
                      ? 'bg-amber-50 dark:bg-amber-500/10 border-amber-300 dark:border-amber-500/40 text-amber-950 dark:text-amber-100'
                      : 'bg-cyan-50 dark:bg-cyan-500/10 border-cyan-300 dark:border-cyan-500/40 text-cyan-950 dark:text-cyan-100'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <Mail
                      className={`w-4 h-4 shrink-0 mt-0.5 ${
                        pendingConfirmation.tone === 'warning'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-cyan-600 dark:text-cyan-400'
                      }`}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 space-y-1 leading-relaxed">
                      <p className="font-semibold">
                        Xác minh email:{' '}
                        <span className="font-mono break-all underline decoration-dotted underline-offset-2">
                          {pendingConfirmation.email}
                        </span>
                      </p>
                      <p>{pendingConfirmation.message}</p>
                    </div>
                  </div>

                  {resendFeedback ? (
                    <p
                      role={resendFeedback.tone === 'error' ? 'alert' : 'status'}
                      data-testid="auth-resend-feedback"
                      className={`text-[11px] font-medium pl-6 ${
                        resendFeedback.tone === 'error'
                          ? 'text-red-700 dark:text-red-300'
                          : 'text-emerald-700 dark:text-emerald-300'
                      }`}
                    >
                      {resendFeedback.text}
                    </p>
                  ) : null}

                  <div className="pl-6">
                    <button
                      type="button"
                      data-testid="auth-resend-confirmation"
                      disabled={isResendingConfirmation || resendCooldownSec > 0}
                      onClick={() => void handleResendConfirmation()}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[11px] font-semibold transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${
                        pendingConfirmation.tone === 'warning'
                          ? 'border-amber-400/70 bg-white/80 hover:bg-white text-amber-900 dark:bg-amber-500/15 dark:hover:bg-amber-500/25 dark:text-amber-100'
                          : 'border-cyan-400/70 bg-white/80 hover:bg-white text-cyan-900 dark:bg-cyan-500/15 dark:hover:bg-cyan-500/25 dark:text-cyan-100'
                      }`}
                    >
                      {isResendingConfirmation ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {isResendingConfirmation
                          ? 'Đang gửi lại...'
                          : resendCooldownSec > 0
                            ? `Gửi lại sau ${resendCooldownSec}s...`
                            : 'Gửi lại email xác nhận'}
                      </span>
                    </button>
                  </div>
                </div>
              ) : null}

              {/* TAB 1: LOGIN */}
              {activeTab === 'login' ? (
                <form onSubmit={handleLoginSubmit} noValidate className="space-y-4">
                  <div>
                    <label
                      htmlFor="login-email"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Email
                    </label>
                    <div className="relative">
                      <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                      <input
                        id="login-email"
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="ban@domain.com"
                        autoComplete="email"
                        className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-3 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                    {fieldErrors.email ? (
                      <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                        {fieldErrors.email}
                      </p>
                    ) : null}
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label
                        htmlFor="login-password"
                        className="text-xs font-semibold text-slate-700 dark:text-slate-300"
                      >
                        Mật khẩu
                      </label>
                      <button
                        type="button"
                        onClick={() => switchTab('forgot')}
                        className="text-xs font-medium text-cyan-700 dark:text-cyan-400 hover:underline"
                      >
                        Quên mật khẩu?
                      </button>
                    </div>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                      <input
                        id="login-password"
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Nhập mật khẩu"
                        autoComplete="current-password"
                        className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-10 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      >
                        {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {fieldErrors.password ? (
                      <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                        {fieldErrors.password}
                      </p>
                    ) : null}
                  </div>

                  <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                      className="h-4 w-4 rounded accent-cyan-600"
                    />
                    <span>Ghi nhớ đăng nhập</span>
                  </label>

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    data-testid="auth-login-submit"
                    className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                  >
                    {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : null}
                    <span>Đăng nhập</span>
                  </button>

                  <p className="text-center text-xs text-slate-500 dark:text-slate-400">
                    Chưa có tài khoản?{' '}
                    <button
                      type="button"
                      onClick={() => switchTab('register')}
                      className="font-semibold text-cyan-700 dark:text-cyan-400 hover:underline"
                    >
                      Đăng ký ngay
                    </button>
                  </p>
                </form>
              ) : null}

              {/* TAB 2: REGISTER (Strictly 3 fields: Email, Password, Confirm Password) */}
              {activeTab === 'register' ? (
                <form onSubmit={handleRegisterSubmit} noValidate className="space-y-4">
                  <div>
                    <label
                      htmlFor="register-email"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Email
                    </label>
                    <div className="relative">
                      <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                      <input
                        id="register-email"
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="ban@domain.com"
                        autoComplete="email"
                        className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-3 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                    {fieldErrors.email ? (
                      <p
                        role="alert"
                        data-testid="auth-register-email-error"
                        className="mt-1 text-xs text-red-600 dark:text-red-400"
                      >
                        {fieldErrors.email}
                      </p>
                    ) : null}
                  </div>

                  <div>
                    <label
                      htmlFor="register-password"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Mật khẩu
                    </label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                      <input
                        id="register-password"
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Tối thiểu 6 ký tự"
                        autoComplete="new-password"
                        className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-10 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      >
                        {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {fieldErrors.password ? (
                      <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                        {fieldErrors.password}
                      </p>
                    ) : null}
                  </div>

                  <div>
                    <label
                      htmlFor="register-confirm-password"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Nhập lại mật khẩu
                    </label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                      <input
                        id="register-confirm-password"
                        type={showConfirmPassword ? 'text' : 'password'}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="Xác nhận lại mật khẩu"
                        autoComplete="new-password"
                        className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-10 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((v) => !v)}
                        aria-label={showConfirmPassword ? 'Ẩn mật khẩu xác nhận' : 'Hiện mật khẩu xác nhận'}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      >
                        {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {fieldErrors.confirmPassword ? (
                      <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                        {fieldErrors.confirmPassword}
                      </p>
                    ) : null}
                  </div>

                  <div
                    data-testid="auth-register-trial-note"
                    className="rounded-xl bg-cyan-50/80 dark:bg-cyan-500/10 border border-cyan-500/25 px-3 py-2.5 text-[11px] text-cyan-950 dark:text-cyan-100 leading-relaxed"
                  >
                    <strong className="font-semibold">Dùng thử miễn phí 3 ngày</strong> — mở khóa 100% tính năng Pro (không giới hạn thời lượng video, xuất MP4, tách lời thoại gốc, lưu tự động). Sau 3 ngày cần nâng cấp gói để tiếp tục sử dụng.
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    data-testid="auth-register-submit"
                    className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                  >
                    {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : null}
                    <span>Tạo tài khoản</span>
                  </button>
                </form>
              ) : null}

              {/* TAB 3: FORGOT PASSWORD */}
              {activeTab === 'forgot' ? (
                forgotStep === 'request' ? (
                  <form onSubmit={handleRequestResetSubmit} noValidate className="space-y-4">
                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                      {authMode === 'supabase'
                        ? 'Nhập Email tài khoản để nhận liên kết đặt lại mật khẩu qua email.'
                        : 'Nhập Email tài khoản để nhận mã xác nhận OTP 6 số đặt lại mật khẩu.'}
                    </p>

                    <div>
                      <label
                        htmlFor="forgot-email"
                        className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                      >
                        Email đã đăng ký
                      </label>
                      <div className="relative">
                        <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                        <input
                          id="forgot-email"
                          type="email"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="ban@domain.com"
                          autoComplete="email"
                          className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-3 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                        />
                      </div>
                      {fieldErrors.email ? (
                        <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                          {fieldErrors.email}
                        </p>
                      ) : null}
                    </div>

                    <button
                      type="submit"
                      disabled={isSubmitting}
                      data-testid="auth-forgot-request-submit"
                      className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                    >
                      {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : null}
                      <span>
                        {authMode === 'supabase'
                          ? 'Gửi liên kết đặt lại mật khẩu'
                          : 'Nhận mã xác nhận OTP 6 số'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => switchTab('login')}
                      className="w-full inline-flex items-center justify-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Quay lại Đăng nhập</span>
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handleVerifyOtpSubmit} noValidate className="space-y-3.5">
                    {simulatedOtpCode ? (
                      <div
                        data-testid="local-otp-banner"
                        className="rounded-xl bg-amber-500/10 border border-amber-500/35 px-3.5 py-3 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                            Mã OTP xác nhận
                          </span>
                          <span
                            data-testid="local-otp-code"
                            className="font-mono tabular-nums text-sm font-bold tracking-widest text-amber-900 dark:text-amber-200"
                          >
                            {simulatedOtpCode}
                          </span>
                        </div>
                        <p className="text-[11px] text-amber-700/90 dark:text-amber-300/80">
                          Nhập mã 6 số này kèm mật khẩu mới bên dưới để hoàn tất đặt lại mật khẩu cho {email}.
                        </p>
                      </div>
                    ) : null}

                    <div>
                      <label
                        htmlFor="forgot-otp"
                        className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Mã xác nhận OTP (6 số)
                      </label>
                      <input
                        id="forgot-otp"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={otpInput}
                        onChange={(e) => setOtpInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="Nhập 6 chữ số"
                        className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3.5 py-2.5 text-sm font-mono tabular-nums tracking-widest text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                      {fieldErrors.otp ? (
                        <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                          {fieldErrors.otp}
                        </p>
                      ) : null}
                    </div>

                    <div>
                      <label
                        htmlFor="forgot-new-password"
                        className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Mật khẩu mới
                      </label>
                      <div className="relative">
                        <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                        <input
                          id="forgot-new-password"
                          type={showPassword ? 'text' : 'password'}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder="Tối thiểu 6 ký tự"
                          autoComplete="new-password"
                          className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 pl-9 pr-10 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword((v) => !v)}
                          aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                        >
                          {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                      {fieldErrors.password ? (
                        <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                          {fieldErrors.password}
                        </p>
                      ) : null}
                    </div>

                    <div>
                      <label
                        htmlFor="forgot-confirm-password"
                        className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Nhập lại mật khẩu mới
                      </label>
                      <input
                        id="forgot-confirm-password"
                        type={showPassword ? 'text' : 'password'}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="Nhập lại mật khẩu mới"
                        autoComplete="new-password"
                        className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                      {fieldErrors.confirmPassword ? (
                        <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                          {fieldErrors.confirmPassword}
                        </p>
                      ) : null}
                    </div>

                    <button
                      type="submit"
                      disabled={isSubmitting}
                      data-testid="auth-forgot-verify-submit"
                      className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                    >
                      {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : null}
                      <span>Xác nhận OTP &amp; Đổi mật khẩu</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setForgotStep('request');
                        setOtpInput('');
                        setSimulatedOtpCode(null);
                      }}
                      className="w-full text-xs text-slate-500 hover:text-slate-900 dark:hover:text-slate-200"
                    >
                      Gửi lại mã OTP mới
                    </button>
                  </form>
                )
              ) : null}
            </>
          )}
        </section>

        <div
          data-testid="supabase-connection-status"
          className="mt-4 flex items-center justify-center gap-2 text-[11px] font-medium text-slate-500 dark:text-slate-400 select-none"
        >
          <span
            aria-hidden="true"
            className={`w-2 h-2 rounded-full shrink-0 ${
              isCloudConnected
                ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.65)]'
                : 'bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.55)]'
            }`}
          />
          <span className="truncate">{diagnosticText}</span>
        </div>
      </main>
    </div>
  );
};
