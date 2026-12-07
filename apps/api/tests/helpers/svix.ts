import { Webhook } from "svix";
import { env } from "../../src/config/env.js";

const signer = new Webhook(env.RESEND_WEBHOOK_SECRET);

export interface SvixSignOptions {
  id?: string;
  at?: Date;
  /** Sign with a different secret, to simulate a forgery. */
  secret?: string;
}

/** Headers exactly as Svix sends them for `payload` (the raw body string). */
export function svixHeaders(payload: string, opts: SvixSignOptions = {}): Record<string, string> {
  const id = opts.id ?? "msg_2abc";
  const at = opts.at ?? new Date();
  const wh = opts.secret ? new Webhook(opts.secret) : signer;

  return {
    "svix-id": id,
    "svix-timestamp": Math.floor(at.getTime() / 1000).toString(),
    "svix-signature": wh.sign(id, at, payload),
  };
}
