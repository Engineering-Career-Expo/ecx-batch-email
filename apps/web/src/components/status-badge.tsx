import { cn } from "@/lib/utils";
import type { CampaignStatus } from "@/types/api";

export type StatusTone = "slate" | "blue" | "amber" | "orange" | "red" | "green";

const toneClasses: Record<StatusTone, { badge: string; dot: string }> = {
  slate: { badge: "bg-slate-100 text-slate-600", dot: "bg-slate-400" },
  blue: { badge: "bg-sky-50 text-sky-700", dot: "bg-sky-500" },
  amber: { badge: "bg-amber-50 text-amber-700", dot: "bg-amber-500" },
  orange: { badge: "bg-orange-50 text-orange-700", dot: "bg-orange-500" },
  red: { badge: "bg-red-50 text-red-700", dot: "bg-red-500" },
  green: { badge: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500" },
};

interface StatusBadgeProps {
  label: string;
  tone: StatusTone;
  pulse?: boolean;
  className?: string;
}

export function StatusBadge({ label, tone, pulse = false, className }: StatusBadgeProps) {
  const classes = toneClasses[tone];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium",
        classes.badge,
        className,
      )}
    >
      <span className="relative flex h-1.5 w-1.5">
        {pulse && (
          <span className={cn("absolute inline-flex h-full w-full animate-ping rounded-full opacity-75", classes.dot)} />
        )}
        <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", classes.dot)} />
      </span>
      {label}
    </span>
  );
}

export const campaignStatuses: Record<CampaignStatus, { label: string; tone: StatusTone }> = {
  DRAFT: { label: "Draft", tone: "slate" },
  SENDING: { label: "Sending", tone: "blue" },
  PAUSED: { label: "Paused", tone: "amber" },
  PAUSED_ERROR: { label: "Paused by error", tone: "red" },
  COMPLETED: { label: "Completed", tone: "green" },
  COMPLETED_WITH_ERRORS: { label: "Completed with errors", tone: "orange" },
  CANCELLED: { label: "Cancelled", tone: "slate" },
};

export function CampaignStatusBadge({ status, className }: { status: CampaignStatus; className?: string }) {
  const { label, tone } = campaignStatuses[status];
  return <StatusBadge label={label} tone={tone} pulse={status === "SENDING"} className={className} />;
}
