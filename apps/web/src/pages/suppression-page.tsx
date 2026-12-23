import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { AlertTriangle, CheckCircle2, Loader2, Plus, RotateCw, Search, SearchX, ShieldCheck, SlidersHorizontal, Trash2, X } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { FilterPills, type FilterOption } from "@/components/filter-pills";
import { PageHeader } from "@/components/page-header";
import { StatusBadge, SuppressionReasonBadge, suppressionReasons } from "@/components/status-badge";
import { AddSuppressionDialog } from "@/components/suppression/add-suppression-dialog";
import { RemoveSuppressionDialog } from "@/components/suppression/remove-suppression-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCurrentUser } from "@/hooks/use-auth";
import { useSuppressions } from "@/hooks/use-suppression";
import { getErrorMessage } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { AddSuppressionResult, SuppressionItem, SuppressionReason, SuppressionStatusFilter } from "@/types/api";

const statusFilters: FilterOption<SuppressionStatusFilter>[] = [
  { value: "active", label: "Active" },
  { value: "removed", label: "Removed" },
  { value: "all", label: "All" },
];

const ALL_REASONS = "all";
const REMOVABLE: SuppressionReason[] = ["HARD_BOUNCE", "MANUAL"];

function isStatusFilter(value: string | null): value is SuppressionStatusFilter {
  return value === "active" || value === "removed" || value === "all";
}

function isReason(value: string | null): value is SuppressionReason {
  return value !== null && value in suppressionReasons;
}

export function SuppressionPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawStatus = searchParams.get("status");
  const status = isStatusFilter(rawStatus) ? rawStatus : "active";
  const rawReason = searchParams.get("reason");
  const reason = isReason(rawReason) ? rawReason : undefined;
  const q = searchParams.get("q") ?? undefined;

  const [search, setSearch] = useState(q ?? "");
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [removing, setRemoving] = useState<SuppressionItem>();

  const user = useCurrentUser();
  const isAdmin = user.data?.user.role === "ADMIN";
  const canOpenCampaigns = user.data?.user.role !== "TRACK_LEAD";
  const suppressions = useSuppressions({ status, reason, q });
  const items = suppressions.data?.pages.flatMap((page) => page.items) ?? [];
  const filtered = status !== "active" || reason !== undefined || q !== undefined;

  function setFilter(key: "status" | "reason" | "q", value: string | undefined) {
    setSearchParams(
      (params) => {
        if (value) params.set(key, value);
        else params.delete(key);
        return params;
      },
      { replace: true },
    );
  }

  useEffect(() => {
    const next = search.trim() || undefined;
    if (next === q) return;
    const timer = window.setTimeout(() => setFilter("q", next), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  function clearFilters() {
    setSearch("");
    setSearchParams({}, { replace: true });
  }

  function onAdded(result: AddSuppressionResult) {
    setNotice(result.created ? `${result.item.email} was added to the list.` : `${result.item.email} is already on the list.`);
  }

  const canRemove = (item: SuppressionItem) => isAdmin && item.removedAt === null && REMOVABLE.includes(item.reason);
  const optsBackIn = (item: SuppressionItem) => isAdmin && item.removedAt === null && !REMOVABLE.includes(item.reason);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Suppression list"
        description="People here never get campaign emails. Bounces, complaints and unsubscribes are added on their own."
        actions={
          <Button className="h-11 rounded-xl px-4 shadow-lg shadow-primary/25 sm:px-5" aria-label="Add email" onClick={() => setAdding(true)}>
            <Plus />
            <span className="hidden sm:inline">Add email</span>
            <span className="sm:hidden">Add</span>
          </Button>
        }
      />

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <FilterPills label="Filter by status" options={statusFilters} value={status} onChange={(value) => setFilter("status", value === "active" ? undefined : value)} />
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1 lg:w-72 lg:flex-none">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <Input
              type="search"
              aria-label="Search by email"
              placeholder="Search by email"
              maxLength={254}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="h-11 rounded-xl border-slate-200 bg-white pl-10 shadow-sm"
            />
          </div>
          <Select value={reason ?? ALL_REASONS} onValueChange={(value) => setFilter("reason", value === ALL_REASONS ? undefined : value)}>
            <SelectTrigger
              aria-label="Filter by reason"
              className="relative h-11 w-11 shrink-0 justify-center rounded-xl border-slate-200 bg-white px-0 shadow-sm lg:w-48 lg:justify-between lg:px-3 [&>svg]:hidden lg:[&>svg]:block"
            >
              <div className="lg:hidden">
                <SlidersHorizontal className="h-[18px] w-[18px] text-slate-600" />
                {reason && <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-primary ring-2 ring-white" />}
              </div>
              <div className="hidden truncate lg:block">
                <SelectValue />
              </div>
            </SelectTrigger>
            <SelectContent className="rounded-xl">
              <SelectItem value={ALL_REASONS}>All reasons</SelectItem>
              {(Object.keys(suppressionReasons) as SuppressionReason[]).map((value) => (
                <SelectItem key={value} value={value}>
                  {suppressionReasons[value].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {notice && (
        <div role="status" className="flex items-center gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{notice}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setNotice(undefined)} className="rounded-lg p-1 hover:bg-emerald-100">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {suppressions.isPending ? (
        <ListSkeleton />
      ) : suppressions.isError ? (
        <EmptyState
          tone="error"
          icon={AlertTriangle}
          title="Couldn't load the suppression list"
          description={getErrorMessage(suppressions.error)}
          action={
            <Button variant="outline" className="rounded-xl" onClick={() => suppressions.refetch()}>
              <RotateCw />
              Try again
            </Button>
          }
        />
      ) : items.length === 0 ? (
        filtered ? (
          <EmptyState
            icon={SearchX}
            title="No one matches"
            description="Try another search, status or reason."
            action={
              <Button variant="outline" className="rounded-xl" onClick={clearFilters}>
                Clear filters
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={ShieldCheck}
            title="No one is suppressed"
            description="Addresses that bounce, complain or unsubscribe will show up here."
          />
        )
      ) : (
        <>
          <div className="hidden overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm md:block">
            <Table>
              <TableHeader>
                <TableRow className="bg-slate-50/70 hover:bg-slate-50/70">
                  <TableHead className="h-12 pl-6">Email</TableHead>
                  <TableHead className="h-12">Reason</TableHead>
                  <TableHead className="h-12">Added</TableHead>
                  <TableHead className="h-12">By</TableHead>
                  <TableHead className="h-12 pr-6">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((item) => (
                  <TableRow key={item.id} className={cn(item.removedAt && "text-slate-400")}>
                    <TableCell className="max-w-xs py-4 pl-6">
                      <EmailCell item={item} />
                    </TableCell>
                    <TableCell className="py-4">
                      <ReasonCell item={item} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap py-4">
                      <p className="text-slate-600">{formatDate(item.createdAt)}</p>
                      <CampaignSource item={item} linked={canOpenCampaigns} />
                    </TableCell>
                    <TableCell className="py-4 text-slate-600">{item.createdBy?.fullName ?? "Automatic"}</TableCell>
                    <TableCell className="py-4 pr-6 text-right">
                      {canRemove(item) && <RemoveButton item={item} onClick={() => setRemoving(item)} />}
                      {optsBackIn(item) && <OptBackInHint />}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <ul className="space-y-3 md:hidden">
            {items.map((item) => (
              <li key={item.id} className="space-y-3 rounded-3xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <EmailCell item={item} />
                  </div>
                  {canRemove(item) && <RemoveButton item={item} onClick={() => setRemoving(item)} />}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
                  <ReasonCell item={item} />
                  <span className="text-slate-500">
                    {formatDate(item.createdAt)} · {item.createdBy?.fullName ?? "Automatic"}
                  </span>
                  <CampaignSource item={item} linked={canOpenCampaigns} />
                </div>
                {optsBackIn(item) && <OptBackInHint />}
              </li>
            ))}
          </ul>

          {suppressions.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="outline"
                className="h-11 rounded-xl bg-white px-6"
                onClick={() => suppressions.fetchNextPage()}
                disabled={suppressions.isFetchingNextPage}
              >
                {suppressions.isFetchingNextPage && <Loader2 className="animate-spin" />}
                {suppressions.isFetchingNextPage ? "Loading…" : "Load more"}
              </Button>
            </div>
          )}
        </>
      )}

      <AddSuppressionDialog open={adding} onClose={() => setAdding(false)} onAdded={onAdded} />
      <RemoveSuppressionDialog item={removing} onClose={() => setRemoving(undefined)} />
    </div>
  );
}

function EmailCell({ item }: { item: SuppressionItem }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className={cn("break-all font-medium", item.removedAt ? "text-slate-400 line-through" : "text-slate-800")}>{item.email}</p>
      {item.notes && <p className="line-clamp-2 text-xs text-slate-500">{item.notes}</p>}
      {item.removedAt && (
        <StatusBadge
          tone="slate"
          label={`Removed ${formatDate(item.removedAt)}${item.removedBy ? ` by ${item.removedBy.fullName}` : ""}`}
        />
      )}
    </div>
  );
}

function ReasonCell({ item }: { item: SuppressionItem }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <SuppressionReasonBadge reason={item.reason} />
      {item.bounceSubtype && <span className="text-xs text-slate-500">{item.bounceSubtype}</span>}
    </span>
  );
}

function CampaignSource({ item, linked }: { item: SuppressionItem; linked: boolean }) {
  if (!item.sourceCampaignId) return null;
  if (!linked) return <span className="block text-xs text-slate-500">From a campaign</span>;
  return (
    <Link to={`/campaigns/${item.sourceCampaignId}`} className="block text-xs font-medium text-primary hover:underline">
      From a campaign
    </Link>
  );
}

function OptBackInHint() {
  return <p className="text-xs text-slate-400">Only the person can opt back in</p>;
}

function RemoveButton({ item, onClick }: { item: SuppressionItem; onClick: () => void }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={`Remove ${item.email}`}
      onClick={onClick}
      className="h-9 shrink-0 rounded-xl text-slate-500 hover:bg-red-50 hover:text-ecx-red"
    >
      <Trash2 />
      <span className="hidden lg:inline">Remove</span>
    </Button>
  );
}

function ListSkeleton() {
  return (
    <div aria-label="Loading the suppression list" className="animate-pulse space-y-3">
      {[0, 1, 2, 3, 4].map((item) => (
        <div key={item} className="h-16 rounded-2xl bg-slate-100" />
      ))}
    </div>
  );
}
