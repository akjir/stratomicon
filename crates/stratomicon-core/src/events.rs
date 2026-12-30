// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded, `std`-only domain event bus for `stratomicon-core` state transitions.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;

use stratomicon_library::PathExclusionSet;

use crate::change_group::ChangeGroupStatus;
use crate::error::CoreError;
use crate::index_health::IndexHealthSnapshot;
use crate::nom::IndexStats;
use crate::settings::{SettingsBucket, SettingsScope};
use crate::storage::file_tags::FileTagSource;

/// Maximum unique vault-relative paths reconciled individually before escalating to a bulk rescan.
pub const MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS: usize = 64;

/// Maximum concurrent synchronous event subscribers registered on a single [`crate::CoreApi`].
pub const MAX_EVENT_SUBSCRIBERS: usize = 64;

/// Maximum committed event envelopes retained in memory for sequence replay.
pub const MAX_RETAINED_EVENTS: usize = 512;

/// Typed domain event emitted whenever `stratomicon-core` commits a state transition.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CoreEvent {
    /// A tracked batch change group started, recorded a step, finished, or was cancelled.
    ChangeGroupUpdated {
        /// Stable unique identifier of the change group (`cg-<10-base62>`).
        change_group_id: String,
        /// True when the change group runs exclusively in dry-run preview mode.
        dry_run: bool,
        /// Number of failed steps recorded so far.
        failed_count: usize,
        /// Optional caller-declared total planned step count.
        planned_count: Option<usize>,
        /// Number of dry-run previewed steps recorded so far.
        previewed_count: usize,
        /// Current lifecycle state of the change group.
        status: ChangeGroupStatus,
        /// Number of committed steps recorded so far.
        succeeded_count: usize,
        /// Short title identifying the change group.
        title: String,
    },
    /// One or more settings keys changed in a `SettingsStore` bucket.
    SettingsChanged {
        /// Storage bucket modified (`Device`, `VaultLocal`, or `VaultShared`).
        bucket: SettingsBucket,
        /// Option keys changed inside `scope`.
        keys: Vec<String>,
        /// Target settings scope (`Global` domain or `Plugin` namespace).
        scope: SettingsScope,
    },
    /// A new `.nom` entity was created and indexed.
    EntityCreated {
        /// Number of Top-Level Blocks inside the created entity when known.
        block_count: Option<usize>,
        /// Root `<entity_directive>` name of the created entity.
        entity_directive: String,
        /// Stable path-independent 10-character Base62 entity identifier.
        entity_id: String,
        /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`) when known.
        modified: Option<String>,
        /// Normalized relative `.nom` file path inside the active vault.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` content revision persisted on disk when known.
        revision: Option<String>,
        /// Display title derived from the `.nom` filename stem.
        title: String,
    },
    /// A `.nom` entity was deleted from disk and removed from the `SQLite` index.
    EntityDeleted {
        /// Stable identifier of the deleted entity.
        entity_id: String,
        /// Normalized relative path previously occupied by the entity.
        relative_path: String,
    },
    /// A `.nom` entity was moved or renamed while preserving its stable identifier.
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
    /// An existing `.nom` entity's content or metadata was saved and re-indexed.
    EntityUpdated {
        /// Number of Top-Level Blocks inside the saved entity when known.
        block_count: Option<usize>,
        /// Root `<entity_directive>` name of the saved entity.
        entity_directive: String,
        /// Stable path-independent entity identifier.
        entity_id: String,
        /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`) when known.
        modified: Option<String>,
        /// Normalized relative `.nom` file path inside the active vault.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` content revision persisted on disk when known.
        revision: Option<String>,
        /// Display title derived from the `.nom` filename stem.
        title: String,
    },
    /// A new non-hidden folder was created inside the active vault.
    FolderCreated {
        /// Normalized relative folder path inside the active vault.
        relative_path: String,
    },
    /// A non-hidden folder was deleted from the active vault.
    FolderDeleted {
        /// Normalized relative folder path removed from the active vault.
        relative_path: String,
    },
    /// A non-hidden folder was renamed or moved inside the active vault.
    FolderRenamed {
        /// Normalized relative folder path after renaming.
        new_relative_path: String,
        /// Normalized relative folder path before renaming.
        old_relative_path: String,
    },
    /// The disposable `SQLite` index consistency state or pending dirty set changed.
    IndexHealthChanged {
        /// Observable consistency snapshot of the active vault's `SQLite` index.
        health: IndexHealthSnapshot,
    },
    /// The disposable `SQLite` index was rebuilt from canonical `.nom` files.
    IndexRebuilt {
        /// Refreshed aggregate index statistics.
        stats: IndexStats,
    },
    /// Diagnostic log buffer and local daily log files were cleared.
    LogsCleared,
    /// A diagnostic log entry was recorded into the active log stream.
    LogsUpdated {
        /// Current count of `[CRASH]` entries.
        crash_count: usize,
        /// Current count of `[ERROR]` and `[CRASH]` entries.
        error_count: usize,
        /// Monotonic log revision counter.
        revision: u64,
        /// Current count of recorded diagnostic entries.
        total_entries: usize,
        /// Current count of `[WARN]` entries.
        warning_count: usize,
    },
    /// Active plugin descriptors, loaded external plugins, or WASM policy state changed.
    PluginsChanged,
    /// Consumer missed retained events and must reload full snapshots from `CoreApi`.
    ResyncRequired {
        /// Machine-readable reason code explaining why full resynchronization is needed.
        reason: String,
    },
    /// A synchronization cycle finished cleanly (possibly recording unresolved conflicts).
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
    /// Unresolved synchronization conflicts in `.stratomicon/sync/conflicts.json` were added, updated, or cleared.
    SyncConflictsChanged {
        /// Sorted deterministic conflict identifiers (`sc-<16-hex>`) currently unresolved.
        conflict_ids: Vec<String>,
        /// Total number of unresolved synchronization conflicts currently persisted.
        unresolved_count: usize,
    },
    /// A synchronization cycle detected one or more unresolved conflicts requiring user review.
    SyncConflictsDetected {
        /// Sorted deterministic conflict identifiers (`sc-<16-hex>`) detected or still unresolved.
        conflict_ids: Vec<String>,
        /// Total number of unresolved synchronization conflicts currently persisted.
        unresolved_count: usize,
    },
    /// A synchronization cycle aborted with a sanitized error (never containing credentials).
    SyncFailed {
        /// Stable machine-readable error code matching `CoreError::code`.
        error_code: String,
        /// Sanitized Sentence-case diagnostic message safe for UI display and logs.
        message: String,
    },
    /// A synchronization cycle started for the active vault.
    SyncStarted {
        /// Trigger source identifier (for example `"manual"` or `"interval"`).
        trigger: String,
    },
    /// A desktop storage or removable device was attached, mounted, unmounted, removed, or updated.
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
        owner_plugin_id: Option<String>,
        /// Active watch handle identifier returned by `watchDevices`.
        watch_id: String,
    },
    /// A watched desktop OS directory outside the active vault reported a filesystem change.
    SystemFsChanged {
        /// Lowercase filesystem change kind (`created`, `modified`, `deleted`, or `renamed`).
        change_kind: String,
        /// Owning plugin identifier scoped to this active directory watch (stripped before plugin delivery).
        owner_plugin_id: Option<String>,
        /// Absolute path reported by the OS directory watcher.
        path: String,
        /// Active watch handle identifier returned by `watchDirectory`.
        watch_id: String,
    },
    /// The previously active vault finished unloading all vault-scoped resources.
    VaultClosed {
        /// Normalized path of the vault that was closed.
        previous_vault_path: String,
    },
    /// The currently active vault is beginning deterministic teardown before closing or switching.
    VaultClosing {
        /// Normalized path of the vault being unloaded.
        vault_path: String,
    },
    /// A non-`.nom` vault file was created, modified, or deleted.
    VaultFileChanged {
        /// Kind of filesystem change observed or committed.
        change_kind: VaultFileChangeKind,
        /// Normalized relative vault file path.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` content revision when a content write occurred.
        revision: Option<String>,
    },
    /// A non-`.nom` vault file was moved or renamed inside the active vault.
    VaultFileMoved {
        /// Normalized relative vault file path after moving or renaming.
        new_relative_path: String,
        /// Normalized relative vault file path before moving or renaming.
        old_relative_path: String,
    },
    /// Hierarchical XMP metadata tags for a vault image were created, updated, or cleared.
    VaultFileTagsUpdated {
        /// Normalized forward-slash vault-relative path of the image.
        relative_path: String,
        /// Normalized vault-relative path of the active `.xmp` sidecar when present.
        sidecar_path: Option<String>,
        /// Active on-disk metadata source (`sidecar`, `embedded`, or `none`).
        source: FileTagSource,
        /// Updated canonically sorted hierarchical tags (`tag/subtag/...`).
        tags: Vec<String>,
    },
    /// A vault finished opening, indexing, and loading its external plugins.
    VaultOpened {
        /// Aggregate `SQLite` index statistics for the newly opened vault.
        stats: IndexStats,
        /// Registered stable vault identifier when present in `section "vaults"`.
        vault_id: Option<String>,
        /// Normalized directory path of the newly opened vault.
        vault_path: String,
    },
    /// The known-vault registry in `section "vaults"` changed (create, rename, move, remove, switch).
    VaultRegistryChanged,
}

impl CoreEvent {
    /// Returns the canonical `snake_case` event discriminator used across IPC and SSE transports.
    #[must_use]
    pub const fn event_type(&self) -> &'static str {
        match self {
            Self::ChangeGroupUpdated { .. } => "change_group_updated",
            Self::EntityCreated { .. } => "entity_created",
            Self::EntityDeleted { .. } => "entity_deleted",
            Self::EntityMoved { .. } => "entity_moved",
            Self::EntityUpdated { .. } => "entity_updated",
            Self::FolderCreated { .. } => "folder_created",
            Self::FolderDeleted { .. } => "folder_deleted",
            Self::FolderRenamed { .. } => "folder_renamed",
            Self::IndexHealthChanged { .. } => "index_health_changed",
            Self::IndexRebuilt { .. } => "index_rebuilt",
            Self::LogsCleared => "logs_cleared",
            Self::LogsUpdated { .. } => "logs_updated",
            Self::PluginsChanged => "plugins_changed",
            Self::ResyncRequired { .. } => "resync_required",
            Self::SettingsChanged { .. } => "settings_changed",
            Self::SyncCompleted { .. } => "sync_completed",
            Self::SyncConflictsChanged { .. } => "sync_conflicts_changed",
            Self::SyncConflictsDetected { .. } => "sync_conflicts_detected",
            Self::SyncFailed { .. } => "sync_failed",
            Self::SyncStarted { .. } => "sync_started",
            Self::SystemDevicesChanged { .. } => "system_devices_changed",
            Self::SystemFsChanged { .. } => "system_fs_changed",
            Self::VaultClosed { .. } => "vault_closed",
            Self::VaultClosing { .. } => "vault_closing",
            Self::VaultFileChanged { .. } => "vault_file_changed",
            Self::VaultFileMoved { .. } => "vault_file_moved",
            Self::VaultFileTagsUpdated { .. } => "vault_file_tags_updated",
            Self::VaultOpened { .. } => "vault_opened",
            Self::VaultRegistryChanged => "vault_registry_changed",
        }
    }

    /// Returns true when this event is restricted strictly to the local desktop Tauri host
    /// and must never enter the replay ring buffer or stream over HTTP SSE.
    #[must_use]
    pub const fn is_desktop_host_only(&self) -> bool {
        matches!(
            self,
            Self::SystemDevicesChanged { .. } | Self::SystemFsChanged { .. }
        )
    }
}

/// Ordered, sequence-numbered domain event envelope emitted by [`crate::CoreApi`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CoreEventEnvelope {
    /// Typed domain event payload.
    pub event: CoreEvent,
    /// Monotonic event sequence number starting at 1.
    pub seq: u64,
    /// Origin category that triggered the state transition.
    pub source: MutationSource,
    /// Active vault lifecycle epoch at the time this event was committed.
    pub vault_epoch: u64,
}

/// Non-blocking synchronous observer callback registered on [`crate::CoreApi`].
///
/// Implementations must forward events asynchronously (for example into a channel or IPC emitter)
/// and must never re-lock `CoreApi` synchronously inside the callback.
pub type EventCallback = Arc<dyn Fn(&CoreEventEnvelope) + Send + Sync>;

/// Outcome of querying [`crate::CoreApi::events_since`] for sequence-based replay.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EventReplay {
    /// All events strictly newer than the requested sequence number were available in memory.
    Events(Vec<CoreEventEnvelope>),
    /// Requested sequence fell outside the retained ring buffer or exceeded core's current sequence.
    ResyncRequired {
        /// Latest event sequence currently committed by core.
        current_seq: u64,
        /// Machine-readable reason code (`event_buffer_lagged` or `sequence_ahead_of_core`).
        reason: &'static str,
    },
}

/// Opaque handle identifying one registered event subscriber on [`crate::CoreApi`].
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct EventSubscriptionId(u64);

impl EventSubscriptionId {
    /// Creates a subscription identifier from a positive monotonic sequence number.
    #[must_use]
    pub(crate) const fn new(value: u64) -> Self {
        Self(value)
    }

    /// Returns the numeric identifier value.
    #[must_use]
    pub const fn as_u64(self) -> u64 {
        self.0
    }
}

/// Outcome returned after reconciling an externally modified vault file path against disk and `SQLite`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ExternalFileReconcileOutcome {
    /// A new external `.nom` file was parsed, indexed, and announced.
    EntityCreated {
        /// Root `<entity_directive>` of the discovered entity.
        entity_directive: String,
        /// Stable identifier of the discovered entity.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A previously indexed `.nom` file disappeared from disk and was removed from the index.
    EntityDeleted {
        /// Stable identifier of the removed entity.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// An existing entity identifier appeared at a new `.nom` path and was updated in the index.
    EntityMoved {
        /// Stable identifier of the relocated entity.
        entity_id: String,
        /// Normalized relative path after relocation.
        new_relative_path: String,
        /// Normalized relative path before relocation.
        old_relative_path: String,
    },
    /// An existing `.nom` entity changed on disk and was re-indexed.
    EntityUpdated {
        /// Stable identifier of the updated entity.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A non-`.nom` vault file was created, modified, or deleted on disk.
    FileChanged {
        /// Observed change kind (`created`, `modified`, or `deleted`).
        change_kind: VaultFileChangeKind,
        /// Normalized relative vault file path.
        relative_path: String,
    },
    /// The external path did not match any existing file or indexed document.
    Unchanged,
}

/// Coalesced external filesystem change batch submitted by a desktop vault watcher.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ExternalVaultChangeBatch {
    /// Vault-relative folder paths reported as newly created on disk.
    pub created_folders: Vec<String>,
    /// Vault-relative folder paths reported as removed from disk.
    pub deleted_folders: Vec<String>,
    /// Vault-relative file (or ambiguous) paths reported as created, modified, moved, or removed.
    pub file_paths: Vec<String>,
    /// When `true`, skips per-path reconciliation and runs an incremental vault rescan instead.
    pub rescan_vault: bool,
}

impl ExternalVaultChangeBatch {
    /// Returns true when the batch carries no paths and does not request a full rescan.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        !self.rescan_vault
            && self.created_folders.is_empty()
            && self.deleted_folders.is_empty()
            && self.file_paths.is_empty()
    }

    /// Returns the total raw path count across folder and file vectors.
    #[must_use]
    pub fn total_paths(&self) -> usize {
        self.created_folders
            .len()
            .saturating_add(self.deleted_folders.len())
            .saturating_add(self.file_paths.len())
    }
}

/// Structured summary returned after reconciling a coalesced external filesystem batch or rescan.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ExternalVaultReconcileReport {
    /// Count of `.nom` entities created during reconciliation.
    pub entities_created: usize,
    /// Count of `.nom` entities deleted during reconciliation.
    pub entities_deleted: usize,
    /// Count of `.nom` entities moved or renamed during reconciliation.
    pub entities_moved: usize,
    /// Count of `.nom` entities updated during reconciliation.
    pub entities_updated: usize,
    /// Count of non-`.nom` or invalidated `.nom` file-change events emitted.
    pub files_changed: usize,
    /// Count of external folder-creation events emitted.
    pub folders_created: usize,
    /// Count of external folder-deletion events emitted.
    pub folders_deleted: usize,
    /// True when reconciliation escalated to or ran an incremental full-vault rescan.
    pub rescan_performed: bool,
    /// Vault-relative file paths that hit a transient OS I/O lock and may be retried once.
    pub retry_paths: Vec<String>,
    /// Count of paths whose on-disk state already matched `SQLite` with zero changes emitted.
    pub unchanged: usize,
}

impl ExternalVaultReconcileReport {
    /// Returns true when reconciliation observed at least one state change or completed a rescan.
    #[must_use]
    pub const fn has_changes(&self) -> bool {
        self.entities_created > 0
            || self.entities_deleted > 0
            || self.entities_moved > 0
            || self.entities_updated > 0
            || self.files_changed > 0
            || self.folders_created > 0
            || self.folders_deleted > 0
            || self.rescan_performed
    }
}

/// Payload describing one desktop storage or removable device change emitted onto `EventBus`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SystemDeviceChangeEvent {
    /// Transport bus classification (`"usb"`, `"nvme"`, `"sata"`, `"sd"`, `"network"`, `"virtual"`, or `"unknown"`).
    pub bus_type: String,
    /// Lowercase inventory transition (`"added"`, `"mounted"`, `"unmounted"`, `"removed"`, or `"changed"`).
    pub change_kind: String,
    /// Stable host-generated device identifier.
    pub device_id: String,
    /// Filesystem type identifier when mounted or probed.
    pub fs_type: Option<String>,
    /// True when the volume is currently mounted at `mount_path`.
    pub is_mounted: bool,
    /// True when the host classifies the device or media as removable.
    pub is_removable: bool,
    /// Human-readable device or volume display label.
    pub label: String,
    /// Canonical mount point path when mounted.
    pub mount_path: Option<String>,
    /// Owning plugin identifier scoped to this active device watch (stripped before plugin delivery).
    pub owner_plugin_id: Option<String>,
    /// Active watch handle identifier returned by `watchDevices`.
    pub watch_id: String,
}

/// Lightweight immutable snapshot of the active vault's filesystem watch configuration and state.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultWatchTarget {
    /// Pre-canonicalized on-disk vault root directory.
    pub canonical_root: PathBuf,
    /// Compiled vault-level path exclusion rules (`core.excluded_paths`).
    pub exclusions: Arc<PathExclusionSet>,
    /// True while a `WebDAV` synchronization cycle is actively running on this vault.
    pub sync_in_progress: bool,
    /// Active vault lifecycle epoch counter.
    pub vault_epoch: u64,
    /// Effective `app.vault_watch_enabled` flag for the active vault.
    pub watch_enabled: bool,
}

/// Identifies the subsystem or transport origin that initiated a committed core mutation.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum MutationSource {
    /// HTTP REST API request handled by `stratomicon-server`.
    Api,
    /// Internal `stratomicon-core` lifecycle or startup action.
    Core,
    /// Local filesystem watcher detecting external edits inside the vault directory.
    FileWatcher,
    /// Model Context Protocol tool invocation.
    Mcp,
    /// `WebDAV` synchronization engine (`stratomicon-sync`).
    Sync,
    /// Local desktop or mobile GUI action over Tauri IPC.
    Ui,
}

impl MutationSource {
    /// Returns the canonical lowercase identifier for wire serialization.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Api => "api",
            Self::Core => "core",
            Self::FileWatcher => "file_watcher",
            Self::Mcp => "mcp",
            Self::Sync => "sync",
            Self::Ui => "ui",
        }
    }
}

/// Classifies filesystem-level changes to non-`.nom` files inside an active vault.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum VaultFileChangeKind {
    /// A new file appeared inside the vault.
    Created,
    /// An existing file was deleted from disk.
    Deleted,
    /// An existing file's content was updated on disk.
    Modified,
}

impl VaultFileChangeKind {
    /// Returns the canonical lowercase identifier for wire serialization.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Deleted => "deleted",
            Self::Modified => "modified",
        }
    }
}

/// Bounded in-memory event ring buffer and non-blocking synchronous subscriber registry.
pub(crate) struct EventBus {
    content_revision: u64,
    history: VecDeque<CoreEventEnvelope>,
    next_seq: u64,
    next_subscriber_id: u64,
    subscribers: Vec<EventSubscriber>,
}

impl EventBus {
    /// Creates an empty event bus starting at sequence `0` with bounded pre-allocated storage.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            content_revision: 0,
            history: VecDeque::with_capacity(MAX_RETAINED_EVENTS),
            next_seq: 1,
            next_subscriber_id: 1,
            subscribers: Vec::new(),
        }
    }

    /// Returns the monotonic content-mutation revision counter incremented on vault content and plugin changes.
    #[must_use]
    pub(crate) const fn content_revision(&self) -> u64 {
        self.content_revision
    }

    /// Returns the sequence number of the most recently committed event (`0` if none emitted yet).
    #[must_use]
    pub(crate) const fn current_seq(&self) -> u64 {
        self.next_seq.saturating_sub(1)
    }

    /// Commits one domain event, moves it directly into the bounded ring buffer without cloning,
    /// and notifies all subscribers with a borrowed reference to the stored envelope.
    ///
    /// Desktop host-only events (`SystemFsChanged`, `SystemDevicesChanged`) dispatch live with
    /// `seq: 0` without advancing `next_seq` or entering the replay ring buffer so they cannot
    /// leak over HTTP SSE, create sequence gaps, or evict vault events.
    pub(crate) fn emit_and_notify(
        &mut self,
        vault_epoch: u64,
        source: MutationSource,
        event: CoreEvent,
    ) {
        if event.is_desktop_host_only() {
            let envelope = CoreEventEnvelope {
                event,
                seq: 0,
                source,
                vault_epoch,
            };
            for subscriber in &self.subscribers {
                (subscriber.callback)(&envelope);
            }
            return;
        }
        if advances_content_revision(&event) {
            self.content_revision = self.content_revision.wrapping_add(1);
        }
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let envelope = CoreEventEnvelope {
            event,
            seq,
            source,
            vault_epoch,
        };
        if self.history.len() >= MAX_RETAINED_EVENTS {
            let _ = self.history.pop_front();
        }
        self.history.push_back(envelope);

        if let Some(stored) = self.history.back() {
            for subscriber in &self.subscribers {
                (subscriber.callback)(stored);
            }
        }
    }

    /// Replays all retained events with `seq > last_seq` or signals resynchronization when lagged.
    #[must_use]
    pub(crate) fn events_since(&self, last_seq: u64) -> EventReplay {
        let current = self.current_seq();
        if last_seq == current {
            return EventReplay::Events(Vec::new());
        }
        if last_seq > current {
            return EventReplay::ResyncRequired {
                current_seq: current,
                reason: "sequence_ahead_of_core",
            };
        }

        let Some(oldest) = self.history.front() else {
            return EventReplay::ResyncRequired {
                current_seq: current,
                reason: "event_buffer_lagged",
            };
        };
        if last_seq.saturating_add(1) < oldest.seq {
            return EventReplay::ResyncRequired {
                current_seq: current,
                reason: "event_buffer_lagged",
            };
        }

        let remaining = usize::try_from(current.saturating_sub(last_seq)).unwrap_or(0);
        let skip = usize::try_from(last_seq.saturating_add(1).saturating_sub(oldest.seq))
            .unwrap_or(self.history.len());
        let mut replayed = Vec::with_capacity(remaining.min(MAX_RETAINED_EVENTS));
        for envelope in self.history.iter().skip(skip) {
            replayed.push(envelope.clone());
        }
        EventReplay::Events(replayed)
    }

    /// Registers a non-blocking observer callback up to [`MAX_EVENT_SUBSCRIBERS`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::EventSubscriberLimitExceeded`] when the subscriber cap is reached.
    pub(crate) fn subscribe(
        &mut self,
        callback: EventCallback,
    ) -> Result<EventSubscriptionId, CoreError> {
        if self.subscribers.len() >= MAX_EVENT_SUBSCRIBERS {
            return Err(CoreError::EventSubscriberLimitExceeded {
                max_subscribers: MAX_EVENT_SUBSCRIBERS,
            });
        }
        let id = EventSubscriptionId::new(self.next_subscriber_id);
        self.next_subscriber_id = self.next_subscriber_id.saturating_add(1);
        self.subscribers.push(EventSubscriber { callback, id });
        Ok(id)
    }

    /// Removes a previously registered subscriber, returning `true` when found and removed.
    pub(crate) fn unsubscribe(&mut self, subscription_id: EventSubscriptionId) -> bool {
        let before = self.subscribers.len();
        self.subscribers
            .retain(|subscriber| subscriber.id != subscription_id);
        self.subscribers.len() != before
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

/// Internal subscriber entry pairing an opaque handle with its non-blocking callback.
struct EventSubscriber {
    callback: EventCallback,
    id: EventSubscriptionId,
}

/// Returns true when committing `event` indicates vault content or plugin schema state changed.
const fn advances_content_revision(event: &CoreEvent) -> bool {
    matches!(
        event,
        CoreEvent::EntityCreated { .. }
            | CoreEvent::EntityUpdated { .. }
            | CoreEvent::EntityMoved { .. }
            | CoreEvent::EntityDeleted { .. }
            | CoreEvent::FolderCreated { .. }
            | CoreEvent::FolderRenamed { .. }
            | CoreEvent::FolderDeleted { .. }
            | CoreEvent::VaultFileChanged { .. }
            | CoreEvent::VaultFileMoved { .. }
            | CoreEvent::VaultFileTagsUpdated { .. }
            | CoreEvent::PluginsChanged
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_entity_and_log_events(stats: IndexStats) -> Vec<(CoreEvent, &'static str)> {
        vec![
            (
                CoreEvent::ChangeGroupUpdated {
                    change_group_id: "cg-4wElC0mE1a".to_owned(),
                    dry_run: false,
                    failed_count: 0,
                    planned_count: Some(2),
                    previewed_count: 0,
                    status: ChangeGroupStatus::Active,
                    succeeded_count: 1,
                    title: "Batch update".to_owned(),
                },
                "change_group_updated",
            ),
            (
                CoreEvent::SettingsChanged {
                    bucket: SettingsBucket::Device,
                    keys: vec!["theme".to_owned()],
                    scope: SettingsScope::Global("global".to_owned()),
                },
                "settings_changed",
            ),
            (
                CoreEvent::EntityCreated {
                    block_count: Some(0),
                    entity_directive: "record".to_owned(),
                    entity_id: "4wElC0mE1a".to_owned(),
                    modified: Some("2026-12-23T00:00:00Z".to_owned()),
                    relative_path: "a.nom".to_owned(),
                    revision: Some(
                        "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                            .to_owned(),
                    ),
                    title: "a".to_owned(),
                },
                "entity_created",
            ),
            (
                CoreEvent::EntityDeleted {
                    entity_id: "4wElC0mE1a".to_owned(),
                    relative_path: "a.nom".to_owned(),
                },
                "entity_deleted",
            ),
            (
                CoreEvent::EntityMoved {
                    entity_id: "4wElC0mE1a".to_owned(),
                    new_relative_path: "b.nom".to_owned(),
                    old_relative_path: "a.nom".to_owned(),
                    title: "b".to_owned(),
                },
                "entity_moved",
            ),
            (
                CoreEvent::EntityUpdated {
                    block_count: Some(1),
                    entity_directive: "record".to_owned(),
                    entity_id: "4wElC0mE1a".to_owned(),
                    modified: Some("2026-12-23T00:00:01Z".to_owned()),
                    relative_path: "b.nom".to_owned(),
                    revision: Some(
                        "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                            .to_owned(),
                    ),
                    title: "b".to_owned(),
                },
                "entity_updated",
            ),
            (
                CoreEvent::FolderCreated {
                    relative_path: "inbox".to_owned(),
                },
                "folder_created",
            ),
            (
                CoreEvent::FolderDeleted {
                    relative_path: "inbox".to_owned(),
                },
                "folder_deleted",
            ),
            (
                CoreEvent::FolderRenamed {
                    new_relative_path: "work".to_owned(),
                    old_relative_path: "inbox".to_owned(),
                },
                "folder_renamed",
            ),
            (
                CoreEvent::IndexHealthChanged {
                    health: IndexHealthSnapshot::current(),
                },
                "index_health_changed",
            ),
            (CoreEvent::IndexRebuilt { stats }, "index_rebuilt"),
            (CoreEvent::LogsCleared, "logs_cleared"),
            (
                CoreEvent::LogsUpdated {
                    crash_count: 0,
                    error_count: 0,
                    revision: 1,
                    total_entries: 1,
                    warning_count: 0,
                },
                "logs_updated",
            ),
        ]
    }

    fn sample_vault_and_file_events(stats: IndexStats) -> Vec<(CoreEvent, &'static str)> {
        vec![
            (CoreEvent::PluginsChanged, "plugins_changed"),
            (
                CoreEvent::ResyncRequired {
                    reason: "event_buffer_lagged".to_owned(),
                },
                "resync_required",
            ),
            (
                CoreEvent::SyncCompleted {
                    conflict_count: 0,
                    deferred_local_occ_count: 0,
                    deleted_local_count: 0,
                    deleted_remote_count: 0,
                    last_synced_at: "2026-12-23T00:00:00Z".to_owned(),
                    merged_count: 1,
                    moved_local_count: 0,
                    moved_remote_count: 0,
                    pulled_count: 2,
                    pushed_count: 1,
                },
                "sync_completed",
            ),
            (
                CoreEvent::SyncConflictsChanged {
                    conflict_ids: vec!["sc-0123456789abcdef".to_owned()],
                    unresolved_count: 1,
                },
                "sync_conflicts_changed",
            ),
            (
                CoreEvent::SyncConflictsDetected {
                    conflict_ids: vec!["sc-0123456789abcdef".to_owned()],
                    unresolved_count: 1,
                },
                "sync_conflicts_detected",
            ),
            (
                CoreEvent::SyncFailed {
                    error_code: "sync_remote_unavailable".to_owned(),
                    message: "Remote timed out.".to_owned(),
                },
                "sync_failed",
            ),
            (
                CoreEvent::SyncStarted {
                    trigger: "manual".to_owned(),
                },
                "sync_started",
            ),
            (
                CoreEvent::SystemDevicesChanged {
                    bus_type: "usb".to_owned(),
                    change_kind: "added".to_owned(),
                    device_id: "dev-usb-1".to_owned(),
                    fs_type: Some("exfat".to_owned()),
                    is_mounted: true,
                    is_removable: true,
                    label: "Backup USB".to_owned(),
                    mount_path: Some("/run/media/user/BACKUP".to_owned()),
                    owner_plugin_id: Some("files-host".to_owned()),
                    watch_id: "dev-watch-1".to_owned(),
                },
                "system_devices_changed",
            ),
            (
                CoreEvent::SystemFsChanged {
                    change_kind: "modified".to_owned(),
                    owner_plugin_id: Some("files-host".to_owned()),
                    path: "/tmp/demo".to_owned(),
                    watch_id: "watch-1".to_owned(),
                },
                "system_fs_changed",
            ),
            (
                CoreEvent::VaultClosed {
                    previous_vault_path: "/tmp/a".to_owned(),
                },
                "vault_closed",
            ),
            (
                CoreEvent::VaultClosing {
                    vault_path: "/tmp/a".to_owned(),
                },
                "vault_closing",
            ),
            (
                CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Created,
                    relative_path: "notes.txt".to_owned(),
                    revision: None,
                },
                "vault_file_changed",
            ),
            (
                CoreEvent::VaultFileMoved {
                    new_relative_path: "archive/notes.txt".to_owned(),
                    old_relative_path: "notes.txt".to_owned(),
                },
                "vault_file_moved",
            ),
            (
                CoreEvent::VaultFileTagsUpdated {
                    relative_path: "assets/photo.jpg".to_owned(),
                    sidecar_path: Some("assets/photo.jpg.xmp".to_owned()),
                    source: FileTagSource::Sidecar,
                    tags: vec!["Travel/Italy".to_owned()],
                },
                "vault_file_tags_updated",
            ),
            (
                CoreEvent::VaultOpened {
                    stats,
                    vault_id: Some("vlt-1".to_owned()),
                    vault_path: "/tmp/a".to_owned(),
                },
                "vault_opened",
            ),
            (CoreEvent::VaultRegistryChanged, "vault_registry_changed"),
        ]
    }

    fn sample_core_events() -> Vec<(CoreEvent, &'static str)> {
        let stats = IndexStats {
            block_count: 1,
            broken_link_count: 0,
            entity_count: 1,
            entity_counts_by_directive: std::collections::BTreeMap::new(),
            index_status: crate::index_health::IndexHealthStatus::Current,
            link_count: 0,
        };
        let mut events = sample_entity_and_log_events(stats.clone());
        events.extend(sample_vault_and_file_events(stats));
        events
    }

    #[test]
    fn event_discriminators_and_source_names_are_exhaustive_and_lowercase() {
        for (event, expected) in sample_core_events() {
            assert_eq!(event.event_type(), expected);
        }

        assert_eq!(MutationSource::Api.as_str(), "api");
        assert_eq!(MutationSource::Core.as_str(), "core");
        assert_eq!(MutationSource::FileWatcher.as_str(), "file_watcher");
        assert_eq!(MutationSource::Mcp.as_str(), "mcp");
        assert_eq!(MutationSource::Sync.as_str(), "sync");
        assert_eq!(MutationSource::Ui.as_str(), "ui");
        assert_eq!(VaultFileChangeKind::Created.as_str(), "created");
        assert_eq!(VaultFileChangeKind::Deleted.as_str(), "deleted");
        assert_eq!(VaultFileChangeKind::Modified.as_str(), "modified");
    }

    #[test]
    fn event_bus_enforces_exact_ring_buffer_and_subscriber_limits() {
        let mut bus = EventBus::new();
        assert_eq!(bus.current_seq(), 0);
        assert_eq!(bus.events_since(0), EventReplay::Events(Vec::new()));
        assert!(matches!(
            bus.events_since(1),
            EventReplay::ResyncRequired {
                current_seq: 0,
                reason: "sequence_ahead_of_core"
            }
        ));

        for _ in 0..MAX_RETAINED_EVENTS {
            bus.emit_and_notify(1, MutationSource::Core, CoreEvent::PluginsChanged);
        }
        assert_eq!(bus.current_seq(), MAX_RETAINED_EVENTS as u64);
        assert!(matches!(
            bus.events_since(0),
            EventReplay::Events(ref list) if list.len() == MAX_RETAINED_EVENTS
        ));

        bus.emit_and_notify(1, MutationSource::Core, CoreEvent::PluginsChanged);
        assert!(matches!(
            bus.events_since(0),
            EventReplay::ResyncRequired {
                reason: "event_buffer_lagged",
                ..
            }
        ));
        assert!(matches!(
            bus.events_since(1),
            EventReplay::Events(ref list)
                if list.len() == MAX_RETAINED_EVENTS && list[0].seq == 2
        ));
    }

    #[test]
    fn emit_and_notify_and_events_since_cover_direct_offset_boundaries() {
        let mut bus = EventBus::new();
        let observed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed_handle = Arc::clone(&observed);
        let subscription_id = bus
            .subscribe(Arc::new(move |envelope| {
                if let Ok(mut guard) = observed_handle.lock() {
                    guard.push(envelope.clone());
                }
            }))
            .expect("subscribe must succeed");

        for epoch in 1..=3 {
            bus.emit_and_notify(epoch, MutationSource::Ui, CoreEvent::PluginsChanged);
        }
        assert_eq!(bus.current_seq(), 3);
        let received = observed.lock().expect("lock observed");
        assert_eq!(received.len(), 3);
        assert_eq!(received[0].seq, 1);
        assert_eq!(received[2].seq, 3);
        assert_eq!(received[2].vault_epoch, 3);
        assert_eq!(received[2].source, MutationSource::Ui);
        drop(received);
        assert!(bus.unsubscribe(subscription_id));

        assert!(matches!(
            bus.events_since(0),
            EventReplay::Events(ref list) if list.len() == 3 && list[0].seq == 1 && list[2].seq == 3
        ));
        assert!(matches!(
            bus.events_since(1),
            EventReplay::Events(ref list) if list.len() == 2 && list[0].seq == 2 && list[1].seq == 3
        ));
        assert!(matches!(
            bus.events_since(2),
            EventReplay::Events(ref list) if list.len() == 1 && list[0].seq == 3
        ));
        assert_eq!(bus.events_since(3), EventReplay::Events(Vec::new()));
        assert!(matches!(
            bus.events_since(4),
            EventReplay::ResyncRequired {
                current_seq: 3,
                reason: "sequence_ahead_of_core"
            }
        ));

        let total_wrapped = MAX_RETAINED_EVENTS + 10;
        for _ in 3..total_wrapped {
            bus.emit_and_notify(4, MutationSource::Core, CoreEvent::VaultRegistryChanged);
        }
        let current = total_wrapped as u64;
        assert_eq!(bus.current_seq(), current);
        assert!(matches!(
            bus.events_since(9),
            EventReplay::ResyncRequired {
                current_seq,
                reason: "event_buffer_lagged"
            } if current_seq == current
        ));
        assert!(matches!(
            bus.events_since(10),
            EventReplay::Events(ref list)
                if list.len() == MAX_RETAINED_EVENTS
                    && list[0].seq == 11
                    && list[MAX_RETAINED_EVENTS - 1].seq == current
        ));
        assert!(matches!(
            bus.events_since(11),
            EventReplay::Events(ref list)
                if list.len() == MAX_RETAINED_EVENTS - 1
                    && list[0].seq == 12
                    && list[list.len() - 1].seq == current
        ));
        assert!(matches!(
            bus.events_since(current - 1),
            EventReplay::Events(ref list) if list.len() == 1 && list[0].seq == current
        ));
        assert_eq!(bus.events_since(current), EventReplay::Events(Vec::new()));
    }

    #[test]
    fn desktop_host_only_events_dispatch_live_with_zero_seq_without_replay_buffering() {
        let mut bus = EventBus::new();
        let observed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed_handle = Arc::clone(&observed);
        let _subscription_id = bus
            .subscribe(Arc::new(move |envelope| {
                if let Ok(mut guard) = observed_handle.lock() {
                    guard.push(envelope.clone());
                }
            }))
            .expect("subscribe must succeed");

        bus.emit_and_notify(2, MutationSource::Core, CoreEvent::PluginsChanged);
        assert_eq!(bus.current_seq(), 1);

        let fs_event = CoreEvent::SystemFsChanged {
            change_kind: "created".to_owned(),
            owner_plugin_id: Some("files-host".to_owned()),
            path: "/tmp/watched".to_owned(),
            watch_id: "watch-1".to_owned(),
        };
        let device_event = CoreEvent::SystemDevicesChanged {
            bus_type: "usb".to_owned(),
            change_kind: "mounted".to_owned(),
            device_id: "dev-1".to_owned(),
            fs_type: Some("vfat".to_owned()),
            is_mounted: true,
            is_removable: true,
            label: "USB Stick".to_owned(),
            mount_path: Some("/media/usb".to_owned()),
            owner_plugin_id: Some("files-host".to_owned()),
            watch_id: "dev-watch-1".to_owned(),
        };
        assert!(fs_event.is_desktop_host_only());
        assert!(device_event.is_desktop_host_only());
        assert!(!CoreEvent::PluginsChanged.is_desktop_host_only());

        bus.emit_and_notify(2, MutationSource::FileWatcher, fs_event);
        bus.emit_and_notify(2, MutationSource::FileWatcher, device_event);
        assert_eq!(
            bus.current_seq(),
            1,
            "desktop host-only events must not advance core event sequence"
        );

        let live = observed.lock().expect("lock observed");
        assert_eq!(live.len(), 3);
        assert_eq!(live[0].seq, 1);
        assert_eq!(live[1].seq, 0);
        assert_eq!(live[2].seq, 0);
        drop(live);

        assert!(matches!(
            bus.events_since(0),
            EventReplay::Events(ref list)
                if list.len() == 1 && matches!(list[0].event, CoreEvent::PluginsChanged)
        ));
    }
}
