import type { Campaign, UploadReport } from "../src/types/api";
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

const report: UploadReport = {
  uploadId: "up-1",
  rowsTotal: 1250,
  rowsValid: 1240,
  rowsInvalid: 4,
  rowsDuplicate: 5,
  rowsSuppressed: 1,
  rowIssues: [
    { row: 14, type: "INVALID_EMAIL", rawValue: "ada@@example", detail: "Not a valid email address" },
    { row: 52, type: "DUPLICATE", rawValue: "tunde@example.com", detail: "Already on this list (row 9)" },
    { row: 230, type: "SUPPRESSED", rawValue: "bounced@example.com", detail: "On the suppression list (hard bounce)" },
    { row: 611, type: "INVALID_EMAIL", rawValue: "", detail: "No email in this row" },
  ],
  rowIssuesTruncated: true,
};

const files = {
  list: { name: "list.csv", mimeType: "text/csv", buffer: Buffer.from("email,full_name\nada@example.com,Ada Okafor\n") },
  notes: { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") },
  big: { name: "big.csv", mimeType: "text/csv", buffer: Buffer.alloc(5_000_000) },
};

function serveCampaign(api: MockApi, start: Partial<Campaign> = {}) {
  const server = {
    campaign: campaignDetail(start),
    uploadFails: false,
    deleted: false,
    upload: undefined as { type: string; body: string } | undefined,
  };
  api.on("GET", "/campaigns/c-1", () => ok({ campaign: server.campaign }));
  api.on("PATCH", "/campaigns/c-1", ({ body }) => {
    server.campaign = { ...server.campaign, ...(body as Partial<Campaign>) };
    return ok({ campaign: server.campaign });
  });
  api.on("DELETE", "/campaigns/c-1", () => {
    server.deleted = true;
    return { status: 204 };
  });
  api.on("POST", "/campaigns/c-1/recipients/upload", ({ headers, raw }) => {
    server.upload = { type: headers["content-type"], body: raw.postDataBuffer()?.toString("latin1") ?? "" };
    if (server.uploadFails)
      return apiError(409, "CONFLICT", "Recipients can only be uploaded to a DRAFT campaign; this one is SENDING.");
    server.campaign = { ...server.campaign, totalRecipients: server.campaign.totalRecipients + report.rowsValid };
    return ok(report, 201);
  });
  api.on("GET", "/campaigns", () => ok({ items: [], nextCursor: null }));
  api.on("GET", "/campaigns/c-404", () => apiError(404, "NOT_FOUND", "Campaign not found"));
  return server;
}

test("checks the file, uploads it and shows the report", async ({ page, api }) => {
  const server = serveCampaign(api);
  await page.goto("/campaigns/c-1");
  await expect(page.getByRole("heading", { name: "Bootcamp week 1 reminder" })).toBeVisible();
  await expect(page.getByText("Choose a file")).toBeVisible();
  const upload = page.getByRole("button", { name: "Upload recipients" });
  await expect(upload).toBeDisabled();

  const input = page.locator("input[type=file]");
  await input.setInputFiles(files.notes);
  await expect(page.getByText("Upload a .csv or .xlsx file.")).toBeVisible();
  await input.setInputFiles(files.big);
  await expect(page.getByText(/The limit is 4 MB/)).toBeVisible();
  expect(api.called("POST", "/campaigns/c-1/recipients/upload")).toHaveLength(0);

  await input.setInputFiles(files.list);
  await expect(page.getByText("list.csv")).toBeVisible();
  await upload.click();
  await expect(page.getByText("1,240 of 1,250 rows added")).toBeVisible();
  expect(server.upload?.type).toMatch(/^multipart\/form-data/);
  expect(server.upload?.body).toContain('name="file"; filename="list.csv"');
  await expect(page.getByText("ada@@example")).toBeVisible();
  await expect(page.getByText("(blank)")).toBeVisible();
  await expect(page.getByText("Only the first 4 skipped rows are listed.")).toBeVisible();
  await expect(page.getByText("1,240 on the list")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add these recipients" })).toHaveCount(1);
});

test("renames and deletes a draft", async ({ page, api }) => {
  const server = serveCampaign(api);
  await page.goto("/campaigns/c-1");

  await page.getByRole("button", { name: "Draft options" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByLabel("Campaign name").fill("Bootcamp week 1 kickoff");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "Bootcamp week 1 kickoff" })).toBeVisible();

  await page.getByRole("button", { name: "Draft options" }).click();
  await page.getByRole("menuitem", { name: "Delete draft" }).click();
  await page.getByRole("button", { name: "Delete draft" }).click();
  await expect(page).toHaveURL(/\/campaigns$/);
  expect(server.deleted).toBe(true);
});

test("shows upload and not found errors", async ({ page, api }) => {
  const server = serveCampaign(api);
  server.uploadFails = true;
  await page.goto("/campaigns/c-1");
  await page.locator("input[type=file]").setInputFiles(files.list);
  await page.getByRole("button", { name: "Upload recipients" }).click();
  await expect(page.getByText(/can only be uploaded to a DRAFT/)).toBeVisible();

  await page.goto("/campaigns/c-404");
  await expect(page.getByText("Campaign not found")).toBeVisible();
});

test("hides upload and the draft menu once a campaign is sent", async ({ page, api }) => {
  serveCampaign(api, { status: "SENDING", totalRecipients: 1240 });
  api.on("GET", "/campaigns/c-1/dispatch-preview", () => ok({ retryDispatch: false, blockers: [] }));
  api.on("GET", "/campaigns/c-1/recipients", () => ok({ items: [], nextCursor: null }));
  await page.goto("/campaigns/c-1");
  await expect(page.getByRole("heading", { name: "Bootcamp week 1 reminder" })).toBeVisible();
  await expect(page.getByText("Choose a file")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Draft options" })).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use(phone);

  test("fits the screen with the report open", async ({ page, api }) => {
    serveCampaign(api);
    await page.goto("/campaigns/c-1");
    await page.locator("input[type=file]").setInputFiles(files.list);
    await page.getByRole("button", { name: "Upload recipients" }).click();
    await expect(page.getByText("1,240 of 1,250 rows added")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
