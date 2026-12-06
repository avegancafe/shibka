// worker.js — Shibka backend, as a Cloudflare Worker.
//
// Ported from the Express app that ran on EC2. The static game is no longer
// served here: Workers Assets matches it before this script runs (see
// wrangler.jsonc), so the only requests that reach us are /api/* and /healthz.
// Static response headers therefore live in `_headers`, not in middleware.
//
// Auth is unchanged and deliberately so: a stateless HMAC-signed session token
// in an httpOnly cookie, and passwords hashed with node:crypto's scrypt. Workers
// supports both under `nodejs_compat`, which is what lets every existing
// password hash keep verifying — no forced resets.

import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { bodyLimit } from "hono/body-limit";
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { createDb } from "./db.js";
import { bucketKey } from "./rate-limit-window.js";

const COOKIE = "shibka_session";
const SESSION_TTL_S = 60 * 60 * 24 * 30; // 30 days

const scrypt = (pw, salt, len) =>
  new Promise((resolve, reject) =>
    scryptCb(pw, salt, len, (err, key) => (err ? reject(err) : resolve(key)))
  );

// ---- passwords (scrypt) ---------------------------------------------------
// The stored format is `scrypt$<salt-hex>$<key-hex>` with Node's DEFAULT cost
// parameters (N=16384, r=8, p=1) — they are not recorded in the string, so they
// can never be changed without invalidating every existing password. This is
// also why the free Workers plan is unusable here: one verify costs 50-100ms of
// CPU against a 10ms cap.
async function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(pw, stored) {
  const parts = String(stored).split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1], "hex");
  const key = Buffer.from(parts[2], "hex");
  let test;
  try {
    test = await scrypt(pw, salt, key.length);
  } catch {
    return false;
  }
  return key.length === test.length && timingSafeEqual(key, test);
}

// Constant-time login: when the username doesn't exist we still run a full
// scrypt verification so response timing can't reveal whether a username is
// registered.
//
// This is a FIXED literal, not a random value, for two reasons. Workers forbids
// generating random values in global scope (it would throw "Disallowed operation
// called within global scope" at startup), and randomness buys nothing here: the
// only job of this string is to parse as scrypt$salt$key and force a 64-byte
// scrypt, so the failed-login path costs the same CPU as the successful one.
// The bytes are never secret and never compared against anything secret --
// verifyPassword against this always returns false, and the login handler
// additionally requires Boolean(user).
const DUMMY_HASH =
  "scrypt$00112233445566778899aabbccddeeff$" +
  "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0" +
  "1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f00f";

// ---- session token (HMAC-signed cookie) -----------------------------------
function signToken(secret, payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyToken(secret, token) {
  if (!token || typeof token !== "string") return null;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let obj;
  try {
    obj = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!obj || typeof obj.uid !== "number" || typeof obj.exp !== "number") return null;
  if (obj.exp * 1000 < Date.now()) return null;
  return obj;
}

// Secure is derived from the actual request scheme rather than NODE_ENV, so
// `wrangler dev` over http still sets a usable cookie while production is always
// Secure.
function cookieOpts(c) {
  return {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
  };
}

function setSession(c, uid) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_S;
  // pg returns BIGINT columns as strings; the token (and its verifier) use a
  // numeric uid, so coerce here. Safe for ids below 2^53.
  const token = signToken(c.env.SESSION_SECRET, { uid: Number(uid), exp });
  setCookie(c, COOKIE, token, { ...cookieOpts(c), maxAge: SESSION_TTL_S });
}

async function currentUser(c) {
  const session = verifyToken(c.env.SESSION_SECRET, getCookie(c, COOKIE));
  if (!session) return null;
  const { rows } = await c.get("db").query(
    "SELECT id, username, display_name, best_score FROM users WHERE id = $1",
    [session.uid]
  );
  return rows[0] || null;
}

// ---- validation -----------------------------------------------------------
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const checkUsername = (u) =>
  typeof u !== "string" || !USERNAME_RE.test(u) ? "3–20 letters, numbers, or underscores." : null;

function checkPassword(p) {
  if (typeof p !== "string" || p.length < 8) return "at least 8 characters.";
  if (p.length > 200) return "too long.";
  return null;
}

const cleanDisplayName = (d) => (typeof d !== "string" ? "" : d.trim().replace(/\s+/g, " "));

function checkDisplayName(t) {
  if (!t) return "required.";
  if (t.length > 30) return "30 characters max.";
  if (/[\u0000-\u001f\u007f]/.test(t)) return "invalid characters.";
  return null;
}

const publicUser = (u) => ({ username: u.username, displayName: u.display_name, best: u.best_score });

// Bodies are small JSON objects; anything larger is a mistake or an attack.
async function readJson(c) {
  try {
    return (await c.req.json()) || {};
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------

const app = new Hono();

// Every response this Worker generates carries the same CSP and Permissions-
// Policy the Express app set, plus the HSTS Caddy used to add at the edge
// (Cloudflare does not add it). Asset responses get theirs from `_headers`
// instead — a Worker cannot attach headers to an asset response — so keep the
// values there in step with these.
app.use("*", async (c, next) => {
  await next();
  c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  c.header(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; " +
      "img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'"
  );
  c.header("Permissions-Policy", "geolocation=(), camera=(), microphone=(), payment=(), usb=()");
});

// One database client per request, closed after the response is on its way.
app.use("*", async (c, next) => {
  const db = createDb(c.env);
  c.set("db", db);
  try {
    await next();
  } finally {
    c.executionCtx.waitUntil(db.close());
  }
});

app.use("/api/*", bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: "Request too large." }, 413) }));

const requireAuth = async (c, next) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "Please sign in." }, 401);
  c.set("user", user);
  await next();
};

// ---- API ------------------------------------------------------------------
const api = new Hono();

// ws-502.5: per-IP throttling for signup/login via a Durable Object, not the
// Rate Limiting binding (see wrangler.jsonc for why the binding can't do this
// job). One DO instance per (route, ip) pair, so signup and login count
// independently — see bucketKey's comment for why that separation matters.
const RATE_LIMITS = {
  signup: { limit: 10, windowMs: 15 * 60 * 1000 },
  login: { limit: 20, windowMs: 15 * 60 * 1000 },
};

// Runs before body validation (and before the route handler reads the body at
// all), matching the old Express behaviour of refusing abuse as early as
// possible. IP comes from CF-Connecting-IP, which the edge sets and a client
// cannot spoof through it; a missing header (should not happen in production)
// falls back to a single shared "unknown" bucket, i.e. fails closed rather than
// open.
function rateLimiter(route) {
  const { limit, windowMs } = RATE_LIMITS[route];
  return async (c, next) => {
    const ip = c.req.header("CF-Connecting-IP");
    const stub = c.env.RATE_LIMITER.getByName(bucketKey(route, ip));
    const { ok, retryAfter } = await stub.check(limit, windowMs);
    if (!ok) {
      return c.json({ error: "Too many requests." }, 429, { "Retry-After": String(retryAfter) });
    }
    await next();
  };
}

api.post("/signup", rateLimiter("signup"), async (c) => {
  const body = await readJson(c);
  if (!body) return c.json({ error: "Invalid request body." }, 400);

  const { username, password } = body;
  const displayName = cleanDisplayName(body.displayName);
  let e;
  if ((e = checkUsername(username))) return c.json({ error: "Username: " + e }, 400);
  if ((e = checkPassword(password))) return c.json({ error: "Password: " + e }, 400);
  if ((e = checkDisplayName(displayName))) return c.json({ error: "Display name: " + e }, 400);

  const hash = await hashPassword(password);
  try {
    const { rows } = await c.get("db").query(
      `INSERT INTO users (username, password_hash, display_name)
       VALUES ($1, $2, $3)
       RETURNING id, username, display_name, best_score`,
      [username, hash, displayName]
    );
    setSession(c, rows[0].id);
    return c.json({ user: publicUser(rows[0]) }, 201);
  } catch (err) {
    if (err && err.code === "23505") return c.json({ error: "That username is taken." }, 409);
    throw err;
  }
});

api.post("/login", rateLimiter("login"), async (c) => {
  const body = await readJson(c);
  if (!body) return c.json({ error: "Invalid request body." }, 400);

  const { username, password } = body;
  if (typeof username !== "string" || typeof password !== "string")
    return c.json({ error: "Username and password are required." }, 400);

  const { rows } = await c.get("db").query(
    "SELECT id, username, password_hash, display_name, best_score FROM users WHERE lower(username) = lower($1)",
    [username]
  );
  const user = rows[0];
  const ok = (await verifyPassword(password, user ? user.password_hash : DUMMY_HASH)) && Boolean(user);
  if (!ok) return c.json({ error: "Wrong username or password." }, 401);

  setSession(c, user.id);
  return c.json({ user: publicUser(user) });
});

api.post("/logout", (c) => {
  deleteCookie(c, COOKIE, cookieOpts(c));
  return c.json({ ok: true });
});

// "Who am I" probe — always 200 so an anonymous page load doesn't log a console
// error. `user` is null when signed out. Protected endpoints still 401.
api.get("/me", async (c) => {
  const user = await currentUser(c);
  return c.json({ user: user ? publicUser(user) : null });
});

api.patch("/profile", requireAuth, async (c) => {
  const body = await readJson(c);
  if (!body) return c.json({ error: "Invalid request body." }, 400);

  const db = c.get("db");
  const me = c.get("user");
  const sets = [];
  const params = [];
  let i = 1;

  if (body.displayName !== undefined) {
    const dn = cleanDisplayName(body.displayName);
    const e = checkDisplayName(dn);
    if (e) return c.json({ error: "Display name: " + e }, 400);
    sets.push(`display_name = $${i++}`);
    params.push(dn);
  }

  if (body.newPassword !== undefined) {
    const e = checkPassword(body.newPassword);
    if (e) return c.json({ error: "Password: " + e }, 400);
    const { rows } = await db.query("SELECT password_hash FROM users WHERE id = $1", [me.id]);
    const ok = rows[0] && (await verifyPassword(String(body.currentPassword || ""), rows[0].password_hash));
    if (!ok) return c.json({ error: "Current password is incorrect." }, 403);
    sets.push(`password_hash = $${i++}`);
    params.push(await hashPassword(body.newPassword));
  }

  if (!sets.length) return c.json({ error: "Nothing to update." }, 400);
  sets.push("updated_at = now()");
  params.push(me.id);

  const { rows } = await db.query(
    `UPDATE users SET ${sets.join(", ")} WHERE id = $${i} RETURNING username, display_name, best_score`,
    params
  );
  return c.json({ user: publicUser(rows[0]) });
});

api.post("/score", requireAuth, async (c) => {
  const body = await readJson(c);
  if (!body) return c.json({ error: "Invalid request body." }, 400);

  const score = Math.floor(Number(body.score));
  if (!Number.isFinite(score) || score < 0 || score > 100_000_000)
    return c.json({ error: "Invalid score." }, 400);

  const { rows } = await c.get("db").query(
    `UPDATE users SET best_score = GREATEST(best_score, $1), updated_at = now()
     WHERE id = $2 RETURNING best_score`,
    [score, c.get("user").id]
  );
  return c.json({ best: rows[0].best_score });
});

api.get("/leaderboard", async (c) => {
  const db = c.get("db");
  const limit = Math.min(50, Math.max(1, parseInt(c.req.query("limit"), 10) || 20));
  const page = Math.min(1_000_000, Math.max(1, parseInt(c.req.query("page"), 10) || 1));
  const offset = (page - 1) * limit;

  // Literal substring search on display name. The ILIKE wildcards (% _ \) are
  // escaped so a user typing them gets a literal match instead of wildcard
  // behaviour — the value is still BOUND ($1), so this is only about match
  // semantics, never SQL injection.
  const rawQ = (c.req.query("q") || "").trim().slice(0, 50);
  const q = rawQ.replace(/([\\%_])/g, "\\$1");

  // rank() over the whole field gives a GLOBAL competition rank (ties share a
  // rank), so a searched/paginated row still shows its true standing. The outer
  // ORDER BY adds updated_at as a stable tiebreaker for display only.
  const { rows } = await db.query(
    `SELECT display_name, best_score, rank FROM (
       SELECT display_name, best_score, updated_at,
              rank() OVER (ORDER BY best_score DESC) AS rank
       FROM users WHERE best_score > 0
     ) ranked
     WHERE ($1 = '' OR display_name ILIKE '%' || $1 || '%' ESCAPE '\\')
     ORDER BY best_score DESC, updated_at ASC
     LIMIT $2 OFFSET $3`,
    [q, limit, offset]
  );
  const { rows: cnt } = await db.query(
    `SELECT count(*)::int AS total FROM users
     WHERE best_score > 0 AND ($1 = '' OR display_name ILIKE '%' || $1 || '%' ESCAPE '\\')`,
    [q]
  );

  const leaderboard = rows.map((r) => ({
    rank: Number(r.rank),
    displayName: r.display_name,
    best: r.best_score,
  }));

  // If signed in, also report this player's standing — handy when they're not on
  // the visible page.
  let me = null;
  const user = await currentUser(c);
  if (user) {
    let rank = null;
    if (user.best_score > 0) {
      const { rows: rr } = await db.query(
        "SELECT count(*) + 1 AS rank FROM users WHERE best_score > $1",
        [user.best_score]
      );
      rank = Number(rr[0].rank);
    }
    me = { displayName: user.display_name, best: user.best_score, rank };
  }

  return c.json({ leaderboard, total: cnt[0] ? cnt[0].total : 0, page, limit, me });
});

app.route("/api", api);
app.all("/api/*", (c) => c.json({ error: "Not found." }, 404));

// ---- health ---------------------------------------------------------------
// Liveness only: never touches Postgres. Neon's free plan suspends compute after
// ~5 idle minutes and bills the hours it's awake; a DB-backed health check polled
// every 30s kept it awake 24/7 and exhausted the monthly quota (ws-6dn, ws-502.7).
// Anything may poll this one freely.
app.get("/healthz", (c) => c.json({ ok: true }));

// Readiness: proves the Worker -> Hyperdrive -> Neon path. For deploy smoke tests
// and humans only — do NOT point a monitor at it, or Neon never suspends.
app.get("/healthz/db", async (c) => {
  try {
    await c.get("db").query("SELECT 1");
    return c.json({ ok: true });
  } catch {
    return c.json({ ok: false }, 503);
  }
});

app.onError((err, c) => {
  console.error("Unhandled error:", err && err.stack ? err.stack : err);
  return c.json({ error: "Something went wrong." }, 500);
});

export default app;

// This module stays free of any `cloudflare:workers` import (see
// rate-limit.js for why) so it — and this test file's import of it — keeps
// running under plain Node. rate-limit.js is the actual wrangler entry point:
// it imports `app` from here and re-exports it alongside the Durable Object
// class the runtime needs to find.

// Named exports exist for the test in server/worker.test.js. The session and
// password primitives are the security core of this file, so they get a real
// check even though everything else is exercised end-to-end via wrangler dev.
export {
  signToken,
  verifyToken,
  hashPassword,
  verifyPassword,
  checkUsername,
  checkPassword,
  cleanDisplayName,
  checkDisplayName,
  DUMMY_HASH,
};
