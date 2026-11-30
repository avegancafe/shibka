// rate-limit-window.js — pure fixed-window rate-limit arithmetic.
//
// Zero Workers imports on purpose: the Durable Object (rate-limit.js) imports
// `cloudflare:workers`, a scheme Node refuses outright. Sharing a file would
// crash `node --test` on import, before any assertion runs. This file must
// stay importable under plain Node so ws-502.5's unit tests can run it.

// Fixed window, not sliding: a client can burst up to 2x the limit across a
// window boundary. Accepted tradeoff (see wrangler.jsonc / the plan's D1) --
// the alternative (no throttling at all, today's state) is worse.
//
// `state` is the DO's persisted `{ count, resetAt }` for this bucket, or
// null/undefined for a bucket that has never been hit. Returns the state to
// persist, whether this call is allowed, and — when refused — how long until
// the window resets, in whole seconds, never 0 (a `Retry-After: 0` is not a
// valid instruction to a client).
export function bump(state, now, limit, windowMs) {
  const fresh = !state || now >= state.resetAt;
  const resetAt = fresh ? now + windowMs : state.resetAt;
  const count = (fresh ? 0 : state.count) + 1;
  const ok = count <= limit;
  const retryAfter = ok ? 0 : Math.max(1, Math.ceil((resetAt - now) / 1000));
  return { state: { count, resetAt }, ok, retryAfter };
}

// The Durable Object namespace key for a client's bucket — one DO instance
// per (route, ip) pair, not per ip alone. Route-scoping matters: signup and
// login have different limits (10/15min vs 20/15min), so if they shared one
// counter a burst of logins would silently eat into the same IP's signup
// allowance. Deriving the ip half from the request (never a hardcoded string)
// is what makes the limit per-client instead of global, and it's the one
// regression A3 can never catch on its own, since every request through
// `wrangler dev` carries the same CF-Connecting-IP. Falls back to a literal
// "unknown" bucket (shared, and therefore fails closed) when the header is
// missing.
export function bucketKey(route, ip) {
  const client = typeof ip === "string" && ip.length > 0 ? ip : "unknown";
  return `${route}:${client}`;
}
