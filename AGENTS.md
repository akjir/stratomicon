# Stratomicon AI Agent Rules

> [!IMPORTANT]
> Keep descriptive docs under `docs/`. Only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` stay outside `docs/`. Sync this file, `docs/`, SVGs (`docs/codebase-map.md` Sec 1.1), and `stratomicon.code-workspace` on structural changes. Keep strictly `< 24,000` bytes.

## Fast Agent Commands

| Task | Command |
| :--- | :--- |
| Orient / slice / contracts / symbols | `python3 -B scripts/agent-orient.py --changed` (`--brief`, `--paths`, `--slice <command\|nom-block\|plugin\|settings\|svg>`, `--contracts [q]`, `--symbols <file>`, `--tests <paths...>`, `--who-imports <js>`) |
| Preview scoped verification commands | `./scripts/verify.sh --changed --print-commands` (or `--paths <p...> --print-commands`) |
| Scoped inner-loop verification | `./scripts/verify.sh --changed --fail-fast --memory-cap 14G` (`--paths`, `--mode merge`) |
| Full pre-push / CI gate | `./scripts/verify.sh --push --memory-cap 16G` (CI/release: `./scripts/verify.sh --full`) |
| Scale & RSS memory benchmarks | `./scripts/run-scale-benchmarks.sh --rss` (`--profile ci\|standard\|full`, `--timeout <secs>`) |
| Diff audit / JSON / rule explanation | `python3 -B scripts/check-rules.py --audit-diff <range>` (`--json`, `--explain <CODE>`) |

## 1. Core Principles & Workflow

- **Scope:** Local-first `.nom` KMS for **Windows, Linux, Android** (iOS considered via Tauri v2, untested; no macOS) via **Tauri v2**, optional local `axum` HTTP/MCP (no public hosting), and hardened WebDAV sync.
- **Core Pillars:** `.nom` is sole Single Source of Truth; `SQLite` (`INDEX_SCHEMA_VERSION = 9`) is a disposable rebuildable cache. Separate syntax (`NOM Base`), semantics (`STRAT-RULESET`), entity-blind core (`CoreApi`), and UI; share `CoreApi`/`CoreBridge` across GUI and MCP. Keep TierTask replicable without hardcoding it.
- **TDD (`P-TDD-FIRST`):** Red-Green-Refactor (failing test -> minimal code -> refactor, gates green) for all features, parsers, queries, sync, IPC/MCP, UI, and fixes.
- **Language & Hygiene (`P-LANG-RULES`):** Concise factual English (ASD-STE100 80%) across responses, code, comments, docs, tests, skills, errors, and commits regardless of prompt language. Forbid emojis, filler, marketing adjectives, greetings, em-dashes, and `---` outside YAML frontmatter.
- **UI Case & EOL:** Strict Sentence case for UI strings (first word + proper nouns/acronyms: `WebDAV`, `MCP`, `SQLite`, `ID`, `URL`). Enforce LF (`\n`), single EOF newline, and zero trailing whitespace (no CRLF outside parser/injection fixtures).
- **Version Control:** NEVER commit unless explicitly instructed (`/commit`, `/wt-task` on local `wt/<slug>`, `/wt-merge`, `/wt-campaign` after plan approval, or `/release`). SemVer and Git tags omit leading `v` (`1.0.0`).
- **Commit-Time Minor Bumps:** Bump touched existing crates, plugins, or specs (`docs/specs/*.md`) by `+1` minor (`X.Y.0` -> `X.(Y+1).0`) strictly at `/commit` or `/wt-merge` via `scripts/bump-versions.py` (syncing `codebase-map.md` Sec 1.2) and list bumps in commits. Never bump on `wt/<slug>`.
- **Spec Governance (`P-SPEC-VERSION`):** Three tiers in [`docs/spec-governance.md`](docs/spec-governance.md). Specs live at `docs/specs/<nom|strat>-<topic>-spec.md` with exact SemVer `**Version:** X.Y.Z` `>= 0.10.0` and zero `-draft` files/headers.
- **Governance Tiers:** **Cat 1** (`NOM Base`, `NOM Sync`): user confirmation + migration review. **Cat 2** (`STRAT-{RULESET,DOC,CONFIG,PLUGIN,SERVER-MCP,UI-KIT}`): contract tests + migration notes. **Cat 3**: living docs updated directly.
- **Pre-1.0 Policy:** Until `1.0.0`, add zero legacy shims or `.bak` fallbacks for `0.x.y` changes unless requested (Category 1 stays locked). Delete and replace corrupt regular non-symlink local `settings.json`; fail closed read-only with `Warn` on corrupt synced `settings.nom` / `settings/plugins/<id>.nom`.
- **Dependencies (`P-MINIMAL-DEPS`):** Prefer Rust `std`, `stratomicon-library`, vanilla JS, and `frontend/stratomicon-ui/`. Approved Rust deps: `rayon`, `axum`, SQLite, Tauri v2, WebDAV/MCP, codecs/`wasmi`, desktop `notify`/`trash`. NEVER add external crates, JS packages, or vendored assets without user confirmation and rationale.
- **Modularity (`P-VERTICAL-CLARITY`, `P-FILE-SIZE`, `P-CLASS-COHESION`, `P-LOOP-COMPLEXITY`):** Split prod files by responsibility (cue `>~800`L file or `>~300`L JS closure). Orient via `docs/codebase-map.md` or `agent-orient.py`; keep flat control flow (`<= 3` indent, 4th ok for cohesion); review loops `> 25`L and `O(n * m)` scans.
- **Code Hygiene (`P-NO-ABBREV-VARS`, `P-FN-DOCS`, `P-NO-DEAD-CODE`, `P-NO-IGNORE`, `P-LICENSE-HEADER`):** Document public contracts (`///`/JSDoc). Zero JS `export * from`, zero abbreviated vars, zero dead code, zero prod `#[allow(...)]`/`#![allow(...)]`. Prepend 2-line SPDX GPL-3.0-or-later + `Copyright (C) 2026 Stefan Stark` header + blank line.

## 2. Workspace Architecture & Crate Boundaries

Strict unidirectional DAG (`P-ACYCLIC-DAG`, `P-UDF-ARCHITECTURE`, `0` circular SCCs; details in [`docs/architecture.md`](docs/architecture.md) and [`docs/codebase-map.md`](docs/codebase-map.md)):

| Crate (Rank) | Allowed Deps (Never) | Boundary & Key Invariants |
| :--- | :--- | :--- |
| `stratomicon-library` (0) | `std` only (no ext/I/O) | Pure `NOM Base 1.0.0`, Base62 IDs, SemVer, SHA-256, Base64, RFC 9110 HTTP, UTC time, `PathExclusionSet`, tags, `image_xmp/`. |
| `stratomicon-plugin` (1) | `library`, codecs/`wasmi` (no `core`/Tauri) | `STRAT-PLUGIN 0.5.0`: `plugin.nom`, dir/`.nomp`, `CorePluginWhitelist`, risk/trust approvals, routing, declarative views, sync contracts, `wasmi` ABI v2 + LRU. |
| `stratomicon-ruleset` (1) | `library` only (no I/O/`plugin`/`core`) | Pure `STRAT-RULESET 0.5.0`: `compile`, `check_ruleset`, 13 `O(L)` primitives, `::` namespaces, `CompiledRegistry`, read-only validation. |
| `stratomicon-plugin-cli` (2) | `library`, `plugin`, `ruleset`, `serde` | Standalone `strat-plugin` CLI (`init`, `check`, `pack`, `inspect`, `dev`) delegating `.nomp` packing to `stratomicon-plugin`. |
| `stratomicon-core` (2) | `library`, `plugin`, `ruleset` (no `axum`/Tauri) | Passive entity-blind core behind `CoreApi` & WAL `CoreReadHandle`: `StorageLayout` (5 OS-native roots, `STORAGE-PATH-001`), `CacheRuntime`, `MutationCoordinator`, `NOM Sync 1.0.0`, Layer 2 gate, `core.excluded_paths`, `rayon` SQLite v9 (`INDEX_SCHEMA_VERSION = 9`, `db/index.sqlite3`) `FTS5` + XMP tags, WebDAV sync, `STRAT-CONFIG` Settings Store (zero cross-plugin access), `state/workspace.json`, `vault_epoch`. |
| `stratomicon-protocol` (3) | `core`, `serde` (no `axum`/Tauri/I/O) | Entity-blind JSON DTOs, `api-contract.json` loader, and `CoreBridge` (off-lock WASM/index/file/sync/secret) for `app`/`server` parity. |
| `stratomicon-server` (4) | `core`, `protocol`, `axum` (no `app`) | HTTP/SSE (`/api/*`, `/api/events`) + stateless MCP `2026-07-28` (`/mcp`, `--stdio`). Loopback auth, `core.excluded_paths`, `409` locks; excludes `system_fs:*`/`os:launch`/`secrets:*` from HTTP and config/workspace writes from MCP. |
| `stratomicon-app` (5) | `core`, `protocol`, Tauri v2, desktop `server`/`notify`/`trash` | Tauri v2 shell (Windows/Linux/Android; `build.rs` SHA-256 whitelist), Tauri IPC, `stratomicon://core-event`, `stratomicon-plugin://` (`/sandbox`, `/system-file/<token>`, `/thumb/*`), native dialogs/clipboard, desktop `system_fs/`, `vault_watcher/`, embedded server. |

- **Mandatory Core (`required true`, zero WASM):** `app-docs` (`multi`, `nom_entity_host`/`vault_file_host`), `app-sync` (`sync:manage`), `app-log` (`single`, Core-only `placement bottom`).
- **Optional Core (`required false`):** `app-infobox` (`app-infobox::infobox`, `embed_blocks` slots), `app-media` (`placement none`, `app-media::{image,video,audio}`, image annotation), `app-gallery` (`requires app-media`), `app-graph`, `app-pdf` (`placement none`, optional `pdf_toolkit.wasm`), `app-screenshot` (`ribbon_action`, `requires app-media`), `app-table` (`app-table::{table,query}`). See `codebase-map.md` Sec 1.2 & Sec 4.
- **I/O & Transport (`P-IO-ISOLATION`, `P-TRANSPORT-BOUNDARY`):** Isolate pure logic from `fs`/`Command`/SQLite/WebDAV; forbid `println!`/`eprintln!`/`dbg!` in core libs. Flow: `UI -> frontend/transport/ -> Tauri IPC / axum -> CoreBridge -> CoreApi`. App uses Tauri IPC (no local UI port); plugins never call IPC/I/O.
- **Optional Core Parity & Deps:** Only `app-docs` declares unprefixed `namespace core`. Optional Core `.nom` schemas MUST match external parity (`namespace <plugin_id>`, `<plugin_id>::<noun>`, `RulesetOrigin::External`; disabled blocks stay read-only in Display, lossless in Raw). Use `requires` in `plugin.nom`.
- **Host Permissions:** Verified Core plugins permanently hold declared host permissions (`clipboard:*`, `secrets:*`, `system_fs:*`, `system_devices:*`, `os:launch`; reject `set_plugin_host_permissions` with `OriginMismatch`). External plugins need hash-pinned approval.
- **Shell Clipboard & Routing:** Use host clipboard (`context.shell.clipboard`, `registerClipboardTarget`, `Paste as`, `copy_folder`) over content `Duplicate` (keep `Alt+D`). Route vault files via `shell.openVaultFile`, desktop files via `shell.openSystemFile` (revoking grants on teardown), external links via `shell.openExternalLink`.

## 3. Rust Standards

Activate [`.agents/skills/rust-standards/SKILL.md`](.agents/skills/rust-standards/SKILL.md) for all `.rs` work. Centralize pure primitives in `std`-only `stratomicon-library`; use `rayon` for parallel indexing with deterministic single-pass `O(N)` per-file `.nom` parsing.

## 4. Frontend Standards

Activate [`.agents/skills/javascript-standards/SKILL.md`](.agents/skills/javascript-standards/SKILL.md) for all `.js`/`.mjs` work.

- **Shell & DAG:** 3-region Tile App Shell (`strat-ui-framework-spec.md`: flat BSP projection, zero Core hardcodes, `WindowShell` drawers, single vs multi-window, 1 view + Back/Forward per tile). DAG: `stratomicon-ui/`, `transport/` -> `shared/` -> `declarative/`, `tiling/`, `plugin-host/`, `views/` -> `shell/` -> `app.js`.
- **UI Kit & Design (`STRAT-UI-017`..`019`):** Use frozen `context.ui` (7 namespaces, 25 builders, 30 `UI_TOKENS`) and Tier 2 CSS tokens (zero hardcoded colors; Framed Card via `onRegisterCardChrome("framed")`). Adopt `.skit-*`, universal pill/bubble toggles (`createToggle`/`.skit-toggle` for all boolean controls outside `.nom` task checklists), `28px` toolbars vs `34px` forms (max 1 primary CTA), persistent drawer `<input>` handles, and Forced-Colors a11y.
- **Performance, Media & Lifecycle:** Use `observeTileVisibility`, `trimMemory()`, `contain: layout paint`, rAF `ResizeObserver`, zero `backdrop-filter`/layout transitions, lazy video facades, and hardened `app-media`/`PluginMediaUrlPool` media security (strict local URL/MIME/magic-byte allowlists, bounded Base64/blob pools, SVG active-content blocking). Separate `.nom` syntax from display text; dispose listeners/SSE/timers; guard post-`await` writes against disposed views, stale `vault_epoch`, and unloads.
- **Types (Zero Build Step):** Vanilla HTML/CSS/ES-module JS; sync `types/frontend/*.d.ts`, `jsconfig.json`, `jsconfig.strict.json` and run direct `tsc --noEmit` (never `npx tsc`).

## 5. `.nom`, Sync & Platform Security

- **`.nom` Semantics:** Rule-blind `NOM Base 1.0.0`, `NOM Sync 1.0.0`, `STRAT-RULESET`, `STRAT-DOC`: filename-stem titles, 10-char Base62 IDs (`[[<entity>[:<block>]*[|<label>]]]`), 7 core blocks (`text`/`heading`/`properties`/`callout`/`code`/`list`/`divider`), optional `app-infobox`/`app-media`/`app-table` blocks, fixed inline set. Follow `nom-spec-workflow`.
- **Sync Security (`P-TRANSPORT-SECURITY`):** Strict TLS, `http://`/`https://` only; reject userinfo, silent remote `http://` downgrades, and traversal (`.`, `..`, `\0`, `%2F`, symlinks). Keep Android `usesCleartextTraffic="false"` and `allowBackup="false"`. Use binary-safe WebDAV with bounded concurrency against `423 Locked`.
- **Secret Hygiene (`P-SECRET-HYGIENE`):** Never hardcode credentials, store plaintext vault secrets, or expose passwords, tokens, or `Authorization` headers in logs, `Debug`, `Display`, or errors.

## 6. Testing, Diagnostics & Verification

- **Project Tests (plus skill `M-*`):** `M-URI-PATH-EDGE-TESTS` (ID survival on moves/renames), `M-IO-TESTS` (SQLite rebuild parity, WebDAV errors/TLS/auth/`423 Locked`), `M-TRANSPORT-PARITY-TESTS` (Tauri IPC vs `axum`), and `M-REAL-MECHANICS-TESTS` (end-to-end edit/move/interlink/rebuild/sync regressions).
- **Parallel Subagents (`P-SUBAGENT-ISOLATION`):** Disjoint `Write Set`s per write subagent; verify assigned targets, clean up finished subagents, run full gates at wave barrier. Never run concurrent sessions on one working tree; isolate via `scripts/wt.sh` sibling `wt/<slug>` worktrees.
- **Anti-Hang (`P-ANTI-HANG`):** Never allow unbounded waits. Every test/build/E2E command needs OS `timeout` + `NotificationTimeoutSeconds`; direct `node --test` needs `--test-force-exit --test-timeout=...`; frontend tests use `t.after(...)` / `createSafeTestTimers` / `createSandboxTestHarness({ testContext })`; parents set `schedule` watchdogs.
- **Convergence (`P-CONVERGENCE`):** After 2 consecutive passes hitting defects in one subsystem, stop patching, state unified root invariants, and refactor centrally. Run at most one capped diff check, fix once, verify, and conclude. On watchdog hit, `send_message` scanners to emit verified findings within `<= 60s` before killing.
- **Diagnostic Logging (`strat-logging-spec.md`):** Log errors, denials, fallbacks, and lifecycle via `stratomicon-core` (`CORE`/`NOM`/`INDEX`/`SYNC`/`MCP`/`PLUGIN`/`TRANSPORT`/`UI`/`PLUGIN:<id>`), `logShellDiagnostic`, or `context.log`. Gate `debug`/`trace` via `LogFilterGate` (use zero-alloc `PerfTraceSpan` for `trace` performance timing spans), rate-limit spam, redact secrets/paths/content, `7`-day/`5`-file retention.
- **Gates:** Scope checks run via `scripts/impact-scope.py` (quiet failure-only; `--verbose` opt-in). Run `./scripts/verify.sh --changed` (`--mode merge` for `/wt-merge`/`/commit`), `check-rules.py --audit-diff <range>`, `./scripts/verify.sh --push`, `./scripts/verify.sh --full`, and `scripts/wt.sh gc`.

## 7. Open Design Boundaries

Per [`docs/architecture.md`](docs/architecture.md), never silently freeze without explicit spec/user confirmation recorded in `docs/`:
- `.nom` grammar and ID/link notation beyond `NOM Base 1.0.0` (`docs/specs/nom-base-spec.md`) and `STRAT-DOC` (`docs/specs/strat-document-spec.md`).
- Inline formatting beyond (`bold`, `italic`, `strikethrough`, `highlight`, `code`, `links`).
- Plugin host capabilities beyond `STRAT-PLUGIN` (`docs/specs/strat-plugin-spec.md`, `wasmi` ABI v2, sync contracts) and future `crates/stratomicon-sync` WebDAV engine.
