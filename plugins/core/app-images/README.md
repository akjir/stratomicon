# Core Images Plugin (`app-images`)

First-party mandatory Core plugin (`origin core`, `required true`, version `0.10.0`) providing Stratomicon's multi-window image workspace, standalone vault image viewer, and `.nom` `image` embed block without WASM or external dependencies.

## Capabilities

- **Multi-window Images workspace (`app-images:images`, `window_mode multi`):** Responsive gallery grid with density and sort controls, Folders & filters left drawer, Details & actions right drawer, lightbox viewer, and per-window session-state persistence.
- **Standalone image file handler (`<stratomicon-image-viewer>`):** Handles `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`, and `.svg` inside `app-docs` with zoom (`10%` to `1600%`, fit, fit width, `100%`, cursor-anchored `Ctrl/Meta+Wheel`), pointer drag-to-pan, 90-degree rotation, horizontal/vertical flip, four contrast backdrops (Theme, Checkerboard, Dark, Light), pixelated rendering toggle, sibling navigation, metadata readout, and external OS launch.
- **`.nom` `image` embed block (`<stratomicon-image-block>` + `rulesets/image.nom`):** Canonical Framed Block Card for embedding vault images inside any open `.nom` entity with searchable vault image picker, caption, alt text, alignment (`left`/`center`/`right`), width preset (`auto`/`small`/`medium`/`full`), backdrop, lossless `NOM-EXT-001` unknown-field preservation, and direct paste/drop image import.
- **Image import into vault:** Supports file picker import, clipboard image paste (`Ctrl+V`), HTML5 drag-and-drop, and desktop Tauri OS drag-and-drop into the active folder or configured default import folder (`assets/images`).
- **Settings (`Settings -> Images`):** Persists default fit mode, backdrop, gallery density, pixelated zoom rendering, and import folder in `config.nom` under the `app-images` plugin scope.

## Security Boundaries

- All images, including `.svg`, render strictly through `<img>` elements and never inject raw SVG markup into the DOM.
- Vault image URLs are resolved through `transport.resolveVaultFileUrl` (`stratomicon-plugin://` or `/api/files/raw/` with sandboxed SVG CSP) with a bounded `readVaultFileBase64` (`bytesBase64`) fallback whose managed `Blob` URLs are revoked on teardown and reclaimed on `trimPluginMemory()`.
- Binary image writes validate vault-relative non-`.nom` paths, strict RFC 4648 base64, and `MAX_VAULT_BINARY_BYTES` (`32 MiB`); OS external path import is restricted to Tauri IPC and verified Core plugins holding `file:write`.

## Keyboard Shortcuts (Viewer & Lightbox)

| Key | Action |
| :--- | :--- |
| `+` / `-` | Zoom in / zoom out |
| `0` | Fit to window |
| `1` | Actual size (`100%`) |
| `R` / `Shift+R` | Rotate 90 degrees clockwise / counter-clockwise |
| `H` / `V` | Flip horizontal / flip vertical |
| `B` | Cycle backdrop (Theme, Checkerboard, Dark, Light) |
| `P` | Toggle pixelated rendering |
| `ArrowLeft` / `ArrowRight` | Previous / next image |
| `Escape` | Return to gallery (lightbox) |
