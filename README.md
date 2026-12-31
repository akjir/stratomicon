# Stratomicon

Stratomicon is a local-first knowledge management system built around plain-text `.nom` files. It combines local file speed with structured building blocks, a modular plugin runtime, and native Model Context Protocol (MCP) support.

> [!NOTE]
> Stratomicon is in early development (`0.11.0`). The locked `NOM Base 1.0.0` and `NOM Sync 1.0.0` public standards plus the versioned `STRAT-*` extension contracts (tracked in [`docs/codebase-map.md`](docs/codebase-map.md#12-crates-plugins-and-specs-version-matrix) Section 1.2) define the current architecture, including hardened WebDAV synchronization and conflict resolution in `stratomicon-core`.

## Core Features

- **Plain-text `.nom` vault:** Human-readable, semicolon-free brace-block `NOM 1.0.0` files act as the single source of truth, with filename-stem titles, path-independent 10-character Base62 IDs, structured `document` and `template` entities (`STRAT-DOCUMENT`) delivered via `app-docs` rulesets, canonical `[[<entity_id>[:<block_id>]*[|<label>]]]` interlinks, seven mandatory `app-docs` core blocks (`text`, `heading`, `properties`, `callout`, `code`, `list`, `divider`), and optional Core `app-media::image` / `app-media::video` (`app-media`) and `app-table::table` / `app-table::query` (`app-table`) embed blocks.
- **Entity-blind core and disposable `SQLite` cache:** `stratomicon-core` and `stratomicon-protocol` are 100% blind to domain entity and block types; local search (`FTS5` trigram), backlinks, outgoing links, and tag/field + XMP media tag indexing rebuild deterministically from `.nom` files into a rule-blind `SQLite` v8 cache in parallel via `rayon`.
- **Modular plugin runtime:** `NOM 1.0.0` `plugin.nom` manifests (`STRAT-PLUGIN` with `requires` dependencies, `file_handler.window_slot`, `link_handler`, `entity_handler`, `block_handler`, declarative views, unified `settings:read`/`settings:write`, Core-only `global_read_domains`/`global_write_domains`, `storage_bucket`, and Core-only `vault_seed`), active-plugin `STRAT-RULESET` schema delivery, unpacked directory and `.nomp` archive packaging, compile-time SHA-256 Core plugin whitelisting (`app-docs`, `app-gallery`, `app-graph`, `app-log`, `app-media`, `app-pdf`, `app-sync`, `app-table`), risk classification, vanilla Web Component UI with built-in frozen `stratomicon-ui` (`context.ui`), sandboxed external iframes, and `wasmi` ABI v2 WebAssembly execution.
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
- `crates/stratomicon-plugin`: Plugin runtime (`STRAT-PLUGIN` `plugin.nom`, directory and `.nomp` packages, SHA-256 whitelist, risk/trust policy, `entity_handler`/`block_handler`/`vault_seed`, file routing, sync contracts, `wasmi` ABI v2 sandbox).
- `crates/stratomicon-ruleset`: Pure, I/O-free `STRAT-RULESET` Layer 2 schema compiler, authoring checker, read-only validator, and Schema Introspector.
- `crates/stratomicon-core`: Entity-blind passive core behind `CoreApi` (`NOM Base 1.0.0` / `NOM Sync 1.0.0`, active-plugin `STRAT-RULESET` orchestration, 5-stage `MutationCoordinator`, rule-blind `SQLite` v8 index, WebDAV sync, single-vault state, reactive event bus, unified Settings Store (`settings.json` + synced `.stratomicon/config.nom`), disposable `workspace_state.json`, diagnostic logging).
- `crates/stratomicon-protocol`: Shared wire DTOs and `CoreBridge` adapter enforcing compile-time parity between desktop/mobile and HTTP/MCP transports.
- `crates/stratomicon-server`: `axum` HTTP/SSE API and stateless MCP `2026-07-28` JSON-RPC 2.0 server (`Standalone` and desktop `Embedded` modes).
- `crates/stratomicon-app`: Tauri v2 shell for Linux, Windows, and Android.
- `frontend/`: Vanilla three-region Tile App Shell organized into layered domain folders (`stratomicon-ui/`, `transport/`, `shared/`, `declarative/`, `tiling/`, `plugin-host/`, `views/`, `shell/` with root `app.js`).
- `plugins/core/`: Bundled first-party plugins (`app-docs`, `app-gallery`, `app-graph`, `app-log`, `app-media`, `app-pdf`, `app-sync`, `app-table`).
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

- **Category 1 (Public Standards):** [`NOM Base`](docs/specs/nom-base-spec.md), [`NOM Sync`](docs/specs/nom-sync-spec.md)
- **Category 2 (Extension Contracts):** [`STRAT-RULESET`](docs/specs/strat-ruleset-spec.md), [`STRAT-DOCUMENT`](docs/specs/strat-document-spec.md), [`STRAT-CONFIG`](docs/specs/strat-config-spec.md), [`STRAT-PLUGIN`](docs/specs/strat-plugin-spec.md), [`STRAT-SERVER-MCP`](docs/specs/strat-server-mcp-spec.md), [`STRAT-UI-KIT`](docs/specs/strat-ui-kit-spec.md)
- **Category 3 (Internal Architecture, Flexible):** [Architecture Overview](docs/architecture.md), [Codebase Map](docs/codebase-map.md), [Specification Governance](docs/spec-governance.md), [API Overview](docs/contracts/api-overview.md), [`STRAT-CORE-STATE-EVENTS`](docs/specs/strat-core-state-events-spec.md), [`STRAT-LOGGING`](docs/specs/strat-logging-spec.md), [`STRAT-UI-FRAMEWORK`](docs/specs/strat-ui-framework-spec.md), [`STRAT-UI-DESIGN`](docs/specs/strat-ui-design-spec.md), [Tile Shell Architecture Guide](docs/guides/tile-shell-architecture.md), [Plugin Development Guide](docs/guides/plugins.md), [Plugin Capabilities Overview](docs/guides/plugin-capabilities-overview.md), [UI Kit Guide](docs/guides/ui-kit.md), [Shell and Plugin API Reference](docs/guides/shell-and-plugin-api-reference.md), [ADR-0001](docs/decisions/0001-plugin-tiers-and-vendored-assets.md), [ADR-0002](docs/decisions/0002-tile-shell-and-plugin-window-isolation.md), [ADR-0003](docs/decisions/0003-forward-link-workflow.md), [ADR-0004](docs/decisions/0004-central-thumbnail-and-preview-system.md)

## License

Licensed under the GNU General Public License v3.0 or later (`GPL-3.0-or-later`). See [`LICENSE`](LICENSE) for details.
