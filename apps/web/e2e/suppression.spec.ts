import type { AddSuppressionInput, SuppressionItem, SuppressionReason } from "../src/types/api";
import { users } from "./support/data";
import { expect, expectNoHorizontalOverflow, ok, phone, test, type MockApi } from "./support/mock-api";

const reasons: SuppressionReason[] = ["HARD_BOUNCE", "COMPLAINT", "UNSUBSCRIBE", "MANUAL"];

function rows(start: number, count: number): SuppressionItem[] {
  return Array.from({ length: count }, (_, i) => {
    const n = start + i;
    const reason = reasons[n % 4];
    return {
      id: `s-${n}`,
      email: `blocked${n}@example.com`,
      reason,
      bounceSubtype: reason === "HARD_BOUNCE" ? "General" : null,
      notes: reason === "MANUAL" ? "Asked to stop getting emails at the career fair." : null,
      sourceCampaignId: reason === "HARD_BOUNCE" || reason === "COMPLAINT" ? "c-1" : null,
      createdAt: `2026-12-1${n % 9}T10:00:00Z`,
      createdBy: reason === "MANUAL" ? { id: "u-0", fullName: "Ada Okafor" } : null,
      removedAt: null,
      removedBy: null,
    };
  });
}

const removedRow: SuppressionItem = {
  ...rows(99, 1)[0],
  id: "s-r",
  email: "back@example.com",
  reason: "MANUAL",
  removedAt: "2026-12-20T10:00:00Z",
  removedBy: { id: "u-0", fullName: "Ada Okafor" },
};

function serveList(api: MockApi, options: { empty?: boolean } = {}) {
  const server = {
    added: undefined as SuppressionItem | undefined,
    posted: undefined as AddSuppressionInput | undefined,
    deleted: undefined as string | undefined,
  };
  api.on("GET", "/suppression", ({ query }) => {
    if (options.empty || query.get("q") === "nobody") return ok({ items: [], nextCursor: null });
    if (query.get("status") === "removed") return ok({ items: [removedRow], nextCursor: null });
    if (query.get("q")) return ok({ items: [{ ...rows(0, 1)[0], email: "ada@example.com" }], nextCursor: null });
    if (query.get("cursor")) return ok({ items: rows(50, 5), nextCursor: null });
    const reason = query.get("reason");
    const items = rows(0, 50).filter((row) => !reason || row.reason === reason);
    return ok({ items: (server.added ? [server.added] : []).concat(items), nextCursor: reason ? null : "n" });
  });
  api.on("POST", "/suppression", ({ body }) => {
    server.posted = body as AddSuppressionInput;
    if (server.posted.email === "taken@example.com")
      return ok({ created: false, item: { ...rows(3, 1)[0], email: "taken@example.com" } });
    server.added = { ...rows(3, 1)[0], id: "s-new", email: server.posted.email, notes: server.posted.note ?? null };
    return ok({ created: true, item: server.added }, 201);
  });
  api.on("DELETE", /^\/suppression\/[^/]+$/, ({ path }) => {
    server.deleted = path.split("/").pop();
    return ok({ item: { ...rows(0, 1)[0], removedAt: "2026-12-21T10:00:00Z" } });
  });
  return server;
}

test("lists active entries with reasons and admin-only remove", async ({ page, api }) => {
  serveList(api);
  await page.goto("/suppression");
  await expect(page.getByRole("heading", { name: "Suppression list" })).toBeVisible();
  const table = page.locator("table");
  await expect(table.locator("tbody tr")).toHaveCount(50);
  expect(api.called("GET", "/suppression")[0]).toContain("status=active");
  await expect(table.getByText("Hard bounce").first()).toBeVisible();
  await expect(table.getByText("Added by hand").first()).toBeVisible();
  await expect(table.getByText("Automatic").first()).toBeVisible();
  await expect(table.getByRole("button", { name: /^Remove / })).toHaveCount(25);
  await expect(table.getByRole("button", { name: "Remove blocked1@example.com" })).toHaveCount(0);
  await expect(table.getByRole("link", { name: "From a campaign" }).first()).toHaveAttribute("href", "/campaigns/c-1");
  const complaint = table.locator("tr", { hasText: "blocked1@example.com" });
  await expect(complaint.getByText("Only the person can opt back in")).toBeVisible();
  await expect(table.locator("tr", { hasText: "blocked0@example.com" }).getByText("Only the person can opt back in")).toHaveCount(0);
  await expect(page.getByLabel("Search by email")).toHaveAttribute("maxlength", "254");

  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByText("blocked54@example.com").first()).toBeVisible();
  expect(api.calls.some((call) => call.includes("cursor=n"))).toBe(true);
});

test("searches, filters by reason and shows removed entries", async ({ page, api }) => {
  serveList(api);
  await page.goto("/suppression");
  await expect(page.getByText("blocked0@example.com").first()).toBeVisible();

  const search = page.getByLabel("Search by email");
  await search.fill("ada");
  await expect(page.getByText("ada@example.com").first()).toBeVisible();
  expect(api.calls.filter((call) => call.includes("q="))).toHaveLength(1);
  await expect(page).toHaveURL(/q=ada/);

  await search.fill("nobody");
  await expect(page.getByText("No one matches")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByText("blocked0@example.com").first()).toBeVisible();
  await expect(search).toHaveValue("");
  expect(page.url()).not.toContain("q=");

  await page.getByRole("combobox", { name: "Filter by reason" }).click();
  await page.getByRole("option", { name: "Unsubscribed" }).click();
  await expect.poll(() => api.calls.some((call) => call.includes("reason=UNSUBSCRIBE"))).toBe(true);
  await expect(page.locator("table").getByText("Hard bounce")).toHaveCount(0);

  await page.goto("/suppression");
  await page.getByRole("button", { name: "Removed" }).click();
  await expect(page.locator("table").getByText(/Removed 20 Dec 2026 by Ada Okafor/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove back@example.com" })).toHaveCount(0);
});

test("removes an entry after a confirm", async ({ page, api }) => {
  const server = serveList(api);
  await page.goto("/suppression");
  const remove = page.getByRole("button", { name: "Remove blocked0@example.com" });

  await remove.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Remove from the list?")).toBeVisible();
  await dialog.getByRole("button", { name: "Keep it" }).click();
  expect(server.deleted).toBeUndefined();

  await remove.click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(server.deleted).toBe("s-0");
});

test("adds an email with a note", async ({ page, api }) => {
  const server = serveList(api);
  await page.goto("/suppression");
  await expect(page.getByText("blocked0@example.com").first()).toBeVisible();

  await page.getByRole("button", { name: "Add email" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("From the next batch on, they won't get campaign email from ECX until an admin removes them.")).toBeVisible();
  await dialog.getByRole("button", { name: "Add to list" }).click();
  await expect(dialog.getByText("Enter a valid email address.")).toBeVisible();
  expect(server.posted).toBeUndefined();

  await dialog.getByLabel("Email address").fill("  new@example.com ");
  await dialog.getByLabel("Note").fill("Asked to be removed");
  await dialog.getByRole("button", { name: "Add to list" }).click();
  await expect(page.getByText("new@example.com was added to the list.")).toBeVisible();
  expect(server.posted).toEqual({ email: "new@example.com", note: "Asked to be removed" });
  await expect(page.locator("table").getByText("new@example.com")).toBeVisible();

  await page.getByRole("button", { name: "Add email" }).click();
  await page.getByRole("dialog").getByLabel("Email address").fill("taken@example.com");
  await page.getByRole("dialog").getByRole("button", { name: "Add to list" }).click();
  await expect(page.getByText("taken@example.com is already on the list.")).toBeVisible();
});

test("a track lead can add but not remove", async ({ page, api }) => {
  api.user = users.TRACK_LEAD;
  serveList(api);
  await page.goto("/suppression");
  await expect(page.getByText("blocked0@example.com").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /^Remove / })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add email" })).toHaveCount(1);
  await expect(page.getByText("Only the person can opt back in")).toHaveCount(0);
  await expect(page.locator("table").getByText("From a campaign").first()).toBeVisible();
  await expect(page.getByRole("link", { name: "From a campaign" })).toHaveCount(0);
});

test("shows the empty state", async ({ page, api }) => {
  serveList(api, { empty: true });
  await page.goto("/suppression");
  await expect(page.getByText("No one is suppressed")).toBeVisible();
});

test.describe("on a phone", () => {
  test.use(phone);

  test("shows cards and fits the screen", async ({ page, api }) => {
    serveList(api);
    await page.goto("/suppression");
    await expect(page.locator("ul li", { hasText: "blocked0@example.com" })).toBeVisible();
    await expect(page.locator("table")).toBeHidden();
    const card = page.locator("ul li", { hasText: "blocked0@example.com" });
    await expect(card.getByRole("link", { name: "From a campaign" })).toHaveAttribute("href", "/campaigns/c-1");
    await expect(page.locator("ul li", { hasText: "blocked1@example.com" }).getByText("Only the person can opt back in")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
