import { describe, expect, it } from "vitest";
import { recipientStatusEnum } from "../../../src/db/schema.js";
import type { RecipientStatus } from "../../../src/services/campaigns/queries.js";
import {
  bounceTypeFor,
  suppressionFor,
  transitionFor,
  TRANSITIONS,
} from "../../../src/services/webhooks/state-machine.js";

const ALL = recipientStatusEnum.enumValues;

/**
 * The full transition matrix, written out by hand rather than derived from the
 * code under test. Each row lists the statuses an event may move a recipient
 * FROM; every other status must be left alone.
 */
const EXPECTED_FROM: Record<keyof typeof TRANSITIONS, RecipientStatus[]> = {
  "email.sent": ["PENDING", "CANCELLED", "SUPPRESSED"],
  "email.delivered": ["PENDING", "CANCELLED", "SUPPRESSED", "FAILED", "SENT"],
  "email.bounced": ["PENDING", "CANCELLED", "SUPPRESSED", "FAILED", "SENT", "DELIVERED"],
  "email.suppressed": ["PENDING", "CANCELLED", "SUPPRESSED", "FAILED", "SENT", "DELIVERED"],
  "email.complained": ["PENDING", "CANCELLED", "SUPPRESSED", "FAILED", "SENT", "DELIVERED"],
  "email.failed": ["PENDING", "SENT"],
};

describe("transition rules", () => {
  it("covers exactly the event types the matrix specifies", () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual(Object.keys(EXPECTED_FROM).sort());
  });

  for (const [type, allowed] of Object.entries(EXPECTED_FROM)) {
    for (const from of ALL) {
      const expected = allowed.includes(from);
      it(`${type}: ${from} ${expected ? "moves" : "stays"}`, () => {
        expect(transitionFor(type)!.from.includes(from)).toBe(expected);
      });
    }
  }

  it("never moves a terminal recipient", () => {
    for (const rule of Object.values(TRANSITIONS)) {
      expect(rule.from).not.toContain("BOUNCED");
      expect(rule.from).not.toContain("COMPLAINED");
    }
  });

  it("never lists a rule's own target as a source, so a repeat cannot re-stamp it", () => {
    for (const rule of Object.values(TRANSITIONS)) {
      expect(rule.from).not.toContain(rule.to);
    }
  });

  it("returns null for event types it does not act on", () => {
    for (const type of ["email.opened", "email.clicked", "email.delivery_delayed", "domain.created", "", "toString"]) {
      expect(transitionFor(type)).toBeNull();
    }
  });
});

describe("suppressionFor", () => {
  const bounce = (type: string | null, subType: string | null = "General") => ({
    type: "email.bounced",
    bounce: { type, subType },
  });

  it("suppresses a Permanent bounce as HARD_BOUNCE, keeping the subtype", () => {
    expect(suppressionFor(bounce("Permanent", "Suppressed"))).toEqual({ reason: "HARD_BOUNCE", subtype: "Suppressed" });
  });

  it("matches the bounce type case-insensitively", () => {
    expect(suppressionFor(bounce("permanent"))?.reason).toBe("HARD_BOUNCE");
  });

  it("does not suppress Transient, Undetermined or unclassified bounces", () => {
    expect(suppressionFor(bounce("Transient"))).toBeNull();
    expect(suppressionFor(bounce("Undetermined"))).toBeNull();
    expect(suppressionFor(bounce(null))).toBeNull();
    expect(suppressionFor({ type: "email.bounced", bounce: null })).toBeNull();
  });

  it("suppresses every complaint", () => {
    expect(suppressionFor({ type: "email.complained", bounce: null })).toEqual({ reason: "COMPLAINT", subtype: null });
  });

  it("treats Resend's own suppression as a hard bounce", () => {
    expect(suppressionFor({ type: "email.suppressed", bounce: null })).toEqual({
      reason: "HARD_BOUNCE",
      subtype: "Suppressed",
    });
  });

  it("does not suppress on delivery, sending or failure", () => {
    for (const type of ["email.sent", "email.delivered", "email.failed", "email.opened"]) {
      expect(suppressionFor({ type, bounce: null })).toBeNull();
    }
  });
});

describe("bounceTypeFor", () => {
  it("records the provider's bounce type, or Suppressed", () => {
    expect(bounceTypeFor({ type: "email.bounced", bounce: { type: "Transient", subType: null } })).toBe("Transient");
    expect(bounceTypeFor({ type: "email.suppressed", bounce: null })).toBe("Suppressed");
    expect(bounceTypeFor({ type: "email.delivered", bounce: null })).toBeNull();
  });
});
