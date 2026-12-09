# Stratomicon Server HTTP API and MCP Specification (Working Draft)

**Version:** 0.2.0-draft
**Status:** Working Draft (extends [Server HTTP API and MCP 0.1.0](strat-server-mcp-spec-0.1.0.md))

This document specifies `stratomicon-server`, Stratomicon's local-first `axum` HTTP/SSE API and Model Context Protocol (MCP) JSON-RPC 2.0 server wrapping `stratomicon-core`'s `CoreApi`.

## 1. Host Modes and Capabilities

1. **HTTP API matching `frontend/transport.js`:** Exposes every `/api/*` endpoint used by `createHttpTransport` (runtime status, explicit memory trimming `POST /api/runtime/trim-memory`, active compiled schema `GET /api/schema`, `config.nom` read/write/raw save, capability-gated plugin config read/set/remove with optional Core-owned module scope, server status, vault lifecycle, entity-blind `.nom` entity CRUD/move (`POST /api/entities/list`, `GET /api/entities/{entity_id}`, `POST /api/entities/create`, `POST /api/entities/save`, `POST /api/entities/move`, `POST /api/entities/delete`, returning HTTP `400` / `schema_validation_failed` on structured Layer 2 `Matched`-entity errors), strict raw save (`POST /api/entities/save-raw`), faulty raw file save (`POST /api/entities/save-raw-file`), live Layer 1 + Layer 2 raw validation (`POST /api/entities/validate-raw`), folders (`POST /api/folders/create`, `POST /api/folders/rename`, `POST /api/folders/move`, `POST /api/folders/delete`), `SQLite` index rebuild, vault file dispatch including `nom_entity` and `invalid_nom` diagnostics, file copy/delete/move (`POST /api/files/copy`, `POST /api/files/delete`, `POST /api/files/move`), raw text editing, base64/raw binary previews (`GET /api/files/raw/{*path}` and `GET /api/plugins/{id}/assets/{*path}` supporting zero-read `304 Not Modified` weak `ETag` revalidation and single-range `Range: bytes=...` `206 Partial Content` / `416 Range Not Satisfiable` responses capped at `2 MiB` per chunk with `Accept-Ranges: bytes` and CORS `Range` / `Content-Range` headers), capability-gated plugin file/folder/sync routes (`POST /api/plugins/files/copy`, `POST /api/plugins/files/delete`, `POST /api/plugins/files/move`, `POST /api/plugins/files/read-base64`, `POST /api/plugins/files/save-raw-text`, `POST /api/plugins/folders/delete`, `POST /api/plugins/folders/move`, `POST /api/plugins/folders/rename`, `POST /api/plugins/sync-rules`), plugin listing, plugin assets, WASM command invocation, plugin/WASM/host-permission trust toggles (`POST /api/plugins/host-permissions`), and diagnostic logs), `GET /api/events` SSE push replay (see [`docs/specs/strat-core-state-events-spec-0.2.0-draft.md`](strat-core-state-events-spec-0.2.0-draft.md)), and `GET /health`. Off-lock operations racing a concurrent vault switch fail with HTTP `409 Conflict` (`stale_vault_epoch`). Desktop `context.systemFs` OS filesystem and process launch operations are intentionally NOT exposed over HTTP (desktop Tauri IPC only; HTTP returns all-false capabilities for browser-safe Vault fallback).
2. **Embedded desktop mode and standalone mode:**
   - **Embedded (`ServerHostMode::Embedded`):** On Linux and Windows, `stratomicon-app` starts and stops `stratomicon-server` in-process sharing the live `Arc<Mutex<CoreApi>>` via `ServerState::from_shared_core` and `spawn_http_server` (controlled manually or automatically via `server.auto_start` in `config.nom`). Remote vault lifecycle operations (open, close, switch, create, move, rename, and `set_vault_path`) are locked by default (`409 Conflict` / `vault_switch_locked_by_app`) unless `server.allow_remote_vault_switch` is `true` in `config.nom`. Embedded server support is excluded on Android mobile (`cfg(not(target_os = "android"))`).
   - **Standalone (`ServerHostMode::Standalone`):** Runs as a headless CLI binary honoring `--config <PATH>` / `STRATOMICON_CONFIG_PATH` or falling back to `<vault>/.stratomicon/config.nom`. Remote active-vault switching is permitted.
3. **Optional local browser debugging:** Pass `--frontend-dir frontend` (or `STRATOMICON_FRONTEND_DIR`) to serve the vanilla frontend from the same local origin (`frontend/app.js` detects HTTP origin automatically when Tauri IPC is absent).

## 2. MCP JSON-RPC 2.0 Interface

`stratomicon-server` supports MCP protocol versions `2025-03-26` and `2024-11-05` across two transports:

- **Streamable HTTP:** `POST /mcp` (JSON-RPC requests, bounded batches, `202 Accepted` for notifications, `Mcp-Session-Id` session management), `DELETE /mcp` (session teardown), and `GET /mcp` (`405 Method Not Allowed`). Respects `server.mcp_enabled` in `config.nom`.
- **Stdio transport:** Run with `--stdio` (or `--transport stdio`) for newline-delimited JSON-RPC 2.0 over `stdin`/`stdout` with strict per-message byte bounds (`4 MiB`) and stderr-only diagnostics.

### MCP Surface

- **Tools (`22`):** `create_entity`, `create_folder`, `delete_entity`, `get_active_schema`, `get_config`, `get_entity`, `get_runtime_status`, `get_sync_rules_for`, `invoke_plugin_command`, `list_entities`, `list_folders`, `list_plugins`, `list_vault_files`, `move_entity`, `move_vault_file`, `open_vault`, `open_vault_file`, `rebuild_index`, `rename_folder`, `save_entity`, `save_raw_nom`, `save_raw_text_file`.
- **Resources and templates:**
  - `stratomicon://config`
  - `stratomicon://schema`
  - `stratomicon://runtime/status`
  - `stratomicon://plugins`
  - `stratomicon://entities/{entity_id}`
  - `stratomicon://entities/{entity_id}/detail`
  - `stratomicon://files/{relative_path}`
- **Prompts:** `summarize_entity`, `draft_nom_entity`.

## 3. Security Controls

- **Loopback default:** Binds to `127.0.0.1:3847` by default. Public internet hosting is out of scope.
- **Origin allowlisting:** Enforces strict loopback `Origin` allowlisting (`localhost`, `127.0.0.1`, `[::1]`) against DNS rebinding and cross-origin abuse.
- **Optional Bearer authentication:** Supports `Authorization: Bearer <token>` via `--auth-token` or `STRATOMICON_API_TOKEN` (up to `512` bytes), verified in constant time and redacted from `Debug` output and logs.
- **Privileged MCP exclusions:** Excludes plugin enablement, external plugin policy mutations, WASM trust mutations (`set_global_wasm_enabled`, `set_plugin_wasm_approval`), desktop host-permission approvals (`set_plugin_host_permissions`), all `system_fs:*` and `os:launch` host filesystem/process operations, `config.nom` write mutations, file-handling overrides, desktop explorer reveal (`reveal_file_in_explorer`), and plugin-attributed file/folder/sync routes (`plugin_copy_vault_file`, `plugin_delete_vault_file`, `plugin_delete_folder`, `plugin_move_folder`, `plugin_move_vault_file`, `plugin_read_vault_file_base64`, `plugin_save_raw_text_file`, `plugin_rename_folder`, `plugin_get_sync_rules_for`) from the MCP tool surface.
- **Path containment and protocol CORS:** Rejects path traversal, hidden dot-segments, backslashes, colons, malformed percent-encoding, C0/C1/BiDi control characters, and null bytes on all file and asset routes. In `stratomicon-app`, the `stratomicon-plugin://` asset protocol validates plugin identifiers, strips wildcard CORS, and allows only validated Tauri WebView origins (`tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`) with `Vary: Origin`.

## 4. Running `stratomicon-server`

### HTTP API and Streamable HTTP MCP (with optional browser debug UI)

```bash
cargo run -p stratomicon-server -- \
    --bind 127.0.0.1:3847 \
    --vault /tmp/stratomicon-dev-vault \
    --frontend-dir frontend
```

- Browser debug UI: `http://127.0.0.1:3847/`
- REST API base: `http://127.0.0.1:3847/api/...`
- SSE event stream: `http://127.0.0.1:3847/api/events`
- Streamable HTTP MCP endpoint: `http://127.0.0.1:3847/mcp`

### MCP over stdio (for local AI clients)

```bash
cargo run -p stratomicon-server -- \
    --stdio \
    --vault /tmp/stratomicon-dev-vault
```

## 5. CLI Flags and Environment Variables

Precedence: CLI flags > Environment variables > `config.nom` > Built-in defaults (see [`docs/specs/strat-config-spec-0.8.0.md`](strat-config-spec-0.8.0.md)).

- `--bind <ADDR>` / `STRATOMICON_SERVER_BIND`: HTTP bind socket address (default `127.0.0.1:3847`).
- `--transport <http|stdio>` (`--stdio`) / `STRATOMICON_SERVER_TRANSPORT`: Transport mode (`http` or `stdio`, default `http`).
- `--config <PATH>` / `STRATOMICON_CONFIG_PATH`: Explicit `config.nom` file path.
- `--vault <PATH>` / `STRATOMICON_VAULT_PATH`: Optional initial vault directory path.
- `--core-plugins-dir <PATH>` / `STRATOMICON_CORE_PLUGINS_DIR`: Optional bundled Core plugins directory.
- `--frontend-dir <PATH>` / `STRATOMICON_FRONTEND_DIR`: Optional static frontend directory for local browser debugging.
- `--auth-token <TOKEN>` / `STRATOMICON_API_TOKEN`: Optional Bearer token protecting `/api/*` and `/mcp`.
- `--no-seed` / `STRATOMICON_SEED_VAULT`: Starter `.nom` vault seeding (`true` or `false`, default `true`).
- `STRATOMICON_DISABLE_APP_PLUGINS`: Set `1`/`true`/`yes`/`on` to exclude bundled `app-*` Core UI plugins for bare skeleton mode.
- `STRATOMICON_LOG`: Set `debug` for verbose stderr diagnostics.
