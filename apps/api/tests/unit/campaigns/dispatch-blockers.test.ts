import { describe, expect, it } from "vitest";
import { DISPATCH_CONFLICT, dispatchBlockers } from "../../../src/services/campaigns/dispatch.js";

describe("dispatchBlockers.missingRequiredVariables", () => {
  it("names the variable and the count when only one is missing", () => {
    expect(dispatchBlockers.missingRequiredVariables([{ name: "meet_url", missing: 42 }])).toEqual({
      code: DISPATCH_CONFLICT.MISSING_REQUIRED_VARIABLES,
      message: "42 recipients have no value for meet_url.",
      details: { variables: [{ name: "meet_url", missing: 42 }] },
    });
  });

  it("says 'recipient has' for a single recipient", () => {
    expect(dispatchBlockers.missingRequiredVariables([{ name: "accept_url", missing: 1 }]).message).toBe(
      "1 recipient has no value for accept_url."
    );
  });

  it("lists every variable with its count, in the order given", () => {
    const variables = [
      { name: "meet_url", missing: 42 },
      { name: "interview_at", missing: 3 },
    ];
    expect(dispatchBlockers.missingRequiredVariables(variables)).toEqual({
      code: "MISSING_REQUIRED_VARIABLES",
      message: "Some recipients are missing required values: meet_url (42), interview_at (3).",
      details: { variables },
    });
  });

  it("copies the variables into details, so the caller's array is not shared", () => {
    const variables = [{ name: "headline", missing: 2 }];
    const details = dispatchBlockers.missingRequiredVariables(variables).details as { variables: unknown[] };
    expect(details.variables).toEqual(variables);
    expect(details.variables).not.toBe(variables);
  });
});
