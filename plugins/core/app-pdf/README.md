# PDF Viewer and Toolkit Core Plugin (`app-pdf`)

Optional Core (`origin core`, `required false`) multi-window PDF viewer, structural metadata inspector, and non-destructive single-PDF toolkit backed by an optional sandboxed `wasmi` ABI v2 WebAssembly module (`pdf_toolkit.wasm`).

## Features

- Dedicated multi-window `PDF viewer` Tile Window (`app-pdf:viewer`, `window_mode multi`, `placement none`, no Ribbon icon) with Right `WindowShell` drawers for `Inspector` and `Tools`, unified Shell clipboard copy for vault PDFs, and `15s` hidden-tile memory trimming (`stratomicon:tile-visibility`) with automatic reload on restore.
- Supports both vault `.pdf` files (`onOpenVaultFile`) and read-only host-granted out-of-vault system `.pdf` files (`onOpenSystemFile` via `shell.openSystemFile`), revoking single-file capability grants automatically on switch or window close.
- Embedded `<stratomicon-pdf-viewer>` `file_handler` fallback with `Open in window` handoff and inline collapsible `Inspector` and `Tools` panels.
- Cross-platform fallback card when embedded PDF iframe rendering is unavailable (Linux WebKitGTK, Android WebView), including quick access to `Settings -> File handling`.
- Structural WASM inspection (`inspect_pdf`) for vault PDFs: exact `/Pages` tree count across classic `xref`, hybrid `/XRefStm`, and PDF 1.5+ compressed `/Type /XRef` + `/Type /ObjStm` streams, `/Info` metadata, per-page dimensions and rotations, encryption and linearization flags.
- Non-destructive single-PDF toolkit (`plan_pdf_transform`) for vault PDFs: extract pages, remove pages with reachability garbage collection, split by custom ranges or every `N` pages, rotate and reorder pages, and edit or strip `/Info` metadata into new collision-free sibling `.pdf` vault files.

## Capabilities and Security

- Declares `wasm.mode = "optional"`; when WebAssembly is disabled in Settings -> Plugins, PDF viewing and external launch remain available while WASM inspection and toolkit actions degrade cleanly.
- Out-of-vault system PDFs open strictly read-only over single-file host capability grants (`stratomicon-plugin://localhost/system-file/<token>` with Blob fallback); WASM inspection and toolkit transforms remain vault-only.
- Rebuilds `pdf_toolkit.wasm` from `wasm/` via `scripts/build-plugin-wasm.sh` using zero external Rust crates (`#![forbid(unsafe_code)]`).
- Uses `binary_atomic` sync strategy with `keep_both` conflict handling.
