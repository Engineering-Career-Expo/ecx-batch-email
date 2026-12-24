import { describe, expect, it, vi } from "vitest";
import {
  providerStatusOf,
  resendTestEmailSender,
  type ResendEmailsApi,
} from "../../../src/services/campaigns/adapters/resend.js";
import { TestEmailProviderError, type OutgoingTestEmail } from "../../../src/services/campaigns/ports.js";

const email: OutgoingTestEmail = {
  from: "ECX 7.0 Team <noreply@ecx.com.ng>",
  to: "chair@ecx.com.ng",
  subject: "[TEST] Hello",
  html: "<p>Hello</p>",
  text: "Hello",
  headers: { "List-Unsubscribe": "<https://x/u>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  tags: [{ name: "test", value: "true" }],
  idempotencyKey: "ecx/c/test-r",
};

const sender = (send: ResendEmailsApi["send"], timeoutMs?: number) => resendTestEmailSender({ send }, timeoutMs);

async function failure(promise: Promise<unknown>): Promise<TestEmailProviderError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(TestEmailProviderError);
  return err as TestEmailProviderError;
}

describe("resendTestEmailSender", () => {
  it("sends the email with its idempotency key and returns the message ID", async () => {
    const send = vi.fn(async () => ({ data: { id: "re_123" }, error: null }));

    await expect(sender(send).send(email)).resolves.toEqual({ messageId: "re_123" });
    expect(send).toHaveBeenCalledWith(
      {
        from: email.from,
        to: email.to,
        subject: email.subject,
        html: email.html,
        text: email.text,
        headers: email.headers,
        tags: email.tags,
      },
      { idempotencyKey: "ecx/c/test-r" }
    );
  });

  it("passes the reply-to on when the email has one", async () => {
    const send = vi.fn(async () => ({ data: { id: "re_123" }, error: null }));

    await sender(send).send({ ...email, replyTo: "desk@ecx.com.ng" });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ replyTo: "desk@ecx.com.ng" }), expect.anything());
  });

  it("surfaces an API rejection with its status and message", async () => {
    const send = vi.fn(async () => ({
      data: null,
      error: { statusCode: 422, name: "validation_error", message: "Invalid `to` field" },
    }));

    const err = await failure(sender(send).send(email));
    expect(err.providerStatus).toBe(422);
    expect(err.message).toBe("Invalid `to` field");
    expect(err.isRejection).toBe(true);
  });

  it("treats a rate limit as unavailability, not a rejection", async () => {
    const send = vi.fn(async () => ({ data: null, error: { name: "rate_limit_exceeded", message: "Too many" } }));
    const err = await failure(sender(send).send(email));
    expect(err.providerStatus).toBe(429);
    expect(err.isRejection).toBe(false);
  });

  // The SDK reports a network failure as a resolved application_error.
  it("treats the SDK's network failure as unavailability", async () => {
    const send = vi.fn(async () => ({
      data: null,
      error: { name: "application_error", message: "Unable to fetch data. The request could not be resolved." },
    }));
    const err = await failure(sender(send).send(email));
    expect(err.providerStatus).toBe(500);
    expect(err.isRejection).toBe(false);
  });

  it("wraps a thrown SDK error", async () => {
    const send = vi.fn(async () => Promise.reject(new TypeError("fetch failed")));
    const err = await failure(sender(send).send(email));
    expect(err.providerStatus).toBeNull();
    expect(err.cause).toBeInstanceOf(TypeError);
  });

  it("times out a request that never settles", async () => {
    const send = vi.fn(() => new Promise<never>(() => undefined));
    const err = await failure(sender(send, 20).send(email));
    expect(err.providerStatus).toBeNull();
    expect(err.message).toMatch(/within 20ms/);
  });

  it("refuses a success response that carries no message ID", async () => {
    const send = vi.fn(async () => ({ data: { id: "" }, error: null }));
    await failure(sender(send).send(email));
  });

  it("does not hand the caller's header and tag objects to the SDK", async () => {
    const send = vi.fn(async () => ({ data: { id: "re_1" }, error: null }));
    await sender(send).send(email);
    const [payload] = send.mock.calls[0] as unknown as [{ headers: object; tags: object[] }];
    expect(payload.headers).not.toBe(email.headers);
    expect(payload.tags[0]).not.toBe(email.tags[0]);
  });
});

describe("providerStatusOf", () => {
  it("prefers the body's statusCode over the name", () => {
    expect(providerStatusOf({ statusCode: 403, name: "rate_limit_exceeded" })).toBe(403);
  });

  it("ignores a statusCode that is not an HTTP error status", () => {
    expect(providerStatusOf({ statusCode: 200 })).toBeNull();
    expect(providerStatusOf({ statusCode: "422" })).toBeNull();
    expect(providerStatusOf({ statusCode: 422.5 })).toBeNull();
  });

  it("does not resolve inherited property names", () => {
    expect(providerStatusOf({ name: "toString" })).toBeNull();
  });

  it("returns null for unknown shapes", () => {
    expect(providerStatusOf(null)).toBeNull();
    expect(providerStatusOf("boom")).toBeNull();
    expect(providerStatusOf({ name: "something_new" })).toBeNull();
  });
});
