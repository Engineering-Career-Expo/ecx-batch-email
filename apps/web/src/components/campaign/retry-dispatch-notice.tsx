import { Loader2, RotateCw, TriangleAlert } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { useDispatchCampaign, useDispatchPreview, useLastDispatch } from "@/hooks/use-campaigns";
import { getErrorMessage } from "@/lib/api";
import type { Campaign } from "@/types/api";

export function RetryDispatchNotice({ campaign }: { campaign: Campaign }) {
  const sending = campaign.status === "SENDING";
  const preview = useDispatchPreview(campaign.id, sending, sending ? 10_000 : false);
  const dispatch = useDispatchCampaign(campaign.id);
  const last = useLastDispatch(campaign.id);

  if (!sending || !preview.data?.retryDispatch) return null;

  return (
    <section className="space-y-3 rounded-3xl border border-amber-200 bg-amber-50 p-5 sm:p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white text-amber-600 shadow-sm">
            <TriangleAlert className="h-5 w-5" />
          </span>
          <div className="min-w-0 text-sm">
            <p className="font-semibold text-amber-900">Some batches haven't started</p>
            <p className="text-amber-800">Sending stopped before every batch was queued. Pick up where it left off.</p>
          </div>
        </div>
        <Button className="h-11 shrink-0 rounded-xl" disabled={dispatch.isPending} onClick={() => dispatch.mutate()}>
          {dispatch.isPending ? <Loader2 className="animate-spin" /> : <RotateCw />}
          Retry dispatch
        </Button>
      </div>
      {last?.status === "error" && <ErrorNote message={`The last try failed: ${getErrorMessage(last.error)}`} />}
    </section>
  );
}
