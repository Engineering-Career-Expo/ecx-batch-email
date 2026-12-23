import { useEffect } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { Loader2, RotateCw, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCurrentUser } from "@/hooks/use-auth";
import { clearSession, getSession, onSessionEnded } from "@/lib/session";

const MAX_TIMEOUT = 2 ** 31 - 1;

function signOut() {
  clearSession();
  window.location.replace("/login");
}

export function ProtectedRoute() {
  const location = useLocation();
  const session = getSession();
  const me = useCurrentUser();
  const expiresAt = session?.expiresAt;

  useEffect(() => onSessionEnded(signOut), []);

  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(
      signOut,
      Math.min(new Date(expiresAt).getTime() - Date.now(), MAX_TIMEOUT),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);

  if (!session)
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: location.pathname + location.search + location.hash }}
      />
    );
  if (!me.data && me.isError)
    return <SessionError retrying={me.isFetching} onRetry={() => void me.refetch()} />;
  if (!me.data)
    return (
      <div className="bg-grid flex min-h-screen items-center justify-center bg-slate-50" aria-busy="true">
        <Loader2 className="h-6 w-6 animate-spin text-primary" aria-label="Loading" />
      </div>
    );
  return <Outlet />;
}

function SessionError({ retrying, onRetry }: { retrying: boolean; onRetry: () => void }) {
  return (
    <div className="bg-grid flex min-h-screen items-center justify-center bg-slate-50 p-4">
      <div
        role="alert"
        className="w-full max-w-sm rounded-3xl bg-white p-8 text-center shadow-xl shadow-slate-900/5 ring-1 ring-slate-900/5"
      >
        <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          <WifiOff className="h-6 w-6" />
        </span>
        <h1 className="mt-5 text-lg font-semibold text-slate-900">We couldn't reach Batch Email</h1>
        <p className="mt-2 text-sm text-slate-500">
          You're still logged in. Check your connection and try again.
        </p>
        <Button className="mt-6 h-11 w-full rounded-xl" disabled={retrying} onClick={onRetry}>
          {retrying ? <Loader2 className="animate-spin" /> : <RotateCw />}
          {retrying ? "Trying again…" : "Try again"}
        </Button>
        <Button
          variant="ghost"
          className="mt-2 h-11 w-full rounded-xl text-slate-500"
          onClick={signOut}
        >
          Log in again
        </Button>
      </div>
    </div>
  );
}
