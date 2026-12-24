import type { Campaign, RecipientItem, RecipientStatus } from "../src/types/api";
import { campaignDetail, zeroChunks } from "./support/data";
import { apiError, expect, expectNoHorizontalOverflow, ok, phone, test, type MockApi } from "./support/mock-api";

const counters = {
  totalRecipients: 1240,
  pending: 420,
  sent: 790,
  delivered: 590,
  bounced: 18,
  complained: 2,
  suppressed: 1,
  failed: 29,
  cancelled: 0,
};

const sending: Partial<Campaign> = {
  status: "SENDING",
  totalRecipients: 1240,
  dispatchedAt: "2026-12-21T09:31:00Z",
  testSentAt: "2026-12-21T09:30:00Z",
  testTemplateVersionId: "v-r",
  counters,
  chunks: { total: 13, byStatus: { ...zeroChunks, SENT: 8, SENDING: 1, QUEUED: 3, FAILED: 1 } },
};

const mix: RecipientStatus[] = ["DELIVERED", "SENT", "BOUNCED", "FAILED", "PENDING", "DELIVERED", "COMPLAINED", "SUPPRESSED"];

function people(start: number, count: number, status?: RecipientStatus): RecipientItem[] {
  return Array.from({ length: count }, (_, i) => {
    const n = start + i;
    const s = status ?? mix[n % mix.length];
    return {
      id: `r-${n}`,
      position: n,
      email: `person${n}@example.com`,
      recipientName: i % 5 === 3 ? "" : `Student ${n}`,
      status: s,
      errorCode: s === "FAILED" ? "PROVIDER_REJECTED" : null,
      bounceType: s === "BOUNCED" ? "Permanent" : null,
      sentAt: s === "PENDING" ? null : "2026-12-21T09:32:00Z",
      deliveredAt: s === "DELIVERED" ? "2026-12-21T09:33:00Z" : null,
      bouncedAt: null,
      complainedAt: null,
    };
  });
}

function serveCampaign(api: MockApi, start: Partial<Campaign>) {
  const server = {
    campaign: campaignDetail(start),
    reads: 0,
    pauses: 0,
    resumes: 0,
    cancels: 0,
    retries: 0,
    afterRead: undefined as (() => void) | undefined,
  };
  api.on("GET", "/campaigns/c-1", () => {
    server.reads += 1;
    server.afterRead?.();
    return ok({ campaign: server.campaign });
  });
  api.on("GET", "/campaigns/c-1/dispatch-preview", () => ok({ retryDispatch: false, blockers: [] }));
  api.on("GET", "/campaigns/c-1/recipients", ({ query }) => {
    const status = query.get("status") as RecipientStatus | null;
    if (status) return ok({ items: people(100, 3, status), nextCursor: null });
    return ok(query.get("cursor") ? { items: people(50, 10), nextCursor: null } : { items: people(0, 50), nextCursor: "next" });
  });
  api.on("POST", "/campaigns/c-1/pause", () => {
    server.pauses += 1;
    server.campaign = { ...server.campaign, status: "PAUSED", updatedAt: new Date().toISOString() };
    let reads = 0;
    server.afterRead = () => {
      reads += 1;
      if (reads >= 2)
        server.campaign = {
          ...server.campaign,
          chunks: { ...server.campaign.chunks, byStatus: { ...server.campaign.chunks.byStatus, SENDING: 0, HELD: 4, QUEUED: 0 } },
        };
    };
    return ok({ campaignId: "c-1", status: "PAUSED", changed: true, inFlightChunks: 1 });
  });
  api.on("POST", "/campaigns/c-1/resume", () => {
    server.resumes += 1;
    server.afterRead = undefined;
    server.campaign = { ...server.campaign, status: "SENDING" };
    return ok(
      { campaignId: "c-1", status: "SENDING", changed: true, epoch: 1, republishedChunks: 4, publishedChunks: 4, watchdogArmed: true },
      202,
    );
  });
  api.on("POST", "/campaigns/c-1/cancel", () => {
    server.cancels += 1;
    const { pending } = server.campaign.counters;
    server.campaign = {
      ...server.campaign,
      status: "CANCELLED",
      counters: { ...server.campaign.counters, pending: 0, cancelled: pending },
    };
    return ok({
      campaignId: "c-1",
      status: "CANCELLED",
      changed: true,
      cancelledChunks: 3,
      cancelledRecipients: 420,
      inFlightChunks: 1,
      queueMessagesCancelled: 3,
    });
  });
  api.on("POST", "/campaigns/c-1/retry-failed", () => {
    server.retries += 1;
    return ok(
      {
        campaignId: "c-1",
        status: "SENDING",
        epoch: 2,
        retriedChunks: 2,
        recipientsReset: 200,
        skipped: [{ chunkId: "k", chunkIndex: 4, reason: "IDEMPOTENCY_WINDOW_EXPIRED", firstAttemptAt: null }],
        publishedChunks: 2,
        watchdogArmed: true,
      },
      202,
    );
  });
  return server;
}

test("shows live progress, batches and recipients, and keeps polling", async ({ page, api }) => {
  const server = serveCampaign(api, sending);
  await page.goto("/campaigns/c-1");
  await expect(page.getByRole("heading", { name: "Progress" })).toBeVisible();
  await expect(page.getByText("66%")).toBeVisible();
  await expect(page.getByText("820 of 1,240 handled")).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Sending progress" })).toHaveCount(1);
  await expect(page.getByText("790", { exact: true })).toBeVisible();
  await expect(page.getByText("8 sent")).toBeVisible();
  await expect(page.getByText("1 failed")).toBeVisible();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(page.getByText("Sending in batches.")).toBeVisible();
  await expect(page.getByText("1 batch failed to send.", { exact: false })).toBeVisible();

  await expect(page.locator("li", { hasText: "@example.com" })).toHaveCount(50);
  await expect(page.getByText("permanent bounce").first()).toBeVisible();

  const before = server.reads;
  await expect.poll(() => server.reads - before, { timeout: 8000 }).toBeGreaterThanOrEqual(2);
});

test("loads more recipients and filters them by status", async ({ page, api }) => {
  serveCampaign(api, sending);
  await page.goto("/campaigns/c-1");
  await expect(page.getByText("person0@example.com")).toBeVisible();

  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByText("person59@example.com")).toBeVisible();
  expect(api.calls.some((call) => call.includes("cursor=next"))).toBe(true);

  await page.getByRole("combobox", { name: "Filter recipients" }).click();
  await page.getByRole("option", { name: "Bounced" }).click();
  await expect(page.getByText("person100@example.com")).toBeVisible();
  expect(api.calls.some((call) => call.includes("status=BOUNCED"))).toBe(true);
});

test("retries failed batches and explains skipped ones", async ({ page, api }) => {
  const server = serveCampaign(api, sending);
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Retry failed batches" }).click();
  await expect(page.getByText("Retrying 2 batches for 200 people.")).toBeVisible();
  await expect(page.getByText(/1 batch is too old to retry safely/)).toBeVisible();
  expect(server.retries).toBe(1);
});

test("pauses, resumes and cancels with a confirm", async ({ page, api }) => {
  const server = serveCampaign(api, sending);
  await page.goto("/campaigns/c-1");

  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByText("Finishing in-flight batch…")).toBeVisible();
  expect(server.pauses).toBe(1);
  await expect(page.getByText("Paused. Nothing new goes out until you resume.")).toBeVisible({ timeout: 12000 });
  await expect(page.getByText("4 held")).toBeVisible();

  await page.getByRole("button", { name: "Resume" }).click();
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
  expect(server.resumes).toBe(1);

  await page.getByRole("button", { name: "Cancel campaign" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Cancel this campaign?")).toBeVisible();
  await expect(dialog.getByText(/420 people who haven't got it yet/)).toBeVisible();
  await dialog.getByRole("button", { name: "Keep sending" }).click();
  expect(server.cancels).toBe(0);

  await page.getByRole("button", { name: "Cancel campaign" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel campaign" }).click();
  await expect(page.getByText("Cancelled. People who hadn't got it yet won't get it.")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(server.cancels).toBe(1);
  await expect(page.getByRole("button", { name: "Pause" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Resume" })).toHaveCount(0);

  const stopped = server.reads;
  await page.waitForTimeout(4000);
  expect(server.reads).toBe(stopped);
});

test("explains a pause caused by an error", async ({ page, api }) => {
  serveCampaign(api, {
    ...sending,
    status: "PAUSED_ERROR",
    chunks: { total: 13, byStatus: { ...zeroChunks, SENT: 8, HELD: 4, NEEDS_REVIEW: 1 } },
  });
  await page.goto("/campaigns/c-1");
  await expect(page.getByText("Sending stopped because of an error.", { exact: false })).toBeVisible();
  await expect(page.getByText(/1 batch needs a manual check/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry failed batches" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Resume" })).toHaveCount(1);
  await expect(page.getByText("Check what went wrong, then resume.")).toBeVisible();
});

test("shows the reason sending stopped", async ({ page, api }) => {
  serveCampaign(api, {
    ...sending,
    status: "PAUSED_ERROR",
    lastError: "Resend rejected the sender domain (403).",
    chunks: { total: 13, byStatus: { ...zeroChunks, SENT: 8, HELD: 5 } },
  });
  await page.goto("/campaigns/c-1");
  const note = page.getByRole("status").filter({ hasText: "Sending stopped because of an error." });
  await expect(note).toContainText("Fix it, then resume.");
  await expect(note).toContainText("Reason: Resend rejected the sender domain (403).");
});

test("counts sent from the API total without adding delivered again", async ({ page, api }) => {
  serveCampaign(api, { ...sending, counters: { ...counters, pending: 1237, sent: 3, delivered: 3 } });
  await page.goto("/campaigns/c-1");
  const progress = page.locator("section", { has: page.getByRole("heading", { name: "Progress" }) });
  const sent = progress.locator("dl > div").filter({ has: page.locator("dt", { hasText: /^Sent$/ }) });
  await expect(sent.locator("dd")).toHaveText("3");
});

test("asks to resume before retrying, and drops a batch whose lease ran out", async ({ page, api }) => {
  serveCampaign(api, {
    ...sending,
    status: "PAUSED",
    updatedAt: "2026-12-21T09:40:00Z",
    chunks: { total: 13, byStatus: { ...zeroChunks, SENT: 8, SENDING: 1, HELD: 3, FAILED: 1 } },
  });
  await page.goto("/campaigns/c-1");
  await expect(page.getByText("Paused. Nothing new goes out until you resume.")).toBeVisible();
  await expect(page.getByText("Finishing in-flight batch…")).toHaveCount(0);
  await expect(page.getByText("Resume the campaign first, then you can retry these.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry failed batches" })).toHaveCount(0);
});

test("hides the needs attention card once the failed batches are retried", async ({ page, api }) => {
  const server = serveCampaign(api, sending);
  api.on("POST", "/campaigns/c-1/retry-failed", () => {
    server.campaign = {
      ...server.campaign,
      chunks: { ...server.campaign.chunks, byStatus: { ...server.campaign.chunks.byStatus, FAILED: 0, QUEUED: 4 } },
    };
    return ok(
      { campaignId: "c-1", status: "SENDING", epoch: 2, retriedChunks: 1, recipientsReset: 100, skipped: [], publishedChunks: 1, watchdogArmed: true },
      202,
    );
  });
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Retry failed batches" }).click();
  await expect(page.getByRole("region", { name: "Needs attention" })).toHaveCount(0);
});

test("clears a pause error once the status changes", async ({ page, api }) => {
  const server = serveCampaign(api, sending);
  api.on("POST", "/campaigns/c-1/pause", () => {
    server.campaign = { ...server.campaign, status: "PAUSED", updatedAt: "2026-12-21T09:40:00Z" };
    return apiError(409, "CONFLICT", "This campaign is already PAUSED.");
  });
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
  await expect(page.getByText("This campaign is already PAUSED.")).toHaveCount(0);
});

test("stops polling once a campaign is complete", async ({ page, api }) => {
  const server = serveCampaign(api, {
    ...sending,
    status: "COMPLETED",
    counters: { ...counters, pending: 0, delivered: 1010, failed: 0 },
    chunks: { total: 13, byStatus: { ...zeroChunks, SENT: 13 } },
  });
  await page.goto("/campaigns/c-1");
  await expect(page.getByText("All done.", { exact: false })).toBeVisible();
  await expect(page.getByText("Live", { exact: true })).toHaveCount(0);
  const reads = server.reads;
  await page.waitForTimeout(4000);
  expect(server.reads).toBe(reads);
});

test.describe("on a phone", () => {
  test.use(phone);

  test("fits the screen", async ({ page, api }) => {
    serveCampaign(api, sending);
    await page.goto("/campaigns/c-1");
    await expect(page.getByText("person0@example.com")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
