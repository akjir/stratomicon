# Autonomous Campaign Wave Blueprints and Subagent Contracts

Reference material for [SKILL.md](../SKILL.md). Apply [core-plugin-ui-and-logging.md](../../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md) across all waves. Adjust slice boundaries when running narrower than `scope=all`.

## 1. Phase 1: 8-Slice Parallel Read-Only Audit Partition

Spawn `research` subagents (`Model: "inherit"`) in parallel with an `8 min` watchdog. Cap each auditor to `15-18` verified high-impact findings with exact `file:lines`, proof from code, and concrete fix + TDD test.

| Slice | Role | Assigned Scope | Primary Audit Lenses |
| :--- | :--- | :--- | :--- |
| 1 | `Rust Foundations Auditor` | `crates/stratomicon-{library,ruleset,plugin}/src/`, `plugins/core/app-pdf/wasm/src/` | Hot-path allocs, `O(N^2)`/exponential graph DoS, WASM bounds/cache thrashing, archive/dir TOCTOU, URI/MIME primitives |
| 2 | `Rust Core Storage Auditor` | `crates/stratomicon-core/src/` (excluding `sync/` and `api/sync*`) | SQLite/WAL/FTS5/graph query perf, `core.excluded_paths` oracles, `open_verified_file` ancestor containment, OCC/5-stage commits, logging coverage/zero-alloc, monolith splits |
| 3 | `Rust Sync and Protocol Auditor` | `crates/stratomicon-core/src/sync/`, `api/sync*`, `api/webdav_sync.rs`, `crates/stratomicon-protocol/src/` | WebDAV TLS/drift/404/XML safety, move-cycle staging & CAS retries, credential origin isolation, tampered store JSON, `CoreBridge` off-lock/unwind guards |
| 4 | `Rust Server and App Auditor` | `crates/stratomicon-server/src/`, `crates/stratomicon-app/{src,build.rs,tauri.conf.json}` | HTTP/MCP policy & schema parity, `FileChunkStream`/RFC 9110 `If-Range`, CORS/MIME/CSP routes, `vault_watcher` races, `system_fs` TOCTOU/grants, logging, exit shutdown |
| 5 | `Frontend Shell and Tiling Auditor` | `frontend/{transport,shared,tiling,shell,declarative}/`, `frontend/app.js` | Clipboard/data-transfer privilege & deadlock safety, `vault_epoch`/SSE/event races, layout reflow, radial/classic menus, diagnostic logging, focus & keyboard flows |
| 6 | `Frontend Host, Views, and UI Auditor` | `frontend/{plugin-host,views,stratomicon-ui,styles,index.html}` | Iframe RPC activation/caps/handshake, `stratomicon-ui` (`25` builders) adoption in `views/`, `STRAT-UI-017..019` minimalism/`:focus-visible`/no `backdrop-filter`, thumbnail/visibility/AbortSignal leaks, Settings races |
| 7 | `Core Plugins Docs and Table Auditor` | `plugins/core/{app-docs,app-table}/` | Editor/save/Undo tombstone parity, fixed blocks, clipboard/folder copy bugs, detach-`focusout` traps, cell-nav DOM rebuilds, query-table IPC storms, `stratomicon-ui` + logging |
| 8 | `Core Plugins Visual and Utility Auditor` | `plugins/core/{app-graph,app-gallery,app-media,app-pdf/ui,app-log,app-sync}/` | Lazy video facades, PDF Blob MIME/iframe security, system-file grant/WebVTT leaks, hidden-tile physics/polling/trim, `visibilitychange` thundering herd, sync generation races, `stratomicon-ui` + logging |

## 2. Phase 3: Disjoint Write-Wave Blueprints

Every concurrent write subagent MUST receive an explicit `WRITE SET ONLY` allowlist and explicit exclusions so zero merge conflicts can occur.

### Wave 1: Rust Backend (4 Disjoint Edit-Only `self` Subagents, `15 min` Watchdog)
- **1A (`Foundations & Plugin`):** `crates/stratomicon-library/**`, `crates/stratomicon-plugin/**`, `plugins/core/app-pdf/wasm/**`
- **1B (`Core Storage & Mutation`):** `crates/stratomicon-core/src/{api/thumbnails.rs,thumbnails/**,history/**,services/**,mutation/**,storage/**,config/**,logging/**}` + non-sync `crates/stratomicon-core/tests/`
- **1C (`Core Sync & Protocol`):** `crates/stratomicon-core/src/sync/**`, `crates/stratomicon-core/src/api/sync*`, `crates/stratomicon-core/src/api/webdav_sync.rs`, `crates/stratomicon-core/tests/{sync_*,webdav_sync.rs}`, `crates/stratomicon-protocol/**`
- **1D (`Server & App`):** `crates/stratomicon-server/**`, `crates/stratomicon-app/**`

**Mandatory Rust Write-Subagent Contract:**
- Do NOT run any `cargo` commands (parent executes one memory-capped Cargo barrier after the wave).
- Allowed static checks only: `rustfmt --edition 2021 --check <files>`, `python3 -B scripts/check-rules.py --scope rust --paths <files>`, and `git diff --check`.
- Enforce 2-line SPDX headers, 7-part layout, 3 sorted import groups, zero prod `#[allow]`/`#![allow]`, zero core `println!`/`eprintln!`/`dbg!`, pervasive `LogFilterGate`/`record_log_lazy` diagnostic logging, fast deterministic tests, and Linux + Windows (`x86_64-pc-windows-gnu`) + Android `#[cfg]` cleanliness.
- Follow Rust `1.101` + `-D warnings` rules (`Atomic*::try_update`, explicit named args in `format!(concat!(...))`, closure-wrapped `fs::hard_link`, wait on `Child`, zero test `panic!`/`assert_eq!(x, true|false)`/`assert!(slice.is_empty())`, no `similar_names`/`struct_field_names`/`missing_fields_in_debug`/`needless_pass_by_value`/`elidable_lifetime_names`).
- Never bump crate/plugin versions or run `git commit`.

### Wave 2: Frontend Shell, Plugin-Host, Views & CSS (3 Disjoint `self` Subagents, `15 min` Watchdog)
- **2A (`Shell, Tiling, Shared & Transport`):** `frontend/{transport,shared,tiling,shell,declarative}/**` + matching shell/tiling/clipboard/radial/transport tests in `tests/frontend/`
- **2B (`Plugin-Host & stratomicon-ui JS`):** `frontend/plugin-host/**`, `frontend/stratomicon-ui/*.js` + matching plugin-host/sandbox/thumbnails/ui-kit tests in `tests/frontend/`
- **2C (`Views, HTML & CSS`):** `frontend/views/**`, `frontend/styles/**`, `frontend/stratomicon-ui/stratomicon-ui.css`, `frontend/index.html` + matching settings/views/styles tests in `tests/frontend/`

### Wave 3: Core Plugins (3 Disjoint `self` Subagents, `15 min` Watchdog)
- **3A (`app-docs`):** `plugins/core/app-docs/**` + `app-docs`-specific tests in `tests/frontend/`
- **3B (`app-table`):** `plugins/core/app-table/**` + `tests/frontend/app_table*.test.mjs`
- **3C (`Visual & Utility Plugins`):** `plugins/core/{app-graph,app-gallery,app-media,app-pdf/ui,app-log,app-sync}/**` + matching `app_{graph,gallery,media,pdf,log,sync}*.test.mjs` suites (never touch `app-pdf/wasm/**` or `tests/frontend/styles.test.mjs`)

**Mandatory JS/CSS Write-Subagent Contract:**
- Enforce 2-line SPDX headers, 5-part ES-module layout, zero `export * from`, zero `innerHTML`/unsafe sinks, `FRONTEND_LAYER_ALLOWED_DEPS` (`views -> {shared, stratomicon-ui}` allowed; `shell` never imports `transport`), `stratomicon-ui` (`25` builders) adoption + `STRAT-UI-017..019` minimalism, Tier 2 CSS tokens, Sentence case UI copy, pervasive `context.log` / transport logging, and dual `jsconfig.json` + `jsconfig.strict.json` compatibility.
- Project DOM/mock nodes and cyclic graphs to booleans/primitives before `node:assert/strict` (`OOM-GUARDRAIL`), and verify touched tests under `systemd-run --user --scope -p MemoryMax=4G -- timeout 60 node --test --test-force-exit --test-timeout=30000 <suites>`.
- Report `Cross-Boundary Items Outside Write Set` (i18n mirrors, sibling assertions, shared token catalogs) for parent reconciliation at the wave barrier.

## 3. Standard Memory-Capped Barrier Commands

### Wave 1 Rust Barrier (Parent)
```bash
systemd-run --user --scope -p MemoryMax=14G -- env CARGO_BUILD_JOBS=10 bash -c '
set -euo pipefail
timeout 60 cargo fmt --all
timeout 60 cargo fmt --manifest-path plugins/core/app-pdf/wasm/Cargo.toml
timeout 300 cargo clippy --workspace --all-targets -- -D warnings
timeout 180 cargo clippy --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --all-targets -- -D warnings
timeout 180 cargo test --manifest-path plugins/core/app-pdf/wasm/Cargo.toml -q
# Run when plugins/core/app-pdf/wasm/src/ changed so build.rs embeds the updated WASM hash:
timeout 180 bash scripts/build-plugin-wasm.sh
timeout 600 cargo test --workspace -q
timeout 300 cargo clippy --workspace --all-targets --target x86_64-pc-windows-gnu -- -D warnings
'
```

### Wave 2 & Wave 3 Frontend Barrier (Parent)
`scripts/verify.sh --fast` runs parallel non-Rust tracks (`Static + Scripts + Frontend` on Linux; `Static/Scripts + Frontend` on Windows, covering `check-rules.py`, shell syntax, `rustfmt`, `tsc` standard + strict, Python script tests, and all `tests/frontend/*.test.mjs` suites):
```bash
systemd-run --user --scope -p MemoryMax=6G -- bash -c '
set -euo pipefail
timeout 240 bash scripts/verify.sh --fast
timeout 60 python3 -B scripts/impact-scope.py --verify-coverage
'
```

### Phase 4 Pass 2 Diff-Audit & Live E2E (Parent)
```bash
python3 -B scripts/check-rules.py --audit-diff HEAD || true
systemd-run --user --scope -p MemoryMax=8G -- env CARGO_BUILD_JOBS=10 bash -c '
set -euo pipefail
timeout 180 cargo build -q -p stratomicon-server --bin stratomicon-server
timeout 300 node scripts/run-frontend-e2e.mjs
'
```

### Phase 5 Drift Grep (Parent, Before DocSync-A & DocSync-B)
```bash
echo "frontend js: $(find frontend -name "*.js" | wc -l)"
echo "frontend tests: $(ls tests/frontend/*.test.mjs | wc -l)"
echo "AGENTS.md bytes: $(wc -c < AGENTS.md); README.md lines: $(wc -l < README.md)"
python3 -B scripts/sync-api-overview.py --check
python3 -B scripts/sync-plugin-api.py --check
grep -rn "SQLite.*v[0-9]\|INDEX_SCHEMA_VERSION" AGENTS.md README.md docs/ .agents/ || true
```

### Phase 6 Final Full Gate (Parent)
```bash
systemd-run --user --scope -p MemoryMax=16G -- env CARGO_BUILD_JOBS=10 bash -c '
set -euo pipefail
timeout 900 bash scripts/verify.sh --full --cross --e2e
timeout 300 env RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --quiet
python3 -B scripts/sync-api-overview.py --check
python3 -B scripts/sync-plugin-api.py --check
git diff --check
git diff --shortstat
'
```
