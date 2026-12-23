import { Resend } from "resend";
import { env } from "../../../config/env.js";
import { TestEmailProviderError, type OutgoingTestEmail, type TestEmailSender } from "../ports.js";

/**
 * Default TestEmailSender over the Resend SDK, used until the email module
 * (services/email) exists on `development`. Sends exactly one message.
 */

/** Upper bound on one send. The SDK sets no timeout, and a hung fetch would hold the request open. */
export const TEST_SEND_TIMEOUT_MS = 15_000;

/** Statuses for the SDK's documented error names, for bodies that omit statusCode. */
const STATUS_BY_ERROR_NAME: Readonly<Record<string, number>> = {
  missing_required_field: 422,
  invalid_idempotency_key: 400,
  invalid_idempotent_request: 409,
  concurrent_idempotent_requests: 409,
  invalid_access: 422,
  invalid_parameter: 422,
  invalid_region: 422,
  rate_limit_exceeded: 429,
  missing_api_key: 401,
  invalid_api_Key: 403,
  invalid_from_address: 403,
  validation_error: 403,
  not_found: 404,
  method_not_allowed: 405,
  application_error: 500,
  internal_server_error: 500,
};

/** The slice of the SDK this adapter calls; tests substitute a fake. */
export interface ResendEmailsApi {
  send(
    payload: {
      from: string;
      replyTo?: string;
      to: string;
      subject: string;
      html: string;
      text: string;
      headers: Record<string, string>;
      tags: Array<{ name: string; value: string }>;
    },
    options: { idempotencyKey: string }
  ): Promise<{ data: { id: string } | null; error: unknown }>;
}

/**
 * The SDK never throws for an HTTP error: it resolves { data: null, error }
 * where `error` is the parsed API body ({ statusCode, name, message }). A
 * network failure is reported as name "application_error" with no statusCode,
 * which maps to 500: unavailable, not a rejection.
 */
export function providerStatusOf(error: unknown): number | null {
  if (error && typeof error === "object") {
    const { statusCode, name } = error as { statusCode?: unknown; name?: unknown };
    if (typeof statusCode === "number" && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) {
      return statusCode;
    }
    if (typeof name === "string" && Object.hasOwn(STATUS_BY_ERROR_NAME, name)) {
      return STATUS_BY_ERROR_NAME[name]!;
    }
  }
  return null;
}

function providerMessageOf(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.trim() !== "" ? message : "Email provider returned an error";
}

export function resendTestEmailSender(
  emails: ResendEmailsApi = new Resend(env.RESEND_API_KEY).emails,
  timeoutMs: number = TEST_SEND_TIMEOUT_MS
): TestEmailSender {
  return {
    async send(email: OutgoingTestEmail) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new TestEmailProviderError(`Email provider did not respond within ${timeoutMs}ms`, null)),
          timeoutMs
        );
      });

      let response: Awaited<ReturnType<ResendEmailsApi["send"]>>;
      try {
        response = await Promise.race([
          emails.send(
            {
              from: email.from,
              ...(email.replyTo ? { replyTo: email.replyTo } : {}),
              to: email.to,
              subject: email.subject,
              html: email.html,
              text: email.text,
              headers: { ...email.headers },
              tags: email.tags.map((tag) => ({ ...tag })),
            },
            { idempotencyKey: email.idempotencyKey }
          ),
          timeout,
        ]);
      } catch (err) {
        if (err instanceof TestEmailProviderError) throw err;
        throw new TestEmailProviderError("Email provider request failed", null, { cause: err });
      } finally {
        clearTimeout(timer);
      }

      if (response.error) {
        throw new TestEmailProviderError(providerMessageOf(response.error), providerStatusOf(response.error), {
          cause: response.error,
        });
      }

      const messageId = response.data?.id;
      if (typeof messageId !== "string" || messageId.length === 0) {
        throw new TestEmailProviderError("Email provider accepted the request but returned no message ID", null);
      }
      return { messageId };
    },
  };
}
