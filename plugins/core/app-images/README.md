# Core Images Plugin (`app-images`)

First-party optional Core plugin (`origin core`, `required false`) providing Stratomicon's multi-window `Image viewer` for images and videos, collapsible XMP tag `Inspector`, embedded viewer fallback, and `.nom` `app-images::image` / `app-images::video` embed blocks without WASM or external dependencies. Vault gallery browsing and image import live in the companion optional Core plugin `app-gallery` (`requires app-images`).

## Capabilities

- **Multi-window Image and Video viewer (`app-images:viewer`, `window_mode multi`, `placement none`):** Opens supported vault and host-granted out-of-vault desktop images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`, `.svg`) and videos (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.mkv`) in dedicated Tile Windows routed by Shell `file_handler` (`window_slot viewer`) without registering a Ribbon icon.
  - **Images:** Zoom (`10%` to `1600%`, fit, fit width, `100%`, cursor-anchored `Ctrl/Meta+Wheel`), pointer drag-to-pan, 90-degree rotation, horizontal/vertical flip, four contrast backdrops (Theme, Checkerboard, Dark, Light), and pixelated rendering toggle.
  - **Videos:** Native HTML5 `<video controls playsinline preload="metadata">` streaming via bounded `2 MiB` byte-range requests (`206 Partial Content`), Play/Pause, Mute, Loop, playback speed (`0.5×` to `2×`), 90-degree rotation, three backdrops (Theme, Dark, Light), automatic pause on tile hide, and graceful unsupported-codec notice with `Open externally`.
  - **Right `Inspector` drawer:** Shows dimensions, video duration, format, byte size, path, XMP tag source (`XMP sidecar`, `Embedded XMP`, `No tags`), and a live hierarchical `#tag/subtag` XMP tag editor for vault images and videos (read-only for out-of-vault system files). Videos read embedded ISO BMFF XMP (`MP4`/`M4V`/`MOV`) via streaming box seeks and always persist edits to Immich-compatible `<file>.<ext>.xmp` sidecars without mutating video binaries.
- **Embedded viewer fallback (`<stratomicon-image-viewer>`):** Provides the inline `file_handler` custom element for both images and videos when hosted inside a `vault_file_host` surface, with an `Open in window` handoff to `app-images:viewer`.
- **`.nom` `app-images::image` and `app-images::video` blocks (`<stratomicon-image-block>`, `<stratomicon-video-block>`, `rulesets/image.nom`):** Registered under strict external-plugin namespace parity (`namespace app-images`). Render as Canonical Framed Block Cards with searchable existing-vault pickers, resting `Open` via `shell.openVaultFile`, contextual `Insert image block` / `Insert video block` clipboard actions, and lossless `NOM-EXT-001` unknown-field preservation. Disabling `app-images` deactivates both directives in visual Display mode while preserving lossless Raw `.nom` editing.
- **Settings (`Settings -> Images`):** Persists device-local image viewer preferences (`default_fit_mode`, `default_backdrop`, `pixelated_rendering`) and video playback defaults (`video_autoplay`, `video_loop`, `video_muted`) in device settings under the `app-images` plugin scope.

## Security Boundaries

- Declares `clipboard:read`, `clipboard:write`, `file:read`, `file:write` (for XMP tag persistence via `context.files.setVaultFileTags`), `settings:read`, and `settings:write`.
- All images, including `.svg`, render strictly through `<img>` elements and never inject raw SVG markup into the DOM.
- Vault and host-granted system media URLs stream through `stratomicon-plugin://` (permitted by host CSP `img-src` and `media-src`) or `/api/files/raw/` with bounded `<= 32 MiB` Base64 `Blob` fallback revoked on teardown and reclaimed on `trimPluginMemory()`.

## Keyboard Shortcuts

### Image Viewer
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
| `ArrowLeft` / `ArrowRight` | Previous / next sibling media file |

### Video Viewer
| Key | Action |
| :--- | :--- |
| `K` / `Space` | Play or pause |
| `M` | Mute or unmute |
| `L` | Toggle loop playback |
| `ArrowLeft` / `ArrowRight` | Seek backward / forward 5 seconds |
| `Shift+ArrowLeft` / `Shift+ArrowRight` | Previous / next sibling media file |
| `R` / `Shift+R` | Rotate 90 degrees clockwise / counter-clockwise |
| `B` | Cycle backdrop (Theme, Dark, Light) |
| `I` | Toggle metadata bar |
