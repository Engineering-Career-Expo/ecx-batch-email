import type { db as defaultDb } from "../../db/index.js";

/**
 * Ports: what the campaign control services need from modules other
 * workstreams own (PROJECT_STRUCTURE_AND_OWNERSHIP.md s3-4). The services
 * depend only on these interfaces; implementations are injected.
 *
 *   ChunkPublisher / MessageCanceller / WatchdogScheduler   queue (Divine, Contract 3)
 *   TestEmailRenderer                                       templates (Eyitayo, Contract 2)
 *   TestEmailSender                                         email provider (Divine)
 *
 * Until those modules exist on `development`, default adapters in ./adapters
 * satisfy these ports. Adopting the owner's implementation is a wiring change
 * in one place; no service code changes.
 */

export type Database = typeof defaultDb;

/** The handle inside db.transaction(). Same query API as Database. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Anything queries can run on: the pool, or an open transaction. */
export type Queryable = Database | Transaction;

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

export interface PublishableChunk {
  id: string;
  /**
   * Part of the QStash deduplication ID, chunk_{id}_e{epoch}. Republishing at
   * the same epoch is therefore a no-op at QStash; a bumped epoch is a new
   * message.
   */
  epoch: number;
}

export interface PublishedChunk {
  chunkId: string;
  /**
   * The QStash message ID. For a deduplicated publish this is the ORIGINAL
   * message's ID, so it is always the one to store and later cancel.
   */
  messageId: string;
}

export interface ChunkPublisher {
  /**
   * Contract 3. Publishes one message per chunk and returns exactly one result
   * per input chunk.
   *
   * Either resolves with every chunk published, or rejects. A rejection says
   * nothing about which chunks reached QStash, so callers must keep the batch
   * small and treat every chunk in a rejected call as unpublished; the stable
   * dedup ID makes publishing them again safe.
   */
  publishCampaignChunks(campaignId: string, chunks: readonly PublishableChunk[]): Promise<PublishedChunk[]>;
}

export interface MessageCanceller {
  /**
   * Best effort: deletes still-queued QStash messages. Never rejects; returns
   * how many were cancelled. The database status gate is what actually stops
   * delivery, so a failure here is logged, not surfaced.
   */
  cancelMessages(messageIds: readonly string[]): Promise<number>;
}

export interface WatchdogScheduler {
  /**
   * Arms the delayed watchdog for a campaign at an epoch. Idempotent per
   * (campaignId, epoch) via its dedup ID. Resolves with the QStash message ID.
   */
  arm(campaignId: string, epoch: number): Promise<string>;
}

// ---------------------------------------------------------------------------
// Test send
// ---------------------------------------------------------------------------

export interface RenderableTemplateVersion {
  subject: string;
  compiledHtml: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface TestEmailRenderer {
  /**
   * Pure. Merge values are HTML-escaped in the body. Rejects a template that
   * cannot be compiled or rendered with TemplateRenderError.
   */
  render(version: RenderableTemplateVersion, variables: Readonly<Record<string, unknown>>): RenderedEmail;
}

/** The stored template is malformed. A content problem the user must fix, not a server fault. */
export class TemplateRenderError extends Error {
  constructor(
    message: string,
    readonly part: "subject" | "html",
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "TemplateRenderError";
  }
}

export interface OutgoingTestEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  headers: Readonly<Record<string, string>>;
  tags: ReadonlyArray<{ name: string; value: string }>;
  /** Resend Idempotency-Key; one per test-send request. */
  idempotencyKey: string;
}

export interface TestEmailSender {
  /** Resolves with the provider message ID, or rejects with TestEmailProviderError. */
  send(email: OutgoingTestEmail): Promise<{ messageId: string }>;
}

/**
 * The provider refused or could not be reached. `providerStatus` is the
 * provider's HTTP status, or null for a network failure / timeout.
 */
export class TestEmailProviderError extends Error {
  constructor(
    message: string,
    readonly providerStatus: number | null,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "TestEmailProviderError";
  }

  /** 4xx: the request itself was wrong (bad sender, invalid address...). Retrying will not help. */
  get isRejection(): boolean {
    return this.providerStatus !== null && this.providerStatus >= 400 && this.providerStatus < 500 && this.providerStatus !== 429;
  }
}

// ---------------------------------------------------------------------------
// Test-send lock
// ---------------------------------------------------------------------------

export interface TestSendRecord {
  campaignId: string;
  /** The version that was rendered. Dispatch requires it to equal the campaign's current version. */
  templateVersionId: string;
  sentBy: string;
  sentTo: string;
  messageId: string;
  /** ISO-8601. */
  sentAt: string;
}

/**
 * Where the "a successful test send exists for this exact template version"
 * fact lives. Keyed by (campaignId, templateVersionId), so editing the
 * template can never inherit an older version's test.
 *
 * It is a gate, so it must fail closed: a lost or expired record only ever
 * blocks dispatch until another test is sent, never lets an untested version
 * through.
 */
export interface TestSendStore {
  record(entry: TestSendRecord): Promise<void>;
  find(campaignId: string, templateVersionId: string): Promise<TestSendRecord | null>;
}

// ---------------------------------------------------------------------------

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** Release gate and sender identity, as dispatch and test-send see them. */
export interface ControlSettings {
  /** Lower-cased. Empty means the sender-domain check is off (never in production). */
  allowedSenderDomains: readonly string[];
  dnsReleaseGatePassed: boolean;
  enforceReleaseGate: boolean;
  senderName: string;
  senderEmail: string;
}

/** Everything the control services are given. Tests inject fakes for each. */
export interface ControlDeps {
  settings: ControlSettings;
  db: Database;
  publisher: ChunkPublisher;
  canceller: MessageCanceller;
  watchdog: WatchdogScheduler;
  renderer: TestEmailRenderer;
  testSender: TestEmailSender;
  testSends: TestSendStore;
  clock: Clock;
}
