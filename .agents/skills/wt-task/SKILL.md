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
- Run all builds and tests inside the worktree with `CARGO_TARGET_DIR="<cargo_target_dir>"` (`../stratomicon-wt/.target`), an OS `timeout`, and `NotificationTimeoutSeconds` (`P-ANTI-HANG`).

## 1. Create Branch and Worktree (from Clean `main` HEAD)
- **New task:** Derive a short lowercase kebab-case `<slug>` (`[a-z0-9._-]`, max 64 chars) or use the provided `<slug>`. Run `scripts/wt.sh create <slug>` to branch local-only `wt/<slug>` (`--no-track`) from the latest commit of `main` into `../stratomicon-wt/<slug>` and initialize `../stratomicon-wt/.target`. Record `worktree` and `cargo_target_dir` from stdout. Never modify the primary `main` checkout.
- **Follow-up (`continue <slug> <follow-up>`):** Run `scripts/wt.sh status <slug>` to resolve the existing `worktree` and `cargo_target_dir`, confirm `wt/<slug>` exists, then proceed to Step 2 inside that worktree.

## 2. Plan and Refine (User Approval Gate)
1. Inspect relevant code, specs, and tests strictly inside `<worktree>` (not the primary checkout, so unrelated uncommitted edits on `main` never leak into the plan).
2. Draft a concise implementation plan covering scope, affected files, invariants, TDD test plan, and open edge cases.
3. Present the plan to the user and **stop to wait for approval or refinements**. Do not edit code before explicit approval.
4. If the user cancels during plan review on a newly created empty worktree, run `scripts/wt.sh discard <slug>` so no orphan branch or directory remains.

## 3. Implement and Run Scoped Verification (TDD)
1. Implement the approved plan strictly inside `<worktree>` following `AGENTS.md`, `stratomicon-dev-workflow` (`P-TDD-FIRST`), `rust-standards`, `javascript-standards`, `nom-spec-workflow` (when `.nom`/rulesets/index change), and `update-documentation` (sync affected docs/SVGs, excluding minor version bumps on existing crates/plugins).
2. Before committing, run scoped verification inside `<worktree>` (`scripts/verify.sh --changed` detects uncommitted changes automatically):
   ```bash
   cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 300 scripts/verify.sh --changed
   ```
   Add targeted unit/integration test commands if needed. Fix all failures until green.

## 4. Auto-Commit 1 (Implementation)
1. Verify current branch in `<worktree>` equals `wt/<slug>`: `git -C "<worktree>" branch --show-current`. Abort if not `wt/<slug>`.
2. Stage with `git -C "<worktree>" add -A`, then inspect `git -C "<worktree>" status --short` and `git -C "<worktree>" diff --cached --stat`.
3. Enforce the staging guard from `.agents/skills/commit/SKILL.md` Step 4: abort immediately if any disposable build/package artifacts (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`) or local/secret files (`.stratomicon/`, `*.sqlite3`, `config.nom`, `.env`, private keys, credentials) are staged.
4. Commit with a concise factual imperative English subject (`P-LANG-RULES`, no version-bump body): `git -C "<worktree>" commit -m "<subject>"`.

## 5. Audit Implementation for Verifiable Defects and Optimize
1. Inspect `git -C "<worktree>" diff main..HEAD` strictly scoped to files and hunks touched by the task (never run an unbounded repo-wide scan).
2. Check for verifiable defects (logic bugs, unhandled edge cases, missing regression tests, security/panic/resource-leak/boundary violations, `AGENTS.md`/`rust-standards`/`javascript-standards`/`check-rules.py` violations) and concrete, measurable optimizations (avoidable allocations, algorithmic complexity, redundant work). Reject speculative rewrites and scope expansion (`P-CONVERGENCE`).
3. If any verifiable defects or concrete optimizations are found, apply minimal fixes, add/update tests proving each fix, and re-run scoped verification inside `<worktree>`:
   ```bash
   cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 300 scripts/verify.sh --changed
   ```

## 6. Auto-Commit 2 (Fixes and Optimizations, Conditional)
- If Step 5 produced zero file changes (`git -C "<worktree>" status --porcelain` is empty), skip Commit 2 (never create an empty commit).
- Otherwise, re-verify branch `wt/<slug>`, run `git -C "<worktree>" add -A` with the same Step 4 artifact/secret staging guard, and commit concisely (`git -C "<worktree>" commit -m "Fix and optimize <topic>"`).

## 7. Summary and Handoff
Confirm `git -C "<worktree>" status --short` is empty, then stop and report:
- Branch (`wt/<slug>`), worktree path, and base `main` commit
- Commits created (`git -C "<worktree>" log --oneline main..HEAD`)
- Changed files (`git -C "<worktree>" diff --stat main..HEAD`)
- Verifiable defects/optimizations addressed in Step 5 (or `none`)
- Scoped verification commands passed
- Next steps: `/wt-merge <slug>` to squash-merge, verify, version-bump, commit on `main`, and clean up; `/wt-task continue <slug> <adjustment>` for follow-up edits; or `/wt-merge discard <slug>` to abort cleanly.
