# Stratomicon Plugin Runtime and Package Specification (v1)

This document defines Stratomicon's transport-agnostic plugin runtime (`stratomicon-plugin`), `plugin.nom` manifest structure, directory and `.nomp` runtime package formats, SemVer precedence, SHA-256 Core whitelist, risk/trust policy, file-handler routing, sync contracts, and Host-Guest WASM ABI v1.

Status: **v1**. Extended plugin host capabilities beyond UI Framework v1 and WASM ABI v1 remain open.

## 1. Runtime-Only Plugin Model

Stratomicon plugins are standalone runtime artifacts built and distributed independently from Stratomicon (`stratomicon-core`, `stratomicon-app`, and `stratomicon-server`). No plugin is compiled into core or app binaries, and `stratomicon-plugin` has zero dependencies on Tauri, `axum`, `SQLite`, or `stratomicon-core`.

Two package representations are supported as equal first-class formats:

- **Unpacked directory:** `<plugins-dir>/<folder>/` containing `plugin.nom` directly at its root.
- **Packaged archive (`.nomp`):** `<plugins-dir>/<name>.nomp`, a standard ZIP archive (MIME type `application/vnd.stratomicon.plugin+zip`) containing `plugin.nom` directly at its archive root.

Both formats expose the same read-only virtual package tree through `stratomicon-plugin`:

- Packing the runtime contents of a valid plugin directory (with `plugin.nom` at archive root) yields a valid `.nomp` file.
- Extracting a valid `.nomp` file into a directory yields a valid unpacked plugin directory.
- `stratomicon-plugin` reads `plugin.nom`, UI assets, and `.wasm` binaries directly from either the directory or the `.nomp` archive in bounded memory without temporary disk extraction.
- Manifest parsing, risk classification (`Low`/`Medium`/`High`), `PluginTrustPolicy`, file-handler precedence, `stratomicon-plugin://plugins/<plugin_id>/<asset_path>` asset delivery, and `wasmi` execution behave identically for both formats.

## 2. Manifest Structure (`plugin.nom`)

`plugin.nom` uses the same single-pass `O(N)` quote-aware and comment-aware brace-block syntax (newline-terminated directives without semicolons) as `.nom` documents and `config.nom`:

```nom
plugin "pdf" {
    name "PDF viewer"
    version "0.1.0"
    description "Displays PDF files and inspects PDF metadata with optional WASM."
    origin "core"
    permissions "config:read" "config:write" "file:read" "sync:rules" "wasm:execute"

    file_handler {
        extensions ".pdf"
        mime_types "application/pdf"
        priority 100
        mode "view"
    }

    ui {
        entry "ui/pdf-viewer.js"
        tag_name "stratomicon-pdf-viewer"
        styles "ui/pdf-viewer.css"
    }

    wasm {
        path "./pdf_inspector.wasm"
        mode "optional"
        commands "inspect_pdf"
        hooks "on_file_read"
    }

    sync {
        strategy "binary_atomic"
        on_conflict "keep_both"
        watch_external_changes "reload"
        memory_authority "disk_first"
    }
}
```

Plugins work without a `wasm` block (and without a `ui` block for pure declarative sync/schema rules). Each of `ui`, `wasm`, and `sync` is a singleton block: duplicate `ui`, `wasm`, or `sync` blocks in the same `plugin.nom` manifest are rejected during parsing. Declarative UI slot extensions (`required`, optional `ui.tag_name`, `ui_slot`) are defined in [`docs/specs/ui-framework.md`](ui-framework.md).

## 3. Canonical Package Layout

Both an unpacked directory root and a `.nomp` archive root share the same structure:

```text
<package-root>/
├── plugin.nom          # Required: manifest at exact root (UTF-8)
├── ui/                 # Optional: vanilla JS/CSS/media referenced by ui { ... }
│   ├── <entry>.js
│   └── <styles>.css
├── <module>.wasm       # Optional: compiled wasm32-unknown-unknown binary
├── assets/             # Optional: static read-only icons, templates, or schemas
└── README.md / LICENSE # Optional: human-readable metadata (ignored by runtime)
```

Layout rules:

- **Root manifest requirement:** `plugin.nom` must exist directly at `<package-root>/plugin.nom`. Nested wrapper directories inside a `.nomp` archive (such as `pdf/plugin.nom`) are rejected.
- **Canonical identity:** The plugin ID always comes from `plugin "<id>"` in `plugin.nom`, never from the folder name or `.nomp` filename. Recommended release filenames use `<plugin-id>.nomp` or `<plugin-id>-<version>.nomp`.
- **Relative paths:** All manifest paths (`ui.entry`, `ui.styles`, `wasm.path`) and protocol asset paths use normalized forward-slash relative paths without leading `/`, `\`, `:`, `.`, `..`, hidden dot-segments, or control/null bytes.
- **Runtime-only archives:** Distributed `.nomp` files exclude development files (`wasm/src/`, `wasm/target/`, `.git/`, tests). Unpacked development directories may contain extra source files that the runtime ignores unless referenced.

## 4. `.nomp` ZIP Container and Security Bounds

A `.nomp` file is a standard PKWARE ZIP archive restricted to a safe, portable subset validated across Windows, Linux, and Android:

- **Allowed compression methods:** `Stored` (`0`) and `Deflate` (`8`) only. Encrypted entries, split/multi-disk archives, ZIP64 sentinels, and unsupported codecs are rejected.
- **Central Directory validation:**
  - Every entry path must be valid UTF-8 and pass plugin relative path validation (file entries cannot escape root, contain backslashes, colons, hidden dot-segments, traversal segments, or control/null bytes).
  - POSIX symlink entries (`S_IFLNK` in Unix external attributes) are rejected.
  - Duplicate entry paths after normalization and ASCII case-folding are rejected so Windows, Linux, and Android behave identically.
  - Root `plugin.nom` must be present as a regular file entry.
- **Pre-allocation and ZIP-bomb caps:**
  - `MAX_ARCHIVE_FILE_BYTES`: `33,554,432` bytes (`32 MiB`) maximum `.nomp` file size, checked before reading.
  - `MAX_ARCHIVE_ENTRIES`: `512` maximum Central Directory entries, checked before indexing.
  - `MAX_MANIFEST_BYTES`: `262,144` bytes (`256 KiB`) maximum `plugin.nom` uncompressed size.
  - `MAX_PLUGIN_ASSET_BYTES`: `4,194,304` bytes (`4 MiB`) maximum served UI asset size.
  - `WasmSandboxLimits::max_module_bytes`: `8,388,608` bytes (`8 MiB` default) maximum `.wasm` binary size.
  - Streaming decompression caps reads with `Read::take(max_bytes + 1)` rather than trusting header uncompressed sizes alone, and verifies both exact uncompressed length and IEEE CRC-32 checksum on every read.

## 5. Semantic Versioning (`plugin.nom`)

Every `plugin.nom` manifest must declare a valid Semantic Versioning 2.0.0 `version` string (`MAJOR.MINOR.PATCH[-prerelease][+build]`, up to `128` bytes):

- `MAJOR`, `MINOR`, and `PATCH` are non-negative integers without leading zeros (except `0`).
- Pre-release identifiers (`-alpha.1`) compare per SemVer 2.0.0 Section 11: release versions outrank pre-release versions (`1.0.0 > 1.0.0-rc.1`), numeric identifiers compare numerically (`alpha.2 < alpha.10`), numeric identifiers sort below alphanumeric identifiers, and longer matching prefixes outrank shorter ones.
- Build metadata (`+build.1`) is validated syntactically and ignored for version precedence.

## 6. Discovery and Version Precedence Rules

Scanning a plugin directory (bundled Core plugins directory or `<vault>/.stratomicon/plugins/`) inspects direct children in deterministic sorted order:

1. Symlinks are skipped.
2. Direct child directories containing a regular (non-symlink) `plugin.nom` load as `PluginPackageFormat::Directory`.
3. Direct child regular files ending in `.nomp` (ASCII case-insensitive, non-empty stem) load as `PluginPackageFormat::Archive`.
4. All other files and subdirectories without `plugin.nom` are ignored.

When multiple packages inside the same scanned directory declare the same `plugin_id`:

1. **Highest SemVer wins**, regardless of whether the package is an unpacked directory or a `.nomp` archive (for example, `pdf-0.2.0.nomp` overrides `pdf/` at `0.1.0`, and `pdf/` at `0.2.0` overrides `pdf-0.1.0.nomp`).
2. **Directory overrides `.nomp` on equal SemVer** (for example, `pdf/` at `0.1.0` overrides `pdf.nomp` at `0.1.0`).
3. **Ambiguous winning tie fails deterministically:** If two packages share the highest winning `(version, format)` pair (for example, two `.nomp` files or two directories with the same `plugin_id` and equal SemVer), loading returns `PluginError::DuplicatePluginId`.

Origin isolation remains strictly enforced across separate scan tiers:

- An external plugin manifest declaring `origin "core"`, `required true`, `ribbon_bottom`, `log:read`, or `log:manage` is rejected with `PluginError::OriginMismatch`.
- An external plugin cannot override a previously loaded Core plugin ID (`PluginError::DuplicatePluginId`), regardless of version number.

## 7. Canonical Package SHA-256 Digest and Core Plugin Whitelist

Stratomicon verifies bundled first-party Core plugins using a deterministic, format-independent SHA-256 digest defined in zero-dependency `stratomicon-library` (`stratomicon_library::sha256`):

- **Domain prefix:** `stratomicon-plugin-sha256-v1\n`
- **Included files:** All regular non-hidden runtime files inside the package root, sorted strictly by normalized forward-slash relative path (ASCII byte order). Top-level development directories (`node_modules`, `target`, `tests`, `wasm`), hidden dot-entries, symlinks, and `.nomp` files are excluded identically for unpacked directories and `.nomp` archives.
- **Framing per file:** `<relative_path_utf8>\0` + `u64_be(byte_length)` + `<raw_file_bytes>`.
- **Format parity:** An unpacked plugin directory and its `.nomp` archive packed with `./scripts/pack-plugin.sh` produce the exact same 64-character lowercase SHA-256 hex digest.
- **Core whitelist enforcement (`stratomicon-app`):** `crates/stratomicon-app/build.rs` hashes the static authorized Core plugin allowlist (`app-base`, `app-log`, `pdf`) during compilation and embeds the resulting `(plugin_id, sha256)` pairs into `crates/stratomicon-app/src/core_whitelist.rs`. At startup, `CoreApi::configure_core_plugins_dir_verified` checks every Core candidate against the whitelist using constant-time digest comparison and rejects unknown IDs (`PluginError::CorePluginNotWhitelisted`) or tampered files (`PluginError::CorePluginHashMismatch`).

## 8. Risk Levels, WASM Dependency Modes, and Trust Policy

Every loaded plugin classifies automatically into one of three risk levels:

- **`Low` (`declarative_only`):** Declarative manifest rules only.
- **`Medium` (`inspectable_script`):** Includes plain-text vanilla JS/CSS UI assets (`ui` or `ui_slot` blocks without `wasm`).
- **`High` (`opaque_wasm`):** Includes a compiled `.wasm` binary.

Every plugin declaring a `wasm { ... }` block MUST declare a `mode` field inside `wasm`:

- **`mode "optional"`:** The plugin degrades gracefully when global WASM execution is off (`PluginStatus::ActiveWithoutWasm`), keeping its UI, file handlers, and declarative rules usable without invoking WASM commands (for example, Core `pdf`).
- **`mode "required"`:** The plugin cannot function without WASM and disables automatically whenever global WASM execution is off (`PluginStatus::DisabledByWasm`), unloading its file handlers, sync rules, asset serving, and UI until WASM is re-enabled.
- Plugins without a `wasm` block report `wasm_mode: "none"`.
- A manifest declaring both `required true` and `wasm { mode "required" }` is invalid and rejected during validation because mandatory Core plugins must keep working when WASM is disabled.

Runtime enablement and policy toggles persist in `config.nom` under `section "plugins"`:

- `allow_external` (default `false`): External plugins discovered in `<vault>/.stratomicon/plugins/` at vault startup remain listed in `PluginStatus::DisabledByExternalPolicy` (locked in the UI and blocked from activation or asset serving) until enabled (`set_allow_external_plugins(true)`). Turning `allow_external` on in the App Shell displays a security warning confirmation dialog (`role="alertdialog"`) and atomically re-scans `<vault>/.stratomicon/plugins/`. Once external plugins are allowed, external plugins with a `wasm` block load in `PendingWasmApproval`: `mode "optional"` keeps UI and declarative rules active while blocking WASM until opt-in (`set_external_wasm_approval(id, true)`), whereas `mode "required"` stays inactive until WASM is approved. `set_external_wasm_approval` applies strictly to `PluginOrigin::External` plugins and rejects `PluginOrigin::Core` plugins with `PluginError::OriginMismatch`. Every `PluginDescriptor` exposes an explicit `wasm_approved: bool` (`wasmApproved` on the wire) so UI controls never infer approval state from `status` alone.
- `wasm_enabled` (default `true`): Controls sandboxed WASM execution globally.
- `disabled`: Non-required Core plugins (such as `pdf`) and External plugins can be disabled cleanly (`set_plugin_enabled(id, false)` -> `PluginStatus::Disabled`), blocking file dispatch, sync rules, asset URLs (`HTTP 403`), WASM invocation, config access, and log ingestion while unloading active UI instances and stylesheets. Required Core plugins (`app-base`, `app-log`) cannot be disabled (`PluginError::RequiredPluginCannotBeDisabled`).

## 9. File Handler Precedence

Native `.nom` files always dispatch to `FileDispatchResult::NativeNom` and never route to plugins. Non-`.nom` files respect local per-device overrides in `config.nom` (`section "file_handling"`, see [`docs/specs/config.md`](config.md)), then consult active plugins via `PluginRegistry::resolve_file_handler`, and finally fall back to `RawText` or `BinaryUnsupported`.

When multiple active plugins match a file, `PluginRegistry::resolve_file_handler` selects the winning handler deterministically by:

1. Highest numeric `priority`.
2. `PluginOrigin::Core` over `PluginOrigin::External` when priority is equal.
3. Lexicographically smallest `plugin_id` as final deterministic tie-breaker.

## 10. Sync Contract (for Future `crates/stratomicon-sync`)

`stratomicon-plugin` defines declarative and programmatic sync contracts prepared for a future `crates/stratomicon-sync` WebDAV synchronization engine:

1. Query `PluginRegistry::sync_rules_for(relative_path)` to resolve `strategy`, `on_conflict`, `watch_external_changes`, and `memory_authority` (`SyncRuleSpec`). Plugin-supplied sync rules apply only when the matching active plugin declares `PluginPermission::SyncRules`; otherwise core default rules apply. Plugin callers querying sync rules through `CoreApi::plugin_get_sync_rules_for(plugin_id, relative_path)` must also hold `PluginPermission::SyncRules`.
2. When a rule delegates to plugin code (`delegate_plugin` or `plugin_decide`), construct a `SyncHookContext` and invoke `PluginRegistry::invoke_sync_hook(plugin_id, &context)`.
3. Receive a typed `SyncDecision` (`AcceptLocal`, `AcceptRemote`, `KeepBoth`, `MergedContent(Vec<u8>)`, or `DeferToUser`), falling back safely when WASM is unavailable or unapproved.

## 11. Sandboxed WASM Runtime and Host-Guest ABI (`v1`)

Sandboxed WASM execution is encapsulated behind the `WasmEngine` trait and Cargo feature `wasm-runtime` (enabled by default). The default `WasmiEngine` uses the pure-Rust `wasmi` interpreter (portable without JIT across Windows, Linux, and Android) with zero host filesystem or network imports, instruction fuel caps, and linear-memory limits.

Guest modules target `wasm32-unknown-unknown` with zero host imports and export:

- `memory`
- `stratomicon_alloc(len: i32) -> i32`
- `stratomicon_dealloc(ptr: i32, len: i32)`
- `stratomicon_plugin_info() -> i64`
- `stratomicon_invoke(ptr: i32, len: i32) -> i64`
- `stratomicon_sync_hook(ptr: i32, len: i32) -> i64` (optional)

Return values pack `(ptr << 32) | len` pointing to UTF-8 JSON payloads in guest linear memory.

## 12. Building WASM Modules and Packaging `.nomp` Archives

WASM plugin crates are excluded from the main Cargo workspace so normal `cargo build` and `cargo test` commands succeed without requiring `wasm32-unknown-unknown` pre-installed.

Build the Core `pdf` WASM module:

```bash
rustup target add wasm32-unknown-unknown
./scripts/build-plugin-wasm.sh
```

Or run the explicit Cargo command:

```bash
cargo build --manifest-path plugins/core/pdf/wasm/Cargo.toml --target wasm32-unknown-unknown --target-dir build/wasm --release
cp build/wasm/wasm32-unknown-unknown/release/stratomicon_pdf_inspector.wasm plugins/core/pdf/pdf_inspector.wasm
```

Build a deterministic `.nomp` archive (defaults to `dist/plugins/<plugin-id>-<version>.nomp`), placing `plugin.nom` and runtime assets (`ui/`, `*.wasm`, `assets/`, optional `README.md`/`LICENSE`) directly at archive root while excluding development directories (`wasm/`, `target/`, `node_modules/`, `tests/`, `.git/`, hidden files):

```bash
./scripts/pack-plugin.sh <plugin-dir> [output.nomp]
```

See [`docs/guides/plugins.md`](../guides/plugins.md) for reference plugin layouts (`plugins/core/pdf/` and `plugins/examples/mock-external/`) and manual verification guides.
