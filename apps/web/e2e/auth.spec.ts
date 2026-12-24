import type { Page } from "@playwright/test";
import { users } from "./support/data";
import {
  apiError,
  expect,
  expectNoHorizontalOverflow,
  ok,
  phone,
  test,
  type MockApi,
} from "./support/mock-api";

test.use({ signedIn: false });

const user = { ...users.ADMIN, role: "CHAIRPERSON" as const };

function authServer(api: MockApi) {
  const server = {
    tokens: new Set<string>(),
    login: "ok" as "ok" | "limited" | "invalid-body",
    me: "ok" as "ok" | "down",
    logins: 0,
    logouts: 0,
  };
  api.user = user;
  api.on("POST", "/auth/login", ({ body }) => {
    server.logins += 1;
    if (server.login === "limited") return apiError(429, "RATE_LIMITED", "Too many attempts");
    if (server.login === "invalid-body") return apiError(400, "VALIDATION_FAILED", "Invalid request");
    if ((body as { password: string }).password !== "right-password")
      return apiError(401, "INVALID_CREDENTIALS", "Invalid email or password");
    const accessToken = `token-${server.logins}`;
    server.tokens.add(accessToken);
    return ok({
      accessToken,
      tokenType: "Bearer",
      expiresIn: 28800,
      expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString(),
      user,
    });
  });
  api.on("GET", "/auth/me", ({ headers }) => {
    if (server.me === "down") return apiError(503, "UNAVAILABLE", "Service unavailable");
    const token = (headers.authorization ?? "").replace("Bearer ", "");
    if (!server.tokens.has(token)) return apiError(401, "UNAUTHORIZED", "Session ended");
    return ok({ user });
  });
  api.on("POST", "/auth/logout", () => {
    server.logouts += 1;
    server.tokens.clear();
    return { status: 204 };
  });
  return server;
}

async function storeSession(page: Page, token: string, expiresInMs = 60 * 60 * 1000) {
  await page.evaluate(
    ({ token, expiresAt }) => {
      localStorage.setItem("ecx.accessToken", token);
      localStorage.setItem("ecx.expiresAt", expiresAt);
    },
    { token, expiresAt: new Date(Date.now() + expiresInMs).toISOString() },
  );
}

const storedToken = (page: Page) => page.evaluate(() => localStorage.getItem("ecx.accessToken"));

async function logIn(page: Page, email = "ada@ecx.test", password = "right-password") {
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Log in" }).click();
}

test("sends visitors without a session to the login page", async ({ page, api }) => {
  authServer(api);
  await page.goto("/campaigns");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Log in to Batch Email" })).toBeVisible();
});

test("explains a wrong password and a rate limit, then logs in", async ({ page, api }) => {
  const server = authServer(api);
  await page.goto("/login");

  await logIn(page, "ada@ecx.test", "wrong");
  await expect(page.getByRole("alert")).toContainText("Invalid email or password");
  await expect(page).toHaveURL(/\/login$/);

  server.login = "limited";
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("alert")).toContainText("Too many attempts. Try again in a few minutes.");

  server.login = "ok";
  await logIn(page);
  await expect(page).toHaveURL(/\/campaigns$/);
  await expect(page.getByText("Ada Okafor")).toBeVisible();
  await expect(page.getByText("Chairperson")).toBeVisible();
});

test("keeps the session on reload and skips the login page", async ({ page, api }) => {
  authServer(api);
  await page.goto("/login");
  await logIn(page);
  await expect(page.getByText("Ada Okafor")).toBeVisible();

  await page.reload();
  await expect(page.getByText("Ada Okafor")).toBeVisible();
  await expect(page).toHaveURL(/\/campaigns$/);

  await page.goto("/login");
  await expect(page).toHaveURL(/\/campaigns$/);
});

test("logs out from the account menu and the old token stops working", async ({ page, api }) => {
  const server = authServer(api);
  await page.goto("/login");
  await logIn(page);
  const token = await storedToken(page);

  await page.getByRole("button", { name: /Ada Okafor/ }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(server.logouts).toBe(1);
  expect(await storedToken(page)).toBeNull();

  await storeSession(page, token!);
  await page.goto("/campaigns");
  await expect(page).toHaveURL(/\/login$/);
  await expect.poll(() => storedToken(page)).toBeNull();
});

test("logs out when the session expires", async ({ page, api }) => {
  const server = authServer(api);
  server.tokens.add("short");
  await page.goto("/login");
  await storeSession(page, "short", 5000);
  await page.goto("/campaigns");
  await expect(page.getByText("Ada Okafor")).toBeVisible();
  await expect(page).toHaveURL(/\/login$/, { timeout: 10000 });
});

test("stays logged in and offers a retry when the server is down", async ({ page, api }) => {
  const server = authServer(api);
  server.tokens.add("kept");
  server.me = "down";
  await page.goto("/login");
  await storeSession(page, "kept");
  await page.goto("/campaigns");

  await expect(page.getByText("We couldn't reach Batch Email")).toBeVisible({ timeout: 10000 });
  await expect(page).toHaveURL(/\/campaigns$/);
  expect(await storedToken(page)).toBe("kept");

  server.me = "ok";
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Ada Okafor")).toBeVisible();
});

test("offers a retry when the network fails, and log in again clears the session", async ({
  page,
  context,
  api,
}) => {
  const server = authServer(api);
  server.tokens.add("kept");
  await page.goto("/login");
  await storeSession(page, "kept");
  await context.route("**/api/v1/auth/me", (route) => route.abort("connectionrefused"));
  await page.goto("/campaigns");

  await expect(page.getByText("We couldn't reach Batch Email")).toBeVisible({ timeout: 10000 });
  expect(await storedToken(page)).toBe("kept");

  await page.getByRole("button", { name: "Log in again" }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(await storedToken(page)).toBeNull();
});

test("a 401 from the session check logs out", async ({ page, api }) => {
  authServer(api);
  await page.goto("/login");
  await storeSession(page, "revoked");
  await page.goto("/campaigns");
  await expect(page).toHaveURL(/\/login$/);
  await expect.poll(() => storedToken(page)).toBeNull();
});

test("checks the email before calling the API and links the error to the fields", async ({
  page,
  api,
}) => {
  const server = authServer(api);
  await page.goto("/login");
  await logIn(page, "ada", "pw");

  const alert = page.getByRole("alert");
  await expect(alert).toHaveText("Enter a valid email address.");
  expect(server.logins).toBe(0);
  const email = page.getByLabel("Email address");
  await expect(email).toHaveAttribute("aria-invalid", "true");
  await expect(email).toHaveAttribute("aria-describedby", "login-error");
  await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute(
    "aria-describedby",
    "login-error",
  );

  await email.fill("ada@ecx");
  await expect(alert).toHaveCount(0);
});

test("explains a 400 from the API", async ({ page, api }) => {
  const server = authServer(api);
  server.login = "invalid-body";
  await page.goto("/login");
  await logIn(page);
  await expect(page.getByRole("alert")).toContainText("Check your email address and password");
});

test("returns to the full address after logging in", async ({ page, api }) => {
  authServer(api);
  await page.goto("/campaigns?status=DRAFT#top");
  await expect(page).toHaveURL(/\/login$/);
  await logIn(page);
  await expect(page).toHaveURL(/\/campaigns\?status=DRAFT#top$/);
});

test("logging out in one tab logs out the others", async ({ page, context, api }) => {
  authServer(api);
  await page.goto("/login");
  await logIn(page);
  await expect(page.getByText("Ada Okafor")).toBeVisible();

  const other = await context.newPage();
  await other.goto("/suppression");
  await expect(other.getByText("Ada Okafor")).toBeVisible();

  await page.getByRole("button", { name: /Ada Okafor/ }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(other).toHaveURL(/\/login$/);
});

test.describe("on a phone", () => {
  test.use(phone);

  test("fits the screen and log out is reachable", async ({ page, api }) => {
    authServer(api);
    await page.goto("/login");
    await logIn(page);
    await expect(page.getByText("Ada Okafor")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: /Ada Okafor/ }).click();
    await expect(page.getByRole("menuitem", { name: "Log out" })).toBeVisible();
  });

  test("the retry screen fits the screen", async ({ page, api }) => {
    const server = authServer(api);
    server.tokens.add("kept");
    server.me = "down";
    await page.goto("/login");
    await storeSession(page, "kept");
    await page.goto("/campaigns");
    await expect(page.getByText("We couldn't reach Batch Email")).toBeVisible({ timeout: 10000 });
    await expectNoHorizontalOverflow(page);
  });
});
