# Core Plugin, UI Minimalism, Media Streaming, Diagnostic Logging, and Test Speed Checklists

Authoritative SSOT for pervasive diagnostic logging, `STRAT-UI-017..019` minimalism, media streaming conventions, and Stratomicon test speed rules.

## 1. Pervasive Diagnostic Logging (`docs/specs/strat-logging-spec.md`)
- **Full-stack coverage:** Every new or edited Core service, HTTP/SSE/MCP route, App IPC/bootstrap path, Frontend transport/shell/plugin-host path, and Core plugin action MUST log failures, permission denials, degradations, and key milestones (`debug`/`info`/`warn`/`error`).
- **Zero allocs when disabled:** Gate Rust core/service logging behind lock-free `LogFilterGate`, `record_log_lazy`, or `CoreApi::log_event_lazy` so disabled levels allocate zero strings, maps, or errors.
- **Strict redaction:** Never log credentials, passwords, `Authorization`/Bearer tokens, capability tokens, unsanitized host OS paths, or raw private `.nom`/vault content.
- **Actionable JS error diagnostics:** Emit semantic, stage-aware `reason` tokens (such as `canvas_tainted_cross_origin` or string `TransportError.code`, never raw numeric `DOMException.code` like `18`), include safe metadata (`stage`, `urlScheme`, `crossOrigin`, URL/path-redacted `errorMessage`) plus the 3rd-argument summary `message` on `context.log.warn`/`error`, and pair with a specific Sentence case `shell.notify` cause instead of a generic failure toast.
- **Rate limits & retention:** Rate-limit noisy watcher/UI events; never recurse into logging when transport is down or inside `app-log`. Enforce `7`-day/`5`-file retention and immediate Clear/Disable deletion.
- **TDD spies:** Mirror tests spying on `LogStore` (Rust) or `context.log`/transport log sinks (JS) asserting expected level, subsystem, redacted fields, and zero records when disabled.

## 2. `STRAT-UI` Minimalism & `stratomicon-ui` Adoption (`STRAT-UI-017..019`)
- **Single-source kit:** Use `context.ui.components` (`25` builders: `createSearchInput`, `createKeyValueList`, `createChipList`, `createStatusPill`, `createConfigForm`, `createTabs`, `createVirtualList`, `createVirtualGrid`, etc.) in Host Views (`frontend/views/`) and plugins.
- **Toolbar density & hierarchy:** Use `28px` single-row toolbars vs `34px` form controls, max `1` primary CTA per surface, put destructive actions in `More` overflow or two-step confirm, and avoid duplicating `WindowShell.setHeaderActions` in body toolbars.
- **Focus & drawers:** Keep persistent incremental drawer `<input>` handles (never `replaceChildren` over focused inputs), satisfy overlay/combobox/disclosure/Forced-Colors a11y, and enforce `:focus-visible`.
- **Render perf & tile lifecycle:** Forbid `backdrop-filter` and layout-property CSS transitions (paint/composite only), set `contain: layout paint` on scroll containers, rAF-coalesce `ResizeObserver`, and wire `observeTileVisibility` + `trimMemory()`.

## 3. Media Plugin & Streaming Conventions (`app-media`, `app-gallery`, `stratomicon-core`)
- **Verified streaming:** Serve vault media via `ResolvedVaultFileHandle::open_verified_file()` (pre/post-open containment), RFC 9110 `Last-Modified`, `If-Range` (`>= 1s` mtime guard), and `FileChunkStream` (`UnexpectedEof` on truncation).
- **Large imports (`> 32 MiB`):** Route desktop imports above `32 MiB` via `CoreApi::plugin_import_regular_file_for_epoch` + `inspect_system_path_in_vault` instead of buffering via JS/IPC.
- **Lazy video blocks (`app-media::video`):** Render click-to-play facades (zero eager `<video>`), honor `observeTileVisibility` (`onHide`/`onTrim`/`onRestore`), coordinate single active playback per document, and support `poster`/`start`/`end`.
- **Grants, captions & snapshots:** Revoke `/system-file/<token>` grants on navigation and `dispose()`, reset/restore WebVTT `<track>` state across switches/trims, and capture path + `vaultEpoch` before async canvas snapshots.
- **Tauri cross-origin canvas export:** Tauri WebViews (`tauri://localhost` on Linux WebKitGTK; `http(s)://tauri.localhost` on Windows/Android) are cross-origin to `stratomicon-plugin://` (`/vault/*`, `/system-file/*`), unlike same-origin HTTP E2E (`127.0.0.1`). Set `image.crossOrigin = "anonymous"` before assigning `image.src` on any viewer `<img>` exported via `<canvas>` (`protocol.rs` already emits WebView-origin CORS headers). Do not add `crossOrigin` blindly to Linux `<video>` elements without verifying GStreamer playback because `linux_media_stream.rs` serves `GET`/`HEAD` only (no `OPTIONS` preflight).

## 4. Fast, High-Signal Stratomicon Testing
- **Rust speed:** Use `CoreApi::configure_core_plugins_dir_excluding` in doc-only sync/entity tests; replace multi-second sleeps with condition checks; build large fixtures once.
- **Frontend speed & safety:** Follow [javascript-standards](../../javascript-standards/SKILL.md) Sec 4 for `node:assert/strict`. Use `waitForCondition` (`mock_dom.mjs`), `t.mock.timers`, cached HTML/CSS reads, `settleSandboxMessages()`, and `setUpClass` Git templates in `tests/scripts/`.
- **Source-scan & E2E guards:** Never write literal `innerHTML` even in comments of `frontend/shell/` or `plugins/core/` (`transport.test.mjs` scans raw source). In `run-frontend-e2e.mjs`, assert `data-update-revision`/DOM counts (not `performance` entries capped at `250`).
- **Sandbox flakes:** Keep `LOCAL_QUIET_WINDOW_MS >= 3` in `sandbox_bridge.mjs` and assert multi-hop async RPCs via `waitForSandboxCondition(...)`.
