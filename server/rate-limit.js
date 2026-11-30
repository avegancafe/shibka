// rate-limit.js — the Durable Object shell around the pure reducer, AND the
// wrangler entry point (`main` in wrangler.jsonc points here, not worker.js).
//
// That composition direction is deliberate, and the natural-looking
// alternative is wrong: adding `export { RateLimiter } from "./rate-limit.js"`
// inside worker.js LOOKS like the tidier place for it, but it's a static
// re-export, so Node resolves `cloudflare:workers` while loading worker.js —
// and worker.test.js's `import "./worker.js"` crashes on that import, before
// any assertion runs. Importing worker.js's `app` FROM here instead (DO →
// app, never app → DO) keeps worker.js, and every test that imports it,
// completely clean of Workers-only imports; this file is never imported by a
// test, so it's free to use them.
//
// One DO instance per (route, ip) pair (`env.RATE_LIMITER.getByName(bucketKey(
// route, ip))` in worker.js) — so each instance holds exactly one counter and
// this class stays a thin, single-purpose shell around the reducer.
import { DurableObject } from "cloudflare:workers";
import { bump } from "./rate-limit-window.js";
import app from "./worker.js";

export class RateLimiter extends DurableObject {
  // Called as an RPC method on the stub: `stub.check(limit, windowMs)`.
  async check(limit, windowMs) {
    const now = Date.now();
    const state = (await this.ctx.storage.get("state")) ?? null;
    const result = bump(state, now, limit, windowMs);
    await this.ctx.storage.put("state", result.state);
    // Load-bearing, not polish: DO storage has no TTL. Without this alarm,
    // every distinct (route, ip) bucket that's ever hit leaves a record
    // forever.
    await this.ctx.storage.setAlarm(result.state.resetAt);
    return { ok: result.ok, retryAfter: result.retryAfter };
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

export default app;
