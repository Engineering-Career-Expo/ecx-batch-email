import { CheckCircle2, Loader2, MailCheck, RefreshCw, Send } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { useCurrentUser } from "@/hooks/use-auth";
import { useTestSend } from "@/hooks/use-campaigns";
import { getErrorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import type { Campaign } from "@/types/api";

export function isTestCurrent(campaign: Campaign) {
  return campaign.testSentAt !== null && campaign.testTemplateVersionId === campaign.templateVersionId;
}

export function TestSendPanel({ campaign }: { campaign: Campaign }) {
  const user = useCurrentUser();
  const testSend = useTestSend(campaign.id);
  const tested = isTestCurrent(campaign);
  const outdated = campaign.testSentAt !== null && !tested;
  const email = testSend.data?.sentTo ?? user.data?.user.email;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-4 rounded-2xl bg-slate-50 p-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white text-primary shadow-sm">
            <MailCheck className="h-5 w-5" />
          </span>
          <div className="min-w-0 space-y-0.5 text-sm">
            <p className="font-medium text-slate-800">
              It goes to <span className="break-all">{email ?? "your inbox"}</span>
            </p>
            <p className="text-slate-500">
              {campaign.totalRecipients > 0
                ? "It uses details from your list, so you see what people will get."
                : "It uses sample details until you add recipients."}
            </p>
          </div>
        </div>
        <Button
          variant={tested ? "outline" : "default"}
          className="h-11 shrink-0 rounded-xl"
          disabled={testSend.isPending}
          onClick={() => testSend.mutate()}
        >
          {testSend.isPending ? <Loader2 className="animate-spin" /> : tested ? <RefreshCw /> : <Send />}
          {testSend.isPending ? "Sending…" : tested ? "Send again" : "Send test"}
        </Button>
      </div>
      {testSend.isError && <ErrorNote message={getErrorMessage(testSend.error)} />}
      {tested && campaign.testSentAt && (
        <p className="flex items-start gap-2 text-sm text-emerald-700">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          Test sent {formatDateTime(campaign.testSentAt)}. Check your inbox before you send.
        </p>
      )}
      {outdated && (
        <p className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          The template changed after your last test, so send a new one.
        </p>
      )}
    </div>
  );
}
