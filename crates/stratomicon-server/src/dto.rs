// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Serializable HTTP, SSE, and MCP transfer objects backed by shared `stratomicon-protocol` contracts.

pub use stratomicon_protocol::{
    config_section_to_json, config_value_to_json, json_to_config_value, ActiveSchemaDto,
    BacklinkEntryDto, CompileErrorDto, ConfigScopeDto, ConfigSnapshotDto, CoreEventDto,
    CoreEventEnvelopeDto, CreateEntityRequestDto, DeletedBlockRecordDto, DeletedFolderDto,
    EntityDetailDto, EntityFilterDto, EntitySummaryDto, FileHandlerPluginOptionDto,
    FileHandlerPreferenceDto, IndexStatsDto, LogLineEntryDto, LogMetadataDto, LogRecordResponseDto,
    LogSnapshotDto, MovedVaultFileDto, NomArgTokenDto, NomBlockDto, NomBlockMemberDto,
    NomDiagnosticDto, NomEntityDto, NomFieldDto, NomFileDto, OpenedVaultFileDto,
    OutgoingLinkEntryDto, PluginDescriptorDto, RawNomSaveResultDto, RawNomValidationDto,
    RawTextFileDetailDto, RenamedFolderDto, RuntimeStatusDto, ServerStatusDto,
    ValidationDiagnosticDto, ValidationReportDto, VaultBinaryFileDto, VaultEntryDto,
    VaultFileEntryDto, VaultMutationResultDto, VaultRegistrySnapshotDto, VaultSnapshotDto,
};
