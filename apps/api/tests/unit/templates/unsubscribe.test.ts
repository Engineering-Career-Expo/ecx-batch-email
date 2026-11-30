import { describe, expect, it } from "vitest";
import { createUnsubscribeUrlBuilder } from "../../../src/services/templates/unsubscribe.js";
import { verifyUnsubscribeToken } from "../../../src/lib/tokens.js";

describe("createUnsubscribeUrlBuilder", () => {
  it("points at the public /api/v1/unsubscribe endpoint with a token bound to campaign and recipient", () => {
    const build = createUnsubscribeUrlBuilder("camp-1", "https://api.ecx.test/");
    const url = new URL(build({ id: "rec-9", email: "a@x.test" }));

    expect(`${url.origin}${url.pathname}`).toBe("https://api.ecx.test/api/v1/unsubscribe");
    expect(verifyUnsubscribeToken(url.searchParams.get("token")!)).toEqual({
      campaignId: "camp-1",
      recipientId: "rec-9",
    });
  });

  it("gives each recipient a different link", () => {
    const build = createUnsubscribeUrlBuilder("camp-1", "https://api.ecx.test");

    expect(build({ id: "a", email: "a@x.test" })).not.toBe(build({ id: "b", email: "b@x.test" }));
  });
});
