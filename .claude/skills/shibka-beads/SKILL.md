---
name: shibka-beads
description: Use whenever working with beads / bd in the Shibka repo — any mention of "bd", "beads", "what's next", adding a task/epic, or issue tracking here. Explains that Shibka's issues live in the WORKSPACE-level tracker at ~/workspace/.beads (not in this repo), how to point bd at it, and the shibka- ticket ID structure (epics + .N children). Complements the global Beads Issue Tracking skill with repo-specific facts.
---

# Beads in the Shibka repo

This repo tracks all non-trivial work in **beads** (`bd`). Follow the global
*Beads Issue Tracking* workflow for the session loop (`bd prime`, `bd ready`,
create/claim/close, the push-to-remote completion flow); the facts below are the
**Shibka-specific** bits that workflow doesn't know.

## First: the tracker is NOT in this repo

Shibka's issues live in the **workspace-level** tracker at `~/workspace/.beads`.
There is no `shibka/.beads/` any more — all 63 issues were merged upward (IDs
intact) so cross-repo work like the Cloudflare Workers migration, which spans
`shibka`, `schedule` and `avegancafe_lb`, sits in one dependency graph.

That tracker holds two ID prefixes:

- **`shibka-`** — this repo's own work (epics like `shibka-bjr` with `.N` children)
- **`ws-`** — cross-repo work

**`bd` does not walk up past the git root**, so a bare `bd list` in this repo
fails with *"no beads database found"*. `.claude/settings.json` sets `BEADS_DIR`
for Claude sessions. In a plain shell:

```bash
bd -C ~/workspace list          # or: export BEADS_DIR=~/workspace/.beads
```

Confirm it resolves (read-only):

```bash
bd -C ~/workspace stats                    # expect 80+ issues, both prefixes
bd -C ~/workspace config get export.auto   # expect: true
```

`~/workspace` is deliberately **not** a git repo, so this tracker is not
version-controlled and lives only on this machine.

## Storage & the `shibka-` ID structure

- The backend is **embedded Dolt**, and the workspace lives at
  **`~/workspace/.beads`** — outside this repo. The only human/`bv`-readable
  artifact is `~/workspace/.beads/issues.jsonl`, refreshed automatically
  (`export.auto=true`, ~5s). Nothing beads-related is committed to this repo.
- **Issue IDs are prefixed `shibka-`.** A new epic or standalone issue gets a random
  base id, e.g. `shibka-3zu`. **Child tasks created with `--parent <epic>` are
  numbered beneath it**: `shibka-3zu.1`, `shibka-3zu.2`, … — so a `.N` suffix always
  means "child of that epic". Typical epic + children:

  ```bash
  # epic (note: epics need a "## Success Criteria" section in --description)
  bd create --type epic -p 1 --title "…" \
    --description $'…\n\n## Success Criteria\n- …'
  # children (note: tasks need --acceptance so `bd lint -s all` stays green)
  bd create --parent shibka-3zu --type task -p 1 --title "…" --acceptance "…"
  bd dep add shibka-3zu.2 shibka-3zu.1   # sequence: .2 waits on .1
  ```

- Keep it lint-clean: every **task** needs `--acceptance`; every **epic** needs a
  `## Success Criteria` section. Verify with `bd lint -s all`.

## Using beads from a git worktree

Claude Code creates worktrees **under `.claude/worktrees/<name>/`**. Since the
tracker now lives at `~/workspace/.beads` — outside this repo entirely — the old
worktree subtleties no longer apply: no location inside `shibka` resolves it,
worktree or not.

Practical rules:

- **Set `BEADS_DIR` or use `-C`** from anywhere in this repo, including worktrees:

  ```bash
  bd -C ~/workspace ready         # or: export BEADS_DIR=~/workspace/.beads
  ```

  `.claude/settings.json` already sets `BEADS_DIR` for Claude sessions, so plain
  `bd …` works there.

- **Never `bd init` inside this repo or a worktree.** It would create a second,
  empty tracker and split the issue history back apart — exactly what merging
  upward was meant to fix. If `bd` says *"no beads database found"*, the fix is
  to point it at `~/workspace/.beads`, never to initialize a new one.
