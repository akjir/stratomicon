// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared transport-agnostic, entity-blind wire DTOs and [`CoreBridge`] adapter converting between
//! JSON payloads and `stratomicon-core`'s [`stratomicon_core::CoreApi`] across `stratomicon-app`
//! (Tauri IPC) and `stratomicon-server` (HTTP REST, SSE, MCP).

#![forbid(unsafe_code)]

mod bridge;
mod config;
mod entities;
mod events;
mod files;
mod logging;
mod nom_ast;
mod plugins;
mod ruleset_schema;
mod ruleset_validation;
mod vault;
mod workspace_state;

use serde::Serialize;

pub use crate::bridge::{CoreBridge, CoreBridgeError};
pub use crate::config::{
    config_section_to_json, config_value_to_json, json_to_config_value, ConfigScopeDto,
    ConfigSnapshotDto,
};
pub use crate::entities::{
    BacklinkEntryDto, CreateEntityRequestDto, EntityDetailDto, EntityFilterDto, EntitySummaryDto,
    IndexStatsDto, NomDiagnosticDto, OutgoingLinkEntryDto, RawNomSaveResultDto,
    RawNomValidationDto,
};
pub use crate::events::{CoreEventDto, CoreEventEnvelopeDto};
pub use crate::files::{
    ConditionalBinaryResponse, DeletedFolderDto, FileHandlerPluginOptionDto,
    FileHandlerPreferenceDto, MovedVaultFileDto, OpenedVaultFileDto, RawTextFileDetailDto,
    RenamedFolderDto, VaultBinaryFileDto, VaultFileEntryDto,
};
pub use crate::logging::{LogLineEntryDto, LogMetadataDto, LogRecordResponseDto, LogSnapshotDto};
pub use crate::nom_ast::{
    DeletedBlockRecordDto, NomArgTokenDto, NomBlockDto, NomBlockMemberDto, NomEntityDto,
    NomFieldDto, NomFileDto,
};
pub use crate::plugins::PluginDescriptorDto;
pub use crate::ruleset_schema::{
    ActiveSchemaDto, ArgSlotRuleDto, BlockRefBoundDto, BlockRuleDto, DefaultValueDto,
    EntityRuleDto, FieldRuleDto, FloatRangeDto, IntRangeDto, LengthRangeDto, RulesetMetaDto,
    SubBlockRuleDto, TargetSelectorDto, WildcardFieldRuleDto,
};
pub use crate::ruleset_validation::{
    CompileErrorDto, EntityValidationStatusDto, ValidationDiagnosticDto, ValidationReportDto,
};
pub use crate::vault::{
    build_server_status, MemoryTrimReportDto, RuntimeStatusDto, ServerStatusDto, VaultEntryDto,
    VaultMutationResultDto, VaultRegistrySnapshotDto, VaultSnapshotDto,
};
pub use crate::workspace_state::{
    WorkspaceStateBatchUpdateDto, WorkspaceStateEntryDto, WorkspaceStateMutationDto,
    WorkspaceStatePayloadDto, WorkspaceStateSnapshotDto,
};

/// Sanitized JSON wire error envelope shared by Tauri IPC and HTTP REST boundaries.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ErrorEnvelopeDto {
    /// Stable machine-readable error code.
    pub code: &'static str,
    /// Sanitized Sentence-case message safe to expose to clients.
    pub message: String,
}
