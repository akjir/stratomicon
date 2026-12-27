---
name: wt-merge
description: Lists, automatically rebases on conflict, squash-merges, version-bumps, fully verifies, commits, and cleans up local wt/<slug> worktrees into main (rolling back main cleanly to HEAD on failure), or discards them safely. Triggered by /wt-merge [list | <slug> [push] | discard <slug>].
---

# Worktree Merge and Cleanup Workflow (`/wt-merge`)

Trigger: `/wt-merge [list | <slug> [push] | discard <slug>]`.

Invoking `/wt-merge <slug>` is the explicit instruction to squash-merge local branch `wt/<slug>` into `main` (automatically rebasing `wt/<slug>` onto `main` inside its worktree if conflicts occur), apply commit-time architectural minor version bumps, run full `scripts/verify.sh` on `main`, commit cleanly on `main` (pushing `main` only when `push` is specified), and delete the temporary worktree and local `wt/<slug>` branch.
- Never push any `wt/<slug>` branch to any remote.
- Never touch or delete branches outside the `wt/` prefix (enforced by `scripts/wt.sh`).
- On verification failure or staging-guard failure, restore `main` cleanly back to HEAD via `scripts/wt.sh rollback-main` and keep `wt/<slug>` and its worktree intact for fixes.

## Mode 1: `list` (or No Arguments)
1. Run `scripts/wt.sh list`.
2. If `list` was requested, or 0 or more than 1 `wt/*` worktree exists, print the output and stop without mutating anything.
3. If no arguments were passed and exactly 1 `wt/*` worktree exists, run `scripts/wt.sh status <slug>`, present the summary, and ask the user to confirm merging `<slug>` before mutating `main`.

## Mode 2: `discard <slug>`
1. Inspect `scripts/wt.sh status <slug>` (when the branch exists) so the removed work is visible in the report.
2. Run `scripts/wt.sh discard <slug>`.
3. If the worktree has uncommitted files, `scripts/wt.sh` exits non-zero and lists them; ask the user for explicit confirmation before running `scripts/wt.sh discard <slug> --force`. Never touch `main`.

## Mode 3: `<slug> [push]` (Squash-Merge into `main`, Verify, Commit, Cleanup)
1. **Remote Check (only if `push`):** Verify `git remote get-url origin` succeeds; abort before mutating anything if `origin` is missing.
2. **Pre-Flight and Squash-Merge:**
   - Run `scripts/wt.sh merge-squash <slug>`. This enforces: primary repo is on `main` and completely clean, `wt/<slug>` exists with no upstream tracking branch, the worktree is clean, and at least 1 commit is ahead of `main`; then executes `git merge --squash wt/<slug>`.
   - **If conflicts occur (automatic worktree rebase and resolution):** `scripts/wt.sh merge-squash` restores `main` cleanly (`git reset --merge` and `git clean -fd`) and lists the conflicting files while keeping `wt/<slug>` intact in `<worktree>`. Automatically resolve conflicts inside `<worktree>` before retrying the squash-merge:
     1. Run `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase main`.
     2. On each rebase conflict stop, inspect unmerged paths via `git -C "<worktree>" diff --name-only --diff-filter=U` and review both `main` and `wt/<slug>` changes.
     3. Edit each conflicted file in `<worktree>` to preserve both `main` and `wt/<slug>` behavior, documentation, and tests cleanly, verify zero conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) remain, stage resolved files with `git -C "<worktree>" add <paths>`, and continue via `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase --continue` (or `git -C "<worktree>" rebase --skip` if a rebased commit becomes empty). Repeat until the rebase completes.
     4. **Ambiguity safety guard:** If a conflict involves genuinely incompatible architectural, contract, or behavioral choices that cannot be resolved unambiguously without user input (or if rebase fails unexpectedly), run `git -C "<worktree>" rebase --abort`, leave `main` clean and `wt/<slug>` intact, and stop to report the conflicting options to the user.
     5. Once `<worktree>` is clean after rebase (`git -C "<worktree>" status --short` is empty), re-run `scripts/wt.sh merge-squash <slug>` on `main` and proceed directly to Step 3 (if `wt/<slug>` is now 0 commits ahead of `main` because `main` already includes all changes, stop without mutating `main` and ask whether to run `/wt-merge discard <slug>`).
   - **If the squashed diff is empty (`git diff --cached --quiet`):** Stop without creating an empty commit on `main`; inform the user and ask whether to run `/wt-merge discard <slug>`.
3. **Architectural Minor Version Bump (Commit Time Only):**
   - Inspect the squashed diff on `main` (`git status --porcelain` and `git diff --cached --stat`).
   - Apply the exact rules in `.agents/skills/commit/SKILL.md` Step 2: bump modified existing crates/plugins `0.X.0` -> `0.(X+1).0` on architectural, contract, or behavioral production changes (keeping `stratomicon-app` aligned when `stratomicon-core` or `frontend/` changes); rebuild PDF WASM via `scripts/build-plugin-wasm.sh` when `plugins/core/app-pdf/wasm/` changed; sync `Cargo.toml`, `tauri.conf.json`, `frontend/index.html`, `frontend/views/vault.js`, `README.md`, `docs/codebase-map.md` Section 1.2, and bundled Core plugin assertions in `crates/stratomicon-plugin/tests/plugin_system.rs` as required. Skip bumps for pure documentation, comment, formatting, or test-only changes.
4. **Full Verification on `main`:**
   - Run the complete verification gate in the primary `main` checkout with OS `timeout` and `NotificationTimeoutSeconds`:
     ```bash
     timeout 900 scripts/verify.sh
     ```
   - **On non-zero exit (mandatory clean rollback):** Do **not** commit and do **not** remove the worktree or `wt/<slug>`. Immediately run `scripts/wt.sh rollback-main` to restore `main` cleanly to HEAD (preserving gitignored `build/` and `target/`). Report the exact verification failure and tell the user `wt/<slug>` remains intact in `../stratomicon-wt/<slug>` for fixes (`/wt-task continue <slug> ...`).
5. **Stage and Commit on `main`:**
   - Run `git add -A`, then inspect `git status --short` and `git diff --cached --stat`.
   - Enforce the exact artifact/secret staging guard from `.agents/skills/commit/SKILL.md` Step 4 (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`, `.stratomicon/`, `*.sqlite3`, vault or global `config.nom` outside `plugins/**/rulesets/`, `.env`, private keys, credentials). If violated, immediately run `scripts/wt.sh rollback-main`, keep `wt/<slug>` intact, and report the offending paths.
   - Choose a concise factual imperative English subject (`P-LANG-RULES`). When Step 3 bumped versions, include all bumped crate and plugin versions in the commit body (`Versions: ...`).
   - Run `git commit -m "<subject>"` (with `-m "<body-line>"` when versions changed).
6. **Cleanup Temp Worktree and Local Branch (Only After Commit Succeeds):**
   - Run `scripts/wt.sh cleanup <slug>`. This verifies `main` is clean, removes `../stratomicon-wt/<slug>`, prunes worktrees, deletes local branch `wt/<slug>`, and preserves `../stratomicon-wt/.target`.
7. **Push (Only if `push`):**
   - Run `git push origin main` (never push `wt/<slug>`).
8. **Report:**
   - Report `git log -n 1 --oneline`, resolved rebase conflicts (if any), bumped versions (if any), cleanup confirmation, `git status -sb`, and `scripts/wt.sh list`.
