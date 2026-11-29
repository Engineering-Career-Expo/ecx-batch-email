import type { db } from "../../db/index.js";
import type { recipientStatusEnum } from "../../db/schema.js";

/**
 * Database types the webhook receiver depends on.
 *
 * Defined here so the receiver builds on `development` without the campaign
 * control plane. services/campaigns/ports.ts and queries.ts declare the same
 * types; once that work merges, re-export from there and delete this file.
 */

export type Database = typeof db;

/** The handle inside db.transaction(). Same query API as Database. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export type RecipientStatus = (typeof recipientStatusEnum.enumValues)[number];
