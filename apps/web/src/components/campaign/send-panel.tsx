import { useState } from "react";
import { CheckCircle2, CircleAlert, Loader2, Rocket } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useDispatchCampaign, useDispatchPreview } from "@/hooks/use-campaigns";
import { getErrorMessage } from "@/lib/api";
import { formatDuration, formatNumber } from "@/lib/format";
import type { Campaign, DispatchBlocker, DispatchPreview } from "@/types/api";

function blockerMessage(blocker: DispatchBlocker, campaign: Campaign) {
  switch (blocker.code) {
    case "TEST_SEND_REQUIRED":
      return campaign.testSentAt ? "The template changed after your last test. Send a new test." : "Send yourself a test first.";
    case "NO_RECIPIENTS":
      return "Add recipients first.";
    case "NO_SENDABLE_RECIPIENTS":
      return "Everyone on your list is suppressed, so there's no one to send to.";
    case "RELEASE_GATE":
      return "Sending is locked until the sender domain passes its SPF, DKIM and DMARC checks. An admin needs to sort this out.";
    case "MISSING_REQUIRED_VARIABLES":
      return "Some people on your list are missing columns this template needs, so parts of their email would be blank. Check the columns under Recipients.";
    case "SENDER_DOMAIN_NOT_ALLOWED":
      return "The sender address isn't on an allowed domain. Ask an admin to check the sender settings.";
    default:
      return blocker.message;
  }
}

function people(count: number) {
  return `${formatNumber(count)} ${count === 1 ? "person" : "people"}`;
}

export function SendPanel({ campaign }: { campaign: Campaign }) {
  const preview = useDispatchPreview(campaign.id);
  const [confirming, setConfirming] = useState(false);

  if (preview.isPending) {
    return (
      <div aria-label="Checking the campaign" className="animate-pulse space-y-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[0, 1, 2, 3].map((item) => (
            <div key={item} className="h-[74px] rounded-2xl bg-slate-100" />
          ))}
        </div>
        <div className="h-12 w-48 rounded-xl bg-slate-100" />
      </div>
    );
  }

  if (preview.isError) {
    return (
      <div className="space-y-3">
        <ErrorNote message={getErrorMessage(preview.error)} />
        <Button variant="outline" className="h-11 rounded-xl" onClick={() => preview.refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  const data = preview.data;
  const ready = data.blockers.length === 0;

  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Will get it" value={formatNumber(data.sendableRecipients)} />
        <Stat label="Suppressed" value={formatNumber(data.suppressedCount)} />
        <Stat label="Batches" value={formatNumber(data.chunkCount)} />
        <Stat label="Takes about" value={data.chunkCount > 0 ? formatDuration(data.estimatedSeconds) : "—"} />
      </dl>

      {ready ? (
        <p className="flex items-start gap-2 text-sm text-emerald-700">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          Everything checks out. You're ready to send.
        </p>
      ) : (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
          <p className="text-sm font-semibold text-amber-900">Before you can send</p>
          <ul className="mt-2 space-y-2">
            {data.blockers.map((blocker) => (
              <li key={blocker.code} className="flex items-start gap-2 text-sm text-amber-800">
                <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                {blockerMessage(blocker, campaign)}
              </li>
            ))}
          </ul>
        </div>
      )}

      <Button className="h-12 w-full rounded-xl px-6 sm:w-auto" disabled={!ready} onClick={() => setConfirming(true)}>
        <Rocket />
        Send to {people(data.sendableRecipients)}
      </Button>

      <DispatchDialog campaign={campaign} preview={data} open={confirming} onClose={() => setConfirming(false)} />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-slate-100 bg-slate-50/70 px-4 py-3">
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tracking-tight">{value}</dd>
    </div>
  );
}

interface DispatchDialogProps {
  campaign: Campaign;
  preview: DispatchPreview;
  open: boolean;
  onClose: () => void;
}

function DispatchDialog({ campaign, preview, open, onClose }: DispatchDialogProps) {
  const dispatch = useDispatchCampaign(campaign.id);

  function onOpenChange(next: boolean) {
    if (next || dispatch.isPending) return;
    dispatch.reset();
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-3xl">
        <DialogHeader>
          <DialogTitle>Send this campaign?</DialogTitle>
          <DialogDescription>
            “{campaign.name}” goes out to {people(preview.sendableRecipients)} now. You can pause or cancel while it sends.
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-3 divide-x divide-slate-100 rounded-2xl border border-slate-100 bg-slate-50/70 py-3 text-center">
          <div>
            <dt className="text-xs text-slate-500">Recipients</dt>
            <dd className="mt-1 font-semibold">{formatNumber(preview.sendableRecipients)}</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500">Batches</dt>
            <dd className="mt-1 font-semibold">{formatNumber(preview.chunkCount)}</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500">Takes about</dt>
            <dd className="mt-1 font-semibold">{formatDuration(preview.estimatedSeconds)}</dd>
          </div>
        </dl>
        {dispatch.isError && <ErrorNote message={getErrorMessage(dispatch.error)} />}
        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" className="h-11 rounded-xl" disabled={dispatch.isPending} onClick={() => onOpenChange(false)}>
            Not yet
          </Button>
          <Button type="button" className="h-11 rounded-xl" disabled={dispatch.isPending} onClick={() => dispatch.mutate()}>
            {dispatch.isPending ? <Loader2 className="animate-spin" /> : <Rocket />}
            {dispatch.isPending ? "Sending…" : "Send now"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
