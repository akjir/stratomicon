# Stratomicon AI Agent Rules

> [!IMPORTANT]
> Place all descriptive documentation under `docs/` (`architecture.md`, `codebase-map.md`, `specs/*.md`, `guides/*.md`, and `decisions/*.md` on demand); only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` when present stay outside `docs/`. Sync this file and `docs/` when architecture, crates, `.nom`, or transport/plugin contracts change. Keep well below `24,000` bytes.

## 1. Core Principles & Workflow
- **Scope:** Local-first `.nom` KMS (Obsidian speed/freedom + Loop-style building blocks) for **Windows, Linux, Android** (iOS architecturally considered via Tauri v2, untested; no macOS) via **Tauri v2**, optional local headless/MCP `axum` (no public hosting), and hardened WebDAV sync.
- **Pillars:** Machine-readable `.nom` schemas, MCP, and plugins in core; `.nom` = Single Source of Truth, **SQLite** = disposable rebuildable cache; keep TierTask replicable via templates/blocks/queries/plugins (never hardcode TierTask).
- **TDD (`P-TDD-FIRST`):** Red-Green-Refactor (failing test -> minimal code -> refactor, gates green) for all features, parsers, queries, sync, IPC/MCP, UI, and fixes.
- **Language & Hygiene (`P-LANG-RULES`):** Concise, factual English (ASD-STE100 80%) across responses, code, comments, docs, tests, skills, errors, commits. Forbid emojis, filler, marketing adjectives, greetings, `---` outside YAML frontmatter; avoid `—`. Strict Sentence case for UI strings (first word + proper nouns/acronyms: `WebDAV`, `MCP`, `SQLite`, `ID`, `URL`). LF (`\n`), single EOF newline, zero trailing whitespace (no CRLF outside parser/injection fixtures).
- **Version Control:** NEVER commit unless explicitly instructed. SemVer and Git tags omit leading `v` (`1.0.0`).
- **Dependencies (`P-MINIMAL-DEPS`):** Prefer Rust `std`, `stratomicon-library`, and vanilla HTML/CSS/ES-module JS + custom minimal UI lib. Approved external Rust crates: `rayon`, `axum`, SQLite, Tauri v2, minimal WebDAV/MCP, codecs/`wasmi`. NEVER add external crates or frontend packages without asking the user first.
- **Modularity & Hygiene (`P-VERTICAL-CLARITY`, `P-FILE-SIZE`, `P-CLASS-COHESION`, `P-NO-NESTED-LOOPS`, `P-NO-ABBREV-VARS`, `P-FN-DOCS`, `P-NO-DEAD-CODE`, `P-NO-IGNORE`, `P-LICENSE-HEADER`):** Split production files strictly by domain/UI responsibility (review splits if file >~800L or JS closure >~300L; never split arbitrarily for line count); orient via [`docs/codebase-map.md`](docs/codebase-map.md) and read large files by range. Enforce flat flow (`<= 3` indent, no nested loops, `< 25`L loops, `< 40`L dispatchers/builders), no JS `export * from` barrels, no abbreviated vars, `///`/JSDoc on all prod items, zero dead code (delete orphans in same edit; preserve logic/signatures/errors/test semantics on refactors), zero prod `#[allow(...)]`/`#![allow(...)]`, and the 2-line SPDX header (`SPDX-License-Identifier: GPL-3.0-or-later` + `Copyright (C) 2026 Stefan Stark` + blank line; `//` in `.rs`/`.js`/`.mjs`/`.d.ts`/`.kt`, `#` after shebang in `.sh`/`.py`).

## 2. Workspace Architecture & Crate Boundaries
Strict unidirectional DAG (`P-ACYCLIC-DAG`, `P-UDF-ARCHITECTURE`, `0` circular SCCs across crates and Rust/ES modules; details in [`docs/architecture.md`](docs/architecture.md), [`docs/codebase-map.md`](docs/codebase-map.md), `docs/specs/*.md`):

| Crate | Deps (Never) | Boundary & Key Invariants |
| :--- | :--- | :--- |
| `stratomicon-library` | `std` only (no ext, domain, I/O) | Rank 0 shared pure primitives (`base64`, `identifier`, `sha256` + `stratomicon-plugin-sha256-v1`, constant-time eq, `time`, UTF-8/sanitization). |
| `stratomicon-plugin` | `library`, codecs/`wasmi` (no `core`/`server`/`axum`/Tauri) | Plugin runtime (`docs/specs/plugin-package.md`): `plugin.nom` (`required`, `wasm.mode`, Core-only `ribbon_bottom`/`log:read`/`log:manage`), SemVer 2.0.0 dir/`.nomp` (dir wins ties), atomic reload, `CorePluginWhitelist`, `app-*` exclusions, risk/trust policy, 4-stage file routing, sync contracts, `WasmEngine`. |
| `stratomicon-core` | `library`, `plugin` (no `axum`/Tauri/UI) | Passive core: only `CoreApi` (`api/`) + contracts public; internals `mod`. Owns `.nom`, `rayon` SQLite index, `config.nom` (`file_handling`, `config:read`/own `config:write`; `docs/specs/config.md`), single-vault state (`CoreVaultPhase`, `vault_epoch`, `close_vault`), `EventBus`/`reconcile_external_file_change` (`docs/specs/core-state-events.md`), logging (`docs/specs/logging.md`). |
| `stratomicon-protocol` | `core`, `serde`, `serde_json` (no `axum`/Tauri/I/O) | Shared JSON <-> `CoreApi` wire DTOs for compile-time `app`/`server` parity. |
| `stratomicon-server` | `core`, `protocol`, `axum` (no `app`) | HTTP/SSE (`/api/*`, `/api/events`, `/health`, `--frontend-dir`) + MCP JSON-RPC 2.0 (`/mcp`, `--stdio`) wrapping `CoreApi` (`Standalone`/`Embedded`; `docs/specs/server-mcp.md`). Honors `STRATOMICON_DISABLE_APP_PLUGINS`, locks embedded vault switch (`409` `vault_switch_locked_by_app`, opt-in `server.allow_remote_vault_switch`), loopback `Origin`/Bearer auth; MCP excludes plugin enablement, external policy, WASM approval, config writes. |
| `stratomicon-app` | `core`, `protocol`, Tauri v2, desktop `server` | Tauri v2 shell (Windows/Linux/Android; `build.rs` SHA-256 whitelist) hosting `frontend/` 7-region shell (`docs/specs/ui-framework.md`). Tauri IPC (`commands/`), `stratomicon://core-event`, `stratomicon-plugin://` (`403` disabled), `tauri-plugin-dialog`/`opener` (Android `FileProvider`), `STRATOMICON_DISABLE_APP_PLUGINS=1`, per-Viewport panels, embedded server desktop-only (`cfg(not(target_os = "android"))`). |

- **Core Plugins:** `plugins/core/app-base/` and `app-log/` (`required true`, zero WASM); `plugins/core/pdf/` (optional, `wasm.mode = "optional"`, `scripts/build-plugin-wasm.sh`; guides in `docs/guides/plugins.md`).
- **I/O & Transport (`P-IO-ISOLATION`, `P-TRANSPORT-BOUNDARY`):** Isolate pure `.nom`/domain logic from `fs`/`Command`/SQLite/WebDAV; forbid `println!`/`eprintln!`/`dbg!` in core libs (`library`, `plugin`, `core`, `protocol`). Flow: `UI -> frontend/transport.js -> Tauri IPC / axum -> CoreApi`; external crates use `CoreApi` only; `stratomicon-app` uses Tauri IPC (no local UI port); UI/plugins never call Tauri IPC or direct I/O.

## 3. Rust Standards
Activate [`.agents/skills/rust-standards/SKILL.md`](.agents/skills/rust-standards/SKILL.md) for all `.rs` work. Deltas: centralize shared pure primitives in `std`-only `stratomicon-library`; use `rayon` for parallel vault indexing with deterministic single-pass `O(N)` per-file `.nom` parsing.

## 4. Frontend Standards
Activate [`.agents/skills/javascript-standards/SKILL.md`](.agents/skills/javascript-standards/SKILL.md) for all `.js`/`.mjs` work. Deltas: 7-region App Shell (`docs/specs/ui-framework.md`) in vanilla HTML/CSS/ES-module JS; keep `frontend/contracts.d.ts` + `jsconfig.json` in sync (`tsc --noEmit -p jsconfig.json`, zero build step); strictly separate stored `.nom` syntax (rich text/interlinks) from rendered display text; dispose Tauri unlisteners/SSE on teardown; guard post-`await` writes against disposed views, stale `vault_epoch`, and plugin unloads.

## 5. `.nom`, Sync & Platform Security
- **`.nom` Semantics:** Semicolon-free brace blocks (newline-terminated directives, *podoxide*-informed), filename-stem titles (no `title` directive), path-independent IDs (moves/renames update display names, never break links), `heading` blocks (H1 to H6, H1 to H3 decimal numbering), universal interlinks, fixed minimal inline set (`bold`, `italic`, `code`, `links`). Follow **`nom-spec-workflow`**.
- **Sync & Platform Security (`P-TRANSPORT-SECURITY`, `P-SECRET-HYGIENE`):** Strict TLS; `http://`/`https://` only; reject URL userinfo, silent remote `http://` downgrades, and local/remote traversal (`.`, `..`, `\0`, `%2F`, symlinks) across Windows/Linux/Android. Keep Android `usesCleartextTraffic="false"` and `allowBackup="false"`. Binary-safe WebDAV transfers with bounded concurrency against `423 Locked`. Never hardcode credentials, store plaintext vault secrets, or expose passwords/`Authorization` in logs/`Debug`/`Display`/errors.

## 6. Testing, Diagnostics & Verification
- **Project Tests (plus skill `M-*`):** `M-URI-PATH-EDGE-TESTS` (path-independent ID survival on moves/renames), `M-IO-TESTS` (SQLite rebuild parity vs `.nom`, WebDAV status/timeout/TLS/auth/conflict/`423 Locked` via temp dirs/cursors/loopback), `M-TRANSPORT-PARITY-TESTS` (`transport.js` across Tauri IPC/`axum`), `M-REAL-MECHANICS-TESTS` (end-to-end edit/move/interlink/rebuild/sync; codify each bug class as a regression test).
- **Parallel Subagents (`P-SUBAGENT-ISOLATION`):** Disjoint `Write Set`s per concurrent write subagent; verify assigned targets per subagent, then run full gates once at wave barrier.
- **Diagnostic Logging (`docs/specs/logging.md`):** Instrument new/modified/debugged domain, `.nom`/index/sync/plugin/IPC/HTTP/MCP/settings flows via `stratomicon-core` (`debug`/`info`/`warn`/`error`/`crash`; tags `CORE`, `NOM`, `INDEX`, `SYNC`, `MCP`, `PLUGIN`, `TRANSPORT`, `UI`, verified `PLUGIN:<id>`). Expand branch/edge/error logs when debugging; gate high-volume `debug` logs and deduplicate UI spam. Zero allocs when disabled; never log secrets/`Authorization`/raw private content; enforce `7`-day/`5`-file daily retention and immediate Clear/Disable deletion.
- **Gates:** Run `scripts/verify.sh` after every code change (`--fast` in inner TDD loops).

## 7. Open Design Boundaries
Per [`docs/architecture.md`](docs/architecture.md) and [`docs/specs/nom.md`](docs/specs/nom.md), never silently freeze without explicit spec/user confirmation recorded in `docs/`:
- `.nom` grammar and ID/link notation beyond Draft v0.1 (`docs/specs/nom.md`).
- Inline formatting beyond (`bold`, `italic`, `code`, `links`).
- Plugin host capabilities beyond v1 (`plugin.nom`, risk/trust, `wasmi` ABI v1, sync contracts) and future `crates/stratomicon-sync` WebDAV engine.
