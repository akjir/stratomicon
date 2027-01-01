// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared transport-agnostic, entity-blind wire DTOs and [`CoreBridge`] adapter converting between
//! JSON payloads and `stratomicon-core`'s [`stratomicon_core::CoreApi`] across `stratomicon-app`
//! (Tauri IPC) and `stratomicon-server` (HTTP REST, SSE, MCP).

#![forbid(unsafe_code)]

mod bridge;
mod cache;
mod change_groups;
mod contract;
mod entities;
mod entity_patches;
mod events;
mod files;
mod history;
mod logging;
mod media_probe;
mod nom_ast;
mod plugins;
mod query;
mod ruleset_schema;
mod ruleset_validation;
mod settings;
mod sync;
mod telemetry;
mod thumbnails;
mod vault;
mod workspace_state;

use serde::{Deserialize, Serialize};
use stratomicon_core::CoreError;
pub use stratomicon_core::StorageRoots;

pub use crate::bridge::{CoreBridge, CoreBridgeError};
pub use crate::cache::{
    parse_cache_clear_scope, parse_cache_scope, CacheClearReportDto, CacheClearRequestDto,
    CacheDeleteReportDto, CacheEntryDto, CacheEntryMetaDto, CacheGetResponseDto, CacheListDto,
    CacheStatsDto, PluginCacheClearRequestDto, PluginCacheDeleteRequestDto,
    PluginCacheGetRequestDto, PluginCacheListRequestDto, PluginCachePartitionStatsDto,
    PluginCachePutRequestDto, PluginCacheStatsDto, PluginCacheStatsRequestDto,
};
pub use crate::change_groups::{
    BeginChangeGroupRequestDto, ChangeGroupEntryDto, ChangeGroupSummaryDto,
};
pub use crate::contract::{
    load_api_contract, ApiCategory, ApiCommandContract, ApiContract, ApiContractError,
    ApiErrorCodeContract, ApiTransportsContract, AuxiliaryEndpointContract, CoreBridgeContract,
    FrontendTransportContract, HttpTransportContract, McpTransportContract, OccPolicy,
    TauriTransportContract, API_CONTRACT_JSON,
};
pub use crate::entities::{
    BacklinkEntryDto, CreateEntityRequestDto, EntityDetailDto, EntityFilterDto, EntityPageDto,
    EntitySummaryDto, IndexHealthSnapshotDto, IndexRepairReportDto, IndexStatsDto,
    LinkGraphDirectionDto, LinkGraphDto, LinkGraphEdgeDto, LinkGraphNodeDto, LinkGraphRequestDto,
    LinkGraphUnresolvedLinkDto, NomDiagnosticDto, OutgoingLinkEntryDto, RawNomSaveResultDto,
    RawNomValidationDto,
};
pub use crate::entity_patches::{
    AppendBlockRequestDto, BlockUpdatePatchDto, DeleteBlockRequestDto, EntityMutationResultDto,
    InsertBlockAfterRequestDto, MoveBlockRequestDto, NewBlockInputDto, RemoveEntityFieldRequestDto,
    SetEntityFieldRequestDto, UpdateBlockRequestDto,
};
pub use crate::events::{CoreEventDto, CoreEventEnvelopeDto};
pub use crate::files::{
    BatchFileTagFailureDto, BatchUpdateVaultFileTagsResultDto, ConditionalBinaryResponse,
    CopiedFolderDto, DeletedFolderDto, FileHandlerPluginOptionDto, FileHandlerPreferenceDto,
    LinkHandlerPluginOptionDto, LinkHandlerPreferenceDto, MovedVaultFileDto, OpenedVaultFileDto,
    RawTextFileDetailDto, RenamedFolderDto, VaultBinaryFileDto, VaultFileEntryDto,
    VaultFileFilterDto, VaultFilePageDto, VaultFileTagDetailDto, VaultFileTagFilterDto,
    VaultFileTagSummaryDto, VaultFileTagsListingDto, VaultTagCountDto,
};
pub use crate::history::{
    DocumentHistoryListDto, HistoryEntryMetaDto, HistorySnapshotDto, ListDocumentHistoryRequestDto,
    PurgeDocumentHistoryRequestDto, PurgeHistoryResultDto, RestoreDocumentVersionRequestDto,
    RestoreDocumentVersionResultDto,
};
pub use crate::logging::{
    normalize_json_log_fields, LogBatchRecordResponseDto, LogDeltaSnapshotDto, LogFileContentDto,
    LogFileSummaryDto, LogLineEntryDto, LogMetadataDto, LogRecordResponseDto, LogSnapshotDto,
    PluginLogBatchEntryDto, MAX_LOG_FIELD_KEY_BYTES,
};
pub use crate::media_probe::{
    MediaProbeAudioTrackDto, MediaProbeImageInfoDto, MediaProbeReportDto, MediaProbeVideoTrackDto,
};
pub use crate::nom_ast::{
    DeletedBlockRecordDto, NomArgTokenDto, NomBlockDto, NomBlockMemberDto, NomEntityDto,
    NomFieldDto, NomFileDto,
};
pub use crate::plugins::{PluginDescriptorDto, PluginSecretScopeDto};
pub use crate::query::{
    BlockFieldProjectionDto, BlockQueryHitDto, EntityQueryHitDto, FieldFilterOpDto,
    ProjectedBlockFieldsDto, QueryComparisonOpDto, QueryFilterDto, QueryPaginationDto,
    QueryResultDto, QueryResultItemDto, QuerySortByDto, QuerySortDirectionDto, QuerySortDto,
    QueryTargetDto, QueryValueDto, VaultQueryDto,
};
pub use crate::ruleset_schema::{
    ActiveSchemaDto, ArgSlotRuleDto, BlockRefBoundDto, BlockRuleDto, DefaultValueDto,
    EntityRuleDto, FieldRuleDto, FloatRangeDto, IntRangeDto, LengthRangeDto, RulesetMetaDto,
    SubBlockRuleDto, TargetSelectorDto, WildcardFieldRuleDto,
};
pub use crate::ruleset_validation::{
    CompileErrorDto, EntityValidationStatusDto, ValidationDiagnosticDto, ValidationReportDto,
};
pub use crate::settings::{
    convert_settings_batch_entries, json_to_settings_value, parse_settings_bucket,
    parse_settings_read_view, settings_value_to_json, PluginSettingsGetRequestDto,
    PluginSettingsRemoveRequestDto, PluginSettingsSetBatchRequestDto, PluginSettingsSetRequestDto,
    SettingsBatchEntryDto, SettingsGetRequestDto, SettingsReadResultDto, SettingsRemoveRequestDto,
    SettingsResetScopeRequestDto, SettingsScopeDto, SettingsScopeSnapshotDto,
    SettingsSetBatchRequestDto, SettingsSetRequestDto, SettingsSnapshotDto,
    SettingsTierSnapshotDto,
};
pub use crate::sync::{
    ConfigureWebDavSyncRequestDto, ConflictKindDto, CredentialStorageBackendDto,
    CredentialStorageStatusDto, DeletionResolutionDto, ResolveSyncConflictRequestDto,
    ResolveSyncConflictResultDto, SyncBlockMergeChoiceDto, SyncConflictBlockDiffDto,
    SyncConflictBlockStatusDto, SyncConflictDetailDto, SyncConflictReportDto,
    SyncConflictResolutionStrategyDto, SyncConflictSideSnapshotDto, SyncCycleSummaryDto,
    SyncStatusDto, TestWebDavConnectionRequestDto, WebDavConnectionTestResultDto,
    WebDavSyncConfigDto, WebDavSyncModeDto,
};
pub use crate::telemetry::{
    LockAccessKind, LockOperationStatsDto, LockStatsDto, LockTelemetryRecorder,
    LockTelemetrySnapshotDto, CONTENTION_THRESHOLD_20MS_NS, CONTENTION_THRESHOLD_5MS_NS,
    LOCK_TELEMETRY_WINDOW_CAPACITY, OPERATION_TELEMETRY_WINDOW_CAPACITY,
};
pub use crate::thumbnails::{
    parse_thumbnail_bucket, ConditionalThumbnailResponse, FilePreviewDto, PreviewMetadataItemDto,
    SystemThumbnailContext, ThumbnailCacheStatsDto, ThumbnailClearReportDto,
    ThumbnailResolutionDto,
};
pub use crate::vault::{
    build_server_status, ExternalPluginLoadErrorDto, MemoryTrimReportDto, RuntimeStatusDto,
    ServerStatusDto, VaultEntryDto, VaultMutationResultDto, VaultRegistrySnapshotDto,
    VaultSnapshotDto,
};
pub use crate::workspace_state::{
    WorkspaceStateBatchUpdateDto, WorkspaceStateEntryDto, WorkspaceStateMutationDto,
    WorkspaceStatePayloadDto, WorkspaceStateSnapshotDto,
};

/// Structured optimistic-concurrency conflict metadata flattened onto `revision_conflict` errors.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionConflictDetailsDto {
    /// Current canonical `sha256:<64-lowercase-hex>` revision on disk, or `None` when deleted.
    pub current_revision: Option<String>,
    /// Canonical `sha256:<64-lowercase-hex>` revision expected by the caller.
    pub expected_revision: String,
}

/// Sanitized JSON wire error envelope shared by Tauri IPC, HTTP REST, and MCP error payloads.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorEnvelopeDto {
    /// Stable machine-readable error code.
    pub code: &'static str,
    /// Structured conflict revisions present only on `revision_conflict` responses.
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub conflict: Option<RevisionConflictDetailsDto>,
    /// Sanitized Sentence-case message safe to expose to clients.
    pub message: String,
}

impl ErrorEnvelopeDto {
    /// Constructs a sanitized wire error envelope without conflict revision metadata.
    #[must_use]
    pub const fn new(code: &'static str, message: String) -> Self {
        Self {
            code,
            conflict: None,
            message,
        }
    }

    /// Constructs a sanitized wire error envelope from a [`CoreError`], preserving structured
    /// `expectedRevision` and `currentRevision` fields for [`CoreError::RevisionConflict`].
    #[must_use]
    pub fn from_core_error(error: &CoreError) -> Self {
        let conflict = match error {
            CoreError::RevisionConflict {
                current_revision,
                expected_revision,
                ..
            } => Some(RevisionConflictDetailsDto {
                current_revision: current_revision.clone(),
                expected_revision: expected_revision.clone(),
            }),
            _ => None,
        };
        Self {
            code: error.code(),
            conflict,
            message: error.to_string(),
        }
    }
}
