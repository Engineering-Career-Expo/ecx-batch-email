import { useState } from "react";
import { Rocket, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLastDispatch } from "@/hooks/use-campaigns";
import { formatDuration, formatNumber } from "@/lib/format";
import type { Campaign } from "@/types/api";

export function DispatchStartedNotice({ campaign }: { campaign: Campaign }) {
  const last = useLastDispatch(campaign.id);
  const [dismissed, setDismissed] = useState(false);
  const result = last?.status === "success" ? last.data : undefined;

  if (dismissed || campaign.status !== "SENDING" || !result) return null;

  return (
    <section role="status" className="flex items-start gap-3 rounded-3xl border border-emerald-200 bg-emerald-50 p-4 sm:p-5">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white text-emerald-600 shadow-sm">
        <Rocket className="h-5 w-5" />
      </span>
      <div className="min-w-0 flex-1 text-sm">
        <p className="font-semibold text-emerald-900">Sending started</p>
        <p className="text-emerald-800">
          {formatNumber(result.recipientCount)} {result.recipientCount === 1 ? "person" : "people"} in{" "}
          {formatNumber(result.chunkCount)} {result.chunkCount === 1 ? "batch" : "batches"}. It should take about{" "}
          {formatDuration(result.estimatedSeconds)}.
        </p>
      </div>
      <Button variant="ghost" size="icon" aria-label="Dismiss" className="shrink-0 text-emerald-700 hover:bg-emerald-100" onClick={() => setDismissed(true)}>
        <X />
      </Button>
    </section>
  );
}
