# Mode 4: `all [push]` (Autonomous Sequential Batch Merge)

Load for `/wt-merge all` or `/wt-merge all push`. Sequentially merges strictly `WT: REVIEW: <Title>` ready `wt/*` worktrees without pauses, skipping `WTC:*`, `WT: ANALYZE:`/`DRAFT:`/`BUILDING:`/`MERGING:`, bare/empty titles, active turns, and unbound/dirty worktrees.

## Guardrails
- **Zero pauses:** Resolve unambiguous mechanical conflicts/repairs within `AGENTS.md`. On design/contract/security/dep/UX ambiguity: `rollback-main`, keep `<worktree>`, restore originating `WT: REVIEW:`, record blocker, and continue.
- **Sequential & OOM-capped:** Merge `1` worktree at a time via `verify.sh --memory-cap` with `CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}"`, OS `timeout`, and `NotificationTimeoutSeconds`.

## Procedure

### 1. Preflight & Queue Snapshot (Before Mutating Runner Title)
- Confirm `main`, empty `git status --porcelain`, and (with `push`) `git remote get-url origin`; abort without mutating titles on failure.
- Run `scripts/wt.sh ready-list --porcelain` BEFORE `title merging-all` so self-owned `WT: REVIEW:` stays `ready`. Track `ready` rows (oldest-tip-first, `RUN_STATE_IDLE`, non-campaign), `skip` reasons, `self_owned_slug`, any prior unqueued runner state (`analyze`/`draft`/`building`), and pre-batch base title via `branch.wt/<slug>.antigravityConversationId`. Stop cleanly if `0` ready.

### 2. Mark Runner & Publish Checklist
- Build `<short summary>` from the queued worktrees' concise topics using `"<N> tasks (<topic1>, <topic2>, ...)"` (e.g. `"4 tasks (media, focus, player, context menu)"`, or `"<topic>"` for `1` item; never generic labels like `"Merge N review worktrees"` or `"Git Worktree Merge All"`), run `scripts/wt.sh title merging-all --title "<short summary>"` (`WT: ALL: MERGING: <short summary>`), and publish `update_steps` (`1..N` plus final report).

### 3. Sequential Per-Worktree Loop (`1..N`)
For each queued `<slug>`:
1. **Live TOCTOU check:** Confirm clean `main` and `scripts/wt.sh ready-list --slug <slug> --allow-current-merging --porcelain`; skip and continue if no longer `ready`.
2. **Mark originating:** Run `scripts/wt.sh title merging --slug <slug> --origin-only` (runner keeps `WT: ALL: MERGING:` and is never recorded on the branch).
3. **Squash-merge, rebase, bump & verify ([SKILL.md](../SKILL.md) Mode 3 Steps 2-5):**
   - Run `merge-squash <slug>` (on conflict, execute Mode 3 Step 2 rebase, `main...HEAD` drift check, and `<worktree>` verify, max `2` passes). On empty squashed diff or `0` commits ahead: never auto-discard; restore `title review --slug <slug> --origin-only`, record blocker (`already on main; run /wt-merge discard <slug>`), and continue.
   - Preview `bump-versions.py --staged --json` + `--apply` (rebuild `pdf_toolkit.wasm` if bumped), then verify on `main`:
     ```bash
     CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 360 bash scripts/verify.sh --changed --mode merge --memory-cap 14G
     ```
   - On failure: `rollback-main`; repair mechanical errors in `<worktree>` (max `2` passes); on ambiguity, staging violation, or `2` failed passes, abort rebase, confirm `rollback-main`, restore `title review --slug <slug> --origin-only`, record blocker, and continue.
   - On green: enforce [commit/SKILL.md](../../commit/SKILL.md) Step 4 and commit on `main` (`Versions:` trailer if bumped).
4. **Cleanup & GC:** Run `scripts/wt.sh cleanup <slug> --origin-only` (removes worktree/branch, restores originating title, runs `cargo-gc.py`; runner keeps `WT: ALL: MERGING:`). Mark item `done`.

### 4. Pre-Push Gate & Push (If `push` and `>= 1` Commit Landed)
```bash
CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 900 bash scripts/verify.sh --push --memory-cap 16G
```
On green, run `git push origin main` (`pre-push` hook reuses stamp); on failure, report without reverting landed commits.

### 5. Finalize Runner Title & Report
- Restore runner title: if `self_owned_slug` ended blocked and open -> `title review --slug <self_owned_slug> --title "<original base title>"`; if runner owns an open unqueued worktree -> restore prior state (`analyze`/`draft`/`building`) + `--title "<original base title>"`; else `title clear` (strips `WT: ALL: MERGING: ` and keeps `<short summary>`).
- Run `scripts/wt.sh ready-list` and `git status -sb`, mark all `update_steps` `done`, and report merged items (commit, versions, rebase/repair notes), blocked items, skipped/newly ready items, push result, and status.
