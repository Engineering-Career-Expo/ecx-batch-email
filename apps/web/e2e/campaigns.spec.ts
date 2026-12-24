import type { Page } from "@playwright/test";
import type { CampaignSummary } from "../src/types/api";
import { makeCampaigns, users } from "./support/data";
import {
  apiError,
  expect,
  expectNoHorizontalOverflow,
  ok,
  phone,
  test,
  type MockApi,
  type MockRequest,
} from "./support/mock-api";

function serveList(api: MockApi, source: () => CampaignSummary[]) {
  api.on("GET", "/campaigns", ({ query }: MockRequest) => {
    const status = query.get("status");
    const trackId = query.get("trackId");
    const items = source().filter(
      (campaign) => (!status || campaign.status === status) && (!trackId || campaign.trackId === trackId),
    );
    const limit = Number(query.get("limit"));
    const start = Number(query.get("cursor") ?? 0);
    return ok({
      items: items.slice(start, start + limit),
      nextCursor: start + limit < items.length ? String(start + limit) : null,
    });
  });
}

const cards = (page: Page) => page.locator("main ul > li");

test("lists campaigns and loads more", async ({ page, api }) => {
  serveList(api, () => makeCampaigns(30));
  await page.goto("/campaigns");
  await expect(cards(page)).toHaveCount(24);
  await expect(page.getByText("AI & Data").first()).toBeVisible();
  await expect(page.getByText("Paused by error").first()).toBeVisible();
  await expect(page.getByText("Former member").first()).toBeVisible();

  await page.getByRole("button", { name: "Load more" }).click();
  await expect(cards(page)).toHaveCount(30);
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
});

test("filters by status and track and can clear the filters", async ({ page, api }) => {
  serveList(api, () => makeCampaigns(30));
  await page.goto("/campaigns");
  await expect(cards(page)).toHaveCount(24);

  const drafts = page.getByRole("button", { name: "Drafts" });
  await drafts.click();
  await expect(cards(page)).toHaveCount(5);
  await expect(drafts).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/status=DRAFT/);
  expect(api.calls.some((call) => call.includes("status=DRAFT"))).toBe(true);

  await page.getByRole("combobox", { name: "Filter by track" }).click();
  await page.getByRole("option", { name: "Web Development" }).click();
  await expect(page).toHaveURL(/track=t-web/);
  await expect.poll(() => api.calls.some((call) => call.includes("trackId=t-web"))).toBe(true);

  await page.getByRole("button", { name: "With errors" }).click();
  await expect(page.getByText("No campaigns match this filter")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL(/\/campaigns$/);
});

test("opens a campaign and the new campaign form", async ({ page, api }) => {
  serveList(api, () => makeCampaigns(30));
  await page.goto("/campaigns");
  await page.getByRole("link", { name: /Welcome to ECX 7.0/ }).first().click();
  await expect(page).toHaveURL(/\/campaigns\/c-1$/);

  await page.goto("/campaigns");
  await page.getByRole("link", { name: "New campaign" }).click();
  await expect(page).toHaveURL(/\/campaigns\/new$/);
});

test("shows a skeleton while loading, then the empty state", async ({ page, api }) => {
  api.on("GET", "/campaigns", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return ok({ items: [], nextCursor: null });
  });
  await page.goto("/campaigns");
  await expect(page.getByLabel("Loading campaigns")).toBeVisible();
  await expect(page.getByText("No campaigns yet")).toBeVisible();
});

test("shows the API error and recovers on retry", async ({ page, api }) => {
  let failing = true;
  api.on("GET", "/campaigns", () =>
    failing
      ? apiError(500, "INTERNAL", "The server had a problem. Please try again.")
      : ok({ items: makeCampaigns(3), nextCursor: null }),
  );
  await page.goto("/campaigns");
  await expect(page.getByText("Couldn't load campaigns")).toBeVisible({ timeout: 10000 });
  await expect(page.getByText("The server had a problem")).toBeVisible();

  failing = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("link", { name: /Welcome to ECX 7.0/ })).toBeVisible();
});

test("ignores a track filter that is not valid", async ({ page, api }) => {
  serveList(api, () => makeCampaigns(10));
  await page.goto("/campaigns?track=not-a-uuid");
  await expect(cards(page)).toHaveCount(10);
  expect(api.calls.some((call) => call.includes("trackId=not-a-uuid"))).toBe(false);

  await page.goto("/campaigns?track=t-web");
  await expect.poll(() => api.calls.some((call) => call.includes("trackId=t-web"))).toBe(true);
  await expect(cards(page)).toHaveCount(makeCampaigns(10).filter((c) => c.trackId === "t-web").length);
});

test.describe("as a track lead", () => {
  test("hides the track filter and ignores a stale one with a single track", async ({ page, api }) => {
    api.user = users.TRACK_LEAD;
    api.tracks = api.tracks.filter((track) => track.id === "t-ai");
    serveList(api, () => makeCampaigns(10));
    await page.goto("/campaigns?track=t-web");
    await expect(cards(page)).toHaveCount(10);
    await expect(page.getByRole("combobox", { name: "Filter by track" })).toHaveCount(0);
    expect(api.calls.some((call) => call.includes("trackId="))).toBe(false);
  });

  test("with no track, says to ask an admin instead of offering a new campaign", async ({ page, api }) => {
    api.user = { ...users.TRACK_LEAD, trackIds: [] };
    api.tracks = [];
    serveList(api, () => makeCampaigns(10));
    await page.goto("/campaigns");
    await expect(page.getByText("You're not on a track yet")).toBeVisible();
    await expect(page.getByRole("link", { name: /New campaign/ })).toHaveCount(0);
    expect(api.called("GET", "/campaigns")).toHaveLength(0);

    await page.goto("/campaigns/new");
    await expect(page).toHaveURL(/\/campaigns$/);
    await expect(page.getByText("You're not on a track yet")).toBeVisible();
  });
});

test.describe("on a phone", () => {
  test.use(phone);

  test("fits the screen", async ({ page, api }) => {
    serveList(api, () => makeCampaigns(30));
    await page.goto("/campaigns");
    await expect(page.getByRole("link", { name: /Welcome to ECX 7.0/ }).first()).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
