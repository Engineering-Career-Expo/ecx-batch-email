import type { ReactNode } from "react";
import { Link, useParams } from "react-router";
import { AlertTriangle, ArrowLeft, SearchX } from "lucide-react";
import { DispatchStartedNotice } from "@/components/campaign/dispatch-started-notice";
import { DraftActions } from "@/components/campaign/draft-actions";
import { NeedsAttention } from "@/components/campaign/needs-attention";
import { ProgressPanel } from "@/components/campaign/progress-panel";
import { RecipientList } from "@/components/campaign/recipient-list";
import { RetryDispatchNotice } from "@/components/campaign/retry-dispatch-notice";
import { SendPanel } from "@/components/campaign/send-panel";
import { isTestCurrent, TestSendPanel } from "@/components/campaign/test-send-panel";
import { UploadPanel } from "@/components/campaign/upload-panel";
import { EmptyState } from "@/components/empty-state";
import { SectionCard } from "@/components/section-card";
import { CampaignStatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/user-avatar";
import { isLive, useCampaign } from "@/hooks/use-campaigns";
import { useTracks } from "@/hooks/use-tracks";
import { ApiError, getErrorMessage } from "@/lib/api";
import { formatDate, formatNumber } from "@/lib/format";
import type { Campaign, Track } from "@/types/api";

export function CampaignPage() {
  const { campaignId = "" } = useParams();
  const campaign = useCampaign(campaignId);
  const tracks = useTracks();

  if (campaign.isPending) return <CampaignSkeleton />;
  if (campaign.isError) {
    const notFound = campaign.error instanceof ApiError && campaign.error.status === 404;
    return (
      <div className="space-y-6">
        <BackLink />
        <EmptyState
          tone={notFound ? "default" : "error"}
          icon={notFound ? SearchX : AlertTriangle}
          title={notFound ? "Campaign not found" : "Couldn't load this campaign"}
          description={notFound ? "It may have been deleted, or it's on a track you can't see." : getErrorMessage(campaign.error)}
          action={
            <Button asChild variant="outline" className="rounded-xl">
              <Link to="/campaigns">Back to campaigns</Link>
            </Button>
          }
        />
      </div>
    );
  }

  const data = campaign.data;
  const track = data.trackId ? tracks.data?.find((item) => item.id === data.trackId) : undefined;
  const isDraft = data.status === "DRAFT";

  return (
    <div className="space-y-6">
      <BackLink />
      <header className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="min-w-0 break-words text-2xl font-semibold tracking-tight sm:text-3xl">{data.name}</h1>
            <CampaignStatusBadge status={data.status} />
          </div>
          <TrackLabel campaign={data} track={track} />
        </div>
        {isDraft && <DraftActions campaign={data} />}
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
        <div className="space-y-6">
          {isDraft ? (
            <>
              <SectionCard
                step={1}
                title="Recipients"
                done={data.totalRecipients > 0}
                hint={data.totalRecipients > 0 ? `${formatNumber(data.totalRecipients)} on the list` : undefined}
              >
                <UploadPanel campaign={data} />
                {data.totalRecipients > 0 && (
                  <div className="space-y-3 border-t border-slate-100 pt-5">
                    <h3 className="text-sm font-semibold text-slate-700">On the list</h3>
                    <RecipientList campaignId={data.id} live={false} editable />
                  </div>
                )}
              </SectionCard>
              <SectionCard step={2} title="Test email" done={isTestCurrent(data)}>
                <TestSendPanel campaign={data} />
              </SectionCard>
              <SectionCard step={3} title="Send">
                <SendPanel campaign={data} />
              </SectionCard>
            </>
          ) : (
            <>
              <DispatchStartedNotice campaign={data} />
              <RetryDispatchNotice campaign={data} />
              <SectionCard title="Progress" hint={isLive(data.status) ? <LiveHint /> : undefined}>
                <ProgressPanel campaign={data} />
              </SectionCard>
              <NeedsAttention campaign={data} />
              <SectionCard title="Recipients">
                <RecipientList campaignId={data.id} live={isLive(data.status)} />
              </SectionCard>
            </>
          )}
        </div>
        <CampaignOverview campaign={data} track={track} />
      </div>
    </div>
  );
}

function LiveHint() {
  return (
    <span className="inline-flex items-center gap-1.5 font-medium text-emerald-600">
      <span className="relative flex h-2 w-2">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
      </span>
      Live
    </span>
  );
}

function BackLink() {
  return (
    <Link to="/campaigns" className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-slate-900">
      <ArrowLeft className="h-4 w-4" />
      Campaigns
    </Link>
  );
}

function TrackLabel({ campaign, track }: { campaign: Campaign; track?: Track }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-slate-500">
      <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: track?.brandPrimaryColor ?? "#0b1426" }} />
      {campaign.trackId ? (track?.name ?? "Track") : "All of ECX"}
    </span>
  );
}

function CampaignOverview({ campaign, track }: { campaign: Campaign; track?: Track }) {
  return (
    <aside className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm lg:sticky lg:top-6">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">Overview</h2>
      <p className="mt-3 text-4xl font-semibold tracking-tight">{formatNumber(campaign.totalRecipients)}</p>
      <p className="text-sm text-slate-500">recipients</p>
      <dl className="mt-5 space-y-3 border-t border-slate-100 pt-5 text-sm">
        <OverviewRow label="For">
          <TrackLabel campaign={campaign} track={track} />
        </OverviewRow>
        <OverviewRow label="Created">{formatDate(campaign.createdAt)}</OverviewRow>
        {campaign.dispatchedAt && <OverviewRow label="Sent">{formatDate(campaign.dispatchedAt)}</OverviewRow>}
        <OverviewRow label="By">
          <span className="inline-flex min-w-0 items-center gap-2">
            <UserAvatar seed={campaign.createdBy?.id ?? campaign.id} className="h-6 w-6" />
            <span className="truncate">{campaign.createdBy?.fullName ?? "Former member"}</span>
          </span>
        </OverviewRow>
      </dl>
      <h3 className="mt-5 border-t border-slate-100 pt-5 text-sm font-semibold uppercase tracking-wide text-slate-400">Sender</h3>
      <dl className="mt-3 space-y-3 text-sm">
        <OverviewRow label="From name">
          <SenderValue value={campaign.fromName} fallback="ECX default" />
        </OverviewRow>
        <OverviewRow label="From email">
          <SenderValue value={campaign.fromEmail} fallback="ECX default" />
        </OverviewRow>
        <OverviewRow label="Reply-to">
          <SenderValue value={campaign.replyToEmail} fallback={campaign.trackId ? "Track default" : "None"} />
        </OverviewRow>
      </dl>
    </aside>
  );
}

function SenderValue({ value, fallback }: { value: string | null; fallback: string }) {
  if (value === null) return <span className="font-normal text-slate-400">{fallback}</span>;
  return (
    <span title={value} className="block truncate">
      {value}
    </span>
  );
}

function OverviewRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-slate-500">{label}</dt>
      <dd className="min-w-0 text-right font-medium text-slate-800">{children}</dd>
    </div>
  );
}

function CampaignSkeleton() {
  return (
    <div aria-label="Loading campaign" className="animate-pulse space-y-6">
      <div className="h-4 w-24 rounded-full bg-slate-200" />
      <div className="h-8 w-72 max-w-full rounded-full bg-slate-200" />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="h-80 rounded-3xl bg-slate-100" />
        <div className="h-64 rounded-3xl bg-slate-100" />
      </div>
    </div>
  );
}
