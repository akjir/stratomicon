// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for disposable per-vault workspace and plugin session state.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use stratomicon_core::{
    WorkspaceStateBatchUpdate, WorkspaceStateEntry, WorkspaceStatePayload, WorkspaceStateSnapshot,
};

/// Wire DTO representing a single Shell or plugin workspace state payload for saving.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStatePayloadDto {
    /// Opaque JSON-serializable state value validated for bounds and nesting depth.
    pub data: JsonValue,
    /// Owner-defined positive schema version (`>= 1`).
    pub version: u32,
}

impl From<WorkspaceStatePayloadDto> for WorkspaceStatePayload {
    fn from(dto: WorkspaceStatePayloadDto) -> Self {
        Self {
            data: dto.data,
            version: dto.version,
        }
    }
}

/// Wire DTO for batch-committing Shell and active plugin state entries atomically.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStateBatchUpdateDto {
    /// Optional vault lifecycle epoch guard preventing stale cross-vault writes.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Per-plugin updates keyed by canonical plugin ID (`Some` saves, `None` clears).
    #[serde(default)]
    pub plugins: BTreeMap<String, Option<WorkspaceStatePayloadDto>>,
    /// Optional Shell-owned state payload update.
    #[serde(default)]
    pub shell: Option<WorkspaceStatePayloadDto>,
}

impl From<WorkspaceStateBatchUpdateDto> for WorkspaceStateBatchUpdate {
    fn from(dto: WorkspaceStateBatchUpdateDto) -> Self {
        Self {
            expected_vault_epoch: dto.expected_vault_epoch,
            plugins: dto
                .plugins
                .into_iter()
                .map(|(plugin_id, payload)| (plugin_id, payload.map(WorkspaceStatePayload::from)))
                .collect(),
            shell: dto.shell.map(WorkspaceStatePayload::from),
        }
    }
}

/// Wire DTO representing one persisted versioned Shell or plugin state entry.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStateEntryDto {
    /// Opaque JSON-serializable state payload.
    pub data: JsonValue,
    /// Optional UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) of the latest write.
    pub updated_utc: Option<String>,
    /// Owner-defined positive schema version (`>= 1`).
    pub version: u32,
}

impl From<WorkspaceStateEntry> for WorkspaceStateEntryDto {
    fn from(entry: WorkspaceStateEntry) -> Self {
        Self {
            data: entry.data,
            updated_utc: entry.updated_utc,
            version: entry.version,
        }
    }
}

/// Wire DTO returned when saving or clearing workspace state entries.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStateMutationDto {
    /// True when the operation wrote or removed state (false when disabled or absent).
    pub saved: bool,
}

/// Wire DTO representing the active vault's complete workspace state snapshot.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStateSnapshotDto {
    /// Effective per-vault `app.restore_workspace_state` flag (`true` by default).
    pub enabled: bool,
    /// Isolated per-plugin state entries keyed by canonical plugin ID.
    pub plugins: BTreeMap<String, WorkspaceStateEntryDto>,
    /// Optional Shell-owned state entry.
    pub shell: Option<WorkspaceStateEntryDto>,
    /// Active vault lifecycle epoch at snapshot time.
    pub vault_epoch: u64,
    /// Stable 10-character Base62 identifier of the active vault when open.
    pub vault_id: Option<String>,
}

impl From<WorkspaceStateSnapshot> for WorkspaceStateSnapshotDto {
    fn from(snapshot: WorkspaceStateSnapshot) -> Self {
        Self {
            enabled: snapshot.enabled,
            plugins: snapshot
                .plugins
                .into_iter()
                .map(|(plugin_id, entry)| (plugin_id, WorkspaceStateEntryDto::from(entry)))
                .collect(),
            shell: snapshot.shell.map(WorkspaceStateEntryDto::from),
            vault_epoch: snapshot.vault_epoch,
            vault_id: snapshot.vault_id,
        }
    }
}
