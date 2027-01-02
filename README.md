# Stratomicon

Stratomicon is a local-first knowledge management system built around plain-text `.nom` files. It combines local file speed with structured building blocks, a modular plugin runtime, and native Model Context Protocol (MCP) support.

> [!NOTE]
> Stratomicon is in early development (`0.11.0`). Locked `NOM Base 1.0.0` and `NOM Sync 1.0.0` standards plus versioned `STRAT-*` contracts (see [`docs/codebase-map.md`](docs/codebase-map.md#12-crates-plugins-and-specs-version-matrix) Section 1.2) define the architecture, including hardened WebDAV sync in `stratomicon-core`.

## Core Features

- **Plain-text `.nom` vault:** Human-readable `NOM 1.0.0` files serve as the sole single source of truth with filename-stem titles, path-independent 10-character Base62 IDs, `[[<entity_id>[:<block_id>]*[|<label>]]]` interlinks, seven `app-docs` core blocks, and optional `app-media`/`app-table` embed blocks.
- **Entity-blind core and disposable `SQLite` cache:** `stratomicon-core` and `stratomicon-protocol` are blind to concrete entity schemas. Parallel `rayon` indexing rebuilds `FTS5` search, backlinks, fields, and XMP media tags into a disposable `SQLite` v9 cache.
- **Modular plugin runtime:** `plugin.nom` manifests (`STRAT-PLUGIN`), active-plugin `STRAT-RULESET` schemas, unpacked and `.nomp` packages, SHA-256 Core whitelisting, frozen `stratomicon-ui` (`context.ui`), sandboxed external iframes, and `wasmi` ABI v2 execution.
- **Vanilla Tile App Shell:** Three-region interface (Ribbon, Top Bar, flat zero-reparent BSP Tiling Stage with per-window `WindowShell` drawers) in vanilla HTML, modular CSS, and layered ES-module JS with zero frontend build step.
- **Local HTTP/SSE API and MCP server:** `stratomicon-server` exposes `/api/*`, `/api/events`, and stateless MCP `2026-07-28` JSON-RPC 2.0 over Streamable HTTP (`/mcp`) and `stdio` (`--stdio`) for local AI clients and desktop embedding.

## Supported Platforms

| Platform | Status | Notes |
| :--- | :--- | :--- |
| Linux | Supported | Tauri v2 desktop app (AppImage, `.deb`, `.rpm`) and embedded or standalone `stratomicon-server`. |
| Windows | Supported | Tauri v2 desktop app (`.msi`, NSIS) and embedded or standalone `stratomicon-server`. |
| Android | Supported | Tauri v2 APK built via `scripts/build-android-apk.sh` (`FileProvider` handoff; no embedded server). |
| iOS | Unverified | Considered via Tauri v2 mobile abstractions; untested. |
| macOS | Out of scope | Not targeted. |

## Workspace Layout

Unidirectional crate DAG (full inventory in [`docs/codebase-map.md`](docs/codebase-map.md)):

- `crates/stratomicon-library`: `std`-only pure primitives (`NOM Base 1.0.0`, SemVer, SHA-256, Base64, RFC 9110 HTTP, XMP/image codecs, UTC time).
- `crates/stratomicon-plugin`: `STRAT-PLUGIN` manifest/package runtime, SHA-256 Core whitelist, trust policy, routing, declarative views, and `wasmi` ABI v2.
- `crates/stratomicon-ruleset`: Pure I/O-free `STRAT-RULESET` Layer 2 compiler, checker, validator, and Schema Introspector.
- `crates/stratomicon-plugin-cli`: Standalone `strat-plugin` authoring CLI (`init`, `check`, `pack`, `inspect`, `dev`).
- `crates/stratomicon-core`: Passive entity-blind core behind `CoreApi` (`MutationCoordinator`, `SQLite` v9 index, WebDAV `NOM Sync`, Settings Store, logging).
- `crates/stratomicon-protocol`: Shared wire DTOs and `CoreBridge` adapter for compile-time transport parity.
- `crates/stratomicon-server`: `axum` HTTP/SSE API and stateless MCP `2026-07-28` server (`Standalone` and desktop `Embedded`).
- `crates/stratomicon-app`: Tauri v2 desktop/Android shell (`frontend/` Tile App Shell, `plugins/core/` 8 Core plugins, `platforms/android/` overlay).

## Build and Run

Prerequisites: Rust toolchain pinned in `rust-toolchain.toml`, Tauri v2 system deps, Python 3, and Node.js. Android builds additionally require JDK 17+, Android SDK/NDK, and `cargo-tauri`.

```bash
# Desktop application
cargo run -p stratomicon-app

# Standalone HTTP/SSE + Streamable HTTP MCP server with browser debug UI
cargo run -p stratomicon-server -- \
  --bind 127.0.0.1:3847 --vault /tmp/stratomicon-dev-vault --frontend-dir frontend

# Standalone MCP server over stdio
cargo run -p stratomicon-server -- --stdio --vault /tmp/stratomicon-dev-vault
```

Build or package utilities:

```bash
./scripts/build-linux.sh                # Build Linux desktop binary into dist/linux/
./scripts/install-linux.sh              # Install/update from dist/linux/ (~/.local; --system for /usr/local; --no-build to reuse dist/linux/)
./scripts/build-android-apk.sh --debug  # Android APK
./scripts/build-plugin-wasm.sh          # Rebuild optional Core app-pdf WASM
./scripts/pack-plugin.sh plugins/core/app-pdf
```

## Verification

```bash
./scripts/verify.sh            # Full workspace verification (rules, fmt, Clippy, Rust + JS + script tests, tsc)
./scripts/verify.sh --changed  # Impact-scoped verification for active workspace edits
./scripts/verify.sh --fast     # Fast inner-loop checks (rules, shell syntax, fmt, frontend tests, tsc)
```

## Documentation

All documentation stability tiers and links are indexed in [Specification Governance](docs/spec-governance.md):

- **Core entry points:** [Architecture Overview](docs/architecture.md), [Codebase Map](docs/codebase-map.md), [API Overview](docs/contracts/api-overview.md), [Plugin API Overview](docs/contracts/plugin-api-overview.md)
- **Category 1 (Public Standards):** [`NOM Base`](docs/specs/nom-base-spec.md), [`NOM Sync`](docs/specs/nom-sync-spec.md)
- **Category 2 (Contracts):** [`STRAT-RULESET`](docs/specs/strat-ruleset-spec.md), [`STRAT-DOCUMENT`](docs/specs/strat-document-spec.md), [`STRAT-CONFIG`](docs/specs/strat-config-spec.md), [`STRAT-PLUGIN`](docs/specs/strat-plugin-spec.md), [`STRAT-SERVER-MCP`](docs/specs/strat-server-mcp-spec.md), [`STRAT-UI-KIT`](docs/specs/strat-ui-kit-spec.md)
- **Guides & ADRs:** [Tile Shell](docs/guides/tile-shell-architecture.md), [Plugins](docs/guides/plugins.md), [Capabilities](docs/guides/plugin-capabilities-overview.md), [UI Kit](docs/guides/ui-kit.md), [API Reference](docs/guides/shell-and-plugin-api-reference.md), [ADR-0001..0004](docs/spec-governance.md#4-complete-docs-classification-matrix)

## License

Licensed under the GNU General Public License v3.0 or later (`GPL-3.0-or-later`). See [`LICENSE`](LICENSE) for details.
