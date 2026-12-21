import { Navigate, Outlet, useLocation } from "react-router";
import { getSession } from "@/lib/session";

export function ProtectedRoute() {
  const location = useLocation();
  if (!getSession()) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <Outlet />;
}
