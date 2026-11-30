# Implementation plan — CF Workers cutover prep (shibka + schedule)

**Mode:** chef-implement · **Date:** 2026-09-03 · **Revision:** wave 2 (post-review)
**Handoff:** `shibka/docs/superpowers/handoff-2026-09-03-cf-workers-migration.md`
**Spec:** `shibka/docs/superpowers/specs/2026-08-31-serverless-migration-design.md`
**Tracker:** `~/workspace/.beads` (prefix `ws-`)
**Scope:** `ws-502.5`, `ws-17b.4`, `ws-17b.1`, `ws-17b.2`. Both DNS cutovers
(`ws-502.6`, `ws-17b.3`) and all of `ws-azw` are **out of scope**.

> Artifact sits in `docs/superpowers/` beside the handoff and spec, following
> shibka's existing convention rather than `_brigade/`.

---

## Decisions

| ID | Decision | Basis |
|----|----------|-------|
| **D1** | shibka's limiter is a **Durable Object**, not the Rate Limiting binding. | Forced — the binding is incapable. See below. |
| **D2** | Bump `next` to `^15.5.25` before adopting OpenNext. | Forced by a peer range. |
| **D3** | `src/db/index.ts` drops the Proxy for an explicit `getDb()`; all 10 call sites change. | Bead `ws-17b.2` acceptance names it. |
| **D4** | schedule works on branch `cf-workers-migration`. | Already created off `main` at `8198207`. |
| **D5** | **All Lane B write verification runs against Neon branch `cf-workers-verify`, never the primary.** | Safety. See below. |
| **D6** | Worker boot is proven with **real workerd**, and write paths use *local* `wrangler dev` pointed at the verify branch. | See below. |
| **D7** | Hyperdrive uses the existing `neondb_owner` role, matching shibka. | Consistency; least-privilege hardening filed as a follow-up bead instead. |

### D1 — the Rate Limiting binding cannot do this job

Three independent disqualifiers, all verified in Cloudflare's docs:

1. **`simple.period` must be exactly `10` or `60` seconds.** The windows are 15
   minutes. No limit/period pair reproduces "10 per 15min" — `2/60s` still allows 30.
2. **`limit()` returns `{ success: boolean }` and nothing else.** No reset
   timestamp, so a correct `Retry-After` is not derivable — and `Retry-After` is a
   named acceptance criterion on `ws-502.5`.
3. **The limit is scoped to "a single Cloudflare location."** Not globally
   consistent, which alone disqualifies it for auth throttling.

Put this reasoning in the `wrangler.jsonc` comment so nobody re-litigates it.

**The DO is not over-built** — both reviewers converged on this independently. The
alarm is load-bearing, not polish: DO storage has no TTL, so without it every
distinct IP leaves a record forever. And the "lazier" in-memory-only design is
*worse*: DO instances evict after ~10s idle, so an attacker pacing requests 11s
apart never trips a 15-minute window. ~40 lines total is the floor here, not
ceremony. The handoff's "don't gold-plate" is satisfied.

**Accepted limitation:** a fixed window permits a 2x burst across the boundary
(up to 20 signups / 40 logins). Accepted deliberately — the current state is
*zero* throttling and the predecessor was per-isolate, i.e. already worse than 2x.
Stated here so X1's security lens grades it as a known tradeoff, not a defect.

### D2 — the Next bump nobody planned for

`@opennextjs/cloudflare@1.20.6` peer-requires `next: ">=15.5.24 <16 || >=16.3.3"`.
schedule resolves `next` to **15.5.18** (manifest range `^15.1.7`). Bump to
`^15.5.25` (newest 15.5.x) and re-lock. `next-auth@5.0.0-beta.31` is unaffected.
`@opennextjs/cloudflare` also peer-requires `wrangler ^4.125.0`, which schedule
**does not have at all** — add it as a devDependency. (`rclone.js` is
`peerDependenciesMeta.optional`, so skipping the R2 cache costs nothing.)

### D5 — Lane B verification must not touch production Neon

This nearly went wrong. schedule uses next-auth's **`database` session strategy**
(`src/auth.ts:8`), so a single sign-in is `db.insert(sessions)` (`:157`) plus
`.update(sessions)` (`:195`), and sign-out is a DELETE. Server actions insert
polls and responses (`src/app/api/polls/[pollId]/respond/route.ts:108,147`).
"Verify end to end" therefore means **writing to the production database**, which
the user explicitly forbade.

A Neon branch is already provisioned for this:

- project `sparkling-forest-14786897`, branch **`cf-workers-verify`**,
  id **`br-little-pine-adbj97zj`** — a HEAD copy of production data.

All Lane B write verification points here. The production connection string is
used *only* to create the `ws-17b.4` Hyperdrive config (the deliverable), which
is then verified read-only.

### D6 — how to actually prove a Worker boots

The handoff's central lesson is that a green `deploy --dry-run` proves nothing,
because Workers forbids randomness/async I/O in global scope and that failure is
invisible to unit tests *and* dry-run. The subtler trap, which the first draft of
this plan fell into: **`next dev` is also not proof.** `initOpenNextCloudflareForDev()`
makes Next's dev server work on Node — server actions, OG images, headers and
vitest all pass there while the Worker never starts.

Both `wrangler dev` and `wrangler dev --remote` run **real workerd** and catch the
global-scope class of bug. They differ only in what they connect to:

| Command | Runtime | Database | Use for |
|---|---|---|---|
| `wrangler dev --remote` | real workerd, real edge | **production** via Hyperdrive | boot proof + **read-only** paths |
| `wrangler dev` | real workerd, local | `localConnectionString` → **verify branch** | all **write** paths |

Lane A's smoke is read-only (verified: `server/worker.js:239-249` is a single
SELECT with no attempt logging), so `--remote` is safe there throughout.
Lane B uses `--remote` for boot and GETs, and local `wrangler dev` for anything
that writes.

> Note on `WORKER_SELF_REFERENCE`: it points at a worker that does not exist on
> the account until first deploy, so `--remote` may refuse to start on it. If that
> happens, prove boot with plain `wrangler dev` (still real workerd) and say so in
> the report — do **not** work around it by deploying.

> **NEW GOTCHA, verified live on shibka 2026-09-03 — worth an hour to the next
> session.** `wrangler dev --remote` **does not support Durable Objects**:
> *"`wrangler dev --remote` is no longer supported for Durable Objects. Use
> `wrangler dev` for local development."* Critically, this is a **runtime** error
> on first DO access, **not** a startup refusal — the Worker boots fine and
> `/healthz` returns 200 against real Neon. So the two modes split cleanly and you
> need **both**:
> - `wrangler dev --remote` → still the valid **boot proof** (rules out the
>   global-scope class of bug) and the only way to exercise real Hyperdrive/Neon.
>   Any DO-backed route 500s here. That 500 is a platform limitation, not a defect.
> - plain `wrangler dev` → the only way to exercise **DO behavior** (rate limiting).
>   `--remote` also warns "SQLite in Durable Objects is only supported in local mode."
>
> Do not read the 500 as a broken limiter, and do not read a green plain-`dev` run
> as a boot proof. Run both.

---

## Standing constraints (every task)

- `export XDG_CONFIG_HOME="$HOME/.config"` before **any** wrangler command.
- **A green `deploy --dry-run` proves nothing. Neither does `next dev`.** See D6.
- Hyperdrive takes Neon's **direct** string (no `-pooler`) and **caching must be
  disabled** — it is on by default and breaks read-your-own-writes in both apps.
- **Do not** `wrangler deploy`, push, open PRs, or run `DELETE`/`UPDATE` against
  the production Neon branch. The verify branch is yours to write freely.
- Never `git add -A`. Never stage `shibka/.beads/`. Leave shibka's uncommitted
  `.gitignore` edit alone — it is Kyle's.
- **Credential hygiene.** The Neon connection string must never appear in a
  command string, a `SendMessage`, a bead, a commit, a comment, or this plan.
- Beads is the tracker. Commit on every status transition; `bd export` before done.

### shibka's `.claude/CLAUDE.md` is stale and will mislead you

It auto-loads into every session in that repo and currently asserts things that
are **false**: that `server/` is "Express + Postgres" with a `server.js`
(deleted), that local dev is `cd server && npm install` (no `server/package.json`
exists), that deploy is "push to `main` → GitHub Actions → SSH into the box", and
that the app is a Docker container behind Caddy on EC2.

**The truth:** the API is a Hono **Cloudflare Worker** (`server/worker.js`),
Postgres is reached through **Hyperdrive**, and nothing deploys from `main` today.
Disregard that file's Deploy, Stack, and Local-development sections. cook-1 adds a
correction banner (task A4).

---

## Stations

| Cook | Station | Branch |
|------|---------|--------|
| **cook-1** | `~/workspace/shibka/` — `server/rate-limit-window.js` (new), `server/rate-limit-window.test.js` (new), `server/rate-limit.js` (new), `server/worker.js`, `wrangler.jsonc`, `.claude/CLAUDE.md` | `cf-workers-migration` |
| **cook-2** | `~/workspace/schedule/` — `package.json`, `next.config.ts`, `open-next.config.ts` (new), `wrangler.jsonc` (new), `.gitignore`, `src/db/index.ts`, `src/auth.ts`, the 10 db consumers | `cf-workers-migration` |

### FROZEN — cook-2 must not touch these

The EC2 container **is the rollback path**. The entire cutover story rests on
"old containers and new Workers read the same DB, so rollback is just DNS."
That holds only while the container still builds and runs. Off-limits:

- `deploy/` (Dockerfile, deploy.sh, docker-compose.app.yml), `docker-compose.yml`
- `.github/workflows/deploy.yml`
- `scripts/migrate.mjs`, `drizzle.config.ts`, `drizzle/`
- **`output: "standalone"` in `next.config.ts:28`** — keep it. The Dockerfile
  copies `.next/standalone`. Removing it as "OpenNext doesn't need this" silently
  destroys the rollback build. Edit `headers()` and comments in that file only.

These belong to `ws-azw`, after cutover.

---

## Lane A — shibka: `ws-502.5`

**Starting state, verified:** the old in-memory limiter is *already gone*.
`server/worker.js:198-202` is a placeholder comment; signup and login are
currently **unthrottled**. The bead's "delete the buckets Map and setInterval"
criterion is already satisfied. The work is purely additive — do not hunt for a
`Map`.

### A1 — RED: unit-test the window arithmetic

**The file split is mandatory and is the reason A1 exists as its own step.** A
Durable Object module must `import { DurableObject } from "cloudflare:workers"`,
and Node rejects that scheme outright (`ERR_UNSUPPORTED_ESM_URL_SCHEME`). If the
reducer and the DO share a file, `node --test` crashes **on import**, before any
assertion — an hour lost to a red herring. So:

- `server/rate-limit-window.js` — the pure reducer. **Zero Workers imports.**
- `server/rate-limit.js` — the DO class; imports the reducer.

New `server/rate-limit-window.test.js`, running under the existing
`node --test server/*.test.js`. Test:

```
bump(state, now, limit, windowMs) -> { state, ok, retryAfter }
```

- first call in a fresh window → `ok: true`, count 1
- the `limit`-th call → still `ok: true` (allow exactly `limit`)
- the `limit + 1`-th call → `ok: false`, `retryAfter` > 0
- a call after `resetAt` → window rolls, `ok: true`, count back to 1
- `retryAfter` is whole seconds and always `>= 1` (never `0`)
- **the bucket key derives from BOTH the route and the client IP** — assert a pure
  `bucketKey(route, ip)` here. Two assertions: same route + different IPs give
  different keys, and **same IP + different routes give different keys**. A3 cannot
  catch either: every request through `wrangler dev` carries your single
  `CF-Connecting-IP`, so a limiter keyed on a constant would pass A3 identically.

Run them. Confirm they FAIL. Report `A1 RED`.

### A2 — GREEN: the Durable Object

`server/rate-limit.js`: `export class RateLimiter extends DurableObject`, a thin
shell reading `{ count, resetAt }` from `ctx.storage`, calling `bump`, writing
back. Reached via `env.RATE_LIMITER.getByName(bucketKey(route, ip))`. Set an alarm at `resetAt` that
calls `ctx.storage.deleteAll()` (load-bearing — DO storage has no TTL).

`server/worker.js`:
- IP from `CF-Connecting-IP` (edge-set, overwrites any client value, un-spoofable
  through the edge). Fall back to a literal `"unknown"` bucket — a shared bucket
  that fails **closed**, which is the right direction.
- **Key each bucket per route, not per IP.** `getByName(ip)` alone would give
  signup and login one shared `{count, resetAt}` despite their different limits:
  20 logins would silently exhaust the signup allowance, and A3's two smokes would
  contaminate each other (after 21 logins, signup request #1 would 429 and the
  "different constant" check would prove nothing). Use `bucketKey("signup", ip)`
  and `bucketKey("login", ip)`.
- `POST /api/signup` → **10 per 15 min**; `POST /api/login` → **20 per 15 min**.
  Nothing else is limited. The limiter runs **before** body validation.
- On refusal: `429` + `Retry-After` in whole seconds, keeping the existing JSON
  error shape.
- **Re-export the DO class** alongside `export default app`, or the runtime cannot
  find it.

`wrangler.jsonc`: `durable_objects` binding + a `migrations` entry using
**`new_sqlite_classes`**. Replace the `// Still to come: the Rate Limiting binding`
line with the D1 reasoning, in the file's existing heavy-comment style.

Tests must PASS. Report `A2 GREEN`.

### A3 — verify on a real boot

- `npm test` — all green (13 existing + new).
- `wrangler dev --remote` and confirm it **actually starts**. A DO class that
  isn't exported, or a bad migration, fails only here.
- **Login limit:** 21 requests with a bad password for a nonexistent username.
  1–20 → `401`; 21 → `429` **with** `Retry-After`. Read-only, writes nothing.
- **Signup limit:** 11 requests with an invalid body. The 11th → `429`. This is a
  *different constant* from login — pasting the login limit into signup would
  otherwise pass unnoticed — and it also proves the limiter runs before validation.
- `/healthz` still `200`.

### A4 — correct the stale repo guide

Add a short `> **STATUS (2026-09-03):**` banner at the top of
`~/workspace/shibka/.claude/CLAUDE.md` stating that the API is now a Cloudflare
Worker (`server/worker.js`) reaching Postgres via Hyperdrive, that the Express
`server.js` and the EC2/Caddy/Docker deploy described below are **superseded**,
and pointing at the handoff. Do **not** rewrite the file — the full cleanup is
`ws-azw.3`, after cutover. A banner describes no live infra, so it is inside what
the handoff already authorizes.

**Acceptance (`ws-502.5`):** limits enforced across isolates · `429` carries
`Retry-After` · no Map/setInterval limiter remains (confirm, don't hunt) · Worker
**boots** under real workerd · both limits smoke-tested separately · `npm test` green.

---

## Lane B — schedule: `ws-17b.4` → `ws-17b.1` → `ws-17b.2`

Sequential: B3 needs B1's binding and B2's `getCloudflareContext()`. The `git pull`
is **done** — the tree is at `8198207`, on Neon Postgres with `pgTable` +
`postgres.js`. Anything mentioning `better-sqlite3` or D1 is reading a stale tree.

### B0 — setup

1. `git -C ~/workspace/schedule switch cf-workers-migration` — the branch **already
   exists** (created for you, at `8198207`, tree clean). `checkout -b` will fail.
2. **Add `.dev.vars` to `.gitignore` BEFORE writing any secret.** The existing
   `.env*` rule does **not** cover `.dev.vars`, and B2/B3 require one holding
   `AUTH_SECRET` and the OAuth secrets. Do this first or a secret becomes trackable.

### B1 — `ws-17b.4`: the Hyperdrive config

Neon project `sparkling-forest-14786897` (pg 18, us-east-1).

1. Get the **direct** connection string for the **primary/default** branch — *not*
   the `-pooler` host. Hyperdrive is itself the pooler.
2. Create the config named `schedule-neon`. Keep the literal out of the logged
   command text:
   ```bash
   export XDG_CONFIG_HOME="$HOME/.config"
   umask 077; CS=$(mktemp /tmp/hd.XXXXXX); trap 'rm -f "$CS"' EXIT
   # write the DIRECT string into "$CS" — never echo it, never cat it
   npx wrangler hyperdrive create schedule-neon --connection-string="$(cat "$CS")"
   ```
3. **`wrangler hyperdrive update <id> --caching-disabled`** — non-negotiable.
   schedule closes a poll and immediately renders the winner; caching makes that
   read stale. The setting lives on Cloudflare, is invisible to code review, and
   silently returns if the config is recreated.
4. `wrangler hyperdrive list` → confirm `caching: disabled` and no `-pooler` in the
   host. Paste that table into your report.
5. Create `wrangler.jsonc` with the `HYPERDRIVE` binding. Comment it as heavily as
   shibka's, caching warning included.

   **Deviation, applied and accepted (cook-2):** the plan originally said to put a
   `localConnectionString` for the `cf-workers-verify` branch inline here. That
   contradicts the credential-hygiene constraint — `wrangler.jsonc` is committed,
   and unlike shibka's (whose `localConnectionString` is a throwaway
   `postgres://shibka:shibka@localhost`), schedule's would be a **real Neon
   credential in git history**. Instead, plain `wrangler dev` reads
   `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from the gitignored
   `.dev.vars`; that env var takes precedence over `localConnectionString`.
   Functionally equivalent, credential stays out of the repo.

**Acceptance:** config created from the direct string · caching disabled and shown
in `wrangler hyperdrive list` · binding + `localConnectionString` wired · a real
read verified with a direct `psql` query. *(Not "verified through a Worker" — there
is no Worker entrypoint until B2.)*

### B2 — `ws-17b.1`: adopt `@opennextjs/cloudflare`

1. Bump `next` to `^15.5.25`; add `wrangler` (`^4.129.0`) as a devDependency;
   re-lock. Verify `next build` passes **before** touching OpenNext so a break is
   attributable.
2. Add `@opennextjs/cloudflare@^1.20.6`.
3. `open-next.config.ts` — `defineCloudflareConfig({})`. Skip the R2 incremental
   cache from the default template; this app has no ISR surface worth it and it
   would mean provisioning a bucket.
4. `next.config.ts` — add `initOpenNextCloudflareForDev()` (called, not awaited).
   **Keep `headers()`. Keep `output: "standalone"` (frozen).** Update the HSTS
   comment, which claims Caddy adds it — untrue after cutover.
5. `wrangler.jsonc` — `main: ".open-next/worker.js"`, `compatibility_flags:
   ["nodejs_compat", "global_fetch_strictly_public"]`, `ASSETS` on
   `.open-next/assets`, `WORKER_SELF_REFERENCE`, plus B1's `HYPERDRIVE`.
6. **`npx opennextjs-cloudflare build`** — this is what *creates*
   `.open-next/worker.js`. Without it `main` points at nothing and `wrangler dev`
   fails on a missing entrypoint.
7. `.gitignore` — add `.open-next/`.

**Riskiest surfaces:**
- Server actions in `src/app/poll/[pollId]/actions.ts`.
- `src/app/opengraph-image.tsx:26-29` and `twitter-image.tsx` do
  `readFile(join(process.cwd(), "src/app/LondrinaSolid-*.ttf"))`. The code comment
  claims the route is *statically prerendered*, so the read happens at build time
  under Node — which has a cwd. **Verify that prerendering actually still happens
  under OpenNext.** If the route becomes dynamic, `process.cwd()` does not exist on
  Workers and this breaks: remedy is a bundler-imported binary asset, or serving
  the TTF through the `ASSETS` binding and `fetch`ing it. Confirm the images
  **render**, not merely that the route returns 200.
- **`getCloudflareContext()` sync form is unusable at module top level and in
  static routes.** Nothing in `src/app` sets `force-dynamic` or
  `generateStaticParams` (verified), so confirm `next build`'s prerender pass does
  not reach `getDb()` via `poll/[pollId]/page.tsx` → `loadPoll` → `actions.ts` → db.

**Acceptance:** `opennextjs-cloudflare build` succeeds · **the Worker boots under
real workerd** (D6) · server actions, OG images and headers verified **against that
workerd endpoint, not `next dev`** · vitest green.

### B3 — `ws-17b.2`: request-scope `postgres.js`

`src/db/index.ts` builds one lazy `postgres(connectionString, { max: 1 })` behind a
`Proxy`, explicitly assuming "a single container behind Caddy". Both halves die on
Workers.

- Replace Proxy + singleton with an explicit `getDb()` reading
  `getCloudflareContext().env.HYPERDRIVE.connectionString` **per request**
  (request scope only — see the B2 note).
- **`prepare: false`** — prepared statements are unsafe across a transaction
  pooler. This one fails *intermittently* rather than loudly, so comment it.
- Update all **10** consumers (list verified complete, no 11th):
  `src/auth.ts`, `src/app/api/polls/_lib/create-poll.ts`,
  `src/app/api/polls/_lib/list-polls.ts`, `src/app/polls/page.tsx`,
  `src/app/poll/[pollId]/actions.ts`, `src/app/api/polls/[pollId]/respond/route.ts`,
  `src/app/api/polls/[pollId]/admin/route.ts`,
  `src/app/poll/[pollId]/admin/page.tsx`, `src/lib/authz.ts`, `src/lib/authz.test.ts`.
- `src/lib/authz.test.ts:28` mocks the **`db` export shape**
  (`vi.mock("@/db/index", () => ({ db: {...} }))`). It **must** be rewritten to
  export `getDb`. It is a real edit, not a bystander.
- **`src/auth.ts` is in scope — the plan's first draft wrongly waved it through.**
  `src/auth.ts:274-283` reads `process.env.AUTH_GITHUB_ID` etc. **at module
  scope** and pushes providers conditionally. On Workers the env arrives through
  the Cloudflare context, so this evaluates to an **empty provider array** — and it
  **fails silently**: no throw, just a sign-in page with zero buttons. Same bug
  class as `src/db/index.ts:21`, worse failure mode. Fix it the same way, and
  assert `providers.length > 0` **from inside workerd**, not from Node.
- **Rewrite the stale comments.** The `max: 1` block justifies itself with "a
  single container" and a single-writer invariant. Both are false on Workers; a
  comment asserting a dead invariant is worse than none.

**Session verification — downgraded, and here's why.** schedule has no `.env`,
`.env.local` or `.dev.vars` on this machine (only `.env.example`), `AUTH_SECRET` is
unset, and OAuth would additionally need the dev origin registered in the GitHub
and Google consoles. So "sign in end to end" is **not achievable autonomously**.
Instead: against the **`cf-workers-verify` branch**, insert a session row through
the adapter and assert `auth()` resolves it, exercising the same DB path the
`database` strategy uses on every request. Report the residual gap plainly — real
OAuth sign-in must be verified before `ws-17b.3`, which is Kyle's gate anyway.

**Acceptance:** per-request client from the binding · `prepare: false` · Proxy and
singleton gone · `src/auth.ts` env access request-scoped and `providers.length > 0`
confirmed in workerd · `max: 1`/single-container comments rewritten · session
resolves via the adapter against the verify branch · vitest green · **boots under
real workerd** and serves a real page.

---

## Expediter checkpoints

| Gate | Blocked by | Focus |
|------|-----------|--------|
| **X1** | A3, A4 | Logic · tests · **security** (auth throttle: IP un-spoofable, bucket key not attacker-chosen, DO failure does not fail *open*). Confirm the 2x fixed-window burst is graded as the accepted tradeoff D1 names, not a defect. Design: N/A. |
| **X2** | B2 | Logic · tests · behavior. **Reject any evidence gathered from `next dev`** — the boot proof and the OG/header/action checks must come from a workerd endpoint. |
| **X2b** | B3 | Dedicated gate: B3 is the riskiest change in the run (10 call sites + the auth hot path). Not folded into X3. |
| **X3** | all | Final, four lenses, both repos. Walk every bead criterion. Confirm `wrangler hyperdrive list` shows caching disabled for **both** configs. `git log -p` both branches for leaked connection strings. Confirm the FROZEN list is untouched (`git diff --stat` must show no `deploy/`, no workflow, no `docker-compose.yml`, and `output: "standalone"` still present). Confirm nothing deployed or pushed. |

**Design lens is `N/A — no spec` throughout.** No Figma, no screenshots, no Design
Spec section. Do not invent expectations.

---

## Definition of Done (every cook task)

```
[ ] Mark the bead in_progress BEFORE editing  → SendMessage chef: <T> START
[ ] RED: tests written and FAILING (run them) → <T> RED
[ ] GREEN: implementation passing (run them)  → <T> GREEN
[ ] lint / type-check clean on changed files
[ ] git status --short for YOUR repo shows only intended files → <T> CLEAN
[ ] git add <your lane only> + commit (NO push) → <T> DONE <sha>
[ ] bd close/update the bead, then bd export
```

Blocker? `SendMessage chef <T> BLOCKED <reason>` before idle. Never idle with a
dirty lane. Never `git add -A`.

---

## Follow-up beads to file (not this run)

- **schedule has no migration story on Workers.** `scripts/migrate.mjs` runs "at
  container startup" per its own header; after cutover nothing invokes it, and
  `drizzle-orm/postgres-js/migrator` will not run in a Worker. shibka already
  solved this (CI over `DATABASE_URL`, not Hyperdrive). File it now or it surfaces
  at the first schema change.
- **Least-privilege Neon role for both Hyperdrive configs.** Both currently use
  `neondb_owner`; Cloudflare holds that credential indefinitely.
- **Delete the `cf-workers-verify` Neon branch** once both cutovers are done.

## Out of scope — park and hand back

`ws-502.6`, `ws-17b.3` (both DNS cutovers), `ws-azw.1` (archive `avegancafe_lb`),
`ws-azw.2` (terminate EC2 / delete EBS / release Elastic IP), `ws-azw.3` (full doc
cleanup — A4 only adds a banner), and any `wrangler deploy` to a real domain.

When both lanes are green, stop and report what remains.
