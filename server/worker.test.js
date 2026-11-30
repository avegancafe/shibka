// Checks for the security-critical pure logic in worker.js: the session token
// and the password hashing. Everything else (routes, SQL, cookies) is exercised
// end-to-end against `wrangler dev`; these are the parts where a silent
// regression would be a real vulnerability rather than a visible bug.
//
//   node --test server/
//
// Runs under plain Node because the primitives are all node:crypto, which is
// exactly what makes them work unchanged on Workers under nodejs_compat.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  signToken,
  verifyToken,
  hashPassword,
  verifyPassword,
  checkUsername,
  checkPassword,
  cleanDisplayName,
  checkDisplayName,
  DUMMY_HASH,
} from "./worker.js";

const SECRET = "test-secret-at-least-16-chars-long";
const future = () => Math.floor(Date.now() / 1000) + 3600;

test("session token round-trips", () => {
  const token = signToken(SECRET, { uid: 42, exp: future() });
  assert.equal(verifyToken(SECRET, token).uid, 42);
});

test("session token is rejected when the signature is forged", () => {
  const token = signToken(SECRET, { uid: 42, exp: future() });
  const [body] = token.split(".");
  // Re-signing with a different secret must not be accepted.
  const forged = signToken("a-completely-different-secret", { uid: 99, exp: future() });
  assert.equal(verifyToken(SECRET, forged), null);
  // Nor may the payload be swapped while keeping a valid-looking signature.
  assert.equal(verifyToken(SECRET, `${body}.deadbeef`), null);
});

test("session token is rejected once expired", () => {
  const expired = signToken(SECRET, { uid: 42, exp: Math.floor(Date.now() / 1000) - 1 });
  assert.equal(verifyToken(SECRET, expired), null);
});

test("session token rejects a uid that is not a number", () => {
  // The uid is coerced with Number() at signing time precisely because pg hands
  // back BIGINT as a string; a string here would sail through the SQL lookup.
  const bad = signToken(SECRET, { uid: "42", exp: future() });
  assert.equal(verifyToken(SECRET, bad), null);
});

test("session token rejects malformed input", () => {
  for (const bad of [null, undefined, "", "no-dot", 12345, {}]) {
    assert.equal(verifyToken(SECRET, bad), null);
  }
});

test("password hashes verify, and wrong passwords do not", async () => {
  const hash = await hashPassword("correct horse battery staple");
  assert.match(hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(await verifyPassword("correct horse battery staple", hash), true);
  assert.equal(await verifyPassword("wrong password", hash), false);
});

test("password hashing is salted, so equal passwords differ", async () => {
  const [a, b] = await Promise.all([hashPassword("same-password"), hashPassword("same-password")]);
  assert.notEqual(a, b);
  assert.equal(await verifyPassword("same-password", a), true);
  assert.equal(await verifyPassword("same-password", b), true);
});

test("verifyPassword rejects malformed stored hashes instead of throwing", async () => {
  for (const bad of ["", "nonsense", "scrypt$only-two", "bcrypt$aa$bb", null, undefined]) {
    assert.equal(await verifyPassword("whatever", bad), false);
  }
});

test("DUMMY_HASH is verifiable-shaped so unknown usernames cost the same scrypt work", async () => {
  // The constant-time login path runs verifyPassword against this. If it were
  // malformed, verifyPassword would bail early and leak — via response timing —
  // that the username does not exist.
  assert.match(DUMMY_HASH, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(await verifyPassword("anything", DUMMY_HASH), false);
});

test("username validation", () => {
  for (const ok of ["abc", "a_b_c", "User123", "a".repeat(20)]) {
    assert.equal(checkUsername(ok), null, ok);
  }
  for (const bad of ["ab", "a".repeat(21), "has space", "has-dash", "emoji🐕", 42, null]) {
    assert.notEqual(checkUsername(bad), null, String(bad));
  }
});

test("password validation", () => {
  assert.equal(checkPassword("8charsxx"), null);
  assert.notEqual(checkPassword("short"), null);
  assert.notEqual(checkPassword("a".repeat(201)), null);
  assert.notEqual(checkPassword(12345678), null);
});

test("display names collapse whitespace but keep spaces", () => {
  // A regression here would reject every name containing a space.
  assert.equal(cleanDisplayName("  Kyle   H  "), "Kyle H");
  assert.equal(checkDisplayName("Kyle H"), null);
  assert.equal(checkDisplayName(""), "required.");
  assert.notEqual(checkDisplayName("a".repeat(31)), null);
});

test("display names reject control characters", () => {
  assert.notEqual(checkDisplayName(`bad${String.fromCharCode(0)}name`), null);
  assert.notEqual(checkDisplayName(`bad${String.fromCharCode(0x1f)}name`), null);
  assert.notEqual(checkDisplayName(`bad${String.fromCharCode(0x7f)}name`), null);
});

// ws-502.7: /healthz must answer WITHOUT touching Postgres. Anything that polls
// it (uptime monitors, crawlers, the old Docker/Caddy checks) would otherwise
// keep Neon's compute awake around the clock and burn the free-plan quota.
// The env below has no HYPERDRIVE binding at all, so any DB access would throw.
import app from "./worker.js";

const ctx = { waitUntil() {}, passThroughOnException() {} };

test("/healthz is liveness-only and never opens a database connection", async () => {
  const res = await app.request("/healthz", {}, {}, ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test("/healthz/db reports 503 when the database is unreachable", async () => {
  const env = { HYPERDRIVE: { connectionString: "postgres://x:x@127.0.0.1:1/x" } };
  const res = await app.request("/healthz/db", {}, env, ctx);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false });
});
