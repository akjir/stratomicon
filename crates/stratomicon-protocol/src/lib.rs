// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared transport-agnostic, entity-blind wire DTOs and [`CoreBridge`] adapter converting between
//! JSON payloads and `stratomicon-core`'s [`stratomicon_core::CoreApi`] across `stratomicon-app`
//! (Tauri IPC) and `stratomicon-server` (HTTP REST, SSE, MCP).

#![forbid(unsafe_code)]

use serde::Serialize;

mod bridge;
mod config;
mod entities;
mod events;
mod files;
mod logging;
mod plugins;
mod ruleset;
mod vault;

/// Sanitized JSON wire error envelope shared by Tauri IPC and HTTP REST boundaries.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ErrorEnvelopeDto {
    /// Stable machine-readable error code.
    pub code: &'static str,
    /// Sanitized Sentence-case message safe to expose to clients.
    pub message: String,
}

pub use bridge::{CoreBridge, CoreBridgeError};
pub use config::{
    config_section_to_json, config_value_to_json, json_to_config_value, ConfigScopeDto,
    ConfigSnapshotDto,
};
pub use entities::{
    BacklinkEntryDto, CreateEntityRequestDto, DeletedBlockRecordDto, EntityDetailDto,
    EntityFilterDto, EntitySummaryDto, IndexStatsDto, NomArgTokenDto, NomBlockDto,
    NomBlockMemberDto, NomDiagnosticDto, NomEntityDto, NomFieldDto, NomFileDto,
    OutgoingLinkEntryDto, RawNomSaveResultDto, RawNomValidationDto,
};
pub use events::{CoreEventDto, CoreEventEnvelopeDto};
pub use files::{
    DeletedFolderDto, FileHandlerPluginOptionDto, FileHandlerPreferenceDto, MovedVaultFileDto,
    OpenedVaultFileDto, RawTextFileDetailDto, RenamedFolderDto, VaultBinaryFileDto,
    VaultFileEntryDto,
};
pub use logging::{LogLineEntryDto, LogMetadataDto, LogRecordResponseDto, LogSnapshotDto};
pub use plugins::PluginDescriptorDto;
pub use ruleset::{
    ActiveSchemaDto, ArgSlotRuleDto, BlockRefBoundDto, BlockRuleDto, CompileErrorDto,
    DefaultValueDto, EntityRuleDto, EntityValidationStatusDto, FieldRuleDto, FloatRangeDto,
    IntRangeDto, LengthRangeDto, RulesetMetaDto, SubBlockRuleDto, TargetSelectorDto,
    ValidationDiagnosticDto, ValidationReportDto, WildcardFieldRuleDto,
};
pub use vault::{
    build_server_status, RuntimeStatusDto, ServerStatusDto, VaultEntryDto, VaultMutationResultDto,
    VaultRegistrySnapshotDto, VaultSnapshotDto,
};
