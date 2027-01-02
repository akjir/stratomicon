# Stratomicon Server HTTP API and MCP Specification

**Version:** 0.23.0
**Status:** Active (HTTP/SSE REST API and stateless MCP `2026-07-28`)

Defines `stratomicon-server`, Stratomicon's local-first `axum` HTTP/SSE REST API and stateless Model Context Protocol (MCP) `2026-07-28` JSON-RPC 2.0 server wrapping `CoreApi` via `CoreBridge`.

## Quick Reference

| Aspect | Value |
| :--- | :--- |
| Protocols | Local loopback HTTP/SSE (`/api/*`, `/api/events`, `/health`) + stateless MCP `2026-07-28` (`POST /mcp`, `--stdio`) |
| Primary crate | `crates/stratomicon-server/` (Rank 3; depends on `stratomicon-core`, `stratomicon-protocol`, `axum`) |
| API contract SSOT | [`docs/contracts/api-contract.json`](../contracts/api-contract.json) & generated [`docs/contracts/api-overview.md`](../contracts/api-overview.md) |
| Surface counts | `144` HTTP RPC routes, `6` auxiliary endpoints, `47` MCP tools (strict opt-in), `4` static + `<= 200` entity resources, `3` URI templates, `2` prompts |
| Host modes | `Standalone` (CLI headless) and `Embedded` (desktop Linux/Windows in-process; excluded on Android) |
| Concurrency & bounds | `"sha256:<64-hex>"` OCC (`expectedRevision`), `MAX_MCP_MESSAGE_BYTES = 4 MiB`, `30s` body timeout, `2 MiB` byte-range chunk cap |
| Companion docs | [Core State & Events](strat-core-state-events-spec.md), [STRAT-CONFIG](strat-config-spec.md), [Diagnostic Logging](strat-logging-spec.md), [API Overview](../contracts/api-overview.md) |

## 1. Host Modes, HTTP Surface, and Core Guarantees

### 1.1 Host Modes and Transport Boundaries

- **HTTP API parity (`frontend/transport/index.js`):** Exposes all `http.enabled` RPC routes (including `POST /api/vault/open` and `POST /api/sync/webdav/test` matching Tauri IPC semantics, where `POST /api/sync/webdav/test` accepts empty/omitted, direct `{}`, or wrapped JSON request bodies) and auxiliary endpoints (`GET /health`, `GET /api/events`, `POST /mcp`, conditional `304`/`206` raw file, plugin asset, and vault thumbnail routes) documented in [`docs/contracts/api-overview.md`](../contracts/api-overview.md).
- **Async bounded binary streaming & active-document hardening (`http/binary.rs`):** Raw vault file and plugin asset streaming uses async bounded `FileChunkStream` (`tokio::sync::mpsc` channel over Tokio async file I/O under a stream semaphore) so stalled HTTP consumers never pin Tokio blocking threads and mid-stream truncations fail closed with `UnexpectedEof`. Active documents receive `Content-Security-Policy: sandbox; default-src 'none'` (`ACTIVE_DOCUMENT_SANDBOX_CSP`), and untrusted non-SVG HTML/XHTML/XML vault files additionally carry `Content-Disposition: attachment` (keeping `image/svg+xml` inline so sandboxed `<img>` previews continue working).
- **Zero-alloc `Trace` timing spans:** HTTP middleware (`server.http.request`) and MCP dispatchers (`mcp.request` across both Streamable HTTP `/mcp` and `--stdio`) wrap requests in `PerfTraceSpan` (zero allocations and zero clock syscalls unless `LogLevel::Trace` is enabled), emitting `duration_us` and `duration_ms` fields ([Diagnostic Logging](strat-logging-spec.md)).
- **Epoch safety:** Off-lock HTTP operations racing a vault switch fail deterministically with HTTP `409 Conflict` (`stale_vault_epoch`).
- **Tauri-only exclusions (never exposed over HTTP):** Desktop `context.systemFs` OS filesystem/device/process operations (HTTP reports all-false capabilities) and per-plugin OS secret storage (`plugin_*_secret*`, returning `transport_unavailable`).
- **Embedded desktop mode (`ServerHostMode::Embedded`):** Runs in-process on Linux and Windows sharing live `CoreBridge` and lock telemetry (`ServerState::from_shared_bridge`, manual or `global:server.auto_start`; excluded on Android). Remote vault switches, exclusions, and plugin policies are locked by default (Section 1.6).
- **Standalone mode (`ServerHostMode::Standalone`):** Headless CLI honoring `--config` / `STRATOMICON_CONFIG_PATH` (`device` `settings.json`) and security-filtered `<vault>/.stratomicon/settings.nom` (+ `settings/plugins/<plugin_id>.nom`). Remote active-vault switching is permitted.
- **Optional local browser debugging:** `--frontend-dir frontend` (`STRATOMICON_FRONTEND_DIR`) serves the vanilla frontend from the same loopback origin (`frontend/app.js` detects HTTP origin automatically when Tauri IPC is absent).

### 1.2 Optimistic Concurrency Control (`revision` and `expectedRevision`)

Canonical revisions use `"sha256:<64-lowercase-hex>"` (`71` ASCII bytes) over exact on-disk file bytes across HTTP, Tauri IPC, and MCP:

- **Responses returning `revision`:** `EntityDetailDto`, `OpenedVaultFileDto` (`nom_entity.detail`, `invalid_nom`, `raw_text`), `VaultBinaryFileDto`, `RawNomSaveResultDto`, `RawTextFileDetailDto`, and `EntityMutationResultDto`.
- **Precondition rules:**
  - **Required (`string`):** Content-overwriting writes (`save_entity`, 7 block/field patch ops, `save_raw_nom`, `save_raw_nom_file`, `save_raw_text_file`, `plugin_save_raw_text_file`) require `expectedRevision` (missing/malformed -> HTTP `400` / `invalid_revision`).
  - **Optional (`string | null`):** Single-file/entity moves & deletes (`move_entity`, `delete_entity`, `move_vault_file`, `delete_vault_file`, `plugin_{move,delete}_vault_file`) enforce `expectedRevision` strictly when supplied.
  - **Create/copy/folder:** Enforce `MustNotExist` (`409` / `target_path_exists` or `folder_already_exists`).
- **Conflict envelope (`409 Conflict`):** Non-conflict envelopes omit `expectedRevision` and `currentRevision`; external deletions serialize `"currentRevision": null`:

```json
{
  "code": "revision_conflict",
  "message": "Target file changed on disk since the requested revision.",
  "expectedRevision": "sha256:0123456789abcdef...",
  "currentRevision": "sha256:fedcba9876543210..."
}
```

### 1.3 Stage 3 Commit-Point Semantics and Index Consistency Health

Atomic disk persistence (Stage 3 in `MutationCoordinator`) is the commit point; disposable `SQLite` health (`"current" | "dirty" | "rebuilding" | "degraded"`) is surfaced across all transports:

- **Health & repair routes:** `GET /health` (`indexStatus` or `null` when closed), `GET /api/index/health` (`IndexHealthSnapshotDto`, `409` `vault_not_open` when closed), `POST /api/index/repair` (`{ forceRebuild?: boolean }` -> `IndexRepairReportDto`), `VaultSnapshotDto.indexHealth`, and `RuntimeStatusDto.indexHealth`.
- **Committed-but-dirty writes:** When Stage 3 commits and Stage 4 (`SQLite`) fails, HTTP write routes MUST return `200 OK` carrying committed `revision` and `indexStatus: "dirty"` (or `"degraded"`) plus normal Stage 5 events and SSE `index_health_changed` (never a misleading `500` abort).
- **Degraded queries:** In `"degraded"` (or `"rebuilding"` for `POST /api/query` / MCP `query_vault`), index queries fail with HTTP `503` (`index_degraded`; MCP `isError: true` on tools or `-32603` on resources/prompts), while direct `.nom` reads/raw saves stay available.

### 1.4 Pagination, Generic `VaultQuery`, and Lock Telemetry

- **Paginated entities (`POST /api/entities/page`):** `limit <= 200`, `offset`, `"offset:<N>"` cursor -> `EntityPageDto` (`400` `invalid_identifier` on bad cursor). `POST /api/entities/list` stays backward-compatible.
- **Paginated files (`POST /api/files/page`):** `folderPrefix`, `recursive`, `limit <= 1_000`, `offset`, `cursor` -> `VaultFilePageDto`. `GET /api/files` stays backward-compatible.
- **Declarative `POST /api/query`:** Accepts `{ "query": VaultQueryDto }` or flattened `VaultQueryDto` (`entities` or `blocks`) over WAL `IndexReadPool` (100% parameterized, zero raw SQL; `400` `invalid_query`, `503` `index_degraded`).
- **`VaultQuery` bounds:** `limit 1..=200` (default `50`), `offset <= 250_000`, depth `<= 8`, predicates `<= 64`, total filter AST nodes `<= MAX_QUERY_FILTER_NODES` (`128`), `in <= 64`, sort `<= 4`, select `<= 64`, values `<= 1_024` B, params `<= 512`.
- **Lock telemetry:** `GET /api/diagnostics/lock-telemetry` and `POST /api/diagnostics/lock-telemetry/reset` return bounded `CoreBridge` wait/hold latency stats (excluded from MCP).
- **API contract opt-in:** [`docs/contracts/api-contract.json`](../contracts/api-contract.json) ([`api-overview.md`](../contracts/api-overview.md)) is the SSOT. HTTP routes and MCP tools MUST NOT auto-expose from `CoreApi`.
- **Parity gates:** `scripts/check-rules.py` and contract tests enforce parity across `CoreBridge`, Tauri, HTTP, MCP, `frontend/transport/`, and `runtime_transport.d.ts`.

### 1.5 Server-Enforced Vault Path Exclusions (`core.excluded_paths`)

When `core.excluded_paths` ([STRAT-CONFIG](strat-config-spec.md)) is active, `stratomicon-core` and `stratomicon-server` enforce exclusions server-side with OS-native case sensitivity and canonical on-disk path re-checks:

- **Zero discovery leakage:** File, folder, entity, query, history, sync conflict/status listings, MCP `resources/list`, and aggregate counts (`totalCount`, `totalBytes`, `unresolvedConflicts`, `trackedFiles`) omit all excluded items.
- **Fail-closed direct access (no existence oracle):** Direct file/folder/raw/binary/thumbnail/preview/plugin/history routes check exclusions BEFORE probing disk so missing excluded paths return `403` (`path_excluded`; MCP `isError: true`) instead of `file_not_found`.
- **Subtree protection:** Folder rename, move, and recursive delete fail with `path_excluded` (`403`) if source, destination, or any descendant matches an exclusion rule.
- **ID & store lookups:** Excluded entity IDs return `entity_not_found` (`404`, purged via `exclusion_fingerprint`); excluded history/conflict lookups return `history_entry_not_found` / `sync_conflict_not_found` (`404`).
- **MCP resources & prompts:** `resources/read` on excluded URIs and `prompts/get` referencing excluded entities return `-32602` (`Invalid params`, with `data.uri` on `resources/read`).

### 1.6 Embedded Desktop HTTP Locks (`409 Conflict`)

In `ServerHostMode::Embedded`, local HTTP routes that could disrupt or elevate privileges over the active desktop app fail closed with HTTP `409 Conflict`:

| Lock Wire Code | Blocked Embedded HTTP Routes / Targets | Standalone / Desktop IPC |
| :--- | :--- | :--- |
| `vault_switch_locked_by_app` | Vault lifecycle (`open`, `close`, `vault-path`, `create`, `move`, `rename`, MCP `open_vault`) when `global:server.allow_remote_vault_switch` is `false`; plus HTTP settings writes targeting `global:server.allow_remote_vault_switch` or `reset-scope(server)`. | Permitted (desktop toggles opt-in via local Settings) |
| `vault_exclusions_locked_by_app` | HTTP settings writes (`/api/settings/{set,set-batch,remove,reset-scope}`, `/api/plugins/settings/{set,set-batch,remove}`) targeting `global:core.excluded_paths` or `reset-scope(core)`. | Permitted |
| `plugin_policy_locked_by_app` | HTTP plugin trust/policy routes: `POST /api/plugins/external-allowed`, `POST /api/plugins/wasm-enabled`, `POST /api/plugins/host-permissions`, `POST /api/plugins/wasm-approval`. | Permitted |

MCP remains strictly read-only for all Settings Store and plugin policy mutations (Section 3).

### 1.7 Central Vault Thumbnails and Tier B File Previews

Desktop `system_fs` thumbnails and previews remain Tauri-only. HTTP exposes vault thumbnails and Tier B pure-data previews (exact route list in [`api-overview.md`](../contracts/api-overview.md)):

- **Conditional PNG route (`GET`/`HEAD /api/thumbnails/vault/{bucket}/{*relative_path}`):** Serves sanitized PNG bytes with strong `ETag` / `If-None-Match` (`304`), `X-Content-Type-Options: nosniff`, `Cache-Control: no-cache`, and `X-Stratomicon-Thumbnail-*` headers (`Animated`, `Width`, `Height`, `Source-Width`/`Height`, `Provider`, `Cache-Hit`).
- **Thumbnail status codes:** `403` (`path_excluded`), `413` (`thumbnail_too_large`), `422` (`thumbnail_unsupported_type`), `502` (`thumbnail_{os_backend_failed,provider_failed,invalid_output}`), `503` (`thumbnail_os_backend_unavailable`), `504` (`thumbnail_timeout`).
- **Tier B previews (`POST /api/{,plugins/}previews/vault` & MCP `get_file_preview`):** Returns pure-data `FilePreviewDto` (`kind`: `archive|audio|binary|document|folder|image|pdf|text|video`, metadata, excerpts) without OS thumbnailers or WASM; enforces `path_excluded`. Visual thumbnails and cache clear stay excluded from MCP.

## 2. MCP `2026-07-28` JSON-RPC 2.0 Interface

### 2.1 Protocol Version and Stateless Core

Implements [MCP Specification `2026-07-28`](https://modelcontextprotocol.io/specification/2026-07-28) ([`schema.ts`](https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/refs/heads/main/schema/2026-07-28/schema.ts)) in **modern-only, stateless** mode across Streamable HTTP and `stdio`:

- **Single version:** `"2026-07-28"` (`LATEST_PROTOCOL_VERSION`); legacy revisions (`2025-11-25`, `2025-03-26`, `2024-11-05`) are rejected.
- **Stateless requests:** Every request MUST self-declare protocol version and client capabilities in `params._meta`; server never infers state from earlier requests.
- **Removed legacy features:** `Mcp-Session-Id`, `DELETE /mcp`, `initialize` / `notifications/initialized`, `ping`, JSON-RPC batch arrays, `/mcp` `Last-Event-ID`, and error code `-32002` (replaced by `-32602`).

### 2.2 JSON-RPC 2.0 Framing, `_meta`, and Result Envelopes

- **Message framing:** Single UTF-8 JSON-RPC 2.0 object (`"jsonrpc": "2.0"`), capped at `MAX_MCP_MESSAGE_BYTES = 4 MiB` on HTTP and `stdio`. Batch arrays, client response objects, and hybrid objects (`method` + `result`/`error`) fail with `-32600`.
- **`RequestId`:** `string` or exact integer (`i64`/`u64`); `null`, floats (`1.0`), booleans, arrays, and objects fail with `-32600`. Notifications omit `id`, take omitted or object `params`, and return no JSON-RPC body. `JSONRPCErrorResponse` echoes valid `id` and omits `"id"` (never `null`) when absent/invalid.
- **`params._meta`:** Required JSON object (`<= MAX_MCP_META_ENTRIES = 64` keys, each `<= MAX_MCP_META_KEY_BYTES = 256` B matching optional reverse-DNS `[a-z]([a-z0-9-]*[a-z0-9])?` labels + `/` + `[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?`; else `-32602`, HTTP `400`):

| `_meta` Key | Type | Req. | Server Behavior |
| :--- | :--- | :--- | :--- |
| `io.modelcontextprotocol/protocolVersion` | `string` | Yes | Must equal `"2026-07-28"`. Missing/non-string -> `-32602`; other string -> `-32022`. |
| `io.modelcontextprotocol/clientCapabilities` | `object` | Yes | Must be JSON object (`{}` ok); else `-32602`. Never inferred across calls. |
| `io.modelcontextprotocol/clientInfo` | `object` | No | When present, requires string `name` & `version` (else `-32602`); diagnostics only. |
| `progressToken` | `string \| number` | No | Validated type (else `-32602`); synchronous baseline emits no progress notifications. |
| `io.modelcontextprotocol/logLevel` | `string` | No | Ignored (deprecated; no `notifications/message`). |
| `traceparent`, `tracestate`, `baggage` | `string` | No | W3C Trace Context and other valid `_meta` keys accepted and ignored. |

- **Result envelope:** Every successful `result` MUST include `"resultType": "complete"` and SHOULD include `_meta["io.modelcontextprotocol/serverInfo"]`: `{ "name": "stratomicon-server", "title": "Stratomicon Server", "version": "<crate_version>" }`.

### 2.3 Transports

#### Streamable HTTP (`POST /mcp`)

- **Methods & gating:** Accepts `POST` (+ `OPTIONS` CORS preflight). When `global:server.mcp_enabled` (`McpEnabledGate`) is `false`, non-`OPTIONS` returns `404` (`not_found`). When `true`, methods other than `POST`/`OPTIONS` return `405 Method Not Allowed` with `Allow: POST`. Incoming `Mcp-Session-Id` and `Last-Event-ID` on `/mcp` are ignored.
- **Content negotiation:** Requires single `Content-Type: application/json` (optional `charset=utf-8`; else `415` `unsupported_media_type`) and RFC 9110 `Accept` permitting `application/json` with `q > 0` (else `406` `not_acceptable`).
- **Transport envelopes:** Rejections (`401`/`403`/`404`/`406`/`408`/`413`/`415`/`421`) return `{ "code", "message" }`. Accepted JSON-RPC notifications return `202 Accepted` with empty body.
- **Required metadata headers** (case-insensitive names, case-sensitive trimmed values `<= MAX_MCP_HEADER_VALUE_BYTES = 8_192`, RFC 9110 field chars `0x21..0x7E`, `0x20`, `0x09`; no duplicates):

| Header | Body Source | Required For |
| :--- | :--- | :--- |
| `MCP-Protocol-Version` | `params._meta["io.modelcontextprotocol/protocolVersion"]` | All JSON-RPC requests |
| `Mcp-Method` | `method` | All JSON-RPC requests |
| `Mcp-Name` | `params.name` (`tools/call`, `prompts/get`) or `params.uri` (`resources/read`) | `tools/call`, `resources/read`, `prompts/get` |

- **`Mcp-Name` Base64 sentinel decoding:** Exclusively on `Mcp-Name`, values starting with exact lowercase `=?base64?` MUST end with `?=` (len `>= 11`), hold strict RFC 4648 Standard Base64 (`A-Za-z0-9+/`, len `% 4 == 0`, canonical zero pad bits, `=?base64??=` -> `""`), and decode to valid UTF-8.
- **Header errors:** Missing, duplicate, oversized, invalid, or body-mismatching headers fail with HTTP `400` and `-32020` (`HeaderMismatch`, `data: { "header": "<Name>" }`). `Mcp-Param-*` headers are ignored unless oversized or syntactically invalid (`-32020`).

#### Stdio (`--stdio` / `--transport stdio`)

- Always serves MCP over `stdin`/`stdout` (`global:server.mcp_enabled` gates HTTP `/mcp` only). Newline-delimited JSON-RPC (`<= 4 MiB`/line); blank lines ignored; oversized lines emit `-32600` (no `id`) and continue. Diagnostics go strictly to `stderr`.
- Metadata travels strictly in `params._meta`. `notifications/cancelled` is accepted silently. Dual-era probes via `server/discover` receive `DiscoverResult` (or `-32022`). Exits cleanly on `stdin` EOF or `stdout` `BrokenPipe`.

### 2.4 Deterministic Request Validation Order

Every incoming MCP message runs these 10 ordered gates before touching `CoreApi`:

1. **Transport & security:** Loopback `Host` (`421` `forbidden_host`), `Origin` (`403` `forbidden_origin`), optional Bearer (`401`), `mcp_enabled` (`404`), `Content-Type` (`415`), `Accept` (`406`), `MAX_MCP_MESSAGE_BYTES` (`413` HTTP / `-32600` `stdio`).
2. **UTF-8 & JSON parse:** Failure -> `-32700` (omit `id`; HTTP `400`).
3. **JSON-RPC 2.0 envelope:** Bad object/batch/`jsonrpc`/`method`/hybrid/`id` -> `-32600` (HTTP `400`). Valid notification: non-object `params` -> `-32600`; invalid/conflicting HTTP MCP headers -> `-32020`; else accept (`202` HTTP / silent `stdio`).
4. **HTTP header syntax & `Mcp-Method` match (HTTP only):** Unique valid `MCP-Protocol-Version`, `Mcp-Method` == body `method`, valid `Mcp-Param-*`, valid `Mcp-Name` (required for `tools/call`, `resources/read`, `prompts/get`) -> else `-32020` (HTTP `400`).
5. **Required `params._meta`:** Valid object `params`, valid `_meta` (`<= 64` entries, valid keys `<= 256` B), string `protocolVersion`, object `clientCapabilities`, valid optional `clientInfo` & `progressToken` -> else `-32602` (HTTP `400`).
6. **HTTP `MCP-Protocol-Version` body match (HTTP only):** Must equal `_meta` version -> else `-32020` (HTTP `400`).
7. **Protocol version:** Must equal `"2026-07-28"` -> else `-32022` with `data: { "supported": ["2026-07-28"], "requested": "<v>" }` (HTTP `400`).
8. **Method dispatch:** Unknown/unimplemented (`initialize`, `ping`, `subscriptions/listen`, `completion/complete`, `logging/setLevel`, `resources/{subscribe,unsubscribe}`) -> `-32601` (HTTP `404`).
9. **Method params & HTTP `Mcp-Name` match:**
   - Validate `params.name`/`params.uri` (`-32602`, HTTP `200`), then on HTTP verify decoded `Mcp-Name` == body `name`/`uri` BEFORE argument checks (`-32020`, HTTP `400`).
   - Validate `arguments` (object; string-valued map on `prompts/get`, rejecting `null`) and reject any `cursor` or `requestState` key (`-32602`, HTTP `200`).
10. **Legacy `initialize` diagnostic rule:** Any failure at Steps 4..8 for `method == "initialize"` retains that step's exact error code/HTTP status and MUST name `"2026-07-28"` in `error.message` (and `data.supported` for `-32022`).

### 2.5 Supported RPC Methods, Caching, and Surface Contracts

Six cacheable methods MUST include `ttlMs` and `cacheScope` (`CacheableResult`):

| Method | Params (beyond `_meta`) | Result Fields (beyond `resultType: "complete"`, `_meta`) | `ttlMs` | `cacheScope` |
| :--- | :--- | :--- | :--- | :--- |
| `server/discover` | None | `supportedVersions: ["2026-07-28"]`, `capabilities: { prompts:{}, resources:{}, tools:{} }`, `instructions` | `300000` | `"public"` |
| `tools/list` | None (`cursor` -> `-32602`) | `tools: Tool[]` (`47` tools sorted ascending by `name`) | `300000` | `"public"` |
| `tools/call` | `name`, optional `arguments` | `content`, `structuredContent`, `isError` | N/A | N/A |
| `resources/list` | None (`cursor` -> `-32602`) | `resources: Resource[]` (`4` static + `<= 200` entities) | `0` | `"private"` |
| `resources/templates/list` | None (`cursor` -> `-32602`) | `resourceTemplates: ResourceTemplate[]` (`3` templates) | `300000` | `"public"` |
| `resources/read` | `uri` (`stratomicon://...`) | `contents: TextResourceContents[]` (non-empty) | `0` | `"private"` |
| `prompts/list` | None (`cursor` -> `-32602`) | `prompts: Prompt[]` (`2` prompts sorted by `name`) | `300000` | `"public"` |
| `prompts/get` | `name`, optional `arguments` (`Record<string,string>`) | `description`, `messages: PromptMessage[]` | N/A | N/A |

#### MCP Tool Families and Domain Contracts (`47` Tools)

Complete per-tool matrix lives in [`docs/contracts/api-overview.md`](../contracts/api-overview.md). Every `Tool.inputSchema` targets JSON Schema `2020-12` (no `$schema`, no external `$ref`) with closed `"additionalProperties": false` (unknown keys fail with `isError: true`, `code: "invalid_tool_arguments"`).

| Tool Family | MCP Tools & HTTP Parity | Key Operational Contracts |
| :--- | :--- | :--- |
| **Vault, Schema & Index** | `open_vault`, `get_runtime_status`, `get_settings`, `get_active_schema`, `get_index_health`, `repair_index`, `rebuild_index`, `list_plugins`, `invoke_plugin_command` | Zero-parameter tools declare `{ "type": "object", "additionalProperties": false }`. `repair_index` accepts optional `forceRebuild` (`false`). `open_vault` returns compact summary `{ vaultPath, stats, indexHealth, entityCount, fileCount, folderCount }`. |
| **Entity, File & Folder CRUD** | `list_entities`, `get_entity`, `create_entity`, `save_entity`, `move_entity`, `delete_entity`, `save_raw_nom`, `list_vault_files`, `open_vault_file`, `move_vault_file`, `save_raw_text_file`, `list_folders`, `create_folder`, `rename_folder`, `get_file_preview`, `get_link_graph` | `list_entities` defaults `limit: 50` (cap `200`) with additive `offset`/`cursor` pagination; `list_vault_files` accepts optional `folderPrefix`, `recursive`, `limit`, `offset`, `cursor`. Content writes require `expectedRevision`; moves/deletes accept optional `expectedRevision`. |
| **Declarative Query** | `query_vault` (`POST /api/query`) | Read-only (`readOnlyHint: true`, `mutating: false`), exact `VaultQueryDto` / `QueryResultDto` parity with HTTP: entity/block targets, `and`/`or`/`not` filters, schema-aware operators, link/validation predicates, sort, `selectFields`, cursor/offset pagination; zero raw SQL (`invalid_query` / `index_degraded`). |
| **Fine-Grained Block & Field Patches (`7`)** | `append_block`, `insert_block_after`, `update_block`, `move_block`, `delete_block`, `set_entity_field`, `remove_entity_field` (`POST /api/entities/{blocks,fields}/*`) | Mandatory `expectedRevision` OCC, `NOM Sync 1.0.0` timestamp isolation & tombstones, Layer 2 gating (`schema_validation_failed`), optional `dryRun` & `changeGroupId`, rule-blind header `attributes` (`0..=16`; `update_block.changes` supports `attributes`, `setAttributes`, `removeAttributes`). Returns compact `EntityMutationResultDto`; errors: `block_not_found`/`field_not_found` (`404`), `invalid_block_patch`/`invalid_block_position` (`400`). |
| **Change Groups (`4`, Non-ACID)** | `begin_change_group`, `get_change_group`, `finish_change_group`, `cancel_change_group` (`POST /api/change-groups/*`) | Brackets multi-step edits (attachable to `save_entity` and all 7 patch tools). `dryRun: true` runs Stages 1..2 preview only; `cancel_change_group` blocks later writes with `change_group_cancelled` (`409`); `finish_change_group` emits audit log (`completed` / `partially_failed`). **Explicitly non-ACID across files** (`atomicMultiFile: false`; committed steps remain on disk). |
| **Local Version History** | `list_document_history`, `get_history_snapshot`, `restore_document_version` (`POST /api/history/*`) | Stored locally under `<local_data>/vaults/<id>/history/` (isolated from `.nom`, index, sync). `restore_document_version` enforces `expectedRevision` (`null` only when recreating deleted file) and captures pre-restore state (`origin: "restore"`). `get_history_snapshot` omits `bytesBase64` when `isUtf8: true`. Destructive `purge_*_history` stays HTTP/Tauri-only. Errors: `history_invalid_input` (`400`), `history_entry_not_found` (`404`), `history_snapshot_corrupt` (`500`). |
| **Sync Conflicts & WebDAV Status** | MCP read-only: `list_sync_conflicts`, `get_sync_conflict`, `get_sync_status`, `get_sync_rules_for`. HTTP-only writes: `/api/sync/conflicts/resolve`, `/api/sync/webdav/{config,config/set,test}`, `/api/sync/trigger` | `resolve_sync_conflict` (`keep_local\|keep_remote\|apply_manual_merge\|keep_both`) runs through `MutationCoordinator` with OCC and Layer 1+2 validation; WebDAV routes enforce HTTPS (opt-in local/LAN `http://`), zero userinfo, off-lock `PROPFIND`/`OPTIONS` test. Sync config, triggers, and resolution stay excluded from MCP. Errors: `sync_conflict_*`, `sync_config_invalid` (`400`), `sync_{not_configured,in_progress,publish_conflict}` (`409`), `sync_auth_failed` (`502`), `sync_remote_unavailable` (`503`). |
| **Media XMP Tags** | `get_vault_file_tags`, `list_vault_file_tags`, `set_vault_file_tags` (`POST /api/files/tags/*`; `batch_update_vault_file_tags` HTTP/Tauri-only) | Supports vault images and videos (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.mkv`, `.wmv`, `.avi`, `.mpg`, `.mpeg`, `.3gp`, `.rm`), hierarchical `#tag/subtag` (depth `<= 32`, `<= 256` B, `MAX_TAGS_PER_FILE = 128`), `core.image_tag_storage` (`sidecar` vs `embedded` with sidecar fallback), `core.excluded_paths` (`403`). Errors: `invalid_tag`/`tag_limit_exceeded` (`400`), `unsupported_file_type`/`xmp_corrupt` (`422`). |

- **Compact MCP envelopes:** `get_active_schema`, the 7 patch tools, and the 4 change-group tools strip redundant `null` properties and empty `[]` arrays from `structuredContent` (always preserving `"currentRevision": null` on OCC conflicts).
- **`tools/call` output:** `content[0].text` gives a concise one-line summary; `structuredContent` holds the authoritative JSON payload (`{ code, message, expectedRevision?, currentRevision? }` when `isError: true`). Unknown tools or malformed `CallToolRequest` return `-32602`.
- **Resources & URI Templates:**
  - Static (`4`): `stratomicon://settings`, `stratomicon://schema`, `stratomicon://runtime/status`, `stratomicon://plugins`.
  - Dynamic (`<= 200` indexed entities when open): `stratomicon://entities/{entity_id}`.
  - Templates (`3`, RFC 6570): `stratomicon://entities/{entity_id}`, `stratomicon://entities/{entity_id}/detail`, `stratomicon://files/{relative_path}`.
  - JSON resources serialize compact single-line JSON. Missing/excluded/invalid URIs or closed-vault reads return `-32602` (`data: { "uri" }`), never `-32002` or empty `contents`; internal/index failures return `-32603`.
- **Prompts (`2`):** `draft_nom_entity`, `summarize_entity`. Invalid/missing args, excluded/missing entities, or closed vault return `-32602`; internal/index errors return `-32603`.

### 2.6 Error Code Allocation and HTTP Status Mapping

| JSON-RPC Code | Name | HTTP (`POST /mcp`) | When Returned |
| :--- | :--- | :--- | :--- |
| `-32700` | `ParseError` | `400` | Invalid UTF-8 or malformed JSON (`id` omitted). |
| `-32600` | `InvalidRequestError` | `400` | Non-object/batch, bad `jsonrpc`/`method`, response/hybrid object, `id: null`/invalid `RequestId`, non-object notification `params`, oversized `stdio` line. |
| `-32601` | `MethodNotFoundError` | `404` | Unknown/unimplemented method (`initialize`, `ping`, `subscriptions/listen`, `completion/complete`). |
| `-32602` | `InvalidParamsError` | `400` (`_meta`) / `200` (method) | Bad/missing `params`/`_meta`/`progressToken`/`clientInfo` (`400`); unknown tool, bad `CallToolRequest`, missing/excluded/bad URI (`data.uri`), unknown/bad prompt, unsupported `cursor`/`requestState` (`200`). |
| `-32603` | `InternalError` | `200` | Internal core, lock, storage, serialization, or index failure on list/resource/prompt. |
| `-32020` | `HeaderMismatchError` | `400` | Missing/duplicate/oversized/malformed HTTP MCP header or body mismatch (`data: { "header" }`). |
| `-32021` | `MissingRequiredClientCapabilityError` | `400` | Reserved by MCP `2026-07-28`; unused in core baseline. |
| `-32022` | `UnsupportedProtocolVersionError` | `400` | `protocolVersion != "2026-07-28"` (`data: { "supported": ["2026-07-28"], "requested" }`). |

- **Forbidden codes:** MUST NOT emit `-32002`, `-32042`, `-32000..-32019`, or unallocated `-32023..-32099`.

### 2.7 Excluded Optional and Deprecated MCP Features

- **Omitted optional `2026-07-28` features:** `subscriptions/listen`, `completion/complete`, `nextCursor`, Multi Round-Trip Requests (`InputRequiredResult`, `elicitation/create`), `notifications/progress`, `x-mcp-header`, and `capabilities.extensions` (`tasks`).
- **Excluded deprecated features:** `roots/list`, `sampling/createMessage`, `notifications/message` / `logLevel` (diagnostics use `stderr` and [Diagnostic Logging](strat-logging-spec.md)), legacy `2024-11-05` HTTP+SSE, and OAuth 2.0 / DCR.

## 3. Security Controls

| Control | Normative Requirement |
| :--- | :--- |
| Loopback bind | `127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>` (`1..=65535`, default `127.0.0.1:3847`). Rejects non-loopback and port `0` across CLI, env, config, and embedded mode. |
| `Host` / `Origin` DNS rebinding | At most one loopback `Host` (`421` `forbidden_host`) and loopback `http(s)://` `Origin` (`403` `forbidden_origin`). |
| CORS & HTTP limits | Preflight methods `GET, POST, OPTIONS`; headers `Authorization, Content-Type, Accept, If-None-Match, Range, Last-Event-ID, MCP-Protocol-Version, Mcp-Method, Mcp-Name`; expose `ETag, Accept-Ranges, Content-Range, Content-Length`. Body cap `4 MiB` (`413` `payload_too_large`; bounded exceptions: `BoundedCacheJson` `~10.73 MiB` on `/api/plugins/cache/put` and `BoundedBinaryJson` `~42.73 MiB` on binary file uploads), `30s` body read timeout (`408` `request_timeout`), unmatched routes `404` (`not_found`), wrapped `{ "request": ... }` payloads fail closed (`400` `invalid_json_payload`) on unknown sibling keys. |
| Optional Bearer auth | Single `Authorization: Bearer <token>` (`--auth-token` / `STRATOMICON_API_TOKEN`, `<= 512` B), constant-time verified, redacted from `Debug`/logs; failures return `401` + `WWW-Authenticate: Bearer`. |
| Privileged MCP exclusions | Excludes plugin enablement/external/WASM/host-permission mutations, all `system_fs:*`/`system_devices:*`/`os:launch` and `plugin_*_secret*` ops, all `/api/cache/*` & `/api/plugins/cache/*` cache ops, visual thumbnails/cache clear, all Settings Store writes/resets, file-handling overrides, `purge_*_history`, `resolve_sync_conflict`, WebDAV config/test/trigger, `reveal_file_in_explorer`, lock telemetry, all `workspace_state` routes, `batch_update_vault_file_tags`, and plugin-attributed file/folder/sync routes. |
| Path containment & `stratomicon-plugin://` | Rejects traversal, dot-segments, `\`, `:`, bad percent-encoding, C0/C1/BiDi, and NUL. Tauri `stratomicon-plugin://` handles `OPTIONS` (`204`), strips wildcard CORS, and allows only the 3 Tauri WebView origins and 3 plugin-protocol self-origins with `Vary: Origin`. |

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
- SSE stream: `http://127.0.0.1:3847/api/events`
- MCP endpoint: `http://127.0.0.1:3847/mcp`

### MCP over stdio (for local AI clients)

```bash
cargo run -p stratomicon-server -- \
    --stdio \
    --vault /tmp/stratomicon-dev-vault
```

## 5. CLI Flags and Environment Variables

Precedence: CLI flags > Env vars > `vault_local` `settings.json` > `vault_shared` `.stratomicon/settings.nom` + `settings/plugins/<plugin_id>.nom` (security-filtered) > `device` `settings.json` > Built-in defaults ([STRAT-CONFIG](strat-config-spec.md)):

| CLI Flag | Environment Variable | Purpose & Default |
| :--- | :--- | :--- |
| `--bind <ADDR>` | `STRATOMICON_SERVER_BIND` | Loopback bind address (default `127.0.0.1:3847`). |
| `--transport <http\|stdio>` (`--stdio`) | `STRATOMICON_SERVER_TRANSPORT` | Transport mode (`http` or `stdio`, default `http`). |
| `--config <PATH>` | `STRATOMICON_CONFIG_PATH` | Explicit `device` `settings.json` path. |
| `--data-dir <PATH>` | `STRATOMICON_DATA_DIR` | Root override mapping `local_app_data=<root>`, `local_cache=<root>/cache`, `local_temp=<root>/temp`, `local_thumbnails=<root>/cache/thumbnails`. |
| `--vault <PATH>` | `STRATOMICON_VAULT_PATH` | Optional initial vault directory path. |
| `--core-plugins-dir <PATH>` | `STRATOMICON_CORE_PLUGINS_DIR` | Optional bundled Core plugins directory. |
| `--frontend-dir <PATH>` | `STRATOMICON_FRONTEND_DIR` | Optional static frontend directory for browser debug UI. |
| `--auth-token <TOKEN>` | `STRATOMICON_API_TOKEN` | Optional Bearer token (`<= 512` B) for `/api/*` and `/mcp`. |
| `--no-seed` | `STRATOMICON_SEED_VAULT` | Starter `.nom` vault seeding (`true` \| `false`, default `true`). |
| N/A | `STRATOMICON_DISABLE_APP_PLUGINS` | `1`/`true`/`yes`/`on` disables bundled `app-*` Core UI plugins. |
| N/A | `STRATOMICON_LOG` | Set `debug` for verbose `stderr` diagnostics. |

## 6. Compatibility and Key Structured Wire Error Codes

Full registry (`211` codes) lives in [`docs/contracts/api-contract.json`](../contracts/api-contract.json). Notable operational codes:

| Wire Code | Source | HTTP | Meaning |
| :--- | :--- | :--- | :--- |
| `path_excluded` | `core` | `403` | Target matched `core.excluded_paths` (fail-closed before disk probe; MCP `-32602` on resources/prompts). |
| `plugin_policy_locked_by_app` | `server` | `409` | Embedded HTTP blocked plugin trust/WASM/host-permission policy mutation. |
| `vault_exclusions_locked_by_app` | `server` | `409` | Embedded HTTP blocked `global:core.excluded_paths` mutation or `global:core` reset. |
| `vault_switch_locked_by_app` | `server` | `409` | Embedded HTTP blocked vault switch/lifecycle or `global:server.allow_remote_vault_switch` mutation. |
| `revision_conflict`, `stale_vault_epoch` | `core` | `409` | OCC mismatch (`expectedRevision` / `currentRevision`) or off-lock vault epoch change. |
| `invalid_thumbnail_bucket`, `thumbnail_too_large` | `core` | `400` / `413` | Invalid thumbnail size bucket or oversized source file. |
| `preview_unavailable`, `thumbnail_unsupported_type` | `core` | `422` | Clean unsupported media/preview type (not an operational failure). |
| `thumbnail_{invalid_output,os_backend_failed,provider_failed}` | `core` | `502` | Thumbnail provider/backend operational failure. |
| `index_degraded`, `thumbnail_os_backend_unavailable`, `thumbnail_timeout` | `core` | `503` / `504` | Degraded index or unavailable/timed-out thumbnail backend. |
