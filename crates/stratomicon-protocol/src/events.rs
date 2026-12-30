// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for reactive `CoreEvent` and `CoreEventEnvelope` notifications.

use serde::Serialize;
use stratomicon_core::{CoreEvent, CoreEventEnvelope};

use crate::entities::{IndexHealthSnapshotDto, IndexStatsDto};
use crate::settings::SettingsScopeDto;

/// Forwards identically structured [`CoreEvent`] variants into [`CoreEventDto`].
macro_rules! forward_core_event {
    (
        $event:expr,
        { $($variant:ident { $($field:ident),+ $(,)? }),* $(,)? },
        { $($rest:tt)* }
    ) => {
        match $event {
            $(CoreEvent::$variant { $($field),+ } => Self::$variant { $($field),+ },)*
            $($rest)*
        }
    };
}

/// Serializable tagged domain event payload streamed over Tauri IPC and HTTP SSE.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum CoreEventDto {
    /// A tracked batch change group started, recorded a step, finished, or was cancelled.
    #[serde(rename_all = "camelCase")]
    ChangeGroupUpdated {
        /// Stable unique change group identifier (`cg-<10-base62>`).
        change_group_id: String,
        /// True when the change group runs exclusively in dry-run preview mode.
        dry_run: bool,
        /// Count of failed steps recorded so far.
        failed_count: usize,
        /// Optional caller-declared planned step count.
        planned_count: Option<usize>,
        /// Count of dry-run previewed steps recorded so far.
        previewed_count: usize,
        /// Current lifecycle state (`"active"`, `"completed"`, `"cancelled"`, `"partially_failed"`).
        status: &'static str,
        /// Count of committed steps recorded so far.
        succeeded_count: usize,
        /// Short title identifying the change group.
        title: String,
    },
    /// A new `.nom` entity was created and indexed.
    #[serde(rename_all = "camelCase")]
    EntityCreated {
        /// Number of Top-Level Blocks inside the created entity when known.
        block_count: Option<usize>,
        /// Root `<entity_directive>` name of the created entity.
        entity_directive: String,
        /// Stable path-independent 10-character Base62 entity identifier.
        entity_id: String,
        /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`) when known.
        modified: Option<String>,
        /// Normalized relative `.nom` file path.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` content revision when known.
        revision: Option<String>,
        /// Display title derived from the `.nom` filename stem.
        title: String,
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
        /// Updated display title derived from the new `.nom` filename stem.
        title: String,
    },
    /// An existing `.nom` entity was updated and re-indexed.
    #[serde(rename_all = "camelCase")]
    EntityUpdated {
        /// Number of Top-Level Blocks inside the saved entity when known.
        block_count: Option<usize>,
        /// Root `<entity_directive>` name of the saved entity.
        entity_directive: String,
        /// Stable path-independent entity identifier.
        entity_id: String,
        /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`) when known.
        modified: Option<String>,
        /// Normalized relative `.nom` file path.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` content revision when known.
        revision: Option<String>,
        /// Display title derived from the `.nom` filename stem.
        title: String,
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
    /// The disposable `SQLite` index consistency status or pending recovery set changed.
    #[serde(rename_all = "camelCase")]
    IndexHealthChanged {
        /// Observable consistency snapshot of the active vault's `SQLite` index.
        health: IndexHealthSnapshotDto,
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
        /// Current `[CRASH]` count.
        crash_count: usize,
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
    /// One or more settings keys changed in a `SettingsStore` bucket.
    #[serde(rename_all = "camelCase")]
    SettingsChanged {
        /// Storage bucket modified (`"device"`, `"vault_local"`, or `"vault_shared"`).
        bucket: &'static str,
        /// Changed option keys inside `scope`.
        keys: Vec<String>,
        /// Target Global domain or Plugin namespace.
        scope: SettingsScopeDto,
    },
    /// A synchronization cycle finished cleanly (possibly recording unresolved conflicts).
    #[serde(rename_all = "camelCase")]
    SyncCompleted {
        /// Number of unresolved conflicts remaining after the cycle.
        conflict_count: usize,
        /// Number of local files deferred due to concurrent local OCC edits.
        deferred_local_occ_count: usize,
        /// Number of files deleted locally to match remote deletions.
        deleted_local_count: usize,
        /// Number of files deleted on remote to match local deletions.
        deleted_remote_count: usize,
        /// UTC timestamp when the synchronization cycle completed (`YYYY-MM-DDTHH:MM:SSZ`).
        last_synced_at: String,
        /// Number of files cleanly merged via a `SyncHandler`.
        merged_count: usize,
        /// Number of `.nom` entities moved locally.
        moved_local_count: usize,
        /// Number of `.nom` entities moved remotely.
        moved_remote_count: usize,
        /// Number of files pulled from remote into local disk and `SQLite`.
        pulled_count: usize,
        /// Number of files pushed to remote via CAS.
        pushed_count: usize,
    },
    /// Unresolved synchronization conflicts in `.stratomicon/sync/conflicts.json` changed.
    #[serde(rename_all = "camelCase")]
    SyncConflictsChanged {
        /// Sorted deterministic conflict identifiers (`sc-<16-hex>`) currently unresolved.
        conflict_ids: Vec<String>,
        /// Total count of unresolved synchronization conflicts currently persisted.
        unresolved_count: usize,
    },
    /// A synchronization cycle detected one or more unresolved conflicts requiring user review.
    #[serde(rename_all = "camelCase")]
    SyncConflictsDetected {
        /// Sorted deterministic conflict identifiers (`sc-<16-hex>`) detected or still unresolved.
        conflict_ids: Vec<String>,
        /// Total count of unresolved synchronization conflicts currently persisted.
        unresolved_count: usize,
    },
    /// A synchronization cycle aborted with a sanitized error (never exposing secrets).
    #[serde(rename_all = "camelCase")]
    SyncFailed {
        /// Stable machine-readable error code matching `CoreError::code`.
        error_code: String,
        /// Sanitized Sentence-case diagnostic message safe for UI display and logs.
        message: String,
    },
    /// A synchronization cycle started for the active vault.
    #[serde(rename_all = "camelCase")]
    SyncStarted {
        /// Trigger source identifier (for example `"manual"` or `"interval"`).
        trigger: String,
    },
    /// A desktop storage or removable device was attached, mounted, unmounted, removed, or updated.
    #[serde(rename_all = "camelCase")]
    SystemDevicesChanged {
        /// Transport bus classification (`"usb"`, `"nvme"`, `"sata"`, `"sd"`, `"network"`, `"virtual"`, or `"unknown"`).
        bus_type: String,
        /// Lowercase inventory transition (`"added"`, `"mounted"`, `"unmounted"`, `"removed"`, or `"changed"`).
        change_kind: String,
        /// Stable host-generated device identifier.
        device_id: String,
        /// Filesystem type identifier when mounted or probed.
        fs_type: Option<String>,
        /// True when the volume is currently mounted at `mount_path`.
        is_mounted: bool,
        /// True when the host classifies the device or media as removable.
        is_removable: bool,
        /// Human-readable device or volume display label.
        label: String,
        /// Canonical mount point path when mounted.
        mount_path: Option<String>,
        /// Owning plugin identifier scoped to this active device watch (stripped before plugin delivery).
        #[serde(skip_serializing_if = "Option::is_none")]
        owner_plugin_id: Option<String>,
        /// Active watch handle identifier.
        watch_id: String,
    },
    /// A watched desktop OS directory reported a filesystem change.
    #[serde(rename_all = "camelCase")]
    SystemFsChanged {
        /// Lowercase change kind (`created`, `modified`, `deleted`, or `renamed`).
        change_kind: String,
        /// Owning plugin identifier scoped to this active directory watch (stripped before plugin delivery).
        #[serde(skip_serializing_if = "Option::is_none")]
        owner_plugin_id: Option<String>,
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
        /// Canonical `sha256:<64-lowercase-hex>` content revision when a content write occurred.
        revision: Option<String>,
    },
    /// A non-`.nom` vault file was moved or renamed inside the active vault.
    #[serde(rename_all = "camelCase")]
    VaultFileMoved {
        /// Normalized relative vault file path after moving or renaming.
        new_relative_path: String,
        /// Normalized relative vault file path before moving or renaming.
        old_relative_path: String,
    },
    /// Hierarchical XMP metadata tags for a vault image were created, updated, or cleared.
    #[serde(rename_all = "camelCase")]
    VaultFileTagsUpdated {
        /// Normalized relative vault file path of the image.
        relative_path: String,
        /// Normalized relative path of the active `.xmp` sidecar when present.
        sidecar_path: Option<String>,
        /// Active metadata source (`sidecar`, `embedded`, or `none`).
        source: &'static str,
        /// Updated canonically sorted hierarchical tags.
        tags: Vec<String>,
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
        forward_core_event!(
            event,
            {
                EntityCreated {
                    block_count,
                    entity_directive,
                    entity_id,
                    modified,
                    relative_path,
                    revision,
                    title,
                },
                EntityDeleted { entity_id, relative_path },
                EntityMoved {
                    entity_id,
                    new_relative_path,
                    old_relative_path,
                    title,
                },
                EntityUpdated {
                    block_count,
                    entity_directive,
                    entity_id,
                    modified,
                    relative_path,
                    revision,
                    title,
                },
                FolderCreated { relative_path },
                FolderDeleted { relative_path },
                FolderRenamed { new_relative_path, old_relative_path },
                LogsUpdated {
                    crash_count,
                    error_count,
                    revision,
                    total_entries,
                    warning_count,
                },
                ResyncRequired { reason },
                SyncCompleted {
                    conflict_count,
                    deferred_local_occ_count,
                    deleted_local_count,
                    deleted_remote_count,
                    last_synced_at,
                    merged_count,
                    moved_local_count,
                    moved_remote_count,
                    pulled_count,
                    pushed_count,
                },
                SyncConflictsChanged { conflict_ids, unresolved_count },
                SyncConflictsDetected { conflict_ids, unresolved_count },
                SyncFailed { error_code, message },
                SyncStarted { trigger },
                SystemDevicesChanged {
                    bus_type,
                    change_kind,
                    device_id,
                    fs_type,
                    is_mounted,
                    is_removable,
                    label,
                    mount_path,
                    owner_plugin_id,
                    watch_id,
                },
                SystemFsChanged {
                    change_kind,
                    owner_plugin_id,
                    path,
                    watch_id,
                },
                VaultClosed { previous_vault_path },
                VaultClosing { vault_path },
                VaultFileMoved { new_relative_path, old_relative_path },
            },
            {
                CoreEvent::ChangeGroupUpdated {
                    change_group_id,
                    dry_run,
                    failed_count,
                    planned_count,
                    previewed_count,
                    status,
                    succeeded_count,
                    title,
                } => Self::ChangeGroupUpdated {
                    change_group_id,
                    dry_run,
                    failed_count,
                    planned_count,
                    previewed_count,
                    status: status.as_str(),
                    succeeded_count,
                    title,
                },
                CoreEvent::IndexHealthChanged { health } => Self::IndexHealthChanged {
                    health: IndexHealthSnapshotDto::from(health),
                },
                CoreEvent::IndexRebuilt { stats } => Self::IndexRebuilt {
                    stats: IndexStatsDto::from(stats),
                },
                CoreEvent::LogsCleared => Self::LogsCleared,
                CoreEvent::PluginsChanged => Self::PluginsChanged,
                CoreEvent::SettingsChanged {
                    bucket,
                    keys,
                    scope,
                } => Self::SettingsChanged {
                    bucket: bucket.as_str(),
                    keys,
                    scope: SettingsScopeDto::from_core(&scope),
                },
                CoreEvent::VaultFileChanged {
                    change_kind,
                    relative_path,
                    revision,
                } => Self::VaultFileChanged {
                    change_kind: change_kind.as_str(),
                    relative_path,
                    revision,
                },
                CoreEvent::VaultFileTagsUpdated {
                    relative_path,
                    sidecar_path,
                    source,
                    tags,
                } => Self::VaultFileTagsUpdated {
                    relative_path,
                    sidecar_path,
                    source: source.as_str(),
                    tags,
                },
                CoreEvent::VaultOpened { stats, vault_id, vault_path } => Self::VaultOpened {
                    stats: IndexStatsDto::from(stats),
                    vault_id,
                    vault_path,
                },
                CoreEvent::VaultRegistryChanged => Self::VaultRegistryChanged,
            }
        )
    }
}

/// Serializable camelCase event envelope shared across Tauri IPC, HTTP SSE, and `frontend/transport/`.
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
