import type { Campaign, RecipientItem, UploadReport } from "../src/types/api";
import { campaignDetail, templates } from "./support/data";
import {
  apiError,
  expect,
  expectNoHorizontalOverflow,
  ok,
  phone,
  test,
  type MockApi,
  type MockResponse,
} from "./support/mock-api";

const list = { name: "list.csv", mimeType: "text/csv", buffer: Buffer.from("email,full_name\nada@example.com,Ada Okafor\n") };

const report: UploadReport = {
  uploadId: "up-2",
  rowsTotal: 2,
  rowsValid: 2,
  rowsInvalid: 0,
  rowsDuplicate: 0,
  rowsSuppressed: 0,
  rowIssues: [],
  rowIssuesTruncated: false,
};

function person(n: number): RecipientItem {
  return {
    id: `r-${n}`,
    position: n,
    email: `person${n}@example.com`,
    recipientName: `Student ${n}`,
    status: "PENDING",
    errorCode: null,
    bounceType: null,
    sentAt: null,
    deliveredAt: null,
    bouncedAt: null,
    complainedAt: null,
  };
}

function serveDraft(api: MockApi) {
  const server = {
    people: [person(1), person(2), person(3)],
    campaign: {} as Partial<Campaign>,
    modes: [] as (string | null)[],
    deleted: [] as string[],
    upload: (): MockResponse => ok(report, 201),
    remove: (id: string): MockResponse => {
      server.people = server.people.filter((item) => item.id !== id);
      return { status: 204 };
    },
  };
  const detail = () => campaignDetail({ ...server.campaign, totalRecipients: server.people.length });
  api.on("GET", "/campaigns/c-1", () => ok({ campaign: detail() }));
  api.on("GET", "/campaigns/c-1/recipients", () => ok({ items: server.people, nextCursor: null }));
  api.on("GET", "/campaigns/c-1/dispatch-preview", () =>
    ok({
      campaignId: "c-1",
      status: detail().status,
      retryDispatch: false,
      pendingRecipients: server.people.length,
      suppressedCount: 0,
      sendableRecipients: server.people.length,
      chunkSize: 100,
      chunkCount: 1,
      estimatedSeconds: 3,
      testSentAt: null,
      blockers: [{ code: "TEST_SEND_REQUIRED", message: "Send a test first" }],
    }),
  );
  api.on("GET", "/templates", () => ok({ items: templates }));
  api.on("POST", "/campaigns/c-1/recipients/upload", ({ query }) => {
    server.modes.push(query.get("mode"));
    return server.upload();
  });
  api.on("DELETE", /^\/campaigns\/c-1\/recipients\/[^/]+$/, ({ path }) => {
    const id = path.split("/").pop()!;
    server.deleted.push(id);
    return server.remove(id);
  });
  return server;
}

test("lists a draft's recipients and removes one", async ({ page, api }) => {
  const server = serveDraft(api);
  await page.goto("/campaigns/c-1");
  await expect(page.getByRole("heading", { name: "On the list" })).toBeVisible();
  await expect(page.getByText("person2@example.com")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Filter recipients" })).toHaveCount(0);

  await page.getByRole("button", { name: "Remove person2@example.com" }).click();
  await expect(page.getByText("person2@example.com")).toHaveCount(0);
  expect(server.deleted).toEqual(["r-2"]);
  await expect(page.getByText("2 on the list")).toBeVisible();
});

test("adds to the list by default and replaces it when asked", async ({ page, api }) => {
  const server = serveDraft(api);
  await page.goto("/campaigns/c-1");
  const options = page.getByRole("group", { name: "What to do with the file" });
  await expect(options.getByRole("button", { name: "Add to the list" })).toHaveAttribute("aria-pressed", "true");

  const input = page.locator("input[type=file]");
  await input.setInputFiles(list);
  await page.getByRole("button", { name: "Add these recipients" }).click();
  await expect(page.getByText("2 of 2 rows added")).toBeVisible();

  await options.getByRole("button", { name: "Replace the list" }).click();
  await expect(page.getByText(/Everyone on the current list is removed/)).toBeVisible();
  await input.setInputFiles(list);
  await page.getByRole("button", { name: "Replace the list" }).last().click();
  await expect(page.getByText("2 of 2 rows added")).toBeVisible();
  await expect(options.getByRole("button", { name: "Add to the list" })).toHaveAttribute("aria-pressed", "true");
  expect(server.modes).toEqual([null, "replace"]);
});

test("keeps the old list when a replacement has no valid rows", async ({ page, api }) => {
  const server = serveDraft(api);
  server.upload = () => apiError(400, "VALIDATION_FAILED", "The file has no valid recipients, so the existing list was kept.", { reason: "REPLACE_EMPTY" });
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Replace the list" }).click();
  await page.locator("input[type=file]").setInputFiles(list);
  await page.getByRole("button", { name: "Replace the list" }).last().click();
  await expect(page.getByText("The file had no valid rows, so the old list was kept.")).toBeVisible();
  await expect(page.getByText("person1@example.com")).toBeVisible();
});

test("shows which rows were bad when the API sends them", async ({ page, api }) => {
  const server = serveDraft(api);
  server.upload = () =>
    apiError(400, "VALIDATION_FAILED", "The file has no valid recipients, so the existing list was kept.", {
      reason: "REPLACE_EMPTY",
      rowsTotal: 1,
      rowsValid: 0,
      rowsInvalid: 1,
      rowsDuplicate: 0,
      rowsSuppressed: 0,
      rowIssues: [{ row: 2, type: "INVALID_EMAIL", rawValue: "ada@@example", detail: "Not a valid email address" }],
      rowIssuesTruncated: false,
    });
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Replace the list" }).click();
  await page.locator("input[type=file]").setInputFiles(list);
  await page.getByRole("button", { name: "Replace the list" }).last().click();
  await expect(page.getByText("0 of 1 rows added")).toBeVisible();
  await expect(page.getByText("ada@@example")).toBeVisible();
});

test("explains when the campaign was sent before a change", async ({ page, api }) => {
  const server = serveDraft(api);
  server.remove = () => {
    server.campaign = { ...server.campaign, status: "SENDING", dispatchedAt: "2026-12-23T10:00:00Z" };
    return apiError(409, "CONFLICT", "Recipients can only be changed while the campaign is a DRAFT.", { reason: "CAMPAIGN_NOT_DRAFT" });
  };
  await page.goto("/campaigns/c-1");
  await page.getByRole("button", { name: "Remove person1@example.com" }).click();
  await expect(page.getByRole("heading", { name: "Progress" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Remove / })).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use(phone);

  test("fits the screen", async ({ page, api }) => {
    serveDraft(api);
    await page.goto("/campaigns/c-1");
    await page.getByRole("button", { name: "Replace the list" }).click();
    await expect(page.getByText("person3@example.com")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
