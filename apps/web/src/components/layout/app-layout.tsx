import { NavLink, Outlet, useNavigate } from "react-router";
import { Ban, ChevronDown, LogOut, Mails } from "lucide-react";
import ecxMark from "@/assets/ecx-mark.png";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { UserAvatar } from "@/components/user-avatar";
import { roleLabels, useCurrentUser, useLogout } from "@/hooks/use-auth";
import { Sidebar, SidebarToggle, useSidebarCollapsed, type NavItem } from "@/components/layout/sidebar";
import { cn } from "@/lib/utils";

const links: NavItem[] = [
  { to: "/campaigns", label: "Campaigns", icon: Mails },
  { to: "/suppression", label: "Suppression", icon: Ban },
];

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
              <DropdownMenu>
                <DropdownMenuTrigger className="ml-auto flex min-w-0 items-center gap-2.5 rounded-full border border-slate-200 bg-white py-1 pl-1 pr-3 text-left shadow-sm transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 data-[state=open]:bg-slate-50">
                  <UserAvatar seed={user.email} className="h-9 w-9" />
                  <span className="min-w-0 leading-tight">
                    <span className="block max-w-[8rem] truncate text-sm font-semibold sm:max-w-[12rem]">
                      {user.fullName}
                    </span>
                    <span className="block text-xs font-medium text-ecx-red">
                      {roleLabels[user.role]}
                    </span>
                  </span>
                  <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-64 rounded-2xl p-2">
                  <DropdownMenuLabel className="flex items-center gap-3 font-normal">
                    <UserAvatar seed={user.email} className="h-10 w-10" />
                    <span className="min-w-0">
                      <span className="block truncate font-semibold">{user.fullName}</span>
                      <span className="block truncate text-xs text-slate-500">{user.email}</span>
                    </span>
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={onLogout}
                    disabled={logout.isPending}
                    className="rounded-xl px-3 py-2.5 font-medium text-ecx-red focus:bg-ecx-red/10 focus:text-ecx-red"
                  >
                    <LogOut />
                    Log out
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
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
