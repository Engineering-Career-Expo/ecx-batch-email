import type { Page } from "@playwright/test";
import type { CreateCampaignInput } from "../src/types/api";
import { previewHtml, templates, tracks, users } from "./support/data";
import {
  apiError,
  expect,
  expectNoHorizontalOverflow,
  ok,
  phone,
  test,
  type MockApi,
} from "./support/mock-api";

function serveTemplates(api: MockApi, options: { createError?: "domain" | "fields" } = {}) {
  const server = { previews: [] as { trackId: string | null }[], created: undefined as CreateCampaignInput | undefined };
  api.on("GET", "/templates", ({ query }) =>
    ok({ items: templates.filter((t) => t.trackId === null || t.trackId === query.get("trackId")) }),
  );
  api.on("POST", /^\/templates\/[^/]+\/preview$/, ({ path, body }) => {
    const template = templates.find((t) => path === `/templates/${t.id}/preview`)!;
    const request = body as { trackId: string | null };
    server.previews.push(request);
    const color = tracks.find((track) => track.id === request.trackId)?.brandPrimaryColor;
    return ok({
      templateId: template.id,
      versionId: template.latestVersion!.id,
      subject: template.latestVersion!.subject.replace("{{firstName}}", "Ada").replace("{{eventName}}", "Career fair"),
      html: previewHtml(template.description ?? "", color),
      text: "",
      sampleData: {},
      missingVariables: template.id === "tp-interview" ? ["venue"] : [],
    });
  });
  api.on("POST", "/campaigns", ({ body }) => {
    server.created = body as CreateCampaignInput;
    if (options.createError === "domain")
      return apiError(400, "VALIDATION_FAILED", 'The sender domain "gmail.com" is not allowed. Use an address on: ecx.com.ng.', {
        reason: "SENDER_DOMAIN_NOT_ALLOWED",
      });
    if (options.createError === "fields")
      return apiError(400, "VALIDATION_FAILED", "Request validation failed", {
        formErrors: [],
        fieldErrors: { replyToEmail: ["Invalid email"] },
      });
    return ok({ campaign: { id: "c-new", name: server.created.name, status: "DRAFT" } }, 201);
  });
  return server;
}

const audience = (page: Page) => page.getByRole("combobox", { name: "Who is it for?" });

test("checks the form, previews templates and creates the campaign", async ({ page, api }) => {
  const server = serveTemplates(api);
  await page.goto("/campaigns/new");
  await expect(page.getByRole("heading", { name: "New campaign" })).toBeVisible();

  await page.getByRole("button", { name: "Create campaign" }).click();
  await expect(page.getByText("Give the campaign a name.")).toBeVisible();
  await expect(page.getByText("Choose who this campaign is for.")).toBeVisible();
  expect(api.called("POST", "/campaigns")).toHaveLength(0);

  await page.getByLabel("Campaign name").fill("Bootcamp week 1 reminder");
  await audience(page).click();
  await page.getByRole("option", { name: "Web Development" }).click();
  await expect(page.getByText("Web bootcamp kickoff")).toBeVisible();
  expect(api.calls).toContain("GET /templates?trackId=t-web");
  await expect(page.getByText("Unfinished")).toHaveCount(0);

  await page.getByText("Interview invitation").click();
  await expect(page.getByText("Your ECX interview")).toBeVisible();
  expect(server.previews.at(-1)?.trackId).toBe("t-web");
  const frame = page.locator("iframe[title='Email preview']");
  await expect(frame).toHaveAttribute("sandbox", "allow-same-origin");
  await expect(page.getByText("interviewDate")).toBeVisible();
  await expect(page.getByText("Shown blank in this preview: venue.")).toBeVisible();
  await expect(page.getByRole("radio", { name: /Interview invitation/ })).toBeChecked();
  await expect
    .poll(() =>
      frame.evaluate((element: HTMLIFrameElement) => {
        const content = Math.ceil(element.contentDocument!.documentElement.getBoundingClientRect().height);
        return Math.abs(element.offsetHeight - content) <= 1 && element.offsetHeight < 420;
      }),
    )
    .toBe(true);

  await audience(page).click();
  await page.getByRole("option", { name: "All of ECX (no track)" }).click();
  await expect(page.getByText("Welcome email")).toBeVisible();
  await expect(page.getByText("Web bootcamp kickoff")).toHaveCount(0);
  await expect(page.getByRole("radio", { name: /Interview invitation/ })).not.toBeChecked();

  await page.getByText("Welcome email").click();
  await page.getByText("Use a different sender").click();
  await page.getByLabel("From name").fill("ECX Web Team");
  await page.getByLabel("From email").fill("web@ecx.com.ng");
  await page.getByRole("button", { name: "Create campaign" }).click();
  await expect(page).toHaveURL(/\/campaigns\/c-new$/);
  expect(server.created).toEqual({
    name: "Bootcamp week 1 reminder",
    templateId: "tp-welcome",
    trackId: null,
    fromName: "ECX Web Team",
    fromEmail: "web@ecx.com.ng",
    replyToEmail: "",
  });
});

test("shows an API error and stays on the form", async ({ page, api }) => {
  const server = serveTemplates(api, { createError: "domain" });
  await page.goto("/campaigns/new");
  await page.getByLabel("Campaign name").fill("Test");
  await audience(page).click();
  await page.getByRole("option", { name: "AI & Data" }).click();
  await page.getByText("Welcome email").click();
  await page.getByRole("button", { name: "Create campaign" }).click();

  await expect(page.getByRole("alert").filter({ hasText: "sender domain" })).toBeVisible();
  expect(server.created).not.toHaveProperty("fromName");
  await expect(page).toHaveURL(/\/campaigns\/new$/);
});

test("links the track and template errors to their fields", async ({ page, api }) => {
  serveTemplates(api);
  await page.goto("/campaigns/new");
  await page.getByRole("button", { name: "Create campaign" }).click();
  await expect(audience(page)).toHaveAccessibleDescription("Choose who this campaign is for.");

  await audience(page).click();
  await page.getByRole("option", { name: "AI & Data" }).click();
  await expect(page.getByRole("group", { name: "Template" })).toHaveAccessibleDescription("Pick a template.");
});

test("checks sender emails and puts API errors under the right field", async ({ page, api }) => {
  const server = serveTemplates(api, { createError: "fields" });
  await page.goto("/campaigns/new");
  await page.getByLabel("Campaign name").fill("Test");
  await audience(page).click();
  await page.getByRole("option", { name: "AI & Data" }).click();
  await page.getByText("Welcome email").click();
  await page.getByText("Use a different sender").click();

  const fromEmail = page.getByLabel("From email");
  const replyTo = page.getByLabel("Reply-to email");
  await fromEmail.fill("team@ecx");
  await page.getByRole("button", { name: "Create campaign" }).click();
  await expect(fromEmail).toHaveAttribute("aria-invalid", "true");
  await expect(fromEmail).toHaveAccessibleDescription("Enter a valid email address.");
  expect(server.created).toBeUndefined();

  await fromEmail.fill("team@ecx.com.ng");
  await expect(fromEmail).toHaveAttribute("aria-invalid", "false");
  await replyTo.fill("hello@ecx.com.ng");
  await page.getByRole("button", { name: "Create campaign" }).click();
  await expect(replyTo).toHaveAccessibleDescription("Enter a valid email address.");
  await expect(page.getByRole("alert").filter({ hasText: "Check the sender details above." })).toBeVisible();
  await expect(page.getByText("Request validation failed")).toHaveCount(0);

  await replyTo.fill("help@ecx.com.ng");
  await expect(replyTo).toHaveAttribute("aria-invalid", "false");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("shows a sender domain error under the from email", async ({ page, api }) => {
  serveTemplates(api, { createError: "domain" });
  await page.goto("/campaigns/new");
  await page.getByLabel("Campaign name").fill("Test");
  await audience(page).click();
  await page.getByRole("option", { name: "AI & Data" }).click();
  await page.getByText("Welcome email").click();
  await page.getByText("Use a different sender").click();
  await page.getByLabel("From email").fill("team@gmail.com");
  await page.getByRole("button", { name: "Create campaign" }).click();
  await expect(page.getByLabel("From email")).toHaveAccessibleDescription(/sender domain "gmail.com" is not allowed/);
});

test("a track lead only gets their own tracks", async ({ page, api }) => {
  api.user = users.TRACK_LEAD;
  serveTemplates(api);
  await page.goto("/campaigns/new");
  await expect(page.getByText("Welcome email")).toBeVisible();
  await expect(audience(page)).toContainText("AI & Data");

  await audience(page).click();
  await expect(page.getByRole("option", { name: /All of ECX/ })).toHaveCount(0);
  await expect(page.getByRole("option")).toHaveCount(1);
});

test.describe("on a phone", () => {
  test.use(phone);

  test("fits the screen with a preview open", async ({ page, api }) => {
    serveTemplates(api);
    await page.goto("/campaigns/new");
    await page.getByLabel("Campaign name").fill("Hackathon finalists");
    await audience(page).click();
    await page.getByRole("option", { name: "Product Design" }).click();
    await page.getByText("Event reminder").click();
    await expect(page.getByText("Reminder: Career fair is tomorrow")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
