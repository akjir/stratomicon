// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Worker-local state machine, lossless callback inbox, pending debounce batching, and bounded
//! self-echo suppression for the desktop live vault filesystem watcher.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
#[cfg(not(windows))]
use std::path::PathBuf;
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind};
use stratomicon_core::{
    ExternalVaultChangeBatch, SettingsScope, VaultWatchTarget, MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS,
};

use super::platform::{
    has_contained_non_symlink_entry, hash_regular_file_if_bounded, VaultSharedFileDigest,
};

/// Maximum buffered self-echo records retained inside the inbox or worker ring.
pub(super) const MAX_ECHO_RECORDS: usize = 256;

/// Retention lifetime for self-originated non-`.nom`/folder echo suppression records (`1.5 s`).
const SELF_ECHO_TTL: Duration = Duration::from_millis(1_500);

/// Folder echo records applied during one worker tick so platform watches stay synchronized.
pub(super) struct AppliedFolderEchoes {
    pub(super) created: Vec<String>,
    #[cfg(not(windows))]
    pub(super) deleted: Vec<String>,
}

/// Drained snapshot of inbox signals processed by one worker loop iteration.
pub(super) struct DrainedInbox {
    pub(super) echo_records: VecDeque<SelfEchoRecord>,
    pub(super) overflow_rescan: bool,
    pub(super) raw_fs_events: VecDeque<RawFsEvent>,
    pub(super) refresh_vault_shared_digest: bool,
    pub(super) sync_in_progress_hint: Option<bool>,
    pub(super) sync_vault_target: bool,
    pub(super) window_focused: bool,
}

/// Outcome returned by waiting on the worker inbox condition variable.
pub(super) enum InboxWaitOutcome {
    Activity(DrainedInbox),
    Shutdown,
}

/// Per-file flags observed during a single coalescing debounce window.
#[derive(Clone, Copy, Default)]
pub(super) struct PendingFileFlags {
    pub(super) saw_create: bool,
    pub(super) saw_modify: bool,
    pub(super) saw_remove: bool,
}

/// Coalesced pending vault changes awaiting trailing-edge debounce flush.
#[derive(Default)]
pub(super) struct PendingBatch {
    pub(super) created_folders: BTreeSet<String>,
    pub(super) deleted_folders: BTreeSet<String>,
    pub(super) files: BTreeMap<String, PendingFileFlags>,
    pub(super) rescan_vault: bool,
    pub(super) vault_shared_changed: bool,
}

impl PendingBatch {
    /// Clears all pending folders, files, vault-shared checks, and rescan markers.
    pub(super) fn clear(&mut self) {
        self.created_folders.clear();
        self.deleted_folders.clear();
        self.files.clear();
        self.rescan_vault = false;
        self.vault_shared_changed = false;
    }

    /// Returns true when no folder, file, vault-shared check, or rescan work is pending.
    pub(super) fn is_empty(&self) -> bool {
        !self.rescan_vault
            && !self.vault_shared_changed
            && self.created_folders.is_empty()
            && self.deleted_folders.is_empty()
            && self.files.is_empty()
    }

    /// Records one file event, escalating to `rescan_vault` once the batch exceeds the cap.
    pub(super) fn record_file_event(&mut self, relative_path: String, kind: EventKind) {
        let mut flags = PendingFileFlags::default();
        match kind {
            EventKind::Create(_) => flags.saw_create = true,
            EventKind::Remove(_) => flags.saw_remove = true,
            EventKind::Modify(ModifyKind::Name(_)) => {
                // Renames can touch either source or destination; never elide as ephemeral temp.
                flags.saw_modify = true;
            }
            _ => flags.saw_modify = true,
        }
        self.record_file_flags(relative_path, flags);
    }

    /// Merges coalesced [`PendingFileFlags`] for one relative file path, escalating to
    /// `rescan_vault` once unique pending paths exceed [`MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS`].
    pub(super) fn record_file_flags(&mut self, relative_path: String, flags: PendingFileFlags) {
        if self.rescan_vault {
            return;
        }
        if !self.files.contains_key(&relative_path)
            && self.files.len() >= MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS
        {
            self.rescan_vault = true;
            self.files.clear();
            return;
        }
        let entry = self.files.entry(relative_path).or_default();
        entry.saw_create |= flags.saw_create;
        entry.saw_modify |= flags.saw_modify;
        entry.saw_remove |= flags.saw_remove;
    }
}

/// Raw OS `notify` event paired with the vault epoch active when the driver registered.
pub(super) struct RawFsEvent {
    pub(super) event: Event,
    pub(super) vault_epoch: u64,
}

/// Self-originated domain event recorded for short-lived echo suppression.
pub(super) struct SelfEchoRecord {
    pub(super) deleted: bool,
    pub(super) expires_at: Instant,
    pub(super) is_folder: bool,
    pub(super) relative_path: String,
    pub(super) revision: Option<String>,
    pub(super) suppress_descendants: bool,
    pub(super) vault_epoch: u64,
}

impl SelfEchoRecord {
    /// Creates a file self-echo record expiring after [`SELF_ECHO_TTL`].
    pub(super) fn file(
        vault_epoch: u64,
        relative_path: &str,
        deleted: bool,
        revision: Option<String>,
        now: Instant,
    ) -> Self {
        Self {
            deleted,
            expires_at: now + SELF_ECHO_TTL,
            is_folder: false,
            relative_path: relative_path.to_owned(),
            revision,
            suppress_descendants: false,
            vault_epoch,
        }
    }

    /// Creates a folder self-echo record expiring after [`SELF_ECHO_TTL`].
    pub(super) fn folder(
        vault_epoch: u64,
        relative_path: &str,
        deleted: bool,
        now: Instant,
    ) -> Self {
        Self {
            deleted,
            expires_at: now + SELF_ECHO_TTL,
            is_folder: true,
            relative_path: relative_path.to_owned(),
            revision: None,
            suppress_descendants: deleted,
            vault_epoch,
        }
    }

    /// Creates a subtree-wide folder self-echo record (used for in-app folder renames).
    pub(super) fn folder_subtree(
        vault_epoch: u64,
        relative_path: &str,
        deleted: bool,
        now: Instant,
    ) -> Self {
        Self {
            deleted,
            expires_at: now + SELF_ECHO_TTL,
            is_folder: true,
            relative_path: relative_path.to_owned(),
            revision: None,
            suppress_descendants: true,
            vault_epoch,
        }
    }
}

/// Synchronized lossless inbox shared between callbacks and the worker thread.
pub(super) struct WorkerInbox {
    pub(super) echo_records: VecDeque<SelfEchoRecord>,
    pub(super) overflow_rescan: bool,
    pub(super) raw_fs_events: VecDeque<RawFsEvent>,
    pub(super) refresh_vault_shared_digest: bool,
    pub(super) shutdown: bool,
    pub(super) sync_in_progress_hint: Option<bool>,
    pub(super) sync_vault_target: bool,
    pub(super) window_focused: bool,
}

impl WorkerInbox {
    /// Creates an empty worker inbox.
    pub(super) fn new() -> Self {
        Self {
            echo_records: VecDeque::new(),
            overflow_rescan: false,
            raw_fs_events: VecDeque::new(),
            refresh_vault_shared_digest: false,
            shutdown: false,
            sync_in_progress_hint: None,
            sync_vault_target: false,
            window_focused: false,
        }
    }

    /// Drains all pending signals into a local [`DrainedInbox`] batch.
    pub(super) fn drain(&mut self) -> DrainedInbox {
        let drained = DrainedInbox {
            echo_records: std::mem::take(&mut self.echo_records),
            overflow_rescan: self.overflow_rescan,
            raw_fs_events: std::mem::take(&mut self.raw_fs_events),
            refresh_vault_shared_digest: self.refresh_vault_shared_digest,
            sync_in_progress_hint: self.sync_in_progress_hint.take(),
            sync_vault_target: self.sync_vault_target,
            window_focused: self.window_focused,
        };
        self.overflow_rescan = false;
        self.refresh_vault_shared_digest = false;
        self.sync_vault_target = false;
        self.window_focused = false;
        drained
    }

    /// Returns true when any signal, echo record, or raw OS event awaits processing.
    pub(super) fn has_activity(&self) -> bool {
        self.sync_vault_target
            || self.overflow_rescan
            || self.refresh_vault_shared_digest
            || self.window_focused
            || self.sync_in_progress_hint.is_some()
            || !self.raw_fs_events.is_empty()
            || !self.echo_records.is_empty()
    }
}

/// Worker-local mutable state (accessed exclusively by the `stratomicon-vault-watcher` thread).
pub(super) struct WorkerState {
    pub(super) active_target: Option<VaultWatchTarget>,
    pub(super) degraded: bool,
    pub(super) echo_ring: VecDeque<SelfEchoRecord>,
    pub(super) flush_deadline: Option<Instant>,
    pub(super) known_folders: BTreeSet<String>,
    pub(super) last_seen_enabled: Option<bool>,
    pub(super) last_seen_epoch: Option<u64>,
    pub(super) last_vault_shared_digest: VaultSharedFileDigest,
    pub(super) needs_focus_catchup: bool,
    pub(super) pending: PendingBatch,
    pub(super) retry_deadline: Option<Instant>,
    pub(super) retry_paths: Vec<String>,
    pub(super) sync_in_progress: bool,
    #[cfg(not(windows))]
    pub(super) vault_shared_dirs_watched: BTreeMap<PathBuf, Option<(u64, u64)>>,
    #[cfg(not(windows))]
    pub(super) watched_dirs: BTreeMap<PathBuf, String>,
}

impl WorkerState {
    /// Creates clean initial worker state.
    pub(super) fn new() -> Self {
        Self {
            active_target: None,
            degraded: false,
            echo_ring: VecDeque::new(),
            flush_deadline: None,
            known_folders: BTreeSet::new(),
            last_seen_enabled: None,
            last_seen_epoch: None,
            last_vault_shared_digest: VaultSharedFileDigest::Absent,
            needs_focus_catchup: false,
            pending: PendingBatch::default(),
            retry_deadline: None,
            retry_paths: Vec::new(),
            sync_in_progress: false,
            #[cfg(not(windows))]
            vault_shared_dirs_watched: BTreeMap::new(),
            #[cfg(not(windows))]
            watched_dirs: BTreeMap::new(),
        }
    }

    /// Appends drained self-echo records, pruning expired entries, updating `known_folders`, and
    /// returning folder create/delete paths for immediate platform watch synchronization.
    pub(super) fn apply_echo_records(
        &mut self,
        incoming: VecDeque<SelfEchoRecord>,
        now: Instant,
    ) -> AppliedFolderEchoes {
        self.prune_expired_echoes(now);
        let mut applied = AppliedFolderEchoes {
            created: Vec::new(),
            #[cfg(not(windows))]
            deleted: Vec::new(),
        };
        for record in incoming {
            if record.is_folder
                && self
                    .active_target
                    .as_ref()
                    .is_some_and(|target| target.vault_epoch == record.vault_epoch)
            {
                if record.deleted {
                    self.known_folders.retain(|entry| {
                        !is_same_or_descendant_folder(entry, &record.relative_path)
                    });
                    #[cfg(not(windows))]
                    applied.deleted.push(record.relative_path.clone());
                } else {
                    if record.suppress_descendants {
                        // Prune synthetic scan entries queued if OS rename arrived before CoreEvent.
                        self.pending.created_folders.retain(|entry| {
                            !is_same_or_descendant_folder(entry, &record.relative_path)
                        });
                        self.pending.files.retain(|entry, _| {
                            !is_same_or_descendant_folder(entry, &record.relative_path)
                        });
                    }
                    self.known_folders.insert(record.relative_path.clone());
                    applied.created.push(record.relative_path.clone());
                }
            }
            if self.echo_ring.len() >= MAX_ECHO_RECORDS {
                let _ = self.echo_ring.pop_front();
            }
            self.echo_ring.push_back(record);
        }
        applied
    }

    /// Returns true when a file event matches a live self-echo record (and its revision if present).
    pub(super) fn is_file_echo_suppressed(
        &mut self,
        target: &VaultWatchTarget,
        relative_path: &str,
        now: Instant,
    ) -> bool {
        self.prune_expired_echoes(now);
        let exists_on_disk = has_contained_non_symlink_entry(&target.canonical_root, relative_path);
        if !exists_on_disk
            && self.echo_ring.iter().rev().any(|folder_entry| {
                folder_entry.is_folder
                    && folder_entry.deleted
                    && folder_entry.vault_epoch == target.vault_epoch
                    && is_same_or_descendant_folder(relative_path, &folder_entry.relative_path)
            })
        {
            return true;
        }
        let matched = self.echo_ring.iter().rev().find(|entry| {
            !entry.is_folder
                && entry.vault_epoch == target.vault_epoch
                && entry.relative_path == relative_path
        });
        let Some(entry) = matched else {
            return false;
        };
        if entry.deleted {
            return !exists_on_disk;
        }
        if !exists_on_disk {
            return false;
        }
        if let Some(ref expected_revision) = entry.revision {
            return hash_regular_file_if_bounded(&target.canonical_root, relative_path)
                .is_some_and(|live_revision| live_revision == *expected_revision);
        }
        true
    }

    /// Returns true when a folder event matches a live self-echo record.
    pub(super) fn is_folder_echo_suppressed(
        &mut self,
        vault_epoch: u64,
        relative_folder: &str,
        deleted: bool,
        now: Instant,
    ) -> bool {
        self.prune_expired_echoes(now);
        self.echo_ring.iter().rev().any(|entry| {
            entry.is_folder
                && entry.vault_epoch == vault_epoch
                && entry.deleted == deleted
                && if entry.suppress_descendants {
                    is_same_or_descendant_folder(relative_folder, &entry.relative_path)
                } else {
                    entry.relative_path == relative_folder
                }
        })
    }

    /// Returns the earliest pending debounce or retry deadline while not paused by active sync.
    pub(super) fn next_deadline(&self) -> Option<Instant> {
        if self.sync_in_progress {
            return None;
        }
        match (self.flush_deadline, self.retry_deadline) {
            (Some(left), Some(right)) => Some(left.min(right)),
            (Some(deadline), None) | (None, Some(deadline)) => Some(deadline),
            (None, None) => None,
        }
    }

    /// Drops expired self-echo records from `echo_ring`.
    pub(super) fn prune_expired_echoes(&mut self, now: Instant) {
        while self
            .echo_ring
            .front()
            .is_some_and(|entry| entry.expires_at <= now)
        {
            let _ = self.echo_ring.pop_front();
        }
    }

    /// Clears vault-bound watch state when detaching from an open vault.
    pub(super) fn reset_for_detach(&mut self) {
        self.active_target = None;
        self.degraded = false;
        self.flush_deadline = None;
        self.known_folders.clear();
        self.last_vault_shared_digest = VaultSharedFileDigest::Absent;
        self.needs_focus_catchup = false;
        self.pending.clear();
        self.retry_deadline = None;
        self.retry_paths.clear();
        #[cfg(not(windows))]
        {
            self.vault_shared_dirs_watched.clear();
            self.watched_dirs.clear();
        }
    }

    /// Re-queues a batch deferred by [`stratomicon_core::CoreError::SyncInProgress`].
    pub(super) fn restore_deferred_batch(&mut self, batch: ExternalVaultChangeBatch) {
        if batch.rescan_vault {
            self.pending.rescan_vault = true;
            return;
        }
        for folder in batch.created_folders {
            self.pending.created_folders.insert(folder);
        }
        for folder in batch.deleted_folders {
            self.pending.deleted_folders.insert(folder);
        }
        for file_path in batch.file_paths {
            self.pending
                .record_file_event(file_path, EventKind::Modify(ModifyKind::Any));
        }
    }

    /// Updates the trailing-edge flush deadline.
    pub(super) fn schedule_flush(&mut self, deadline: Instant) {
        self.flush_deadline = Some(deadline);
    }

    /// Records paths for one bounded delayed retry after a transient OS sharing lock.
    pub(super) fn schedule_retry_paths(&mut self, paths: Vec<String>, deadline: Instant) {
        for path in paths {
            if self.retry_paths.len() >= MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS {
                break;
            }
            if !self.retry_paths.contains(&path) {
                self.retry_paths.push(path);
            }
        }
        if !self.retry_paths.is_empty() {
            self.retry_deadline = Some(deadline);
        }
    }

    /// Returns true when the trailing-edge debounce window expired and sync is idle.
    pub(super) fn should_flush_pending(&self, now: Instant) -> bool {
        !self.sync_in_progress && self.flush_deadline.is_some_and(|deadline| now >= deadline)
    }

    /// Returns true when the transient-lock retry deadline expired and sync is idle.
    pub(super) fn should_flush_retry(&self, now: Instant) -> bool {
        !self.sync_in_progress && self.retry_deadline.is_some_and(|deadline| now >= deadline)
    }

    /// Drains `self.pending` into an [`ExternalVaultChangeBatch`], filtering self-echoes and
    /// ephemeral temp files created and removed within the same debounce window.
    pub(super) fn take_filtered_batch(
        &mut self,
        target: &VaultWatchTarget,
        now: Instant,
    ) -> ExternalVaultChangeBatch {
        let drained = std::mem::take(&mut self.pending);
        if drained.rescan_vault {
            return ExternalVaultChangeBatch {
                created_folders: Vec::new(),
                deleted_folders: Vec::new(),
                file_paths: Vec::new(),
                rescan_vault: true,
            };
        }

        let created_folders: Vec<String> = drained
            .created_folders
            .into_iter()
            .filter(|folder| {
                !self.is_folder_echo_suppressed(target.vault_epoch, folder, false, now)
            })
            .collect();
        let deleted_folders: Vec<String> = drained
            .deleted_folders
            .into_iter()
            .filter(|folder| !self.is_folder_echo_suppressed(target.vault_epoch, folder, true, now))
            .collect();
        let mut file_paths = Vec::with_capacity(drained.files.len());
        for (relative_path, flags) in drained.files {
            // Skip ephemeral external temp files created and removed within the same debounce window.
            if flags.saw_create
                && flags.saw_remove
                && !flags.saw_modify
                && !relative_path
                    .rsplit('.')
                    .next()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("nom"))
                && !has_contained_non_symlink_entry(&target.canonical_root, &relative_path)
            {
                continue;
            }
            if self.is_file_echo_suppressed(target, &relative_path, now) {
                continue;
            }
            file_paths.push(relative_path);
        }

        ExternalVaultChangeBatch {
            created_folders,
            deleted_folders,
            file_paths,
            rescan_vault: false,
        }
    }
}

/// Returns true when a [`stratomicon_core::CoreEvent::SettingsChanged`] may affect vault watching.
pub(super) fn settings_change_affects_watcher(scope: &SettingsScope, keys: &[String]) -> bool {
    if keys.is_empty() {
        return true;
    }
    match scope {
        SettingsScope::Global(name) if name == "app" => {
            keys.iter().any(|key| key == "vault_watch_enabled")
        }
        SettingsScope::Global(name) if name == "core" => {
            keys.iter().any(|key| key == "excluded_paths")
        }
        _ => false,
    }
}

/// Returns true when `candidate` equals `folder` or is a direct/nested descendant beneath `folder/`.
pub(super) fn is_same_or_descendant_folder(candidate: &str, folder: &str) -> bool {
    candidate == folder
        || candidate
            .strip_prefix(folder)
            .is_some_and(|rest| rest.starts_with('/'))
}
