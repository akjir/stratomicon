---
name: red
description: Adversarial 5-pillar audit (security, stability, speed, readability, efficiency) for Stratomicon crates, frontend, and Core plugins. Triggered by /red [all|changed|<path...>].
---

# Red Team Audit & Hardening Workflow

Trigger: `/red`, `/red all`, `/red changed`, or `/red <path...>`. Enforce `AGENTS.md`, [rust-standards](../rust-standards/SKILL.md), [javascript-standards](../javascript-standards/SKILL.md), [core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md), and `docs/specs/*.md` adversarially.

## 1. Scope & Isolated Context Dispatch
Audit **every file in an isolated context window**:
1. **Single File (`/red <file>`):** Audit directly (or 1 `research` subagent) focused exclusively on that file.
2. **Multi-File / Dir / Changed (`/red <path...>`, `/red changed`):**
   - Expand dirs to hand-written `.rs`, `.js`, `.css`, `.html`, `plugin.nom` (exclude `target/`, `crates/stratomicon-app/gen/`, `.wasm`).
   - `/red changed`: verify `git rev-parse --is-inside-work-tree`; collect non-deleted tracked + untracked (`git diff --name-only --diff-filter=d HEAD -- '*.rs' '*.js' '*.css' '*.html' '*/plugin.nom'` and `git ls-files --others --exclude-standard -- '*.rs' '*.js' '*.css' '*.html' '*/plugin.nom'`); stop if empty.
   - Spawn **1 `research` subagent per file** (`Model: "inherit"`) with Sec 2 rules (`.rs` -> `rust-standards`, `.js`/`.mjs` -> `javascript-standards`, UI/plugin/service paths -> [core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md)). Audit ONLY the assigned file (read external files solely to verify contracts).
3. **Full Project (`/red`, `/red all`):** 1 `research` subagent per hand-written prod file in bottom-up waves (wait per wave):
   - **Wave 1:** `crates/stratomicon-{library,plugin,ruleset}/src/**`, `plugins/core/app-pdf/wasm/src/**`
   - **Wave 2:** `crates/stratomicon-{core,protocol}/src/**`
   - **Wave 3:** `crates/stratomicon-{server,app}/src/**`, `crates/stratomicon-app/build.rs`
   - **Wave 4:** `frontend/**/*.{js,html,css}`, `plugins/core/*/ui/*.{js,css}`, `plugins/core/*/plugin.nom`

## 2. Five-Pillar Audit (Subagent Rules)
Assume the file is flawed. Enforce `rust-standards` (`.rs`), `javascript-standards` (`.js`/`.mjs`), and [core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md) PLUS Stratomicon checks:
1. **Security:** Crate DAG, `CoreApi`-only external access, `P-IO-ISOLATION` (no core `println!`/`eprintln!`/`dbg!`), `P-TRANSPORT-BOUNDARY`, fail-closed live descriptor checks (`open_verified_file()`, post-open metadata/inode verification) and ancestor-directory symlink containment, `CorePluginWhitelist`, Core-only `placement bottom`/`log:*`, `PluginTrustPolicy`, `wasm.mode`, `stratomicon-plugin://` `403`, static `/sandbox` CSP allowlist, MCP exclusions, loopback `Origin`/Bearer auth, embedded `409`, `core.excluded_paths` (no existence oracles), WebDAV/Android (`usesCleartextTraffic="false"`, `allowBackup="false"`, TLS/scheme/userinfo/traversal), `.nom` injection/`MAX_*` bounds; pervasive diagnostic logging (errors/denials/degradations/milestones via zero-alloc `LogFilterGate`/`record_log_lazy`, strict secret/content redaction, loop-safe, `7`-day/`5`-file retention & Clear/Disable deletion).
2. **Stability:** `rust-standards` Sec 4 (`CoreVaultPhase`/SQLite teardown on switch, off-lock generation/lease/unwind races across `CoreBridge`, watchers, and `FileChunkStream` truncation); `javascript-standards` Sec 4 (disposal of listeners/timers/observers/`AbortController`/SSE/unlisteners/`URL.revokeObjectURL`/`/system-file/<token>` grants/WebVTT tracks, post-`await` disposed/`signal.aborted`/`vault_epoch`/unload guards); test rigor (`P-TDD-FIRST`, `P-TEST-MIRROR`, `M-*` incl. SQLite, transport, logging spies, primitive assertions).
3. **Speed, Memory & Heap:** `rust-standards` Sec 3 + `references/performance-and-memory.md`; `javascript-standards` Sec 4 + `references/performance-and-testing.md`; lazy video facades, `observeTileVisibility` + `trimMemory()`, `contain: layout paint`, zero `backdrop-filter`, zero layout-property CSS transitions.
4. **Readability, UI Coherence & Layout:** `rust-standards` Sec 1-2 & 4; `javascript-standards` Sec 1-2 & 4; `STRAT-UI-017..019` minimalism (`stratomicon-ui` `25` builders across `frontend/views/` and plugins, `28px` toolbars vs `34px` forms, max `1` primary CTA, persistent incremental drawers, `:focus-visible`, Sentence case UI, `.nom` syntax vs display split). Never flag file line counts (`P-FILE-SIZE`), bounded/clear nested loops, 4th-level cohesive indentation, cohesive loops `> 25`L, central dispatchers `> 40`L, or omitted docs on trivial boilerplate (`P-FN-DOCS`).
5. **Efficiency:** `P-NO-DEAD-CODE`, `P-NO-IGNORE`, DRY reuse of `stratomicon-library`/`stratomicon-protocol`/`stratomicon-ui`, idiomatic Rust/JS traits/state.

**Output Contract:** ONLY `"SECURE"` (zero nitpicks outside rules/specs) OR:
`[Security|Stability|Speed|Readability|Efficiency] <file>:<lines> | <Rule IDs> | <Trigger/Defect>`

## 3. Report, Approval & Remediation
- **Pragmatic Boundary:** Bounded required allocations (`P-BOUND-ALLOC`, `Cow::Owned` unescaped text, `OsString` args, `format!` errors) = `"SECURE"`. Flag only unbounded (OOM/DoS), thrashing, leaks, or avoidable waste.
- **All Clean:** Report **"SECURE"** and stop.
- **Findings:** Present one **Audit Report & Remediation Plan** and **wait for explicit user approval**: (1) **SECURE** files, (2) findings grouped bottom-up (`library` -> `plugin`/`ruleset` -> `core` -> `protocol` -> `server` -> `app` -> `frontend/` -> `plugins/core/`) with pillar, file:lines, vector, rule IDs, TDD fix + test.
- **Remediation (after approval):** 1-2 files direct; 3+ files via disjoint `self` subagents (`P-SUBAGENT-ISOLATION`, edit-only Rust with single parent Cargo barrier). Per file: Red failing `M-*` tests -> Green & Refactor + diagnostic logs -> scoped verification (`scripts/verify.sh --crate|--frontend|--plugin` with OS `timeout` and `NotificationTimeoutSeconds`). Set `schedule` watchdogs and clean up completed/wedged subagents.
- **Bounded Convergence (`P-ANTI-HANG`, `P-CONVERGENCE`):** Cap iterative loops at **max 3 passes**. Pass 1 covers all 5 pillars; Pass 2+ reports only provable Security/Stability defects and fix regressions. If 2 consecutive passes hit the same subsystem, enforce unified root invariants across callers, then run at most one time-capped (`<= 5 min`), diff-scoped check on touched paths (send a `60s` wrap-up `send_message` on watchdog expiry before killing). Stop once `SECURE`, zero confirmed defects remain, or the diff-scoped check finishes.
- **Finalization:** Run full `scripts/verify.sh` once at wave barrier (plus `--e2e` for UI/shell/plugin changes); report concisely; never `git commit`.
