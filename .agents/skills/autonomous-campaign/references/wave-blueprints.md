# Autonomous Campaign Wave Blueprints and Subagent Contracts

Reference for [SKILL.md](../SKILL.md). Apply [core-plugin-ui-and-logging.md](../../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md) across all waves. Narrow slice boundaries when `scope` is not `all`.

## 1. Phase 1: 8-Slice Parallel Read-Only Audit Partition

Spawn `research` subagents (`Model: "inherit"`, `8m` watchdog). Instruct scanners to use `agent-orient.py --symbols <file...>` before reading large files and cap at `15-18` line-verified findings (`file:lines`, proof, fix + TDD test).

| Slice | Role | Assigned Scope | Primary Audit Lenses |
| :--- | :--- | :--- | :--- |
| 1 | `Rust Foundations` | `crates/stratomicon-{library,ruleset,plugin}/src/`, `app-pdf/wasm/src/` | Hot allocs, `O(N^2)`/graph DoS, WASM bounds, archive/dir TOCTOU, URI/MIME |
| 2 | `Rust Core Storage` | `crates/stratomicon-core/src/` (excl. `sync/`, `api/sync*`) | SQLite/WAL/FTS5 perf, `excluded_paths`, `open_verified_file`, OCC, logging |
| 3 | `Rust Sync & Protocol` | `crates/stratomicon-core/src/{sync/,api/sync*,api/webdav_sync.rs}`, `protocol/src/` | WebDAV TLS/drift/404/XML, CAS, creds, JSON tampering, `CoreBridge` unwinds |
| 4 | `Rust Server & App` | `crates/stratomicon-server/src/`, `crates/stratomicon-app/{src,build.rs,tauri.conf.json}` | HTTP/MCP parity, `FileChunkStream`/`If-Range`, CORS/MIME/CSP, watcher, `system_fs` |
| 5 | `Frontend Shell & Tiling` | `frontend/{transport,shared,tiling,shell,declarative}/`, `frontend/app.js` | Clipboard privilege/deadlocks, `vault_epoch`/SSE, reflow, menus, logging, focus |
| 6 | `Frontend Host & Views` | `frontend/{plugin-host,views,stratomicon-ui,styles,index.html}` | Iframe RPC/caps/handshake, `STRAT-UI-017..019` & `stratomicon-ui`, AbortSignal leaks |
| 7 | `Core Plugins Docs/Table` | `plugins/core/{app-docs,app-table}/` | Editor/save/Undo tombstones, clipboard/folder copy, detach-`focusout`, query storms |
| 8 | `Core Plugins Media/Util` | `plugins/core/{app-graph,app-gallery,app-media,app-pdf/ui,app-log,app-sync}/` | Lazy video facades, PDF Blob security, system-file/WebVTT leaks, hidden-tile trim |

## 2. Phase 3: Disjoint Write-Wave Blueprints

Every concurrent write subagent MUST receive an explicit `WRITE SET ONLY` allowlist and exclusions.

### Wave 1: Rust Backend (4 Edit-Only `self` Subagents, `15 min` Watchdog)
- **1A (`Foundations/Plugin`):** `crates/stratomicon-{library,plugin}/**`, `plugins/core/app-pdf/wasm/**`
- **1B (`Core Storage`):** `crates/stratomicon-core/src/{api/thumbnails.rs,thumbnails,history,services,mutation,storage,config,logging}/**` + non-sync `core/tests/`
- **1C (`Core Sync/Protocol`):** `crates/stratomicon-core/src/{sync/**,api/sync*,api/webdav_sync.rs}`, `core/tests/{sync_*,webdav_sync.rs}`, `crates/stratomicon-protocol/**`
- **1D (`Server/App`):** `crates/stratomicon-{server,app}/**`
- **Rust writer rules (edit-only):** Zero `cargo` commands (only `rustfmt --edition 2021 --check`, `check-rules.py --scope rust --paths`, `git diff --check`). Never bump versions or commit.
- **Rust standards:** Enforce [rust-standards](../../rust-standards/SKILL.md), [Rust 1.101/Clippy SSOT](../../rust-standards/references/security-and-testing.md), and [UI & logging](../../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md).

### Wave 2: Frontend (3 `self` Subagents, `15 min` Watchdog)
- **2A (`Shell/Tiling/Transport`):** `frontend/{transport,shared,tiling,shell,declarative}/**` + matching `tests/frontend/`
- **2B (`Plugin-Host/UI JS`):** `frontend/plugin-host/**`, `frontend/stratomicon-ui/*.js` + matching `tests/frontend/`
- **2C (`Views/HTML/CSS`):** `frontend/{views,styles}/**`, `frontend/stratomicon-ui/stratomicon-ui.css`, `frontend/index.html` + settings/views/styles tests

### Wave 3: Core Plugins (3 `self` Subagents, `15 min` Watchdog)
- **3A (`app-docs`):** `plugins/core/app-docs/**` + `app-docs` tests
- **3B (`app-table`):** `plugins/core/app-table/**` + `tests/frontend/app_table*.test.mjs`
- **3C (`Media/Utility`):** `plugins/core/{app-graph,app-gallery,app-media,app-pdf/ui,app-log,app-sync}/**` + matching `app_*.test.mjs` (never touch `app-pdf/wasm/**` or `styles.test.mjs`)
- **JS/CSS writer rules:** Enforce [javascript-standards](../../javascript-standards/SKILL.md) (incl. Sec 4), [UI & logging](../../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md), `FRONTEND_LAYER_ALLOWED_DEPS`, Tier 2 tokens, Sentence case UI, and dual `jsconfig`. Run `agent-orient.py --tests <paths>` under `MemoryMax=4G` ([SKILL.md](../SKILL.md) Sec 1) and report `Cross-Boundary Items Outside Write Set`.

## 3. Standard Memory-Capped Barrier Commands

### Wave 1 Rust Barrier & Optional RSS Profile (Parent)
```bash
systemd-run --user --scope -p MemoryMax=14G -- env CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" bash -c '
set -euo pipefail
timeout 60 cargo fmt --all && timeout 60 cargo fmt --manifest-path plugins/core/app-pdf/wasm/Cargo.toml
timeout 300 cargo clippy --workspace --all-targets -- -D warnings
timeout 180 cargo clippy --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --all-targets -- -D warnings
timeout 180 cargo test --manifest-path plugins/core/app-pdf/wasm/Cargo.toml -q
# If plugins/core/app-pdf/wasm/src/ changed: timeout 180 bash scripts/build-plugin-wasm.sh
timeout 600 cargo test --workspace -q
timeout 300 cargo clippy --workspace --all-targets --target x86_64-pc-windows-gnu -- -D warnings
'
# Optional peak-RSS check when performance/memory changed:
systemd-run --user --scope -p MemoryMax=14G -- timeout 600 bash scripts/run-scale-benchmarks.sh --profile ci --rss
```

### Wave 2 & Wave 3 Frontend Barrier (Parent)
```bash
timeout 240 bash scripts/verify.sh --fast --memory-cap 6G --fail-fast && timeout 60 python3 -B scripts/impact-scope.py --verify-coverage
```

### Phase 4 Pass 2 Diff-Audit & Live E2E (Parent)
```bash
python3 -B scripts/check-rules.py --audit-diff HEAD || true
systemd-run --user --scope -p MemoryMax=8G -- env CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" bash -c '
set -euo pipefail
timeout 180 cargo build -q -p stratomicon-server --bin stratomicon-server
timeout 300 node scripts/run-frontend-e2e.mjs
'
```

### Phase 5 Drift Checks & Phase 6 Final Full Gate (Parent)
```bash
# Phase 5:
wc -c AGENTS.md docs/codebase-map.md && wc -l README.md
python3 -B scripts/check-rules.py --scope docs && python3 -B scripts/sync-api-overview.py --check && python3 -B scripts/sync-plugin-api.py --check && python3 -B scripts/agent-orient.py --changed --brief
# Phase 6:
CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 900 bash scripts/verify.sh --full --cross --e2e --memory-cap 16G
systemd-run --user --scope -p MemoryMax=14G -- env RUSTDOCFLAGS="-D warnings" CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 300 cargo doc --workspace --no-deps --quiet
python3 -B scripts/sync-api-overview.py --check && python3 -B scripts/sync-plugin-api.py --check && python3 -B scripts/impact-scope.py --verify-coverage && git diff --check && git diff --shortstat
```
