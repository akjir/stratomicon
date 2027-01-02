# Stratomicon API Command Overview

**Category:** Internal Architecture (Generated) ([Specification Governance](../spec-governance.md))

> [!NOTE]
> Generated deterministically from [`docs/contracts/api-contract.json`](api-contract.json). Do not edit manually. Regenerate with `python3 scripts/sync-api-overview.py --write`.

## 1. Contract Summary

| Metric | Value |
| :--- | :--- |
| Schema version | `1.0.0` |
| Contract version | `0.3.0` |
| MCP protocol version | `2026-07-28` |
| Total public RPC commands | `227` |
| Tauri IPC commands (`tauri.enabled`) | `227` |
| HTTP RPC commands (`http.enabled`) | `154` |
| MCP tools (`mcp.enabled`, strict opt-in) | `47` |
| Auxiliary HTTP/streaming endpoints | `6` |
| OCC preconditions (`required` / `optional`) | `12` / `8` |
| Registered wire error codes | `218` |

## 2. Auxiliary Endpoints

| ID | HTTP Route | Tauri Binding | Frontend Method | Description |
| :--- | :--- | :--- | :--- | :--- |
| `core_events_stream` | `GET /api/events` | `event://stratomicon://core-event` | `subscribeEvents` | Bounded Server-Sent Events stream replaying CoreEventEnvelopeDto notifications. |
| `health` | `GET /health` | none | none | Server liveness endpoint reporting core version, vault state, and optional index status. |
| `mcp_jsonrpc` | `POST /mcp` | none | none | Stateless MCP 2026-07-28 Streamable HTTP JSON-RPC 2.0 endpoint. |
| `plugin_asset_raw` | `GET /api/plugins/{plugin_id}/assets/{*asset_path}` | `stratomicon-plugin://plugins/{plugin_id}/{*asset_path}` | `resolvePluginAssetUrl` | Conditional ETag (304) and bounded byte-Range (206/416) plugin asset delivery. |
| `vault_file_raw` | `GET /api/files/raw/{*relative_path}` | `stratomicon-plugin://vault/{*relative_path}` | `resolveVaultFileUrl` | Conditional ETag (304) and bounded byte-Range (206/416) raw vault file delivery. |
| `vault_thumbnail_raw` | `GET /api/thumbnails/vault/{bucket}/{*relative_path}` | `stratomicon-plugin://thumb/vault/{bucket}/{*relative_path}` | `resolveVaultThumbnailUrl` | Conditional ETag (304) and sanitized PNG vault thumbnail delivery with metadata headers and strict failure status codes. |

## 3. Public Command Matrix

| Command | Category | Mode | OCC | Tauri | HTTP | MCP | Frontend | Response DTO | Boundary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `append_block` | `entities` | `write` | `required` | `append_block` | `POST /api/entities/blocks/append` | `append_block` | `appendBlock` | `EntityMutationResultDto` | `core_write` |
| `batch_update_vault_file_tags` | `files` | `write` | `none` | `batch_update_vault_file_tags` | `POST /api/files/tags/batch-update` | off | `batchUpdateVaultFileTags` | `BatchUpdateVaultFileTagsResultDto` | `core_write` |
| `begin_change_group` | `change_groups` | `write` | `none` | `begin_change_group` | `POST /api/change-groups/begin` | `begin_change_group` | `beginChangeGroup` | `ChangeGroupSummaryDto` | `core_write` |
| `cancel_change_group` | `change_groups` | `write` | `none` | `cancel_change_group` | `POST /api/change-groups/cancel` | `cancel_change_group` | `cancelChangeGroup` | `ChangeGroupSummaryDto` | `core_write` |
| `capture_window_screenshot` | `platform` | `read` | `none` | `capture_window_screenshot` | off | off | `captureWindowScreenshot` | `WindowScreenshotDto` | `native_platform_ui` |
| `clear_cache` | `files` | `write` | `none` | `clear_cache` | `POST /api/cache/clear` | off | `clearCache` | `CacheClearReportDto` | `runtime_maintenance` |
| `clear_logs` | `logging` | `write` | `none` | `clear_logs` | `POST /api/logs/clear` | off | `clearLogs` | `LogSnapshotDto` | `diagnostics_only` |
| `clear_thumbnail_cache` | `files` | `write` | `none` | `clear_thumbnail_cache` | `POST /api/thumbnails/clear` | off | `clearThumbnailCache` | `ThumbnailClearReportDto` | `runtime_maintenance` |
| `clear_workspace_state` | `workspace` | `write` | `none` | `clear_workspace_state` | `POST /api/workspace-state/clear` | off | `clearWorkspaceState` | `WorkspaceStateMutationDto` | `workspace_session_only` |
| `close_vault` | `vault` | `write` | `none` | `close_vault` | `POST /api/vault/close` | off | `closeVault` | `RuntimeStatusDto` | `vault_lifecycle` |
| `configure_webdav_sync` | `sync` | `write` | `none` | `configure_webdav_sync` | `POST /api/sync/webdav/config/set` | off | `configureWebdavSync` | `WebDavSyncConfigDto` | `privileged_config_mutation` |
| `copy_folder` | `folders` | `write` | `none` | `copy_folder` | `POST /api/folders/copy` | off | `copyFolder` | `CopiedFolderDto` | `core_write` |
| `copy_vault_file` | `files` | `write` | `none` | `copy_vault_file` | `POST /api/files/copy` | off | `copyVaultFile` | `VaultFileEntryDto` | `core_write` |
| `create_binary_vault_file` | `files` | `write` | `none` | `create_binary_vault_file` | `POST /api/files/create-binary` | off | `createBinaryVaultFile` | `VaultFileEntryDto` | `core_write` |
| `create_entity` | `entities` | `write` | `none` | `create_entity` | `POST /api/entities/create` | `create_entity` | `createEntity` | `EntityDetailDto` | `core_write` |
| `create_folder` | `folders` | `write` | `none` | `create_folder` | `POST /api/folders/create` | `create_folder` | `createFolder` | `Vec<String>` | `core_write` |
| `create_raw_text_file` | `files` | `write` | `none` | `create_raw_text_file` | `POST /api/files/create-raw-text` | off | `createRawTextFile` | `RawTextFileDetailDto` | `core_write` |
| `create_vault` | `vault` | `write` | `none` | `create_vault` | `POST /api/vaults/create` | off | `createVault` | `VaultMutationResultDto` | `vault_lifecycle` |
| `delete_block` | `entities` | `write` | `required` | `delete_block` | `POST /api/entities/blocks/delete` | `delete_block` | `deleteBlock` | `EntityMutationResultDto` | `core_write` |
| `delete_entity` | `entities` | `write` | `optional` | `delete_entity` | `POST /api/entities/delete` | `delete_entity` | `deleteEntity` | `IndexStatsDto` | `core_write` |
| `delete_folder` | `folders` | `write` | `none` | `delete_folder` | `POST /api/folders/delete` | off | `deleteFolder` | `DeletedFolderDto` | `core_write` |
| `delete_vault_file` | `files` | `write` | `optional` | `delete_vault_file` | `POST /api/files/delete` | off | `deleteVaultFile` | `IndexStatsDto` | `core_write` |
| `finish_change_group` | `change_groups` | `write` | `none` | `finish_change_group` | `POST /api/change-groups/finish` | `finish_change_group` | `finishChangeGroup` | `ChangeGroupSummaryDto` | `core_write` |
| `get_active_schema` | `entities` | `read` | `none` | `get_active_schema` | `GET /api/schema` | `get_active_schema` | `getActiveSchema` | `ActiveSchemaDto` | `core_read` |
| `get_cache_stats` | `files` | `read` | `none` | `get_cache_stats` | `GET /api/cache/stats` | off | `getCacheStats` | `CacheStatsDto` | `core_read` |
| `get_change_group` | `change_groups` | `read` | `none` | `get_change_group` | `POST /api/change-groups/get` | `get_change_group` | `getChangeGroup` | `ChangeGroupSummaryDto` | `core_read` |
| `get_entity` | `entities` | `read` | `none` | `get_entity` | `GET /api/entities/{entity_id}` | `get_entity` | `getEntity` | `EntityDetailDto` | `core_read` |
| `get_history_snapshot` | `history` | `read` | `none` | `get_history_snapshot` | `POST /api/history/snapshot` | `get_history_snapshot` | `getHistorySnapshot` | `HistorySnapshotDto` | `core_read` |
| `get_index_health` | `index` | `read` | `none` | `get_index_health` | `GET /api/index/health` | `get_index_health` | `getIndexHealth` | `IndexHealthSnapshotDto` | `core_read` |
| `get_link_graph` | `entities` | `read` | `none` | `get_link_graph` | `POST /api/entities/graph` | `get_link_graph` | `getLinkGraph` | `LinkGraphDto` | `core_read` |
| `get_lock_telemetry` | `diagnostics` | `read` | `none` | `get_lock_telemetry` | `GET /api/diagnostics/lock-telemetry` | off | `getLockTelemetry` | `LockTelemetrySnapshotDto` | `diagnostics_only` |
| `get_logs` | `logging` | `read` | `none` | `get_logs` | `GET /api/logs` | off | `getLogs` | `LogSnapshotDto` | `diagnostics_only` |
| `get_media_stream_origin` | `platform` | `read` | `none` | `get_media_stream_origin` | off | off | `getMediaStreamOrigin` | `string \| null` | `desktop_host_only` |
| `get_platform_capabilities` | `platform` | `read` | `none` | `get_platform_capabilities` | off | off | `getPlatformCapabilities` | `PlatformCapabilitiesDto` | `native_platform_ui` |
| `get_runtime_status` | `vault` | `read` | `none` | `get_runtime_status` | `GET /api/runtime/status` | `get_runtime_status` | `getRuntimeStatus` | `RuntimeStatusDto` | `core_read` |
| `get_server_status` | `vault` | `read` | `none` | `get_server_status` | `GET /api/server/status` | off | `getServerStatus` | `ServerStatusDto` | `core_read` |
| `get_settings` | `settings` | `read` | `none` | `get_settings` | `GET /api/settings` | `get_settings` | `getSettings` | `SettingsSnapshotDto` | `core_read` |
| `get_sync_conflict` | `sync` | `read` | `none` | `get_sync_conflict` | `POST /api/sync/conflicts/get` | `get_sync_conflict` | `getSyncConflict` | `SyncConflictDetailDto` | `core_read` |
| `get_sync_rules_for` | `files` | `read` | `none` | `get_sync_rules_for` | `POST /api/plugins/sync-rules` | `get_sync_rules_for` | `getSyncRulesFor` | `ResolvedSyncRules` | `core_read` |
| `get_sync_status` | `sync` | `read` | `none` | `get_sync_status` | `GET /api/sync/status` | `get_sync_status` | `getSyncStatus` | `SyncStatusDto` | `core_read` |
| `get_thumbnail_cache_stats` | `files` | `read` | `none` | `get_thumbnail_cache_stats` | `GET /api/thumbnails/stats` | off | `getThumbnailCacheStats` | `ThumbnailCacheStatsDto` | `core_read` |
| `get_vault_file_tags` | `files` | `read` | `none` | `get_vault_file_tags` | `POST /api/files/tags/get` | `get_vault_file_tags` | `getVaultFileTags` | `VaultFileTagDetailDto` | `core_read` |
| `get_vault_snapshot` | `vault` | `read` | `none` | `get_vault_snapshot` | `GET /api/vault/snapshot` | off | `getVaultSnapshot` | `VaultSnapshotDto` | `core_read` |
| `get_vault_thumbnail` | `files` | `read` | `none` | `get_vault_thumbnail` | `POST /api/thumbnails/vault` | off | `getVaultThumbnail` | `ThumbnailResolutionDto` | `core_read` |
| `get_webdav_sync_config` | `sync` | `read` | `none` | `get_webdav_sync_config` | `GET /api/sync/webdav/config` | off | `getWebdavSyncConfig` | `WebDavSyncConfigDto` | `core_read` |
| `get_workspace_state` | `workspace` | `read` | `none` | `get_workspace_state` | `GET /api/workspace-state` | off | `getWorkspaceState` | `WorkspaceStateSnapshotDto` | `workspace_session_only` |
| `insert_block_after` | `entities` | `write` | `required` | `insert_block_after` | `POST /api/entities/blocks/insert-after` | `insert_block_after` | `insertBlockAfter` | `EntityMutationResultDto` | `core_write` |
| `inspect_vault_file_preview` | `files` | `read` | `none` | `inspect_vault_file_preview` | `POST /api/previews/vault` | `get_file_preview` | `inspectVaultFilePreview` | `FilePreviewDto` | `core_read` |
| `invoke_plugin_command` | `plugins` | `write` | `none` | `invoke_plugin_command` | `POST /api/plugins/invoke` | `invoke_plugin_command` | `invokePluginCommand` | `JsonValue` | `sandboxed_plugin_exec` |
| `list_document_history` | `history` | `read` | `none` | `list_document_history` | `POST /api/history/list` | `list_document_history` | `listDocumentHistory` | `DocumentHistoryListDto` | `core_read` |
| `list_entities` | `entities` | `read` | `none` | `list_entities` | `POST /api/entities/list` | `list_entities` | `listEntities` | `Vec<EntitySummaryDto>` | `core_read` |
| `list_entities_page` | `entities` | `read` | `none` | `list_entities_page` | `POST /api/entities/page` | off | `listEntitiesPage` | `EntityPageDto` | `core_read` |
| `list_file_handlers` | `files` | `read` | `none` | `list_file_handlers` | `GET /api/file-handlers` | off | `listFileHandlers` | `Vec<FileHandlerPreferenceDto>` | `core_read` |
| `list_folders` | `folders` | `read` | `none` | `list_folders` | `GET /api/folders` | `list_folders` | `listFolders` | `Vec<String>` | `core_read` |
| `list_link_handlers` | `files` | `read` | `none` | `list_link_handlers` | `GET /api/link-handlers` | off | `listLinkHandlers` | `Vec<LinkHandlerPreferenceDto>` | `core_read` |
| `list_plugins` | `plugins` | `read` | `none` | `list_plugins` | `GET /api/plugins` | `list_plugins` | `listPlugins` | `Vec<PluginDescriptorDto>` | `core_read` |
| `list_sync_conflicts` | `sync` | `read` | `none` | `list_sync_conflicts` | `GET /api/sync/conflicts` | `list_sync_conflicts` | `listSyncConflicts` | `Vec<SyncConflictReportDto>` | `core_read` |
| `list_vault_file_tags` | `files` | `read` | `none` | `list_vault_file_tags` | `POST /api/files/tags/list` | `list_vault_file_tags` | `listVaultFileTags` | `VaultFileTagsListingDto` | `core_read` |
| `list_vault_files` | `files` | `read` | `none` | `list_vault_files` | `GET /api/files` | `list_vault_files` | `listVaultFiles` | `Vec<VaultFileEntryDto>` | `core_read` |
| `list_vault_files_page` | `files` | `read` | `none` | `list_vault_files_page` | `POST /api/files/page` | off | `listVaultFilesPage` | `VaultFilePageDto` | `core_read` |
| `list_vaults` | `vault` | `read` | `none` | `list_vaults` | `GET /api/vaults` | off | `listVaults` | `VaultRegistrySnapshotDto` | `vault_lifecycle` |
| `log_event` | `logging` | `write` | `none` | `log_event` | `POST /api/logs/event` | off | `logEvent` | `LogRecordResponseDto` | `diagnostics_only` |
| `media_session_clear` | `platform` | `read` | `none` | `media_session_clear` | off | off | `clearOsMediaSession` | `null` | `native_platform_ui` |
| `media_session_update` | `platform` | `read` | `none` | `media_session_update` | off | off | `updateOsMediaSession` | `null` | `native_platform_ui` |
| `move_block` | `entities` | `write` | `required` | `move_block` | `POST /api/entities/blocks/move` | `move_block` | `moveBlock` | `EntityMutationResultDto` | `core_write` |
| `move_entity` | `entities` | `write` | `optional` | `move_entity` | `POST /api/entities/move` | `move_entity` | `moveEntity` | `EntityDetailDto` | `core_write` |
| `move_folder` | `folders` | `write` | `none` | `move_folder` | `POST /api/folders/move` | off | `moveFolder` | `RenamedFolderDto` | `core_write` |
| `move_vault` | `vault` | `write` | `none` | `move_vault` | `POST /api/vaults/move` | off | `moveVault` | `VaultMutationResultDto` | `vault_lifecycle` |
| `move_vault_file` | `files` | `write` | `optional` | `move_vault_file` | `POST /api/files/move` | `move_vault_file` | `moveVaultFile` | `MovedVaultFileDto` | `core_write` |
| `open_external_url` | `platform` | `read` | `none` | `open_external_url` | off | off | `openExternalUrl` | `null` | `native_platform_ui` |
| `open_file_externally` | `platform` | `read` | `none` | `open_file_externally` | `POST /api/files/open-externally` | off | `openFileExternally` | `null` | `native_platform_ui` |
| `open_local_path_in_file_manager` | `platform` | `read` | `none` | `open_local_path_in_file_manager` | off | off | `openLocalPathInFileManager` | `null` | `native_platform_ui` |
| `open_vault` | `vault` | `write` | `none` | `open_vault` | `POST /api/vault/open` | `open_vault` | `openVault` | `VaultSnapshotDto` | `vault_lifecycle` |
| `open_vault_file` | `files` | `read` | `none` | `open_vault_file` | `POST /api/files/open` | `open_vault_file` | `openVaultFile` | `OpenedVaultFileDto` | `core_read` |
| `pick_file` | `platform` | `read` | `none` | `pick_file` | off | off | `pickFile` | `Option<String>` | `native_platform_ui` |
| `pick_files` | `platform` | `read` | `none` | `pick_files` | off | off | `pickFiles` | `Vec<String>` | `native_platform_ui` |
| `pick_folder` | `platform` | `read` | `none` | `pick_folder` | off | off | `pickFolder` | `Option<String>` | `native_platform_ui` |
| `plugin_batch_update_vault_file_tags` | `files` | `write` | `none` | `plugin_batch_update_vault_file_tags` | `POST /api/plugins/files/tags/batch-update` | off | `pluginBatchUpdateVaultFileTags` | `BatchUpdateVaultFileTagsResultDto` | `plugin_capability_gated` |
| `plugin_cache_clear` | `plugins` | `write` | `none` | `plugin_cache_clear` | `POST /api/plugins/cache/clear` | off | `pluginCacheClear` | `CacheClearReportDto` | `plugin_capability_gated` |
| `plugin_cache_delete` | `plugins` | `write` | `none` | `plugin_cache_delete` | `POST /api/plugins/cache/delete` | off | `pluginCacheDelete` | `CacheDeleteReportDto` | `plugin_capability_gated` |
| `plugin_cache_get` | `plugins` | `read` | `none` | `plugin_cache_get` | `POST /api/plugins/cache/get` | off | `pluginCacheGet` | `CacheGetResponseDto` | `plugin_capability_gated` |
| `plugin_cache_list` | `plugins` | `read` | `none` | `plugin_cache_list` | `POST /api/plugins/cache/list` | off | `pluginCacheList` | `CacheListDto` | `plugin_capability_gated` |
| `plugin_cache_put` | `plugins` | `write` | `none` | `plugin_cache_put` | `POST /api/plugins/cache/put` | off | `pluginCachePut` | `CacheEntryMetaDto` | `plugin_capability_gated` |
| `plugin_cache_stats` | `plugins` | `read` | `none` | `plugin_cache_stats` | `POST /api/plugins/cache/stats` | off | `pluginCacheStats` | `PluginCacheStatsDto` | `plugin_capability_gated` |
| `plugin_clear_logs` | `logging` | `write` | `none` | `plugin_clear_logs` | `POST /api/plugins/logs/clear` | off | `pluginClearLogs` | `LogSnapshotDto` | `plugin_capability_gated` |
| `plugin_clear_workspace_state` | `workspace` | `write` | `none` | `plugin_clear_workspace_state` | `POST /api/plugins/workspace-state/clear` | off | `pluginClearWorkspaceState` | `WorkspaceStateMutationDto` | `workspace_session_only` |
| `plugin_copy_folder` | `folders` | `write` | `none` | `plugin_copy_folder` | `POST /api/plugins/folders/copy` | off | `pluginCopyFolder` | `CopiedFolderDto` | `plugin_capability_gated` |
| `plugin_copy_vault_file` | `files` | `write` | `none` | `plugin_copy_vault_file` | `POST /api/plugins/files/copy` | off | `pluginCopyVaultFile` | `VaultFileEntryDto` | `plugin_capability_gated` |
| `plugin_create_binary_vault_file` | `files` | `write` | `none` | `plugin_create_binary_vault_file` | `POST /api/plugins/files/create-binary` | off | `pluginCreateBinaryVaultFile` | `VaultFileEntryDto` | `plugin_capability_gated` |
| `plugin_create_raw_text_file` | `files` | `write` | `none` | `plugin_create_raw_text_file` | `POST /api/plugins/files/create-raw-text` | off | `pluginCreateRawTextFile` | `RawTextFileDetailDto` | `plugin_capability_gated` |
| `plugin_delete_folder` | `folders` | `write` | `none` | `plugin_delete_folder` | `POST /api/plugins/folders/delete` | off | `pluginDeleteFolder` | `DeletedFolderDto` | `plugin_capability_gated` |
| `plugin_delete_secret` | `plugins` | `write` | `none` | `plugin_delete_secret` | off | off | `pluginDeleteSecret` | `bool` | `plugin_capability_gated` |
| `plugin_delete_vault_file` | `files` | `write` | `optional` | `plugin_delete_vault_file` | `POST /api/plugins/files/delete` | off | `pluginDeleteVaultFile` | `IndexStatsDto` | `plugin_capability_gated` |
| `plugin_get_lock_telemetry` | `diagnostics` | `read` | `none` | `plugin_get_lock_telemetry` | `POST /api/plugins/diagnostics/lock-telemetry` | off | `pluginGetLockTelemetry` | `LockTelemetrySnapshotDto` | `plugin_capability_gated` |
| `plugin_get_logs` | `logging` | `read` | `none` | `plugin_get_logs` | `POST /api/plugins/logs/get` | off | `pluginGetLogs` | `LogSnapshotDto` | `plugin_capability_gated` |
| `plugin_get_logs_since` | `logging` | `read` | `none` | `plugin_get_logs_since` | `POST /api/plugins/logs/since` | off | `pluginGetLogsSince` | `LogDeltaSnapshotDto` | `plugin_capability_gated` |
| `plugin_get_secret` | `plugins` | `read` | `none` | `plugin_get_secret` | off | off | `pluginGetSecret` | `Option<String>` | `plugin_capability_gated` |
| `plugin_get_sync_rules_for` | `files` | `read` | `none` | `plugin_get_sync_rules_for` | `POST /api/plugins/sync-rules` | off | `pluginGetSyncRulesFor` | `ResolvedSyncRules` | `plugin_capability_gated` |
| `plugin_get_system_thumbnail` | `system_fs` | `read` | `none` | `plugin_get_system_thumbnail` | off | off | `pluginGetSystemThumbnail` | `ThumbnailResolutionDto` | `desktop_host_only` |
| `plugin_get_vault_file_tags` | `files` | `read` | `none` | `plugin_get_vault_file_tags` | `POST /api/plugins/files/tags/get` | off | `pluginGetVaultFileTags` | `VaultFileTagDetailDto` | `plugin_capability_gated` |
| `plugin_get_vault_thumbnail` | `files` | `read` | `none` | `plugin_get_vault_thumbnail` | `POST /api/plugins/thumbnails/vault` | off | `pluginGetVaultThumbnail` | `ThumbnailResolutionDto` | `plugin_capability_gated` |
| `plugin_get_workspace_state` | `workspace` | `read` | `none` | `plugin_get_workspace_state` | `POST /api/plugins/workspace-state/get` | off | `pluginGetWorkspaceState` | `Option<WorkspaceStateEntryDto>` | `workspace_session_only` |
| `plugin_has_secret` | `plugins` | `read` | `none` | `plugin_has_secret` | off | off | `pluginHasSecret` | `bool` | `plugin_capability_gated` |
| `plugin_import_vault_file` | `files` | `write` | `none` | `plugin_import_vault_file` | off | off | `pluginImportVaultFile` | `VaultFileEntryDto` | `core_plugin_native_import` |
| `plugin_inspect_system_file_preview` | `system_fs` | `read` | `none` | `plugin_inspect_system_file_preview` | off | off | `pluginInspectSystemFilePreview` | `FilePreviewDto` | `desktop_host_only` |
| `plugin_inspect_vault_file_preview` | `files` | `read` | `none` | `plugin_inspect_vault_file_preview` | `POST /api/plugins/previews/vault` | off | `pluginInspectVaultFilePreview` | `FilePreviewDto` | `plugin_capability_gated` |
| `plugin_list_log_files` | `logging` | `read` | `none` | `plugin_list_log_files` | `POST /api/plugins/logs/files` | off | `pluginListLogFiles` | `Vec<LogFileSummaryDto>` | `plugin_capability_gated` |
| `plugin_list_vault_file_tags` | `files` | `read` | `none` | `plugin_list_vault_file_tags` | `POST /api/plugins/files/tags/list` | off | `pluginListVaultFileTags` | `VaultFileTagsListingDto` | `plugin_capability_gated` |
| `plugin_log_batch` | `logging` | `write` | `none` | `plugin_log_batch` | `POST /api/plugins/logs/batch` | off | `pluginLogBatch` | `LogBatchRecordResponseDto` | `plugin_capability_gated` |
| `plugin_log_event` | `logging` | `write` | `none` | `plugin_log_event` | `POST /api/plugins/logs/emit` | off | `pluginLogEvent` | `LogRecordResponseDto` | `plugin_capability_gated` |
| `plugin_move_folder` | `folders` | `write` | `none` | `plugin_move_folder` | `POST /api/plugins/folders/move` | off | `pluginMoveFolder` | `RenamedFolderDto` | `plugin_capability_gated` |
| `plugin_move_vault_file` | `files` | `write` | `optional` | `plugin_move_vault_file` | `POST /api/plugins/files/move` | off | `pluginMoveVaultFile` | `MovedVaultFileDto` | `plugin_capability_gated` |
| `plugin_probe_vault_media` | `files` | `read` | `none` | `plugin_probe_vault_media` | `POST /api/plugins/files/probe-media` | off | `pluginProbeVaultMedia` | `MediaProbeReportDto` | `plugin_capability_gated` |
| `plugin_read_log_file` | `logging` | `read` | `none` | `plugin_read_log_file` | `POST /api/plugins/logs/read-file` | off | `pluginReadLogFile` | `LogFileContentDto` | `plugin_capability_gated` |
| `plugin_read_vault_file_base64` | `files` | `read` | `none` | `plugin_read_vault_file_base64` | `POST /api/plugins/files/read-base64` | off | `pluginReadVaultFileBase64` | `VaultBinaryFileDto` | `plugin_capability_gated` |
| `plugin_rename_folder` | `folders` | `write` | `none` | `plugin_rename_folder` | `POST /api/plugins/folders/rename` | off | `pluginRenameFolder` | `RenamedFolderDto` | `plugin_capability_gated` |
| `plugin_reset_lock_telemetry` | `diagnostics` | `write` | `none` | `plugin_reset_lock_telemetry` | `POST /api/plugins/diagnostics/lock-telemetry/reset` | off | `pluginResetLockTelemetry` | `LockTelemetrySnapshotDto` | `plugin_capability_gated` |
| `plugin_resolve_system_file_open` | `system_fs` | `read` | `none` | `plugin_resolve_system_file_open` | off | off | `pluginResolveSystemFileOpen` | `ResolvedSystemFileOpenDto` | `desktop_host_only` |
| `plugin_resolve_system_thumbnail_token` | `system_fs` | `read` | `none` | `plugin_resolve_system_thumbnail_token` | off | off | `pluginResolveSystemThumbnailToken` | `ResolvedSystemThumbnailTokenDto` | `desktop_host_only` |
| `plugin_reveal_logs_directory` | `logging` | `read` | `none` | `plugin_reveal_logs_directory` | `POST /api/plugins/logs/reveal-dir` | off | `pluginRevealLogsDirectory` | `null` | `plugin_capability_gated` |
| `plugin_save_raw_text_file` | `files` | `write` | `required` | `plugin_save_raw_text_file` | `POST /api/plugins/files/save-raw-text` | off | `pluginSaveRawTextFile` | `RawTextFileDetailDto` | `plugin_capability_gated` |
| `plugin_save_workspace_state` | `workspace` | `write` | `none` | `plugin_save_workspace_state` | `POST /api/plugins/workspace-state/save` | off | `pluginSaveWorkspaceState` | `WorkspaceStateMutationDto` | `workspace_session_only` |
| `plugin_secret_storage_status` | `plugins` | `read` | `none` | `plugin_secret_storage_status` | off | off | `pluginSecretStorageStatus` | `CredentialStorageStatusDto` | `plugin_capability_gated` |
| `plugin_set_secret` | `plugins` | `write` | `none` | `plugin_set_secret` | off | off | `pluginSetSecret` | `CredentialStorageStatusDto` | `plugin_capability_gated` |
| `plugin_set_vault_file_tags` | `files` | `write` | `none` | `plugin_set_vault_file_tags` | `POST /api/plugins/files/tags/set` | off | `pluginSetVaultFileTags` | `VaultFileTagDetailDto` | `plugin_capability_gated` |
| `plugin_settings_get` | `settings` | `read` | `none` | `plugin_settings_get` | `POST /api/plugins/settings/get` | off | `pluginSettingsGet` | `SettingsReadResultDto` | `plugin_capability_gated` |
| `plugin_settings_remove` | `settings` | `write` | `none` | `plugin_settings_remove` | `POST /api/plugins/settings/remove` | off | `pluginSettingsRemove` | `SettingsScopeSnapshotDto` | `plugin_capability_gated` |
| `plugin_settings_set` | `settings` | `write` | `none` | `plugin_settings_set` | `POST /api/plugins/settings/set` | off | `pluginSettingsSet` | `SettingsScopeSnapshotDto` | `plugin_capability_gated` |
| `plugin_settings_set_batch` | `settings` | `write` | `none` | `plugin_settings_set_batch` | `POST /api/plugins/settings/set-batch` | off | `pluginSettingsSetBatch` | `SettingsScopeSnapshotDto` | `plugin_capability_gated` |
| `plugin_system_fs_cancel_job` | `system_fs` | `write` | `none` | `plugin_system_fs_cancel_job` | off | off | `pluginSystemFsCancelJob` | `boolean` | `desktop_host_only` |
| `plugin_system_fs_compress_entries` | `system_fs` | `write` | `none` | `plugin_system_fs_compress_entries` | off | off | `pluginSystemFsCompressEntries` | `SystemFsEntryDto` | `desktop_host_only` |
| `plugin_system_fs_copy_entries` | `system_fs` | `write` | `none` | `plugin_system_fs_copy_entries` | off | off | `pluginSystemFsCopyEntries` | `Vec<SystemFsBatchOutcomeDto>` | `desktop_host_only` |
| `plugin_system_fs_create_directory` | `system_fs` | `write` | `none` | `plugin_system_fs_create_directory` | off | off | `pluginSystemFsCreateDirectory` | `SystemFsEntryDto` | `desktop_host_only` |
| `plugin_system_fs_create_file` | `system_fs` | `write` | `none` | `plugin_system_fs_create_file` | off | off | `pluginSystemFsCreateFile` | `SystemFsEntryDto` | `desktop_host_only` |
| `plugin_system_fs_create_symlink` | `system_fs` | `write` | `none` | `plugin_system_fs_create_symlink` | off | off | `pluginSystemFsCreateSymlink` | `SystemFsEntryDto` | `desktop_host_only` |
| `plugin_system_fs_delete_permanently` | `system_fs` | `write` | `none` | `plugin_system_fs_delete_permanently` | off | off | `pluginSystemFsDeletePermanently` | `null` | `desktop_host_only` |
| `plugin_system_fs_eject_device` | `system_fs` | `write` | `none` | `plugin_system_fs_eject_device` | off | off | `pluginSystemFsEjectDevice` | `null` | `desktop_host_only` |
| `plugin_system_fs_empty_trash` | `system_fs` | `write` | `none` | `plugin_system_fs_empty_trash` | off | off | `pluginSystemFsEmptyTrash` | `null` | `desktop_host_only` |
| `plugin_system_fs_extract_archive` | `system_fs` | `write` | `none` | `plugin_system_fs_extract_archive` | off | off | `pluginSystemFsExtractArchive` | `SystemFsExtractResultDto` | `desktop_host_only` |
| `plugin_system_fs_get_capabilities` | `system_fs` | `read` | `none` | `plugin_system_fs_get_capabilities` | off | off | `pluginSystemFsGetCapabilities` | `SystemFsCapabilitiesDto` | `desktop_host_only` |
| `plugin_system_fs_get_disk_space` | `system_fs` | `read` | `none` | `plugin_system_fs_get_disk_space` | off | off | `pluginSystemFsGetDiskSpace` | `SystemDiskSpaceDto` | `desktop_host_only` |
| `plugin_system_fs_list_devices` | `system_fs` | `read` | `none` | `plugin_system_fs_list_devices` | off | off | `pluginSystemFsListDevices` | `Vec<SystemDeviceEntryDto>` | `desktop_host_only` |
| `plugin_system_fs_list_directory` | `system_fs` | `read` | `none` | `plugin_system_fs_list_directory` | off | off | `pluginSystemFsListDirectory` | `SystemDirListingDto` | `desktop_host_only` |
| `plugin_system_fs_list_open_with_apps` | `system_fs` | `read` | `none` | `plugin_system_fs_list_open_with_apps` | off | off | `pluginSystemFsListOpenWithApps` | `Vec<SystemAppInfoDto>` | `desktop_host_only` |
| `plugin_system_fs_list_places` | `system_fs` | `read` | `none` | `plugin_system_fs_list_places` | off | off | `pluginSystemFsListPlaces` | `Vec<SystemPlaceEntryDto>` | `desktop_host_only` |
| `plugin_system_fs_list_recents` | `system_fs` | `read` | `none` | `plugin_system_fs_list_recents` | off | off | `pluginSystemFsListRecents` | `Vec<SystemFsEntryDto>` | `desktop_host_only` |
| `plugin_system_fs_list_trash` | `system_fs` | `read` | `none` | `plugin_system_fs_list_trash` | off | off | `pluginSystemFsListTrash` | `Vec<SystemTrashEntryDto>` | `desktop_host_only` |
| `plugin_system_fs_measure_directory_size` | `system_fs` | `read` | `none` | `plugin_system_fs_measure_directory_size` | off | off | `pluginSystemFsMeasureDirectorySize` | `SystemDirectorySizeDto` | `desktop_host_only` |
| `plugin_system_fs_mount_device` | `system_fs` | `write` | `none` | `plugin_system_fs_mount_device` | off | off | `pluginSystemFsMountDevice` | `SystemDeviceEntryDto` | `desktop_host_only` |
| `plugin_system_fs_move_entries` | `system_fs` | `write` | `none` | `plugin_system_fs_move_entries` | off | off | `pluginSystemFsMoveEntries` | `Vec<SystemFsBatchOutcomeDto>` | `desktop_host_only` |
| `plugin_system_fs_open_terminal` | `system_fs` | `write` | `none` | `plugin_system_fs_open_terminal` | off | off | `pluginSystemFsOpenTerminal` | `null` | `desktop_host_only` |
| `plugin_system_fs_open_with_app` | `system_fs` | `write` | `none` | `plugin_system_fs_open_with_app` | off | off | `pluginSystemFsOpenWithApp` | `null` | `desktop_host_only` |
| `plugin_system_fs_rename_entry` | `system_fs` | `write` | `none` | `plugin_system_fs_rename_entry` | off | off | `pluginSystemFsRenameEntry` | `SystemFsEntryDto` | `desktop_host_only` |
| `plugin_system_fs_restore_trash_entries` | `system_fs` | `write` | `none` | `plugin_system_fs_restore_trash_entries` | off | off | `pluginSystemFsRestoreTrashEntries` | `null` | `desktop_host_only` |
| `plugin_system_fs_search_directory` | `system_fs` | `read` | `none` | `plugin_system_fs_search_directory` | off | off | `pluginSystemFsSearchDirectory` | `Vec<SystemFsEntryDto>` | `desktop_host_only` |
| `plugin_system_fs_set_default_app` | `system_fs` | `write` | `none` | `plugin_system_fs_set_default_app` | off | off | `pluginSystemFsSetDefaultApp` | `SystemDefaultAppDto` | `desktop_host_only` |
| `plugin_system_fs_set_executable` | `system_fs` | `write` | `none` | `plugin_system_fs_set_executable` | off | off | `pluginSystemFsSetExecutable` | `SystemFsEntryDto` | `desktop_host_only` |
| `plugin_system_fs_set_permissions` | `system_fs` | `write` | `none` | `plugin_system_fs_set_permissions` | off | off | `pluginSystemFsSetPermissions` | `SystemFsEntryDto` | `desktop_host_only` |
| `plugin_system_fs_stat_path` | `system_fs` | `read` | `none` | `plugin_system_fs_stat_path` | off | off | `pluginSystemFsStatPath` | `SystemFsEntryDto` | `desktop_host_only` |
| `plugin_system_fs_trash_entries` | `system_fs` | `write` | `none` | `plugin_system_fs_trash_entries` | off | off | `pluginSystemFsTrashEntries` | `Vec<String>` | `desktop_host_only` |
| `plugin_system_fs_unmount_device` | `system_fs` | `write` | `none` | `plugin_system_fs_unmount_device` | off | off | `pluginSystemFsUnmountDevice` | `null` | `desktop_host_only` |
| `plugin_system_fs_unwatch_devices` | `system_fs` | `write` | `none` | `plugin_system_fs_unwatch_devices` | off | off | `pluginSystemFsUnwatchDevices` | `boolean` | `desktop_host_only` |
| `plugin_system_fs_unwatch_directory` | `system_fs` | `write` | `none` | `plugin_system_fs_unwatch_directory` | off | off | `pluginSystemFsUnwatchDirectory` | `boolean` | `desktop_host_only` |
| `plugin_system_fs_watch_devices` | `system_fs` | `write` | `none` | `plugin_system_fs_watch_devices` | off | off | `pluginSystemFsWatchDevices` | `string` | `desktop_host_only` |
| `plugin_system_fs_watch_directory` | `system_fs` | `write` | `none` | `plugin_system_fs_watch_directory` | off | off | `pluginSystemFsWatchDirectory` | `string` | `desktop_host_only` |
| `probe_system_file_grant_media` | `system_fs` | `read` | `none` | `probe_system_file_grant_media` | off | off | `probeSystemFileGrantMedia` | `MediaProbeReportDto` | `desktop_host_only` |
| `probe_vault_media` | `files` | `read` | `none` | `probe_vault_media` | `POST /api/files/probe-media` | off | `probeVaultMedia` | `MediaProbeReportDto` | `core_read` |
| `purge_document_history` | `history` | `write` | `none` | `purge_document_history` | `POST /api/history/purge-document` | off | `purgeDocumentHistory` | `PurgeHistoryResultDto` | `privileged_history_purge` |
| `purge_vault_history` | `history` | `write` | `none` | `purge_vault_history` | `POST /api/history/purge-vault` | off | `purgeVaultHistory` | `PurgeHistoryResultDto` | `privileged_history_purge` |
| `query_vault` | `entities` | `read` | `none` | `query_vault` | `POST /api/query` | `query_vault` | `queryVault` | `QueryResultDto` | `core_read` |
| `read_clipboard_fingerprint` | `platform` | `read` | `none` | `read_clipboard_fingerprint` | off | off | `readClipboardFingerprint` | `OsClipboardFingerprintDto` | `native_platform_ui` |
| `read_clipboard_snapshot` | `platform` | `read` | `none` | `read_clipboard_snapshot` | off | off | `readClipboardSnapshot` | `OsClipboardSnapshotDto` | `native_platform_ui` |
| `read_system_file_grant_base64` | `system_fs` | `read` | `none` | `read_system_file_grant_base64` | off | off | `readSystemFileGrantBase64` | `SystemFileBinaryDto` | `desktop_host_only` |
| `read_system_file_grant_companion_subtitle` | `system_fs` | `read` | `none` | `read_system_file_grant_companion_subtitle` | off | off | `readSystemFileGrantCompanionSubtitle` | `SystemFileBinaryDto \| null` | `desktop_host_only` |
| `read_vault_file_base64` | `files` | `read` | `none` | `read_vault_file_base64` | `POST /api/files/read-base64` | off | `readVaultFileBase64` | `VaultBinaryFileDto` | `core_read` |
| `rebuild_index` | `index` | `write` | `none` | `rebuild_index` | `POST /api/index/rebuild` | `rebuild_index` | `rebuildIndex` | `IndexStatsDto` | `core_write` |
| `reload_external_plugins` | `plugins` | `write` | `none` | `reload_external_plugins` | `POST /api/plugins/reload` | off | `reloadExternalPlugins` | `PluginDescriptorDto[]` | `privileged_trust_mutation` |
| `remove_entity_field` | `entities` | `write` | `required` | `remove_entity_field` | `POST /api/entities/fields/remove` | `remove_entity_field` | `removeEntityField` | `EntityMutationResultDto` | `core_write` |
| `remove_vault_from_list` | `vault` | `write` | `none` | `remove_vault_from_list` | `POST /api/vaults/remove` | off | `removeVaultFromList` | `VaultRegistrySnapshotDto` | `vault_lifecycle` |
| `rename_folder` | `folders` | `write` | `none` | `rename_folder` | `POST /api/folders/rename` | `rename_folder` | `renameFolder` | `RenamedFolderDto` | `core_write` |
| `rename_vault` | `vault` | `write` | `none` | `rename_vault` | `POST /api/vaults/rename` | off | `renameVault` | `VaultMutationResultDto` | `vault_lifecycle` |
| `repair_index` | `index` | `write` | `none` | `repair_index` | `POST /api/index/repair` | `repair_index` | `repairIndex` | `IndexRepairReportDto` | `core_write` |
| `reset_lock_telemetry` | `diagnostics` | `write` | `none` | `reset_lock_telemetry` | `POST /api/diagnostics/lock-telemetry/reset` | off | `resetLockTelemetry` | `LockTelemetrySnapshotDto` | `diagnostics_only` |
| `resolve_sync_conflict` | `sync` | `write` | `optional` | `resolve_sync_conflict` | `POST /api/sync/conflicts/resolve` | off | `resolveSyncConflict` | `ResolveSyncConflictResultDto` | `core_write` |
| `restore_document_version` | `history` | `write` | `optional` | `restore_document_version` | `POST /api/history/restore` | `restore_document_version` | `restoreDocumentVersion` | `RestoreDocumentVersionResultDto` | `core_write` |
| `reveal_file_in_explorer` | `platform` | `read` | `none` | `reveal_file_in_explorer` | `POST /api/files/reveal` | off | `revealFileInExplorer` | `null` | `native_platform_ui` |
| `reveal_vault_in_explorer` | `platform` | `read` | `none` | `reveal_vault_in_explorer` | `POST /api/vaults/reveal` | off | `revealVaultInExplorer` | `null` | `native_platform_ui` |
| `revoke_system_file_grant` | `system_fs` | `write` | `none` | `revoke_system_file_grant` | off | off | `revokeSystemFileGrant` | `boolean` | `desktop_host_only` |
| `save_entity` | `entities` | `write` | `required` | `save_entity` | `POST /api/entities/save` | `save_entity` | `saveEntity` | `EntityDetailDto` | `core_write` |
| `save_file` | `platform` | `read` | `none` | `save_file` | off | off | `saveFile` | `Option<String>` | `native_platform_ui` |
| `save_raw_nom` | `entities` | `write` | `required` | `save_raw_nom` | `POST /api/entities/save-raw` | `save_raw_nom` | `saveRawNom` | `EntityDetailDto` | `core_write` |
| `save_raw_nom_file` | `entities` | `write` | `required` | `save_raw_nom_file` | `POST /api/entities/save-raw-file` | off | `saveRawNomFile` | `RawNomSaveResultDto` | `core_write` |
| `save_raw_text_file` | `files` | `write` | `required` | `save_raw_text_file` | `POST /api/files/save-raw-text` | `save_raw_text_file` | `saveRawTextFile` | `RawTextFileDetailDto` | `core_write` |
| `save_shell_workspace_state` | `workspace` | `write` | `none` | `save_shell_workspace_state` | `POST /api/workspace-state/shell` | off | `saveShellWorkspaceState` | `WorkspaceStateMutationDto` | `workspace_session_only` |
| `save_workspace_state_batch` | `workspace` | `write` | `none` | `save_workspace_state_batch` | `POST /api/workspace-state/batch` | off | `saveWorkspaceStateBatch` | `WorkspaceStateMutationDto` | `workspace_session_only` |
| `set_allow_external_plugins` | `plugins` | `write` | `none` | `set_allow_external_plugins` | `POST /api/plugins/external-allowed` | off | `setAllowExternalPlugins` | `Vec<PluginDescriptorDto>` | `privileged_trust_mutation` |
| `set_entity_field` | `entities` | `write` | `required` | `set_entity_field` | `POST /api/entities/fields/set` | `set_entity_field` | `setEntityField` | `EntityMutationResultDto` | `core_write` |
| `set_file_handler` | `files` | `write` | `none` | `set_file_handler` | `POST /api/file-handlers/set` | off | `setFileHandler` | `Vec<FileHandlerPreferenceDto>` | `privileged_config_mutation` |
| `set_global_wasm_enabled` | `plugins` | `write` | `none` | `set_global_wasm_enabled` | `POST /api/plugins/wasm-enabled` | off | `setGlobalWasmEnabled` | `Vec<PluginDescriptorDto>` | `privileged_trust_mutation` |
| `set_link_handler` | `files` | `write` | `none` | `set_link_handler` | `POST /api/link-handlers/set` | off | `setLinkHandler` | `Vec<LinkHandlerPreferenceDto>` | `privileged_config_mutation` |
| `set_plugin_enabled` | `plugins` | `write` | `none` | `set_plugin_enabled` | `POST /api/plugins/enabled` | off | `setPluginEnabled` | `PluginDescriptorDto` | `privileged_trust_mutation` |
| `set_plugin_host_permissions` | `plugins` | `write` | `none` | `set_plugin_host_permissions` | `POST /api/plugins/host-permissions` | off | `setPluginHostPermissions` | `PluginDescriptorDto` | `privileged_trust_mutation` |
| `set_plugin_wasm_approval` | `plugins` | `write` | `none` | `set_plugin_wasm_approval` | `POST /api/plugins/wasm-approval` | off | `setPluginWasmApproval` | `PluginDescriptorDto` | `privileged_trust_mutation` |
| `set_vault_file_tags` | `files` | `write` | `none` | `set_vault_file_tags` | `POST /api/files/tags/set` | `set_vault_file_tags` | `setVaultFileTags` | `VaultFileTagDetailDto` | `core_write` |
| `set_vault_path` | `vault` | `write` | `none` | `set_vault_path` | `POST /api/runtime/vault-path` | off | `setVaultPath` | `RuntimeStatusDto` | `vault_lifecycle` |
| `settings_get` | `settings` | `read` | `none` | `settings_get` | `POST /api/settings/get` | off | `settingsGet` | `SettingsReadResultDto` | `core_read` |
| `settings_remove` | `settings` | `write` | `none` | `settings_remove` | `POST /api/settings/remove` | off | `settingsRemove` | `SettingsScopeSnapshotDto` | `privileged_config_mutation` |
| `settings_reset_scope` | `settings` | `write` | `none` | `settings_reset_scope` | `POST /api/settings/reset-scope` | off | `settingsResetScope` | `SettingsScopeSnapshotDto` | `privileged_config_mutation` |
| `settings_set` | `settings` | `write` | `none` | `settings_set` | `POST /api/settings/set` | off | `settingsSet` | `SettingsScopeSnapshotDto` | `privileged_config_mutation` |
| `settings_set_batch` | `settings` | `write` | `none` | `settings_set_batch` | `POST /api/settings/set-batch` | off | `settingsSetBatch` | `SettingsScopeSnapshotDto` | `privileged_config_mutation` |
| `start_server` | `vault` | `write` | `none` | `start_server` | `POST /api/server/start` | off | `startServer` | `ServerStatusDto` | `desktop_server_control` |
| `step_system_file_grant_sibling` | `system_fs` | `read` | `none` | `step_system_file_grant_sibling` | off | off | `stepSystemFileGrantSibling` | `ResolvedSystemFileOpenDto` | `desktop_host_only` |
| `stop_server` | `vault` | `write` | `none` | `stop_server` | `POST /api/server/stop` | off | `stopServer` | `ServerStatusDto` | `desktop_server_control` |
| `test_webdav_connection` | `sync` | `read` | `none` | `test_webdav_connection` | `POST /api/sync/webdav/test` | off | `testWebdavConnection` | `WebDavConnectionTestResultDto` | `core_read` |
| `trigger_sync` | `sync` | `write` | `none` | `trigger_sync` | `POST /api/sync/trigger` | off | `triggerSync` | `SyncCycleSummaryDto` | `core_write` |
| `trim_memory` | `vault` | `write` | `none` | `trim_memory` | `POST /api/runtime/trim-memory` | off | `trimMemory` | `MemoryTrimReportDto` | `runtime_maintenance` |
| `update_block` | `entities` | `write` | `required` | `update_block` | `POST /api/entities/blocks/update` | `update_block` | `updateBlock` | `EntityMutationResultDto` | `core_write` |
| `validate_raw_nom` | `entities` | `read` | `none` | `validate_raw_nom` | `POST /api/entities/validate-raw` | off | `validateRawNom` | `RawNomValidationDto` | `core_read` |
| `window_close` | `window` | `write` | `none` | `window_close` | off | off | `closeWindow` | `null` | `native_platform_ui` |
| `window_get_state` | `window` | `read` | `none` | `window_get_state` | off | off | `getWindowState` | `WindowStateDto` | `native_platform_ui` |
| `window_minimize` | `window` | `write` | `none` | `window_minimize` | off | off | `minimizeWindow` | `null` | `native_platform_ui` |
| `window_set_fullscreen` | `window` | `write` | `none` | `window_set_fullscreen` | off | off | `setWindowFullscreen` | `WindowStateDto` | `native_platform_ui` |
| `window_start_dragging` | `window` | `write` | `none` | `window_start_dragging` | off | off | `startWindowDragging` | `null` | `native_platform_ui` |
| `window_toggle_maximize` | `window` | `write` | `none` | `window_toggle_maximize` | off | off | `toggleMaximizeWindow` | `WindowStateDto` | `native_platform_ui` |
| `write_clipboard_files` | `platform` | `write` | `none` | `write_clipboard_files` | off | off | `writeClipboardFiles` | `boolean` | `native_platform_ui` |
| `write_clipboard_image` | `platform` | `write` | `none` | `write_clipboard_image` | off | off | `writeClipboardImage` | `boolean` | `native_platform_ui` |
| `write_clipboard_text` | `platform` | `write` | `none` | `write_clipboard_text` | off | off | `writeClipboardText` | `boolean` | `native_platform_ui` |
