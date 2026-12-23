// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Wire DTOs for local device-only document version history (`list_document_history`,
//! `get_history_snapshot`, `restore_document_version`, `purge_document_history`,
//! `purge_vault_history`).

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    HistoryDocumentTarget, HistoryEntryMeta, HistoryListRequest, HistoryListResult,
    HistoryPurgeResult, HistoryRestoreRequest, HistoryRestoreResult, HistorySnapshot,
};

/// Wire DTO describing a bounded list of local version history entries.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentHistoryListDto {
    /// True when local version history capture is currently enabled by vault config.
    pub enabled: bool,
    /// Matching history entries sorted newest-first.
    pub entries: Vec<HistoryEntryMetaDto>,
    /// Total unique snapshot blob bytes retained across the active vault.
    pub total_bytes: u64,
    /// Total matching entries prior to `limit` truncation.
    pub total_count: usize,
    /// True when more matching entries exist beyond `entries`.
    pub truncated: bool,
}

impl From<HistoryListResult> for DocumentHistoryListDto {
    fn from(result: HistoryListResult) -> Self {
        Self {
            enabled: result.enabled,
            entries: result
                .entries
                .into_iter()
                .map(HistoryEntryMetaDto::from)
                .collect(),
            total_bytes: result.total_bytes,
            total_count: result.total_count,
            truncated: result.truncated,
        }
    }
}

/// Wire DTO describing one captured pre-write local history snapshot metadata record.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntryMetaDto {
    /// Exact byte length of the captured pre-write snapshot.
    pub byte_size: u64,
    /// UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) when the snapshot was captured.
    pub captured_at: String,
    /// Optional change group identifier (`cg-<10-base62>`) when captured inside a change group.
    pub change_group_id: Option<String>,
    /// Stable 10-character Base62 `.nom` entity identifier when applicable.
    pub entity_id: Option<String>,
    /// Unique lexicographically sortable entry identifier (`hv-...`).
    pub entry_id: String,
    /// Canonical mutation operation name (`save_entity`, `update_block`, `delete_entity`, etc.).
    pub operation: String,
    /// Classified mutation origin (`"user"`, `"mcp"`, `"plugin"`, `"sync"`, `"external_reconciliation"`, `"restore"`).
    pub origin: &'static str,
    /// Normalized vault-relative path at capture time.
    pub path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision of the captured pre-write bytes.
    pub previous_revision: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision committed to disk, or `None` on deletion.
    pub resulting_revision: Option<String>,
}

impl From<HistoryEntryMeta> for HistoryEntryMetaDto {
    fn from(meta: HistoryEntryMeta) -> Self {
        Self {
            byte_size: meta.byte_size,
            captured_at: meta.captured_at.to_string(),
            change_group_id: meta.change_group_id,
            entity_id: meta.entity_id,
            entry_id: meta.entry_id,
            operation: meta.operation,
            origin: meta.origin.as_str(),
            path: meta.path,
            previous_revision: meta.previous_revision,
            resulting_revision: meta.resulting_revision,
        }
    }
}

/// Wire DTO returning verified metadata and snapshot payload for one historical entry.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySnapshotDto {
    /// Standard Base64-encoded exact raw pre-write bytes.
    pub bytes_base64: String,
    /// Decoded UTF-8 text when the snapshot is valid UTF-8, or `None` for binary files.
    pub content: Option<String>,
    /// Snapshot metadata from `manifest.json`.
    pub entry: HistoryEntryMetaDto,
    /// True when the snapshot bytes are valid UTF-8 (`content` is `Some`).
    pub is_utf8: bool,
}

impl From<HistorySnapshot> for HistorySnapshotDto {
    fn from(snapshot: HistorySnapshot) -> Self {
        let bytes_base64 = snapshot.bytes_base64();
        let content = String::from_utf8(snapshot.bytes).ok();
        let is_utf8 = content.is_some();
        Self {
            bytes_base64,
            content,
            entry: HistoryEntryMetaDto::from(snapshot.entry),
            is_utf8,
        }
    }
}

/// Request DTO accepted across IPC, HTTP, and MCP for `list_document_history`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDocumentHistoryRequestDto {
    /// Optional change group identifier filter (`cg-<10-base62>`).
    #[serde(default)]
    pub change_group_id: Option<String>,
    /// Optional 10-character Base62 `.nom` entity identifier filter.
    #[serde(default)]
    pub entity_id: Option<String>,
    /// Optional maximum entries returned (`1..=1000`, default `100`).
    #[serde(default)]
    pub limit: Option<usize>,
    /// Optional vault-relative path filter.
    #[serde(default)]
    pub relative_path: Option<String>,
}

impl From<ListDocumentHistoryRequestDto> for HistoryListRequest {
    fn from(dto: ListDocumentHistoryRequestDto) -> Self {
        Self {
            change_group_id: dto.change_group_id,
            entity_id: dto.entity_id,
            limit: dto.limit,
            relative_path: dto.relative_path,
        }
    }
}

/// Request DTO accepted across IPC and HTTP for `purge_document_history`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeDocumentHistoryRequestDto {
    /// Optional 10-character Base62 `.nom` entity identifier whose history will be erased.
    #[serde(default)]
    pub entity_id: Option<String>,
    /// Optional vault-relative path whose history will be erased.
    #[serde(default)]
    pub relative_path: Option<String>,
}

impl From<PurgeDocumentHistoryRequestDto> for HistoryDocumentTarget {
    fn from(dto: PurgeDocumentHistoryRequestDto) -> Self {
        Self {
            entity_id: dto.entity_id,
            relative_path: dto.relative_path,
        }
    }
}

/// Response DTO returned by `purge_document_history` and `purge_vault_history`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeHistoryResultDto {
    /// Number of unreferenced content-addressed blob files deleted from disk.
    pub deleted_blobs: usize,
    /// Number of manifest metadata entries removed.
    pub deleted_entries: usize,
    /// Total bytes reclaimed from deleted blob files.
    pub reclaimed_bytes: u64,
}

impl From<HistoryPurgeResult> for PurgeHistoryResultDto {
    fn from(result: HistoryPurgeResult) -> Self {
        Self {
            deleted_blobs: result.deleted_blobs,
            deleted_entries: result.deleted_entries,
            reclaimed_bytes: result.reclaimed_bytes,
        }
    }
}

/// Request DTO accepted across IPC, HTTP, and MCP for OCC-protected `restore_document_version`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreDocumentVersionRequestDto {
    /// History snapshot entry identifier (`hv-...`) to restore.
    pub entry_id: String,
    /// Expected current `sha256:<64-lowercase-hex>` revision on disk (mandatory when target exists,
    /// `null`/omitted when recreating a deleted file).
    #[serde(default)]
    pub expected_revision: Option<String>,
}

impl From<RestoreDocumentVersionRequestDto> for HistoryRestoreRequest {
    fn from(dto: RestoreDocumentVersionRequestDto) -> Self {
        Self {
            entry_id: dto.entry_id,
            expected_revision: dto.expected_revision,
        }
    }
}

/// Response DTO returned after `restore_document_version` commits through `MutationCoordinator`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreDocumentVersionResultDto {
    /// Entry ID of the `origin = "restore"` backup snapshot captured before overwriting, when created.
    pub backup_entry_id: Option<String>,
    /// Stable 10-character Base62 `.nom` entity identifier when restoring a valid `.nom` entity.
    pub entity_id: Option<String>,
    /// Resulting `SQLite` index health status after Stage 4 synchronization.
    pub index_status: &'static str,
    /// Content revision observed on disk before restore (`None` if recreated after deletion).
    pub previous_revision: Option<String>,
    /// Normalized vault-relative path written by the restore operation.
    pub relative_path: String,
    /// Original history `entry_id` whose bytes were restored.
    pub restored_from_entry_id: String,
    /// Canonical `sha256:<64-lowercase-hex>` content revision of the restored file on disk.
    pub revision: String,
}

impl From<HistoryRestoreResult> for RestoreDocumentVersionResultDto {
    fn from(result: HistoryRestoreResult) -> Self {
        Self {
            backup_entry_id: result.backup_entry_id,
            entity_id: result.entity_id,
            index_status: result.index_status.as_str(),
            previous_revision: result.previous_revision,
            relative_path: result.relative_path,
            restored_from_entry_id: result.restored_from_entry_id,
            revision: result.revision,
        }
    }
}
