import { useEffect } from "react";
import { CheckCircle2, Loader2, RotateCw, TriangleAlert } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { useRetryFailed } from "@/hooks/use-campaigns";
import { getErrorMessage } from "@/lib/api";
import { formatNumber } from "@/lib/format";
import type { Campaign } from "@/types/api";

function batches(count: number) {
  return `${formatNumber(count)} ${count === 1 ? "batch" : "batches"}`;
}

export function NeedsAttention({ campaign }: { campaign: Campaign }) {
  const retry = useRetryFailed(campaign.id);
  const failed = campaign.chunks.byStatus.FAILED;
  const review = campaign.chunks.byStatus.NEEDS_REVIEW;
  const canRetry = failed > 0 && (campaign.status === "SENDING" || campaign.status === "COMPLETED_WITH_ERRORS");
  const paused = campaign.status === "PAUSED" || campaign.status === "PAUSED_ERROR";
  const { reset } = retry;

  useEffect(() => reset(), [campaign.status, reset]);

  if (failed === 0 && review === 0) return null;

  return (
    <section aria-label="Needs attention" className="space-y-4 rounded-3xl border border-red-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-50 text-ecx-red">
          <TriangleAlert className="h-5 w-5" />
        </span>
        <h2 className="text-lg font-semibold">Needs attention</h2>
      </div>

      <ul className="space-y-2 text-sm text-slate-600">
        {failed > 0 && (
          <li>
            {batches(failed)} failed to send. Retrying sends {failed === 1 ? "it" : "them"} again without emailing anyone twice.
          </li>
        )}
        {review > 0 && (
          <li>
            {batches(review)} {review === 1 ? "needs" : "need"} a manual check before anything else goes out from{" "}
            {review === 1 ? "it" : "them"}.
          </li>
        )}
      </ul>

      {failed > 0 && paused && <p className="text-sm font-medium text-slate-700">Resume the campaign first, then you can retry these.</p>}

      {retry.data && (
        <div className="space-y-2">
          {retry.data.retriedChunks > 0 && (
            <p className="flex items-start gap-2 text-sm text-emerald-700">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              Retrying {batches(retry.data.retriedChunks)} for {formatNumber(retry.data.recipientsReset)} people.
            </p>
          )}
          {retry.data.skipped.length > 0 && (
            <p className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              {batches(retry.data.skipped.length)} {retry.data.skipped.length === 1 ? "is" : "are"} too old to retry safely, so{" "}
              {retry.data.skipped.length === 1 ? "it was" : "they were"} skipped.
            </p>
          )}
        </div>
      )}
      {retry.isError && <ErrorNote message={getErrorMessage(retry.error)} />}

      {canRetry && (
        <Button className="h-11 w-full rounded-xl sm:w-auto" disabled={retry.isPending} onClick={() => retry.mutate()}>
          {retry.isPending ? <Loader2 className="animate-spin" /> : <RotateCw />}
          {retry.isPending ? "Retrying…" : "Retry failed batches"}
        </Button>
      )}
    </section>
  );
}
