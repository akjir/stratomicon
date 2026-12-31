# Mode 4: `all [push]` (Autonomous Sequential Batch Merge)

Load for `/wt-merge all` or `/wt-merge all push`. Enforces the `REVIEW`-only merge gate: sequentially merges strictly `WT: REVIEW: <Title>` ready `wt/*` worktrees without pauses while skipping `WTC:*` campaigns, `WT: ANALYZE:`/`DRAFT:`/`BUILDING:`/`MERGING:` tasks, bare/empty titles, running conversations, and unbound/dirty worktrees.

## Autonomous Guardrails
- **Zero pauses:** Resolve unambiguous mechanical conflicts/repairs autonomously within `AGENTS.md`. On design, contract, security, dependency, or UX ambiguity: run `rollback-main`, keep `<worktree>`, restore originating title to `WT: REVIEW:`, record blocker, and continue.
- **Sequential & OOM-capped:** Merge `1` worktree at a time (never overlap `cargo`). Use `scripts/verify.sh --memory-cap <limit>` with `CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}"`, OS `timeout`, and `NotificationTimeoutSeconds`.

## Procedure

### 1. Preflight & Queue Snapshot (Before Mutating Runner Title)
- **Clean `main` & remote:** Confirm `main` branch, empty `git status --porcelain`, and (with `push`) `git remote get-url origin`; abort without mutating titles if any fail.
- **Snapshot:** Run `scripts/wt.sh ready-list --porcelain` BEFORE `title merging-all` so self-owned `WT: REVIEW:` stays `ready`. Keep `ready` rows (oldest-tip-first, `RUN_STATE_IDLE`, non-campaign) and `skip` reasons; track `self_owned_slug`, any prior unqueued runner state (`analyze`/`draft`/`building`), and the runner's pre-batch base title when it owns an open worktree via `branch.wt/<slug>.antigravityConversationId`.
- **Empty queue:** If `0` ready, print `scripts/wt.sh ready-list` + skips and stop cleanly.

### 2. Mark Runner & Publish Checklist
- Summarize the queued items concisely (short topics or slugs, e.g. `"Auth fix, UI tokens"` or `"3 tasks (auth, ui, docs)"`) and run `scripts/wt.sh title merging-all --title "<short summary>"` (`WT: ALL: MERGING: <short summary>`).
- Publish `update_steps` with one step per queued `<slug>` plus a final verification/report step.

### 3. Sequential Per-Worktree Loop (`1..N`)
For each queued `<slug>`:
1. **Live TOCTOU check:** Confirm clean `main` and run `scripts/wt.sh ready-list --slug <slug> --allow-current-merging --porcelain`. If no longer `ready`, record live skip reason, update `update_steps`, and continue.
2. **Mark originating merging:** Run `scripts/wt.sh title merging --slug <slug> --origin-only` so originating conversation(s) show `WT: MERGING: <Task Title>` while the batch runner keeps `WT: ALL: MERGING: <short summary>` and is never recorded on the branch.
3. **Squash-merge, rebase, bump & verify (Mode 3 Steps 2-5 in [SKILL.md](../SKILL.md)):**
   - Run `scripts/wt.sh merge-squash <slug>`. On conflict, execute Mode 3 Step 2 rebase, `main...HEAD` drift check, and `<worktree>` verification (`scripts/verify.sh --changed --since main --memory-cap 14G`, max `2` passes).
   - On empty squashed diff or `0` commits ahead: never auto-discard; restore `scripts/wt.sh title review --slug <slug> --origin-only`, record blocker (`already on main; run /wt-merge discard <slug>`), and continue.
   - Run `python3 -B scripts/bump-versions.py --staged --json`, verify behavioral changes, then `--apply` (rebuild `pdf_toolkit.wasm` if bumped) before verification.
   - Verify on `main`:
     ```bash
     CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 360 bash scripts/verify.sh --changed --mode merge --memory-cap 14G
     ```
   - **On failure:** Run `rollback-main`. Repair mechanical errors in `<worktree>` and retry (max `2` passes). On design choices, staging violations, or `2` failed passes: abort rebase, confirm `rollback-main`, restore `title review --slug <slug> --origin-only`, record blocker, and continue.
   - **On green:** Enforce [commit/SKILL.md](../../commit/SKILL.md) Step 4 and commit on `main` (`Versions:` trailer if bumped).
4. **Cleanup & GC:** Run `scripts/wt.sh cleanup <slug> --origin-only` (removes worktree/branch, strips originating title to `<Task Title>`, runs `cargo-gc.py`; runner keeps `WT: ALL: MERGING: <short summary>`). Mark item `done` in `update_steps`.

### 4. Single Pre-Push Gate & Push (If `push` and `>= 1` Commit Landed)
```bash
CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 900 bash scripts/verify.sh --push --memory-cap 16G
```
- On green exit, run `git push origin main` (`pre-push` hook reuses stamp). On failure, report without reverting landed commits.

### 5. Finalize Runner Title & Report
- **Restore title:** If `self_owned_slug` ended blocked and open, run `title review --slug <self_owned_slug> --title "<original base title>"`; if runner owns an open unqueued worktree, restore its prior state (`analyze`/`draft`/`building`) with `--title "<original base title>"`; else `title clear` (strips `WT: ALL: MERGING: ` leaving `<short summary>`).
- **Report:** Run `scripts/wt.sh ready-list` and `git status -sb`, mark all `update_steps` `done`, and report merged items (commit, versions, rebase/repair notes), blocked items, skipped/newly ready items, push result, and `git status -sb`.
