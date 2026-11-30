/**
 * Database types the webhook receiver depends on.
 *
 * These were declared here so the receiver could build on `development` before
 * the campaign control plane landed. It has landed, so ports.ts and queries.ts
 * own them now and this file is a re-export: one declaration of Transaction,
 * one of RecipientStatus, no chance of the two drifting apart.
 *
 * `export type` only, so nothing from the control plane's runtime — adapters,
 * clocks, error classes — is pulled into the webhook path.
 */
export type { Database, Transaction } from "../campaigns/ports.js";
export type { RecipientStatus } from "../campaigns/queries.js";
