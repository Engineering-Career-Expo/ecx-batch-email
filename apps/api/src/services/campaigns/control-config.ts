import { z } from "zod";
import { env, type Env } from "../../config/env.js";

/**
 * Configuration owned by the campaign control plane (PRD v2 s6.3 release gate).
 *
 * Parsed and validated once, at import, from the same process environment
 * config/env.ts has already loaded. A bad value fails the process at boot, the
 * same way env.ts does, rather than surfacing on the first dispatch.
 */

/** One DNS hostname: labels of 1-63 [a-z0-9-], not starting or ending with "-". */
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * How long a successful test send keeps dispatch unlocked. When it lapses,
 * dispatch refuses with TEST_SEND_REQUIRED and the user simply sends another
 * test, so expiry can only ever block a dispatch, never wrongly allow one.
 */
export const TEST_SEND_VALIDITY_SECONDS = 7 * 24 * 60 * 60;

const domainList = z
  .string()
  .default("")
  .transform((raw, ctx) => {
    const domains = [
      ...new Set(
        raw
          .split(",")
          .map((entry) => entry.trim().toLowerCase())
          .filter(Boolean)
      ),
    ];
    for (const domain of domains) {
      if (!HOSTNAME.test(domain)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `"${domain}" is not a domain name (expected e.g. "ecx.com.ng", without "@" or a scheme)`,
        });
      }
    }
    return domains;
  });

const rawSchema = z.object({
  /**
   * Comma-separated sender domains dispatch may send from. When non-empty,
   * dispatch refuses unless DEFAULT_SENDER_EMAIL's domain is listed exactly.
   * Required in production.
   */
  ALLOWED_SENDER_DOMAINS: domainList,

  /**
   * "true" only once SPF/DKIM/DMARC are verified for the sender domain.
   * Production dispatch refuses while it is false. Parsed as an enum, not
   * z.coerce.boolean(), which turns the string "false" into true.
   */
  DNS_RELEASE_GATE_PASSED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});

export interface ControlConfig {
  /** Lower-cased, de-duplicated. Empty means the domain check is off. */
  allowedSenderDomains: readonly string[];
  dnsReleaseGatePassed: boolean;
  /** Production enforces the DNS release gate; other environments do not. */
  enforceReleaseGate: boolean;
}

/**
 * Pure: takes the raw environment so it can be tested without touching
 * process.env. Blank values count as unset, matching env.ts, because dotenv
 * turns a bare `FOO=` into "" rather than leaving it undefined.
 */
export function parseControlConfig(
  raw: Record<string, string | undefined>,
  nodeEnv: Env["NODE_ENV"]
): ControlConfig {
  const blankToUndefined = (value: string | undefined) => (value?.trim() === "" ? undefined : value);

  const parsed = rawSchema.safeParse({
    ALLOWED_SENDER_DOMAINS: blankToUndefined(raw.ALLOWED_SENDER_DOMAINS),
    DNS_RELEASE_GATE_PASSED: blankToUndefined(raw.DNS_RELEASE_GATE_PASSED)?.trim().toLowerCase(),
  });

  const issues = parsed.success ? [] : parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);

  const isProduction = nodeEnv === "production";
  if (parsed.success && isProduction && parsed.data.ALLOWED_SENDER_DOMAINS.length === 0) {
    issues.push("  - ALLOWED_SENDER_DOMAINS: required in production (comma-separated sender domains)");
  }

  if (!parsed.success || issues.length > 0) {
    throw new Error(`Invalid campaign control configuration:\n${issues.join("\n")}`);
  }

  return {
    allowedSenderDomains: Object.freeze(parsed.data.ALLOWED_SENDER_DOMAINS),
    dnsReleaseGatePassed: parsed.data.DNS_RELEASE_GATE_PASSED,
    enforceReleaseGate: isProduction,
  };
}

/**
 * The domain part of an address, lower-cased. Splits on the LAST "@", since a
 * quoted local part may itself contain one.
 */
export function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).trim().toLowerCase();
}

/**
 * Exact match only. SPF/DKIM are verified per domain, so a verified
 * "ecx.com.ng" says nothing about "mail.ecx.com.ng". An empty allow-list means
 * the check is not configured and passes (production can never be empty).
 */
export function isSenderDomainAllowed(senderEmail: string, allowedDomains: readonly string[]): boolean {
  if (allowedDomains.length === 0) return true;
  const domain = emailDomain(senderEmail);
  return domain !== "" && allowedDomains.includes(domain);
}

export const controlConfig: ControlConfig = parseControlConfig(process.env, env.NODE_ENV);
