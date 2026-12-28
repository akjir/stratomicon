---
name: wt-merge
description: Lists, automatically rebases on conflict, squash-merges, version-bumps, fully verifies, commits, and cleans up local wt/<slug> worktrees into main (rolling back main cleanly to HEAD on failure), or discards them safely. Triggered by /wt-merge [list | <slug> [push] | discard <slug>].
---

# Worktree Merge and Cleanup Workflow (`/wt-merge`)

Trigger: `/wt-merge [list | <slug> [push] | discard <slug>]`.

Invoking `/wt-merge <slug>` is the explicit instruction to squash-merge local branch `wt/<slug>` into `main` (automatically rebasing `wt/<slug>` onto `main` inside its worktree if conflicts occur), apply commit-time architectural minor version bumps, run full `scripts/verify.sh` on `main`, commit cleanly on `main` (pushing `main` only when `push` is specified), and delete the temporary worktree and local `wt/<slug>` branch.
- Never push any `wt/<slug>` branch to any remote.
- Never touch or delete branches outside the `wt/` prefix (enforced by `scripts/wt.sh`).
- Keep the primary `main` checkout clean between merges; never leave ad-hoc uncommitted edits (such as `/learn` skill or doc tweaks) on `main` while `wt/*` worktrees are active (when applying `/learn` updates while `wt/*` worktrees exist, check `scripts/wt.sh list` and confirm whether to commit them directly on `main` or place them inside the active `wt/<slug>` worktree).
- On verification failure or staging-guard failure, restore `main` cleanly back to HEAD via `scripts/wt.sh rollback-main` and keep `wt/<slug>` and its worktree intact for fixes (run `scripts/wt.sh title ready --slug <slug>` to restore `WT: MERGE: <Title>` from `WT: MERGE: RUN: <Title>`; do not clear to base `<Title>` while the worktree remains open).
- **Conversation title lifecycle:** At the start of Mode 3 (`<slug> [push]`), run `scripts/wt.sh title merging --slug <slug>` to set `WT: MERGE: RUN: <Title>` (on the current conversation and any recorded originating `/wt-task` conversation; silent no-op outside Antigravity). On any Mode 3 early abort or `rollback-main` where `wt/<slug>` stays open, restore `WT: MERGE: <Title>` via `scripts/wt.sh title ready --slug <slug>`. When `scripts/wt.sh cleanup <slug>` (Mode 3 Step 6) or `scripts/wt.sh discard <slug>` (Mode 2) succeeds, it automatically strips any leading `WT:`, `WT: MERGE:`, or `WT: MERGE: RUN:` prefix back to `<Title>` (leaving unrelated titles unchanged). If a merge or discard concludes without invoking `cleanup` or `discard` (for example, the branch was already removed), run `scripts/wt.sh title clear`.

## Mode 1: `list` (or No Arguments)
1. Run `scripts/wt.sh list`.
2. If `list` was requested, or 0 or more than 1 `wt/*` worktree exists, print the output and stop without mutating anything.
3. If no arguments were passed and exactly 1 `wt/*` worktree exists, run `scripts/wt.sh status <slug>`, present the summary, and ask the user to confirm merging `<slug>` before mutating `main`.

## Mode 2: `discard <slug>`
1. Inspect `scripts/wt.sh status <slug>` (when the branch exists) so the removed work is visible in the report.
2. Run `scripts/wt.sh discard <slug>` (this also strips any leading `WT:`, `WT: MERGE:`, or `WT: MERGE: RUN:` prefix from the current and originating conversation titles once the branch is removed).
3. If the worktree has uncommitted files, `scripts/wt.sh` exits non-zero and lists them; ask the user for explicit confirmation before running `scripts/wt.sh discard <slug> --force`. Never touch `main`.

## Mode 3: `<slug> [push]` (Squash-Merge into `main`, Verify, Commit, Cleanup)
1. **Mark Merge Running and Remote Check:**
   - Run `scripts/wt.sh title merging --slug <slug>` immediately when starting Mode 3 so the conversation title updates to `WT: MERGE: RUN: <Title>`.
   - **Only if `push`:** Verify `git remote get-url origin` succeeds; if `origin` is missing, restore `WT: MERGE: <Title>` via `scripts/wt.sh title ready --slug <slug>` and abort before mutating anything.
2. **Pre-Flight and Squash-Merge:**
   - Run `scripts/wt.sh merge-squash <slug>`. This enforces: primary repo is on `main` and completely clean, `wt/<slug>` exists with no upstream tracking branch, the worktree is clean, and at least 1 commit is ahead of `main`; then executes `git merge --squash wt/<slug>`.
   - **If conflicts occur (automatic worktree rebase and resolution):** `scripts/wt.sh merge-squash` restores `main` cleanly (`git reset --merge` and `git clean -fd`) and lists the conflicting files while keeping `wt/<slug>` intact in `<worktree>`. Automatically resolve conflicts inside `<worktree>` before retrying the squash-merge:
     1. Run `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase main`.
     2. On each rebase conflict stop, inspect unmerged paths via `git -C "<worktree>" diff --name-only --diff-filter=U` and review both `main` and `wt/<slug>` changes.
     3. Edit each conflicted file in `<worktree>` to preserve both `main` and `wt/<slug>` behavior, documentation, and tests cleanly, verify zero conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) remain, stage resolved files with `git -C "<worktree>" add <paths>`, and continue via `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase --continue` (or `git -C "<worktree>" rebase --skip` if a rebased commit becomes empty). Repeat until the rebase completes.
     4. **Ambiguity safety guard:** If a conflict involves genuinely incompatible architectural, contract, or behavioral choices that cannot be resolved unambiguously without user input (or if rebase fails unexpectedly), run `git -C "<worktree>" rebase --abort`, run `scripts/wt.sh title ready --slug <slug>`, leave `main` clean and `wt/<slug>` intact, and stop to report the conflicting options to the user.
     5. **Post-rebase semantic drift check and fast verification inside `<worktree>` (before touching `main`):**
        - When `wt/<slug>` removes or renames directives, fields, handlers, or APIs, grep newly landed files in `orig_base..main` inside `<worktree>` for those removed/renamed identifiers so non-conflicting semantic drift (such as newly added callers or tests on `main` still targeting a removed directive) is fixed in `<worktree>` before verification.
        - Once `<worktree>` is clean after rebase (`git -C "<worktree>" status --short` is empty), run branch-wide scoped verification inside `<worktree>` (if shared `../stratomicon-wt/.target` reuses stale binaries or collides with concurrent Rust worktrees, `touch` the affected crate's `src/lib.rs` / `tests/integration.rs` or run with `unset CARGO_TARGET_DIR` to use the worktree-local gitignored `build/cargo`):
        ```bash
        cd "<worktree>" && CARGO_TARGET_DIR="../stratomicon-wt/.target" timeout 300 scripts/verify.sh --changed --since main
        ```
        Add direct `tsc --noEmit -p jsconfig.json && tsc --noEmit -p jsconfig.strict.json` (never `npx tsc`) if JS/TS/plugin files conflicted.
     6. **Bounded rebase-fallout repair (max 2 passes, strictly inside `<worktree>`):** If Step 2.5 fails due to unambiguous rebase-integration fallout (missing import, merged union type mismatch, missing callback forwarding in a newly landed file), fix it minimally inside `<worktree>`, commit the fix on `wt/<slug>` (preserving the Step 4 staging guard), and re-run Step 2.5. If it still fails after 2 passes or requires design choices, run `scripts/wt.sh title ready --slug <slug>`, stop without mutating `main`, and report the failure with `wt/<slug>` intact.
     7. Once Step 2.5 passes with clean `<worktree>`, re-run `scripts/wt.sh merge-squash <slug>` on `main` and proceed directly to Step 3 (if `wt/<slug>` is now 0 commits ahead of `main` because `main` already includes all changes, run `scripts/wt.sh title ready --slug <slug>`, stop without mutating `main`, and ask whether to run `/wt-merge discard <slug>`).
   - **If the squashed diff is empty (`git diff --cached --quiet`):** Run `scripts/wt.sh title ready --slug <slug>`, stop without creating an empty commit on `main`, inform the user, and ask whether to run `/wt-merge discard <slug>`.
3. **Architectural Minor Version Bump (Commit Time Only):**
   - Inspect the squashed diff on `main` (`git status --porcelain` and `git diff --cached --stat`).
   - Run `python3 scripts/bump-versions.py --staged --apply` (or preview first without `--apply`, passing `--exclude`/`--crates`/`--plugins`/`--all-workspace` if any touched `src/` change is comment/formatting-only). This deterministically applies `.agents/skills/commit/SKILL.md` Step 2 (`0.X.0` -> `0.(X+1).0` for modified existing crates/plugins, bumping `stratomicon-app` alone on pure `frontend/` changes without bumping `stratomicon-core`, migrating `[workspace.package].version` to `[workspace.metadata.stratomicon].version` once no member inherits `version.workspace = true`, syncing `Cargo.toml`, `tauri.conf.json`, `plugin.nom`, `docs/codebase-map.md` Section 1.2, `crates/stratomicon-plugin/tests/plugin_system.rs`, `crates/stratomicon-plugin/tests/plugin_packaging.rs`, and `crates/stratomicon-plugin/src/wasm_runtime/wasmi_engine.rs`, and emitting the `Versions: ...` trailer). Rebuild PDF WASM via `scripts/build-plugin-wasm.sh` when `stratomicon-pdf-toolkit` bumped. Skip bumps for pure documentation, comment, formatting, or test-only changes.
   - Complete all version-bump edits before running verification (never invoke `scripts/verify.sh` in the same parallel tool turn as `edit_file` or `bump-versions.py`). Run `timeout 60 python3 scripts/check-rules.py` first (~2s) to confirm version-matrix sync (and when `stratomicon-pdf-toolkit` bumped, also run `cargo test --manifest-path plugins/core/app-pdf/wasm/Cargo.toml` and `cargo test -p stratomicon-plugin --lib wasmi_engine::`) before launching the full Step 4 gate.
4. **Full Verification on `main`:**
   - Run the complete verification gate in the primary `main` checkout with OS `timeout` and `NotificationTimeoutSeconds`:
     ```bash
     timeout 900 scripts/verify.sh
     ```
   - **On non-zero exit (mandatory clean rollback):** Do **not** commit and do **not** remove the worktree or `wt/<slug>`. Immediately run `scripts/wt.sh rollback-main` to restore `main` cleanly to HEAD (preserving gitignored `build/` and `target/`) and `scripts/wt.sh title ready --slug <slug>` to downgrade `WT: MERGE: RUN:` back to `WT: MERGE:`. When the failure is a stale version-bump assertion, grep the unquoted SemVer string (`X\.Y\.Z`, not `"X\.Y\.Z"`, which misses JSON-escaped literals like `\"version\":\"X.Y.Z\"`) across `crates/` and `plugins/` so all stale mirrors are fixed in one pass. Report the exact verification failure and tell the user `wt/<slug>` remains intact in `../stratomicon-wt/<slug>` for fixes (`/wt-task continue <slug> ...`).
5. **Stage and Commit on `main`:**
   - Run `git add -A`, then inspect `git status --short` and `git diff --cached --stat`.
   - Enforce the exact artifact/secret staging guard from `.agents/skills/commit/SKILL.md` Step 4 (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`, `.stratomicon/`, `*.sqlite3`, vault or global `config.nom` outside `plugins/**/rulesets/`, `.env`, private keys, credentials). If violated, immediately run `scripts/wt.sh rollback-main` and `scripts/wt.sh title ready --slug <slug>`, keep `wt/<slug>` intact, and report the offending paths.
   - Choose a concise factual imperative English subject (`P-LANG-RULES`). When Step 3 bumped versions, include all bumped crate and plugin versions in the commit body (`Versions: ...`).
   - Run `git commit -m "<subject>"` (with `-m "<body-line>"` when versions changed).
6. **Cleanup Temp Worktree and Local Branch (Only After Commit Succeeds):**
   - Run `scripts/wt.sh cleanup <slug>`. This verifies `main` is clean, removes `../stratomicon-wt/<slug>`, prunes worktrees, deletes local branch `wt/<slug>`, strips any leading `WT:`, `WT: MERGE:`, or `WT: MERGE: RUN:` prefix from the current and originating conversation titles, and preserves `../stratomicon-wt/.target`.
7. **Push (Only if `push`):**
   - Run `git push origin main` (never push `wt/<slug>`).
8. **Report:**
   - Report `git log -n 1 --oneline`, resolved rebase conflicts (if any), bumped versions (if any), cleanup confirmation, `git status -sb`, and `scripts/wt.sh list`.
