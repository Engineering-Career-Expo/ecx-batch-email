import { NavLink, Outlet } from "react-router";
import { Ban, Mails } from "lucide-react";
import ecxLogo from "@/assets/ecx-logo.png";
import ecxMark from "@/assets/ecx-mark.png";
import { cn } from "@/lib/utils";

const links = [
  { to: "/campaigns", label: "Campaigns", icon: Mails },
  { to: "/suppression", label: "Suppression", icon: Ban },
];

function NavItems({ className }: { className?: string }) {
  return (
    <nav className={className}>
      {links.map(({ to, label, icon: Icon }) => (
        <NavLink
          key={to}
          to={to}
          className={({ isActive }) =>
            cn(
              "inline-flex items-center justify-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition-colors",
              isActive
                ? "bg-primary/10 text-primary"
                : "text-slate-500 hover:bg-slate-100 hover:text-slate-900",
            )
          }
        >
          <Icon className="h-4 w-4" />
          {label}
        </NavLink>
      ))}
    </nav>
  );
}

export function AppLayout() {
  return (
    <div className="bg-grid min-h-screen bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-20 px-3 pt-3 sm:px-6 sm:pt-4">
        <div className="mx-auto max-w-6xl rounded-2xl border border-slate-200/80 bg-white/90 shadow-sm shadow-slate-900/5 backdrop-blur">
          <div className="flex items-center gap-3 px-3 py-2.5 sm:gap-5 sm:px-5 sm:py-3">
            <NavLink to="/campaigns" className="flex shrink-0 items-center gap-3">
              <img src={ecxMark} alt="ECX" className="h-6 w-auto sm:hidden" />
              <img src={ecxLogo} alt="Engineering Career Expo" className="hidden h-8 w-auto sm:block" />
              <span className="hidden h-6 w-px bg-slate-200 lg:block" />
              <span className="hidden text-sm font-medium text-slate-500 lg:block">Batch Email</span>
            </NavLink>
            <NavItems className="hidden gap-1 md:flex" />
          </div>
          <NavItems className="grid grid-cols-2 gap-1 border-t border-slate-100 p-1.5 md:hidden" />
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
        <Outlet />
      </main>
    </div>
  );
}
