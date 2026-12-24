import type { Campaign, DispatchPreview } from "../src/types/api";
import { campaignDetail } from "./support/data";
import {
  apiError,
  expect,
  expectNoHorizontalOverflow,
  ok,
  phone,
  test,
  type MockApi,
} from "./support/mock-api";

const withRecipients: Partial<Campaign> = {
  totalRecipients: 1240,
  counters: {
    totalRecipients: 1240,
    pending: 1240,
    sent: 0,
    delivered: 0,
    bounced: 0,
    complained: 0,
    suppressed: 1,
    failed: 0,
    cancelled: 0,
  },
};

const tested: Partial<Campaign> = { testSentAt: "2026-12-21T09:00:00Z", testTemplateVersionId: "v-r" };

function preview(campaign: Campaign, overrides: Partial<DispatchPreview> = {}): DispatchPreview {
  const blockers = [];
  if (campaign.status === "DRAFT") {
    if (!campaign.testSentAt || campaign.testTemplateVersionId !== campaign.templateVersionId)
      blockers.push({ code: "TEST_SEND_REQUIRED", message: "Send a test first" });
    if (campaign.counters.pending === 0) blockers.push({ code: "NO_RECIPIENTS", message: "No recipients" });
  }
  const sendable = campaign.counters.pending - campaign.counters.suppressed;
  return {
    campaignId: campaign.id,
    status: campaign.status,
    retryDispatch: false,
    pendingRecipients: campaign.counters.pending,
    suppressedCount: campaign.counters.suppressed,
    sendableRecipients: sendable,
    chunkSize: 100,
    chunkCount: Math.ceil(sendable / 100),
    estimatedSeconds: Math.ceil(sendable / 100) * 3,
    testSentAt: campaign.testSentAt,
    blockers,
    ...overrides,
  };
}

function serveCampaign(
  api: MockApi,
  start: Partial<Campaign>,
  options: { testFails?: boolean; dispatchFails?: boolean; preview?: Partial<DispatchPreview> } = {},
) {
  const server = { campaign: campaignDetail(start), previews: 0, dispatches: 0 };
  api.on("GET", "/campaigns/c-1", () => ok({ campaign: server.campaign }));
  api.on("GET", "/campaigns/c-1/dispatch-preview", () => {
    server.previews += 1;
    return ok(preview(server.campaign, options.preview));
  });
  api.on("GET", "/campaigns/c-1/recipients", () => ok({ items: [], nextCursor: null }));
  api.on("POST", "/campaigns/c-1/test-send", () => {
    if (options.testFails) return apiError(429, "RATE_LIMITED", "Too many test sends. Try again in a minute.");
    server.campaign = {
      ...server.campaign,
      testSentAt: "2026-12-21T09:30:00Z",
      testTemplateVersionId: server.campaign.templateVersionId,
    };
    return ok({
      campaignId: "c-1",
      messageId: "m-1",
      sentTo: "ada@ecx.com.ng",
      testedTemplateVersionId: "v-r",
      usedSampleRecipient: true,
      sentAt: "2026-12-21T09:30:00Z",
    });
  });
  api.on("POST", "/campaigns/c-1/dispatch", () => {
    server.dispatches += 1;
    if (options.dispatchFails) return apiError(409, "CONFLICT", "The DNS release gate has not passed.");
    server.campaign = { ...server.campaign, status: "SENDING", dispatchedAt: "2026-12-21T09:31:00Z" };
    return ok(
      {
        campaignId: "c-1",
        status: "SENDING",
        chunkCount: 13,
        publishedChunks: 13,
        recipientCount: 1239,
        suppressedCount: 1,
        estimatedSeconds: 39,
        estimatedCompletionAt: "2026-12-21T09:32:00Z",
        watchdogArmed: true,
      },
      202,
    );
  });
  return server;
}

test("needs a test before sending, then confirms and sends once", async ({ page, api }) => {
  const server = serveCampaign(api, withRecipients);
  await page.goto("/campaigns/c-1");
  await expect(page.getByRole("heading", { name: "Test email" })).toBeVisible();
  await expect(page.getByText("Before you can send")).toBeVisible();
  const send = page.getByRole("button", { name: "Send to 1,239 people" });
  await expect(send).toBeDisabled();
  await expect(page.getByText("Send yourself a test first.")).toBeVisible();
  await expect(page.getByText(/It goes to/)).toBeVisible();
  await expect(page.getByText("Will get it")).toBeVisible();

  await page.getByRole("button", { name: "Send test" }).click();
  await expect(page.getByText(/Test sent .* Check your inbox/)).toBeVisible();
  await expect(page.getByText("ada@ecx.com.ng")).toBeVisible();
  await expect(page.getByText("Everything checks out.")).toBeVisible();
  expect(server.previews).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole("button", { name: "Send again" })).toHaveCount(1);
  await expect(send).toBeEnabled();

  await send.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Send this campaign?")).toBeVisible();
  await expect(dialog.getByText("1,239", { exact: true })).toBeVisible();
  await expect(dialog.getByText("13", { exact: true })).toBeVisible();
  await expect(dialog.getByText("39s")).toBeVisible();
  await dialog.getByRole("button", { name: "Not yet" }).click();
  expect(server.dispatches).toBe(0);

  await send.click();
  await page.getByRole("dialog").getByRole("button", { name: "Send now" }).click();
  await expect(page.getByRole("heading", { name: "Progress" })).toBeVisible();
  expect(server.dispatches).toBe(1);
  const started = page.getByRole("status").filter({ hasText: "Sending started" });
  await expect(started).toContainText("1,239 people in 13 batches. It should take about 39s.");
  await started.getByRole("button", { name: "Dismiss" }).click();
  await expect(started).toHaveCount(0);
});

test("keeps the reason when a dispatch stops part-way", async ({ page, api }) => {
  const server = serveCampaign(api, { ...withRecipients, ...tested });
  api.on("POST", "/campaigns/c-1/dispatch", () => {
    server.campaign = { ...server.campaign, status: "SENDING", dispatchedAt: "2026-12-21T09:31:00Z" };
    return apiError(503, "QUEUE_UNAVAILABLE", "The queue stopped answering after 4 of 13 batches.");
  });
  api.on("GET", "/campaigns/c-1/dispatch-preview", () =>
    ok(preview(server.campaign, server.campaign.status === "SENDING" ? { retryDispatch: true } : {})),
  );
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Send to 1,239 people" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Send now" }).click();

  await expect(page.getByText("Some batches haven't started")).toBeVisible();
  await expect(page.getByText("The last try failed: The queue stopped answering after 4 of 13 batches.")).toBeVisible();
});

test("spots stalled batches without a reload", async ({ page, api }) => {
  const server = serveCampaign(api, { ...withRecipients, ...tested, status: "SENDING", dispatchedAt: "2026-12-21T09:00:00Z" });
  let stalled = false;
  api.on("GET", "/campaigns/c-1/dispatch-preview", () => ok(preview(server.campaign, { retryDispatch: stalled })));
  await page.goto("/campaigns/c-1");
  await expect(page.getByRole("heading", { name: "Progress" })).toBeVisible();
  await expect(page.getByText("Some batches haven't started")).toHaveCount(0);
  stalled = true;
  await expect(page.getByText("Some batches haven't started")).toBeVisible({ timeout: 15000 });
});

test("explains the missing columns blocker", async ({ page, api }) => {
  serveCampaign(api, { ...withRecipients, ...tested }, {
    preview: { blockers: [{ code: "MISSING_REQUIRED_VARIABLES", message: "3 recipients are missing eventName" }] },
  });
  await page.goto("/campaigns/c-1");
  await expect(page.getByText(/missing columns this template needs/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send to 1,239 people" })).toBeDisabled();
});

test("shows a test send error", async ({ page, api }) => {
  serveCampaign(api, withRecipients, { testFails: true });
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Send test" }).click();
  await expect(page.getByText("Too many test sends. Try again in a minute.")).toBeVisible();
});

test("flags a test sent before the template changed", async ({ page, api }) => {
  serveCampaign(api, { ...withRecipients, ...tested, testTemplateVersionId: "v-old" });
  await page.goto("/campaigns/c-1");
  await expect(page.getByText("The template changed after your last test, so send a new one.")).toBeVisible();
  await expect(page.getByText("The template changed after your last test. Send a new test.")).toBeVisible();
});

test("shows a dispatch error in the dialog", async ({ page, api }) => {
  serveCampaign(api, { ...withRecipients, ...tested }, { dispatchFails: true });
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Send to 1,239 people" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Send now" }).click();
  await expect(page.getByRole("dialog").getByText("The DNS release gate has not passed.")).toBeVisible();
});

test("asks for recipients when there are none", async ({ page, api }) => {
  serveCampaign(api, {});
  await page.goto("/campaigns/c-1");
  await expect(page.getByText("Add recipients first.")).toBeVisible();
  await expect(page.getByText("It uses sample details until you add recipients.")).toBeVisible();
});

test("can retry a dispatch that stalled", async ({ page, api }) => {
  const server = serveCampaign(
    api,
    { ...withRecipients, ...tested, status: "SENDING", dispatchedAt: "2026-12-21T09:00:00Z" },
    { preview: { retryDispatch: true, blockers: [] } },
  );
  await page.goto("/campaigns/c-1");
  await expect(page.getByText("Some batches haven't started")).toBeVisible();
  await page.getByRole("button", { name: "Retry dispatch" }).click();
  await expect.poll(() => server.dispatches).toBe(1);
});

test.describe("on a phone", () => {
  test.use(phone);

  test("fits the screen", async ({ page, api }) => {
    serveCampaign(api, withRecipients);
    await page.goto("/campaigns/c-1");
    await page.getByRole("button", { name: "Send test" }).click();
    await expect(page.getByText("Everything checks out.")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
