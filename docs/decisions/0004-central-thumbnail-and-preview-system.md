# ADR-0004: Central OS-Docked Thumbnail and Tier B File Preview System

**Status:** Accepted
**Date:** 2026-12-28
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))
**Related Specifications:** [STRAT-PLUGIN](../specs/strat-plugin-spec.md), [STRAT-CONFIG](../specs/strat-config-spec.md), [STRAT-SERVER-MCP](../specs/strat-server-mcp-spec.md), [Shell and Plugin API Reference](../guides/shell-and-plugin-api-reference.md)

## 1. Context

Multiple Stratomicon surfaces need fast, memory-safe visual thumbnails and pure-data previews across vault and desktop host files:
- `app-gallery` lazy thumbnail grids and `app-media` resting `.nom` `app-media::image` blocks.
- Future desktop `Files` plugins (`context.systemFs`) previewing images, PDFs, videos, archives, documents, and folders.
- AI/MCP clients requesting cheap metadata previews (`get_file_preview`) without downloading full binaries.

Previously, `app-gallery` and `app-media` duplicated ~1,000 lines of `<canvas>` downscaling limited to browser-decodable images with no shared API. Two tensions needed resolution under `P-MINIMAL-DEPS`, `#![forbid(unsafe_code)]`, and Windows/Linux/Android support:

1. **Zero new Cargo deps vs format coverage:** Bundling Rust media/PDF decoders bloats binaries and attack surface while duplicating OS decoders.
2. **Error visibility vs silent fallback:** Falling back to raw bytes or `<canvas>` hides broken OS thumbnailers, bad plugins, and security bugs during development.

## 2. Decision

`stratomicon-core` owns a **two-tier central thumbnail and preview subsystem**, bridged off-lock via `CoreBridge`, served on Tauri `stratomicon-plugin://` and HTTP `/api/thumbnails/*`, and exposed via `context.thumbnails` and `context.previews`:

### 2.1 Tier A (Visual Thumbnails): OS Docking, Zero New Cargo Deps
- **Size buckets:** Bounded `sm` (`64px`), `md` (`256px`), `lg` (`512px`), `xl` (`1024px`).
- **Precedence:** Active plugin WASM `thumbnail_provider` (`supports_system_files true` required for desktop `system` paths) runs first; otherwise Stratomicon docks into the host OS with zero new Cargo crates or `unsafe` code:
  - **Linux:** Parses freedesktop `.thumbnailer` files (`$XDG_DATA_HOME`, `/usr/share`, `/usr/local/share`) with MIME alias fallback, reads fresh `$XDG_CACHE_HOME/thumbnails/` entries, and executes matched thumbnailers via direct `argv` (zero shell interpolation, timeout, PNG validation).
  - **Windows:** One warm hidden PowerShell `STA` worker over framed JSON stdin/stdout invoking native `IShellItemImageFactory` (`SIIGBF_RESIZETOFIT | SIIGBF_THUMBNAILONLY`).
  - **Android:** Tracked Kotlin Tauri v2 overlay (`platforms/android/ThumbnailPlugin.kt`, `register_android_plugin`) using native `ImageDecoder`/`BitmapFactory`, `PdfRenderer`, and `MediaMetadataRetriever`.

### 2.2 Strict Error Propagation, Bounded SVG Previews, & Native Animation
- Unhandled file types (including `image/svg+xml` without a WASM provider, because OS thumbnailers are strictly blocked from unsandboxed SVG parsing) return clean `status: "unsupported"` (HTTP `422` / `thumbnail_unsupported_type`, never logged as `thumbnail.failed`) so UIs show neutral monochrome format placeholders instead of error boxes.
- Bounded vault `.svg` previews (`<= 4 MiB`) in `app-gallery` and resting `app-media::image` blocks MAY render directly inside `<img>` over the sandboxed raw vault route (`Content-Security-Policy: sandbox; default-src 'none'`, `X-Content-Type-Options: nosniff`) with local URL allowlisting and `<svg>` magic-byte verification on Base64 `Blob` fallback; SVGs exceeding `4 MiB` show the neutral unsupported placeholder in preview grids while full viewing (`app-media:viewer`) loads them directly.
- Operational errors (`thumbnail_os_backend_unavailable` `503`, `thumbnail_os_backend_failed` `502`, `thumbnail_provider_failed` `502`, `thumbnail_timeout` `504`, `thumbnail_invalid_output` `502`, `thumbnail_too_large` `413`) propagate strictly (`X-Stratomicon-Error-Code`). Callers MUST NOT fall back silently to `<canvas>` or raw bytes.
- `stratomicon-library::thumbnail` detects multi-frame headers (`GIF87a`/`GIF89a`, `WebP` `ANIM`/`VP8X`, `APNG` `acTL`) and sets `animated: true`. With `preserveAnimation: true` (within byte caps), `context.thumbnails` streams validated native rasters (`image/gif`, `image/webp`, `image/png`, `image/apng` only; NEVER SVG/HTML). Full-res viewing (`app-media:viewer`) loads source files directly.

### 2.3 Tier B (Pure-Data Previews) & Partitioned Cache
- `context.previews.inspect({ target })` and read-only MCP `get_file_preview` return a bounded `FilePreview` DTO (`archive`, `audio`, `binary`, `document`, `folder`, `image`, `pdf`, `text`, `video`) with `{ animated, coverRelativePath, excerptLines, fileName, height, kind, metadata, mimeType, sizeBytes, thumbnailSupported, title, width }` from metadata and bounded header reads (zero external processes or WASM).
- Segregated `LOCAL_THUMBNAILS/{vaults/<vault_id>,system}/` disk cache (`$XDG_CACHE_HOME/stratomicon/thumbnails` on Linux, `%LOCALAPPDATA%\stratomicon\cache\thumbnails` on Windows, `<app_cache_dir>/thumbnails` on Android) keyed by length-prefixed `SHA-256("stratomicon-thumbnail-cache-v1", domain, canonical_target, size_bytes, mtime_ns, provider_id, provider_version, bucket)` with atomic renames, bounded concurrency (`2..=4`), single-flight dedup, and `90%`-hysteresis LRU eviction.
- Device-only `global:thumbnails` settings (`max_cache_mb` `8..=2048` default `128`; `max_source_file_mb` `1..=512` default `50`) live in `Settings -> File handling` alongside `Application cache` controls (`Clear persistent cache` / `Clear session temp`), cache stats, and `Clear thumbnail cache`.

### 2.4 Security Boundaries
- **Vault targets:** Enforce `file:read`, `core.excluded_paths` (`403 path_excluded`, no existence oracle), and `vault_epoch`.
- **Desktop `system` targets:** Tauri-IPC-only (excluded from HTTP/MCP), require hash-pinned `system_fs:read`, reject symlinks/traversal/control chars, and mint 512-entry LRU capability tokens on `stratomicon-plugin://thumb/system/<token>` (WebView CORS, `Cache-Control: no-store`, auto-revoked on disable/revoke/vault switch).
- **Output & sandbox validation:** Verify PNG magic, CRC32, `IHDR` (`<= 2048px`), and byte caps (`<= 2 MiB` `sm`/`md`/`lg`, `<= 4 MiB` `xl`). External iframes (`connect-src 'none'`) fetch via `plugin-bridge/1` `thumbnails.request` RPC into local `blob:` URLs revoked on disposal and `trimMemory()`.

## 3. Consequences

### Positive
- Zero new Cargo crates and zero `unsafe` code workspace-wide.
- Native OS format coverage plus deterministic WASM `thumbnail_provider` extensibility.
- Removed ~1,000 lines of duplicated `<canvas>` downscaling across `app-gallery` and `app-media`.
- Unified `context.thumbnails`/`context.previews` API with strict error visibility.

### Trade-offs
- Minimal hosts lacking OS thumbnailers (e.g. bare Linux containers) return explicit `thumbnail_os_backend_unavailable` errors unless an active WASM `thumbnail_provider` handles the format.
- Windows keeps one lightweight background PowerShell `STA` worker per desktop instance (terminated on exit).
