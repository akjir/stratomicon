---
name: wt-task
description: Executes a task inside an isolated local-only wt/<slug> Git branch and sibling worktree with user plan review, TDD implementation, script-driven impact verification, sharpened 2-pass security/performance audit, token discipline, and local worktree auto-commits. Triggered by /wt-task [<slug>] <task> or /wt-task continue <slug> <follow-up>.
---

# Isolated Worktree Task Workflow (`/wt-task`)

Trigger: `/wt-task [<slug>] <task>` or `/wt-task continue <slug> <follow-up>`.

Invoking `/wt-task` explicitly authorizes local-only auto-commits **exclusively** on the `wt/<slug>` branch inside its sibling worktree (`../stratomicon-wt/<slug>`).
- Never commit on `main` or any non-`wt/` branch.
- Never run `git push` on `wt/<slug>` and never set an upstream tracking branch.
- Never apply architectural minor version bumps (`X.Y.0` -> `X.(Y+1).0`) or update `docs/codebase-map.md` Section 1.2 version numbers for existing crates, plugins, or specifications during `/wt-task`; version bumps happen strictly when landing into `main` via `/wt-merge` (or `/commit`).
- **Conversation title lifecycle:** Keep the Antigravity conversation title synchronized via `scripts/wt.sh title` (`WT: <Title>` while active, `WT: MERGE: <Title>` once ready to merge, `WT: MERGE: RUN: <Title>` while `/wt-merge` runs, and `<Title>` when merged or discarded; silent no-op outside Antigravity).
- **Script-driven verification and token discipline:** Never decide verification scope by LLM guesswork or run redundant overlapping ad-hoc checks. Always delegate scope calculation to `scripts/verify.sh --changed --since main` (backed by `scripts/impact-scope.py`: live Cargo reverse-DAG, static JS ES-module reverse-import graph, contract/manifest/seed fan-out, and cross-OS `cfg` detection) with default quiet failure-only output (`--verbose` only when debugging raw passing traces). Orient via `docs/codebase-map.md` and `grep -n`, range-read large files (`StartLine`/`EndLine`), and batch independent read, search, and edit tool calls in parallel.
- Run builds and tests inside the worktree with an OS `timeout` and `NotificationTimeoutSeconds` (`P-ANTI-HANG`). Use `CARGO_TARGET_DIR="<cargo_target_dir>"` (`../stratomicon-wt/.target`) for sequential single-worktree runs, or `unset CARGO_TARGET_DIR` (isolated gitignored `build/cargo` from `.cargo/config.toml`) whenever concurrent Rust worktrees are active and modifying workspace crates (`crates/*`).

## 1. Sync Conversation Title, Create Branch and Worktree (from Clean `main` HEAD)
- **Conversation title (always first, before any guard or worktree creation):** Immediately run `scripts/wt.sh title active --fallback "<concise task title>"` (adding `--slug <slug>` when invoked as `continue <slug> ...`). This ensures the conversation title shows `WT: <Title>` on every `/wt-task` start regardless of whether a worktree is created yet, and resets `WT: MERGE: <Title>` back to `WT: <Title>` on `continue`.
- **Question / clarification guard:** If the prompt only asks a question or describes no actionable repository change, answer or clarify first without creating a branch or worktree (keeping `WT: <Title>` on the conversation until resolved or cancelled via `scripts/wt.sh title clear`).
- **New task:** Derive a short lowercase kebab-case `<slug>` (`[a-z0-9._-]`, max 64 chars) or use the provided `<slug>`. Run `scripts/wt.sh create <slug>` to branch local-only `wt/<slug>` (`--no-track`) from the latest commit of `main` into `../stratomicon-wt/<slug>`, initialize `../stratomicon-wt/.target`, seed gitignored `Cargo.lock` files from primary root when present, ensure the managed local `pre-push` hook when no custom hook exists, and bind the current conversation ID to local `branch.wt/<slug>` config. Record `worktree` and `cargo_target_dir` from stdout. Never modify the primary `main` checkout.
- **Follow-up (`continue <slug> <follow-up>`):** Run `scripts/wt.sh status <slug>` to resolve the existing `worktree` and `cargo_target_dir`, confirm `wt/<slug>` exists, then proceed to Step 2 inside that worktree. If the follow-up is a narrow, unambiguous verification, compiler, or test fix (1 to 3 files, zero architectural or UX choices), skip the Step 2 approval pause and proceed directly to Step 3.

## 2. Plan and Refine (User Approval Gate)
1. Inspect relevant code, specs, and tests strictly inside `<worktree>` (not the primary checkout, so unrelated uncommitted edits on `main` never leak into the plan).
2. Draft a concise implementation plan covering scope, affected files, invariants, a 2-line **Security and Performance Risk Check** (trust boundaries, `MAX_*` bounds/TOCTOU, allocations/complexity, locking/disposal), TDD test plan, and open edge cases. If inspection reveals that a prompt naturally splits into `2..=6` ordered work packages (or mixes a multi-crate architectural feature with independent follow-ups), explicitly propose the ordered package breakdown and offer executing it autonomously via `.agents/skills/wt-campaign/SKILL.md` (`/wt-campaign`) using sequential `wt/<slug>` worktrees and local `/wt-merge` landings (discarding or reusing any empty initial worktree once approved).
3. Present the plan to the user and **stop to wait for approval or refinements**. Do not edit code before explicit approval.
4. If the user cancels during plan review on a newly created empty worktree, run `scripts/wt.sh discard <slug>` so no orphan branch or directory remains (this also strips the `WT:` title prefix back to `<Title>`). If cancelled before any worktree was created, run `scripts/wt.sh title clear`.

## 3. Implement and Run Script-Driven Scoped Verification (TDD)
1. **Sync fresh base before first edit:** If `<worktree>` is clean with `0` commits ahead of base and `main` advanced during plan review (`git -C "<worktree>" rev-list --count HEAD..main` > 0), run `git -C "<worktree>" merge --ff-only main` and re-read any planned target files that changed in `HEAD..main` before editing.
2. Implement the approved plan strictly inside `<worktree>` following `AGENTS.md`, `stratomicon-dev-workflow` (`P-TDD-FIRST`), `rust-standards`, `javascript-standards`, `nom-spec-workflow` (when `.nom`/rulesets/index change), and `update-documentation` (sync affected docs/SVGs, excluding minor version bumps on existing crates, plugins, or specs).
3. Never invoke build, test, or verification commands in the same parallel tool turn as `edit_file` or `write_file`.
4. Before committing, run automated scoped verification inside `<worktree>` (covers committed branch changes and uncommitted edits, automatically resolving Cargo reverse-DAG dependents, JS ES-module reverse-import tests, `tsc`, contract/manifest/seed fan-out, and platform-triggered cross-target Clippy):
   ```bash
   cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 300 scripts/verify.sh --changed --since main
   ```
   Fix all failures until green.
   - **Shared target-cache collision and fingerprint guard:** Because sibling worktrees share identical crate names, versions, and features, `CARGO_TARGET_DIR="../stratomicon-wt/.target"` can both (a) reuse a binary baked with another worktree's `env!("CARGO_MANIFEST_DIR")` (`NotFound` referencing another worktree or `Finished` without recompiling) and (b) suffer concurrent workspace `.rmeta`/`.rlib` clobbering (`error[E0432]: unresolved import` for symbols just added in an upstream crate such as `stratomicon-library`) when another active worktree compiles simultaneously. For a one-shot stale timestamp, `touch` the edited/tested crate's `src/lib.rs` (and `tests/integration.rs`); if other Rust worktrees are active concurrently or `touch` fails/recurs, drop the shared cache via `unset CARGO_TARGET_DIR` so Cargo builds into the worktree-local gitignored `build/cargo` directory without dirtying `git status`.

## 4. Auto-Commit 1 (Implementation)
1. Verify current branch in `<worktree>` equals `wt/<slug>`: `git -C "<worktree>" branch --show-current`. Abort if not `wt/<slug>`.
2. Stage with `git -C "<worktree>" add -A`, then inspect `git -C "<worktree>" status --short` and `git -C "<worktree>" diff --cached --stat`.
3. Enforce the staging guard from `.agents/skills/commit/SKILL.md` Step 4: abort immediately if any disposable build/package artifacts (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`) or local/secret files (`.stratomicon/`, `*.sqlite3`, `settings.json`, `config.nom`, `.env`, private keys, credentials) are staged.
4. Commit with a concise factual imperative English subject (`P-LANG-RULES`, no version-bump body): `git -C "<worktree>" commit -m "<subject>"`.

## 5. Sharpened Two-Pass Security, Performance, and Defect Audit
Invest deliberate rigor here rather than rushing through a single superficial check. Operate strictly on `git -C "<worktree>" diff main...HEAD` (three-dot merge-base syntax; inspect touched hunks and only the minimum surrounding lines needed to verify invariants, never re-reading whole unchanged files).

1. **Pass 5a (Automated Diff Pre-Scan + Adversarial Security Lens):**
   - Run the zero-token mechanical pre-scanner first:
     ```bash
     cd "<worktree>" && timeout 60 python3 scripts/check-rules.py --audit-diff main...HEAD
     ```
   - Inspect every emitted cue and adversarially audit all changed hunks against `.agents/skills/rust-standards/references/security-and-testing.md` (for `.rs`) and `.agents/skills/javascript-standards/references/security-checklist.md` (for `.js`/`.mjs`):
     - Trust boundaries, capability/permission checks, `CoreApi`/transport isolation, MCP mutation exclusions, `core.excluded_paths` (no existence oracles).
     - Path containment, symlink/TOCTOU races, `Read::take(MAX_*)` / `MAX_*` bounds before parse or allocate, injection/XSS/prototype pollution/ReDoS, CSP/sandbox/origin handshakes, secret/PII redaction, cross-OS Windows/Linux/Android behavior.
2. **Pass 5b (Adversarial Performance, Memory, and Disposal Lens):**
   - Audit all changed hunks against `.agents/skills/rust-standards/references/performance-and-memory.md` and `.agents/skills/javascript-standards/references/performance-and-testing.md`:
     - Algorithmic complexity (`O(n * m)` on large vaults), avoidable hot-path allocations/clones/re-scans, SQLite WAL / lock hold times, async/IPC monomorphization bloat, DOM layout thrashing / batching, listener/timer/observer/ObjectURL/stream disposal, post-`await` disposed/stale-`vault_epoch`/plugin-unload races, and missing `M-*` security, boundary, or lifecycle regression tests.
   - Reject speculative rewrites and scope expansion (`P-CONVERGENCE`).
3. **Remediate, Verify, and Confirm (Bounded Max 2 Rounds):**
   - If Pass 5a or Pass 5b finds verifiable security, performance, stability, or test defects, apply minimal targeted fixes with TDD regression tests proving each fix, then re-run automated scoped verification (in a separate tool turn after edits complete):
     ```bash
     cd "<worktree>" && CARGO_TARGET_DIR="<cargo_target_dir>" timeout 300 scripts/verify.sh --changed --since main
     ```
   - When non-trivial production logic changed during remediation, run one final bounded confirmation pass (`scripts/check-rules.py --audit-diff HEAD~1..HEAD` + hunk check on the new fix diff) to confirm zero introduced regressions, capped at max `2` audit-fix rounds total (`P-CONVERGENCE`).

## 6. Auto-Commit 2 (Fixes and Optimizations, Conditional)
- If Step 5 produced zero file changes (`git -C "<worktree>" status --porcelain` is empty), skip Commit 2 (never create an empty commit).
- Otherwise, re-verify branch `wt/<slug>`, run `git -C "<worktree>" add -A` with the same Step 4 artifact/secret staging guard, and commit concisely (`git -C "<worktree>" commit -m "Fix and optimize <topic>"`).

## 7. Summary and Handoff
Confirm `git -C "<worktree>" status --short` is empty, run `scripts/wt.sh title ready --slug <slug>` to update the Antigravity conversation title to `WT: MERGE: <Title>`, then stop and report concisely:
- Branch (`wt/<slug>`), worktree path, and base `main` commit
- Commits created (`git -C "<worktree>" log --oneline main..HEAD`)
- Changed files (`git -C "<worktree>" diff --stat main...HEAD`)
- Security, performance, and defect findings addressed in Step 5 (or `none`)
- Automated scoped verification summary passed
- Version-bump exclusions (when applicable): explicitly list any comment-, doc-, or formatting-only edits inside `crates/*/src/`, `plugins/*/`, or `docs/specs/*.md` alongside the exact `--exclude <target...>` flags for `/wt-merge`
- Next steps: `/wt-merge <slug>` to squash-merge, version-bump, run impact-scoped merge verification, commit on `main`, and clean up (+ automatic Cargo GC); `/wt-merge <slug> push` to also run the full workspace pre-push suite and push `main`; `/wt-merge all [push]` to autonomously merge all ready `wt/*` worktrees sequentially; `/wt-task continue <slug> <adjustment>` for follow-up edits; or `/wt-merge discard <slug>` to abort cleanly.
