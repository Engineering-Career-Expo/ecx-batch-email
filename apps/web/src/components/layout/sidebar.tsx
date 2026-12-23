import { useState } from "react";
import { NavLink } from "react-router";
import { PanelLeftClose, PanelLeftOpen, type LucideIcon } from "lucide-react";
import ecxMark from "@/assets/ecx-mark.png";
import { cn } from "@/lib/utils";

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
}

const storageKey = "ecx.sidebarCollapsed";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(storageKey) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(value: boolean) {
  try {
    localStorage.setItem(storageKey, value ? "1" : "0");
  } catch {
    return;
  }
}

export function useSidebarCollapsed() {
  const [collapsed, setCollapsed] = useState(readCollapsed);

  function toggle() {
    setCollapsed((value) => {
      writeCollapsed(!value);
      return !value;
    });
  }

  return [collapsed, toggle] as const;
}

export function SidebarToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const Icon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={label}
      aria-expanded={!collapsed}
      title={label}
      className="hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-500 shadow-sm transition-colors hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 lg:flex"
    >
      <Icon className="h-[18px] w-[18px]" />
    </button>
  );
}

export function Sidebar({ links, collapsed }: { links: NavItem[]; collapsed: boolean }) {
  return (
    <aside
      className={cn(
        "sticky top-0 z-20 hidden h-screen shrink-0 flex-col pb-6 pt-7 text-white transition-[width] duration-200 lg:flex",
        collapsed ? "w-24 items-center px-3" : "w-72 px-4",
      )}
    >
      <NavLink
        to="/campaigns"
        aria-label="Batch Email home"
        className={cn(
          "flex h-12 items-center gap-3 rounded-2xl",
          collapsed ? "w-12 justify-center bg-white/5" : "px-3",
        )}
      >
        <img src={ecxMark} alt="ECX" className={cn("w-auto", collapsed ? "h-3.5" : "h-7")} />
        {!collapsed && (
          <>
            <span className="h-6 w-px bg-white/15" />
            <span className="text-base font-semibold">Batch Email</span>
          </>
        )}
      </NavLink>

      {!collapsed && (
        <p className="mt-8 px-3 text-[11px] font-semibold uppercase tracking-[0.18em] text-white/40">
          Menu
        </p>
      )}
      <nav className={cn("space-y-4", collapsed ? "mt-8 flex flex-col items-center" : "mt-3")}>
        {links.map(({ to, label, icon: Icon }) =>
          collapsed ? (
            <NavLink
              key={to}
              to={to}
              aria-label={label}
              className={({ isActive }) =>
                cn(
                  "group relative flex h-12 w-12 items-center justify-center rounded-2xl transition-colors",
                  isActive
                    ? "bg-primary text-white shadow-lg shadow-primary/30"
                    : "bg-white/5 text-white/60 hover:bg-white/10 hover:text-white",
                )
              }
            >
              <Icon className="h-5 w-5" />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-full top-1/2 ml-8 -translate-x-1 -translate-y-1/2 whitespace-nowrap rounded-lg bg-ecx-navy px-3 py-1.5 text-xs font-medium text-white opacity-0 shadow-xl shadow-slate-900/20 transition-all duration-150 group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100"
              >
                <span className="absolute -left-1 top-1/2 h-2 w-2 -translate-y-1/2 rotate-45 rounded-[1px] bg-ecx-navy" />
                {label}
              </span>
            </NavLink>
          ) : (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                cn(
                  "group flex items-center gap-3 rounded-2xl p-2.5 transition-colors",
                  isActive
                    ? "bg-white text-ecx-navy shadow-lg shadow-black/20"
                    : "text-white/70 hover:bg-white/5 hover:text-white",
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
                  <span className="text-sm font-semibold">{label}</span>
                </>
              )}
            </NavLink>
          ),
        )}
      </nav>

      {collapsed ? (
        <div className="mt-auto flex gap-1" aria-hidden>
          <span className="h-1.5 w-3 rounded-full bg-ecx-blue" />
          <span className="h-1.5 w-3 rounded-full bg-ecx-yellow" />
          <span className="h-1.5 w-3 rounded-full bg-ecx-red" />
        </div>
      ) : (
        <div className="mt-auto rounded-2xl border border-white/10 bg-white/5 p-4">
          <div className="flex gap-1">
            <span className="h-1.5 w-6 rounded-full bg-ecx-blue" />
            <span className="h-1.5 w-6 rounded-full bg-ecx-yellow" />
            <span className="h-1.5 w-6 rounded-full bg-ecx-red" />
          </div>
          <p className="mt-3 text-sm font-semibold">ECX 7.0</p>
          <p className="text-xs text-white/50">Engineering Career Expo, UNILAG</p>
        </div>
      )}
    </aside>
  );
}
