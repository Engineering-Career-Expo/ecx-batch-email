import { describe, expect, it } from "vitest";
import { MockBatchEmailSender } from "../../../src/services/email/mock-adapter.js";
import type { ResendBatchEmailItem } from "../../../src/services/email/types.js";

const item = (to: string, subject = "Hello"): ResendBatchEmailItem => ({
  from: "ECX 7.0 Team <noreply@ecx.com.ng>",
  to: [to],
  subject,
  html: "<p>Hello</p>",
  text: "Hello",
  headers: {},
  tags: [],
});

describe("MockBatchEmailSender", () => {
  it("returns one message ID per email, unique across keys", async () => {
    const mock = new MockBatchEmailSender();
    const a = await mock.sendBatch([item("a@x.com"), item("b@x.com")], "k1");
    const b = await mock.sendBatch([item("a@x.com"), item("b@x.com")], "k2");
    if (a.kind !== "sent" || b.kind !== "sent")
      throw new Error("expected sent");
    expect(a.messageIds).toHaveLength(2);
    expect(new Set([...a.messageIds, ...b.messageIds]).size).toBe(4);
  });

  it("replays the same IDs for the same key and payload", async () => {
    const mock = new MockBatchEmailSender();
    const first = await mock.sendBatch([item("a@x.com")], "k");
    const again = await mock.sendBatch([item("a@x.com")], "k");
    expect(again).toEqual(first);
  });

  it("answers 409 when a key is reused with a different payload", async () => {
    const mock = new MockBatchEmailSender();
    await mock.sendBatch([item("a@x.com", "Hello 2026")], "k");
    await expect(
      mock.sendBatch([item("a@x.com", "Hello 2027")], "k"),
    ).resolves.toMatchObject({
      kind: "needs-review",
      status: 409,
    });
  });

  it("rejects the whole batch when one address is bad", async () => {
    const mock = new MockBatchEmailSender();
    await expect(
      mock.sendBatch([item("a@x.com"), item("bad@reject.invalid")], "k"),
    ).resolves.toMatchObject({
      kind: "rejected",
      status: 422,
    });
    // Nothing was accepted, so the same key with a good payload goes through.
    await expect(mock.sendBatch([item("a@x.com")], "k")).resolves.toMatchObject(
      { kind: "sent" },
    );
  });

  it("returns scripted results first, then behaves normally", async () => {
    const mock = new MockBatchEmailSender({
      script: [{ kind: "rate-limited", retryAfterSeconds: 2 }],
    });
    mock.enqueue({ kind: "unavailable", status: 503, message: "down" });
    expect((await mock.sendBatch([item("a@x.com")], "k")).kind).toBe(
      "rate-limited",
    );
    expect((await mock.sendBatch([item("a@x.com")], "k")).kind).toBe(
      "unavailable",
    );
    expect((await mock.sendBatch([item("a@x.com")], "k")).kind).toBe("sent");
    expect(mock.calls).toHaveLength(3);
  });
});
