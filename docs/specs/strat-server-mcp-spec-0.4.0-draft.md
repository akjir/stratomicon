# Stratomicon Server HTTP API and MCP Specification (Working Draft)

**Version:** 0.4.0-draft
**Status:** Working Draft (additive extension over finalized [STRAT-SERVER-MCP 0.3.0](strat-server-mcp-spec-0.3.0.md))

This working draft extends finalized [`STRAT-SERVER-MCP 0.3.0`](strat-server-mcp-spec-0.3.0.md) with server-enforced vault path exclusion rules (`core.excluded_paths`) and the embedded desktop HTTP configuration lock protecting those exclusion rules from remote HTTP modification. Every transport, framing, OCC, pagination, query, resource, prompt, and security rule from `STRAT-SERVER-MCP 0.3.0` remains normative and unchanged unless explicitly extended below.

## 1. Server-Enforced Vault Path Exclusions (`core.excluded_paths`)

When the open vault resolves non-empty `core.excluded_paths` patterns (defined in [`STRAT-CONFIG 0.10.0-draft`](strat-config-spec-0.10.0-draft.md)), `stratomicon-core` and `stratomicon-server` enforce those exclusions uniformly across every HTTP REST route, SSE event stream, and MCP `2026-07-28` surface without relying on prompt discipline:

1. **Zero Discovery Leakage:**
   - Vault file listings (`GET /api/files`, `POST /api/files/page`, MCP `list_vault_files`), folder listings (`GET /api/folders`, MCP `list_folders`), entity listings and search (`POST /api/entities/list`, `POST /api/entities/page`, `POST /api/query`, MCP `list_entities`, MCP `query_vault`), MCP `resources/list`, local version history listings (`POST /api/history/list`, MCP `list_document_history`), and sync conflict listings/status (`GET /api/sync/conflicts`, `GET /api/sync/status`, MCP `list_sync_conflicts`, MCP `get_sync_status`) MUST omit every excluded file, folder, entity, snapshot, baseline entry, and sync conflict.
   - Aggregate counts (`totalCount`, `totalBytes`, `unresolvedConflicts`, `trackedFiles`) MUST be computed strictly over non-excluded visible items.
2. **Fail-Closed Direct Access and Zero Existence Oracle:**
   - Any direct file, folder, entity, raw validation, binary preview, plugin command `relativePath`, or history operation targeting an excluded path MUST fail closed before probing disk existence so excluded missing paths return `path_excluded` (HTTP `403 Forbidden`, MCP `CallToolResult` `isError: true` with `structuredContent.code == "path_excluded"`) rather than `file_not_found`.
   - Direct `GET /api/files/raw/{*path}` requests matching an excluded path MUST return HTTP `403 Forbidden` with `{ "code": "path_excluded", "message": "Path is excluded by vault configuration." }`.
   - Folder renames, moves, and recursive deletions MUST fail with `path_excluded` (`403`) whenever the source folder, destination folder, or any descendant inside the source subtree matches an active exclusion rule, preventing folder-escape bypasses or accidental deletion of hidden private folders.
   - Direct entity lookup by ID (`GET /api/entities/{entity_id}`, MCP `get_entity`) for an excluded `.nom` file returns `entity_not_found` (`404` / MCP `isError: true`), because excluded `.nom` files are purged from the `SQLite` cache immediately upon exclusion change (`exclusion_fingerprint`).
   - Direct history snapshot lookup (`get_history_snapshot`) and sync conflict lookup (`get_sync_conflict`, `resolve_sync_conflict`) for an excluded path return `history_entry_not_found` (`404`) and `sync_conflict_not_found` (`404`) respectively without touching stored blobs.
3. **MCP `resources/read` and `prompts/get` Enforcement:**
   - `resources/read` on `stratomicon://files/{relative_path}` or `stratomicon://entities/{entity_id}` (and `/detail`) targeting an excluded file or entity MUST return JSON-RPC error `-32602` (`Invalid params`) with `error.data = { "uri": "<requested_uri>" }` (never `-32002`).
   - `prompts/get` (`summarize_entity` or `draft_nom_entity` with `reference_entity_id`) targeting an excluded entity MUST return JSON-RPC error `-32602`.
4. **Canonical Path Re-Checking and OS-Native Case Sensitivity:**
   - Matching uses OS-native case sensitivity (case-sensitive on Linux; case-insensitive on Windows and Android) and re-checks the canonical on-disk vault-relative path on every platform to block case-alias bypasses.

## 2. Embedded Desktop HTTP Config Lock (`vault_exclusions_locked_by_app`)

To prevent local HTTP clients from clearing or weakening vault exclusions configured in the desktop application while the embedded server is running:

1. In `ServerHostMode::Embedded`, `POST /api/config/set`, `POST /api/config/remove`, `POST /api/plugins/config/set`, and `POST /api/plugins/config/remove` MUST reject mutations targeting `scope = Module("core")`, `key = "excluded_paths"` with HTTP `409 Conflict` and structured error code `"vault_exclusions_locked_by_app"`.
2. In `ServerHostMode::Embedded`, `POST /api/config/save-raw` MUST reject raw `device` `config.nom` saves that alter `core.excluded_paths` relative to the persisted `device` tier with HTTP `409 Conflict` (`"vault_exclusions_locked_by_app"`), while still allowing unrelated raw `device` saves when `core.excluded_paths` is unchanged (even when the active vault holds per-vault `vault_local` exclusions).
3. In `ServerHostMode::Standalone` and over desktop Tauri IPC (`stratomicon-app`), configuring `core.excluded_paths` remains permitted.
4. MCP remains strictly read-only for all `config.nom` mutations (`STRAT-SERVER-MCP 0.3.0` Section 3).

## 3. Central Vault Thumbnails and Tier B File Previews

`stratomicon-server` exposes vault-scoped central thumbnail routes and read-only Tier B structured file previews while strictly excluding desktop `system_fs` thumbnails and previews (desktop Tauri IPC only):

1. **HTTP REST and Conditional Binary Routes:**
   - `GET /api/thumbnails/stats`: Returns `ThumbnailCacheStatsDto` (`maxCacheBytes`, `systemBytes`, `systemEntries`, `totalBytes`, `totalEntries`, `vaultBytes`, `vaultEntries`).
   - `POST /api/thumbnails/clear`: Clears both disposable thumbnail disk cache partitions (`vault/` and `system/`), returning `ThumbnailClearReportDto` (`removedBytes`, `removedEntries`).
   - `POST /api/thumbnails/vault`: Accepts `{ "relativePath": string, "size": "sm"|"md"|"lg"|"xl" }` and returns `ThumbnailResolutionDto` (`status: "ready"` with base64 PNG bytes and metadata, or `status: "unsupported"`).
   - `GET /api/thumbnails/vault/{bucket}/{*relative_path}` (also `HEAD`): Serves cached or freshly generated sanitized PNG bytes with strong quoted `ETag` / `If-None-Match` (`304 Not Modified`), `X-Content-Type-Options: nosniff`, `Cache-Control: no-cache`, and metadata headers (`X-Stratomicon-Thumbnail-Animated`, `X-Stratomicon-Thumbnail-Width`, `X-Stratomicon-Thumbnail-Height`, optional `X-Stratomicon-Thumbnail-Source-Width`/`Height`, `X-Stratomicon-Thumbnail-Provider`, `X-Stratomicon-Thumbnail-Cache-Hit`). Returns HTTP `422 Unprocessable Entity` (`thumbnail_unsupported_type`) when unsupported, `403` (`path_excluded`) for excluded paths before probing disk existence, `413` (`thumbnail_too_large`), `502` (`thumbnail_os_backend_failed`, `thumbnail_provider_failed`, `thumbnail_invalid_output`), `503` (`thumbnail_os_backend_unavailable`), or `504` (`thumbnail_timeout`).
   - `POST /api/plugins/thumbnails/vault`: Plugin-scoped variant enforcing manifest `file:read`.
   - `POST /api/previews/vault` and `POST /api/plugins/previews/vault`: Return pure-data Tier B `FilePreviewDto` (`animated`, `coverRelativePath`, `excerptLines`, `fileName`, `height`, `kind` in `"archive"|"audio"|"binary"|"document"|"folder"|"image"|"pdf"|"text"|"video"`, `metadata`, `mimeType`, `sizeBytes`, `thumbnailSupported`, `title`, `width`) without launching OS thumbnailers or WASM.
2. **Stateless MCP `2026-07-28` Read-Only Preview Tool (`get_file_preview`):**
   - Adds read-only MCP tool `get_file_preview` (`readOnlyHint: true`, `openWorldHint: false`, required `relativePath: string`; total MCP tools: `44`) returning structured `FilePreviewDto` (`structuredContent` + concise text summary).
   - Enforces `core.excluded_paths` fail-closed (`isError: true` with `code: "path_excluded"` before probing disk existence).
   - Visual thumbnail generation (`get_vault_thumbnail`), cache clearing (`clear_thumbnail_cache`), and all desktop `system_fs` thumbnail/preview commands (`plugin_get_system_thumbnail`, `plugin_inspect_system_file_preview`, `plugin_resolve_system_thumbnail_token`) remain strictly excluded from MCP.

## 4. Compatibility and Migration Notes from `0.3.0` to `0.4.0`

- **Backward compatible:** Vaults without `core.excluded_paths` behave identically to `0.3.0`, and all new thumbnail/preview routes and `get_file_preview` are purely additive.
- **New structured wire error codes (`docs/contracts/api-contract.json`):**
  - `path_excluded` (`core`, HTTP `403`, Tauri `stratomicon-plugin://` `403`, MCP `isError: true` / `-32602` on resources and prompts).
  - `vault_exclusions_locked_by_app` (`server`, HTTP `409`).
  - `invalid_thumbnail_bucket` (`core`, HTTP `400`).
  - `thumbnail_too_large` (`core`, HTTP `413`).
  - `preview_unavailable` and `thumbnail_unsupported_type` (`core`, HTTP `422`).
  - `thumbnail_invalid_output`, `thumbnail_os_backend_failed`, and `thumbnail_provider_failed` (`core`, HTTP `502`).
  - `thumbnail_os_backend_unavailable` (`core`, HTTP `503`).
  - `thumbnail_timeout` (`core`, HTTP `504`).
- Clients interacting with vaults that define `core.excluded_paths` should handle `403` / `path_excluded` without assuming the target file was deleted, embedded HTTP clients should treat `409` / `vault_exclusions_locked_by_app` as a desktop-managed setting matching `vault_switch_locked_by_app`, and thumbnail consumers must distinguish clean `422` (`thumbnail_unsupported_type`) from operational `502`/`503`/`504` failures without silently falling back to raw bytes.
