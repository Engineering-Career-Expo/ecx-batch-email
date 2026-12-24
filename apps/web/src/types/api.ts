export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  requestId?: string;
}

export type UserRole = "ADMIN" | "CHAIRPERSON" | "TRACK_LEAD";

export interface User {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  trackIds: string[];
}

export interface LoginResponse {
  accessToken: string;
  tokenType: "Bearer";
  expiresIn: number;
  expiresAt: string;
  user: User;
}

export interface MeResponse {
  user: User;
}

export type CampaignStatus =
  | "DRAFT"
  | "SENDING"
  | "PAUSED"
  | "PAUSED_ERROR"
  | "COMPLETED"
  | "COMPLETED_WITH_ERRORS"
  | "CANCELLED";

export type RecipientStatus =
  | "PENDING"
  | "SENT"
  | "DELIVERED"
  | "BOUNCED"
  | "COMPLAINED"
  | "SUPPRESSED"
  | "FAILED"
  | "CANCELLED";

export type ChunkStatus =
  | "PLANNED"
  | "QUEUED"
  | "SENDING"
  | "RETRY"
  | "HELD"
  | "SENT"
  | "FAILED"
  | "CANCELLED"
  | "NEEDS_REVIEW";

export interface CampaignCounters {
  totalRecipients: number;
  pending: number;
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  suppressed: number;
  failed: number;
  cancelled: number;
}

export interface CampaignSummary {
  id: string;
  name: string;
  status: CampaignStatus;
  trackId: string | null;
  templateVersionId: string;
  totalRecipients: number;
  createdBy: { id: string; fullName: string } | null;
  createdAt: string;
  updatedAt: string;
  dispatchedAt: string | null;
}

export interface Campaign extends CampaignSummary {
  epoch: number;
  /** null means the default sender applies. */
  fromName: string | null;
  fromEmail: string | null;
  /** null means the track's default reply-to applies, if it has one. */
  replyToEmail: string | null;
  /** Why the campaign entered PAUSED_ERROR; null again after a resume. */
  lastError: string | null;
  testSentAt: string | null;
  testTemplateVersionId: string | null;
  counters: CampaignCounters;
  chunks: {
    total: number;
    byStatus: Record<ChunkStatus, number>;
  };
}

export interface CampaignResponse {
  campaign: Campaign;
}

export type RowIssueType = "INVALID_EMAIL" | "DUPLICATE" | "SUPPRESSED" | "SYSTEM_ERROR";

export interface RowIssue {
  row: number;
  type: RowIssueType;
  rawValue: string;
  detail: string;
}

export interface UploadReport {
  uploadId: string;
  rowsTotal: number;
  rowsValid: number;
  rowsInvalid: number;
  rowsDuplicate: number;
  rowsSuppressed: number;
  rowIssues: RowIssue[];
  rowIssuesTruncated: boolean;
}

export interface Paginated<T> {
  items: T[];
  nextCursor: string | null;
}

export interface DispatchBlocker {
  code: string;
  message: string;
  details?: unknown;
}

export interface DispatchPreview {
  campaignId: string;
  status: CampaignStatus;
  retryDispatch: boolean;
  pendingRecipients: number;
  suppressedCount: number;
  sendableRecipients: number;
  chunkSize: number;
  chunkCount: number;
  estimatedSeconds: number;
  testSentAt: string | null;
  blockers: DispatchBlocker[];
}

export interface TestSendResult {
  campaignId: string;
  messageId: string;
  sentTo: string;
  testedTemplateVersionId: string;
  usedSampleRecipient: boolean;
  sentAt: string;
}

export interface DispatchResult {
  campaignId: string;
  status: CampaignStatus;
  chunkCount: number;
  publishedChunks: number;
  recipientCount: number;
  suppressedCount: number;
  estimatedSeconds: number;
  estimatedCompletionAt: string;
  watchdogArmed: boolean;
}

export interface RecipientItem {
  id: string;
  position: number;
  email: string;
  recipientName: string;
  status: RecipientStatus;
  errorCode: string | null;
  bounceType: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  bouncedAt: string | null;
  complainedAt: string | null;
}

export interface PauseResult {
  campaignId: string;
  status: CampaignStatus;
  changed: boolean;
  inFlightChunks: number;
}

export interface ResumeResult {
  campaignId: string;
  status: CampaignStatus;
  changed: boolean;
  epoch: number;
  republishedChunks: number;
  publishedChunks: number;
  watchdogArmed: boolean | null;
}

export interface CancelResult {
  campaignId: string;
  status: "CANCELLED";
  changed: boolean;
  cancelledChunks: number;
  cancelledRecipients: number;
  inFlightChunks: number;
  queueMessagesCancelled: number;
}

export interface SkippedChunk {
  chunkId: string;
  chunkIndex: number;
  reason: "IDEMPOTENCY_WINDOW_EXPIRED";
  firstAttemptAt: string | null;
}

export interface RetryFailedResult {
  campaignId: string;
  status: CampaignStatus;
  epoch: number;
  retriedChunks: number;
  recipientsReset: number;
  skipped: SkippedChunk[];
  publishedChunks: number;
  watchdogArmed: boolean;
}

export interface Track {
  id: string;
  name: string;
  slug: string;
  brandPrimaryColor: string;
}

export type TemplateStatus = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export interface TemplateVersionSummary {
  id: string;
  versionNumber: number;
  subject: string;
  variables: string[];
  requiredVariables: string[];
  createdAt: string;
}

export interface TemplateSummary {
  id: string;
  slug: string | null;
  name: string;
  description: string | null;
  trackId: string | null;
  status: TemplateStatus;
  latestVersion: TemplateVersionSummary | null;
  updatedAt: string;
}

export interface TemplatePreview {
  templateId: string;
  versionId: string;
  subject: string;
  html: string;
  text: string;
  sampleData: Record<string, unknown>;
  missingVariables: string[];
}

export interface CreateCampaignInput {
  name: string;
  templateId: string;
  trackId: string | null;
  fromName?: string;
  fromEmail?: string;
  replyToEmail?: string;
}

export type SuppressionReason = "HARD_BOUNCE" | "COMPLAINT" | "UNSUBSCRIBE" | "MANUAL";

export type SuppressionStatusFilter = "active" | "removed" | "all";

export interface SuppressionItem {
  id: string;
  email: string;
  reason: SuppressionReason;
  bounceSubtype: string | null;
  notes: string | null;
  sourceCampaignId: string | null;
  createdAt: string;
  createdBy: { id: string; fullName: string } | null;
  removedAt: string | null;
  removedBy: { id: string; fullName: string } | null;
}

export interface AddSuppressionInput {
  email: string;
  note?: string;
}

export interface AddSuppressionResult {
  created: boolean;
  item: SuppressionItem;
}
