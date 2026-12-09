/**
 * Creates a dashboard user. The bootstrap path for the first ADMIN and for each
 * cycle's team: the API has no user-management endpoints.
 *
 *   npm --prefix apps/api run user:create -- --email ada@ecx.com.ng --name "Ada Admin" --role ADMIN
 *   npm --prefix apps/api run user:create -- --email lee@ecx.com.ng --name "Lee Lead" --role TRACK_LEAD --tracks <uuid>,<uuid>
 *
 * The password is read from a hidden prompt, or from stdin when piped
 * (`... < password.txt`). It is never accepted as an argument: argv is visible
 * to other processes and is saved in shell history.
 *
 * Uses the DATABASE_URL in apps/api/.env, like the app itself.
 */
import { parseArgs } from "node:util";
import { inArray } from "drizzle-orm";
import { db } from "../src/db/index.js";
import { tracks, userRoleEnum, users } from "../src/db/schema.js";
import { hashPassword } from "../src/lib/tokens.js";
import { sanitizeAndValidateEmail } from "../src/services/ingestion/sanitization.js";

const MIN_PASSWORD_LENGTH = 12;
const ROLES = userRoleEnum.enumValues;
type Role = (typeof ROLES)[number];

class UsageError extends Error {}

function parseInput() {
  const { values } = parseArgs({
    options: {
      email: { type: "string" },
      name: { type: "string" },
      role: { type: "string" },
      tracks: { type: "string" },
    },
    strict: true,
  });

  const email = sanitizeAndValidateEmail(values.email);
  if (!email.isValid || !email.normalizedEmail) throw new UsageError("--email must be a valid address");

  const name = values.name?.trim();
  if (!name) throw new UsageError("--name is required");

  const role = values.role?.trim().toUpperCase();
  if (!role || !(ROLES as readonly string[]).includes(role)) {
    throw new UsageError(`--role must be one of ${ROLES.join(", ")}`);
  }

  const trackIds = (values.tracks ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (role === "TRACK_LEAD" && trackIds.length === 0) {
    throw new UsageError("--tracks is required for a TRACK_LEAD: a lead with no tracks can send nothing");
  }
  if (role !== "TRACK_LEAD" && trackIds.length > 0) {
    // ADMIN and CHAIRPERSON are never track-limited (permissions.ts); a list
    // on them would only mislead whoever reads the row later.
    throw new UsageError("--tracks applies to TRACK_LEAD only");
  }

  return { email: email.normalizedEmail, name, role: role as Role, trackIds };
}

/** Hidden prompt on a terminal; the whole of stdin otherwise. */
async function readPassword(): Promise<string> {
  const stdin = process.stdin;

  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }

  process.stdout.write("Password: ");
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return new Promise((resolve, reject) => {
    let password = "";
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stdout.write("\n");
      if (err) reject(err);
      else resolve(password);
    };
    const onData = (key: string) => {
      for (const ch of key) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new UsageError("Cancelled"));
        if (ch === "\u007f" || ch === "\b") password = password.slice(0, -1);
        else password += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  const input = parseInput();

  // users.track_ids has no foreign key (DATABASE_SCHEMA s4), so unknown ids
  // must be caught here or they silently grant nothing.
  if (input.trackIds.length > 0) {
    const found = await db.select({ id: tracks.id }).from(tracks).where(inArray(tracks.id, input.trackIds));
    const missing = input.trackIds.filter((id) => !found.some((t) => t.id === id));
    if (missing.length > 0) throw new UsageError(`Unknown track id(s): ${missing.join(", ")}`);
  }

  const password = await readPassword();
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new UsageError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  const [created] = await db
    .insert(users)
    .values({
      email: input.email,
      fullName: input.name,
      role: input.role,
      trackIds: input.trackIds,
      passwordHash: await hashPassword(password),
    })
    .onConflictDoNothing({ target: users.email })
    .returning({ id: users.id });

  if (!created) throw new UsageError(`A user with email ${input.email} already exists`);
  console.log(`Created ${input.role} ${input.email} (${created.id})`);
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err instanceof UsageError ? `Error: ${err.message}` : err);
    process.exit(1);
  });
