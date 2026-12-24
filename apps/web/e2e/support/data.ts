import type {
  Campaign,
  CampaignStatus,
  CampaignSummary,
  ChunkStatus,
  TemplateSummary,
  TemplateVersionSummary,
  Track,
  User,
} from "../../src/types/api";

export const tracks: Track[] = [
  { id: "t-ai", name: "AI & Data", slug: "ai", brandPrimaryColor: "#36a9f5" },
  { id: "t-web", name: "Web Development", slug: "web", brandPrimaryColor: "#f7a92b" },
  { id: "t-design", name: "Product Design", slug: "design", brandPrimaryColor: "#f44137" },
];

export const users = {
  ADMIN: { id: "u-0", email: "ada@ecx.test", fullName: "Ada Okafor", role: "ADMIN", trackIds: [] },
  TRACK_LEAD: {
    id: "u-1",
    email: "tunde@ecx.test",
    fullName: "Tunde Bello",
    role: "TRACK_LEAD",
    trackIds: ["t-ai"],
  },
} satisfies Record<string, User>;

const statuses: CampaignStatus[] = [
  "DRAFT",
  "SENDING",
  "PAUSED",
  "PAUSED_ERROR",
  "COMPLETED",
  "COMPLETED_WITH_ERRORS",
  "CANCELLED",
];

const names = [
  "Welcome to ECX 7.0",
  "Bootcamp week 1 reminder",
  "Hackathon finalists",
  "Speaker line-up announcement",
  "Volunteer call",
  "Career fair tickets",
  "Mentorship matches",
  "Certificate collection",
];

export function makeCampaigns(count: number): CampaignSummary[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `c-${i + 1}`,
    name: names[i % names.length] + (i >= names.length ? ` #${i + 1}` : ""),
    status: statuses[i % statuses.length],
    trackId: i % 4 === 3 ? null : tracks[i % 3].id,
    templateVersionId: "tv-1",
    totalRecipients: [1240, 380, 5120, 96, 2210, 740, 1820][i % 7],
    createdBy:
      i % 5 === 4 ? null : { id: `u-${i % 3}`, fullName: ["Ada Okafor", "Tunde Bello", "Chioma Eze"][i % 3] },
    createdAt: new Date(Date.UTC(2026, 11, 20 - i, 10)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 11, 20 - i, 12)).toISOString(),
    dispatchedAt: i % 7 === 0 ? null : new Date(Date.UTC(2026, 11, 20 - i, 14)).toISOString(),
  }));
}

export const zeroChunks: Record<ChunkStatus, number> = {
  PLANNED: 0,
  QUEUED: 0,
  SENDING: 0,
  RETRY: 0,
  HELD: 0,
  SENT: 0,
  FAILED: 0,
  CANCELLED: 0,
  NEEDS_REVIEW: 0,
};

export function campaignDetail(overrides: Partial<Campaign> = {}): Campaign {
  const total = overrides.totalRecipients ?? 0;
  return {
    id: "c-1",
    name: "Bootcamp week 1 reminder",
    status: "DRAFT",
    trackId: "t-web",
    templateVersionId: "v-r",
    totalRecipients: total,
    createdBy: { id: "u-0", fullName: "Ada Okafor" },
    createdAt: "2026-12-20T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    dispatchedAt: null,
    epoch: 0,
    fromName: null,
    fromEmail: null,
    replyToEmail: null,
    lastError: null,
    testSentAt: null,
    testTemplateVersionId: null,
    counters: {
      totalRecipients: total,
      pending: total,
      sent: 0,
      delivered: 0,
      bounced: 0,
      complained: 0,
      suppressed: 0,
      failed: 0,
      cancelled: 0,
    },
    chunks: { total: 0, byStatus: { ...zeroChunks } },
    ...overrides,
  };
}

function version(id: string, subject: string, required: string[]): TemplateVersionSummary {
  return {
    id: `v-${id}`,
    versionNumber: 1,
    subject,
    variables: required,
    requiredVariables: required,
    createdAt: "2026-12-01T10:00:00Z",
  };
}

function template(
  id: string,
  name: string,
  description: string | null,
  trackId: string | null,
  latestVersion: TemplateVersionSummary | null,
): TemplateSummary {
  return {
    id,
    slug: null,
    name,
    description,
    trackId,
    status: "PUBLISHED",
    latestVersion,
    updatedAt: "2026-12-01T10:00:00Z",
  };
}

export const templates: TemplateSummary[] = [
  template(
    "tp-welcome",
    "Welcome email",
    "Say hello to new members and share what's next.",
    null,
    version("w", "Welcome to ECX 7.0, {{firstName}}", ["firstName"]),
  ),
  template(
    "tp-interview",
    "Interview invitation",
    "Invite applicants to an interview with date, time and venue.",
    null,
    version("i", "Your ECX interview", ["firstName", "interviewDate", "venue"]),
  ),
  template(
    "tp-reminder",
    "Event reminder",
    "A short nudge before an event starts.",
    null,
    version("r", "Reminder: {{eventName}} is tomorrow", ["eventName"]),
  ),
  template(
    "tp-web",
    "Web bootcamp kickoff",
    "Kickoff details for the Web Development track.",
    "t-web",
    version("k", "Web bootcamp starts Monday", ["firstName"]),
  ),
  template("tp-empty", "Unfinished", null, null, null),
];

export function previewHtml(description: string, color = "#0277BD"): string {
  return `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,sans-serif"><div style="max-width:560px;margin:24px auto;background:#fff;border-radius:12px"><div style="background:${color};padding:20px 28px;color:#fff;font-weight:bold">ECX 7.0</div><div style="padding:28px;line-height:1.6"><p>Hi Ada,</p><p>${description}</p></div></div></body></html>`;
}
