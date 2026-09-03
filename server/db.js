// db.js — a request-scoped Postgres client, reached through Hyperdrive.
//
// On Workers there is no long-lived process to hold a pool: the Hyperdrive
// connection string only exists on the `env` argument handed to `fetch`, so it
// isn't reachable at module scope and a module-level singleton pool is not an
// option. Each request gets its own client instead; Hyperdrive does the pooling
// on Cloudflare's side, in front of Neon.
//
// Hyperdrive also hands over a clean, local connection string and terminates TLS
// to Neon itself, which is why the old sslmode/channel_binding stripping and the
// PGSSL branching are gone — there is nothing left for them to do.
//
// The client connects lazily, so a request that never touches the database
// (a cached asset miss, a bad method) pays nothing for it.

import { Client } from "pg";

export function createDb(env) {
  let client = null;

  return {
    async query(text, params) {
      if (client === null) {
        client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
        await client.connect();
      }
      return client.query(text, params);
    },

    // Called via waitUntil once the response is on its way, so closing the
    // socket never delays the reply.
    async close() {
      if (client !== null) {
        const c = client;
        client = null;
        try {
          await c.end();
        } catch {
          /* the request already succeeded; a failed teardown is not the caller's problem */
        }
      }
    },
  };
}
