import type { Campaign, UploadReport } from "../src/types/api";
import { readFile } from "node:fs/promises";
import { campaignDetail, templates } from "./support/data";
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
    report,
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
    server.campaign = { ...server.campaign, totalRecipients: server.campaign.totalRecipients + server.report.rowsValid };
    return ok(server.report, 201);
  });
  api.on("GET", "/campaigns", () => ok({ items: [], nextCursor: null }));
  api.on("GET", "/templates", () => ok({ items: templates }));
  api.on("POST", "/templates/tp-reminder/preview", () =>
    ok({
      templateId: "tp-reminder",
      versionId: "v-r",
      subject: "Reminder",
      html: "",
      text: "",
      sampleData: { eventName: 'Career fair, "Lagos"' },
      missingVariables: [],
    }),
  );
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

test("lists the template's columns and adds them to the sample file", async ({ page, api }) => {
  serveCampaign(api);
  await page.goto("/campaigns/c-1");
  await expect(page.getByText(/This template also uses eventName\. Add that column too/)).toBeVisible();

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download a sample file" }).click();
  const file = await readFile((await (await download).path())!, "utf8");
  expect(file).toBe(
    'email,full_name,eventName\nada@example.com,Ada Okafor,"Career fair, ""Lagos"""\ntunde@example.com,Tunde Bello,"Career fair, ""Lagos"""\n',
  );
});

test("warns when an upload adds no one", async ({ page, api }) => {
  const server = serveCampaign(api);
  server.report = { ...report, rowsValid: 0, rowsInvalid: 1250 };
  await page.goto("/campaigns/c-1");
  await page.locator("input[type=file]").setInputFiles(files.list);
  await page.getByRole("button", { name: "Upload recipients" }).click();
  await expect(page.getByText("0 of 1,250 rows added")).toBeVisible();
  await expect(page.getByText("No one was added. Fix the rows below and upload the file again.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Upload result" })).toHaveClass(/border-amber-200/);
});

test("keeps the drop zone highlighted while dragging over its icon", async ({ page, api }) => {
  serveCampaign(api);
  await page.goto("/campaigns/c-1");
  const zone = page.locator("label", { hasText: "Choose a file" });
  await zone.dispatchEvent("dragover");
  await expect(zone).toHaveClass(/border-primary /);

  await zone.evaluate((label) => {
    const icon = label.querySelector("svg")!;
    label.dispatchEvent(new DragEvent("dragleave", { bubbles: true, relatedTarget: icon }));
  });
  await expect(zone).toHaveClass(/border-primary /);

  await zone.evaluate((label) => label.dispatchEvent(new DragEvent("dragleave", { bubbles: true, relatedTarget: document.body })));
  await expect(zone).not.toHaveClass(/border-primary /);
});

test("shows the sender, or which default applies", async ({ page, api }) => {
  const server = serveCampaign(api);
  await page.goto("/campaigns/c-1");
  const overview = page.getByRole("complementary");
  const row = (label: string) => overview.locator("dl > div").filter({ has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) });
  await expect(row("From name").locator("dd")).toHaveText("ECX default");
  await expect(row("From email").locator("dd")).toHaveText("ECX default");
  await expect(row("Reply-to").locator("dd")).toHaveText("Track default");

  server.campaign = { ...server.campaign, fromName: "ECX Web Team", fromEmail: "web@ecx.com.ng", replyToEmail: "help@ecx.com.ng" };
  await page.reload();
  await expect(row("From name").locator("dd")).toHaveText("ECX Web Team");
  await expect(row("From email").locator("dd")).toHaveText("web@ecx.com.ng");
  await expect(row("Reply-to").locator("dd")).toHaveText("help@ecx.com.ng");

  server.campaign = { ...server.campaign, trackId: null, replyToEmail: null };
  await page.reload();
  await expect(row("Reply-to").locator("dd")).toHaveText("None");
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
