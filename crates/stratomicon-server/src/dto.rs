// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Serializable HTTP and SSE transfer objects backed by shared `stratomicon-protocol` contracts.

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
