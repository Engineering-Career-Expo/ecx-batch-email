import { NavLink, Outlet } from "react-router";
import { Ban, Mails } from "lucide-react";
import ecxMark from "@/assets/ecx-mark.png";
import { cn } from "@/lib/utils";

const links = [
  { to: "/campaigns", label: "Campaigns", hint: "Create and send emails", icon: Mails },
  { to: "/suppression", label: "Suppression", hint: "Addresses we never email", icon: Ban },
];

export function AppLayout() {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 lg:flex lg:bg-ecx-navy">
      <aside className="sticky top-0 hidden h-screen w-72 shrink-0 flex-col px-4 py-6 text-white lg:flex">
        <NavLink to="/campaigns" className="flex items-center gap-3 rounded-2xl px-3 py-2">
          <img src={ecxMark} alt="ECX" className="h-7 w-auto" />
          <span className="h-6 w-px bg-white/15" />
          <span className="text-base font-semibold">Batch Email</span>
        </NavLink>

        <p className="mt-10 px-3 text-[11px] font-semibold uppercase tracking-[0.18em] text-white/40">
          Menu
        </p>
        <nav className="mt-3 space-y-2">
          {links.map(({ to, label, hint, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                cn(
                  "group relative flex items-center gap-3 rounded-2xl p-2.5 transition-colors",
                  isActive ? "bg-white text-ecx-navy shadow-lg shadow-black/20" : "text-white/70 hover:bg-white/5 hover:text-white",
                )
              }
            >
              {({ isActive }) => (
                <>
                  <span
                    className={cn(
                      "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-colors",
                      isActive ? "bg-primary text-white" : "bg-white/5 text-white/70 group-hover:bg-white/10",
                    )}
                  >
                    <Icon className="h-[18px] w-[18px]" />
                  </span>
                  <span className="min-w-0 leading-tight">
                    <span className="block text-sm font-semibold">{label}</span>
                    <span className={cn("block truncate text-xs", isActive ? "text-slate-500" : "text-white/40")}>
                      {hint}
                    </span>
                  </span>
                </>
              )}
            </NavLink>
          ))}
        </nav>

        <div className="mt-auto rounded-2xl border border-white/10 bg-white/5 p-4">
          <div className="flex gap-1">
            <span className="h-1.5 w-6 rounded-full bg-ecx-blue" />
            <span className="h-1.5 w-6 rounded-full bg-ecx-yellow" />
            <span className="h-1.5 w-6 rounded-full bg-ecx-red" />
          </div>
          <p className="mt-3 text-sm font-semibold">ECX 7.0</p>
          <p className="text-xs text-white/50">Engineering Career Expo, UNILAG</p>
        </div>
      </aside>

      <div className="bg-grid min-h-screen min-w-0 flex-1 bg-slate-50 lg:my-3 lg:mr-3 lg:min-h-[calc(100vh-1.5rem)] lg:rounded-[28px]">
        <header className="flex items-center gap-3 px-4 pt-5 sm:px-8 lg:pt-7">
          <img src={ecxMark} alt="ECX" className="h-6 w-auto lg:hidden" />
        </header>
        <main className="mx-auto max-w-6xl px-4 pb-32 pt-8 sm:px-8 lg:pb-10">
          <Outlet />
        </main>
      </div>

      <nav className="fixed inset-x-4 bottom-4 z-20 mx-auto grid max-w-sm grid-cols-2 gap-1 rounded-full border border-slate-200 bg-white/95 p-1.5 shadow-lg shadow-slate-900/10 backdrop-blur lg:hidden">
        {links.map(({ to, label, icon: Icon }) => (
          <NavLink
            key={to}
            to={to}
            className={({ isActive }) =>
              cn(
                "flex items-center justify-center gap-2 rounded-full py-3 text-sm font-medium transition-colors",
                isActive ? "bg-ecx-navy text-white" : "text-slate-500 hover:text-slate-900",
              )
            }
          >
            <Icon className="h-[18px] w-[18px]" />
            {label}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}
