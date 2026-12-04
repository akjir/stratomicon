// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for vault snapshots, vault registries, index statistics, and runtime status.

use serde::Serialize;
use stratomicon_core::{
    IndexStats, RuntimeStatus, VaultEntry, VaultMutationResult, VaultRegistrySnapshot,
    VaultSnapshot,
};

use crate::documents::DocumentSummaryDto;
use crate::files::VaultFileEntryDto;

/// Aggregate `SQLite` index statistics DTO.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatsDto {
    /// Total indexed building blocks.
    pub block_count: usize,
    /// Total unresolved outgoing interlinks.
    pub broken_link_count: usize,
    /// Total indexed documents.
    pub document_count: usize,
    /// Total outgoing interlinks across all fields.
    pub link_count: usize,
    /// Total indexed templates.
    pub template_count: usize,
}

impl From<IndexStats> for IndexStatsDto {
    fn from(stats: IndexStats) -> Self {
        Self {
            block_count: stats.block_count,
            broken_link_count: stats.broken_link_count,
            document_count: stats.document_count,
            link_count: stats.link_count,
            template_count: stats.template_count,
        }
    }
}

/// Serializable runtime status snapshot returned across IPC and HTTP boundaries.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatusDto {
    /// Canonical application name reported by `stratomicon-core`.
    pub application_name: &'static str,
    /// Core crate semantic version.
    pub core_version: &'static str,
    /// Sequence number of the latest committed domain event (`0` if none emitted yet).
    pub event_seq: u64,
    /// Normalized `<vault_path>/.stratomicon/plugins` directory path when a vault path is set.
    pub external_plugins_path: Option<String>,
    /// Canonical lowercase health identifier.
    pub health: &'static str,
    /// Canonical lowercase execution mode identifier.
    pub mode: &'static str,
    /// Monotonic vault lifecycle epoch counter.
    pub vault_epoch: u64,
    /// Normalized configured or open vault path, when present.
    pub vault_path: Option<String>,
    /// Explicit single-vault lifecycle phase (`"closed"`, `"path_configured"`, or `"open"`).
    pub vault_state: &'static str,
}

impl From<RuntimeStatus> for RuntimeStatusDto {
    fn from(status: RuntimeStatus) -> Self {
        Self {
            application_name: status.application_name,
            core_version: status.core_version,
            event_seq: status.event_seq,
            external_plugins_path: status.external_plugins_path,
            health: status.health.as_str(),
            mode: status.mode.as_str(),
            vault_epoch: status.vault_epoch,
            vault_path: status.vault_path,
            vault_state: status.vault_state.as_str(),
        }
    }
}

/// Serializable embedded or standalone HTTP/MCP server lifecycle status DTO.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatusDto {
    /// Configured `server.allow_remote_vault_switch` flag from `config.nom`.
    pub allow_remote_vault_switch: bool,
    /// Configured `server.auto_start` flag from `config.nom`.
    pub auto_start: bool,
    /// Configured `server.bind_address` string from `config.nom`.
    pub bind_address: String,
    /// Active bound socket address when running.
    pub listen_address: Option<String>,
    /// Configured `server.mcp_enabled` flag from `config.nom`.
    pub mcp_enabled: bool,
    /// Streamable HTTP MCP URL when running and enabled.
    pub mcp_url: Option<String>,
    /// Server host mode (`"embedded"`, `"standalone"`, or `"unavailable"`).
    pub mode: &'static str,
    /// Lifecycle state (`"running"`, `"stopped"`, or `"unavailable"`).
    pub state: &'static str,
}

/// Metadata DTO describing one registered local Stratomicon vault.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntryDto {
    /// Stable unique vault identifier preserved across renames and moves.
    pub id: String,
    /// Display name derived from the vault directory basename.
    pub name: String,
    /// Parent directory path displayed beneath the vault name.
    pub parent_path: String,
    /// Normalized full directory path of the vault on disk.
    pub path: String,
}

impl From<VaultEntry> for VaultEntryDto {
    fn from(entry: VaultEntry) -> Self {
        Self {
            id: entry.id,
            name: entry.name,
            parent_path: entry.parent_path,
            path: entry.path,
        }
    }
}

/// Complete response DTO returned after creating, renaming, or moving a registered vault.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultMutationResultDto {
    /// True when the operation changed or reopened the active vault.
    pub active_vault_changed: bool,
    /// Refreshed list of known vaults and active vault selection.
    pub registry: VaultRegistrySnapshotDto,
    /// Fresh [`VaultSnapshotDto`] when the active vault was opened or reopened.
    pub snapshot: Option<VaultSnapshotDto>,
    /// Updated metadata entry for the mutated vault.
    pub vault: VaultEntryDto,
}

impl From<VaultMutationResult> for VaultMutationResultDto {
    fn from(result: VaultMutationResult) -> Self {
        Self {
            active_vault_changed: result.active_vault_changed,
            registry: VaultRegistrySnapshotDto::from(result.registry),
            snapshot: result.snapshot.map(VaultSnapshotDto::from),
            vault: VaultEntryDto::from(result.vault),
        }
    }
}

/// Snapshot DTO describing all known registered vaults and active selection.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultRegistrySnapshotDto {
    /// Identifier of the active vault when present in the list.
    pub active_vault_id: Option<String>,
    /// Normalized path of the currently open vault, when open.
    pub active_vault_path: Option<String>,
    /// Ordered list of known registered vaults.
    pub vaults: Vec<VaultEntryDto>,
}

impl From<VaultRegistrySnapshot> for VaultRegistrySnapshotDto {
    fn from(snapshot: VaultRegistrySnapshot) -> Self {
        Self {
            active_vault_id: snapshot.active_vault_id,
            active_vault_path: snapshot.active_vault_path,
            vaults: snapshot
                .vaults
                .into_iter()
                .map(VaultEntryDto::from)
                .collect(),
        }
    }
}

/// High-level vault snapshot DTO returned after opening or switching a vault.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSnapshotDto {
    /// Indexed summaries for all `.nom` documents.
    pub documents: Vec<DocumentSummaryDto>,
    /// All non-hidden regular files discovered in the vault.
    pub files: Vec<VaultFileEntryDto>,
    /// Sorted normalized relative paths of all non-hidden folders in the vault.
    pub folders: Vec<String>,
    /// Aggregate `SQLite` index statistics.
    pub stats: IndexStatsDto,
    /// Normalized local vault directory path.
    pub vault_path: String,
}

impl From<VaultSnapshot> for VaultSnapshotDto {
    fn from(snapshot: VaultSnapshot) -> Self {
        Self {
            documents: snapshot
                .documents
                .into_iter()
                .map(DocumentSummaryDto::from)
                .collect(),
            files: snapshot
                .files
                .into_iter()
                .map(VaultFileEntryDto::from)
                .collect(),
            folders: snapshot.folders,
            stats: IndexStatsDto::from(snapshot.stats),
            vault_path: snapshot.vault_path,
        }
    }
}
