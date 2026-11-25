import { describe, expect, it } from "vitest";
import {
  controlConfig,
  emailDomain,
  isSenderDomainAllowed,
  parseControlConfig,
} from "../../../src/services/campaigns/control-config.js";
import { TestEmailProviderError } from "../../../src/services/campaigns/ports.js";

describe("parseControlConfig: DNS_RELEASE_GATE_PASSED", () => {
  // z.coerce.boolean() would read the string "false" as true and silently open
  // the release gate. This is the regression the enum parse exists to stop.
  it('reads "false" as false', () => {
    expect(parseControlConfig({ DNS_RELEASE_GATE_PASSED: "false" }, "test").dnsReleaseGatePassed).toBe(false);
  });

  it('reads "true" as true, tolerating case and padding', () => {
    expect(parseControlConfig({ DNS_RELEASE_GATE_PASSED: "true" }, "test").dnsReleaseGatePassed).toBe(true);
    expect(parseControlConfig({ DNS_RELEASE_GATE_PASSED: " TRUE " }, "test").dnsReleaseGatePassed).toBe(true);
  });

  it("defaults to closed when unset or blank", () => {
    expect(parseControlConfig({}, "test").dnsReleaseGatePassed).toBe(false);
    expect(parseControlConfig({ DNS_RELEASE_GATE_PASSED: "" }, "test").dnsReleaseGatePassed).toBe(false);
  });

  it("rejects anything other than true/false instead of guessing", () => {
    for (const value of ["yes", "1", "0", "on"]) {
      expect(() => parseControlConfig({ DNS_RELEASE_GATE_PASSED: value }, "test")).toThrow(/DNS_RELEASE_GATE_PASSED/);
    }
  });

  it("enforces the gate only in production", () => {
    expect(parseControlConfig({}, "development").enforceReleaseGate).toBe(false);
    expect(parseControlConfig({}, "test").enforceReleaseGate).toBe(false);
    expect(parseControlConfig({ ALLOWED_SENDER_DOMAINS: "ecx.com.ng" }, "production").enforceReleaseGate).toBe(true);
  });
});

describe("parseControlConfig: ALLOWED_SENDER_DOMAINS", () => {
  it("splits, trims, lower-cases, drops empties and de-duplicates", () => {
    const config = parseControlConfig({ ALLOWED_SENDER_DOMAINS: " ECX.com.ng, ,mail.Example.org,ecx.com.ng " }, "test");
    expect(config.allowedSenderDomains).toEqual(["ecx.com.ng", "mail.example.org"]);
  });

  it("is empty (check off) when unset outside production", () => {
    expect(parseControlConfig({}, "development").allowedSenderDomains).toEqual([]);
  });

  it("is required in production", () => {
    expect(() => parseControlConfig({}, "production")).toThrow(/ALLOWED_SENDER_DOMAINS: required in production/);
    expect(() => parseControlConfig({ ALLOWED_SENDER_DOMAINS: " , " }, "production")).toThrow(/required in production/);
  });

  it("rejects entries that are not bare domain names", () => {
    for (const bad of ["noreply@ecx.com.ng", "https://ecx.com.ng", "ecx", "-ecx.com", "ecx..com", "ecx .com"]) {
      expect(() => parseControlConfig({ ALLOWED_SENDER_DOMAINS: bad }, "test"), bad).toThrow(/not a domain name/);
    }
  });

  it("returns an immutable list", () => {
    const { allowedSenderDomains } = parseControlConfig({ ALLOWED_SENDER_DOMAINS: "ecx.com.ng" }, "test");
    expect(Object.isFrozen(allowedSenderDomains)).toBe(true);
  });
});

describe("isSenderDomainAllowed", () => {
  const allowed = ["ecx.com.ng"];

  it("matches the domain exactly and case-insensitively", () => {
    expect(isSenderDomainAllowed("noreply@ecx.com.ng", allowed)).toBe(true);
    expect(isSenderDomainAllowed("NoReply@ECX.com.NG", allowed)).toBe(true);
  });

  // DNS authentication is per domain: a verified parent says nothing about a
  // subdomain, and a suffix match would accept look-alikes.
  it("does not accept subdomains or look-alike suffixes", () => {
    expect(isSenderDomainAllowed("noreply@mail.ecx.com.ng", allowed)).toBe(false);
    expect(isSenderDomainAllowed("noreply@notecx.com.ng", allowed)).toBe(false);
  });

  it("uses the last @, so a quoted local part cannot smuggle a domain", () => {
    expect(isSenderDomainAllowed('"a@ecx.com.ng"@evil.example', allowed)).toBe(false);
    expect(emailDomain('"a@evil.example"@ecx.com.ng')).toBe("ecx.com.ng");
  });

  it("rejects an address with no domain", () => {
    expect(isSenderDomainAllowed("noreply", allowed)).toBe(false);
  });

  it("passes everything when no list is configured", () => {
    expect(isSenderDomainAllowed("noreply@anything.example", [])).toBe(true);
  });
});

describe("controlConfig (module instance)", () => {
  it("loads from the test environment without throwing", () => {
    expect(controlConfig.enforceReleaseGate).toBe(false);
  });
});

describe("TestEmailProviderError.isRejection", () => {
  it("treats 4xx other than 429 as a rejection of the request", () => {
    expect(new TestEmailProviderError("bad from", 422).isRejection).toBe(true);
    expect(new TestEmailProviderError("forbidden", 403).isRejection).toBe(true);
  });

  it("treats 429, 5xx and network failures as unavailability", () => {
    expect(new TestEmailProviderError("slow down", 429).isRejection).toBe(false);
    expect(new TestEmailProviderError("down", 503).isRejection).toBe(false);
    expect(new TestEmailProviderError("ECONNRESET", null).isRejection).toBe(false);
  });
});
