// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for vault files, file handler preferences, and opened file dispatch.

use serde::Serialize;
use stratomicon_core::{
    DeletedFolder, FileDispatchResult, FileHandlerPluginOption, FileHandlerPreferenceEntry,
    FileHandlerSpec, MovedVaultFile, OpenedVaultFile, RawTextFileDetail, RenamedFolder,
    ResolvedSyncRules, VaultBinaryFile, VaultFileEntry,
};

use crate::entities::{EntityDetailDto, NomDiagnosticDto};

/// Outcome of an off-lock conditional plugin asset or vault file read supporting zero-read `304`
/// and bounded HTTP `Range` (`206 Partial Content` / `416 Range Not Satisfiable`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConditionalBinaryResponse {
    /// Complete resource body (`200 OK`).
    Full {
        /// Response body bytes.
        body: Vec<u8>,
        /// Static MIME `Content-Type` header value.
        content_type: &'static str,
        /// Quoted HTTP `ETag` validator.
        etag: String,
        /// True when the resource supports byte-range requests (`Accept-Ranges: bytes`).
        supports_ranges: bool,
    },
    /// Client validator matched without reading or hashing the file body (`304 Not Modified`).
    NotModified {
        /// Matching quoted HTTP `ETag` validator.
        etag: String,
    },
    /// Satisfied single byte range (`206 Partial Content`).
    Partial {
        /// Slice body bytes (`end - start + 1` bytes).
        body: Vec<u8>,
        /// Static MIME `Content-Type` header value.
        content_type: &'static str,
        /// Inclusive zero-based byte end offset.
        end: u64,
        /// Quoted HTTP `ETag` validator.
        etag: String,
        /// Inclusive zero-based byte start offset.
        start: u64,
        /// Total resource size in bytes.
        total_size: u64,
    },
    /// Requested byte range fell outside resource bounds (`416 Range Not Satisfiable`).
    RangeNotSatisfiable {
        /// Total resource size in bytes for `Content-Range: bytes */<total_size>`.
        total_size: u64,
    },
}

/// Serializable outcome DTO returned after deleting a folder inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedFolderDto {
    /// Number of indexed `.nom` entities removed from `SQLite` inside the deleted subtree.
    pub deleted_entity_count: usize,
    /// Refreshed sorted list of all non-hidden relative folder paths in the vault.
    pub folders: Vec<String>,
    /// Normalized relative folder path removed from disk.
    pub relative_path: String,
}

impl From<DeletedFolder> for DeletedFolderDto {
    fn from(deleted: DeletedFolder) -> Self {
        Self {
            deleted_entity_count: deleted.deleted_entity_count,
            folders: deleted.folders,
            relative_path: deleted.relative_path,
        }
    }
}

/// Serializable active plugin handler choice for a known file extension.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHandlerPluginOptionDto {
    /// Canonical option value (`"plugin:<plugin_id>"`).
    pub handler_id: String,
    /// Provenance string (`"core"` or `"external"`).
    pub origin: &'static str,
    /// Stable lowercase plugin identifier.
    pub plugin_id: String,
    /// Human-readable plugin display name.
    pub plugin_name: String,
}

impl From<FileHandlerPluginOption> for FileHandlerPluginOptionDto {
    fn from(option: FileHandlerPluginOption) -> Self {
        Self {
            handler_id: option.handler_id,
            origin: option.origin.as_str(),
            plugin_id: option.plugin_id,
            plugin_name: option.plugin_name,
        }
    }
}

/// Serializable local file handling preference row for one known non-`.nom` extension.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHandlerPreferenceDto {
    /// Active plugins declaring a handler for this extension in precedence order.
    pub available_plugins: Vec<FileHandlerPluginOptionDto>,
    /// Explicit local override from `config.nom`, or `None` for automatic default.
    pub configured_handler: Option<String>,
    /// Winning active plugin identifier selected automatically when no override is configured.
    pub default_plugin_id: Option<String>,
    /// Effective active handler (`"external"`, `"none"`, or `"plugin:<plugin_id>"`).
    pub effective_handler: String,
    /// Canonical lowercase dot-prefixed extension (for example `".pdf"`).
    pub extension: String,
    /// True when this extension belongs to the known binary file set.
    pub is_binary: bool,
}

impl From<FileHandlerPreferenceEntry> for FileHandlerPreferenceDto {
    fn from(entry: FileHandlerPreferenceEntry) -> Self {
        Self {
            available_plugins: entry
                .available_plugins
                .into_iter()
                .map(FileHandlerPluginOptionDto::from)
                .collect(),
            configured_handler: entry.configured_handler,
            default_plugin_id: entry.default_plugin_id,
            effective_handler: entry.effective_handler,
            extension: entry.extension,
            is_binary: entry.is_binary,
        }
    }
}

/// Serializable outcome DTO returned after moving or renaming any `.nom` or non-`.nom` vault file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovedVaultFileDto {
    /// Updated resolved entity detail when the moved file is a Layer-1-valid `.nom` entity.
    pub entity: Option<Box<EntityDetailDto>>,
    /// Stable 10-character Base62 entity ID when the moved file is an indexed `.nom` entity.
    pub entity_id: Option<String>,
    /// Base file name after moving or renaming.
    pub file_name: String,
    /// True when the moved file ends with `.nom`.
    pub is_nom: bool,
    /// Normalized relative vault path after moving or renaming.
    pub new_relative_path: String,
    /// Normalized relative vault path before moving or renaming.
    pub old_relative_path: String,
    /// File size in bytes on disk after the move.
    pub size_bytes: u64,
}

impl From<MovedVaultFile> for MovedVaultFileDto {
    fn from(moved: MovedVaultFile) -> Self {
        Self {
            entity: moved
                .entity
                .map(|detail| Box::new(EntityDetailDto::from(*detail))),
            entity_id: moved.entity_id,
            file_name: moved.file_name,
            is_nom: moved.is_nom,
            new_relative_path: moved.new_relative_path,
            old_relative_path: moved.old_relative_path,
            size_bytes: moved.size_bytes,
        }
    }
}

/// Complete classified file payload returned by `open_vault_file` across IPC and HTTP.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum OpenedVaultFileDto {
    /// No plugin handles this file and it is binary or exceeds the raw-text limit.
    #[serde(rename_all = "camelCase")]
    BinaryUnsupported {
        /// Human-readable detected file category or MIME hint.
        detected_type: String,
        /// Optional normalized lowercase dot-prefixed file extension (for example `".zip"`).
        extension: Option<String>,
        /// Base file name without folder prefix.
        file_name: String,
        /// Full relative parent folder path inside the vault (`""` at vault root).
        folder_path: String,
        /// True when `extension` is a known configurable non-`.nom` extension.
        is_known_extension: bool,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules for this path.
        sync_rules: ResolvedSyncRules,
    },
    /// User configured this known extension to always open in the OS default application.
    #[serde(rename_all = "camelCase")]
    ExternalOpen {
        /// Human-readable detected file category or MIME hint.
        detected_type: String,
        /// Optional normalized lowercase dot-prefixed file extension (for example `".pdf"`).
        extension: Option<String>,
        /// Base file name without folder prefix.
        file_name: String,
        /// Full relative parent folder path inside the vault (`""` at vault root).
        folder_path: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules for this path.
        sync_rules: ResolvedSyncRules,
    },
    /// `.nom` file with syntax, validation, or duplicate-ID errors opened directly in Raw mode.
    #[serde(rename_all = "camelCase")]
    InvalidNom {
        /// Structured syntax or validation diagnostic with exact highlight coordinates.
        diagnostic: NomDiagnosticDto,
        /// Base file name without folder prefix.
        file_name: String,
        /// Exact raw `.nom` text read from disk.
        raw_nom: String,
        /// Normalized relative `.nom` vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Document display title derived from the `.nom` filename stem.
        title: String,
    },
    /// Any Layer-1-valid `.nom` entity payload.
    #[serde(rename_all = "camelCase")]
    NomEntity {
        /// Complete resolved `.nom` entity detail.
        detail: Box<EntityDetailDto>,
        /// Normalized relative vault path.
        relative_path: String,
    },
    /// File routed to a registered plugin file handler.
    #[serde(rename_all = "camelCase")]
    PluginHandled {
        /// Base file name without folder prefix.
        file_name: String,
        /// Matched declarative file handler specification.
        handler: FileHandlerSpec,
        /// True when the plugin declares a WASM module.
        has_wasm: bool,
        /// Stable identifier of the owning plugin.
        plugin_id: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules for this path.
        sync_rules: ResolvedSyncRules,
        /// Optional relative path to the plugin UI entry script.
        ui_entry: Option<String>,
        /// Optional relative path to the plugin UI stylesheet.
        ui_styles: Option<String>,
        /// Optional custom HTML element tag name.
        ui_tag_name: Option<String>,
        /// True when WASM is permitted by trust policy and available on disk.
        wasm_enabled: bool,
    },
    /// Unhandled plain-text UTF-8 file opened as-is.
    #[serde(rename_all = "camelCase")]
    RawText {
        /// Exact UTF-8 file text read from disk.
        content: String,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules for this path.
        sync_rules: ResolvedSyncRules,
    },
}

impl From<OpenedVaultFile> for OpenedVaultFileDto {
    fn from(opened: OpenedVaultFile) -> Self {
        match opened {
            OpenedVaultFile::BinaryUnsupported { .. } => map_binary_unsupported_dto(opened),
            OpenedVaultFile::ExternalOpen { .. } | OpenedVaultFile::RawText { .. } => {
                map_external_or_raw_text_dto(opened)
            }
            OpenedVaultFile::InvalidNom { .. } | OpenedVaultFile::NomEntity { .. } => {
                map_nom_file_dto(opened)
            }
            OpenedVaultFile::PluginHandled {
                dispatch,
                file_name,
                relative_path,
                size_bytes,
                sync_rules,
            } => map_plugin_handled_dto(
                dispatch,
                VaultFileCommonFields {
                    file_name,
                    relative_path,
                    size_bytes,
                    sync_rules,
                },
            ),
        }
    }
}

/// Serializable detail DTO returned after saving a plain-text non-`.nom` vault file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawTextFileDetailDto {
    /// Exact UTF-8 text persisted on disk.
    pub content: String,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// Normalized relative vault path.
    pub relative_path: String,
    /// Byte length on disk.
    pub size_bytes: u64,
    /// Effective declarative sync rules for this path.
    pub sync_rules: ResolvedSyncRules,
}

impl From<RawTextFileDetail> for RawTextFileDetailDto {
    fn from(detail: RawTextFileDetail) -> Self {
        Self {
            content: detail.content,
            file_name: detail.file_name,
            relative_path: detail.relative_path,
            size_bytes: detail.size_bytes,
            sync_rules: detail.sync_rules,
        }
    }
}

/// Serializable outcome DTO returned after renaming a folder inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenamedFolderDto {
    /// Refreshed sorted list of all non-hidden relative folder paths in the vault.
    pub folders: Vec<String>,
    /// Number of indexed `.nom` entities whose relative paths updated inside the renamed subtree.
    pub moved_entity_count: usize,
    /// Normalized relative folder path after renaming.
    pub new_relative_path: String,
    /// Normalized relative folder path before renaming.
    pub old_relative_path: String,
}

impl From<RenamedFolder> for RenamedFolderDto {
    fn from(renamed: RenamedFolder) -> Self {
        Self {
            folders: renamed.folders,
            moved_entity_count: renamed.moved_entity_count,
            new_relative_path: renamed.new_relative_path,
            old_relative_path: renamed.old_relative_path,
        }
    }
}

/// Serializable base64 binary vault file DTO for plugin previews over transport adapters.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultBinaryFileDto {
    /// RFC 4648 base64 content.
    pub bytes_base64: String,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// Inferred MIME content type.
    pub mime_type: String,
    /// Normalized relative vault path.
    pub relative_path: String,
    /// Exact raw byte length.
    pub size_bytes: u64,
}

impl From<VaultBinaryFile> for VaultBinaryFileDto {
    fn from(file: VaultBinaryFile) -> Self {
        Self {
            bytes_base64: file.bytes_base64,
            file_name: file.file_name,
            mime_type: file.mime_type,
            relative_path: file.relative_path,
            size_bytes: file.size_bytes,
        }
    }
}

/// Serializable vault file tree entry covering both `.nom` and non-`.nom` files.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileEntryDto {
    /// Optional file creation timestamp in Unix epoch milliseconds.
    pub created_at_ms: Option<i64>,
    /// Root `<entity_directive>` when this entry is an indexed `.nom` file.
    pub entity_directive: Option<String>,
    /// Stable 10-character Base62 entity ID when this entry is an indexed `.nom` file.
    pub entity_id: Option<String>,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// True when any relative path segment starts with `.`.
    pub is_hidden: bool,
    /// True when the file ends with `.nom`.
    pub is_nom: bool,
    /// Inferred MIME content type.
    pub mime_type: String,
    /// Optional last modification timestamp in Unix epoch milliseconds.
    pub modified_at_ms: Option<i64>,
    /// Normalized relative vault path.
    pub relative_path: String,
    /// File size in bytes on disk.
    pub size_bytes: u64,
}

impl From<VaultFileEntry> for VaultFileEntryDto {
    fn from(entry: VaultFileEntry) -> Self {
        Self {
            created_at_ms: entry.created_at_ms,
            entity_directive: entry.entity_directive,
            entity_id: entry.entity_id,
            file_name: entry.file_name,
            is_hidden: entry.is_hidden,
            is_nom: entry.is_nom,
            mime_type: entry.mime_type,
            modified_at_ms: entry.modified_at_ms,
            relative_path: entry.relative_path,
            size_bytes: entry.size_bytes,
        }
    }
}

/// Shared vault file metadata carried when mapping plugin-handled file dispatch results.
struct VaultFileCommonFields {
    file_name: String,
    relative_path: String,
    size_bytes: u64,
    sync_rules: ResolvedSyncRules,
}

/// Builds a safe [`OpenedVaultFileDto::BinaryUnsupported`] fallback for unexpected dispatch results.
fn build_fallback_binary_unsupported(
    detected_type: String,
    common: VaultFileCommonFields,
) -> OpenedVaultFileDto {
    let folder_path = common
        .relative_path
        .rsplit_once('/')
        .map_or_else(String::new, |(parent, _)| parent.to_owned());
    OpenedVaultFileDto::BinaryUnsupported {
        detected_type,
        extension: None,
        file_name: common.file_name,
        folder_path,
        is_known_extension: false,
        relative_path: common.relative_path,
        size_bytes: common.size_bytes,
        sync_rules: common.sync_rules,
    }
}

/// Maps [`OpenedVaultFile::BinaryUnsupported`] into its wire DTO.
fn map_binary_unsupported_dto(opened: OpenedVaultFile) -> OpenedVaultFileDto {
    match opened {
        OpenedVaultFile::BinaryUnsupported {
            detected_type,
            extension,
            file_name,
            folder_path,
            is_known_extension,
            relative_path,
            size_bytes,
            sync_rules,
        } => OpenedVaultFileDto::BinaryUnsupported {
            detected_type,
            extension,
            file_name,
            folder_path,
            is_known_extension,
            relative_path,
            size_bytes,
            sync_rules,
        },
        other @ (OpenedVaultFile::ExternalOpen { .. }
        | OpenedVaultFile::InvalidNom { .. }
        | OpenedVaultFile::NomEntity { .. }
        | OpenedVaultFile::PluginHandled { .. }
        | OpenedVaultFile::RawText { .. }) => OpenedVaultFileDto::from(other),
    }
}

/// Maps [`OpenedVaultFile::ExternalOpen`] and [`OpenedVaultFile::RawText`] into wire DTOs.
fn map_external_or_raw_text_dto(opened: OpenedVaultFile) -> OpenedVaultFileDto {
    match opened {
        OpenedVaultFile::ExternalOpen {
            detected_type,
            extension,
            file_name,
            folder_path,
            relative_path,
            size_bytes,
            sync_rules,
        } => OpenedVaultFileDto::ExternalOpen {
            detected_type,
            extension,
            file_name,
            folder_path,
            relative_path,
            size_bytes,
            sync_rules,
        },
        OpenedVaultFile::RawText {
            content,
            file_name,
            relative_path,
            size_bytes,
            sync_rules,
        } => OpenedVaultFileDto::RawText {
            content,
            file_name,
            relative_path,
            size_bytes,
            sync_rules,
        },
        other @ (OpenedVaultFile::BinaryUnsupported { .. }
        | OpenedVaultFile::InvalidNom { .. }
        | OpenedVaultFile::NomEntity { .. }
        | OpenedVaultFile::PluginHandled { .. }) => OpenedVaultFileDto::from(other),
    }
}

/// Maps [`OpenedVaultFile::InvalidNom`] and [`OpenedVaultFile::NomEntity`] into wire DTOs.
fn map_nom_file_dto(opened: OpenedVaultFile) -> OpenedVaultFileDto {
    match opened {
        OpenedVaultFile::InvalidNom {
            diagnostic,
            file_name,
            raw_nom,
            relative_path,
            size_bytes,
            title,
        } => OpenedVaultFileDto::InvalidNom {
            diagnostic: NomDiagnosticDto::from(diagnostic),
            file_name,
            raw_nom,
            relative_path,
            size_bytes,
            title,
        },
        OpenedVaultFile::NomEntity {
            detail,
            relative_path,
        } => OpenedVaultFileDto::NomEntity {
            detail: Box::new(EntityDetailDto::from(*detail)),
            relative_path,
        },
        other @ (OpenedVaultFile::BinaryUnsupported { .. }
        | OpenedVaultFile::ExternalOpen { .. }
        | OpenedVaultFile::PluginHandled { .. }
        | OpenedVaultFile::RawText { .. }) => OpenedVaultFileDto::from(other),
    }
}

/// Maps a plugin-handled dispatch result exhaustively into [`OpenedVaultFileDto`].
fn map_plugin_handled_dto(
    dispatch: FileDispatchResult,
    common: VaultFileCommonFields,
) -> OpenedVaultFileDto {
    match dispatch {
        FileDispatchResult::BinaryUnsupported { detected_type, .. } => {
            build_fallback_binary_unsupported(detected_type, common)
        }
        FileDispatchResult::NativeNom | FileDispatchResult::RawText { .. } => {
            build_fallback_binary_unsupported(
                "Binary data (application/octet-stream)".to_owned(),
                common,
            )
        }
        FileDispatchResult::PluginHandled {
            handler,
            has_wasm,
            plugin_id,
            ui_entry,
            ui_styles,
            ui_tag_name,
            wasm_enabled,
        } => OpenedVaultFileDto::PluginHandled {
            file_name: common.file_name,
            handler,
            has_wasm,
            plugin_id,
            relative_path: common.relative_path,
            size_bytes: common.size_bytes,
            sync_rules: common.sync_rules,
            ui_entry,
            ui_styles,
            ui_tag_name,
            wasm_enabled,
        },
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_core::{FileHandlerMode, NomDiagnostic, SyncRuleSpec};

    use super::*;

    #[test]
    fn opened_vault_file_dto_maps_unmanaged_and_nom_variants() {
        let sync_rules = ResolvedSyncRules {
            plugin_id: None,
            rules: SyncRuleSpec::default(),
        };
        let binary = OpenedVaultFileDto::from(OpenedVaultFile::BinaryUnsupported {
            detected_type: "ZIP archive".to_owned(),
            extension: Some(".zip".to_owned()),
            file_name: "archive.zip".to_owned(),
            folder_path: "docs".to_owned(),
            is_known_extension: true,
            relative_path: "docs/archive.zip".to_owned(),
            size_bytes: 64,
            sync_rules: sync_rules.clone(),
        });
        assert!(matches!(
            binary,
            OpenedVaultFileDto::BinaryUnsupported {
                ref detected_type,
                is_known_extension: true,
                ..
            } if detected_type == "ZIP archive"
        ));

        let external = OpenedVaultFileDto::from(OpenedVaultFile::ExternalOpen {
            detected_type: "PDF document".to_owned(),
            extension: Some(".pdf".to_owned()),
            file_name: "manual.pdf".to_owned(),
            folder_path: String::new(),
            relative_path: "manual.pdf".to_owned(),
            size_bytes: 128,
            sync_rules: sync_rules.clone(),
        });
        assert!(matches!(external, OpenedVaultFileDto::ExternalOpen { .. }));

        let invalid = OpenedVaultFileDto::from(OpenedVaultFile::InvalidNom {
            diagnostic: NomDiagnostic {
                code: "nom_base_error".to_owned(),
                end_column: 2,
                end_line: 1,
                end_offset: 1,
                message: "Broken syntax.".to_owned(),
                start_column: 1,
                start_line: 1,
                start_offset: 0,
            },
            file_name: "broken.nom".to_owned(),
            raw_nom: "bad".to_owned(),
            relative_path: "broken.nom".to_owned(),
            size_bytes: 3,
            title: "broken".to_owned(),
        });
        assert!(matches!(invalid, OpenedVaultFileDto::InvalidNom { .. }));

        let raw_text = OpenedVaultFileDto::from(OpenedVaultFile::RawText {
            content: "hello".to_owned(),
            file_name: "notes.txt".to_owned(),
            relative_path: "notes.txt".to_owned(),
            size_bytes: 5,
            sync_rules,
        });
        assert!(matches!(raw_text, OpenedVaultFileDto::RawText { .. }));
    }

    #[test]
    fn opened_vault_file_dto_maps_plugin_handled_and_fallback_dispatch_variants() {
        let sync_rules = ResolvedSyncRules {
            plugin_id: None,
            rules: SyncRuleSpec::default(),
        };
        let plugin_handled = OpenedVaultFileDto::from(OpenedVaultFile::PluginHandled {
            dispatch: FileDispatchResult::PluginHandled {
                handler: FileHandlerSpec {
                    extensions: vec![".pdf".to_owned()],
                    mime_types: vec!["application/pdf".to_owned()],
                    mode: FileHandlerMode::View,
                    priority: 100,
                },
                has_wasm: false,
                plugin_id: "pdf".to_owned(),
                ui_entry: Some("ui/viewer.js".to_owned()),
                ui_styles: None,
                ui_tag_name: Some("strat-pdf".to_owned()),
                wasm_enabled: false,
            },
            file_name: "manual.pdf".to_owned(),
            relative_path: "docs/manual.pdf".to_owned(),
            size_bytes: 256,
            sync_rules: sync_rules.clone(),
        });
        assert!(matches!(
            plugin_handled,
            OpenedVaultFileDto::PluginHandled { ref plugin_id, .. } if plugin_id == "pdf"
        ));

        let fallback_binary = OpenedVaultFileDto::from(OpenedVaultFile::PluginHandled {
            dispatch: FileDispatchResult::BinaryUnsupported {
                detected_type: "Custom binary".to_owned(),
                size_bytes: 16,
            },
            file_name: "blob.bin".to_owned(),
            relative_path: "nested/blob.bin".to_owned(),
            size_bytes: 16,
            sync_rules: sync_rules.clone(),
        });
        assert!(matches!(
            fallback_binary,
            OpenedVaultFileDto::BinaryUnsupported {
                ref detected_type,
                ref folder_path,
                ..
            } if detected_type == "Custom binary" && folder_path == "nested"
        ));

        let fallback_native = OpenedVaultFileDto::from(OpenedVaultFile::PluginHandled {
            dispatch: FileDispatchResult::NativeNom,
            file_name: "odd.bin".to_owned(),
            relative_path: "odd.bin".to_owned(),
            size_bytes: 8,
            sync_rules: sync_rules.clone(),
        });
        assert!(matches!(
            fallback_native,
            OpenedVaultFileDto::BinaryUnsupported {
                ref detected_type,
                ref folder_path,
                ..
            } if detected_type == "Binary data (application/octet-stream)" && folder_path.is_empty()
        ));

        let fallback_raw_text = OpenedVaultFileDto::from(OpenedVaultFile::PluginHandled {
            dispatch: FileDispatchResult::RawText { size_bytes: 12 },
            file_name: "plain.bin".to_owned(),
            relative_path: "dir/plain.bin".to_owned(),
            size_bytes: 12,
            sync_rules,
        });
        assert!(matches!(
            fallback_raw_text,
            OpenedVaultFileDto::BinaryUnsupported {
                ref detected_type,
                ref folder_path,
                ..
            } if detected_type == "Binary data (application/octet-stream)" && folder_path == "dir"
        ));
    }
}
