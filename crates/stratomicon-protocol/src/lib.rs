// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared transport-agnostic wire DTOs converting between JSON and `stratomicon-core` models.
//!
//! Used by both `stratomicon-app` (Tauri IPC across desktop and Android) and `stratomicon-server`
//! (HTTP REST and SSE) so both transports serialize and validate identical wire contracts.

#![forbid(unsafe_code)]

use serde::Serialize;

pub mod config;
pub mod documents;
pub mod events;
pub mod files;
pub mod logging;
pub mod plugins;
pub mod vault;

/// Sanitized JSON wire error envelope shared by Tauri IPC and HTTP REST boundaries.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ErrorEnvelopeDto {
    /// Stable machine-readable error code.
    pub code: &'static str,
    /// Sanitized Sentence-case message safe to expose to clients.
    pub message: String,
}

pub use config::{
    config_section_to_json, config_value_to_json, json_to_config_value, ConfigScopeDto,
    ConfigSnapshotDto,
};
pub use documents::{
    BacklinkEntryDto, BlockPayloadDto, ChecklistItemDto, CreateDocumentRequestDto,
    CustomBlockEntryDto, DocumentDetailDto, DocumentFilterDto, DocumentSummaryDto, IndexStatsDto,
    NomBlockDto, NomDiagnosticDto, NomDocumentDto, OutgoingLinkEntryDto, PropertyEntryDto,
    QueryBlockResultDto, RawNomSaveResultDto, RawNomValidationDto,
};
pub use events::{CoreEventDto, CoreEventEnvelopeDto};
pub use files::{
    FileHandlerPluginOptionDto, FileHandlerPreferenceDto, MovedVaultFileDto, OpenedVaultFileDto,
    RawTextFileDetailDto, RenamedFolderDto, VaultBinaryFileDto, VaultFileEntryDto,
};
pub use logging::{LogLineEntryDto, LogMetadataDto, LogRecordResponseDto, LogSnapshotDto};
pub use plugins::PluginDescriptorDto;
pub use vault::{
    RuntimeStatusDto, ServerStatusDto, VaultEntryDto, VaultMutationResultDto,
    VaultRegistrySnapshotDto, VaultSnapshotDto,
};
