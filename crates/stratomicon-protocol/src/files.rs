// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for vault files, file handler preferences, and opened file dispatch.

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    BatchFileTagFailure, BatchUpdateVaultFileTagsResult, CopiedFolder, DeletedFolder,
    FileDispatchResult, FileHandlerPluginOption, FileHandlerPreferenceEntry, FileHandlerSpec,
    LinkHandlerPluginOption, LinkHandlerPreferenceEntry, MovedVaultFile, OpenedVaultFile,
    RawTextFileDetail, RenamedFolder, ResolvedSyncRules, VaultBinaryFile, VaultFileEntry,
    VaultFileFilter, VaultFilePage, VaultFileTagDetail, VaultFileTagFilter, VaultFileTagSummary,
    VaultFileTagsListing, VaultTagCount,
};

use crate::entities::{EntityDetailDto, NomDiagnosticDto};

/// Forwards identically structured [`OpenedVaultFile`] variants into [`OpenedVaultFileDto`].
macro_rules! forward_opened_vault_file {
    (
        $opened:expr,
        { $($variant:ident { $($field:ident),+ $(,)? }),* $(,)? },
        { $($rest:tt)* }
    ) => {
        match $opened {
            $(OpenedVaultFile::$variant { $($field),+ } => Self::$variant { $($field),+ },)*
            $($rest)*
        }
    };
}

/// Outcome of an off-lock conditional plugin asset or vault file read supporting zero-read `304`,
/// zero-read `HEAD`, and bounded HTTP `Range` (`206 Partial Content` / `416 Range Not Satisfiable`).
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
    /// Zero-body metadata response for full `HEAD` requests (`200 OK`).
    Head {
        /// Static MIME `Content-Type` header value.
        content_type: &'static str,
        /// Quoted HTTP `ETag` validator.
        etag: String,
        /// True when the resource supports byte-range requests (`Accept-Ranges: bytes`).
        supports_ranges: bool,
        /// Exact total resource byte size reported in `Content-Length`.
        total_size: u64,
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
    /// Zero-body metadata response for ranged `HEAD` requests (`206 Partial Content`).
    PartialHead {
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

/// Serializable outcome DTO returned after recursively copying a folder inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopiedFolderDto {
    /// Number of valid `.nom` entities copied with freshly allocated Base62 IDs and indexed.
    pub copied_entity_count: usize,
    /// Total number of regular files copied inside the destination subtree.
    pub copied_file_count: usize,
    /// Refreshed sorted list of all non-hidden relative folder paths in the vault.
    pub folders: Vec<String>,
    /// Consistency status of the disposable `SQLite` index after committing the folder copy.
    pub index_status: &'static str,
    /// Normalized relative folder path created as the copy destination.
    pub new_relative_path: String,
    /// Normalized relative folder path of the copied source folder.
    pub old_relative_path: String,
}

impl From<CopiedFolder> for CopiedFolderDto {
    fn from(copied: CopiedFolder) -> Self {
        Self {
            copied_entity_count: copied.copied_entity_count,
            copied_file_count: copied.copied_file_count,
            folders: copied.folders,
            index_status: copied.index_status.as_str(),
            new_relative_path: copied.new_relative_path,
            old_relative_path: copied.old_relative_path,
        }
    }
}

/// Serializable outcome DTO returned after deleting a folder inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedFolderDto {
    /// Number of indexed `.nom` entities removed from `SQLite` inside the deleted subtree.
    pub deleted_entity_count: usize,
    /// Refreshed sorted list of all non-hidden relative folder paths in the vault.
    pub folders: Vec<String>,
    /// Consistency status of the disposable `SQLite` index after committing the folder deletion.
    pub index_status: &'static str,
    /// Normalized relative folder path removed from disk.
    pub relative_path: String,
}

impl From<DeletedFolder> for DeletedFolderDto {
    fn from(deleted: DeletedFolder) -> Self {
        Self {
            deleted_entity_count: deleted.deleted_entity_count,
            folders: deleted.folders,
            index_status: deleted.index_status.as_str(),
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

/// Serializable active plugin handler choice for an external link target kind.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkHandlerPluginOptionDto {
    /// Canonical option value (`"plugin:<plugin_id>"`).
    pub handler_id: String,
    /// Provenance string (`"core"` or `"external"`).
    pub origin: &'static str,
    /// Stable lowercase plugin identifier.
    pub plugin_id: String,
    /// Human-readable plugin display name.
    pub plugin_name: String,
    /// Declared `region window` slot identifier opened by this link handler.
    pub window_slot: String,
}

impl From<LinkHandlerPluginOption> for LinkHandlerPluginOptionDto {
    fn from(option: LinkHandlerPluginOption) -> Self {
        Self {
            handler_id: option.handler_id,
            origin: option.origin.as_str(),
            plugin_id: option.plugin_id,
            plugin_name: option.plugin_name,
            window_slot: option.window_slot,
        }
    }
}

/// Serializable local link handling preference row for one external link target (`url` or `local_path`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkHandlerPreferenceDto {
    /// Active plugins declaring a link handler for this target in precedence order.
    pub available_plugins: Vec<LinkHandlerPluginOptionDto>,
    /// Explicit local override from `config.nom`, or `None` for automatic default.
    pub configured_handler: Option<String>,
    /// Winning active plugin identifier selected automatically when no override is configured.
    pub default_plugin_id: Option<String>,
    /// Effective active handler (`"external"`, `"none"`, or `"plugin:<plugin_id>"`).
    pub effective_handler: String,
    /// Canonical link target identifier (`"url"` or `"local_path"`).
    pub target: String,
}

impl From<LinkHandlerPreferenceEntry> for LinkHandlerPreferenceDto {
    fn from(entry: LinkHandlerPreferenceEntry) -> Self {
        Self {
            available_plugins: entry
                .available_plugins
                .into_iter()
                .map(LinkHandlerPluginOptionDto::from)
                .collect(),
            configured_handler: entry.configured_handler,
            default_plugin_id: entry.default_plugin_id,
            effective_handler: entry.effective_handler,
            target: entry.target,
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
    /// Consistency status of the disposable `SQLite` index after committing the file move.
    pub index_status: &'static str,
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
            index_status: moved.index_status.as_str(),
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
        /// Canonical `sha256:<64-lowercase-hex>` revision computed over the raw `.nom` bytes.
        revision: String,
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
        /// Canonical `sha256:<64-lowercase-hex>` revision computed over the raw text file bytes.
        revision: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules for this path.
        sync_rules: ResolvedSyncRules,
    },
}

impl From<OpenedVaultFile> for OpenedVaultFileDto {
    fn from(opened: OpenedVaultFile) -> Self {
        forward_opened_vault_file!(
            opened,
            {
                BinaryUnsupported {
                    detected_type, extension, file_name, folder_path,
                    is_known_extension, relative_path, size_bytes, sync_rules,
                },
                ExternalOpen {
                    detected_type, extension, file_name, folder_path,
                    relative_path, size_bytes, sync_rules,
                },
                RawText { content, file_name, relative_path, revision, size_bytes, sync_rules },
            },
            {
                OpenedVaultFile::InvalidNom {
                    diagnostic, file_name, raw_nom, relative_path, revision, size_bytes, title,
                } => Self::InvalidNom {
                    diagnostic: NomDiagnosticDto::from(diagnostic),
                    file_name,
                    raw_nom,
                    relative_path,
                    revision,
                    size_bytes,
                    title,
                },
                OpenedVaultFile::NomEntity { detail, relative_path } => Self::NomEntity {
                    detail: Box::new(EntityDetailDto::from(*detail)),
                    relative_path,
                },
                OpenedVaultFile::PluginHandled {
                    dispatch, file_name, relative_path, size_bytes, sync_rules,
                } => map_plugin_handled_dto(
                    dispatch, file_name, relative_path, size_bytes, sync_rules,
                ),
            }
        )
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
    /// Canonical `sha256:<64-lowercase-hex>` revision computed over the raw persisted bytes.
    pub revision: String,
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
            revision: detail.revision,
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
    /// Consistency status of the disposable `SQLite` index after committing the folder rename.
    pub index_status: &'static str,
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
            index_status: renamed.index_status.as_str(),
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
    /// Canonical `sha256:<64-lowercase-hex>` revision computed over the raw binary file bytes.
    pub revision: String,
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
            revision: file.revision,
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
    /// True when this `.xmp` file pairs as a companion metadata sidecar for a sibling vault image.
    pub is_sidecar: bool,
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
            is_sidecar: entry.is_sidecar,
            mime_type: entry.mime_type,
            modified_at_ms: entry.modified_at_ms,
            relative_path: entry.relative_path,
            size_bytes: entry.size_bytes,
        }
    }
}

/// Filter and pagination request DTO for `list_vault_files_page`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileFilterDto {
    /// Optional opaque pagination cursor (`"offset:<N>"`) taking precedence over `offset`.
    #[serde(default)]
    pub cursor: Option<String>,
    /// Optional relative folder prefix scoping discovery.
    #[serde(default)]
    pub folder_prefix: Option<String>,
    /// Optional maximum entries per page.
    #[serde(default)]
    pub limit: Option<usize>,
    /// Optional zero-based offset into the sorted matching file list.
    #[serde(default)]
    pub offset: Option<usize>,
    /// When `Some(false)`, scans only direct children of `folder_prefix` (or vault root).
    #[serde(default)]
    pub recursive: Option<bool>,
}

impl From<VaultFileFilterDto> for VaultFileFilter {
    fn from(dto: VaultFileFilterDto) -> Self {
        Self {
            cursor: dto.cursor,
            folder_prefix: dto.folder_prefix,
            limit: dto.limit,
            offset: dto.offset,
            recursive: dto.recursive,
        }
    }
}

/// Serializable per-file failure item returned inside [`BatchUpdateVaultFileTagsResultDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchFileTagFailureDto {
    /// Stable machine-readable error code.
    pub code: String,
    /// Sanitized single-line diagnostic message.
    pub message: String,
    /// Vault-relative path that failed to update.
    pub relative_path: String,
}

impl From<BatchFileTagFailure> for BatchFileTagFailureDto {
    fn from(failure: BatchFileTagFailure) -> Self {
        Self {
            code: failure.code,
            message: failure.message,
            relative_path: failure.relative_path,
        }
    }
}

/// Serializable detailed hierarchical tag snapshot for one vault image file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileTagDetailDto {
    /// Normalized forward-slash vault-relative path of the image.
    pub relative_path: String,
    /// Active `.xmp` sidecar relative path when `source == "sidecar"`.
    pub sidecar_path: Option<String>,
    /// On-disk metadata source (`"sidecar"`, `"embedded"`, or `"none"`).
    pub source: &'static str,
    /// Canonically sorted hierarchical tags (`tag/subtag/...`).
    pub tags: Vec<String>,
}

impl From<VaultFileTagDetail> for VaultFileTagDetailDto {
    fn from(detail: VaultFileTagDetail) -> Self {
        Self {
            relative_path: detail.relative_path,
            sidecar_path: detail.sidecar_path,
            source: detail.source.as_str(),
            tags: detail.tags,
        }
    }
}

/// Serializable result returned after batch-updating tags across multiple vault images.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateVaultFileTagsResultDto {
    /// Per-file failures recorded without aborting valid siblings.
    pub failed: Vec<BatchFileTagFailureDto>,
    /// Successfully updated image tag snapshots.
    pub updated: Vec<VaultFileTagDetailDto>,
}

impl From<BatchUpdateVaultFileTagsResult> for BatchUpdateVaultFileTagsResultDto {
    fn from(result: BatchUpdateVaultFileTagsResult) -> Self {
        Self {
            failed: result
                .failed
                .into_iter()
                .map(BatchFileTagFailureDto::from)
                .collect(),
            updated: result
                .updated
                .into_iter()
                .map(VaultFileTagDetailDto::from)
                .collect(),
        }
    }
}

/// Filter request DTO for `list_vault_file_tags` and `plugin_list_vault_file_tags`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileTagFilterDto {
    /// Optional relative folder prefix scoping returned images.
    #[serde(default)]
    pub folder_prefix: Option<String>,
    /// When `true`, also returns indexed images that carry zero tags.
    #[serde(default)]
    pub include_untagged: bool,
    /// Optional hierarchical tag prefix (`"Travel"` matches `"Travel"` and `"Travel/Europe"`).
    #[serde(default)]
    pub tag_prefix: Option<String>,
}

impl From<&VaultFileTagFilterDto> for VaultFileTagFilter {
    fn from(dto: &VaultFileTagFilterDto) -> Self {
        Self {
            folder_prefix: dto.folder_prefix.clone(),
            include_untagged: dto.include_untagged,
            tag_prefix: dto.tag_prefix.clone(),
        }
    }
}

/// Serializable image tag summary row inside [`VaultFileTagsListingDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileTagSummaryDto {
    /// Normalized forward-slash vault-relative path of the image.
    pub relative_path: String,
    /// Active `.xmp` sidecar path when present.
    pub sidecar_path: Option<String>,
    /// On-disk metadata source (`"sidecar"`, `"embedded"`, or `"none"`).
    pub source: &'static str,
    /// Canonically sorted hierarchical tags attached to this image.
    pub tags: Vec<String>,
}

impl From<VaultFileTagSummary> for VaultFileTagSummaryDto {
    fn from(summary: VaultFileTagSummary) -> Self {
        Self {
            relative_path: summary.relative_path,
            sidecar_path: summary.sidecar_path,
            source: summary.source.as_str(),
            tags: summary.tags,
        }
    }
}

/// Serializable rolled-up hierarchical tag count entry inside [`VaultFileTagsListingDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultTagCountDto {
    /// Number of unique matching images carrying this tag or any descendant subtag.
    pub count: usize,
    /// Canonical lowercase lookup key.
    pub key: String,
    /// Representative display casing.
    pub tag: String,
}

impl From<VaultTagCount> for VaultTagCountDto {
    fn from(entry: VaultTagCount) -> Self {
        Self {
            count: entry.count,
            key: entry.key,
            tag: entry.tag,
        }
    }
}

/// Serializable indexed vault image tags listing and rolled-up hierarchical counts.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileTagsListingDto {
    /// Matching vault image tag summaries ordered deterministically by relative path.
    pub files: Vec<VaultFileTagSummaryDto>,
    /// Consistency status of the disposable `SQLite` index (`current`, `dirty`, `rebuilding`, `degraded`).
    pub index_status: &'static str,
    /// Rolled-up deduplicated hierarchical tag counts ordered by lowercase key.
    pub tag_counts: Vec<VaultTagCountDto>,
}

impl From<VaultFileTagsListing> for VaultFileTagsListingDto {
    fn from(listing: VaultFileTagsListing) -> Self {
        Self {
            files: listing
                .files
                .into_iter()
                .map(VaultFileTagSummaryDto::from)
                .collect(),
            index_status: listing.index_status.as_str(),
            tag_counts: listing
                .tag_counts
                .into_iter()
                .map(VaultTagCountDto::from)
                .collect(),
        }
    }
}

/// Paginated vault file listing DTO with deterministic continuation metadata.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFilePageDto {
    /// True when additional matching vault files exist beyond this page.
    pub has_more: bool,
    /// Ordered vault file entries belonging to this page.
    pub items: Vec<VaultFileEntryDto>,
    /// Effective clamped page size applied to this query.
    pub limit: usize,
    /// Opaque continuation cursor for the next page (`None` when `has_more` is false).
    pub next_cursor: Option<String>,
    /// Zero-based offset of the next page (`None` when `has_more` is false).
    pub next_offset: Option<usize>,
    /// Zero-based offset applied to this page.
    pub offset: usize,
    /// Total number of matching vault files across all pages.
    pub total_count: usize,
}

impl From<VaultFilePage> for VaultFilePageDto {
    fn from(page: VaultFilePage) -> Self {
        Self {
            has_more: page.has_more,
            items: page
                .items
                .into_iter()
                .map(VaultFileEntryDto::from)
                .collect(),
            limit: page.limit,
            next_cursor: page.next_cursor,
            next_offset: page.next_offset,
            offset: page.offset,
            total_count: page.total_count,
        }
    }
}

/// Maps a plugin-handled dispatch result exhaustively into [`OpenedVaultFileDto`].
fn map_plugin_handled_dto(
    dispatch: FileDispatchResult,
    file_name: String,
    relative_path: String,
    size_bytes: u64,
    sync_rules: ResolvedSyncRules,
) -> OpenedVaultFileDto {
    let detected_type = match dispatch {
        FileDispatchResult::PluginHandled {
            handler,
            has_wasm,
            plugin_id,
            ui_entry,
            ui_styles,
            ui_tag_name,
            wasm_enabled,
        } => {
            return OpenedVaultFileDto::PluginHandled {
                file_name,
                handler,
                has_wasm,
                plugin_id,
                relative_path,
                size_bytes,
                sync_rules,
                ui_entry,
                ui_styles,
                ui_tag_name,
                wasm_enabled,
            };
        }
        FileDispatchResult::BinaryUnsupported { detected_type, .. } => detected_type,
        FileDispatchResult::NativeNom | FileDispatchResult::RawText { .. } => {
            "Binary data (application/octet-stream)".to_owned()
        }
    };
    let folder_path = relative_path
        .rsplit_once('/')
        .map_or_else(String::new, |(parent, _)| parent.to_owned());
    OpenedVaultFileDto::BinaryUnsupported {
        detected_type,
        extension: None,
        file_name,
        folder_path,
        is_known_extension: false,
        relative_path,
        size_bytes,
        sync_rules,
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
            revision: "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                .to_owned(),
            size_bytes: 3,
            title: "broken".to_owned(),
        });
        assert!(matches!(invalid, OpenedVaultFileDto::InvalidNom { .. }));

        let raw_text = OpenedVaultFileDto::from(OpenedVaultFile::RawText {
            content: "hello".to_owned(),
            file_name: "notes.txt".to_owned(),
            relative_path: "notes.txt".to_owned(),
            revision: "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
                .to_owned(),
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
                    window_slot: None,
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
