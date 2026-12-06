# Stratomicon

Stratomicon is a local-first knowledge management system built around plain-text `.nom` files. It combines local file speed with structured building blocks, a modular plugin runtime, and native Model Context Protocol (MCP) support.

> [!NOTE]
> Stratomicon is in early development (`0.1.0`). The `.nom` and `config.nom` specifications are at Draft v0.1, and WebDAV synchronization currently defines plugin sync contracts ahead of the planned `stratomicon-sync` engine.

## Core Features

- **Plain-text `.nom` vault:** Human-readable, semicolon-free brace-block documents act as the single source of truth, with filename-stem titles, path-independent IDs, structured headings, universal interlinks, and reusable `.nom` templates.
- **Disposable `SQLite` cache:** Local search, backlinks, outgoing links, tag and property filtering, and `query` blocks rebuild deterministically from `.nom` files in parallel via `rayon`.
- **Modular plugin runtime:** `NOM 1.0.0` `plugin.nom` manifests (`STRAT-PLUGIN 0.2.0`), active-plugin `STRAT-RULESET 0.5.0` schema delivery, unpacked directory and `.nomp` archive packaging, compile-time SHA-256 Core plugin whitelisting (`app-base`, `app-log`, `pdf`), risk classification, vanilla Web Component UI, and sandboxed `wasmi` WebAssembly execution.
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

- `crates/stratomicon-library`: Zero-dependency `std`-only pure primitives (`NOM Base 1.0.0` parser/serializer, SHA-256, Base64, identifiers, paths, UTC time).
- `crates/stratomicon-plugin`: Plugin runtime (`STRAT-PLUGIN 0.2.0` `plugin.nom`, directory and `.nomp` packages, SHA-256 whitelist, risk/trust policy, file routing, sync contracts, `wasmi` sandbox).
- `crates/stratomicon-core`: Passive core behind `CoreApi` (`.nom` processing, `SQLite` index, single-vault state, reactive event bus, `config.nom`, diagnostic logging).
- `crates/stratomicon-protocol`: Shared wire DTOs enforcing compile-time parity between desktop/mobile and HTTP/MCP transports.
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
- [`STRAT-RULESET 0.5.0` Specification](docs/specs/strat-ruleset-spec-0.5.0.md)
- [`STRAT-CONFIG 0.8.0` Specification](docs/specs/strat-config-spec-0.8.0.md)
- [`STRAT-PLUGIN 0.2.0` Specification](docs/specs/strat-plugin-spec-0.2.0.md)
- [Core State and Events Specification](docs/specs/core-state-events.md)
- [Diagnostic Logging Specification](docs/specs/logging.md)
- [UI Framework Specification](docs/specs/ui-framework.md)
- [Server HTTP API and MCP Specification](docs/specs/server-mcp.md)
- [Plugin Development and App Shell Guide](docs/guides/plugins.md)

## License

Licensed under the GNU General Public License v3.0 or later (`GPL-3.0-or-later`). See [`LICENSE`](LICENSE) for details.
