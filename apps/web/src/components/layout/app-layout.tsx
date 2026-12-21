import { NavLink, Outlet } from "react-router";
import { Ban, Mails } from "lucide-react";
import ecxMark from "@/assets/ecx-mark.png";
import { cn } from "@/lib/utils";

const links = [
  { to: "/campaigns", label: "Campaigns", icon: Mails },
  { to: "/suppression", label: "Suppression", icon: Ban },
];

export function AppLayout() {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 lg:flex lg:bg-ecx-navy">
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col px-5 py-7 text-white lg:flex">
        <NavLink to="/campaigns" className="flex items-center gap-3 px-2">
          <img src={ecxMark} alt="ECX" className="h-7 w-auto" />
          <span className="text-base font-semibold">Batch Email</span>
        </NavLink>
        <nav className="mt-10 space-y-1">
          {links.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-3 rounded-xl px-4 py-3 text-sm font-medium transition-colors",
                  isActive
                    ? "bg-white text-ecx-navy shadow-sm"
                    : "text-white/60 hover:bg-white/10 hover:text-white",
                )
              }
            >
              <Icon className="h-[18px] w-[18px]" />
              {label}
            </NavLink>
          ))}
        </nav>
        <p className="mt-auto px-2 text-xs text-white/40">ECX 7.0 · Engineering Career Expo</p>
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
