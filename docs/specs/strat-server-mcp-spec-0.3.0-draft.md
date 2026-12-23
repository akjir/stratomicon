# Stratomicon Server HTTP API and MCP Specification (Working Draft)

**Version:** 0.3.0-draft
**Status:** Working Draft (extends [Server and MCP 0.2.0](strat-server-mcp-spec-0.2.0.md))

This document specifies `stratomicon-server`, Stratomicon's local-first `axum` HTTP/SSE API and stateless Model Context Protocol (MCP) `2026-07-28` JSON-RPC 2.0 server wrapping `stratomicon-core`'s `CoreApi`.

## 1. Host Modes and Capabilities

1. **HTTP API matching `frontend/transport.js`:** Exposes every `/api/*` endpoint used by `createHttpTransport` (runtime status, explicit memory trimming `POST /api/runtime/trim-memory`, `CoreBridge` lock telemetry diagnostics `GET /api/diagnostics/lock-telemetry` and `POST /api/diagnostics/lock-telemetry/reset`, active compiled schema `GET /api/schema`, `config.nom` read/write/raw save, capability-gated plugin config read/set/remove with optional Core-owned module scope, server status, vault lifecycle, entity-blind `.nom` entity CRUD/move (`POST /api/entities/list`, paginated `POST /api/entities/page`, `GET /api/entities/{entity_id}`, `POST /api/entities/create`, `POST /api/entities/save`, `POST /api/entities/move`, `POST /api/entities/delete`, returning HTTP `400` / `schema_validation_failed` on structured Layer 2 `Matched`-entity errors, HTTP `409 Conflict` / `revision_conflict` on stale `expectedRevision`, and HTTP `503 Service Unavailable` / `index_degraded` on index-dependent queries when `SQLite` is degraded), strict raw save (`POST /api/entities/save-raw`), faulty raw file save (`POST /api/entities/save-raw-file`), live Layer 1 + Layer 2 raw validation (`POST /api/entities/validate-raw`), folders (`POST /api/folders/create`, `POST /api/folders/rename`, `POST /api/folders/move`, `POST /api/folders/delete`), `SQLite` index health, targeted repair, and rebuild (`GET /api/index/health`, `POST /api/index/repair`, `POST /api/index/rebuild`), vault file listing and dispatch (`GET /api/files`, paginated/scoped `POST /api/files/page`, `POST /api/files/open` including `nom_entity` and `invalid_nom` diagnostics), file copy/delete/move (`POST /api/files/copy`, `POST /api/files/delete`, `POST /api/files/move`), raw text editing, base64/raw binary previews (`GET /api/files/raw/{*path}` and `GET /api/plugins/{id}/assets/{*path}` supporting zero-read `304 Not Modified` weak `ETag` revalidation and single-range `Range: bytes=...` `206 Partial Content` / `416 Range Not Satisfiable` responses capped at `2 MiB` per chunk with `Accept-Ranges: bytes` and CORS `Range` / `Content-Range` headers), capability-gated plugin file/folder/sync routes (`POST /api/plugins/files/copy`, `POST /api/plugins/files/delete`, `POST /api/plugins/files/move`, `POST /api/plugins/files/read-base64`, `POST /api/plugins/files/save-raw-text`, `POST /api/plugins/folders/delete`, `POST /api/plugins/folders/move`, `POST /api/plugins/folders/rename`, `POST /api/plugins/sync-rules`), per-vault disposable workspace state routes (`GET /api/workspace-state`, `POST /api/workspace-state/shell`, `POST /api/workspace-state/batch`, `POST /api/workspace-state/clear`, `POST /api/plugins/workspace-state/get`, `POST /api/plugins/workspace-state/save`, `POST /api/plugins/workspace-state/clear`, returning HTTP `400` / `workspace_state_invalid_payload`, `413` / `workspace_state_too_large`, or `409` / `stale_vault_epoch`), plugin listing, plugin assets, WASM command invocation, plugin/WASM/host-permission trust toggles (`POST /api/plugins/host-permissions`), and diagnostic logs), `GET /api/events` SSE push replay (see [`docs/specs/strat-core-state-events-spec-0.2.0-draft.md`](strat-core-state-events-spec-0.2.0-draft.md)), and `GET /health` (including optional `indexStatus`). Off-lock operations racing a concurrent vault switch fail with HTTP `409 Conflict` (`stale_vault_epoch`). Desktop `context.systemFs` OS filesystem and process launch operations are intentionally NOT exposed over HTTP (desktop Tauri IPC only; HTTP returns all-false capabilities for browser-safe Vault fallback).
2. **Embedded desktop mode and standalone mode:**
   - **Embedded (`ServerHostMode::Embedded`):** On Linux and Windows, `stratomicon-app` starts and stops `stratomicon-server` in-process sharing the live `CoreBridge` (and `Arc<Mutex<CoreApi>>` plus lock telemetry recorder) via `ServerState::from_shared_bridge` and `spawn_http_server` (controlled manually or automatically via `server.auto_start` in `config.nom`). Remote vault lifecycle operations (open, close, switch, create, move, rename, and `set_vault_path`) are locked by default (`409 Conflict` / `vault_switch_locked_by_app`) unless `server.allow_remote_vault_switch` is `true` in `config.nom`. In `Embedded` mode, remote HTTP config write endpoints (`POST /api/config/{set,remove,save-raw}`, `POST /api/plugins/config/{set,remove}`) are also blocked from altering `server.allow_remote_vault_switch` (`409 Conflict` / `vault_switch_locked_by_app`). Embedded server support is excluded on Android mobile (`cfg(not(target_os = "android"))`).
   - **Standalone (`ServerHostMode::Standalone`):** Runs as a headless CLI binary honoring `--config <PATH>` / `STRATOMICON_CONFIG_PATH` or falling back to `<vault>/.stratomicon/config.nom`. Remote active-vault switching is permitted.
3. **Optional local browser debugging:** Pass `--frontend-dir frontend` (or `STRATOMICON_FRONTEND_DIR`) to serve the vanilla frontend from the same local origin (`frontend/app.js` detects HTTP origin automatically when Tauri IPC is absent).

### 1.1 Optimistic Concurrency Control (`revision` and `expectedRevision`)

To prevent concurrent editors, HTTP clients, MCP agents, and external disk changes from silently overwriting newer vault content or emitting spurious block tombstones, `0.3.0-draft` enforces mandatory Optimistic Concurrency Control (OCC) across HTTP, Tauri IPC, and MCP:

- **Canonical revision format:** Every content revision token has the exact format `"sha256:<64-lowercase-hex>"` (`71` ASCII bytes), computed over the exact raw on-disk bytes of the persisted vault file.
- **Revision fields in read and write responses:**
  - Read responses returning `EntityDetailDto` (`GET /api/entities/{entity_id}`), `OpenedVaultFileDto` (`nom_entity.detail`, `invalid_nom`, `raw_text` via `POST /api/files/open`), and `VaultBinaryFileDto` (`POST /api/files/read-base64`, `POST /api/plugins/files/read-base64`) include `revision: string`.
  - Successful write responses returning `EntityDetailDto` (`create`, `save`, `move`, `save-raw`), `RawNomSaveResultDto` (`valid.detail.revision` or `invalid.revision` via `save-raw-file`), and `RawTextFileDetailDto` (`save-raw-text`, `plugins/files/save-raw-text`) return the newly computed `revision` of the committed file so callers can chain subsequent saves immediately.
- **Request preconditions (`expectedRevision`):**
  - **Required (`string`):** Content-overwriting HTTP endpoints (`POST /api/entities/save`, `POST /api/entities/save-raw`, `POST /api/entities/save-raw-file`, `POST /api/files/save-raw-text`, `POST /api/plugins/files/save-raw-text`) MUST include `expectedRevision`. Missing or syntactically invalid values fail upfront with HTTP `400 Bad Request` (`code: "invalid_revision"` or JSON body decode failure).
  - **Optional (`string | null`):** Single-file and entity structural move/delete endpoints (`POST /api/entities/move`, `POST /api/entities/delete`, `POST /api/files/move`, `POST /api/files/delete`, `POST /api/plugins/files/move`, `POST /api/plugins/files/delete`) accept optional `expectedRevision`. When supplied, it is validated and enforced strictly; omitting it or passing `null` retains compatibility for explorer moves and deletes.
  - **Create / copy / folder operations:** `POST /api/entities/create`, `POST /api/files/copy`, `POST /api/plugins/files/copy`, and `POST /api/folders/create` enforce `MustNotExist` (`409 Conflict` / `target_path_exists` or `folder_already_exists` if occupied).
- **Conflict error contract (`409 Conflict`):** When the current file on disk does not match `expectedRevision` (either before persistence in Stage 2 or during Stage 3 pre-commit verification) or was externally deleted, HTTP routes return status `409 Conflict` with the structured JSON error envelope:

```json
{
  "code": "revision_conflict",
  "message": "Target file changed on disk since the requested revision.",
  "expectedRevision": "sha256:0123456789abcdef...",
  "currentRevision": "sha256:fedcba9876543210..."
}
```

When the file was deleted externally before the write, `currentRevision` is explicitly serialized as `null`. Non-conflict error envelopes omit `expectedRevision` and `currentRevision`.

- **Migration note from `0.2.0` to `0.3.0-draft`:** HTTP and MCP clients calling `save_entity`, `save_raw_nom`, `save_raw_nom_file`, `save_raw_text_file`, or `plugin_save_raw_text_file` MUST read the target document or file first, pass its returned `revision` as `expectedRevision`, update their cached `revision` from every successful write response, and handle `revision_conflict` (`409 Conflict` / MCP `isError: true`) by re-reading instead of blindly retrying.

### 1.2 Stage 3 Commit-Point Semantics and Index Consistency Health

Atomic disk persistence of the `.nom` file (Stage 3 in `MutationCoordinator`) is the authoritative commit point. The disposable `SQLite` cache carries an explicit, queryable consistency status (`"current" | "dirty" | "rebuilding" | "degraded"`) exposed consistently across HTTP, SSE, Tauri IPC, and MCP:

- **Status and repair endpoints:**
  - `GET /health`: Includes `indexStatus: "current" | "dirty" | "rebuilding" | "degraded" | null` (`null` when no vault is open).
  - `GET /api/index/health`: Returns `IndexHealthSnapshotDto` (`{ status, dirtyPaths, dirtyPrefixes, fullRebuildRequired, lastError, recoveryRequired, revision }`, HTTP `409` / `vault_not_open` when closed).
  - `POST /api/index/repair`: Accepts `{ "forceRebuild"?: boolean }` (default `false`), runs targeted single-file/prefix repair (escalating to an atomic staging rebuild on structural `SQLite` errors or when `forceRebuild` is `true`), and returns `IndexRepairReportDto` (`{ action: "none" | "single_file_repair" | "full_rebuild", health, repairedPaths, stats }`).
  - `VaultSnapshotDto` (`POST /api/vault/open`) includes `indexHealth: IndexHealthSnapshotDto`, and `RuntimeStatusDto` (`GET /api/runtime/status`) includes `indexHealth: IndexHealthSnapshotDto | null`.
- **Non-breaking committed-but-dirty write responses:** When Stage 3 commits a `.nom` or folder change to disk and Stage 4 (`SQLite`) fails, HTTP write endpoints (`create`, `save`, `save-raw`, `save-raw-file`, `move`, `delete`, folder `rename`/`move`/`delete`) MUST NOT return a misleading HTTP `500` abort error. Instead, they return HTTP `200 OK` carrying the committed `revision` and `indexStatus: "dirty"` (or `"degraded"` on structural `SQLite` failure) on `EntityDetailDto`, `IndexStatsDto`, `MovedVaultFileDto`, `RenamedFolderDto`, and `DeletedFolderDto`. Stage 5 still emits the normal domain event (`entity_created`, `entity_updated`, `entity_deleted`, `folder_renamed`, etc.) plus SSE `index_health_changed`.
- **Degraded query error mapping:** When the `SQLite` cache is in `"degraded"` state, index-dependent queries (`POST /api/entities/list`, `GET /api/entities/{entity_id}`) fail with HTTP `503 Service Unavailable` (`code: "index_degraded"`; MCP returns `-32603` on resource/prompt dispatch or `isError: true` / `code: "index_degraded"` on `tools/call`), while direct `.nom` file operations (`POST /api/files/open`, `POST /api/entities/save-raw-file`, `GET /api/files`) remain operational without corrupting `.nom` files.
- **Additive compatibility note from `0.2.0`:** All `indexStatus` and `indexHealth` fields and `/api/index/{health,repair}` routes are strictly additive; clients ignoring `indexStatus` remain wire-compatible.

### 1.3 Optional Pagination and Lock Telemetry Diagnostics

To keep large vaults (`10_000` to `100_000+` files) responsive without breaking existing callers, `0.3.0-draft` adds backward-compatible pagination endpoints, MCP pagination fields, and `CoreBridge` lock telemetry routes:

- **Paginated entity listing (`POST /api/entities/page`):** Accepts `{ "filter"?: EntityFilterDto }` where `EntityFilterDto` adds optional `offset?: number` and opaque deterministic `cursor?: string` (`"offset:<N>"`, taking precedence over `offset` when present) alongside existing filter fields and `limit` (capped at `MAX_SEARCH_RESULTS = 200`). Returns `EntityPageDto`: `{ items: EntitySummaryDto[], totalCount, limit, offset, hasMore, nextOffset, nextCursor }`. Malformed cursors fail closed with HTTP `400 Bad Request` (`code: "invalid_identifier"`). Existing `POST /api/entities/list` remains backward-compatible returning `EntitySummaryDto[]`.
- **Paginated and folder-scoped vault file listing (`POST /api/files/page`):** Accepts `{ "filter"?: VaultFileFilterDto }` with optional `folderPrefix?: string`, `recursive?: boolean` (default `true`; `false` scans only direct children of `folderPrefix` or vault root), `limit?: number` (default `200`, capped at `1_000`), `offset?: number`, and `cursor?: string`. Returns `VaultFilePageDto`: `{ items: VaultFileEntryDto[], totalCount, limit, offset, hasMore, nextOffset, nextCursor }`. Existing `GET /api/files` remains backward-compatible returning `VaultFileEntryDto[]`.
- **Diagnostic lock telemetry (`GET /api/diagnostics/lock-telemetry`, `POST /api/diagnostics/lock-telemetry/reset`):** Returns `LockTelemetrySnapshotDto` (`{ overall, reads, writes, operations, windowCapacity, operationWindowCapacity }`) measuring bounded-window `CoreBridge` mutex wait and hold latencies (`p50`/`p95`/`p99`/`max`, contention `> 5 ms` and `> 20 ms` counts/ratios, and per-operation totals). Exposed over HTTP and Tauri IPC (`get_lock_telemetry`, `reset_lock_telemetry`); excluded from MCP.

### 1.4 Machine-Readable API Contract and Explicit Transport Opt-In

The complete public command surface, DTO references, OCC policies (`occPolicy`), structured wire error codes, auxiliary endpoints, and per-transport exposure matrix (`tauri`, `http`, `mcp`) are authoritatively defined in [`docs/contracts/api-contract.json`](../contracts/api-contract.json) (Category 2 Extension Contract, embedded and validated by `stratomicon_protocol::load_api_contract`), with a deterministically generated overview at [`docs/contracts/api-overview.md`](../contracts/api-overview.md) (`scripts/sync-api-overview.py`).

- **Strict opt-in rule:** HTTP routes and MCP tools MUST NEVER be auto-exposed from `CoreApi` or `CoreBridge`. Every exposed `axum` `/api/*` route MUST appear in `docs/contracts/api-contract.json` with `transports.http.enabled = true` (or in `auxiliaryEndpoints`), and every registered MCP tool (`tools/list` and `tools/call`) MUST appear with `transports.mcp.enabled = true`.
- **Automated parity enforcement:** Both `scripts/check-rules.py` and workspace integration tests (`crates/stratomicon-protocol/tests/api_contract.rs`, `crates/stratomicon-server/tests/api_contract_parity.rs`, `tests/frontend/api_contract.test.mjs`) enforce 1:1 parity across `CoreBridge`, Tauri IPC, HTTP REST, MCP `2026-07-28` tool schemas/executors (including `expectedRevision` and `readOnlyHint`), frontend transport adapters, `frontend/types/runtime_transport.d.ts`, and `docs/contracts/api-overview.md` inside `scripts/verify.sh`.

## 2. MCP `2026-07-28` JSON-RPC 2.0 Interface

### 2.1 Protocol Version, Stateless Core, and References

`stratomicon-server` implements the **Model Context Protocol (MCP) `2026-07-28`** specification ([MCP Specification `2026-07-28`](https://modelcontextprotocol.io/specification/2026-07-28); normative types in [`schema.ts`](https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/refs/heads/main/schema/2026-07-28/schema.ts)) in **modern-only, stateless** mode across Streamable HTTP and `stdio`.

- **Single supported version:** `"2026-07-28"` (`LATEST_PROTOCOL_VERSION`). Legacy handshake-based protocol revisions (`2025-11-25`, `2025-03-26`, `2024-11-05`) are NOT supported.
- **Stateless request processing:** Every request MUST be self-contained and carry its protocol version and client capabilities in `params._meta`. `stratomicon-server` processes each request independently and MUST NOT infer protocol version, client capabilities, or client identity from prior requests on the same HTTP connection or `stdio` process.
- **Breaking removals from `0.1.0`:** Protocol-level sessions (`Mcp-Session-Id`), `DELETE /mcp`, the `initialize` / `notifications/initialized` handshake, `ping`, JSON-RPC batch arrays, and `/mcp` SSE resumability (`Last-Event-ID`) are removed. Resource-not-found errors use `-32602` (`Invalid params`) instead of `-32002`.

### 2.2 JSON-RPC 2.0 Framing, `_meta`, and Result Envelopes

- **Message framing and size bound:** Every MCP message MUST be a single UTF-8 JSON-RPC 2.0 object (`"jsonrpc": "2.0"`) bounded at `MAX_MCP_MESSAGE_BYTES = 4 MiB` (`4 * 1024 * 1024` bytes) on both Streamable HTTP (`MAX_HTTP_BODY_BYTES`) and `stdio`. JSON-RPC batch arrays, client-sent JSON-RPC responses (objects carrying `result` or `error` without `method`), and hybrid objects containing both `method` and `result`/`error` MUST be rejected with `-32600` (`Invalid Request`).
- **Request identifiers (`RequestId`):** Every JSON-RPC request MUST include an `id` that is a JSON `string` or exact JSON integer (`i64`/`u64`). Unlike base JSON-RPC 2.0, `id` **MUST NOT** be `null` (and MUST NOT be fractional/floating-point such as `1.0`, boolean, array, or object); invalid `id` values fail with `-32600` (`Invalid Request`). JSON-RPC notifications MUST omit `id`, carry either no `params` or a JSON-object `params` (non-object `params` fails with `-32600`), and produce no JSON-RPC response. `JSONRPCErrorResponse` echoes the incoming `id` whenever `id` is a valid `RequestId`, and omits `"id"` (never emitting `"id": null`) when the incoming `id` is absent, unreadable, or invalid.
- **Per-request `params._meta` (`RequestMetaObject`):** Every JSON-RPC request MUST supply a JSON-object `params` containing a JSON-object `_meta` (omitted `params`, `params: null`, or non-object `params`/`_meta` returns `-32602`, HTTP `400`). `_meta` MUST contain at most `MAX_MCP_META_ENTRIES = 64` entries, and every key MUST be at most `MAX_MCP_META_KEY_BYTES = 256` bytes and conform to MCP `2026-07-28` `_meta` key syntax: at most one `/`, an optional reverse-DNS prefix before `/` consisting of one or more dot-separated labels (each label matching `[a-z]` or `[a-z][a-z0-9-]*[a-z0-9]`), and a non-empty name matching `[A-Za-z0-9]` or `[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]`. Malformed `_meta` keys or limit violations return `-32602` (HTTP `400`).

| `_meta` Key | Type | Required | Server Behavior |
| :--- | :--- | :--- | :--- |
| `io.modelcontextprotocol/protocolVersion` | `string` | Yes | MUST equal `"2026-07-28"`. Missing or non-string returns `-32602`; any other string returns `-32022` (`UnsupportedProtocolVersionError`). |
| `io.modelcontextprotocol/clientCapabilities` | `ClientCapabilities` (object) | Yes | MUST be a JSON object (`{}` allowed). Missing or non-object returns `-32602`. Never inferred from prior requests. |
| `io.modelcontextprotocol/clientInfo` | `Implementation` (object) | No (clients SHOULD send) | When present, MUST be an object with `string` `name` and `string` `version` (else `-32602`). Self-reported identity accepted for diagnostics only; MUST NOT influence server behavior or security decisions. |
| `progressToken` | `string \| number` | No | When present, MUST be a JSON `string` or JSON `number` (else `-32602`). `stratomicon-server` core baseline executes synchronously and does not emit `notifications/progress`. |
| `io.modelcontextprotocol/logLevel` | `LoggingLevel` | No (deprecated) | Ignored; `stratomicon-server` does not advertise `logging` and MUST NOT emit `notifications/message`. |
| `traceparent`, `tracestate`, `baggage` | `string` | No | OpenTelemetry W3C Trace Context / Baggage keys and other non-required valid `_meta` keys are permitted and ignored without error. |

- **Per-response `result` envelope (`Result` and `ResultMetaObject`):**
  - Every successful `result` object MUST include `"resultType": "complete"`.
  - Every successful `result` object SHOULD include `_meta` with `"io.modelcontextprotocol/serverInfo"` conforming to `Implementation`:

```json
{
  "io.modelcontextprotocol/serverInfo": {
    "name": "stratomicon-server",
    "title": "Stratomicon Server",
    "version": "<crate_version>"
  }
}
```

### 2.3 Transports

#### Streamable HTTP (`POST /mcp`)

- **Endpoint methods and gating:** Exposes a single MCP endpoint `/mcp` accepting `POST` (plus `OPTIONS` CORS preflight for validated loopback hosts/origins). Respects `server.mcp_enabled` in `config.nom`; when `false`, all non-`OPTIONS` requests to `/mcp` return HTTP `404 Not Found` with the standard server error envelope (`code: "not_found"`). When `server.mcp_enabled` is `true`, any HTTP method on `/mcp` other than `POST` and `OPTIONS` (including `GET`, `DELETE`, `PUT`, `PATCH`, `HEAD`) returns HTTP `405 Method Not Allowed` with `Allow: POST`.
- **Removed legacy HTTP headers:** Incoming `Mcp-Session-Id` and `Last-Event-ID` headers on `/mcp` MUST be ignored. `stratomicon-server` MUST NOT mint, store, validate, or echo `Mcp-Session-Id` headers. (REST `GET /api/events` SSE replay remains governed by [`docs/specs/strat-core-state-events-spec-0.2.0-draft.md`](strat-core-state-events-spec-0.2.0-draft.md) and is unaffected.)
- **Content negotiation and responses:** Clients send a single `Content-Type: application/json` header (case-insensitive media type, optional `charset=utf-8` parameter case-insensitively with or without quotes; missing, duplicate, or non-`application/json` `Content-Type`, or any non-UTF-8 `charset` parameter returns HTTP `415 Unsupported Media Type` with `code: "unsupported_media_type"`) and an `Accept` header listing both `application/json` and `text/event-stream`. When one or more `Accept` headers are present, `stratomicon-server` evaluates RFC 9110 media-range matching for `application/json` (`application/json`, `application/*`, `*/*` with specificity precedence and quality `q > 0`; a more-specific `application/json;q=0` overrides wildcards); any `Accept` header that rejects `application/json` (such as `text/plain`, `text/event-stream` alone, or `application/json;q=0`) returns HTTP `406 Not Acceptable` with `code: "not_acceptable"`. Transport-layer rejections (`401`, `403`, `404` when MCP is disabled, `406`, `413`, `415`, `421`) return the standard server JSON error envelope (`{ "code", "message" }`). For valid JSON-RPC requests in core baseline mode, `stratomicon-server` replies with HTTP `200 OK`, `Content-Type: application/json`, and a single JSON-RPC response object (or a `JSONRPCErrorResponse` with `Content-Type: application/json` and HTTP `400 Bad Request` or `404 Not Found` per Section 2.6). Accepted JSON-RPC notifications return HTTP `202 Accepted` with an empty body. Client disconnect cancels in-flight HTTP work.
- **Required standard request metadata headers:** Header names are compared case-insensitively (RFC 9110); header values are case-sensitive (after trimming optional RFC 9110 leading/trailing whitespace `0x20`/`0x09`) and bounded at `MAX_MCP_HEADER_VALUE_BYTES = 8192` bytes:

| Header Name | Source Field in JSON-RPC Body | Required For |
| :--- | :--- | :--- |
| `MCP-Protocol-Version` | `params._meta["io.modelcontextprotocol/protocolVersion"]` | All JSON-RPC requests |
| `Mcp-Method` | `method` | All JSON-RPC requests |
| `Mcp-Name` | `params.name` (`tools/call`, `prompts/get`) or `params.uri` (`resources/read`) | `tools/call`, `resources/read`, `prompts/get` |

- **`Mcp-Name` Base64 sentinel decoding:** Per MCP `2026-07-28`, clients encode `Mcp-Name` values that contain non-ASCII bytes, control characters, leading/trailing whitespace, or literal strings matching `=?base64?...?=` using exact lowercase markers `=?base64?<RFC4648-base64-of-UTF-8>?=`. `stratomicon-server` MUST reject duplicate `MCP-Protocol-Version`, `Mcp-Method`, or `Mcp-Name` headers, MUST reject any checked MCP header (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, or `Mcp-Param-*`) whose value exceeds `MAX_MCP_HEADER_VALUE_BYTES` or contains bytes outside RFC 9110 field-value characters (`0x21`-`0x7E`, `0x20`, `0x09`), and MUST apply sentinel decoding exclusively to `Mcp-Name` (never to `MCP-Protocol-Version` or `Mcp-Method`). When a trimmed `Mcp-Name` value starts with exact lowercase `=?base64?`: it MUST end with `?=` (length `>= 11`), its inner payload MUST be strict RFC 4648 Standard Base64 (alphabet `A-Za-z0-9+/`, length a multiple of `4`, `=` padding only in final 1 or 2 positions, canonical zero trailing pad bits, empty payload `=?base64??=` decodes to `""`), and the decoded bytes MUST be valid UTF-8. Any missing required header, duplicate standard header, oversized or invalid character value, malformed sentinel encoding, or decoded value mismatch against the JSON-RPC body MUST fail with HTTP `400 Bad Request` and `-32020` (`HeaderMismatch`, with `error.data = { "header": "<Header-Name>" }` and echoing the validated request `id` when present). On methods where `Mcp-Name` is not required, a present `Mcp-Name` header is ignored unless duplicated, oversized, or syntactically malformed.
- **Custom tool headers (`x-mcp-header` / `Mcp-Param-*`):** `stratomicon-server` does NOT declare `x-mcp-header` annotations on built-in tool parameters (local-first loopback server; avoids duplicating vault arguments into HTTP headers). Unrecognized `Mcp-Param-*` headers are ignored unless they exceed `MAX_MCP_HEADER_VALUE_BYTES` or contain invalid header characters (which fail with `-32020`, HTTP `400`).

#### Stdio (`--stdio` / `--transport stdio`)

- **Wire framing and gating:** Explicit `--stdio` / `--transport stdio` invocation always serves MCP over `stdin`/`stdout` (`server.mcp_enabled` in `config.nom` gates the HTTP `/mcp` endpoint only). Reads newline-delimited JSON-RPC 2.0 messages from `stdin` and writes newline-delimited JSON-RPC 2.0 responses to `stdout` (one JSON object per line, no embedded newlines, strict `MAX_MCP_MESSAGE_BYTES = 4 MiB` per line). Blank or ASCII-whitespace-only lines are ignored without output; lines exceeding `MAX_MCP_MESSAGE_BYTES` emit a `-32600` error response (omitting `id`) and continue processing subsequent lines. `stdout` MUST carry only valid MCP JSON-RPC messages; all diagnostics write exclusively to `stderr`.
- **Metadata:** No HTTP header layer exists; protocol version, client capabilities, and optional client identity travel exclusively in `params._meta`.
- **Cancellation (`notifications/cancelled`):** Clients MAY send `notifications/cancelled` (`params.requestId`, optional `params.reason`) over `stdio`. Because core baseline handlers execute synchronously, `stratomicon-server` accepts `notifications/cancelled` without sending a response and ignores unknown, already-completed, or malformed cancellation notifications per MCP `2026-07-28` Cancellation rules.
- **Era probing and lifecycle:** Dual-era `stdio` clients probing with `server/discover` receive `DiscoverResult` (or `-32022` on version mismatch), deterministically identifying a modern server. The `stdio` process is NOT a session; clients may interleave unrelated requests. `stratomicon-server` exits promptly and cleanly on `stdin` EOF or `stdout` `BrokenPipe`.

### 2.4 Deterministic Request Validation Order

Every incoming MCP message is validated in strict deterministic order before executing any `CoreApi` handler:

1. **Transport and security gates:** Loopback `Host` (`421 Misdirected Request`, `code: "forbidden_host"`), loopback `Origin` (`403 Forbidden`, `code: "forbidden_origin"`), optional Bearer token (`401 Unauthorized`), `server.mcp_enabled` (`404 Not Found` on HTTP `/mcp`), HTTP media types (`415 Unsupported Media Type` on missing/non-JSON/non-UTF-8 `Content-Type`, `406 Not Acceptable` on incompatible `Accept`), and `MAX_MCP_MESSAGE_BYTES` (`413 Payload Too Large` on HTTP; `-32600` omitting `id` on `stdio`).
2. **UTF-8 and JSON parsing:** Malformed UTF-8 or invalid JSON -> `-32700` (`Parse error`, omit `id`; HTTP `400`).
3. **JSON-RPC 2.0 single-message envelope:** Non-object payload (including batch arrays), `jsonrpc != "2.0"`, missing/non-string `method` (including client response objects), hybrid object containing both `method` and `result`/`error`, or present `id` that is `null` or not a string or exact integer (`i64`/`u64`) -> `-32600` (`Invalid Request`, echo `id` if valid `RequestId`, else omit `id`; HTTP `400`). Messages with valid `jsonrpc`, string `method`, no `result`/`error`, and no `id` are notifications: if `params` is present and not a JSON object, fail with `-32600` (omit `id`; HTTP `400`); on HTTP, if any of `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, or `Mcp-Param-*` is present and duplicated, oversized, syntactically invalid, or if a present `Mcp-Method` contradicts body `method`, fail with `-32020` (omit `id`; HTTP `400`); otherwise terminate validation cleanly (HTTP `202 Accepted` empty body; `stdio` no output).
4. **HTTP header syntax, uniqueness, and `Mcp-Method` match (HTTP requests only):** Verify `MCP-Protocol-Version` and `Mcp-Method` each appear exactly once within `MAX_MCP_HEADER_VALUE_BYTES` with valid RFC 9110 field characters, `Mcp-Method` equals body `method`, any present `Mcp-Param-*` header is within `MAX_MCP_HEADER_VALUE_BYTES` with valid RFC 9110 field characters, `Mcp-Name` appears at most once and is syntactically valid (including `=?base64?...?=` decoding) whenever present, and `Mcp-Name` is present for `tools/call`, `resources/read`, and `prompts/get`. Failure -> `-32020` (`HeaderMismatch`, echo `id`, `error.data = { "header": "<Header-Name>" }`; HTTP `400`).
5. **Required `params._meta` fields:** Verify `params` is a JSON object, `params._meta` is a JSON object with `<= MAX_MCP_META_ENTRIES` entries and valid `_meta` keys (`<= MAX_MCP_META_KEY_BYTES`), `params._meta["io.modelcontextprotocol/protocolVersion"]` is a `string`, `params._meta["io.modelcontextprotocol/clientCapabilities"]` is a JSON object, optional `params._meta["io.modelcontextprotocol/clientInfo"]` (when present) is an object with `string` `name` and `string` `version`, and optional `params._meta["progressToken"]` (when present) is a `string` or `number`. Failure -> `-32602` (`Invalid params`, echo `id`; HTTP `400`).
6. **HTTP `MCP-Protocol-Version` body consistency (HTTP requests only):** Verify `MCP-Protocol-Version` header equals `params._meta["io.modelcontextprotocol/protocolVersion"]`. Mismatch -> `-32020` (`HeaderMismatch`, echo `id`, `error.data = { "header": "MCP-Protocol-Version" }`; HTTP `400`).
7. **Protocol version check:** Verify `io.modelcontextprotocol/protocolVersion == "2026-07-28"`. Any other version -> `-32022` (`UnsupportedProtocolVersionError`, echo `id`) with `error.data = { "supported": ["2026-07-28"], "requested": "<requested>" }` (HTTP `400`).
8. **Method dispatch:** Unrecognized or unimplemented method (including `initialize`, `ping`, `subscriptions/listen`, `completion/complete`, `logging/setLevel`, `resources/subscribe`, `resources/unsubscribe`) -> `-32601` (`Method not found`, echo `id`; HTTP `404`).
9. **Method parameter envelope, HTTP `Mcp-Name` body consistency, and guardrails:**
   - First validate required target identifier fields (`params.name` string for `tools/call` and `prompts/get`; `params.uri` string for `resources/read`). Failure -> `-32602` (`Invalid params`, echo `id`; HTTP `200`).
   - Next, on HTTP, for `tools/call`, `resources/read`, and `prompts/get`, verify decoded `Mcp-Name` equals the exact body `params.name` or `params.uri` string BEFORE validating method arguments or executing the handler. Mismatch -> `-32020` (`HeaderMismatch`, echo `id`, `error.data = { "header": "Mcp-Name" }`; HTTP `400`).
   - Finally validate remaining method parameter constraints (optional JSON-object `params.arguments` for `tools/call`, rejecting `arguments: null`; optional JSON-object of `string` values `params.arguments` for `prompts/get`, rejecting `arguments: null` or any non-string entry value; reject any present `cursor` key including `null` on `tools/list`, `resources/list`, `resources/templates/list`, and `prompts/list`; reject any present `requestState` key including `null` on `tools/call`, `resources/read`, and `prompts/get` because `stratomicon-server` never issues MRTR state tokens). Failure -> `-32602` (`Invalid params`, echo `id`; HTTP `200`).
10. **Legacy `initialize` diagnostic rule:** Whenever a request with `method == "initialize"` fails at any validation step (`4` through `8`), the error response keeps the exact JSON-RPC error code and HTTP status from that step and MUST name supported protocol version `"2026-07-28"` (in `error.message`, plus `error.data.supported` for `-32022`) so legacy clients can surface an actionable error to users.

### 2.5 Supported RPC Methods, Capabilities, Caching, and Surface

`stratomicon-server` implements eight core JSON-RPC 2.0 request methods. Every `resultType: "complete"` response from the six cacheable operations MUST include `ttlMs` (`>= 0`) and `cacheScope` (`"public"` or `"private"`), conforming to `CacheableResult` in `schema.ts`:

| Method | Request Params (beyond `_meta`) | Result Fields (beyond `resultType: "complete"` & `_meta`) | `ttlMs` | `cacheScope` |
| :--- | :--- | :--- | :--- | :--- |
| `server/discover` | None | `supportedVersions`, `capabilities`, `instructions` | `300000` | `"public"` |
| `tools/list` | None (`cursor` rejected with `-32602`) | `tools: Tool[]` (sorted ascending by `name`) | `300000` | `"public"` |
| `tools/call` | `name`, optional `arguments` (object) | `content`, `structuredContent`, `isError` | N/A | N/A |
| `resources/list` | None (`cursor` rejected with `-32602`) | `resources: Resource[]` (4 static + up to `200` entities) | `0` | `"private"` |
| `resources/templates/list` | None (`cursor` rejected with `-32602`) | `resourceTemplates: ResourceTemplate[]` | `300000` | `"public"` |
| `resources/read` | `uri` (`stratomicon://...`) | `contents: TextResourceContents[]` (non-empty) | `0` | `"private"` |
| `prompts/list` | None (`cursor` rejected with `-32602`) | `prompts: Prompt[]` (sorted ascending by `name`) | `300000` | `"public"` |
| `prompts/get` | `name`, optional `arguments` (`Record<string, string>`) | `description`, `messages: PromptMessage[]` | N/A | N/A |

- **Caching rationale (`CacheableResult`):** Static, caller-independent metadata (`server/discover`, `tools/list`, `prompts/list`, `resources/templates/list`) uses `ttlMs: 300000` (`5` minutes) and `cacheScope: "public"`. Live vault data (`resources/list`, `resources/read`) uses `ttlMs: 0` (immediately stale because local vault files mutate without push notifications in core baseline) and `cacheScope: "private"` (prevents cross-context caching of private vault contents and filenames).
- **Discovery (`server/discover`):** Returns `DiscoverResult`:
  - `supportedVersions`: `["2026-07-28"]`
  - `capabilities`: `{ "prompts": {}, "resources": {}, "tools": {} }` (minimum baseline support; `listChanged`, `subscribe`, `completions`, `logging`, `extensions`, and `experimental` are omitted)
  - `instructions`: Concise guidance describing `CoreApi`-backed `.nom` vault operations.
- **Tools (`24`):** Returned in deterministic lexicographical order by `name`: `create_entity`, `create_folder`, `delete_entity`, `get_active_schema`, `get_config`, `get_entity`, `get_index_health`, `get_runtime_status`, `get_sync_rules_for`, `invoke_plugin_command`, `list_entities`, `list_folders`, `list_plugins`, `list_vault_files`, `move_entity`, `move_vault_file`, `open_vault`, `open_vault_file`, `rebuild_index`, `rename_folder`, `repair_index`, `save_entity`, `save_raw_nom`, `save_raw_text_file`.
  - Each `Tool.inputSchema` defaults to JSON Schema `2020-12` (omitting `$schema`). Zero-parameter tools (`get_active_schema`, `get_config`, `get_index_health`, `get_runtime_status`, `list_folders`, `list_plugins`, `rebuild_index`) declare `{ "type": "object", "additionalProperties": false }` and return `CallToolResult` with `isError: true` (`code: "invalid_tool_arguments"`) if a non-empty `arguments` object is supplied. `repair_index` accepts optional boolean `forceRebuild` (default `false`). `list_entities` accepts optional `offset` and `cursor` alongside existing filter arguments and returns additive pagination metadata (`totalCount`, `limit`, `offset`, `hasMore`, `nextOffset`, `nextCursor`) alongside `entities`. `list_vault_files` accepts optional `folderPrefix`, `recursive`, `limit`, `offset`, and `cursor` (omitting all arguments retains backward-compatible full-list mode) and returns additive pagination metadata alongside `files`. External network `$ref` dereferencing is disabled.
  - **OCC tool schemas and conflict responses:** `get_entity`, `create_entity`, `move_entity`, `save_entity`, `save_raw_nom`, `open_vault_file` (`nom_entity`, `invalid_nom`, `raw_text`), and `save_raw_text_file` return `revision` (`sha256:<64-lowercase-hex>`) in `structuredContent`. `save_entity`, `save_raw_nom`, and `save_raw_text_file` declare `expectedRevision` as a required `string` property in `Tool.inputSchema`; `delete_entity`, `move_entity`, and `move_vault_file` declare `expectedRevision` as an optional `string` property. When an MCP write conflicts with a newer on-disk state or external deletion, `tools/call` returns `CallToolResult` with `isError: true`, `structuredContent` containing `{ "code": "revision_conflict", "message", "expectedRevision", "currentRevision" }` (`currentRevision` is `null` if deleted), and a `content` text instructing the caller to re-read the target before retrying without modifying disk.
  - Tool definitions MAY include a Sentence-case `title` and advisory `annotations` (`ToolAnnotations`, with `openWorldHint: false`).
  - `tools/call` returns `CallToolResult` with `resultType: "complete"`, `_meta`, a serialized JSON `TextContent` item in `content`, the structured JSON payload in `structuredContent`, and `isError` (`false` on success; `true` with `{ "code", "message" }` plus optional `expectedRevision` / `currentRevision` on conflict in `structuredContent` on argument validation, OCC, domain, or Layer 2 schema failures so models can self-correct). Unknown tool names or malformed `CallToolRequest` envelopes (`name` missing/non-string, `arguments` present and non-object including `null`) return JSON-RPC error `-32602`.
- **Resources (`4` static + up to `MAX_LISTED_ENTITY_RESOURCES = 200` indexed entities) and URI templates (`3`):**
  - Static resources: `stratomicon://config`, `stratomicon://schema`, `stratomicon://runtime/status`, `stratomicon://plugins`.
  - Dynamic entity resources enumerated in `resources/list` (after the 4 static resources, deterministic Core order, capped at `200`): `stratomicon://entities/{entity_id}`. When no vault is open (`CoreVaultPhase::Closed` or `PathConfigured`), `resources/list` returns only the four static resources; internal storage, lock, or index errors during listing return `-32603`.
  - RFC 6570 URI templates (`resources/templates/list`):
    - `stratomicon://entities/{entity_id}`
    - `stratomicon://entities/{entity_id}/detail`
    - `stratomicon://files/{relative_path}`
  - `resources/read` MUST NOT return an empty `contents` array for a missing resource; missing URIs, unknown `stratomicon://` subpaths, non-`stratomicon://` schemes, vault-scoped URIs when no vault is open (`CoreVaultPhase::Closed` or `PathConfigured`), and invalid path/percent-encoding return JSON-RPC error `-32602` (`Invalid params`, with `error.data = { "uri": "<requested_uri>" }` whenever `params.uri` is a string), never `-32002`. Internal storage, lock, or index errors return `-32603`.
- **Prompts (`2`):** `draft_nom_entity`, `summarize_entity` (returned sorted lexicographically by `name` in `prompts/list`). Unknown prompt names, non-object or `null` `arguments`, any non-string entry in `arguments`, missing required arguments, or referenced entities unavailable/closed vault return `-32602` (never `-32002`); internal storage, lock, or index errors return `-32603`.

### 2.6 Error Code Allocation and HTTP Status Mapping

`stratomicon-server` follows the MCP `2026-07-28` error code allocation policy:

| JSON-RPC Code | Name | HTTP Status (`POST /mcp`) | When Returned |
| :--- | :--- | :--- | :--- |
| `-32700` | `ParseError` | `400 Bad Request` | Invalid UTF-8 or malformed JSON payload (`id` omitted). |
| `-32600` | `InvalidRequestError` | `400 Bad Request` | Non-object payload (including batch arrays), wrong `jsonrpc`, missing/non-string `method`, client response or hybrid object, `id: null`, invalid `RequestId`, non-object notification `params`, or oversized `stdio` line. |
| `-32601` | `MethodNotFoundError` | `404 Not Found` | Unknown or unimplemented RPC method (including `initialize`, `ping`, `subscriptions/listen`, `completion/complete`). |
| `-32602` | `InvalidParamsError` | `400 Bad Request` (`_meta`) / `200 OK` (method params) | Omitted/non-object `params`, missing or invalid required `params._meta` fields, malformed `_meta` keys, invalid `progressToken`, or malformed `clientInfo` (`400`); unknown tool, malformed `CallToolRequest`, missing/invalid resource URI (replaces `-32002`, includes `data.uri`), unknown prompt, invalid/missing prompt arguments, unsupported `cursor`, or unexpected `requestState` (`200`). |
| `-32603` | `InternalError` | `200 OK` | Internal core, storage, lock, serialization, or index failure during list, resource, or prompt dispatch. |
| `-32020` | `HeaderMismatchError` | `400 Bad Request` | Missing or duplicate standard HTTP header (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`), oversized/invalid header characters or malformed Base64 sentinel (including `Mcp-Param-*`), or header value mismatch against JSON-RPC body (`data: { "header": "<Header-Name>" }`). |
| `-32021` | `MissingRequiredClientCapabilityError` | `400 Bad Request` | Reserved by MCP `2026-07-28` (`data.requiredCapabilities`); not emitted by core baseline because no optional client capabilities are required. |
| `-32022` | `UnsupportedProtocolVersionError` | `400 Bad Request` | Requested `io.modelcontextprotocol/protocolVersion` is not `"2026-07-28"` (`data: { "supported": ["2026-07-28"], "requested": "<version>" }`). |

- **Forbidden error codes:** `stratomicon-server` MUST NOT emit `-32002` (retired resource-not-found code), `-32042` (retired `2025-11-25` URL elicitation code), any code in the legacy sub-range `-32000` to `-32019`, or any unallocated code in the MCP-reserved sub-range `-32023` to `-32099`.

### 2.7 Explicitly Excluded Optional and Deprecated Features

- **Optional `2026-07-28` features omitted in `0.3.0-draft`:** `subscriptions/listen` (`listChanged` and `subscribe` change streams), `completion/complete`, cursor pagination (`nextCursor`), Multi Round-Trip Requests (`InputRequiredResult` and `elicitation/create`), progress notifications (`notifications/progress`), `x-mcp-header` tool annotations, and MCP extensions (`capabilities.extensions`, including `io.modelcontextprotocol/tasks`).
- **Deprecated `2026-07-28` features excluded:** `roots/list`, `sampling/createMessage`, `notifications/message` / `io.modelcontextprotocol/logLevel` (server diagnostics use `stderr` and `stratomicon-core` logging per [`docs/specs/strat-logging-spec-0.2.0-draft.md`](strat-logging-spec-0.2.0-draft.md)), legacy `2024-11-05` HTTP+SSE transport, and OAuth 2.0 / Dynamic Client Registration.

## 3. Security Controls

- **Loopback enforcement:** Binds strictly to loopback addresses (`127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`, valid port `1..=65535`; default `127.0.0.1:3847`). Non-loopback bind addresses and port `0` are rejected across CLI `--bind`, `STRATOMICON_SERVER_BIND`, `config.nom`, and desktop embedded mode; public internet hosting is out of scope.
- **DNS rebinding (`Host` and `Origin`) and CORS:** Enforces strict loopback allowlisting (`localhost`, `127.0.0.1`, `[::1]` with optional valid `u16` port) on both `Host` (when present, at most one header; invalid or duplicate `Host` returns HTTP `421 Misdirected Request`, `code: "forbidden_host"`) and `Origin` (`http://` or `https://`, when present, at most one header; invalid or duplicate `Origin` returns HTTP `403 Forbidden`, `code: "forbidden_origin"`) against DNS rebinding and cross-origin abuse. Preflight `Access-Control-Allow-Methods` allows `GET, POST, OPTIONS`. Preflight `Access-Control-Allow-Headers` allows `Authorization, Content-Type, Accept, If-None-Match, Range, Last-Event-ID, MCP-Protocol-Version, Mcp-Method, Mcp-Name`. `Access-Control-Expose-Headers` exposes `ETag, Accept-Ranges, Content-Range, Content-Length` (omitting removed `Mcp-Session-Id`). Oversized `/api/*` and `/mcp` JSON request bodies (`> 4 MiB`) return HTTP `413 Payload Too Large` with the standard JSON `{ "code": "payload_too_large", "message": "..." }` envelope.
- **Optional Bearer authentication:** Supports a single `Authorization: Bearer <token>` header via `--auth-token` or `STRATOMICON_API_TOKEN` (up to `512` bytes), verified in constant time and redacted from `Debug` output and logs. Missing, duplicate, or invalid `Authorization` headers on `/api/*` and `/mcp` return HTTP `401 Unauthorized` with `WWW-Authenticate: Bearer`. Because `stratomicon-server` is local-only loopback, the MCP OAuth 2.0 authorization server and Dynamic Client Registration flows are out of scope; `stdio` retrieves any local environment configuration from the host process rather than HTTP authorization.
- **Privileged MCP exclusions:** Excludes plugin enablement, external plugin policy mutations, WASM trust mutations (`set_global_wasm_enabled`, `set_plugin_wasm_approval`), desktop host-permission approvals (`set_plugin_host_permissions`), all `system_fs:*` and `os:launch` host filesystem/process operations, `config.nom` write mutations, file-handling overrides, desktop explorer reveal (`reveal_file_in_explorer`), `CoreBridge` lock telemetry diagnostics (`get_lock_telemetry`, `reset_lock_telemetry`), all per-vault disposable workspace state routes (`get_workspace_state`, `save_shell_workspace_state`, `save_workspace_state_batch`, `clear_workspace_state`, `plugin_get_workspace_state`, `plugin_save_workspace_state`, `plugin_clear_workspace_state`), and plugin-attributed file/folder/sync routes (`plugin_copy_vault_file`, `plugin_delete_vault_file`, `plugin_delete_folder`, `plugin_move_folder`, `plugin_move_vault_file`, `plugin_read_vault_file_base64`, `plugin_save_raw_text_file`, `plugin_rename_folder`, `plugin_get_sync_rules_for`) from the MCP tool surface.
- **Path containment and protocol CORS:** Rejects path traversal, hidden dot-segments, backslashes, colons, malformed percent-encoding, C0/C1/BiDi control characters, and null bytes on all file and asset routes. In `stratomicon-app`, the `stratomicon-plugin://` asset protocol validates plugin identifiers, handles `OPTIONS` CORS preflights (`204 No Content`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers: Range, If-None-Match`), exposes `Access-Control-Expose-Headers: ETag, Accept-Ranges, Content-Range, Content-Length`, strips wildcard CORS, and allows only the three validated Tauri WebView origins (`tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`) and three plugin-protocol self-origins (`stratomicon-plugin://localhost`, `http://stratomicon-plugin.localhost`, `https://stratomicon-plugin.localhost`) with `Vary: Origin`.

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

Precedence: CLI flags > Environment variables > `config.nom` > Built-in defaults (see [`docs/specs/strat-config-spec-0.9.0-draft.md`](strat-config-spec-0.9.0-draft.md)).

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
