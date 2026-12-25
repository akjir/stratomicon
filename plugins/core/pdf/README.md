# PDF Viewer Core Plugin (`pdf`)

Optional Core (`origin core`, `required false`) file-handler plugin displaying `.pdf` vault files and inspecting PDF metadata through an optional sandboxed `wasmi` ABI v2 WebAssembly module (`pdf_inspector.wasm`).

## Capabilities and Security

- Declares `wasm.mode = "optional"`; when WebAssembly is disabled in Settings -> Plugins, PDF viewing continues without metadata inspection.
- Rebuilds `pdf_inspector.wasm` from `wasm/` via `scripts/build-plugin-wasm.sh`.
- Uses `binary_atomic` sync strategy with `keep_both` conflict handling.
