# Stratomicon Reference Plugin Guides

This document describes the layout, build workflow, packaging, and manual verification steps for Stratomicon's reference Core and External plugins. Normative plugin runtime and packaging contracts live in [`docs/specs/plugin-package.md`](../specs/plugin-package.md) and [`docs/specs/ui-framework.md`](../specs/ui-framework.md).

## 1. Core Plugin: `pdf` (`plugins/core/pdf/`)

Reference first-party optional Core plugin demonstrating the complete Stratomicon plugin pipeline:
`plugin.nom` -> `stratomicon-plugin` -> `wasmi` sandbox -> `stratomicon-core` -> Tauri IPC / `stratomicon-plugin://` -> `transport.js` -> vanilla Web Component.

### Layout

```text
plugins/core/pdf/
├── plugin.nom          # Manifest: .pdf handler, binary_atomic sync rules, UI + optional WASM
├── pdf_inspector.wasm  # Compiled wasm32-unknown-unknown artifact (optional at runtime)
├── ui/
│   ├── pdf-viewer.js   # Vanilla Web Component (<stratomicon-pdf-viewer>)
│   └── pdf-viewer.css
└── wasm/
    ├── Cargo.toml      # Zero-dependency standalone Rust WASM crate
    └── src/lib.rs      # Single-pass PDF header/version/page/trailer inspector
```

### Manifest and Sync Rules

- Registers `.pdf` (`application/pdf`) in `view` mode with priority `100`.
- Declares `permissions "file:read" "sync:rules" "wasm:execute"`.
- Configures declarative sync rules for binary PDFs:
  - `strategy "binary_atomic"`
  - `on_conflict "keep_both"`
  - `watch_external_changes "reload"`
  - `memory_authority "disk_first"`

### UI Component and Graceful Degradation

- `<stratomicon-pdf-viewer>` renders the PDF inside an embedded viewport (`<iframe>` fed through the safe `stratomicon-plugin://` vault asset protocol or base64 Blob URL fallback) and provides an `Open externally` header action.
- All backend calls go strictly through `context.transport.call(...)`.
- When `wasmEnabled` is `true`, the viewer calls `transport.call("invoke_plugin_command", { pluginId: "pdf", command: "inspect_pdf", payload: { relativePath } })` and displays PDF validity, version, estimated page count, and EOF marker status.
- When global WASM is disabled or `pdf_inspector.wasm` is absent, the PDF viewer continues rendering normally and replaces the metadata chips with a muted graceful degradation notice.

### Building and Testing the WASM Module

Run unit tests for the PDF inspector crate:

```bash
cargo test --manifest-path plugins/core/pdf/wasm/Cargo.toml
```

Build the release WebAssembly module and copy it into `plugins/core/pdf/pdf_inspector.wasm`:

```bash
rustup target add wasm32-unknown-unknown
./scripts/build-plugin-wasm.sh
```

Direct Cargo command:

```bash
cargo build --manifest-path plugins/core/pdf/wasm/Cargo.toml --target wasm32-unknown-unknown --target-dir build/wasm --release
cp build/wasm/wasm32-unknown-unknown/release/stratomicon_pdf_inspector.wasm plugins/core/pdf/pdf_inspector.wasm
```

### Packaging as a `.nomp` Archive

Bundle the runtime files (`plugin.nom`, `ui/`, `pdf_inspector.wasm`) into a standalone `.nomp` runtime plugin package under `dist/plugins/`:

```bash
./scripts/pack-plugin.sh plugins/core/pdf
```

## 2. External Example Plugin: `mock-external` (`plugins/examples/mock-external/`)

Minimal pure vanilla JS external plugin example for verifying Stratomicon's external plugin discovery, locked startup state, security warning confirmation dialog, scoped config persistence, and clean teardown.

This plugin stays outside `plugins/core/` and is never included in Stratomicon's Core SHA-256 whitelist.

### Manual Testing Steps

1. Locate the active vault's external plugins folder in **Settings -> Plugins** under **Allow external plugins** (`<vault>/.stratomicon/plugins`).
2. Copy this directory into the vault's external plugins folder (unpacked directory format):

   ```bash
   mkdir -p "<vault>/.stratomicon/plugins"
   cp -r plugins/examples/mock-external "<vault>/.stratomicon/plugins/mock-external"
   ```

   Or package it as a `.nomp` archive and copy the archive instead:

   ```bash
   ./scripts/pack-plugin.sh plugins/examples/mock-external "<vault>/.stratomicon/plugins/mock-external-0.1.0.nomp"
   ```

3. Open (or reopen) the vault with **Allow external plugins** disabled:
   - Verify **Mock external plugin** appears immediately in **Settings -> Plugins** with `External` and `External off` badges and a disabled toggle switch.
   - Verify **Plugin options -> Mock external** does not appear yet.
4. Click **Allow external plugins**:
   - Verify the security warning dialog (`Enable external plugins?`) opens and displays the active vault's `.stratomicon/plugins` path.
   - Click **Cancel** (or press `Escape`) and confirm **Allow external plugins** stays OFF.
   - Click **Allow external plugins** again and confirm **Enable external plugins**.
5. Verify **Mock external plugin** becomes active and **Plugin options -> Mock external** appears in Settings:
   - Click **Record test ping** to verify persistence in `plugin "mock-external"` inside `config.nom` and diagnostic logging under `PLUGIN:mock-external`.
6. Toggle **Allow external plugins** OFF:
   - Verify no warning dialog appears when disabling.
   - Verify **Mock external** unmounts from Settings immediately and returns to the locked `External off` state.
