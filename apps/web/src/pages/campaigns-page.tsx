import { Link, useSearchParams } from "react-router";
import { AlertTriangle, CalendarDays, Loader2, Mails, Plus, RotateCw, SearchX, Send, SlidersHorizontal, UserRoundX, Users } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { CampaignStatusBadge, campaignStatuses } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { UserAvatar } from "@/components/user-avatar";
import { useCurrentUser } from "@/hooks/use-auth";
import { useCampaigns } from "@/hooks/use-campaigns";
import { useTracks } from "@/hooks/use-tracks";
import { ApiError } from "@/lib/api";
import { formatDate, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { CampaignStatus, CampaignSummary, Track } from "@/types/api";

const statusFilters: { value: CampaignStatus | undefined; label: string }[] = [
  { value: undefined, label: "All" },
  { value: "DRAFT", label: "Drafts" },
  { value: "SENDING", label: "Sending" },
  { value: "PAUSED", label: "Paused" },
  { value: "PAUSED_ERROR", label: campaignStatuses.PAUSED_ERROR.label },
  { value: "COMPLETED", label: "Completed" },
  { value: "COMPLETED_WITH_ERRORS", label: "With errors" },
  { value: "CANCELLED", label: "Cancelled" },
];

const ALL_TRACKS = "all";

function isCampaignStatus(value: string | null): value is CampaignStatus {
  return value !== null && value in campaignStatuses;
}

export function CampaignsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawStatus = searchParams.get("status");
  const status = isCampaignStatus(rawStatus) ? rawStatus : undefined;
  const trackParam = searchParams.get("track");
  const user = useCurrentUser().data?.user;
  const noTracks = user?.role === "TRACK_LEAD" && user.trackIds.length === 0;

  const tracks = useTracks();
  const showTrackFilter = (tracks.data?.length ?? 0) > 1;
  const trackId = showTrackFilter
    ? tracks.data?.find((track) => track.id === trackParam)?.id
    : undefined;
  const campaigns = useCampaigns(
    { status, trackId },
    !noTracks && (trackParam === null || !tracks.isPending),
  );
  const trackById = new Map((tracks.data ?? []).map((track) => [track.id, track]));
  const items = campaigns.data?.pages.flatMap((page) => page.items) ?? [];
  const filtered = status !== undefined || trackId !== undefined;

  function setFilter(key: "status" | "track", value: string | undefined) {
    setSearchParams(
      (params) => {
        if (value) params.set(key, value);
        else params.delete(key);
        return params;
      },
      { replace: true },
    );
  }

  if (noTracks)
    return (
      <div className="space-y-6">
        <PageHeader title="Campaigns" description="Create, send and keep track of your ECX emails." />
        <EmptyState
          icon={UserRoundX}
          title="You're not on a track yet"
          description="Ask an admin to add you to a track. Then you can create and send campaigns for it."
        />
      </div>
    );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Campaigns"
        description="Create, send and keep track of your ECX emails."
        actions={
          <Button asChild className="h-11 rounded-xl px-4 shadow-lg shadow-primary/25 sm:px-5">
            <Link to="/campaigns/new" aria-label="New campaign">
              <Plus />
              <span className="hidden sm:inline">New campaign</span>
              <span className="sm:hidden">New</span>
            </Link>
          </Button>
        }
      />

      <div className="flex items-center gap-2 lg:justify-between lg:gap-3">
        <div className="-ml-4 min-w-0 flex-1 overflow-x-auto pl-4 [mask-image:linear-gradient(to_right,black_85%,transparent)] [scrollbar-width:none] sm:ml-0 sm:pl-0 lg:flex-none lg:[mask-image:none] [&::-webkit-scrollbar]:hidden">
          <div role="group" aria-label="Filter by status" className="flex w-max gap-1 rounded-2xl border border-slate-200 bg-white p-1 shadow-sm">
            {statusFilters.map((filter) => {
              const active = filter.value === status;
              return (
                <button
                  key={filter.label}
                  type="button"
                  aria-pressed={active}
                  onClick={(event) => {
                    setFilter("status", filter.value);
                    event.currentTarget.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
                  }}
                  className={cn(
                    "whitespace-nowrap rounded-xl px-3.5 py-2 text-sm font-medium transition-colors",
                    active ? "bg-ecx-navy text-white shadow" : "text-slate-500 hover:bg-slate-100 hover:text-slate-900",
                  )}
                >
                  {filter.label}
                </button>
              );
            })}
          </div>
        </div>

        {showTrackFilter && (
          <Select value={trackId ?? ALL_TRACKS} onValueChange={(value) => setFilter("track", value === ALL_TRACKS ? undefined : value)}>
            <SelectTrigger
              aria-label="Filter by track"
              className="relative h-11 w-11 shrink-0 justify-center rounded-xl border-slate-200 bg-white px-0 shadow-sm lg:w-56 lg:justify-between lg:px-3 [&>svg]:hidden lg:[&>svg]:block"
            >
              <div className="lg:hidden">
                <SlidersHorizontal className="h-[18px] w-[18px] text-slate-600" />
                {trackId && <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-primary ring-2 ring-white" />}
              </div>
              <div className="hidden truncate lg:block">
                <SelectValue />
              </div>
            </SelectTrigger>
            <SelectContent className="rounded-xl">
              <SelectItem value={ALL_TRACKS}>All tracks</SelectItem>
              {tracks.data?.map((track) => (
                <SelectItem key={track.id} value={track.id}>
                  {track.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      {campaigns.isPending ? (
        <CampaignGridSkeleton />
      ) : campaigns.isError ? (
        <EmptyState
          tone="error"
          icon={AlertTriangle}
          title="Couldn't load campaigns"
          description={campaigns.error instanceof ApiError ? campaigns.error.message : "Something went wrong. Please try again."}
          action={
            <Button variant="outline" className="rounded-xl" onClick={() => campaigns.refetch()}>
              <RotateCw />
              Try again
            </Button>
          }
        />
      ) : items.length === 0 ? (
        filtered ? (
          <EmptyState
            icon={SearchX}
            title="No campaigns match this filter"
            description="Try another status or track."
            action={
              <Button variant="outline" className="rounded-xl" onClick={() => setSearchParams({}, { replace: true })}>
                Clear filters
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={Mails}
            title="No campaigns yet"
            description="Start one, upload your recipients, and send it to the whole list in one go."
            action={
              <Button asChild className="rounded-xl">
                <Link to="/campaigns/new">
                  <Plus />
                  New campaign
                </Link>
              </Button>
            }
          />
        )
      ) : (
        <>
          <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {items.map((campaign) => (
              <li key={campaign.id}>
                <CampaignCard campaign={campaign} track={campaign.trackId ? trackById.get(campaign.trackId) : undefined} />
              </li>
            ))}
          </ul>
          {campaigns.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="outline"
                className="h-11 rounded-xl bg-white px-6"
                onClick={() => campaigns.fetchNextPage()}
                disabled={campaigns.isFetchingNextPage}
              >
                {campaigns.isFetchingNextPage && <Loader2 className="animate-spin" />}
                {campaigns.isFetchingNextPage ? "Loading…" : "Load more"}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CampaignCard({ campaign, track }: { campaign: CampaignSummary; track?: Track }) {
  return (
    <Link
      to={`/campaigns/${campaign.id}`}
      className="group flex h-full flex-col rounded-3xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5 transition-all hover:-translate-y-0.5 hover:border-primary/30 hover:shadow-lg hover:shadow-slate-900/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="inline-flex min-w-0 items-center gap-2 text-xs font-medium text-slate-500">
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: track?.brandPrimaryColor ?? "#0b1426" }}
          />
          <span className="truncate">{campaign.trackId ? (track?.name ?? "Track") : "All of ECX"}</span>
        </span>
        <CampaignStatusBadge status={campaign.status} />
      </div>

      <h3 className="mt-3 line-clamp-2 text-base font-semibold sm:text-lg leading-snug text-slate-900 group-hover:text-primary">
        {campaign.name}
      </h3>

      <dl className="mt-3 grid grid-cols-2 gap-2 sm:gap-3">
        <div className="rounded-2xl bg-slate-50 px-3 py-2">
          <dt className="flex items-center gap-1.5 text-xs text-slate-500">
            <Users className="h-3.5 w-3.5" />
            Recipients
          </dt>
          <dd className="mt-0.5 text-sm font-semibold sm:text-base">{formatNumber(campaign.totalRecipients)}</dd>
        </div>
        <div className="rounded-2xl bg-slate-50 px-3 py-2">
          <dt className="flex items-center gap-1.5 text-xs text-slate-500">
            {campaign.dispatchedAt ? <Send className="h-3.5 w-3.5" /> : <CalendarDays className="h-3.5 w-3.5" />}
            {campaign.dispatchedAt ? "Sent" : "Created"}
          </dt>
          <dd className="mt-0.5 text-sm font-semibold sm:text-base">
            {formatDate(campaign.dispatchedAt ?? campaign.createdAt)}
          </dd>
        </div>
      </dl>

      <div className="mt-auto pt-3">
        <div className="flex items-center gap-2.5 border-t border-slate-100 pt-3">
          <UserAvatar seed={campaign.createdBy?.id ?? campaign.id} className="h-6 w-6" />
          <span className="min-w-0 truncate text-sm text-slate-500">
            by <span className="font-medium text-slate-700">{campaign.createdBy?.fullName ?? "Former member"}</span>
          </span>
        </div>
      </div>
    </Link>
  );
}

function CampaignGridSkeleton() {
  return (
    <ul aria-label="Loading campaigns" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: 6 }, (_, index) => (
        <li key={index} className="animate-pulse rounded-3xl border border-slate-200 bg-white p-5">
          <div className="flex justify-between">
            <div className="h-3 w-24 rounded-full bg-slate-100" />
            <div className="h-5 w-16 rounded-full bg-slate-100" />
          </div>
          <div className="mt-5 h-5 w-3/4 rounded-full bg-slate-100" />
          <div className="mt-5 grid grid-cols-2 gap-3">
            <div className="h-14 rounded-2xl bg-slate-100" />
            <div className="h-14 rounded-2xl bg-slate-100" />
          </div>
          <div className="mt-5 h-7 w-40 rounded-full bg-slate-100" />
        </li>
      ))}
    </ul>
  );
}
