import { test as base, expect, type BrowserContext, type Page, type Request } from "@playwright/test";
import type { Track, User } from "../../src/types/api";
import { tracks, users } from "./data";

export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
  raw: Request;
}

export interface MockResponse {
  status?: number;
  body?: unknown;
}

type Responder = (request: MockRequest) => MockResponse | Promise<MockResponse>;

interface MockRoute {
  method: string;
  path: string | RegExp;
  respond: Responder;
}

export const ok = (body: unknown, status = 200): MockResponse => ({ status, body });

export const apiError = (status: number, code: string, message: string, details?: unknown): MockResponse => ({
  status,
  body: { error: { code, message, details }, requestId: "req-test" },
});

export class MockApi {
  readonly calls: string[] = [];
  user: User = users.ADMIN;
  tracks: Track[] = tracks;
  private routes: MockRoute[] = [];

  constructor() {
    this.on("GET", "/auth/me", () => ok({ user: this.user }));
    this.on("GET", "/tracks", () => ok({ items: this.tracks }));
    this.on("POST", "/auth/logout", () => ({ status: 204 }));
  }

  on(method: string, path: string | RegExp, respond: Responder): void {
    this.routes.unshift({ method, path, respond });
  }

  called(method: string, pathPrefix: string): string[] {
    return this.calls.filter((call) => call.startsWith(`${method} ${pathPrefix}`));
  }

  async attach(context: BrowserContext): Promise<void> {
    await context.route("**/api/v1/**", async (route) => {
      const raw = route.request();
      const url = new URL(raw.url());
      const path = url.pathname.replace(/^\/api\/v1/, "");
      const method = raw.method();
      this.calls.push(`${method} ${path}${url.search}`);

      const match = this.routes.find(
        (candidate) =>
          candidate.method === method &&
          (typeof candidate.path === "string" ? candidate.path === path : candidate.path.test(path)),
      );
      const response = match
        ? await match.respond({
            method,
            path,
            query: url.searchParams,
            body: parseBody(raw),
            headers: raw.headers(),
            raw,
          })
        : apiError(404, "NOT_FOUND", `Not mocked: ${method} ${path}`);

      if (response.status === 204 || response.body === undefined)
        return route.fulfill({ status: response.status ?? 204 });
      return route.fulfill({ status: response.status ?? 200, json: response.body });
    });
  }
}

function parseBody(request: Request): unknown {
  try {
    return request.postDataJSON();
  } catch {
    return undefined;
  }
}

function seedSession() {
  if (sessionStorage.getItem("e2e.seeded")) return;
  sessionStorage.setItem("e2e.seeded", "1");
  localStorage.setItem("ecx.accessToken", "test-token");
  localStorage.setItem("ecx.expiresAt", new Date(Date.now() + 60 * 60 * 1000).toISOString());
}

export const test = base.extend<{ api: MockApi; signedIn: boolean }>({
  signedIn: [true, { option: true }],
  api: async ({ context, signedIn }, use) => {
    const api = new MockApi();
    await api.attach(context);
    if (signedIn) await context.addInitScript(seedSession);
    await use(api);
  },
});

export { expect };

export const phone = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
};

export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}
