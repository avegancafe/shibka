// migrate.js — apply schema.sql. Every statement is CREATE ... IF NOT EXISTS, so
// this is idempotent and safe to re-run.
//
// This runs from CI (or your laptop), NOT from the Worker: Workers have no
// startup hook, so the old "migrate on container boot" trick is gone. It talks
// to Neon directly over DATABASE_URL rather than through Hyperdrive, which only
// exists inside a Worker request.
//
//   DATABASE_URL=postgres://... node server/migrate.js

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Client } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("FATAL: DATABASE_URL is not set.");
  process.exit(1);
}

// Neon serves a publicly-trusted cert, so verify it. PGSSL=disable is the escape
// hatch for a local non-TLS Postgres container.
const ssl = process.env.PGSSL === "disable" ? false : { rejectUnauthorized: true };

const here = dirname(fileURLToPath(import.meta.url));
const client = new Client({ connectionString, ssl });

try {
  await client.connect();
  await client.query(readFileSync(join(here, "schema.sql"), "utf8"));
  console.log("Shibka schema applied.");
} catch (err) {
  console.error("Migration failed:", err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
