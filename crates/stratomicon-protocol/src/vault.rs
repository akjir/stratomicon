// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for vault snapshots, vault registries, index statistics, and runtime status.

use std::net::SocketAddr;

use serde::Serialize;
use stratomicon_core::{
    MemoryTrimReport, RuntimeStatus, SettingsDocument, SkippedPluginCandidate, VaultEntry,
    VaultMutationResult, VaultRegistrySnapshot, VaultSnapshot,
    DEFAULT_SETTINGS_SERVER_BIND_ADDRESS,
};

use crate::entities::{EntitySummaryDto, IndexHealthSnapshotDto, IndexStatsDto};
use crate::files::VaultFileEntryDto;

/// Serializable summary returned after trimming reclaimable WASM and `SQLite` runtime caches.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryTrimReportDto {
    /// Number of compiled WASM modules evicted from the LRU module cache.
    pub cleared_wasm_modules: usize,
    /// True when an open vault's `SQLite` index ran `wal_checkpoint(PASSIVE)` and `shrink_memory`.
    pub trimmed_index: bool,
}

impl From<MemoryTrimReport> for MemoryTrimReportDto {
    fn from(report: MemoryTrimReport) -> Self {
        Self {
            cleared_wasm_modules: report.cleared_wasm_modules,
            trimmed_index: report.trimmed_index,
        }
    }
}

/// Serializable non-superseded external plugin package load failure surfaced in runtime status.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalPluginLoadErrorDto {
    /// Archive filename or directory basename of the failed candidate package.
    pub candidate_name: String,
    /// Stable machine-readable `PluginError::code()` describing the failure class.
    pub error_code: &'static str,
    /// Optional validated plugin identifier parsed from `plugin.nom` when available.
    pub plugin_id: Option<String>,
    /// Explicit sanitized diagnostic naming the candidate and explaining why it failed.
    pub reason: String,
    /// Optional validated `SemVer` 2.0.0 version parsed from `plugin.nom` when available.
    pub version: Option<String>,
}

impl From<SkippedPluginCandidate> for ExternalPluginLoadErrorDto {
    fn from(candidate: SkippedPluginCandidate) -> Self {
        Self {
            candidate_name: candidate.candidate_name,
            error_code: candidate.error_code,
            plugin_id: candidate.plugin_id,
            reason: candidate.reason,
            version: candidate.version,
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
    /// Non-superseded external plugin package load failures from the latest vault scan.
    pub external_plugin_errors: Vec<ExternalPluginLoadErrorDto>,
    /// Normalized `<vault_path>/.stratomicon/plugins` directory path when a vault path is set.
    pub external_plugins_path: Option<String>,
    /// Canonical lowercase health identifier.
    pub health: &'static str,
    /// Observable `SQLite` index consistency snapshot when a vault is open.
    pub index_health: Option<IndexHealthSnapshotDto>,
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
            external_plugin_errors: status
                .external_plugin_errors
                .into_iter()
                .map(ExternalPluginLoadErrorDto::from)
                .collect(),
            external_plugins_path: status.external_plugins_path,
            health: status.health.as_str(),
            index_health: status.index_health.map(IndexHealthSnapshotDto::from),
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
    /// Configured `server.allow_remote_vault_switch` flag from `global:server` settings.
    pub allow_remote_vault_switch: bool,
    /// Configured `server.auto_start` flag from `global:server` settings.
    pub auto_start: bool,
    /// Configured `server.bind_address` string from `global:server` settings.
    pub bind_address: String,
    /// Active bound socket address when running.
    pub listen_address: Option<String>,
    /// Configured `server.mcp_enabled` flag from `global:server` settings.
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
    /// Indexed summaries for all Layer-1-valid `.nom` entities.
    pub entities: Vec<EntitySummaryDto>,
    /// All non-hidden regular files discovered in the vault.
    pub files: Vec<VaultFileEntryDto>,
    /// Sorted normalized relative paths of all non-hidden folders in the vault.
    pub folders: Vec<String>,
    /// Current `SQLite` index consistency status and pending recovery report.
    pub index_health: IndexHealthSnapshotDto,
    /// Aggregate `SQLite` index statistics.
    pub stats: IndexStatsDto,
    /// Normalized local vault directory path.
    pub vault_path: String,
}

impl From<VaultSnapshot> for VaultSnapshotDto {
    fn from(snapshot: VaultSnapshot) -> Self {
        Self {
            entities: snapshot
                .entities
                .into_iter()
                .map(EntitySummaryDto::from)
                .collect(),
            files: snapshot
                .files
                .into_iter()
                .map(VaultFileEntryDto::from)
                .collect(),
            folders: snapshot.folders,
            index_health: IndexHealthSnapshotDto::from(snapshot.index_health),
            stats: IndexStatsDto::from(snapshot.stats),
            vault_path: snapshot.vault_path,
        }
    }
}

/// Builds a normalized [`ServerStatusDto`] from effective settings and current server lifecycle state.
#[must_use]
pub fn build_server_status(
    document: &SettingsDocument,
    listen_address: Option<SocketAddr>,
    mode: &'static str,
    supported: bool,
) -> ServerStatusDto {
    let bind_address = document
        .get_global_str("server", "bind_address")
        .unwrap_or(DEFAULT_SETTINGS_SERVER_BIND_ADDRESS)
        .to_owned();
    let mcp_enabled = document
        .get_global_bool("server", "mcp_enabled")
        .unwrap_or(true);

    if !supported {
        return ServerStatusDto {
            allow_remote_vault_switch: false,
            auto_start: false,
            bind_address,
            listen_address: None,
            mcp_enabled,
            mcp_url: None,
            mode: "unavailable",
            state: "unavailable",
        };
    }

    let allow_remote_vault_switch = document
        .get_global_bool("server", "allow_remote_vault_switch")
        .unwrap_or(false);
    let auto_start = document
        .get_global_bool("server", "auto_start")
        .unwrap_or(false);
    let formatted_listen = listen_address.map(|address| address.to_string());
    let mcp_url = if mcp_enabled {
        formatted_listen
            .as_deref()
            .map(|address| format!("http://{address}/mcp"))
    } else {
        None
    };

    ServerStatusDto {
        allow_remote_vault_switch,
        auto_start,
        bind_address,
        listen_address: formatted_listen,
        mcp_enabled,
        mcp_url,
        mode,
        state: if listen_address.is_some() {
            "running"
        } else {
            "stopped"
        },
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_core::{
        CoreApi, RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
    };

    use super::*;

    #[test]
    fn build_server_status_covers_unavailable_stopped_and_running_modes() {
        let mut api = CoreApi::new(RuntimeMode::LocalVault);
        let _ = api
            .settings_set(
                &SettingsScope::global("server").expect("scope"),
                "auto_start",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("set auto_start");
        let document = api.settings_document();

        let unavailable = build_server_status(document, None, "embedded", false);
        assert_eq!(unavailable.mode, "unavailable");
        assert_eq!(unavailable.state, "unavailable");
        assert!(!unavailable.auto_start);
        assert!(unavailable.mcp_url.is_none());

        let stopped = build_server_status(document, None, "standalone", true);
        assert_eq!(stopped.mode, "standalone");
        assert_eq!(stopped.state, "stopped");
        assert!(stopped.auto_start);

        let bound: SocketAddr = "127.0.0.1:4173".parse().expect("valid socket addr");
        let running = build_server_status(document, Some(bound), "embedded", true);
        assert_eq!(running.mode, "embedded");
        assert_eq!(running.state, "running");
        assert_eq!(running.listen_address.as_deref(), Some("127.0.0.1:4173"));
        assert_eq!(
            running.mcp_url.as_deref(),
            Some("http://127.0.0.1:4173/mcp")
        );
    }
}
