---
name: wt-task
description: Executes a task inside an isolated local-only wt/<slug> Git branch and sibling worktree with user plan review, TDD implementation, script-driven impact verification, sharpened 2-pass security/performance audit, token discipline, and local worktree auto-commits. Triggered by /wt-task [<slug>] <task> or /wt-task continue <slug> <follow-up>.
---

# Isolated Worktree Task Workflow (`/wt-task`)

Trigger: `/wt-task [<slug>] <task>` or `/wt-task continue <slug> <follow-up>`. Authorizes local-only auto-commits **exclusively** on `wt/<slug>` inside `../stratomicon-wt/<slug>`.
- **Isolation & versions:** Never commit on `main`, push `wt/<slug>`, set an upstream, or bump versions (`docs/codebase-map.md` Sec 1.2 bumps run strictly at [wt-merge](../wt-merge/SKILL.md) / [commit](../commit/SKILL.md) Step 2).
- **Title lifecycle:** Sync via `scripts/wt.sh title` (`analyze`/`draft`/`building`/`review`/`merging` -> `WT: <STATE>: <Title>`, `clear` -> `<Title>`; silent no-op outside Antigravity).
- **Fast orientation & benchmarks:** Run `python3 -B scripts/agent-orient.py` (`--brief`, `--symbols <file...>`, `--tests <path...>`, `--paths`, `--changed`, `--since main`, `--slice`, `--contracts`, `--who-imports`, `--json`) + single-read `docs/codebase-map.md`. For scale/memory work, profile with `scripts/run-scale-benchmarks.sh --profile ci --rss`.
- **Verification & target dir:** Run `scripts/verify.sh --changed --since main --memory-cap 14G` (with OS `timeout`, `NotificationTimeoutSeconds`). Use `CARGO_TARGET_DIR="<cargo_target_dir>"` sequentially, or `unset CARGO_TARGET_DIR` (worktree-local `build/cargo`) for concurrent Rust worktrees.

## 1. Sync Title, Create Branch and Worktree (from Clean `main` HEAD)
- **Title first:** Run `scripts/wt.sh title analyze --fallback "<concise task title>"` (`--slug <slug>` on `continue`, or `title building --slug <slug>` when `continue` skips approval) before any guard or worktree call.
- **Clarification guard:** If no repo edit is requested, answer and run `scripts/wt.sh title clear` without creating a worktree.
- **New task:** Derive lowercase kebab-case `<slug>` (`[a-z0-9._-]`, max `64` chars) or use provided slug. Run `scripts/wt.sh create <slug>` (creates `wt/<slug>`, seeds `Cargo.lock`, installs `pre-push` hook, binds conversation ID, keeps `WT: ANALYZE:`). Record `worktree` and `cargo_target_dir`; never touch `main`.
- **Follow-up (`continue <slug> <follow-up>`):** Run `scripts/wt.sh status <slug>` and jump to Step 2 (skip approval pause only for narrow 1-3 file build/compiler/test fixes with zero architectural or UX choices, running `title building --slug <slug>` directly).

## 2. Plan and Refine (User Approval Gate)
- **Inspect:** Orient strictly inside `<worktree>` using `agent-orient.py --brief`, `--symbols`, and `--tests` while showing `WT: ANALYZE:`.
- **Plan & mark draft:** State scope, affected files, invariants, 2-line **Security/Perf Risk Check** (trust, `MAX_*`/TOCTOU, complexity, disposal, logging), TDD plan, and edge cases. Propose [wt-campaign](../wt-campaign/SKILL.md) for `2..=6` ordered packages. Run `scripts/wt.sh title draft --slug <slug>` before presenting the draft.
- **Revision & cancel:** On every draft revision, switch to `title analyze --slug <slug>`, update, then re-mark `title draft --slug <slug>`. Wait for explicit approval before editing; on cancel run `scripts/wt.sh discard <slug>` (if newly created empty) or `scripts/wt.sh title clear`.

## 3. Implement and Verify (TDD)
- **Mark building & sync base:** Immediately on approval, run `scripts/wt.sh title building --slug <slug>`. If `<worktree>` is clean with `0` commits ahead and `main` advanced (`git -C "<worktree>" rev-list --count HEAD..main` > 0), run `git -C "<worktree>" merge --ff-only main` and re-read changed files.
- **Implement:** Edit strictly inside `<worktree>` per `AGENTS.md`, [dev-workflow](../stratomicon-dev-workflow/SKILL.md), `rust-standards`, `javascript-standards`, `nom-spec-workflow`, and `update-documentation`. Never mix edits and builds in one turn.
- **Verify:** Use `agent-orient.py --tests <paths>` for inner-loop TDD, then run before committing:
  ```bash
  cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 360 bash scripts/verify.sh --changed --since main --memory-cap 14G
  ```
  On target-cache collisions (stale `CARGO_MANIFEST_DIR` or `E0432`), `touch` `crates/<crate>/src/lib.rs` + `crates/<crate>/tests/integration.rs`, or `unset CARGO_TARGET_DIR`.

## 4. Auto-Commit 1 (Implementation)
- Confirm `git -C "<worktree>" branch --show-current` equals `wt/<slug>`. Stage via `git -C "<worktree>" add -A`, enforce [commit/SKILL.md](../commit/SKILL.md) Step 4, and commit concisely (`P-LANG-RULES`, no version body).

## 5. Sharpened Two-Pass Diff Audit (`main...HEAD`)
Audit strictly on `git -C "<worktree>" diff main...HEAD`:
- **Pass 5a (Pre-scan & Security):** Run `cd "<worktree>" && timeout 60 python3 -B scripts/check-rules.py --audit-diff main...HEAD` (`--explain`/`--json`) + [Rust security](../rust-standards/references/security-and-testing.md) & [JS security](../javascript-standards/references/security-checklist.md).
- **Pass 5b (Perf, UI & Logging):** Audit via [Rust perf](../rust-standards/references/performance-and-memory.md), [JS perf](../javascript-standards/references/performance-and-testing.md), and [UI & logging](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md). Reject speculative rewrites.
- **Remediate (max `2` rounds):** Apply surgical fixes + TDD tests, re-run `scripts/verify.sh --changed --since main --memory-cap 14G` in a separate turn, and run `--audit-diff HEAD~1..HEAD` if non-trivial prod code changed.

## 6. Auto-Commit 2 & Handoff
- **Conditional commit:** Skip if `git -C "<worktree>" status --porcelain` is empty; else re-verify `wt/<slug>`, enforce [commit/SKILL.md](../commit/SKILL.md) Step 4, and commit `Fix and optimize <topic>`.
- **Handoff:** Confirm clean status, run `scripts/wt.sh title review --slug <slug>`, and report branch/path/base, `log --oneline main..HEAD`, `diff --stat main...HEAD`, Step 5 findings, verify summary, any `--exclude` flags, and `/wt-merge this` / `/wt-merge <slug>` next steps.
- **Review loop:** On requested changes during `REVIEW`, run `title building --slug <slug>`, repeat Steps 3-6, and return to `title review --slug <slug>` (loop `analyze` -> `draft` -> `building` -> `review` if new plan approval is needed; keep `WT: REVIEW:` for read-only questions).
