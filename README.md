# Stratomicon

Stratomicon is a local-first knowledge management system built around plain-text `.nom` files. It combines local file speed with structured building blocks, a modular plugin runtime, and native Model Context Protocol (MCP) support.

> [!NOTE]
> Stratomicon is in early development (`0.11.0`). The `NOM Base 1.0.0`, `NOM Sync 1.0.0`, `STRAT-RULESET 0.5.0`, `STRAT-CONFIG 0.9.0`, `STRAT-PLUGIN 0.4.0`, `STRAT-DOCUMENT 0.2.0`, `STRAT-UI-KIT 0.1.0`, and `STRAT-SERVER-MCP 0.3.0` specifications define the current architecture, including hardened WebDAV synchronization and conflict resolution in `stratomicon-core`.

## Core Features

- **Plain-text `.nom` vault:** Human-readable, semicolon-free brace-block `NOM 1.0.0` files act as the single source of truth, with filename-stem titles, path-independent 10-character Base62 IDs, structured `document` and `template` entities (`STRAT-DOCUMENT`) delivered via `app-docs` rulesets, canonical `[[<entity_id>[:<block_id>]*[|<label>]]]` interlinks, eight mandatory `app-docs` core blocks (`text`, `heading`, `properties`, `checklist`, `callout`, `code`, `list`, `divider`), and the optional Core `app-images::image` embed block (`app-images`).
- **Entity-blind core and disposable `SQLite` cache:** `stratomicon-core` and `stratomicon-protocol` are 100% blind to domain entity and block types; local search (`FTS5` trigram), backlinks, outgoing links, and tag/field indexing rebuild deterministically from `.nom` files into a rule-blind `SQLite` v6 cache in parallel via `rayon`.
- **Modular plugin runtime:** `NOM 1.0.0` `plugin.nom` manifests (`STRAT-PLUGIN` with `requires` dependencies, `file_handler.window_slot`, `link_handler`, `entity_handler`, `block_handler`, declarative views, `config_modules`, and Core-only `vault_seed`), active-plugin `STRAT-RULESET 0.5.0` schema delivery, unpacked directory and `.nomp` archive packaging, compile-time SHA-256 Core plugin whitelisting (`app-docs`, `app-gallery`, `app-images`, `app-log`, `app-pdf`, `app-sync`), risk classification, vanilla Web Component UI with built-in frozen `stratomicon-ui` (`context.ui`), sandboxed external iframes, and `wasmi` ABI v2 WebAssembly execution.
- **Vanilla Tile App Shell:** Three-region interface (Ribbon, Top Bar, flat zero-reparent BSP Tiling Stage with per-window `WindowShell` drawers) in vanilla HTML, modular CSS (`frontend/styles/*.css`), and layered ES-module JavaScript with zero frontend build step, decoupled from Tauri IPC via `frontend/transport/`.
- **Local HTTP/SSE API and MCP server:** `stratomicon-server` exposes `/api/*`, `/api/events`, and stateless MCP `2026-07-28` JSON-RPC 2.0 over Streamable HTTP (`/mcp`) and `stdio` (`--stdio`) for local AI clients and desktop in-app embedding.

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

- `crates/stratomicon-library`: Zero-dependency `std`-only pure primitives (`NOM Base 1.0.0` lexer/parser/serializer, SemVer 2.0.0, SHA-256, Base64, RFC 9110 HTTP helpers, identifiers, paths, UTC time).
- `crates/stratomicon-plugin`: Plugin runtime (`STRAT-PLUGIN 0.4.0` `plugin.nom`, directory and `.nomp` packages, SHA-256 whitelist, risk/trust policy, `entity_handler`/`block_handler`/`vault_seed`, file routing, sync contracts, `wasmi` ABI v2 sandbox).
- `crates/stratomicon-ruleset`: Pure, I/O-free `STRAT-RULESET 0.5.0` Layer 2 schema compiler, authoring checker, read-only validator, and Schema Introspector.
- `crates/stratomicon-core`: Entity-blind passive core behind `CoreApi` (`NOM Base 1.0.0` / `NOM Sync 1.0.0`, active-plugin `STRAT-RULESET 0.5.0` orchestration, 5-stage `MutationCoordinator`, rule-blind `SQLite` v6 index, WebDAV sync, single-vault state, reactive event bus, `config.nom`, disposable `workspace_state.json`, diagnostic logging).
- `crates/stratomicon-protocol`: Shared wire DTOs and `CoreBridge` adapter enforcing compile-time parity between desktop/mobile and HTTP/MCP transports.
- `crates/stratomicon-server`: `axum` HTTP/SSE API and stateless MCP `2026-07-28` JSON-RPC 2.0 server (`Standalone` and desktop `Embedded` modes).
- `crates/stratomicon-app`: Tauri v2 shell for Linux, Windows, and Android.
- `frontend/`: Vanilla three-region Tile App Shell organized into layered domain folders (`stratomicon-ui/`, `transport/`, `shared/`, `declarative/`, `tiling/`, `plugin-host/`, `views/`, `shell/` with root `app.js`).
- `plugins/core/`: Bundled first-party plugins (`app-docs`, `app-gallery`, `app-images`, `app-log`, `app-pdf`, `app-sync`).
- `platforms/android/`: Tracked Android source overlay synced into Tauri's generated project during APK builds.

## Build and Run

Prerequisites: Rust toolchain pinned by `rust-toolchain.toml` (edition 2021, auto-selected by `rustup`), Tauri v2 platform dependencies, Python 3, and Node.js (for frontend tests). Android builds additionally require JDK 17+, Android SDK/NDK, and `cargo-tauri`.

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
./scripts/pack-plugin.sh plugins/core/app-pdf
```

## Verification

Run workspace verification (rules, rule-checker unit tests, shell syntax, `rustfmt`, host and installed cross-OS `--all-targets` `clippy`, `rustdoc`, Rust and frontend tests, and `tsc --noEmit` when available; pass `--full` for strict CI gates or `--cross` to require cross-OS Clippy):

```bash
./scripts/verify.sh
```

Run fast inner-loop checks (rules, shell syntax, formatting, frontend tests, and `tsc --noEmit`):

```bash
./scripts/verify.sh --fast
```

## Documentation

See [Specification Governance](docs/spec-governance.md) for the full three-tier stability classification of all `docs/` files:

- **Category 1 (Public Standards):** [`NOM Base 1.0.0`](docs/specs/nom-base-spec-1.0.0.md), [`NOM Sync 1.0.0`](docs/specs/nom-sync-spec-1.0.0.md)
- **Category 2 (Extension Contracts):** [`STRAT-RULESET 0.5.0`](docs/specs/strat-ruleset-spec-0.5.0.md), [`STRAT-DOCUMENT 0.2.0`](docs/specs/strat-document-spec-0.2.0.md), [`STRAT-CONFIG 0.9.0`](docs/specs/strat-config-spec-0.9.0.md), [`STRAT-PLUGIN 0.4.0`](docs/specs/strat-plugin-spec-0.4.0.md), [`STRAT-SERVER-MCP 0.3.0`](docs/specs/strat-server-mcp-spec-0.3.0.md), [`STRAT-UI-KIT 0.1.0`](docs/specs/strat-ui-kit-spec-0.1.0.md)
- **Category 3 (Internal Architecture, Flexible):** [Architecture Overview](docs/architecture.md), [Codebase Map](docs/codebase-map.md), [Specification Governance](docs/spec-governance.md), [API Overview](docs/contracts/api-overview.md), [`STRAT-CORE-STATE-EVENTS 0.2.0`](docs/specs/strat-core-state-events-spec-0.2.0.md), [`STRAT-LOGGING 0.2.0`](docs/specs/strat-logging-spec-0.2.0.md), [`STRAT-UI-FRAMEWORK 0.2.0`](docs/specs/strat-ui-framework-spec-0.2.0.md), [`STRAT-UI-DESIGN 0.1.0`](docs/specs/strat-ui-design-spec-0.1.0.md), [Tile Shell Architecture Guide](docs/guides/tile-shell-architecture.md), [Plugin Development Guide](docs/guides/plugins.md), [Plugin Capabilities Overview](docs/guides/plugin-capabilities-overview.md), [UI Kit Guide](docs/guides/ui-kit.md), [Shell and Plugin API Reference](docs/guides/shell-and-plugin-api-reference.md), [ADR-0001](docs/decisions/0001-plugin-tiers-and-vendored-assets.md), [ADR-0002](docs/decisions/0002-tile-shell-and-plugin-window-isolation.md), [ADR-0003](docs/decisions/0003-forward-link-workflow.md)

## License

Licensed under the GNU General Public License v3.0 or later (`GPL-3.0-or-later`). See [`LICENSE`](LICENSE) for details.
