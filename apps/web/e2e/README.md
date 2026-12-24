# Browser tests

These tests run the real app in Chromium against a mocked API, so you don't need the API, a database or any keys.

## Run them

```bash
npx playwright install chromium   # first time only
npm run test:e2e                  # from apps/web
```

Playwright starts Vite on port 5174 by itself. To watch a test run, add `--ui` or `--headed`:

```bash
npx playwright test e2e/auth.spec.ts --headed
```

## Writing a test

Import `test` and `expect` from `support/mock-api`. Every test gets an `api` that answers `/api/v1/*`:

- You're signed in as an admin by default. Set `api.user` to change the role, or use `test.use({ signedIn: false })` to start logged out.
- `/auth/me` and `/tracks` are mocked for you. Add the rest with `api.on(method, path, respond)`. A newer `api.on` for the same route wins.
- Anything not mocked returns a 404, so a missing mock fails loudly.
- `api.calls` lists every request as `"GET /campaigns?status=DRAFT"`, for checking what the page sent.
- Use `test.use(phone)` and `expectNoHorizontalOverflow(page)` for phone layouts.

Sample data lives in `support/data.ts` and is typed against `src/types/api.ts`, so a change to the API types shows up here too.
