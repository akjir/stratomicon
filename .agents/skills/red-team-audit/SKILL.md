---
name: red
description: Adversarial 5-pillar audit (security, stability, speed, readability, efficiency) for Stratomicon crates, frontend, and Core plugins. Triggered by /red [all|changed|<path...>].
---

# Red Team Audit & Hardening Workflow

Trigger: `/red`, `/red all`, `/red changed`, or `/red <path...>`. Enforce `AGENTS.md`, `rust-standards`, `javascript-standards`, and `docs/specs/*.md` adversarially.

## 1. Scope & Isolated Context Dispatch
Audit **every file in an isolated context window**:
1. **Single File (`/red <file>`):** Audit directly (or 1 `research` subagent) focused exclusively on that file.
2. **Multi-File / Dir / Changed (`/red <path...>`, `/red changed`):**
   - Expand dirs to hand-written `.rs`, `.js`, `.css`, `.html`, `plugin.nom` (exclude `target/`, `crates/stratomicon-app/gen/`, `.wasm`).
   - `/red changed`: verify `git rev-parse --is-inside-work-tree` (abort if not Git); collect non-deleted tracked + untracked (`git diff --name-only --diff-filter=d HEAD -- '*.rs' '*.js' '*.css' '*.html' '*/plugin.nom'` and `git ls-files --others --exclude-standard -- '*.rs' '*.js' '*.css' '*.html' '*/plugin.nom'`); stop if empty.
   - Spawn **1 `research` subagent per file** (`Model: "inherit"`) with Sec 2 rules, directing `.rs` -> `.agents/skills/rust-standards/SKILL.md` (+ `references/` as needed) and `.js`/`.mjs` -> `.agents/skills/javascript-standards/SKILL.md` (+ `references/` as needed). Audit ONLY the assigned file (read external files solely to verify contracts/helpers).
3. **Full Project (`/red`, `/red all`):** 1 `research` subagent per hand-written prod file in bottom-up waves (wait per wave):
   - **Wave 1:** `crates/stratomicon-library/src/**`, `crates/stratomicon-plugin/src/**`, `crates/stratomicon-ruleset/src/**`, `plugins/core/app-pdf/wasm/src/**`
   - **Wave 2:** `crates/stratomicon-core/src/**`, `crates/stratomicon-protocol/src/**`
   - **Wave 3:** `crates/stratomicon-server/src/**`, `crates/stratomicon-app/src/**`, `crates/stratomicon-app/build.rs`
   - **Wave 4:** `frontend/**/*.{js,html,css}`, `plugins/core/*/ui/*.{js,css}`, `plugins/core/*/plugin.nom`

## 2. Five-Pillar Audit (Subagent Rules)
Assume the file is flawed. Enforce full `rust-standards` (`.rs`) and `javascript-standards` (`.js`/`.mjs`) PLUS Stratomicon checks:
1. **Security:** Crate DAG, `CoreApi`-only external access, `P-IO-ISOLATION` (no core `println!`/`eprintln!`/`dbg!`), `P-TRANSPORT-BOUNDARY` (`frontend/transport/`), `rust-standards` Sec 5, `javascript-standards` Sec 3; `CorePluginWhitelist`, Core-only `placement bottom`/`log:read`/`log:manage`, `PluginTrustPolicy`, `wasm.mode`, `stratomicon-plugin://` `403`, MCP mutation exclusions, loopback `Origin`/Bearer auth, embedded `409` `vault_switch_locked_by_app`; WebDAV/Android (`usesCleartextTraffic="false"`, `allowBackup="false"`, TLS/scheme/userinfo/traversal), `.nom` injection/`MAX_*` bounds; logging PII/secrets, disabled-log zero-alloc, `7`-day/`5`-file retention & Clear/Disable deletion.
2. **Stability:** `rust-standards` Sec 4 (`CoreVaultPhase`/SQLite teardown on switch); `javascript-standards` Sec 4 (disposal of listeners/timers/observers/`AbortController`/SSE/Tauri unlisteners/`URL.revokeObjectURL`, post-`await` guards for disposed views/`signal.aborted`/`vault_epoch`/plugin unload); test rigor (`P-TDD-FIRST`, `P-TEST-MIRROR`, all `M-*` incl. SQLite & `frontend/transport/` parity, real mechanics, determinism).
3. **Speed, Memory & Heap:** `rust-standards` Sec 3 & `references/performance-and-memory.md`; `javascript-standards` Sec 4 & `references/performance-and-testing.md`.
4. **Readability & Layout:** `rust-standards` Sec 1, 2, 4; `javascript-standards` Sec 1, 2, 4; Sentence case UI, `.nom` syntax vs display split; never flag file line counts (`P-FILE-SIZE`), bounded/clear nested loops (`P-LOOP-COMPLEXITY`), 4th-level cohesive indentation, cohesive loops over 25 lines, central dispatchers over 40 lines, or omitted docs on trivial internal boilerplate (`P-FN-DOCS`).
5. **Efficiency:** `P-NO-DEAD-CODE`, `P-NO-IGNORE`, DRY reuse of `stratomicon-library`/`stratomicon-protocol`, idiomatic Rust/JS traits/state.

**Output Contract:** ONLY `"SECURE"` (zero nitpicks outside rules/specs) OR:
`[Security|Stability|Speed|Readability|Efficiency] <file>:<lines> | <Rule IDs> | <Trigger/Defect>`

## 3. Report, Approval & Remediation
- **Pragmatic Boundary:** Bounded required allocations (`P-BOUND-ALLOC`, `Cow::Owned` unescaped text, `OsString` args, `format!` errors) = `"SECURE"`. Flag only unbounded (OOM/DoS), thrashing, leaks, or avoidable waste.
- **All Clean:** Report **"SECURE"** and stop.
- **Findings:** Present one **Audit Report & Remediation Plan** and **wait for explicit user approval**: (1) **SECURE** files, (2) findings grouped bottom-up (`library` -> `plugin` / `ruleset` -> `core` -> `protocol` -> `server` -> `app` -> `frontend/` -> `plugins/core/`) with pillar, file:lines, vector, rule IDs, TDD fix + test.
- **Remediation (after approval):** 1-2 files direct; 3+ files via disjoint `self` subagents (`P-SUBAGENT-ISOLATION`) in bottom-up waves (or sequential Rust if Cargo lock contends). Per file: Red failing `M-*` tests -> Green & Refactor + diagnostic logs -> scoped verification (`scripts/verify.sh --crate`/`--frontend`/`--plugin` with OS `timeout` and `NotificationTimeoutSeconds`). Set a `schedule` watchdog timer while waiting on waves and kill completed or wedged subagents.
- **Bounded Convergence (`P-ANTI-HANG`, `P-CONVERGENCE`):** Cap iterative audit-remediate loops at **max 3 passes** (even on open-ended hardening prompts). Pass 1 covers all 5 pillars; Pass 2+ MUST report only provable Security/Stability defects and regressions introduced by prior fixes (zero style nitpicks or speculative micro-edge-cases). If 2 consecutive passes hit the same subsystem, stop branch-level patches, decide and enforce unified root invariants across callers, then run at most one time-capped (`<= 5 min`), diff-scoped regression check on touched paths only (never re-read full test suites). On watchdog expiry for a scanning verifier, send a wrap-up `send_message` with a `60s` hard cap to collect verified findings immediately before termination. Stop once `SECURE`, zero confirmed defects remain, or the diff-scoped check finishes.
- **Finalization:** Run full `scripts/verify.sh` once at wave barrier (plus `--e2e` for UI/shell/plugin changes); report concisely; never `git commit`.
