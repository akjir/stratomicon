---
name: wt-task
description: Executes a task inside an isolated local-only wt/<slug> Git branch and sibling worktree with user plan review, TDD implementation, script-driven impact verification, sharpened 2-pass security/performance audit, token discipline, and local worktree auto-commits. Triggered by /wt-task [<slug>] <task> or /wt-task continue <slug> <follow-up>.
---

# Isolated Worktree Task Workflow (`/wt-task`)

Trigger: `/wt-task [<slug>] <task>` or `/wt-task continue <slug> <follow-up>`.

Invoking `/wt-task` authorizes local-only auto-commits **exclusively** on `wt/<slug>` inside its sibling worktree (`../stratomicon-wt/<slug>`).
- Never commit on `main`, never `git push` `wt/<slug>`, and never set an upstream tracking branch.
- Never apply minor version bumps (`X.Y.0` -> `X.(Y+1).0`) or update `docs/codebase-map.md` Sec 1.2 for existing crates, plugins, or specs during `/wt-task`; bumps happen strictly during [wt-merge](../wt-merge/SKILL.md) (or [commit](../commit/SKILL.md)).
- **Title lifecycle:** Synchronize the Antigravity title via `scripts/wt.sh title` (`active` -> `WT: <Title>`, `ready` -> `WT: MERGE: <Title>`, `clear` -> `<Title>`; silent no-op outside Antigravity).
- **Script-driven verification & token discipline:** Delegate verification scope strictly to `scripts/verify.sh --changed --since main` (quiet failure-only default; `--verbose` only for raw traces). Orient via `docs/codebase-map.md` and `grep -n`, range-read large files, and batch independent tool calls in parallel.
- Run builds/tests inside `<worktree>` with OS `timeout`, `NotificationTimeoutSeconds`, and OOM isolation (`P-ANTI-HANG`). Use `CARGO_TARGET_DIR="<cargo_target_dir>"` (`../stratomicon-wt/.target`) for sequential single-worktree runs, or `unset CARGO_TARGET_DIR` (gitignored worktree-local `build/cargo`) whenever concurrent Rust worktrees edit `crates/*`.

## 1. Sync Title, Create Branch and Worktree (from Clean `main` HEAD)
- **Title first:** Run `scripts/wt.sh title active --fallback "<concise task title>"` (adding `--slug <slug>` on `continue <slug> ...`) before any guard or worktree command.
- **Question / clarification guard:** If no repository edit is requested, answer or clarify without creating a worktree (keep `WT: <Title>` until resolved or `scripts/wt.sh title clear`).
- **New task:** Derive lowercase kebab-case `<slug>` (`[a-z0-9._-]`, max 64 chars) or use the provided `<slug>`. Run `scripts/wt.sh create <slug>` (branches local-only `wt/<slug>` from `main`, initializes `../stratomicon-wt/.target`, seeds `Cargo.lock`, installs managed `pre-push` hook, binds conversation ID). Record `worktree` and `cargo_target_dir`. Never modify primary `main`.
- **Follow-up (`continue <slug> <follow-up>`):** Run `scripts/wt.sh status <slug>` to resolve `worktree` and `cargo_target_dir`, then proceed to Step 2. Skip the Step 2 approval pause only for narrow unambiguous build/compiler/test fixes (1 to 3 files, zero architectural or UX choices).

## 2. Plan and Refine (User Approval Gate)
1. Inspect code, specs, and tests strictly inside `<worktree>`.
2. Draft a concise plan covering scope, affected files, invariants, a 2-line **Security and Performance Risk Check** (trust boundaries, `MAX_*`/TOCTOU, allocations/complexity, locking/disposal, diagnostic logging), TDD plan, and open edge cases. If the task naturally splits into `2..=6` ordered packages, propose executing it via [wt-campaign](../wt-campaign/SKILL.md).
3. Present the plan and **wait for explicit user approval** before editing code.
4. On cancellation during plan review: run `scripts/wt.sh discard <slug>` for a newly created empty worktree, or `scripts/wt.sh title clear` if none was created.

## 3. Implement and Run Script-Driven Scoped Verification (TDD)
1. **Fresh-base sync:** If `<worktree>` is clean with `0` commits ahead and `main` advanced (`git -C "<worktree>" rev-list --count HEAD..main` > 0), run `git -C "<worktree>" merge --ff-only main` and re-read changed targets before editing.
2. Implement strictly inside `<worktree>` per `AGENTS.md`, [stratomicon-dev-workflow](../stratomicon-dev-workflow/SKILL.md) (including [core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md)), `rust-standards`, `javascript-standards`, `nom-spec-workflow` (when `.nom`/rulesets/index change), and `update-documentation` (excluding minor version bumps).
3. Never run build, test, or verify commands in the same parallel tool turn as `edit_file` or `write_file`.
4. Verify inside `<worktree>` before committing:
   ```bash
   cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 300 scripts/verify.sh --changed --since main
   ```
   Fix all failures until green.
   - **Shared target-cache collision guard:** If `../stratomicon-wt/.target` reuses stale binaries baked with another worktree's `env!("CARGO_MANIFEST_DIR")` or hits concurrent `.rmeta`/`.rlib` clobbering (`error[E0432]` for newly added upstream symbols), `touch` the edited/tested crate's `src/lib.rs` (and `tests/integration.rs`), or drop the shared cache via `unset CARGO_TARGET_DIR` (uses worktree-local gitignored `build/cargo`).

## 4. Auto-Commit 1 (Implementation)
1. Confirm `git -C "<worktree>" branch --show-current` equals `wt/<slug>`; abort otherwise.
2. Stage with `git -C "<worktree>" add -A`, inspect `git -C "<worktree>" status --short` and `git -C "<worktree>" diff --cached --stat`, and enforce the artifact/secret staging guard in [commit/SKILL.md](../commit/SKILL.md) Step 4 (abort if violated).
3. Commit concisely (`P-LANG-RULES`, no version-bump body): `git -C "<worktree>" commit -m "<subject>"`.

## 5. Sharpened Two-Pass Security, Performance, and Defect Audit
Operate strictly on `git -C "<worktree>" diff main...HEAD` (three-dot merge-base; inspect touched hunks and minimal surrounding context only).

1. **Pass 5a (Diff Pre-Scan + Adversarial Security, Logging, and UI Lens):**
   - Run `cd "<worktree>" && timeout 60 python3 -B scripts/check-rules.py --audit-diff main...HEAD`.
   - Audit changed hunks against [security-and-testing.md](../rust-standards/references/security-and-testing.md), [security-checklist.md](../javascript-standards/references/security-checklist.md), and [core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md): trust boundaries, capability/MCP exclusions, `core.excluded_paths` (no existence oracles), pre/post-open descriptor and ancestor-symlink containment, `MAX_*`/`Read::take` bounds, XSS/prototype/ReDoS/CSP handshakes, pervasive lazy/redacted diagnostic logging, `STRAT-UI-017..019` minimalism/`stratomicon-ui` adoption, media streaming/grant rules, and cross-OS behavior.
2. **Pass 5b (Performance, Memory, Disposal, and Test Efficiency Lens):**
   - Audit changed hunks against [performance-and-memory.md](../rust-standards/references/performance-and-memory.md), [performance-and-testing.md](../javascript-standards/references/performance-and-testing.md), and [core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md) Sec 4: `O(n * m)` complexity, hot-path allocations/WAL locks, DOM batching, resource/ObjectURL/grant disposal, post-`await` disposed/`vault_epoch`/unload races, and fast high-signal `M-*` regression tests.
   - Reject speculative rewrites and scope expansion (`P-CONVERGENCE`).
3. **Remediate, Verify, and Confirm (Max 2 Rounds):**
   - Apply minimal surgical fixes + TDD regression tests for verified defects, then re-run `scripts/verify.sh --changed --since main` in a separate turn.
   - If non-trivial production logic changed, run one confirmation check (`scripts/check-rules.py --audit-diff HEAD~1..HEAD` + fix-hunk review), capped at max `2` audit-fix rounds (`P-CONVERGENCE`).

## 6. Auto-Commit 2 (Fixes and Optimizations, Conditional)
- Skip if `git -C "<worktree>" status --porcelain` is empty.
- Otherwise re-verify branch `wt/<slug>`, enforce [commit/SKILL.md](../commit/SKILL.md) Step 4 staging guard, and commit: `git -C "<worktree>" commit -m "Fix and optimize <topic>"`.

## 7. Summary and Handoff
Confirm clean `git -C "<worktree>" status --short`, run `scripts/wt.sh title ready --slug <slug>` (`WT: MERGE: <Title>`), and report concisely:
- Branch (`wt/<slug>`), worktree path, and base `main` commit
- Commits (`git -C "<worktree>" log --oneline main..HEAD`) and changed files (`git -C "<worktree>" diff --stat main...HEAD`)
- Step 5 findings addressed (or `none`) and scoped verification summary
- Version-bump exclusions (when applicable): exact `--exclude <target...>` flags for comment/doc/formatting-only edits under `crates/*/src/`, `plugins/*/`, or `docs/specs/*.md`
- Next steps: `/wt-merge <slug>` (local merge + cleanup/GC), `/wt-merge <slug> push`, `/wt-merge all [push]`, `/wt-task continue <slug> <adjustment>`, or `/wt-merge discard <slug>`.
