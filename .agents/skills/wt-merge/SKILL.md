---
name: wt-merge
description: Lists, automatically rebases on conflict, squash-merges (single or autonomous sequential batch via all), version-bumps, runs automated impact-scoped merge verification (or full pre-push verification when push is requested), commits, and cleans up local wt/<slug> worktrees into main with automatic Cargo GC (rolling back main cleanly to HEAD on failure), or discards them safely. Triggered by /wt-merge [list | all [push] | <slug> [push] | discard <slug>].
---

# Worktree Merge and Cleanup Workflow (`/wt-merge`)

Trigger: `/wt-merge [list | all [push] | <slug> [push] | discard <slug>]`.

Authorizes squash-merging local `wt/<slug>` into `main` (auto-rebasing in `<worktree>` on conflict), commit-time bumps, verification (`--changed --mode merge`, or `--push`), commit, cleanup, and Cargo GC. `/wt-merge all [push]` runs Mode 4 ([batch-merge.md](references/batch-merge.md)).

## Guardrails & Title Lifecycle
- **Branch safety:** Never push `wt/<slug>`; never touch branches outside `wt/` (`scripts/wt.sh`). Keep `main` clean between merges.
- **Fail-closed rollback:** On verify or staging failure, run `scripts/wt.sh rollback-main` (never edit prod code on `main`). Auto-repair mechanical failures in `<worktree>` (max `2` passes); escalate on design/security/dep/UX choices while restoring `ready`.
- **Title lifecycle (`scripts/wt.sh title`, silent no-op outside Antigravity):**
  - Start Mode 3: `title merging --slug <slug>` -> `WT(C): MERGE: RUN: <Title>`.
  - Abort / rollback with open worktree: `title ready --slug <slug>` -> `WT(C): MERGE: <Title>`.
  - Cleanup / discard: `cleanup <slug>` or `discard <slug>` strips prefix (`title clear` if already removed).
  - Mode 4 (`all`): runner holds `WT: MERGE: RUN:` and passes `--origin-only` per item.

## Mode 1 (`list`) & Mode 2 (`discard <slug>`)
- **`list` / no args:** Run `scripts/wt.sh list`. Stop on `list`, `0`, or `> 1` worktrees. If no args and exactly `1` worktree exists, run `scripts/wt.sh status <slug>` and ask confirmation before mutating `main`.
- **`discard <slug>`:** Inspect `scripts/wt.sh status <slug>` and run `scripts/wt.sh discard <slug>`. If uncommitted files fail exit, ask explicit confirmation before `--force`. Never touch `main`.

## Mode 3: `<slug> [push]` (Squash-Merge, Verify, Commit, Cleanup)
1. **Mark running & remote:** Run `scripts/wt.sh title merging --slug <slug>`. With `push`, verify `git remote get-url origin` (restore `title ready` and abort if missing).
2. **Squash-merge & auto-rebase:** Run `scripts/wt.sh merge-squash <slug>` (checks clean `main`, untracked local `wt/<slug>`, clean worktree, `>= 1` commit ahead, then `git merge --squash`).
   - **On conflict (in `<worktree>`):** Record `orig_base="$(git merge-base main "wt/<slug>")"` and run `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase main`. Resolve stops (`diff --name-only --diff-filter=U`), `git add`, and `rebase --continue` (`--skip` if empty).
   - **Conflict ambiguity guard:** On incompatible design/contract choices, run `git -C "<worktree>" rebase --abort`, restore `title ready`, leave `main` clean, and present options.
   - **Bidirectional drift check:** Inspect three-dot `git -C "<worktree>" diff main...HEAD`: grep `orig_base..main` for symbols removed/renamed by `wt/<slug>`, and grep `main...HEAD` for symbols migrated by `orig_base..main`. Fix drift in `<worktree>`.
   - **Rebase verification (max `2` repair passes):** Verify in `<worktree>` (on target-dir cache collision, `touch` `crates/<crate>/src/lib.rs` + `crates/<crate>/tests/integration.rs`, or `unset CARGO_TARGET_DIR`):
     ```bash
     cd "<worktree>" && CARGO_TARGET_DIR="../stratomicon-wt/.target" timeout 360 bash scripts/verify.sh --changed --since main --memory-cap 14G
     ```
     Commit any unambiguous fallout on `wt/<slug>` ([commit/SKILL.md](../commit/SKILL.md) Step 4), then re-run `scripts/wt.sh merge-squash <slug>`. If `0` commits ahead or empty `git diff --cached`, restore `title ready` and ask whether to `/wt-merge discard <slug>`.
3. **Commit-time minor version bump ([commit/SKILL.md](../commit/SKILL.md) Step 2):** Preview `python3 -B scripts/bump-versions.py --staged --json`, verify behavioral changes, then run `--apply` (rebuild `pdf_toolkit.wasm` if bumped) before verification.
4. **Verify on `main`:**
   - **Local:** `timeout 360 bash scripts/verify.sh --changed --mode merge --memory-cap 14G`
   - **Pre-push (`push`):** `timeout 900 bash scripts/verify.sh --push --memory-cap 16G` (reuses `v3` stamp)
   - **On failure:** Run `scripts/wt.sh rollback-main`. Escalate (`title ready`) on design choices or after `2` passes. For mechanical errors (Clippy/fmt/rules, stale version mirrors: grep unquoted `X\.Y\.Z` across `crates/` and `plugins/`), fix and commit in `<worktree>`, then retry Steps 2-4.
5. **Stage, commit & cleanup:** Run `git add -A`, enforce [commit](../commit/SKILL.md) Step 4 (on violation: `rollback-main` + `title ready`), commit concisely (`-m "Versions: ..."` if bumped), then run `scripts/wt.sh cleanup <slug>` (removes worktree/branch, strips title, runs `cargo-gc.py`).
6. **Push & report:** With `push`, run `git push origin main` (`pre-push` hook reuses stamp). Report `git log -n 1 --oneline`, rebase/repair notes, bumped versions, verification mode, cleanup/GC, `git status -sb`, and `scripts/wt.sh list`.

## Mode 4: `all [push]`
Read [references/batch-merge.md](references/batch-merge.md) before executing `/wt-merge all` or `/wt-merge all push`.
