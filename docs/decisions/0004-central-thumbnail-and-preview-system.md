# ADR-0004: Central OS-Docked Thumbnail and Tier B File Preview System

**Status:** Accepted
**Date:** 2026-12-28
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))
**Related Specifications:** [STRAT-PLUGIN 0.5.0-draft](../specs/strat-plugin-spec-0.5.0-draft.md), [STRAT-CONFIG 0.10.0-draft](../specs/strat-config-spec-0.10.0-draft.md), [STRAT-SERVER-MCP 0.4.0-draft](../specs/strat-server-mcp-spec-0.4.0-draft.md), [Shell and Plugin API Reference](../guides/shell-and-plugin-api-reference.md)

## 1. Context

Multiple Stratomicon surfaces need fast, memory-safe visual thumbnails and structured file previews across both vault files and desktop host files:

- `app-gallery` renders lazy grid thumbnails across vault image libraries.
- `app-images` embeds resting `.nom` `app-images::image` blocks inside documents (`app-docs`) without loading multi-megabyte full-resolution originals until opened in the viewer.
- Future desktop `Files` plugins (backed by `context.systemFs`) need thumbnails and inspector previews for arbitrary host files (images, PDFs, videos, archives, documents, folders) without each plugin building bespoke decoders or shipping heavy native libraries.
- AI and MCP clients benefit from cheap, pure-data metadata previews (`get_file_preview`) without downloading full binary payloads.

Previously, `app-gallery` and `app-images` duplicated ~1,000 lines of WebView `<canvas>` downscaling logic, worked only for browser-decodable images, could not reuse native OS thumbnailers, and offered no shared API for external plugins or `Files`.

Two design tensions had to be resolved cleanly within Stratomicon's guardrails (`P-MINIMAL-DEPS`, `#![forbid(unsafe_code)]`, cross-platform Windows/Linux/Android support):

1. **Zero new Cargo dependencies vs broad format coverage:** Bundling Rust image, video, PDF, or font decoding crates into `stratomicon-core` or `stratomicon-app` inflates binary size, increases supply-chain and memory-safety attack surface, and duplicates decoders the host OS already maintains.
2. **Error visibility vs silent degradation during development:** Silently falling back to raw file bytes or WebView `<canvas>` downscaling hides broken OS thumbnailers, misconfigured plugins, and security boundary bugs during development.

## 2. Decision

Stratomicon introduces a **two-tier central thumbnail and preview subsystem** owned by `stratomicon-core`, bridged off-lock through `stratomicon-protocol` (`CoreBridge`), served over Tauri `stratomicon-plugin://` and HTTP `/api/thumbnails/*`, and exposed uniformly to all Core and sandboxed External plugins via `context.thumbnails` and `context.previews`:

1. **Tier A (Visual Thumbnails) with Native OS Docking and Zero New Cargo Dependencies:**
   - Discrete size buckets prevent cache explosion and keep every thumbnail bounded: `sm` (`64px`), `md` (`256px`), `lg` (`512px`), `xl` (`1024px`).
   - **Precedence:** Active plugin WASM `thumbnail_provider` (matching extension/MIME, with `supports_system_files true` required for desktop `system` paths) runs first; otherwise Stratomicon docks into the host operating system backend without adding any Cargo dependency or `unsafe` code:
     - **Linux:** Parses standard freedesktop `.thumbnailer` descriptors (`$XDG_DATA_HOME/thumbnailers`, `/usr/share/thumbnailers`, `/usr/local/share/thumbnailers`) with primary-first freedesktop MIME alias fallback, performs verified read-only `$XDG_CACHE_HOME/thumbnails/` lookups when fresh, and executes matched thumbnailer commands safely (direct `argv`, zero shell interpolation, strict per-job timeout, sanitized PNG validation).
     - **Windows:** Runs a warm, single-threaded apartment (`STA`) hidden PowerShell worker process over framed newline JSON stdin/stdout invoking native Windows Shell `IShellItemImageFactory` (`SIIGBF_RESIZETOFIT | SIIGBF_THUMBNAILONLY`), eliminating per-file process startup latency while remaining `#![forbid(unsafe_code)]`.
     - **Android:** Ships a tracked Kotlin Tauri v2 plugin overlay (`platforms/android/ThumbnailPlugin.kt`, registered via `register_android_plugin`) using native Android `ImageDecoder` / `BitmapFactory`, `PdfRenderer`, and `MediaMetadataRetriever` to produce sanitized PNG thumbnails.
2. **Strict Error Policy During Development (No Silent Fallback):**
   - Cleanly unhandled file types return `status: "unsupported"` (HTTP `422` / `thumbnail_unsupported_type`) so UIs render a clean file-type icon without treating it as a crash.
   - Operational failures (`thumbnail_os_backend_unavailable` `503`, `thumbnail_os_backend_failed` `502`, `thumbnail_provider_failed` `502`, `thumbnail_timeout` `504`, `thumbnail_invalid_output` `502`, `thumbnail_too_large` `413`) MUST propagate strictly to callers with their typed error code (`X-Stratomicon-Error-Code` on `HEAD`/binary routes).
   - Callers (`app-gallery`, `app-images`, `context.thumbnails`) MUST NOT silently fall back to WebView `<canvas>` downscaling or raw source bytes when thumbnail generation fails.
3. **Preserved Native Animation for Safe Raster Formats:**
   - `stratomicon-library::thumbnail` detects multi-frame animation from bounded file headers (`GIF87a`/`GIF89a` with `>= 2` frames, `WebP` `ANIM`/`VP8X` animation flag, `APNG` `acTL` with `num_frames > 1`) and stamps `animated: true` on the thumbnail metadata.
   - When a caller opts in with `preserveAnimation: true` and `animated === true` (and file size is within bounded limits), `context.thumbnails` serves the validated native raster stream (`image/gif`, `image/webp`, `image/png`, `image/apng` only; NEVER `image/svg+xml` or active HTML/XHTML documents) so animated images stay animated in `app-gallery`, resting `.nom` `app-images::image` blocks (`size: "xl"`), and future `Files` views.
   - Full-resolution interactive viewing (`<stratomicon-image-viewer>` / `app-images:viewer`) loads direct source files without `<canvas>` downscaling.
4. **Tier B (Pure-Data Structured File Previews):**
   - `context.previews.inspect({ target })` and read-only MCP tool `get_file_preview` return a bounded `FilePreview` DTO (`archive`, `audio`, `binary`, `document`, `folder`, `image`, `pdf`, `text`, `video`) with `{ animated, coverRelativePath, excerptLines, fileName, height, kind, metadata, mimeType, sizeBytes, thumbnailSupported, title, width }` computed directly from entity/file metadata and bounded header reads without invoking external processes or WASM.
5. **Disposable Partitioned Disk Cache and `device_only` Config:**
   - Thumbnails cache exclusively under segregated `{vault,system}/` partitions keyed by length-prefixed `SHA-256("stratomicon-thumbnail-cache-v1", domain, canonical_target, size_bytes, mtime_ns, provider_id, provider_version, bucket)` with atomic sibling-temp renames, bounded worker concurrency (`2..=4`), single-flight deduplication, and `90%`-hysteresis LRU eviction.
   - Limits live in `device_only` `thumbnails` config (`max_cache_mb` `8..=2048` default `128`; `max_source_file_mb` `1..=512` default `50`), managed in `Settings -> File handling` alongside live cache statistics and `Clear thumbnail cache`.
6. **Defense-in-Depth Security Boundaries:**
   - Vault targets enforce `file:read`, `core.excluded_paths` (fail-closed `403 path_excluded`, zero existence oracle), and `vault_epoch` checks.
   - Desktop `system` targets are Tauri-IPC-only (excluded from HTTP and MCP), require declared and hash-pinned approved `system_fs:read`, reject symlinks/traversal/control chars, and mint bounded 512-entry LRU capability tokens served via `stratomicon-plugin://thumb/system/<token>` with WebView-only CORS, `Cache-Control: no-store`, and automatic revocation on plugin disable, permission revoke, or vault change.
   - All rendered thumbnail outputs are validated against PNG magic bytes, CRC32 checksums, `IHDR` dimensions (`<= 2048px`), and per-bucket byte caps (`<= 2 MiB` for `sm`/`md`/`lg`, `<= 4 MiB` for `xl`) before caching or serving.
   - Sandboxed external iframes (`connect-src 'none'`) receive thumbnails via `plugin-bridge/1` `thumbnails.request` RPC materialized as local `blob:` URLs revoked on disposal and `trimMemory()`.

## 3. Consequences

### Positive
- Zero new Cargo crates and zero `unsafe` code across the entire workspace.
- Broad native OS format coverage (images, PDFs, videos, office/3D/RAW formats installed on Linux/Windows/Android) plus deterministic WASM `thumbnail_provider` extensibility for custom formats.
- Removed ~1,000 lines of duplicated `<canvas>` downscaling code across `app-gallery` and `app-images`.
- Single, thoroughly documented `context.thumbnails` and `context.previews` interface shared by Core plugins, External sandboxed plugins, and future desktop `Files` plugins.
- Strict error propagation surfaces OS backend and provider issues immediately during development.

### Trade-offs
- Systems without installed OS thumbnailers (for example minimal Linux container environments without `.thumbnailer` descriptors) return explicit `thumbnail_os_backend_unavailable` errors for formats lacking an active WASM `thumbnail_provider`, rather than silently decoding in JS.
- Windows thumbnail rendering maintains one lightweight persistent background PowerShell STA process per running desktop instance (shut down cleanly on app exit).
