---
name: wt-merge
description: Lists, resolves current-conversation worktrees via this, automatically rebases on conflict, squash-merges (single or autonomous sequential batch via all), version-bumps, runs automated impact-scoped merge verification (or full pre-push verification when push is requested), commits, and cleans up local wt/<slug> worktrees into main with automatic Cargo GC (rolling back main cleanly to HEAD on failure), or discards them safely. Triggered by /wt-merge [list | all [push] | this [push] | <slug> [push] | discard <slug|this>].
---

# Worktree Merge and Cleanup Workflow (`/wt-merge`)

Trigger: `/wt-merge [list | all [push] | this [push] | <slug> [push] | discard <slug|this>]`. Authorizes squash-merging local `wt/<slug>` into `main` (auto-rebasing on conflict), commit-time bumps, verification (`--changed --mode merge` or `--push`), commit, cleanup, and Cargo GC. `/wt-merge all [push]` runs Mode 4 ([batch-merge.md](references/batch-merge.md)).

## Guardrails, `this` Resolution, and Title Lifecycle
- **Branch safety & rollback:** Never push `wt/<slug>` or touch branches outside `wt/` (`scripts/wt.sh`); keep `main` clean between merges. On verify/staging failure, run `scripts/wt.sh rollback-main` (never edit prod code on `main`); auto-repair mechanical failures in `<worktree>` (max `2` passes), escalating design/security/dep/UX choices while restoring `review`.
- **Review-only merge gate:** Merge ONLY `REVIEW` worktrees in Mode 3 (`WT: REVIEW:` / `WTC: REVIEW:` via `scripts/wt.sh preflight-merge <slug> --require-review`) and Mode 4 (`all`, strictly `WT: REVIEW:` via `scripts/wt.sh ready-list`). Reject `ANALYZE`, `DRAFT`, `BUILDING`, `MERGING`, unmarked, unbound, or active-turn worktrees without mutating `main` or titles.
- **Unambiguous `this` resolution:** Run `scripts/wt.sh resolve-this` BEFORE mutating `main` or titles: `1` bound active `wt/<slug>` -> use it; `> 1` -> fail closed listing slugs; `0` (or no `ANTIGRAVITY_CONVERSATION_ID`) -> use ONLY if conversation unambiguously identifies strictly `1` active `wt/<slug>` in `scripts/wt.sh list`, else fail closed and show `scripts/wt.sh list`.
- **Title lifecycle (`scripts/wt.sh title`, silent no-op outside Antigravity):** Mode 3 starts with `title merging --slug <slug>` (`WT(C): MERGING:`), rollback restores `title review --slug <slug>`, cleanup/discard strips prefix (`title clear` if already removed). Mode 4 holds `title merging-all --title "<short summary>"` and uses `--origin-only` per item.

## Mode 1 (`list`) & Mode 2 (`discard <slug|this>`)
- **`list` / no args:** Run `scripts/wt.sh list`. Stop on `list`, `0`, or `> 1` worktrees; if no args and `1` worktree exists, run `scripts/wt.sh status <slug>` and ask confirmation first.
- **`discard <slug|this>`:** Resolve `this` via `resolve-this` (fail closed if ambiguous), inspect `status <slug>`, and run `scripts/wt.sh discard <slug>` (ask before `--force` on dirty tree; never touch `main`).

## Mode 3: `<slug|this> [push]` (Squash-Merge, Verify, Commit, Cleanup)
1. **Resolve, REVIEW gate, mark merging & remote:** Resolve `this` if given; run `scripts/wt.sh preflight-merge <slug> --require-review` BEFORE mutating titles; mark `scripts/wt.sh title merging --slug <slug>`. With `push`, verify `git remote get-url origin` (restore `title review` and abort if missing).
2. **Squash-merge & auto-rebase:** Run `scripts/wt.sh merge-squash <slug>`.
   - **On conflict (in `<worktree>`):** Record `orig_base="$(git merge-base main "wt/<slug>")"`, run `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase main`, resolve stops (`diff --name-only --diff-filter=U`), `git add`, `rebase --continue` (`--skip` if empty). On incompatible design/contract choices: `rebase --abort`, restore `title review --slug <slug>`, keep `main` clean, and present options.
   - **Bidirectional drift check & verify (max `2` passes):** Check `git -C "<worktree>" diff main...HEAD` against `orig_base..main` for removed/migrated symbols; fix drift in `<worktree>`. Verify in `<worktree>` (on target-cache collision, `touch` `lib.rs` + `integration.rs` or `unset CARGO_TARGET_DIR`):
     ```bash
     cd "<worktree>" && CARGO_TARGET_DIR="../stratomicon-wt/.target" timeout 360 bash scripts/verify.sh --changed --since main --memory-cap 14G
     ```
     Commit unambiguous fallout on `wt/<slug>` ([commit/SKILL.md](../commit/SKILL.md) Step 4), then re-run `merge-squash <slug>`. On `0` commits ahead or empty staged diff, restore `title review` and ask whether to `discard`.
3. **Minor version bump ([commit/SKILL.md](../commit/SKILL.md) Step 2):** Preview `python3 -B scripts/bump-versions.py --staged --json`, verify behavioral changes, then `--apply` (rebuild `pdf_toolkit.wasm` if bumped).
4. **Verify on `main`:** Local: `timeout 360 bash scripts/verify.sh --changed --mode merge --memory-cap 14G`. With `push`: `timeout 900 bash scripts/verify.sh --push --memory-cap 16G` (`v3` stamp). On failure: `scripts/wt.sh rollback-main`; escalate (`title review`) on design choices or after `2` passes; fix mechanical errors (Clippy/fmt/rules, stale version mirrors via unquoted `X\.Y\.Z` grep across `crates/`/`plugins/`) in `<worktree>` and retry Steps 2-4.
5. **Stage, commit & cleanup:** `git add -A`, enforce [commit](../commit/SKILL.md) Step 4 (on violation: `rollback-main` + `title review`), commit (`-m "Versions: ..."` if bumped), then `scripts/wt.sh cleanup <slug>` (removes worktree/branch, strips title, runs `cargo-gc.py`).
6. **Push & report:** With `push`, run `git push origin main` (`pre-push` hook reuses stamp). Report `git log -n 1 --oneline`, rebase/repair notes, bumped versions, verify mode, cleanup/GC, `git status -sb`, and `scripts/wt.sh list`.

## Mode 4: `all [push]`
Read [references/batch-merge.md](references/batch-merge.md) before executing `/wt-merge all` or `/wt-merge all push`.
