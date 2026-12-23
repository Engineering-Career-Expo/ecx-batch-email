import { cn } from "@/lib/utils";
import type { CampaignStatus, ChunkStatus, RecipientStatus, SuppressionReason } from "@/types/api";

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

export const recipientStatuses: Record<RecipientStatus, { label: string; tone: StatusTone }> = {
  PENDING: { label: "Waiting", tone: "slate" },
  SENT: { label: "Sent", tone: "blue" },
  DELIVERED: { label: "Delivered", tone: "green" },
  BOUNCED: { label: "Bounced", tone: "red" },
  COMPLAINED: { label: "Complained", tone: "orange" },
  SUPPRESSED: { label: "Suppressed", tone: "amber" },
  FAILED: { label: "Failed", tone: "red" },
  CANCELLED: { label: "Cancelled", tone: "slate" },
};

export function RecipientStatusBadge({ status, className }: { status: RecipientStatus; className?: string }) {
  const { label, tone } = recipientStatuses[status];
  return <StatusBadge label={label} tone={tone} className={className} />;
}

export const chunkStatuses: Record<ChunkStatus, { label: string; tone: StatusTone }> = {
  PLANNED: { label: "Planned", tone: "slate" },
  QUEUED: { label: "Queued", tone: "blue" },
  SENDING: { label: "Sending", tone: "blue" },
  RETRY: { label: "Retrying", tone: "amber" },
  HELD: { label: "Held", tone: "amber" },
  SENT: { label: "Sent", tone: "green" },
  FAILED: { label: "Failed", tone: "red" },
  CANCELLED: { label: "Cancelled", tone: "slate" },
  NEEDS_REVIEW: { label: "Needs review", tone: "orange" },
};

export const suppressionReasons: Record<SuppressionReason, { label: string; tone: StatusTone }> = {
  HARD_BOUNCE: { label: "Hard bounce", tone: "red" },
  COMPLAINT: { label: "Complaint", tone: "orange" },
  UNSUBSCRIBE: { label: "Unsubscribed", tone: "amber" },
  MANUAL: { label: "Added by hand", tone: "slate" },
};

export function SuppressionReasonBadge({ reason, className }: { reason: SuppressionReason; className?: string }) {
  const { label, tone } = suppressionReasons[reason];
  return <StatusBadge label={label} tone={tone} className={className} />;
}
