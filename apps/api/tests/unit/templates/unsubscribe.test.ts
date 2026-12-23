import { describe, expect, it } from "vitest";
import { createUnsubscribeUrlBuilder } from "../../../src/services/templates/unsubscribe.js";
import { verifyUnsubscribeToken } from "../../../src/lib/tokens.js";

// Real UUIDs: verifyUnsubscribeToken rejects ids that are not, since they are
// queried against uuid columns.
const CAMPAIGN = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const REC_A = "0b9a8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d";
const REC_B = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

describe("createUnsubscribeUrlBuilder", () => {
  it("points at the public /api/v1/unsubscribe endpoint with a token bound to campaign and recipient", () => {
    const build = createUnsubscribeUrlBuilder(CAMPAIGN, "https://api.ecx.test/");
    const url = new URL(build({ id: REC_A, email: "a@x.test" }));

    expect(`${url.origin}${url.pathname}`).toBe("https://api.ecx.test/api/v1/unsubscribe");
    expect(verifyUnsubscribeToken(url.searchParams.get("token")!)).toEqual({
      campaignId: CAMPAIGN,
      recipientId: REC_A,
    });
  });

  it("gives each recipient a different link", () => {
    const build = createUnsubscribeUrlBuilder(CAMPAIGN, "https://api.ecx.test");

    expect(build({ id: REC_A, email: "a@x.test" })).not.toBe(build({ id: REC_B, email: "b@x.test" }));
  });
});
