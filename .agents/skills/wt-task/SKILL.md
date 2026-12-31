---
name: wt-task
description: Executes a task inside an isolated local-only wt/<slug> Git branch and sibling worktree with user plan review, TDD implementation, script-driven impact verification, sharpened 2-pass security/performance audit, token discipline, and local worktree auto-commits. Triggered by /wt-task [<slug>] <task> or /wt-task continue <slug> <follow-up>.
---

# Isolated Worktree Task Workflow (`/wt-task`)

Trigger: `/wt-task [<slug>] <task>` or `/wt-task continue <slug> <follow-up>`.

Authorizes local-only auto-commits **exclusively** on `wt/<slug>` inside `../stratomicon-wt/<slug>`.
- **Branch isolation:** Never commit on `main`, never `git push` `wt/<slug>`, and never set an upstream tracking branch.
- **No premature version bumps:** Never bump minor versions or edit `docs/codebase-map.md` Sec 1.2 here; bumps run strictly at [wt-merge](../wt-merge/SKILL.md) or [commit](../commit/SKILL.md) Step 2.
- **Title lifecycle:** Sync Antigravity via `scripts/wt.sh title` (`analyze` -> `WT: ANALYZE: <Title>`, `draft` -> `WT: DRAFT: <Title>`, `building` -> `WT: BUILDING: <Title>`, `review` -> `WT: REVIEW: <Title>`, `merging` -> `WT: MERGING: <Title>`, `clear` -> `<Title>`; silent no-op outside Antigravity).
- **Orientation:** Run `python3 -B scripts/agent-orient.py` (`--paths`, `--changed`, `--since main`, `--slice`, `--contracts`, `--who-imports`, `--json`) + single-read `docs/codebase-map.md`.
- **Verification:** Delegate to `scripts/verify.sh --changed --since main --memory-cap 14G` (`--print-commands`, `--fail-fast`, `--summary-json`, OS `timeout`, `NotificationTimeoutSeconds`).
- **Cargo target dir:** Use `CARGO_TARGET_DIR="<cargo_target_dir>"` for sequential runs, or `unset CARGO_TARGET_DIR` (worktree-local `build/cargo`) when concurrent Rust worktrees edit `crates/*`.

## 1. Sync Title, Create Branch and Worktree (from Clean `main` HEAD)
- **Title first:** Run `scripts/wt.sh title analyze --fallback "<concise task title>"` (`--slug <slug>` on `continue`, or `title building --slug <slug>` when `continue` skips the approval pause) before any guard or worktree command.
- **Clarification guard:** If no repo edit is requested, answer and run `scripts/wt.sh title clear` without creating a worktree.
- **New task:** Derive lowercase kebab-case `<slug>` (`[a-z0-9._-]`, max 64 chars) or use the provided slug. Run `scripts/wt.sh create <slug>` (creates `wt/<slug>`, seeds `Cargo.lock`, installs `pre-push` hook, binds conversation ID, keeps `WT: ANALYZE:`). Record `worktree` and `cargo_target_dir`; never touch `main`.
- **Follow-up (`continue <slug> <follow-up>`):** Run `scripts/wt.sh status <slug>` and go to Step 2 (skip approval pause only for narrow 1-3 file build/compiler/test fixes with zero architectural or UX choices, running `title building --slug <slug>` directly).

## 2. Plan and Refine (User Approval Gate)
- **Inspect:** Orient strictly inside `<worktree>` using `python3 -B scripts/agent-orient.py` while showing `WT: ANALYZE: <Title>`.
- **Plan & mark draft:** State scope, affected files, invariants, 2-line **Security/Perf Risk Check** (trust, `MAX_*`/TOCTOU, complexity, disposal, logging), TDD plan, and edge cases. Propose [wt-campaign](../wt-campaign/SKILL.md) for `2..=6` ordered packages. Run `scripts/wt.sh title draft --slug <slug>` (`WT: DRAFT: <Title>`) before presenting the draft.
- **Draft revision loop:** On every user request to adjust the draft before approval, immediately run `scripts/wt.sh title analyze --slug <slug>` (`WT: ANALYZE: <Title>`), update the draft, and run `scripts/wt.sh title draft --slug <slug>` (`WT: DRAFT: <Title>`) again.
- **Approval & cancel:** Wait for explicit user approval before editing. On cancel: run `scripts/wt.sh discard <slug>` for a newly created empty worktree, or `scripts/wt.sh title clear` if none existed.

## 3. Implement and Verify (TDD)
- **Mark building:** Immediately on user approval (before sync, edits, or builds), run `scripts/wt.sh title building --slug <slug>` (`WT: BUILDING: <Title>`).
- **Fresh-base sync:** If `<worktree>` is clean with `0` commits ahead and `main` advanced (`git -C "<worktree>" rev-list --count HEAD..main` > 0), run `git -C "<worktree>" merge --ff-only main` and re-read changed files.
- **Implement:** Edit strictly inside `<worktree>` per `AGENTS.md`, [dev-workflow](../stratomicon-dev-workflow/SKILL.md), `rust-standards`, `javascript-standards`, `nom-spec-workflow`, and `update-documentation`. Never mix edits and builds in one turn.
- **Verify:** Run inside `<worktree>` before committing:
  ```bash
  cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 360 bash scripts/verify.sh --changed --since main --memory-cap 14G
  ```
- **Target-cache collision guard:** On stale `env!("CARGO_MANIFEST_DIR")` or `.rmeta`/`.rlib` clobbering (`E0432`), `touch` `crates/<crate>/src/lib.rs` and `crates/<crate>/tests/integration.rs`, or `unset CARGO_TARGET_DIR` (uses worktree-local `build/cargo`).

## 4. Auto-Commit 1 (Implementation)
- Confirm `git -C "<worktree>" branch --show-current` equals `wt/<slug>`.
- Stage via `git -C "<worktree>" add -A`, enforce [commit/SKILL.md](../commit/SKILL.md) Step 4 staging guard, and commit concisely (`P-LANG-RULES`, no version body): `git -C "<worktree>" commit -m "<subject>"`.

## 5. Sharpened Two-Pass Diff Audit (`main...HEAD`)
Operate strictly on `git -C "<worktree>" diff main...HEAD` (touched hunks + minimal context).
- **Pass 5a (Pre-scan & Security):** Run `cd "<worktree>" && timeout 60 python3 -B scripts/check-rules.py --audit-diff main...HEAD` (`--explain`/`--json`). Audit via [Rust security](../rust-standards/references/security-and-testing.md) and [JS security](../javascript-standards/references/security-checklist.md).
- **Pass 5b (Perf, UI & Logging):** Audit via [Rust perf](../rust-standards/references/performance-and-memory.md), [JS perf](../javascript-standards/references/performance-and-testing.md), and [UI & logging](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md). Reject speculative rewrites.
- **Remediate (max `2` rounds):** Apply surgical fixes + TDD tests, re-run `scripts/verify.sh --changed --since main --memory-cap 14G` in a separate turn, and run one `scripts/check-rules.py --audit-diff HEAD~1..HEAD` check if non-trivial prod code changed.

## 6. Auto-Commit 2 & Handoff
- **Conditional commit:** Skip if `git -C "<worktree>" status --porcelain` is empty; else re-verify `wt/<slug>`, enforce [commit/SKILL.md](../commit/SKILL.md) Step 4, and commit `Fix and optimize <topic>`.
- **Handoff:** Confirm clean status, run `scripts/wt.sh title review --slug <slug>` (`WT: REVIEW: <Title>`), and report branch/path/base, `log --oneline main..HEAD`, `diff --stat main...HEAD`, Step 5 findings, verify summary, any `--exclude` flags, and `/wt-merge this` / `/wt-merge <slug>` / follow-up next steps.
- **Review iteration loop:** When the user requests changes during `REVIEW`, immediately run `scripts/wt.sh title building --slug <slug>` (`WT: BUILDING: <Title>`), execute Steps 3-6, and return to `scripts/wt.sh title review --slug <slug>` (`WT: REVIEW: <Title>`) proposing merge again (or loop `analyze` -> `draft` -> `building` -> `review` when a new plan approval is required; keep `WT: REVIEW:` for read-only questions).
