# Stratomicon

Stratomicon is a local-first knowledge management system built around plain-text `.nom` files. It combines local file speed with structured building blocks, a modular plugin runtime, and native Model Context Protocol (MCP) support.

> [!NOTE]
> Stratomicon is in early development (`0.1.0`). The `NOM Base 1.0.0`, `NOM Sync 1.0.0`, `STRAT-RULESET 0.5.0`, `STRAT-CONFIG 0.8.0`, `STRAT-PLUGIN 0.3.0`, and `STRAT-DOCUMENT 0.1.0` specifications define the current architecture, and WebDAV synchronization currently defines plugin sync contracts ahead of the planned `stratomicon-sync` engine.

## Core Features

- **Plain-text `.nom` vault:** Human-readable, semicolon-free brace-block `NOM 1.0.0` files act as the single source of truth, with filename-stem titles, path-independent 10-character Base62 IDs, structured `document` and `template` entities (`STRAT-DOCUMENT 0.1.0`) delivered via `app-base` rulesets, canonical `[[<entity_id>[:<block_id>]*[|<label>]]]` interlinks, and five core blocks (`text`, `heading`, `properties`, `checklist`, `callout`).
- **Entity-blind core and disposable `SQLite` cache:** `stratomicon-core` and `stratomicon-protocol` are 100% blind to domain entity and block types; local search, backlinks, outgoing links, and tag/field indexing rebuild deterministically from `.nom` files into a rule-blind `SQLite` v3 cache in parallel via `rayon`.
- **Modular plugin runtime:** `NOM 1.0.0` `plugin.nom` manifests (`STRAT-PLUGIN 0.3.0` with `entity_handler`, `block_handler`, and Core-only `vault_seed`), active-plugin `STRAT-RULESET 0.5.0` schema delivery, unpacked directory and `.nomp` archive packaging, compile-time SHA-256 Core plugin whitelisting (`app-base`, `app-log`, `pdf`), risk classification, vanilla Web Component UI, and sandboxed `wasmi` WebAssembly execution.
- **Vanilla frontend App Shell:** Seven-region interface in vanilla HTML, CSS, and ES-module JavaScript with zero frontend build step, decoupled from Tauri IPC via `frontend/transport.js`.
- **Local HTTP/SSE API and MCP server:** `stratomicon-server` exposes `/api/*`, `/api/events`, and MCP JSON-RPC 2.0 over Streamable HTTP (`/mcp`) and `stdio` (`--stdio`) for local AI clients and desktop in-app embedding.

## Supported Platforms

| Platform | Status | Notes |
| :--- | :--- | :--- |
| Linux | Supported | Tauri v2 desktop app (AppImage, `.deb`, `.rpm`) and embedded or standalone `stratomicon-server`. |
| Windows | Supported | Tauri v2 desktop app (`.msi`, NSIS) and embedded or standalone `stratomicon-server`. |
| Android | Supported | Tauri v2 APK built via `scripts/build-android-apk.sh` (`FileProvider` handoff; no embedded server). |
| iOS | Unverified | Considered via Tauri v2 mobile abstractions; untested. |
| macOS | Out of scope | Not targeted. |

## Workspace Layout

The Rust workspace enforces a unidirectional crate DAG:

- `crates/stratomicon-library`: Zero-dependency `std`-only pure primitives (`NOM Base 1.0.0` lexer/parser/serializer, SHA-256, Base64, identifiers, paths, UTC time).
- `crates/stratomicon-plugin`: Plugin runtime (`STRAT-PLUGIN 0.3.0` `plugin.nom`, directory and `.nomp` packages, SHA-256 whitelist, risk/trust policy, `entity_handler`/`block_handler`/`vault_seed`, file routing, sync contracts, `wasmi` sandbox).
- `crates/stratomicon-ruleset`: Pure, I/O-free `STRAT-RULESET 0.5.0` Layer 2 schema compiler, authoring checker, read-only validator, and Schema Introspector.
- `crates/stratomicon-core`: Entity-blind passive core behind `CoreApi` (`NOM Base 1.0.0` processing, active-plugin `STRAT-RULESET 0.5.0` orchestration, rule-blind `SQLite` v3 index, single-vault state, reactive event bus, `config.nom`, diagnostic logging).
- `crates/stratomicon-protocol`: Shared wire DTOs and `CoreBridge` adapter enforcing compile-time parity between desktop/mobile and HTTP/MCP transports.
- `crates/stratomicon-server`: `axum` HTTP/SSE API and MCP JSON-RPC 2.0 server (`Standalone` and desktop `Embedded` modes).
- `crates/stratomicon-app`: Tauri v2 shell for Linux, Windows, and Android.
- `frontend/`: Vanilla seven-region App Shell and transport abstraction (`frontend/transport.js`).
- `plugins/core/`: Bundled first-party plugins (`app-base`, `app-log`, `pdf`).
- `platforms/android/`: Tracked Android source overlay synced into Tauri's generated project during APK builds.

## Build and Run

Prerequisites: Rust toolchain (edition 2021), Tauri v2 platform dependencies, Python 3, and Node.js (for frontend tests). Android builds additionally require JDK 17+, Android SDK/NDK, and `cargo-tauri`.

Run the desktop application:

```bash
cargo run -p stratomicon-app
```

Run the standalone HTTP/SSE and Streamable HTTP MCP server with the local browser debug UI:

```bash
cargo run -p stratomicon-server -- \
  --bind 127.0.0.1:3847 \
  --vault /tmp/stratomicon-dev-vault \
  --frontend-dir frontend
```

Run the standalone MCP server over `stdio`:

```bash
cargo run -p stratomicon-server -- \
  --stdio \
  --vault /tmp/stratomicon-dev-vault
```

Build an Android APK, install or update Stratomicon on Linux (isolated from local dev settings), rebuild the optional Core PDF plugin WASM module, or pack a `.nomp` archive:

```bash
./scripts/install-linux.sh              # Install/update for current user (~/.local; --system for /usr/local)
./scripts/build-android-apk.sh --debug
./scripts/build-plugin-wasm.sh
./scripts/pack-plugin.sh plugins/core/pdf
```

## Verification

Run the full workspace verification suite (hygiene/rules, `rustfmt`, `clippy`, Rust tests, frontend Node tests, and `tsc --noEmit` when available):

```bash
./scripts/verify.sh
```

Run fast inner-loop checks (rules, formatting, frontend tests, and static JS type checks):

```bash
./scripts/verify.sh --fast
```

## Documentation

- [Architecture Overview](docs/architecture.md)
- [Codebase Map](docs/codebase-map.md)
- [`NOM Base 1.0.0` Specification](docs/specs/nom-base-spec-1.0.0.md)
- [`NOM Sync 1.0.0` Specification](docs/specs/nom-sync-spec-1.0.0.md)
- [`STRAT-RULESET 0.5.0` Specification](docs/specs/strat-ruleset-spec-0.5.0.md)
- [`STRAT-CONFIG 0.8.0` Specification](docs/specs/strat-config-spec-0.8.0.md)
- [`STRAT-PLUGIN 0.3.0` Specification](docs/specs/strat-plugin-spec-0.3.0.md)
- [`STRAT-DOCUMENT 0.1.0` Specification](docs/specs/strat-document-spec-0.1.0.md)
- [`STRAT-CORE-STATE-EVENTS 0.1.0` Specification](docs/specs/strat-core-state-events-spec-0.1.0.md)
- [`STRAT-LOGGING 0.1.0` Specification](docs/specs/strat-logging-spec-0.1.0.md)
- [`STRAT-UI-FRAMEWORK 0.1.0` Specification](docs/specs/strat-ui-framework-spec-0.1.0.md)
- [`STRAT-SERVER-MCP 0.1.0` Specification](docs/specs/strat-server-mcp-spec-0.1.0.md)
- [Plugin Development and App Shell Guide](docs/guides/plugins.md)

## License

Licensed under the GNU General Public License v3.0 or later (`GPL-3.0-or-later`). See [`LICENSE`](LICENSE) for details.
