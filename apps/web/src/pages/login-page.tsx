import { useState, type FormEvent } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { AlertCircle, ArrowRight, Eye, EyeOff, Loader2, Lock, Mail, Sparkles } from "lucide-react";
import ecxLogo from "@/assets/ecx-logo.png";
import { SendIllustration } from "@/components/illustrations/send-illustration";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLogin } from "@/hooks/use-auth";
import { ApiError } from "@/lib/api";
import { getSession } from "@/lib/session";
import { isEmail } from "@/lib/utils";

const fieldClass =
  "h-12 rounded-xl border-slate-200 bg-slate-50 pl-11 text-base shadow-none transition-colors focus-visible:bg-white focus-visible:ring-2 focus-visible:ring-primary/30 md:text-sm";

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 429)
    return "Too many attempts. Try again in a few minutes.";
  if (error instanceof ApiError && error.status === 400)
    return "Check your email address and password, then try again.";
  if (error instanceof ApiError && error.status === 401) return error.message;
  if (error instanceof ApiError && error.code === "NETWORK_ERROR") return error.message;
  return "Something went wrong. Please try again.";
}

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const login = useLogin();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const from = (location.state as { from?: string } | null)?.from ?? "/campaigns";

  if (getSession() && !login.isSuccess) return <Navigate to="/campaigns" replace />;

  const error = emailError ?? (login.isError ? errorMessage(login.error) : null);

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!isEmail(email.trim())) {
      login.reset();
      setEmailError("Enter a valid email address.");
      return;
    }
    login.mutate(
      { email: email.trim(), password },
      { onSuccess: () => navigate(from === "/login" ? "/campaigns" : from, { replace: true }) },
    );
  }

  return (
    <div className="bg-grid flex min-h-screen items-center justify-center bg-slate-50 p-3 sm:p-6">
      <div className="grid w-full max-w-5xl gap-3 rounded-[28px] bg-white p-2 shadow-xl shadow-slate-900/5 ring-1 ring-slate-900/5 sm:p-3 lg:grid-cols-2">
        <aside className="relative hidden min-h-[600px] flex-col overflow-hidden rounded-[22px] bg-gradient-to-br from-primary to-[#014f86] p-10 text-white lg:flex">
          <h2 className="max-w-xs text-4xl font-semibold leading-tight">One message. Every inbox.</h2>
          <p className="mt-3 max-w-sm text-base text-white/75">
            Send ECX campaign emails to a track or the whole community in one go.
          </p>
          <SendIllustration className="mt-auto w-full max-w-md self-center" />
        </aside>

        <main className="flex flex-col px-4 py-6 sm:px-10 sm:py-8 lg:px-12">
          <img src={ecxLogo} alt="Engineering Career Expo" className="h-8 w-auto self-start sm:h-9" />

          <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center py-10">
            <span className="mb-5 inline-flex items-center gap-1.5 self-start rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
              <Sparkles className="h-3.5 w-3.5" />
              Welcome back
            </span>
            <h1 className="text-3xl font-semibold tracking-tight text-slate-900">
              Log in to Batch Email
            </h1>
            <p className="mt-2 text-sm text-slate-500">
              Use the email and password your admin gave you.
            </p>

            <form className="mt-8 space-y-5" onSubmit={onSubmit} noValidate>
              {error && (
                <div
                  id="login-error"
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              <div className="space-y-2">
                <Label htmlFor="email" className="text-slate-700">
                  Email address
                </Label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <Input
                    id="email"
                    type="email"
                    autoComplete="email"
                    inputMode="email"
                    placeholder="you@ecx.com.ng"
                    required
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setEmailError(null);
                    }}
                    aria-invalid={emailError !== null}
                    aria-describedby={error ? "login-error" : undefined}
                    className={fieldClass}
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="password" className="text-slate-700">
                  Password
                </Label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <Input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    placeholder="Enter your password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    aria-describedby={error ? "login-error" : undefined}
                    className={`${fieldClass} pr-12`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-pressed={showPassword}
                    className="absolute right-2 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              <Button
                type="submit"
                className="h-12 w-full rounded-xl text-base shadow-lg shadow-primary/25"
                disabled={login.isPending || !email.trim() || !password}
              >
                {login.isPending ? (
                  <>
                    <Loader2 className="animate-spin" />
                    Logging in…
                  </>
                ) : (
                  <>
                    Log in
                    <ArrowRight />
                  </>
                )}
              </Button>
            </form>
          </div>

          <p className="text-center text-xs text-slate-400">
            © 2026 Engineering Career Expo (ECX), UNILAG
          </p>
        </main>
      </div>
    </div>
  );
}
