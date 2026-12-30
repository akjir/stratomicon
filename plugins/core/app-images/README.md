# Core Images Plugin (`app-images`)

First-party optional Core plugin (`origin core`, `required false`) providing Stratomicon's multi-window `Image viewer`, embedded image viewer fallback, and `.nom` `app-images::image` embed block without WASM or external dependencies. Vault gallery browsing and image import live in the companion optional Core plugin `app-gallery` (`requires app-images`).

## Capabilities

- **Multi-window Image viewer (`app-images:viewer`, `window_mode multi`, `placement none`):** Opens supported vault images and host-granted out-of-vault desktop images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`, `.svg`) in dedicated Tile Windows routed by Shell `file_handler` (`window_slot viewer`) without registering a Ribbon icon. Supports zoom (`10%` to `1600%`, fit, fit width, `100%`, cursor-anchored `Ctrl/Meta+Wheel`), pointer drag-to-pan, 90-degree rotation, horizontal/vertical flip, four contrast backdrops (Theme, Checkerboard, Dark, Light), pixelated rendering toggle, same-folder `Prev`/`Next` sibling navigation (for both vault folders and host-brokered desktop folder grants), metadata readout, and external OS launch for vault files.
- **Embedded viewer fallback (`<stratomicon-image-viewer>`):** Provides the inline `file_handler` custom element when hosted inside a `vault_file_host` surface, with an `Open in window` handoff to `app-images:viewer`.
- **`.nom` `app-images::image` embed block (`<stratomicon-image-block>` + `rulesets/image.nom`):** Registered under strict external-plugin namespace parity (`namespace app-images`, `directive app-images::image`). Renders as a Canonical Framed Block Card with searchable existing-vault image picker, alt text, caption, alignment (`left`/`center`/`right`), width preset (`auto`/`small`/`medium`/`full`), backdrop, and lossless `NOM-EXT-001` unknown-field preservation. Disabling `app-images` deactivates `app-images::image` processing in visual Display mode while preserving lossless Raw `.nom` editing.
- **Settings (`Settings -> Images`):** Persists device-local viewer preferences (`default_fit_mode`, `default_backdrop`, `pixelated_rendering`) in device settings under the `app-images` plugin scope.

## Security Boundaries

- Read-only vault file access (`settings:read`, `settings:write`, `file:read`); holds zero `file:write` permissions.
- All images, including `.svg`, render strictly through `<img>` elements and never inject raw SVG markup into the DOM.
- Vault image URLs are resolved through `transport.resolveVaultFileUrl` (`stratomicon-plugin://` or `/api/files/raw/` with sandboxed SVG CSP) with a bounded `readVaultFileBase64` (`bytesBase64`) fallback whose managed `Blob` URLs are revoked on teardown and reclaimed on `trimPluginMemory()`.

## Keyboard Shortcuts (Image Viewer)

| Key | Action |
| :--- | :--- |
| `+` / `-` | Zoom in / zoom out |
| `0` | Fit to window |
| `1` | Actual size (`100%`) |
| `R` / `Shift+R` | Rotate 90 degrees clockwise / counter-clockwise |
| `H` / `V` | Flip horizontal / flip vertical |
| `B` | Cycle backdrop (Theme, Checkerboard, Dark, Light) |
| `P` | Toggle pixelated rendering |
| `I` | Toggle metadata bar |
| `ArrowLeft` / `ArrowRight` | Previous / next sibling image |
