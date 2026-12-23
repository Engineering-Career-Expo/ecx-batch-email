import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as dotenv from 'dotenv';

dotenv.config();

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL environment variable is missing');
}

// max_pipeline: 1 sends one query at a time. Supabase's transaction pooler
// (Supavisor before 2.10, port 6543) never answers queries pipelined on one
// connection, so two overlapping requests would both hang. The limit does not
// apply inside db.transaction(): await each query there, never Promise.all.
const client = postgres(process.env.DATABASE_URL, { max: 1, max_pipeline: 1 });
export const db = drizzle(client);
