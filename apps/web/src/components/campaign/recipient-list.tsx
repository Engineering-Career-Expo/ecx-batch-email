import { useState } from "react";
import { Loader2, Trash2, Users } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { RecipientStatusBadge, recipientStatuses } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useRemoveRecipient, useRecipients } from "@/hooks/use-campaigns";
import { getErrorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { recipientErrorMessage } from "@/lib/recipient-errors";
import type { RecipientItem, RecipientStatus } from "@/types/api";

const ALL = "all";
const FILTERS = Object.keys(recipientStatuses) as RecipientStatus[];

function lastEvent(recipient: RecipientItem) {
  return recipient.complainedAt ?? recipient.bouncedAt ?? recipient.deliveredAt ?? recipient.sentAt;
}

function problem(recipient: RecipientItem) {
  if (recipient.status === "BOUNCED" && recipient.bounceType) return `${recipient.bounceType.toLowerCase()} bounce`;
  if (recipient.status === "FAILED" && recipient.errorCode) return recipient.errorCode;
  return undefined;
}

interface RecipientListProps {
  campaignId: string;
  live: boolean;
  editable?: boolean;
}

export function RecipientList({ campaignId, live, editable = false }: RecipientListProps) {
  const [filter, setFilter] = useState(ALL);
  const status = filter === ALL ? undefined : (filter as RecipientStatus);
  const recipients = useRecipients(campaignId, status, live);
  const remove = useRemoveRecipient(campaignId);
  const items = recipients.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="space-y-4">
      {!editable && (
        <Select value={filter} onValueChange={setFilter}>
          <SelectTrigger aria-label="Filter recipients" className="h-11 w-full rounded-xl border-slate-200 bg-white sm:w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="rounded-xl">
            <SelectItem value={ALL}>Everyone</SelectItem>
            {FILTERS.map((value) => (
              <SelectItem key={value} value={value}>
                {recipientStatuses[value].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {remove.isError && <ErrorNote message={recipientErrorMessage(remove.error)} />}

      {recipients.isPending ? (
        <div aria-label="Loading recipients" className="animate-pulse space-y-2">
          {[0, 1, 2, 3].map((item) => (
            <div key={item} className="h-14 rounded-2xl bg-slate-100" />
          ))}
        </div>
      ) : recipients.isError ? (
        <ErrorNote message={getErrorMessage(recipients.error)} />
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl bg-slate-50 px-6 py-10 text-center">
          <Users className="h-6 w-6 text-slate-400" />
          <p className="text-sm text-slate-500">{status ? "No one with this status." : "No recipients on this campaign."}</p>
        </div>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-100">
          {items.map((recipient) => {
            const when = lastEvent(recipient);
            const issue = problem(recipient);
            return (
              <li key={recipient.id} className="flex items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-slate-800">{recipient.email}</p>
                  <p className="truncate text-xs text-slate-500">
                    {recipient.recipientName || "No name"}
                    {issue && <span className="text-ecx-red"> · {issue}</span>}
                  </p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <RecipientStatusBadge status={recipient.status} />
                  {when && <span className="hidden text-xs text-slate-400 sm:block">{formatDateTime(when)}</span>}
                </div>
                {editable && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${recipient.email}`}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(recipient.id)}
                    className="h-9 w-9 shrink-0 rounded-xl text-slate-500 hover:bg-red-50 hover:text-ecx-red"
                  >
                    {remove.isPending && remove.variables === recipient.id ? <Loader2 className="animate-spin" /> : <Trash2 />}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {recipients.hasNextPage && (
        <Button
          variant="outline"
          className="h-11 w-full rounded-xl"
          disabled={recipients.isFetchingNextPage}
          onClick={() => recipients.fetchNextPage()}
        >
          {recipients.isFetchingNextPage && <Loader2 className="animate-spin" />}
          Load more
        </Button>
      )}
    </div>
  );
}
