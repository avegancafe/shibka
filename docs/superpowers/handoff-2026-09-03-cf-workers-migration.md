# Handoff — Cloudflare Workers migration (shibka + schedule)

**Date:** 2026-09-03
**From:** session that ported shibka's API to a Worker
**Spec:** `shibka/docs/superpowers/specs/2026-08-31-serverless-migration-design.md`
**Plan artifact:** https://claude.ai/code/artifact/fbd36b9e-719b-4076-8803-3199df4cf06c
**Tracker:** `~/workspace/.beads` (prefix `ws-`) — NOT a per-repo tracker

> **Location note.** This file does not live in a J2 `_context/<date>-<slug>/`
> folder, because these are personal repos with their own convention. It sits
> beside the migration spec in `shibka/docs/superpowers/`.

---

## 1. The goal in one line

Retire the shared EC2 box (`avegancafe_bot_nemoclaw`, `54.82.52.150`) that hosts
**shibka** and **schedule** behind a Caddy proxy, moving both to Cloudflare
Workers. Cost: ~$18–25/mo → ~$5/mo. Caddy routes only these two apps, so once
both move the instance can be terminated outright.

**This is a pure compute move.** Both apps are already on Neon Postgres, so there
is no database workstream: no schema change, no data migration, no maintenance
window. Old containers and new Workers read the same databases, so cutover and
rollback are both just DNS changes.

## 2. State of play

`ws-502` (shibka) is 4/6 done. `ws-17b` (schedule) and `ws-azw` (decommission)
have not been started.

| Bead | State |
|---|---|
| `ws-502.1` Workers Paid + shibka Hyperdrive | ✅ closed |
| `ws-502.2` Port Express API to Hono Worker | ✅ closed, verified live |
| `ws-502.3` Game shell on Workers Assets | ✅ closed |
| `ws-502.4` Request-scoped pg via Hyperdrive | ✅ closed, verified live |
| `ws-502.5` Replace in-memory rate limiter | ⬜ **ready** |
| `ws-502.6` Cut shibka DNS over | ⬜ blocked by `.5` |
| `ws-17b.4` Create schedule Hyperdrive config | ⬜ **ready** |
| `ws-17b.1` Adopt OpenNext adapter | ⬜ **ready** |
| `ws-17b.2` Request-scoped postgres.js | ⬜ blocked by `17b.4` |
| `ws-17b.3` Cut schedule DNS over | ⬜ blocked by `17b.1`, `17b.2` |
| `ws-azw.1/.2/.3` Decommission | ⬜ blocked by both cutovers |

**Git:** branch `cf-workers-migration` in `shibka`, 3 commits ahead of
`origin/main`, **not pushed**. Uncommitted: a `.gitignore` edit that is Kyle's,
not ours — leave it. `shibka/.beads/` is deliberately untracked (see its
`.claude/CLAUDE.md`); never stage it.

## 3. Hard-won facts — do not rediscover these

Each of these cost real time. They are also recorded on the relevant beads.

### 3.1 wrangler credentials are under XDG
`wrangler whoami` reports **"not authenticated"** from a shell that doesn't set
`XDG_CONFIG_HOME`, because the OAuth token lives at
`~/.config/.wrangler/config/default.toml`, not `~/Library/Preferences/.wrangler/`.

```bash
export XDG_CONFIG_HOME="$HOME/.config"   # before ANY wrangler command
```

Without this you will wrongly conclude Kyle needs to run `wrangler login`. He
does not — the account is authenticated and on Workers Paid.

### 3.2 Hyperdrive caches SQL responses by default, and it breaks these apps
Observed live on shibka: after a profile rename and a score submit, `/api/me`
kept returning the **stale** user row while `/api/leaderboard` (a differently
worded query) returned the new one — the same request contradicting itself. A
player would submit a score and watch their best not change.

```bash
wrangler hyperdrive update <id> --caching-disabled
```

**This setting lives on Cloudflare, not in the repo.** Recreating a config
silently reintroduces the bug. Both apps read their own writes immediately
(shibka: `POST /api/score` → `GET /api/me`; schedule: close a poll → render the
winner), so schedule's config needs the same treatment. Verify with
`wrangler hyperdrive list`.

### 3.3 Hyperdrive takes Neon's DIRECT connection string
Not the `-pooler` host. Hyperdrive *is* the pooler; pointing it at Neon's
PgBouncer stacks two. Cloudflare's Neon guide says to uncheck the pooling
checkbox. shibka's config correctly uses `ep-damp-flower-aqvaql53...` (no
`-pooler`).

### 3.4 Workers forbids randomness (and async I/O) in global scope
`randomBytes()` at module scope throws *"Disallowed operation called within
global scope"* and the Worker refuses to start. Node allows it, so **unit tests
pass and `wrangler deploy --dry-run` succeeds** — only a real edge deploy catches
it. This bit us on `DUMMY_HASH`; it is now a fixed literal.

**Lesson for the next session: a green dry-run proves nothing about startup.**
Always boot with `wrangler dev --remote` before claiming a Worker works.

### 3.5 The local `schedule` checkout is 3 commits behind `origin/main`
This already caused one wrong plan: the stale checkout used `better-sqlite3`, so
an earlier draft proposed migrating to Cloudflare D1. Commit `5d36b63` had
already moved schedule to **Neon Postgres** with `pgTable` + `postgres.js`.

```bash
git -C ~/workspace/schedule pull   # DO THIS FIRST
```

Do not trust the working tree as the source of truth. Verify against
`origin/main`.

### 3.6 Workers Paid is required, and why
Free caps CPU at 10ms/invocation; shibka's scrypt burns 50–100ms, so logins would
fail while gameplay worked. The cost params are not stored in the hash string, so
N cannot be lowered without invalidating every existing password. Already paid —
just don't "optimize" back to free.

### 3.7 Assets directory is an allowlist by layout
`public/` holds the game and nothing else. Pointing `assets.directory` at the
repo root would publish every top-level file, `.git` and `node_modules` included.
`.assetsignore` did not reliably filter. Keep new static files in `public/`.

## 4. Shibka's shape now

```
wrangler.jsonc          Worker config; Hyperdrive + Assets bindings, heavy comments
public/                 the game — index.html, css/, js/, vendor/, assets/, sw.js
public/_headers         CSP + Permissions-Policy for ASSET responses only
server/worker.js        Hono app: 7 routes + /healthz, exports helpers for tests
server/db.js            createDb(env) — per-request pg client from Hyperdrive
server/worker.test.js   13 tests: session tokens, scrypt, validation
server/migrate.js       ESM, runs from CI over DATABASE_URL (not Hyperdrive)
.dev.vars               gitignored; throwaway SESSION_SECRET for local dev
```

Deleted: `server/server.js` (the Express app), `server/package.json`. The root
`package.json` is new and is now the only one.

Production `SESSION_SECRET` is already set as a Worker secret. `.dev.vars` holds
a *different*, throwaway value for local dev — that is intentional.

### Verified live (via `wrangler dev --remote` against real Neon)
healthz · signup · login incl. case-insensitive username · wrong-password 401 ·
unknown-user constant-time 401 · score submit · profile rename · leaderboard
paging and search · logout · `/api/*` 404 · static asset serving.

## 5. What is left, and who can do it

### Do these autonomously — no Kyle needed
- **`ws-502.5`** rate limiter. The old one was a process-local `Map` + a
  `setInterval` sweep; neither survives ephemeral isolates. Use Cloudflare's Rate
  Limiting binding, or a Durable Object if the binding can't express the windows
  (signup 10/15min, login 20/15min). Keep the `Retry-After` header. **This is the
  last thing gating shibka's cutover.** Note the existing limiter is already weak
  (resets every deploy, per-process), so any distributed replacement is a strict
  improvement — don't gold-plate it.
- **`ws-17b.4`** schedule's Hyperdrive config. wrangler is authenticated, so this
  needs no human: get the direct string from Neon project
  `sparkling-forest-14786897`, create the config, **disable caching**, wire the
  binding.
- **`ws-17b.1`** OpenNext adapter, **`ws-17b.2`** postgres.js request scoping
  (set `prepare: false` — prepared statements aren't safe across a pooler).
- **`ws-azw.3`** doc cleanup, at least the parts not describing live infra.
- All local verification: `npm test`, `wrangler dev --remote`, smoke curls.

### Stop and ask Kyle — these are outward-facing or destructive
- **Any `wrangler deploy` to a real domain**, and both DNS cutovers
  (`ws-502.6`, `ws-17b.3`).
- **`ws-azw.1`** archiving `avegancafe_lb`, **`ws-azw.2`** terminating EC2 /
  deleting the EBS volume / releasing the Elastic IP.
- **`git push`** or opening PRs. Nothing has been pushed yet.
- **Any production `DELETE`/`UPDATE`** against Neon. (A test user was created and
  removed during verification, with Kyle's explicit approval each way.)

## 6. Conventions that bite

- **Beads is the tracker.** No TodoWrite, no markdown checklists. Commit on every
  status transition, and `bd export -o .beads/issues.jsonl` before declaring done.
- **`~/workspace` must never become a git repo.** It is a container of repos. The
  beads tracker there is intentionally *not* version-controlled — Kyle declined a
  `git init` for it. Don't re-offer.
- **Don't `bd close` a bead you couldn't verify.** Beads will refuse to close
  something blocked; that's a feature. `--force` was deliberately not used.
- Shibka's `.claude/CLAUDE.md` still documents the **EC2/Caddy/docker topology as
  current**. It is loaded as context every session and will actively mislead you
  until `ws-azw.3` lands.

## 7. Suggested order

1. `ws-502.5` → shibka is then code-complete and cutover-ready (ask before cutting).
2. `git -C ~/workspace/schedule pull`, then `ws-17b.4` → `ws-17b.1` → `ws-17b.2`.
3. Park at both cutovers and hand back to Kyle.

That sequence finishes every piece of work that doesn't need him.
