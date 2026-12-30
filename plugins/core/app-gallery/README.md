# Core Gallery Plugin (`app-gallery`)

First-party optional Core plugin (`origin core`, `required false`, `requires app-images`; version tracked in `plugin.nom` and `docs/codebase-map.md` Sec 1.2) providing Stratomicon's single-window vault image gallery, filter and metadata drawers, image file management, and image import without WASM or external dependencies.

## Capabilities

- **Single-window Gallery workspace (`app-gallery:gallery`, `window_mode single`, `placement top`):** Displays all supported vault images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`, `.svg`) in a virtualized windowed thumbnail grid (`createVirtualGrid`, `O(visible)` DOM nodes and loaders, DPR/width-aware `md`/`lg` buckets, `96`-entry bounded thumbnail pool, and closed-window metadata reclamation) with thumbnail size (`small`/`medium`/`large`), sort (`Name A-Z`, `Name Z-A`, `Newest`, `Largest`), in-place `"Card info"` visibility toggle (for a dense photo-only grid), and a `WindowShell` header action to show or hide the top gallery toolbar and image-count badge.
- **Authoritative Shell file routing:** Opening an image (double-click, `Enter`, or Details `Open` / `Open in new window`) delegates strictly to `shell.openVaultFile(relativePath, { newWindow, siblings })`, routing through `CoreApi::open_vault_file` to `app-images:viewer` or any user-configured file handler in `Settings -> File handling`.
- **Left `Folders & filters` and Right `Details` drawers:** Search by filename/path, filter by vault folder and image format, inspect dimensions/size/MIME/timestamps, copy vault paths or canonical `.nom` `app-images::image` block snippets, reveal in explorer, open externally, and run validated rename/move/duplicate/delete operations.
- **Image import into vault:** Supports file picker import, clipboard image paste (`Ctrl+V`), HTML5 drag-and-drop, and desktop Tauri OS external file drop into the active folder or configured default import folder (`assets/images`).
- **Settings (`Settings -> Gallery`):** Persists device-local `gallery_grid_size`, `show_card_info`, and `show_toolbar` preferences (`device` bucket) and vault-synced `import_folder` (`vault_shared` bucket) via `context.settings` under the `app-gallery` plugin scope.

## Dependency & Security Boundaries

- Declares `requires app-images`: disabling `app-images` automatically deactivates `app-gallery` (`disabled_by_dependency`) while preserving its persisted enabled setting, and re-enabling `app-images` reactivates `app-gallery`.
- All thumbnails, including `.svg`, render strictly through `<img>` elements and never inject raw SVG markup into the DOM.
- Binary image writes validate vault-relative non-`.nom` paths, strict RFC 4648 base64, and `MAX_VAULT_BINARY_BYTES` (`32 MiB`); OS external path import is restricted to Tauri IPC and verified Core plugins holding `file:write`.
