// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for reactive `CoreEvent` and `CoreEventEnvelope` notifications.

use serde::Serialize;
use stratomicon_core::{CoreEvent, CoreEventEnvelope};

use crate::config::ConfigScopeDto;
use crate::entities::IndexStatsDto;

/// Serializable tagged domain event payload streamed over Tauri IPC and HTTP SSE.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum CoreEventDto {
    /// One or more configuration options changed in `config.nom`.
    #[serde(rename_all = "camelCase")]
    ConfigChanged {
        /// Changed option keys inside `scope` (empty when raw `config.nom` was replaced).
        keys: Vec<String>,
        /// Target module or plugin configuration scope.
        scope: ConfigScopeDto,
    },
    /// A new `.nom` entity was created and indexed.
    #[serde(rename_all = "camelCase")]
    EntityCreated {
        /// Root `<entity_directive>` name of the created entity.
        entity_directive: String,
        /// Stable path-independent 10-character Base62 entity identifier.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A `.nom` entity was deleted from disk and removed from `SQLite`.
    #[serde(rename_all = "camelCase")]
    EntityDeleted {
        /// Stable identifier of the deleted entity.
        entity_id: String,
        /// Normalized relative path previously occupied by the entity.
        relative_path: String,
    },
    /// A `.nom` entity moved or renamed while preserving its stable identifier.
    #[serde(rename_all = "camelCase")]
    EntityMoved {
        /// Stable path-independent entity identifier.
        entity_id: String,
        /// Normalized relative path after moving.
        new_relative_path: String,
        /// Normalized relative path before moving.
        old_relative_path: String,
    },
    /// An existing `.nom` entity was updated and re-indexed.
    #[serde(rename_all = "camelCase")]
    EntityUpdated {
        /// Stable path-independent entity identifier.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A new non-hidden folder was created inside the active vault.
    #[serde(rename_all = "camelCase")]
    FolderCreated {
        /// Normalized relative folder path.
        relative_path: String,
    },
    /// A non-hidden folder was deleted from the active vault.
    #[serde(rename_all = "camelCase")]
    FolderDeleted {
        /// Normalized relative folder path.
        relative_path: String,
    },
    /// A non-hidden folder was renamed inside the active vault.
    #[serde(rename_all = "camelCase")]
    FolderRenamed {
        /// Normalized relative folder path after renaming.
        new_relative_path: String,
        /// Normalized relative folder path before renaming.
        old_relative_path: String,
    },
    /// The disposable `SQLite` index was rebuilt from canonical `.nom` files.
    #[serde(rename_all = "camelCase")]
    IndexRebuilt {
        /// Refreshed aggregate index statistics.
        stats: IndexStatsDto,
    },
    /// Diagnostic logs were cleared.
    LogsCleared,
    /// Diagnostic log buffer recorded a new entry.
    #[serde(rename_all = "camelCase")]
    LogsUpdated {
        /// Current `[ERROR]` + `[CRASH]` count.
        error_count: usize,
        /// Monotonic log revision counter.
        revision: u64,
        /// Current total recorded entries.
        total_entries: usize,
        /// Current `[WARN]` count.
        warning_count: usize,
    },
    /// Loaded plugin descriptors or WASM policy state changed.
    PluginsChanged,
    /// Client missed buffered events and must reload full snapshots.
    #[serde(rename_all = "camelCase")]
    ResyncRequired {
        /// Machine-readable reason code.
        reason: String,
    },
    /// A watched desktop OS directory reported a filesystem change.
    #[serde(rename_all = "camelCase")]
    SystemFsChanged {
        /// Lowercase change kind (`created`, `modified`, `deleted`, or `renamed`).
        change_kind: String,
        /// Absolute filesystem path reported by the watcher.
        path: String,
        /// Active watch handle identifier.
        watch_id: String,
    },
    /// The previously active vault finished unloading.
    #[serde(rename_all = "camelCase")]
    VaultClosed {
        /// Normalized path of the closed vault.
        previous_vault_path: String,
    },
    /// The active vault began deterministic teardown.
    #[serde(rename_all = "camelCase")]
    VaultClosing {
        /// Normalized path of the vault being closed.
        vault_path: String,
    },
    /// A non-`.nom` vault file was created, modified, or deleted.
    #[serde(rename_all = "camelCase")]
    VaultFileChanged {
        /// Lowercase filesystem change kind (`created`, `modified`, or `deleted`).
        change_kind: &'static str,
        /// Normalized relative vault file path.
        relative_path: String,
    },
    /// A non-`.nom` vault file was moved or renamed inside the active vault.
    #[serde(rename_all = "camelCase")]
    VaultFileMoved {
        /// Normalized relative vault file path after moving or renaming.
        new_relative_path: String,
        /// Normalized relative vault file path before moving or renaming.
        old_relative_path: String,
    },
    /// A vault finished opening, indexing, and loading external plugins.
    #[serde(rename_all = "camelCase")]
    VaultOpened {
        /// Aggregate `SQLite` index statistics.
        stats: IndexStatsDto,
        /// Registered stable vault identifier when present.
        vault_id: Option<String>,
        /// Normalized vault directory path.
        vault_path: String,
    },
    /// The known-vault list in `section "vaults"` changed.
    VaultRegistryChanged,
}

impl From<CoreEvent> for CoreEventDto {
    fn from(event: CoreEvent) -> Self {
        match event {
            CoreEvent::ConfigChanged { keys, scope } => Self::ConfigChanged {
                keys,
                scope: ConfigScopeDto {
                    kind: scope.kind_str().to_owned(),
                    name: scope.name().to_owned(),
                },
            },
            CoreEvent::EntityCreated {
                entity_directive,
                entity_id,
                relative_path,
            } => Self::EntityCreated {
                entity_directive,
                entity_id,
                relative_path,
            },
            CoreEvent::EntityDeleted {
                entity_id,
                relative_path,
            } => Self::EntityDeleted {
                entity_id,
                relative_path,
            },
            CoreEvent::EntityMoved {
                entity_id,
                new_relative_path,
                old_relative_path,
            } => Self::EntityMoved {
                entity_id,
                new_relative_path,
                old_relative_path,
            },
            CoreEvent::EntityUpdated {
                entity_id,
                relative_path,
            } => Self::EntityUpdated {
                entity_id,
                relative_path,
            },
            CoreEvent::FolderCreated { relative_path } => Self::FolderCreated { relative_path },
            CoreEvent::FolderDeleted { relative_path } => Self::FolderDeleted { relative_path },
            CoreEvent::FolderRenamed {
                new_relative_path,
                old_relative_path,
            } => Self::FolderRenamed {
                new_relative_path,
                old_relative_path,
            },
            CoreEvent::IndexRebuilt { stats } => Self::IndexRebuilt {
                stats: IndexStatsDto::from(stats),
            },
            other => map_runtime_and_vault_event(other),
        }
    }
}

/// Converts runtime, log, system filesystem, and vault lifecycle [`CoreEvent`] variants into DTOs.
fn map_runtime_and_vault_event(event: CoreEvent) -> CoreEventDto {
    match event {
        CoreEvent::LogsCleared => CoreEventDto::LogsCleared,
        CoreEvent::LogsUpdated {
            error_count,
            revision,
            total_entries,
            warning_count,
        } => CoreEventDto::LogsUpdated {
            error_count,
            revision,
            total_entries,
            warning_count,
        },
        CoreEvent::PluginsChanged => CoreEventDto::PluginsChanged,
        CoreEvent::ResyncRequired { reason } => CoreEventDto::ResyncRequired { reason },
        CoreEvent::SystemFsChanged {
            change_kind,
            path,
            watch_id,
        } => CoreEventDto::SystemFsChanged {
            change_kind,
            path,
            watch_id,
        },
        CoreEvent::VaultClosed {
            previous_vault_path,
        } => CoreEventDto::VaultClosed {
            previous_vault_path,
        },
        CoreEvent::VaultClosing { vault_path } => CoreEventDto::VaultClosing { vault_path },
        CoreEvent::VaultFileChanged {
            change_kind,
            relative_path,
        } => CoreEventDto::VaultFileChanged {
            change_kind: change_kind.as_str(),
            relative_path,
        },
        CoreEvent::VaultFileMoved {
            new_relative_path,
            old_relative_path,
        } => CoreEventDto::VaultFileMoved {
            new_relative_path,
            old_relative_path,
        },
        CoreEvent::VaultOpened {
            stats,
            vault_id,
            vault_path,
        } => CoreEventDto::VaultOpened {
            stats: IndexStatsDto::from(stats),
            vault_id,
            vault_path,
        },
        CoreEvent::VaultRegistryChanged => CoreEventDto::VaultRegistryChanged,
        _ => CoreEventDto::ResyncRequired {
            reason: "unmapped_core_event".to_owned(),
        },
    }
}

/// Serializable camelCase event envelope shared across Tauri IPC, HTTP SSE, and `transport.js`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreEventEnvelopeDto {
    /// Typed domain event payload.
    pub event: CoreEventDto,
    /// Monotonic event sequence number.
    pub seq: u64,
    /// Lowercase mutation source identifier (`ui`, `api`, `mcp`, `sync`, `file_watcher`, `core`).
    pub source: &'static str,
    /// Active vault lifecycle epoch counter.
    pub vault_epoch: u64,
}

impl From<CoreEventEnvelope> for CoreEventEnvelopeDto {
    fn from(envelope: CoreEventEnvelope) -> Self {
        Self {
            event: CoreEventDto::from(envelope.event),
            seq: envelope.seq,
            source: envelope.source.as_str(),
            vault_epoch: envelope.vault_epoch,
        }
    }
}
