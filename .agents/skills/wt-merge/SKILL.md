---
name: wt-merge
description: Lists, automatically rebases on conflict, squash-merges (single or autonomous sequential batch via all), version-bumps, runs automated impact-scoped merge verification (or full pre-push verification when push is requested), commits, and cleans up local wt/<slug> worktrees into main with automatic Cargo GC (rolling back main cleanly to HEAD on failure), or discards them safely. Triggered by /wt-merge [list | all [push] | <slug> [push] | discard <slug>].
---

# Worktree Merge and Cleanup Workflow (`/wt-merge`)

Trigger: `/wt-merge [list | all [push] | <slug> [push] | discard <slug>]`.

Invoking `/wt-merge <slug>` authorizes squash-merging local `wt/<slug>` into `main` (auto-rebasing inside `<worktree>` on conflict), applying commit-time minor version bumps, verifying (`--changed --mode merge` locally, `--push` when `push` is set), committing on `main`, deleting the worktree and local `wt/<slug>` branch, and running automatic Cargo GC. Invoking `/wt-merge all [push]` runs Mode 4 ([references/batch-merge.md](references/batch-merge.md)) across strictly `WT: MERGE: <Title>` ready worktrees.

## Guardrails & Title Lifecycle
- Never push any `wt/<slug>` branch; never touch or delete branches outside `wt/` (enforced by `scripts/wt.sh`).
- Keep primary `main` clean between merges; never leave ad-hoc uncommitted edits on `main` while `wt/*` worktrees are active (check `scripts/wt.sh list` before landing `/learn` tweaks).
- On verification or staging-guard failure, immediately restore `main` via `scripts/wt.sh rollback-main` (never edit production code directly on `main`). Auto-repair unambiguous mechanical failures inside `<worktree>` (max `2` passes); escalate to the user (or record blocker and continue in Mode 4) on fundamental architectural, contract, security, dependency, or UX choices while restoring `ready` title.
- **Conversation title lifecycle (`scripts/wt.sh title`, silent no-op outside Antigravity):**
  - Mode 3 start: `scripts/wt.sh title merging --slug <slug>` -> `WT: MERGE: RUN: <Title>` (preserves `WTC:` on campaign conversations across current + originating IDs).
  - Early abort / rollback with open worktree: `scripts/wt.sh title ready --slug <slug>` -> restores `WT(C): MERGE: <Title>` (never strip to `<Title>` while open).
  - Successful `scripts/wt.sh cleanup <slug>` or `discard <slug>`: automatically strips `WT(C): [MERGE: [RUN: ]]` back to `<Title>` (run `scripts/wt.sh title clear` if the branch was already removed).
  - Mode 4 (`all`): runner holds `WT: MERGE: RUN:` and passes `--origin-only` to per-item `title`/`cleanup`.

## Mode 1: `list` (or No Arguments)
1. Run `scripts/wt.sh list`.
2. If `list` was requested, or `0` or `> 1` `wt/*` worktrees exist, print output and stop.
3. If no arguments were passed and exactly `1` `wt/*` worktree exists, run `scripts/wt.sh status <slug>`, present the summary, and ask confirmation before mutating `main`.

## Mode 2: `discard <slug>`
1. Inspect `scripts/wt.sh status <slug>` (when the branch exists).
2. Run `scripts/wt.sh discard <slug>` (also strips lifecycle prefix).
3. If uncommitted files cause non-zero exit, ask explicit user confirmation before `scripts/wt.sh discard <slug> --force`. Never touch `main`.

## Mode 3: `<slug> [push]` (Squash-Merge into `main`, Verify, Commit, Cleanup)
1. **Mark Running & Remote Check:**
   - Run `scripts/wt.sh title merging --slug <slug>`.
   - **If `push`:** Verify `git remote get-url origin`; if missing, run `scripts/wt.sh title ready --slug <slug>` and abort cleanly.
2. **Pre-Flight and Squash-Merge:**
   - Run `scripts/wt.sh merge-squash <slug>` (verifies clean `main`, untracked local `wt/<slug>`, clean worktree, `>= 1` commit ahead, then runs `git merge --squash wt/<slug>`).
   - **On conflict (automatic worktree rebase):** `merge-squash` cleans `main` and leaves `wt/<slug>` intact. Resolve inside `<worktree>`:
     1. Record `orig_base="$(git merge-base main "wt/<slug>")"`, then run `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase main`.
     2. On each stop, inspect `git -C "<worktree>" diff --name-only --diff-filter=U`, preserve both `main` and `wt/<slug>` behavior/docs/tests with zero conflict markers, stage with `git -C "<worktree>" add <paths>`, and continue (`timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase --continue`, or `--skip` on empty commit).
     3. **Ambiguity guard:** For genuinely incompatible architectural/contract/behavioral choices (or unexpected rebase failure), run `git -C "<worktree>" rebase --abort`, restore `scripts/wt.sh title ready --slug <slug>`, leave `main` clean, and report options to the user.
     4. **Bidirectional post-rebase semantic drift check & `<worktree>` verification:** Inspect three-dot `git -C "<worktree>" diff main...HEAD` (never two-dot `main..HEAD`): grep `orig_base..main` files for directives/fields/handlers/APIs removed or renamed by `wt/<slug>`, and grep rebased/auto-merged `main...HEAD` files (including docs/READMEs) for APIs/events/manifest keys/UI conventions migrated by `orig_base..main`. Fix drift in `<worktree>`, ensure clean status, and verify inside `<worktree>` (on stale shared target-dir artifacts or concurrent Rust worktrees, `touch` affected `src/lib.rs`/`tests/integration.rs` or `unset CARGO_TARGET_DIR`):
        ```bash
        cd "<worktree>" && CARGO_TARGET_DIR="../stratomicon-wt/.target" timeout 300 scripts/verify.sh --changed --since main
        ```
     5. **Bounded rebase-fallout repair (max `2` passes in `<worktree>`):** Fix unambiguous integration fallout minimally in `<worktree>`, commit on `wt/<slug>` (enforcing [commit/SKILL.md](../commit/SKILL.md) Step 4 staging guard), and re-run Step 2.4. Stop with `title ready` if unresolved after `2` passes or design input is needed.
     6. Re-run `scripts/wt.sh merge-squash <slug>` on `main` (if `0` commits ahead, restore `title ready` and ask whether to run `/wt-merge discard <slug>`).
   - **If squashed diff is empty (`git diff --cached --quiet`):** Restore `title ready`, do not create an empty commit, and ask whether to `/wt-merge discard <slug>`.
3. **Architectural Minor Version Bump (Commit Time Only):**
   - Inspect `git status --porcelain` and `git diff --cached --stat`.
   - Preview `python3 -B scripts/bump-versions.py --staged`, verify behavioral/contract changes (skip comment/doc/formatting/test-only edits), then run `--apply` (with `--exclude`/`--crates`/`--plugins`/`--specs`/`--all-workspace` as needed) per [commit/SKILL.md](../commit/SKILL.md) Step 2. Rebuild PDF WASM via `scripts/build-plugin-wasm.sh` when `stratomicon-pdf-toolkit` bumped. Finish all edits in a separate turn before verification.
4. **Automated Verification on `main`:**
   - **Local merge (without `push`):** `timeout 300 scripts/verify.sh --changed --mode merge`
   - **Pre-push (`push`):** `timeout 900 scripts/verify.sh --push`
   - **On non-zero exit (mandatory rollback + bounded auto-repair):**
     1. Immediately run `scripts/wt.sh rollback-main` (never commit on `main` or remove `<worktree>`).
     2. Escalate with `scripts/wt.sh title ready --slug <slug>` if resolution requires fundamental architectural/contract/security/dependency/UX choices or after `2` failed repair passes.
     3. For unambiguous mechanical failures (Clippy/rustdoc/fmt/rule checks, stale version-mirror assertions, minor fallout; max `2` passes): grep unquoted `X\.Y\.Z` (catches JSON-escaped `\"version\":\"X.Y.Z\"`) across `crates/` and `plugins/` for version-mirror mismatches, fix and verify strictly inside `<worktree>`, commit on `wt/<slug>` (no premature minor bumps; enforce staging guard), then automatically repeat Steps 2 to 4 on `main`.
5. **Stage and Commit on `main`:**
   - Run `git add -A`, inspect `git status --short` and `git diff --cached --stat`, and enforce the artifact/secret staging guard in [commit/SKILL.md](../commit/SKILL.md) Step 4 (on violation, run `scripts/wt.sh rollback-main` + `scripts/wt.sh title ready --slug <slug>` and report offending paths).
   - Commit with a concise factual imperative English subject (`P-LANG-RULES`) plus `-m "Versions: ..."` body when Step 3 bumped versions.
6. **Cleanup & Cargo GC (Only After Commit Succeeds):**
   - Run `scripts/wt.sh cleanup <slug>` (verifies clean `main`, removes `../stratomicon-wt/<slug>`, deletes `wt/<slug>`, strips lifecycle title prefix, runs `scripts/cargo-gc.py`).
7. **Push (Only if `push`):**
   - Run `git push origin main` (managed `pre-push` hook reuses `build/.verify-stamp`).
8. **Report:**
   - Report `git log -n 1 --oneline`, rebase/auto-repair notes, bumped versions, verification mode, cleanup/GC confirmation, `git status -sb`, and `scripts/wt.sh list`.

## Mode 4: `all [push]` (Autonomous Sequential Batch Merge)
Read [references/batch-merge.md](references/batch-merge.md) before executing `/wt-merge all` or `/wt-merge all push`.
