// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Serializable IPC transfer objects backed by shared `stratomicon-protocol` wire contracts.

use serde::Serialize;

pub use stratomicon_protocol::{
    config_section_to_json, config_value_to_json, json_to_config_value, BacklinkEntryDto,
    BlockPayloadDto, ChecklistItemDto, ConfigScopeDto, ConfigSnapshotDto, CoreEventDto,
    CoreEventEnvelopeDto, CreateDocumentRequestDto, CustomBlockEntryDto, DocumentDetailDto,
    DocumentFilterDto, DocumentSummaryDto, FileHandlerPluginOptionDto, FileHandlerPreferenceDto,
    IndexStatsDto, LogLineEntryDto, LogMetadataDto, LogRecordResponseDto, LogSnapshotDto,
    MovedVaultFileDto, NomBlockDto, NomDiagnosticDto, NomDocumentDto, OpenedVaultFileDto,
    OutgoingLinkEntryDto, PluginDescriptorDto, PropertyEntryDto, QueryBlockResultDto,
    RawNomSaveResultDto, RawNomValidationDto, RawTextFileDetailDto, RenamedFolderDto,
    RuntimeStatusDto, ServerStatusDto, VaultBinaryFileDto, VaultEntryDto, VaultFileEntryDto,
    VaultMutationResultDto, VaultRegistrySnapshotDto, VaultSnapshotDto,
};

/// Serializable desktop and mobile window frame state returned by window IPC commands.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowStateDto {
    /// True on desktop platforms (Linux and Windows) where custom window controls are supported.
    pub available: bool,
    /// True when operating-system native window decorations are active.
    pub decorated: bool,
    /// Configured window frame mode (`"custom"` or `"native"`).
    pub frame_mode: String,
    /// True when the main desktop window is currently maximized.
    pub maximized: bool,
    /// Runtime target platform identifier (`"linux"`, `"windows"`, or `"android"`).
    pub platform: &'static str,
}
