import { useEffect } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { Loader2 } from "lucide-react";
import { useCurrentUser } from "@/hooks/use-auth";
import { clearSession, getSession } from "@/lib/session";

const MAX_TIMEOUT = 2 ** 31 - 1;

export function ProtectedRoute() {
  const location = useLocation();
  const session = getSession();
  const me = useCurrentUser();
  const expiresAt = session?.expiresAt;

  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(
      () => {
        clearSession();
        window.location.replace("/login");
      },
      Math.min(new Date(expiresAt).getTime() - Date.now(), MAX_TIMEOUT),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);

  if (!session || me.isError)
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (me.isPending)
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50" aria-busy="true">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading" />
      </div>
    );
  return <Outlet />;
}
