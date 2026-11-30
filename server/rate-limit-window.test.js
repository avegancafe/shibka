// Unit tests for the pure fixed-window reducer. Deliberately split from
// rate-limit.js (the Durable Object) so this runs under plain `node --test`
// — see the file header there for why sharing a file crashes on import.

import { test } from "node:test";
import assert from "node:assert/strict";

import { bump, bucketKey } from "./rate-limit-window.js";

const WINDOW_MS = 15 * 60 * 1000;
const LIMIT = 10;

test("first call in a fresh window is allowed, count 1", () => {
  const { state, ok, retryAfter } = bump(null, 0, LIMIT, WINDOW_MS);
  assert.equal(ok, true);
  assert.equal(state.count, 1);
  assert.equal(retryAfter, 0);
});

test("the limit-th call is still allowed", () => {
  let state = null;
  let result;
  for (let i = 0; i < LIMIT; i++) {
    result = bump(state, 0, LIMIT, WINDOW_MS);
    state = result.state;
  }
  assert.equal(result.ok, true);
  assert.equal(state.count, LIMIT);
});

test("the limit+1-th call is refused with a positive retryAfter", () => {
  let state = null;
  for (let i = 0; i < LIMIT; i++) {
    ({ state } = bump(state, 0, LIMIT, WINDOW_MS));
  }
  const result = bump(state, 0, LIMIT, WINDOW_MS);
  assert.equal(result.ok, false);
  assert.ok(result.retryAfter > 0);
});

test("a call after resetAt rolls the window: allowed, count back to 1", () => {
  const first = bump(null, 0, LIMIT, WINDOW_MS);
  const rolled = bump(first.state, first.state.resetAt, LIMIT, WINDOW_MS);
  assert.equal(rolled.ok, true);
  assert.equal(rolled.state.count, 1);
  assert.notEqual(rolled.state.resetAt, first.state.resetAt);
});

test("retryAfter is always whole seconds and never less than 1", () => {
  let state = null;
  for (let i = 0; i < LIMIT; i++) {
    ({ state } = bump(state, 0, LIMIT, WINDOW_MS));
  }
  // One millisecond before the window rolls -- resetAt - now is tiny but > 0.
  const result = bump(state, WINDOW_MS - 1, LIMIT, WINDOW_MS);
  assert.equal(Number.isInteger(result.retryAfter), true);
  assert.ok(result.retryAfter >= 1);
});

test("the bucket key derives from the client IP, not a constant", () => {
  assert.notEqual(bucketKey("signup", "1.2.3.4"), bucketKey("signup", "5.6.7.8"));
});

test("the bucket key is scoped per route, not shared across signup/login for the same IP", () => {
  // The case A3 structurally can't catch: every request in that smoke test
  // shares one IP, so a limiter that collapsed routes into one bucket would
  // still look correct there.
  assert.notEqual(bucketKey("signup", "1.2.3.4"), bucketKey("login", "1.2.3.4"));
});

test("bucket key falls back to a literal 'unknown' client bucket when IP is missing", () => {
  assert.equal(bucketKey("signup", undefined), "signup:unknown");
  assert.equal(bucketKey("login", ""), "login:unknown");
});
