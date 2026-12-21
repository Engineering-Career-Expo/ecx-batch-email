import { NavLink, Outlet, useNavigate } from "react-router";
import { Ban, LogOut, Mails } from "lucide-react";
import ecxMark from "@/assets/ecx-mark.png";
import { Button } from "@/components/ui/button";
import { roleLabels, useCurrentUser, useLogout } from "@/hooks/use-auth";
import { Sidebar, SidebarToggle, useSidebarCollapsed, type NavItem } from "@/components/layout/sidebar";
import { cn } from "@/lib/utils";

const links: NavItem[] = [
  { to: "/campaigns", label: "Campaigns", icon: Mails },
  { to: "/suppression", label: "Suppression", icon: Ban },
];

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join("");
}

export function AppLayout() {
  const [collapsed, toggleSidebar] = useSidebarCollapsed();
  const navigate = useNavigate();
  const user = useCurrentUser().data?.user;
  const logout = useLogout();

  function onLogout() {
    logout.mutate(undefined, { onSettled: () => navigate("/login", { replace: true }) });
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 lg:flex lg:bg-ecx-navy">
      <Sidebar links={links} collapsed={collapsed} />

      <div className="bg-grid min-h-screen min-w-0 flex-1 bg-slate-50 lg:my-3 lg:mr-3 lg:min-h-[calc(100vh-1.5rem)] lg:rounded-[28px]">
        <header className="mx-auto flex h-20 max-w-[1440px] items-center gap-4 px-4 sm:px-6 lg:px-8">
          <img src={ecxMark} alt="ECX" className="h-6 w-auto lg:hidden" />
          <SidebarToggle collapsed={collapsed} onToggle={toggleSidebar} />
          {user && (
            <>
              <p className="hidden text-lg text-slate-500 lg:block">
                Welcome back,{" "}
                <span className="font-semibold text-slate-900">{user.fullName.split(" ")[0]}</span> 👋
              </p>
              <div className="ml-auto flex min-w-0 items-center gap-2.5 sm:gap-3">
                <span
                  aria-hidden
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-ecx-blue to-primary text-sm font-semibold text-white"
                >
                  {initials(user.fullName)}
                </span>
                <div className="min-w-0 leading-tight">
                  <p className="max-w-[9rem] truncate text-sm font-semibold sm:max-w-[14rem]">
                    {user.fullName}
                  </p>
                  <p className="text-xs font-medium text-ecx-red">{roleLabels[user.role]}</p>
                </div>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={onLogout}
                  disabled={logout.isPending}
                  aria-label="Log out"
                  title="Log out"
                  className="h-10 w-10 shrink-0 rounded-full bg-white"
                >
                  <LogOut />
                </Button>
              </div>
            </>
          )}
        </header>
        <main className="mx-auto max-w-[1440px] px-4 pb-32 pt-6 sm:px-6 lg:px-8 lg:pb-10">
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
