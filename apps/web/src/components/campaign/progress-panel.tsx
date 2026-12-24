import { useEffect, useState, type ReactNode } from "react";
import { Ban, CheckCircle2, CircleAlert, Loader2, Pause, Play, XCircle } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { StatusBadge, chunkStatuses } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { useCancelCampaign, usePauseCampaign, useResumeCampaign } from "@/hooks/use-campaigns";
import { getErrorMessage } from "@/lib/api";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { Campaign, ChunkStatus } from "@/types/api";

const BATCH_LEASE_MS = 120_000;

function useFinishingBatch(campaign: Campaign) {
  const pausedAt = new Date(campaign.updatedAt).getTime();
  const waiting = campaign.status === "PAUSED" && campaign.chunks.byStatus.SENDING > 0;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!waiting) return;
    const left = pausedAt + BATCH_LEASE_MS - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), left);
    return () => window.clearTimeout(timer);
  }, [waiting, pausedAt]);

  return waiting && Math.max(now, Date.now()) < pausedAt + BATCH_LEASE_MS;
}

export function ProgressPanel({ campaign }: { campaign: Campaign }) {
  const { counters } = campaign;
  const total = counters.totalRecipients;
  const done = total - counters.pending;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
  const extras = [
    { label: "waiting", value: counters.pending },
    { label: "suppressed", value: counters.suppressed },
    { label: "complaints", value: counters.complained },
    { label: "cancelled", value: counters.cancelled },
  ].filter((item) => item.value > 0);

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <div className="flex items-end justify-between gap-4">
          <p className="text-4xl font-semibold tracking-tight">{percent}%</p>
          <p className="pb-1 text-right text-sm text-slate-500">
            {formatNumber(done)} of {formatNumber(total)} handled
          </p>
        </div>
        <Progress value={percent} aria-label="Sending progress" className="h-3 bg-slate-100" />
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Metric label="Sent" value={counters.sent} tone="text-slate-900" />
        <Metric label="Delivered" value={counters.delivered} tone="text-emerald-600" />
        <Metric label="Bounced" value={counters.bounced} tone="text-ecx-red" />
        <Metric label="Failed" value={counters.failed} tone="text-ecx-red" />
      </dl>

      {extras.length > 0 && (
        <p className="text-sm text-slate-500">
          {extras.map((item) => `${formatNumber(item.value)} ${item.label}`).join(" · ")}
        </p>
      )}

      <Batches campaign={campaign} />
      <StatusNote campaign={campaign} />
      <Controls campaign={campaign} />
    </div>
  );
}

function Metric({ label, value, tone }: { label: string; value: number; tone: string }) {
  return (
    <div className="rounded-2xl border border-slate-100 bg-slate-50/70 px-4 py-3">
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className={cn("mt-1 text-lg font-semibold tracking-tight", tone)}>{formatNumber(value)}</dd>
    </div>
  );
}

function Batches({ campaign }: { campaign: Campaign }) {
  const entries = (Object.entries(campaign.chunks.byStatus) as [ChunkStatus, number][]).filter(([, count]) => count > 0);
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="mr-1 text-sm font-medium text-slate-700">
        {formatNumber(campaign.chunks.total)} {campaign.chunks.total === 1 ? "batch" : "batches"}
      </span>
      {entries.map(([status, count]) => (
        <StatusBadge key={status} label={`${formatNumber(count)} ${chunkStatuses[status].label.toLowerCase()}`} tone={chunkStatuses[status].tone} />
      ))}
    </div>
  );
}

function StatusNote({ campaign }: { campaign: Campaign }) {
  const finishing = useFinishingBatch(campaign);
  switch (campaign.status) {
    case "SENDING":
      return (
        <Note tone="blue" icon={<Loader2 className="h-4 w-4 animate-spin" />}>
          Sending in batches. This page updates on its own.
        </Note>
      );
    case "PAUSED":
      return finishing ? (
        <Note tone="amber" icon={<Loader2 className="h-4 w-4 animate-spin" />}>
          Finishing in-flight batch…
        </Note>
      ) : (
        <Note tone="amber" icon={<Pause className="h-4 w-4" />}>
          Paused. Nothing new goes out until you resume.
        </Note>
      );
    case "PAUSED_ERROR":
      return (
        <Note tone="red" icon={<CircleAlert className="h-4 w-4" />}>
          {campaign.lastError ? (
            <span className="min-w-0">
              Sending stopped because of an error. Fix it, then resume.
              <span className="mt-1 block break-words font-normal">Reason: {campaign.lastError}</span>
            </span>
          ) : (
            "Sending stopped because of an error. Check what went wrong, then resume."
          )}
        </Note>
      );
    case "COMPLETED":
      return (
        <Note tone="green" icon={<CheckCircle2 className="h-4 w-4" />}>
          All done. Every email on the list has been handled.
        </Note>
      );
    case "COMPLETED_WITH_ERRORS":
      return (
        <Note tone="orange" icon={<CircleAlert className="h-4 w-4" />}>
          Finished, but some emails didn't go out.
        </Note>
      );
    case "CANCELLED":
      return (
        <Note tone="slate" icon={<Ban className="h-4 w-4" />}>
          Cancelled. People who hadn't got it yet won't get it.
        </Note>
      );
    default:
      return null;
  }
}

const noteTones = {
  blue: "bg-sky-50 text-sky-800",
  amber: "bg-amber-50 text-amber-800",
  red: "bg-red-50 text-red-800",
  green: "bg-emerald-50 text-emerald-800",
  orange: "bg-orange-50 text-orange-800",
  slate: "bg-slate-100 text-slate-700",
};

function Note({ tone, icon, children }: { tone: keyof typeof noteTones; icon: ReactNode; children: ReactNode }) {
  return (
    <p role="status" className={cn("flex items-center gap-2.5 rounded-2xl px-4 py-3 text-sm font-medium", noteTones[tone])}>
      <span className="shrink-0">{icon}</span>
      {children}
    </p>
  );
}

function Controls({ campaign }: { campaign: Campaign }) {
  const pause = usePauseCampaign(campaign.id);
  const resume = useResumeCampaign(campaign.id);
  const [cancelling, setCancelling] = useState(false);
  const { reset: resetPause } = pause;
  const { reset: resetResume } = resume;

  useEffect(() => {
    resetPause();
    resetResume();
  }, [campaign.status, resetPause, resetResume]);

  const canPause = campaign.status === "SENDING";
  const canResume = campaign.status === "PAUSED" || campaign.status === "PAUSED_ERROR";
  if (!canPause && !canResume) return null;
  const error = pause.error ?? resume.error;

  return (
    <div className="space-y-3 border-t border-slate-100 pt-5">
      {error && <ErrorNote message={getErrorMessage(error)} />}
      <div className="flex flex-col gap-2 sm:flex-row">
        {canPause && (
          <Button variant="outline" className="h-11 rounded-xl" disabled={pause.isPending} onClick={() => pause.mutate()}>
            {pause.isPending ? <Loader2 className="animate-spin" /> : <Pause />}
            {pause.isPending ? "Pausing…" : "Pause"}
          </Button>
        )}
        {canResume && (
          <Button className="h-11 rounded-xl" disabled={resume.isPending} onClick={() => resume.mutate()}>
            {resume.isPending ? <Loader2 className="animate-spin" /> : <Play />}
            {resume.isPending ? "Resuming…" : "Resume"}
          </Button>
        )}
        <Button
          variant="ghost"
          className="h-11 rounded-xl text-ecx-red hover:bg-red-50 hover:text-ecx-red sm:ml-auto"
          onClick={() => setCancelling(true)}
        >
          <XCircle />
          Cancel campaign
        </Button>
      </div>
      <CancelDialog campaign={campaign} open={cancelling} onClose={() => setCancelling(false)} />
    </div>
  );
}

function CancelDialog({ campaign, open, onClose }: { campaign: Campaign; open: boolean; onClose: () => void }) {
  const cancel = useCancelCampaign(campaign.id);

  function onOpenChange(next: boolean) {
    if (next || cancel.isPending) return;
    cancel.reset();
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-3xl">
        <DialogHeader>
          <DialogTitle>Cancel this campaign?</DialogTitle>
          <DialogDescription>
            {formatNumber(campaign.counters.pending)} people who haven't got it yet won't get it. Emails already sent stay sent. This can't be undone.
          </DialogDescription>
        </DialogHeader>
        {cancel.isError && <ErrorNote message={getErrorMessage(cancel.error)} />}
        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" className="h-11 rounded-xl" disabled={cancel.isPending} onClick={() => onOpenChange(false)}>
            Keep sending
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="h-11 rounded-xl"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate(undefined, { onSuccess: onClose })}
          >
            {cancel.isPending && <Loader2 className="animate-spin" />}
            Cancel campaign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
