---
name: wt-task
description: Executes a task inside an isolated local-only wt/<slug> Git branch and sibling worktree with user plan review, TDD implementation, scoped verification, diff-scoped defect/optimization pass, and local worktree auto-commits. Triggered by /wt-task [<slug>] <task> or /wt-task continue <slug> <follow-up>.
---

# Isolated Worktree Task Workflow (`/wt-task`)

Trigger: `/wt-task [<slug>] <task>` or `/wt-task continue <slug> <follow-up>`.

Invoking `/wt-task` explicitly authorizes local-only auto-commits **exclusively** on the `wt/<slug>` branch inside its sibling worktree (`../stratomicon-wt/<slug>`).
- Never commit on `main` or any non-`wt/` branch.
- Never run `git push` on `wt/<slug>` and never set an upstream tracking branch.
- Never apply architectural minor version bumps (`0.X.0` -> `0.(X+1).0`) or update `docs/codebase-map.md` Section 1.2 version numbers during `/wt-task`; version bumps happen strictly when landing into `main` via `/wt-merge` (or `/commit`).
- **Conversation title lifecycle:** Keep the Antigravity conversation title synchronized via `scripts/wt.sh title` (`WT: <Title>` while active, `WT: MERGE: <Title>` once ready to merge, `WT: MERGE: RUN: <Title>` while `/wt-merge` runs, and `<Title>` when merged or discarded; silent no-op outside Antigravity).
- Run builds and tests inside the worktree with an OS `timeout` and `NotificationTimeoutSeconds` (`P-ANTI-HANG`). Use `CARGO_TARGET_DIR="<cargo_target_dir>"` (`../stratomicon-wt/.target`) for sequential single-worktree runs, or `unset CARGO_TARGET_DIR` (isolated gitignored `build/cargo` from `.cargo/config.toml`) whenever concurrent Rust worktrees are active and modifying workspace crates (`crates/*`).

## 1. Sync Conversation Title, Create Branch and Worktree (from Clean `main` HEAD)
- **Conversation title (always first, before any guard or worktree creation):** Immediately run `scripts/wt.sh title active --fallback "<concise task title>"` (adding `--slug <slug>` when invoked as `continue <slug> ...`). This ensures the conversation title shows `WT: <Title>` on every `/wt-task` start regardless of whether a worktree is created yet, and resets `WT: MERGE: <Title>` back to `WT: <Title>` on `continue`.
- **Question / clarification guard:** If the prompt only asks a question or describes no actionable repository change, answer or clarify first without creating a branch or worktree (keeping `WT: <Title>` on the conversation until resolved or cancelled via `scripts/wt.sh title clear`).
- **New task:** Derive a short lowercase kebab-case `<slug>` (`[a-z0-9._-]`, max 64 chars) or use the provided `<slug>`. Run `scripts/wt.sh create <slug>` to branch local-only `wt/<slug>` (`--no-track`) from the latest commit of `main` into `../stratomicon-wt/<slug>`, initialize `../stratomicon-wt/.target`, seed gitignored `Cargo.lock` files from primary root when present, and bind the current conversation ID to local `branch.wt/<slug>` config. Record `worktree` and `cargo_target_dir` from stdout. Never modify the primary `main` checkout.
- **Follow-up (`continue <slug> <follow-up>`):** Run `scripts/wt.sh status <slug>` to resolve the existing `worktree` and `cargo_target_dir`, confirm `wt/<slug>` exists, then proceed to Step 2 inside that worktree. If the follow-up is a narrow, unambiguous verification, compiler, or test fix (1 to 3 files, zero architectural or UX choices), skip the Step 2 approval pause and proceed directly to Step 3.

## 2. Plan and Refine (User Approval Gate)
1. Inspect relevant code, specs, and tests strictly inside `<worktree>` (not the primary checkout, so unrelated uncommitted edits on `main` never leak into the plan).
2. Draft a concise implementation plan covering scope, affected files, invariants, TDD test plan, and open edge cases. If inspection reveals that a small prompt expands into a multi-crate architectural feature alongside unrelated small fixes, explicitly offer splitting into separate `/wt-task` branches to limit conflict surface and context churn.
3. Present the plan to the user and **stop to wait for approval or refinements**. Do not edit code before explicit approval.
4. If the user cancels during plan review on a newly created empty worktree, run `scripts/wt.sh discard <slug>` so no orphan branch or directory remains (this also strips the `WT:` title prefix back to `<Title>`). If cancelled before any worktree was created, run `scripts/wt.sh title clear`.

## 3. Implement and Run Scoped Verification (TDD)
1. **Sync fresh base before first edit:** If `<worktree>` is clean with `0` commits ahead of base and `main` advanced during plan review (`git -C "<worktree>" rev-list --count HEAD..main` > 0), run `git -C "<worktree>" merge --ff-only main` and re-read any planned target files that changed in `HEAD..main` before editing.
2. Implement the approved plan strictly inside `<worktree>` following `AGENTS.md`, `stratomicon-dev-workflow` (`P-TDD-FIRST`), `rust-standards`, `javascript-standards`, `nom-spec-workflow` (when `.nom`/rulesets/index change), and `update-documentation` (sync affected docs/SVGs, excluding minor version bumps on existing crates/plugins).
3. Never invoke build, test, or verification commands in the same parallel tool turn as `edit_file` or `write_file`. For JS static type checks, run `tsc --noEmit -p jsconfig.json && tsc --noEmit -p jsconfig.strict.json` directly (never `npx tsc`; the workspace has no `package.json`).
4. Before committing, run scoped verification inside `<worktree>` (`scripts/verify.sh --changed --since main` covers committed branch changes and uncommitted edits; when public Rust APIs changed across crate boundaries, also run `CARGO_TARGET_DIR="<cargo_target_dir>" timeout 300 cargo check --workspace --all-targets`):
   ```bash
   cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 300 scripts/verify.sh --changed --since main
   ```
   Add targeted unit/integration test commands if needed. Fix all failures until green.
   - **Shared target-cache collision and fingerprint guard:** Because sibling worktrees share identical crate names, versions, and features, `CARGO_TARGET_DIR="../stratomicon-wt/.target"` can both (a) reuse a binary baked with another worktree's `env!("CARGO_MANIFEST_DIR")` (`NotFound` referencing another worktree or `Finished` without recompiling) and (b) suffer concurrent workspace `.rmeta`/`.rlib` clobbering (`error[E0432]: unresolved import` for symbols just added in an upstream crate such as `stratomicon-library`) when another active worktree compiles simultaneously. For a one-shot stale timestamp, `touch` the edited/tested crate's `src/lib.rs` (and `tests/integration.rs`); if other Rust worktrees are active concurrently or `touch` fails/recurs, drop the shared cache via `unset CARGO_TARGET_DIR` so Cargo builds into the worktree-local gitignored `build/cargo` directory without dirtying `git status`.
   - **Bundled Core plugin manifest/ruleset/seed/view changes:** `scripts/verify.sh --changed` automatically includes `stratomicon-plugin`, `stratomicon-core`, and `stratomicon-server` whenever `plugins/core/*/plugin.nom`, `rulesets/*`, `assets/starter/*`, or `views/*` change; if invoking `--plugin <id>` manually without `--changed`, also pass `--crate plugin --crate core --crate server` so MCP schema/seed byte-budget and conformance regressions fail inside the worktree before `/wt-merge`.

## 4. Auto-Commit 1 (Implementation)
1. Verify current branch in `<worktree>` equals `wt/<slug>`: `git -C "<worktree>" branch --show-current`. Abort if not `wt/<slug>`.
2. Stage with `git -C "<worktree>" add -A`, then inspect `git -C "<worktree>" status --short` and `git -C "<worktree>" diff --cached --stat`.
3. Enforce the staging guard from `.agents/skills/commit/SKILL.md` Step 4: abort immediately if any disposable build/package artifacts (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`) or local/secret files (`.stratomicon/`, `*.sqlite3`, `config.nom`, `.env`, private keys, credentials) are staged.
4. Commit with a concise factual imperative English subject (`P-LANG-RULES`, no version-bump body): `git -C "<worktree>" commit -m "<subject>"`.

## 5. Audit Implementation for Verifiable Defects and Optimize
1. Inspect `git -C "<worktree>" diff main...HEAD` strictly scoped to files and hunks touched by the task (using three-dot merge-base syntax so concurrent commits on `main` do not pollute the diff; never run an unbounded repo-wide scan).
2. Check for verifiable defects (logic bugs, unhandled edge cases, missing regression tests, security/panic/resource-leak/boundary violations, `AGENTS.md`/`rust-standards`/`javascript-standards`/`check-rules.py` violations) and concrete, measurable optimizations (avoidable allocations, algorithmic complexity, redundant work). Reject speculative rewrites and scope expansion (`P-CONVERGENCE`).
3. If any verifiable defects or concrete optimizations are found, apply minimal fixes, add/update tests proving each fix, and re-run branch-wide scoped verification inside `<worktree>` (in a separate tool turn after edits complete):
   ```bash
   cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 300 scripts/verify.sh --changed --since main
   ```

## 6. Auto-Commit 2 (Fixes and Optimizations, Conditional)
- If Step 5 produced zero file changes (`git -C "<worktree>" status --porcelain` is empty), skip Commit 2 (never create an empty commit).
- Otherwise, re-verify branch `wt/<slug>`, run `git -C "<worktree>" add -A` with the same Step 4 artifact/secret staging guard, and commit concisely (`git -C "<worktree>" commit -m "Fix and optimize <topic>"`).

## 7. Summary and Handoff
Confirm `git -C "<worktree>" status --short` is empty, run `scripts/wt.sh title ready --slug <slug>` to update the Antigravity conversation title to `WT: MERGE: <Title>`, then stop and report:
- Branch (`wt/<slug>`), worktree path, and base `main` commit
- Commits created (`git -C "<worktree>" log --oneline main..HEAD`)
- Changed files (`git -C "<worktree>" diff --stat main...HEAD`)
- Verifiable defects/optimizations addressed in Step 5 (or `none`)
- Scoped verification commands passed
- Next steps: `/wt-merge <slug>` to squash-merge, verify, version-bump, commit on `main`, and clean up; `/wt-task continue <slug> <adjustment>` for follow-up edits; or `/wt-merge discard <slug>` to abort cleanly.
