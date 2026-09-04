# Serverless migration — shibka + schedule → Cloudflare Workers

**Date:** 2026-08-31
**Status:** Approved design, pending implementation plan
**Scope:** Two repos (`shibka`, `schedule`) plus decommissioning `avegancafe_lb` and the EC2 host.
**Artifact:** https://claude.ai/code/artifact/fbd36b9e-719b-4076-8803-3199df4cf06c
**Tracking:** beads in `~/workspace/.beads` (prefix `ws-`) — one epic per repo:
`ws-502` shibka · `ws-17b` schedule · `ws-azw` decommission

> **Cross-repo note.** This migration spans `shibka`, `schedule`, and
> `avegancafe_lb`, so the issue graph lives in the **workspace-level** tracker at
> `~/workspace/.beads` (prefix `ws-`) rather than in any one repo — one epic per
> repo, with cross-epic dependencies keeping "both apps live" ahead of
> "terminate EC2". This spec stays in `shibka` as the lead repo.

---

## 1. Goal

Retire the shared EC2 instance and its operational surface, cutting hosting cost
from roughly **$18–25/mo to ~$5/mo**. Cost is the driver; feature parity is the
constraint. No user-visible behaviour changes and no forced password resets.

## 2. Current state

One arm64 EC2 box (`avegancafe_bot_nemoclaw`, `54.82.52.150`, Amazon Linux 2023,
Docker + compose) runs a shared Caddy reverse proxy from the `avegancafe_lb` repo
(checked out at `~/apps/lb`). Caddy owns `:80`/`:443`, terminates Let's Encrypt
TLS, and routes over a shared `proxy_net` Docker network by container name.

| Domain | Container | Stack | Data |
|---|---|---|---|
| `shibka.kyleholzinger.dev` | `shibka:3000` | Static game + Express 4 (424 LOC, 7 routes) | Neon `Shibka` (`red-bread-86298984`) |
| `schedule.kyleholzinger.dev` | `schedule:3000` | Next.js 15 App Router + next-auth v5 | Neon `schedule` (`sparkling-forest-14786897`) |

Caddy routes **only these two apps**, so once both move, the instance can be
terminated outright rather than merely shrunk.

**Both apps are already on Neon Postgres 18.** Schedule was migrated from SQLite
in commit `5d36b63` ("Migrate database from SQLite to Postgres (Neon in prod,
container in dev)"). This is the single most important fact in this document: it
means the migration is a **pure compute move**, with no database workstream at
all.

Relevant existing properties, because they shape the design:

- **Shibka sessions are stateless** — an HMAC-signed token in an httpOnly cookie
  (`signToken`/`verifyToken` in `server/server.js`). Nothing to migrate.
- **Shibka passwords use Node's `scrypt`**, stored as `scrypt$<salt>$<key>`.
  The cost parameters are **not recorded in the hash string** — they are Node's
  implicit defaults (N=16384, r=8, p=1). This constrains §5.
- **Shibka's rate limiter is a per-process in-memory `Map`** keyed by IP.
- **Schedule's Auth.js adapter is hand-rolled** inline in `src/auth.ts` — plain
  async Drizzle calls, not the `@auth/drizzle-adapter` package.
- **Schedule has no `middleware.ts`.**
- **Drivers differ but both are Hyperdrive-compatible natives:** shibka uses
  `pg` (`Pool`), schedule uses `postgres` (postgres.js, `max: 1`).
- Both apps build their DB handle as a **lazily-initialised module-level
  singleton**. See §6 — this is the one shared code change.

## 3. Target architecture

```
                     Cloudflare (Workers Paid, $5/mo account-wide)
                     ┌──────────────────────────────────────────┐
shibka.kyleholzinger.dev ─▶│ Worker: shibka                        │──▶ Hyperdrive ──▶ Neon "Shibka"
                     │   ├── Workers Assets (game shell)      │
                     │   └── Hono router /api/*               │
                     ├──────────────────────────────────────────┤
schedule.k...dev ────▶│ Worker: schedule (@opennextjs/cloudflare)│──▶ Hyperdrive ──▶ Neon "schedule"
                     └──────────────────────────────────────────┘
```

Both apps keep **static assets and API on a single origin**. This is load-bearing,
not incidental: both rely on cookies (shibka's HMAC session, next-auth's session
token), so splitting the game onto separate hosting would introduce CORS and
cross-site cookie problems for no benefit.

## 4. Databases — unchanged

Neither Neon project is touched. Both keep their schemas and their data. Reached
from Workers via **Hyperdrive**, which Cloudflare recommends pairing with native
drivers (`pg` / `postgres.js`) rather than the Neon serverless driver, since
Hyperdrive already supplies pooling and query routing. Hyperdrive is included on
both the Free and Paid plans at no extra cost.

**Hyperdrive query caching must be disabled.** It is on by default and caches
SQL responses. Both apps read their own writes immediately — shibka does
`POST /api/score` then `GET /api/me`; schedule closes a poll then renders the
winner — so a cached read shows the user stale state. This was observed live on
shibka: after a profile rename and a score submit, `/api/me` kept returning the
old row while the leaderboard (a differently-worded query) showed the new one.
Disable per config with `wrangler hyperdrive update <id> --caching-disabled`.
The setting lives on Cloudflare, not in the repo, so it must be re-applied to any
config that is recreated — including schedule's.

**Hyperdrive takes Neon's DIRECT connection string, not the pooled one.**
Cloudflare's Neon guide is explicit — "uncheck the connection pooling checkbox".
Hyperdrive *is* the pooler; pointing it at Neon's PgBouncer endpoint stacks two
poolers and buys nothing. (The pooled endpoint is still the right choice for
`migrate.js`, which talks to Neon directly from CI rather than through a Worker.)

Consequences worth stating plainly:

- **No data migration, no maintenance window, no dump-and-load.**
- **No schema changes**, and `drizzle/` migration history stays valid.
- **Schedule users stay signed in** — the `sessions` table travels with the
  database, so `database` session strategy keeps working across the cutover.
- Both Neon projects are on `suspend_timeout_seconds: 0` with autoscaling
  0.25–2 CU, so they already scale to zero and contribute nothing to the EC2 cost
  being eliminated.

An earlier draft of this spec proposed moving schedule to Cloudflare D1, on the
belief that it still used SQLite. That is obsolete: the local checkout was three
commits behind `origin/main`. D1 is **not** part of this plan.

## 5. The Workers Paid plan is required — and why

The Workers **Free** plan caps CPU at **10 ms per invocation**. Node's default
`scrypt` cost (N=16384) burns **50–100 ms** of CPU. Signup, login, and
password-change would therefore fail on the free plan, while gameplay,
leaderboard reads, and score writes — all well under 10 ms — would succeed.

Lowering the scrypt cost factor is **not** an available workaround: shibka's hash
format omits the cost parameters (§2), so every existing password would fail to
verify. A lazy rehash-on-login scheme doesn't escape it either, because verifying
the old hash *at login time* is itself the expensive step.

Therefore: **Workers Paid, $5/mo**, which is account-wide and covers both Workers
and Hyperdrive. Confirmed against Cloudflare's pricing docs:

- Free: 10 ms CPU/invocation, 100k requests/day.
- Paid: $5/mo minimum, 30 s CPU/invocation default (5 min max), 10M requests/mo.
- Hyperdrive: included on **both** plans at no extra cost.

`node:crypto`'s `scrypt` **is** supported on Workers under `nodejs_compat`
(enabled by default since 2026-08-04), so **existing password hashes remain
valid** and no user is forced to reset.

## 6. Shared code change — request-scoped DB clients

Both apps currently build their database handle as a lazy module-level singleton
(`let _db = null` behind a `getDb()`, wrapped in a `Proxy` in schedule's case).
That pattern assumes a long-lived process holding a connection pool.

On Workers the Hyperdrive **connection string is only reachable via the `env`
argument** passed into the `fetch` handler, so it does not exist at module scope.
Both apps must therefore construct their client **per request** from
`env.HYPERDRIVE.connectionString`:

- **shibka:** `server/db.js` — the `pg` `Pool` and the `sslmode`/`channel_binding`
  URL-stripping logic both go away; Hyperdrive supplies a clean local
  connection string and handles TLS to Neon itself.
- **schedule:** `src/db/index.ts` — the `Proxy` indirection is replaced by
  reading the binding from the Cloudflare request context (via OpenNext's
  `getCloudflareContext()`). `postgres.js` should be configured with
  `prepare: false`, since prepared statements are not safe across a transaction
  pooler.

Both apps' comments about "exactly one container instance" and "a tiny pool
against a scale-to-zero DB" become false once on Workers and must be rewritten so
they don't mislead later readers.

## 7. Per-app design

### 7.1 Shibka

| Concern | Approach |
|---|---|
| Static shell (`index.html`, `leaderboard.html`, `css/`, `js/`, `vendor/`, `assets/`, `sw.js`, `manifest.webmanifest`) | Workers Assets, bound to the same Worker as the API |
| HTTP routing | Express 4 → **Hono**. Its router is Express-shaped, so the 7 handlers port nearly line-for-line |
| Database | Neon **unchanged**; Hyperdrive binding + `pg`, request-scoped per §6 |
| Passwords | `node:crypto` `scrypt` via `nodejs_compat` — unchanged hashes |
| Sessions | Unchanged. HMAC token, httpOnly cookie; `SESSION_SECRET` moves to a Worker secret |
| Rate limiting | The in-memory `Map` cannot survive ephemeral, distributed isolates. Replace with Cloudflare's Rate Limiting binding, falling back to a Durable Object if the binding's semantics don't fit. **Exact mechanism to be settled during planning.** |
| `/healthz` | Retained; no longer consumed by Caddy, still useful for smoke tests |
| Migrations | `migrate.js` runs from a local `wrangler`/CI step, not on boot — Workers have no startup hook |

The service worker (`sw.js`) is network-first and self-updating, so the PWA picks
up new deploys without manual cache-busting.

### 7.2 Schedule

| Concern | Approach |
|---|---|
| Framework | `@opennextjs/cloudflare` — wraps the real Next.js build output, so actual Next.js 15 runs. Cloudflare frames it as the path for existing apps, which is precisely schedule's situation |
| Database | Neon **unchanged**; Hyperdrive binding + `postgres.js`, request-scoped per §6 |
| Schema | **Unchanged** (`src/db/schema.ts`, `drizzle/0000_noisy_spitfire.sql`) |
| Auth | The hand-rolled Drizzle adapter in `src/auth.ts` is plain async DB calls, so it is unaffected beyond the driver's request scoping. `session: { strategy: "database" }` retained; **users stay signed in** |
| Middleware caveat | The known "`cookies()` from `next/headers` is Node-only and breaks in Workers middleware" issue **does not apply** — schedule has no `middleware.ts` |
| Secrets | `DATABASE_URL` is replaced by the Hyperdrive binding. `AUTH_SECRET`, `AUTH_GITHUB_*`, `AUTH_GOOGLE_*` → Worker secrets. `AUTH_URL` unchanged (same domain). `AUTH_TRUST_HOST` no longer needed once Caddy is gone |
| Startup migration | `scripts/migrate.mjs` currently runs on container boot; becomes a CI step |
| Backups | Neon's history retention already covers this; nothing container-side to preserve |

## 8. Cutover and decommission

Per app: deploy to a `*.workers.dev` URL → smoke-test → add the custom domain →
move DNS → verify → remove the Caddy site block.

**Sequencing: shibka first.** It is the lower-risk app and proves the entire
pipeline — account setup, Workers Paid, Hyperdrive, Workers Assets, custom
domains, DNS cutover, and CI — before that pipeline is applied to the harder
Next.js migration.

Because both apps read the same Neon databases before and after, **the old EC2
containers and the new Workers can serve concurrently**. Cutover is a DNS change,
and rollback is a DNS change back — there is no data divergence to reconcile.
This makes the whole migration materially safer than it would have been with a
database move.

Decommission, only once **both** apps are verified live on Workers:

1. Delete both `sites/*.caddy` blocks; archive the `avegancafe_lb` repo.
2. Retire both `.github/workflows/deploy.yml` SSH deploy workflows and their
   secrets/deploy keys (including the `DATABASE_URL` GitHub secret and the EC2
   SSH key); replace with `wrangler deploy` CI.
3. Terminate the EC2 instance; delete its EBS volume; release the Elastic IP.
4. Delete stale `deploy/` Docker/Caddy/compose assets from both repos, plus
   shibka's `docker-compose.yml`, and update `DEPLOY.md` + both READMEs, which
   currently document the EC2 topology.

## 9. Testing

- Schedule's existing vitest suites (`irv.test.ts`, `availability.test.ts`,
  `authz.test.ts`, `validate-response.test.ts`, `poll.test.ts`,
  `route.test.ts`) must stay green. The winner/IRV logic is pure and
  driver-independent, so it should be unaffected — a good regression signal.
- Local development for both apps moves to `wrangler dev` with a local
  Hyperdrive binding pointed at the existing dev Postgres containers.
- Manual smoke checklist before each DNS cutover:
  - **Shibka:** signup, login with a **pre-existing** account (proves scrypt
    hashes survived), score submission, leaderboard paging and search, logout.
  - **Schedule:** confirm an **existing session is still valid**, GitHub and
    Google sign-in, create both poll modes, respond via a share link as an
    anonymous participant, close a poll and confirm the IRV winner, archive.

## 10. Risks

| Risk | Mitigation |
|---|---|
| OpenNext gaps on Next.js 15 features schedule uses (server actions in `poll/[pollId]/actions.ts`, `opengraph-image.tsx`/`twitter-image.tsx` dynamic OG generation) | Deploy to `workers.dev` and exercise the full smoke checklist before touching DNS. OG image generation is the most likely casualty — verify explicitly |
| Custom-font loading in `opengraph-image.tsx` (`LondrinaSolid-*.ttf` imported from `src/app/`) | Verify font reads work under Workers' bundling; may need an asset binding |
| `postgres.js` prepared statements against a pooler | Configure `prepare: false` (§6) |
| Rate-limiting semantics differ from the current in-memory limiter | Accepted: the existing limiter already resets on every deploy and is per-process, so it is weak today. Any distributed replacement is an improvement |
| scrypt CPU on Workers Paid | 30 s default CPU ceiling vs ~100 ms actual — large margin |
| DNS cutover downtime | Low TTL ahead of the change; Workers custom domains provision certs before traffic moves. Rollback is a DNS revert (§8) |
| Local checkout drift (this bit us once already) | Re-sync both repos against `origin/main` before starting implementation |

## 11. Out of scope

- Any feature or UI change to either app.
- Refactoring beyond what the migration requires.
- Any database migration, schema change, or engine change.
- Adding a CSP to schedule (still deferred, as `next.config.ts` documents).
