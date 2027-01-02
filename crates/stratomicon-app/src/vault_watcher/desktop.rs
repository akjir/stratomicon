// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop `notify`-backed live vault filesystem watcher (`Windows` and `Linux`).
//!
//! - **Lock ordering:** Never acquires `CoreApi` inside `EventCallback`, `notify` callbacks, or
//!   while holding `driver_slot` / `inbox`. All `CoreBridge` calls run exclusively on the
//!   dedicated `stratomicon-vault-watcher` thread after releasing local locks.
//! - **Windows teardown safety:** `VaultClosing` and `VaultClosed` synchronously detach and drop
//!   the active [`RecommendedWatcher`] via `driver_slot` before `close_vault` returns so Windows
//!   vault rename/move/cleanup never hits `ERROR_SHARING_VIOLATION`.
//! - **Linux `inotify` hygiene:** Attaches `RecursiveMode::NonRecursive` exclusively to verified
//!   non-hidden, non-excluded, non-symlink directories (skipping `.git/`, `.stratomicon/`, and
//!   `core.excluded_paths` at the kernel level) up to `MAX_VAULT_WATCH_DIRS`.

use std::collections::{BTreeMap, VecDeque};
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use notify::event::{CreateKind, ModifyKind, RemoveKind};
use notify::{Event, EventKind, RecommendedWatcher};
#[cfg(not(windows))]
use notify::{RecursiveMode, Watcher};
use stratomicon_core::{
    CoreError, CoreEvent, CoreEventEnvelope, EventSubscriptionId, ExternalVaultChangeBatch,
    LogLevel, LogSubsystem, MutationSource, PerfTraceSpan, SettingsBucket, VaultFileChangeKind,
    VaultWatchTarget,
};
use stratomicon_library::{fallback_xmp_sidecar_path_for_file, preferred_xmp_sidecar_path};
use stratomicon_protocol::{CoreBridge, CoreBridgeError};

use crate::fs_open_flags::is_symlink_or_reparse_point;

#[cfg(not(windows))]
use super::platform::{
    classify_linux_watch_error, collect_linux_watch_dirs,
    resolve_contained_vault_shared_dirs_no_symlinks, MAX_VAULT_WATCH_DIRS,
};
use super::platform::{
    collect_known_folders_off_lock, configure_platform_watches, probe_vault_shared_config_digest,
    resolve_contained_directory_no_symlinks, scan_new_directory_subtree,
};
use super::state::{
    is_same_or_descendant_folder, settings_change_affects_watcher, InboxWaitOutcome,
    PendingFileFlags, RawFsEvent, SelfEchoRecord, WorkerInbox, WorkerState, MAX_ECHO_RECORDS,
};
use super::{classify_vault_shared_path, normalize_vault_relative_path, VaultSharedPathMatch};

/// Default trailing-edge debounce window coalescing atomic saves and multi-file bursts (`300 ms`).
const DEFAULT_VAULT_WATCH_DEBOUNCE: Duration = Duration::from_millis(300);

/// Maximum queued raw OS `notify` events before escalating losslessly to a vault rescan.
const MAX_RAW_FS_EVENTS: usize = 2_048;

/// Delayed retry backoff for paths that hit a transient OS sharing/lock violation (`250 ms`).
const TRANSIENT_IO_RETRY_DELAY: Duration = Duration::from_millis(250);

/// Outcome of an off-lock OS watcher attachment attempt against a captured detach generation.
#[derive(Clone, Copy, Eq, PartialEq)]
enum AttachDriverOutcome {
    Attached,
    Failed,
    Superseded,
}

/// Merged OS event kinds for one deduplicated vault-relative path in a raw event burst.
struct CoalescedPathEvent {
    absolute_path: PathBuf,
    dir_create_or_rename: bool,
    file_flags: PendingFileFlags,
    folder_remove: bool,
}

impl CoalescedPathEvent {
    /// Creates a coalesced entry seeded with `absolute_path` and an initial OS [`EventKind`].
    fn new(absolute_path: PathBuf, kind: EventKind) -> Self {
        let mut entry = Self {
            absolute_path,
            dir_create_or_rename: false,
            file_flags: PendingFileFlags::default(),
            folder_remove: false,
        };
        entry.merge_kind(kind);
        entry
    }

    /// Merges an additional OS [`EventKind`] for the same normalized vault-relative path.
    fn merge_kind(&mut self, kind: EventKind) {
        if matches!(
            kind,
            EventKind::Create(CreateKind::Folder | CreateKind::Any | CreateKind::Other)
                | EventKind::Modify(ModifyKind::Name(_))
        ) {
            self.dir_create_or_rename = true;
        }
        if matches!(kind, EventKind::Remove(RemoveKind::Folder)) {
            self.folder_remove = true;
        }
        match kind {
            EventKind::Create(_) => self.file_flags.saw_create = true,
            EventKind::Remove(_) => self.file_flags.saw_remove = true,
            EventKind::Modify(ModifyKind::Name(_)) => {
                // Renames can touch either source or destination; never elide as ephemeral temp.
                self.file_flags.saw_modify = true;
            }
            _ => self.file_flags.saw_modify = true,
        }
    }
}

/// Synchronized OS watcher driver slot paired with a monotonic closing/shutdown detach generation.
struct DriverSlot {
    detach_generation: u64,
    driver: Option<RecommendedWatcher>,
}

/// Active desktop vault watcher coordinator shared between `AppState`, `CoreApi` event hooks, and
/// the single background worker thread.
pub(super) struct DesktopVaultWatcher {
    bridge: CoreBridge,
    core_subscription_id: Mutex<Option<EventSubscriptionId>>,
    debounce: Duration,
    driver_slot: Mutex<DriverSlot>,
    inbox: Mutex<WorkerInbox>,
    inbox_wakeup: Condvar,
    is_degraded_flag: AtomicBool,
    is_watching_flag: AtomicBool,
    watched_dirs_count: AtomicUsize,
    worker_handle: Mutex<Option<JoinHandle<()>>>,
}

impl DesktopVaultWatcher {
    /// Creates and subscribes a desktop vault watcher with [`DEFAULT_VAULT_WATCH_DEBOUNCE`].
    pub(super) fn new(bridge: &CoreBridge) -> Arc<Self> {
        Self::new_with_debounce(bridge, DEFAULT_VAULT_WATCH_DEBOUNCE)
    }

    /// Creates and subscribes a desktop vault watcher with an explicit trailing-edge debounce.
    pub(super) fn new_with_debounce(bridge: &CoreBridge, debounce: Duration) -> Arc<Self> {
        let watcher = Arc::new(Self {
            bridge: bridge.clone(),
            core_subscription_id: Mutex::new(None),
            debounce,
            driver_slot: Mutex::new(DriverSlot {
                detach_generation: 0,
                driver: None,
            }),
            inbox: Mutex::new(WorkerInbox::new()),
            inbox_wakeup: Condvar::new(),
            is_degraded_flag: AtomicBool::new(false),
            is_watching_flag: AtomicBool::new(false),
            watched_dirs_count: AtomicUsize::new(0),
            worker_handle: Mutex::new(None),
        });

        let weak_self = Arc::downgrade(&watcher);
        let callback = Arc::new(move |envelope: &CoreEventEnvelope| {
            if let Some(active) = weak_self.upgrade() {
                active.handle_core_event(envelope);
            }
        });
        if let Ok(subscription_id) = bridge.subscribe_events(callback) {
            if let Ok(mut slot) = watcher.core_subscription_id.lock() {
                *slot = Some(subscription_id);
            }
        }

        // If a vault is already open when the watcher is constructed (for example in tests),
        // synchronize immediately so watching starts without waiting for a new VaultOpened event.
        if bridge
            .vault_watch_target()
            .ok()
            .flatten()
            .is_some_and(|target| target.watch_enabled)
        {
            watcher.ensure_worker_started();
            watcher.signal_target_sync();
        }

        watcher
    }

    /// Returns true when the attached watcher is currently marked degraded.
    #[cfg(test)]
    pub(super) fn is_degraded(&self) -> bool {
        self.is_degraded_flag.load(Ordering::Acquire)
    }

    /// Returns true when an OS filesystem watcher handle is currently attached.
    #[cfg(test)]
    pub(super) fn is_watching(&self) -> bool {
        self.is_watching_flag.load(Ordering::Acquire)
    }

    /// Exercises the generation-guarded driver installation check against a concurrent detach (tests).
    #[cfg(test)]
    pub(super) fn try_install_driver_for_generation(&self, expected_generation: u64) -> bool {
        let Ok(driver) = notify::recommended_watcher(|_: notify::Result<Event>| {}) else {
            return false;
        };
        self.install_driver_if_generation_matches(driver, 1, false, expected_generation)
    }

    /// Returns the current closing/shutdown detach generation counter (tests).
    #[cfg(test)]
    pub(super) fn detach_generation(&self) -> u64 {
        self.current_detach_generation()
    }

    /// Requests a focus catch-up check when the main desktop window regains focus.
    pub(super) fn notify_window_focused(&self) {
        let Ok(mut guard) = self.inbox.lock() else {
            return;
        };
        if guard.shutdown {
            return;
        }
        guard.window_focused = true;
        self.inbox_wakeup.notify_one();
    }

    /// Unsubscribes from `CoreApi`, stops all OS watcher handles immediately, and joins the worker.
    pub(super) fn shutdown(&self) {
        self.shutdown_internal(false);
    }

    /// Shared teardown supporting both deterministic blocking unsubscribe on explicit `shutdown`
    /// and non-deadlocking `try_lock` unsubscribe if `Drop` runs inside an event callback.
    fn shutdown_internal(&self, nonblocking_unsubscribe: bool) {
        let subscription_id = self
            .core_subscription_id
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some(id) = subscription_id {
            if nonblocking_unsubscribe {
                let shared_core = self.bridge.shared_core();
                if let Ok(mut core) = shared_core.try_lock() {
                    let _ = core.unsubscribe_events(id);
                };
            } else if let Ok(mut core) = self.bridge.lock_core() {
                let _ = core.unsubscribe_events(id);
            }
        }
        self.detach_driver_and_bump_generation();
        if let Ok(mut guard) = self.inbox.lock() {
            guard.shutdown = true;
            self.inbox_wakeup.notify_one();
        }
        let handle = self
            .worker_handle
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some(join_handle) = handle {
            if join_handle.thread().id() != thread::current().id() {
                let _ = join_handle.join();
            }
        }
    }

    /// Returns the number of OS watched directories currently registered.
    #[cfg(test)]
    pub(super) fn watched_dir_count(&self) -> usize {
        self.watched_dirs_count.load(Ordering::Acquire)
    }

    /// Reads the current monotonic detach generation under `driver_slot`.
    fn current_detach_generation(&self) -> u64 {
        self.driver_slot
            .lock()
            .map_or(u64::MAX, |slot| slot.detach_generation)
    }

    /// Synchronously detaches any active OS watcher and increments the closing/shutdown generation
    /// so in-flight off-lock driver attachments drop immediately instead of installing stale handles.
    fn detach_driver_and_bump_generation(&self) {
        let dropped = self.driver_slot.lock().ok().and_then(|mut slot| {
            slot.detach_generation = slot.detach_generation.saturating_add(1);
            self.is_watching_flag.store(false, Ordering::Release);
            self.is_degraded_flag.store(false, Ordering::Release);
            self.watched_dirs_count.store(0, Ordering::Release);
            slot.driver.take()
        });
        drop(dropped);
    }

    /// Synchronously detaches any active OS watcher for an internal worker rebind without
    /// invalidating the worker's own captured detach generation.
    fn detach_driver_only(&self) {
        let dropped = self.driver_slot.lock().ok().and_then(|mut slot| {
            self.is_watching_flag.store(false, Ordering::Release);
            self.is_degraded_flag.store(false, Ordering::Release);
            self.watched_dirs_count.store(0, Ordering::Release);
            slot.driver.take()
        });
        drop(dropped);
    }

    /// Installs `driver` while holding `driver_slot` only if `detach_generation` still matches
    /// `expected_generation`; otherwise drops `driver` immediately outside the lock.
    fn install_driver_if_generation_matches(
        &self,
        driver: RecommendedWatcher,
        watched_count: usize,
        degraded: bool,
        expected_generation: u64,
    ) -> bool {
        let (installed, dropped_driver) = {
            let Ok(mut slot) = self.driver_slot.lock() else {
                drop(driver);
                return false;
            };
            if slot.detach_generation == expected_generation {
                let previous = slot.driver.replace(driver);
                self.watched_dirs_count
                    .store(watched_count, Ordering::Release);
                self.is_degraded_flag.store(degraded, Ordering::Release);
                self.is_watching_flag.store(true, Ordering::Release);
                (true, previous)
            } else {
                (false, Some(driver))
            }
        };
        drop(dropped_driver);
        installed
    }

    /// Lazily spawns the background watcher worker thread once when first needed.
    fn ensure_worker_started(self: &Arc<Self>) {
        let Ok(mut slot) = self.worker_handle.lock() else {
            return;
        };
        if slot.is_some() {
            return;
        }
        if self.inbox.lock().is_ok_and(|guard| guard.shutdown) {
            return;
        }
        let worker_self = Arc::clone(self);
        if let Ok(handle) = thread::Builder::new()
            .name("stratomicon-vault-watcher".to_owned())
            .spawn(move || worker_self.run_worker_loop())
        {
            *slot = Some(handle);
        }
    }

    /// Non-blocking `CoreApi` event observer updating lossless lifecycle flags and echo records.
    ///
    /// Runs synchronously inside `CoreApi` while `Mutex<CoreApi>` is held; must never re-lock
    /// `CoreApi` or block on I/O.
    fn handle_core_event(self: &Arc<Self>, envelope: &CoreEventEnvelope) {
        let now = Instant::now();
        match &envelope.event {
            CoreEvent::VaultClosing { .. } | CoreEvent::VaultClosed { .. } => {
                // Release OS handles synchronously before close_vault returns so Windows vault
                // rename/move/cleanup never hits ERROR_SHARING_VIOLATION.
                self.detach_driver_and_bump_generation();
                if let Ok(mut guard) = self.inbox.lock() {
                    guard.sync_vault_target = true;
                    guard.raw_fs_events.clear();
                    guard.overflow_rescan = false;
                    guard.refresh_vault_shared_digest = false;
                    guard.echo_records.clear();
                    guard.sync_in_progress_hint = Some(false);
                    self.inbox_wakeup.notify_one();
                }
            }
            CoreEvent::VaultOpened { .. } => {
                self.ensure_worker_started();
                if let Ok(mut guard) = self.inbox.lock() {
                    guard.sync_vault_target = true;
                    guard.sync_in_progress_hint = Some(false);
                    self.inbox_wakeup.notify_one();
                }
            }
            CoreEvent::SettingsChanged {
                bucket,
                scope,
                keys,
            } => {
                if settings_change_affects_watcher(scope, keys) {
                    self.ensure_worker_started();
                    self.signal_target_sync();
                }
                if *bucket == SettingsBucket::VaultShared
                    && envelope.source != MutationSource::FileWatcher
                {
                    self.signal_vault_shared_digest_refresh();
                }
            }
            CoreEvent::SyncStarted { .. } => {
                if let Ok(mut guard) = self.inbox.lock() {
                    guard.sync_in_progress_hint = Some(true);
                    self.inbox_wakeup.notify_one();
                }
            }
            CoreEvent::SyncCompleted { .. } | CoreEvent::SyncFailed { .. } => {
                if let Ok(mut guard) = self.inbox.lock() {
                    guard.sync_in_progress_hint = Some(false);
                    guard.sync_vault_target = true;
                    self.inbox_wakeup.notify_one();
                }
            }
            other if envelope.source != MutationSource::FileWatcher => {
                self.record_non_watcher_echo(other, envelope.vault_epoch, now);
            }
            _ => {}
        }
    }

    /// Enqueues a raw OS `notify` event from the watcher driver callback without locking `CoreApi`.
    fn push_raw_notify_event(&self, watch_epoch: u64, result: notify::Result<Event>) {
        let Ok(mut guard) = self.inbox.lock() else {
            return;
        };
        if guard.shutdown {
            return;
        }
        if let Ok(event) = result {
            if event.need_rescan() || matches!(event.kind, EventKind::Access(_)) {
                if event.need_rescan() {
                    guard.overflow_rescan = true;
                    self.inbox_wakeup.notify_one();
                }
                return;
            }
            if guard.raw_fs_events.len() >= MAX_RAW_FS_EVENTS {
                guard.raw_fs_events.clear();
                guard.overflow_rescan = true;
            } else {
                guard.raw_fs_events.push_back(RawFsEvent {
                    event,
                    vault_epoch: watch_epoch,
                });
            }
            self.inbox_wakeup.notify_one();
        } else {
            guard.overflow_rescan = true;
            self.inbox_wakeup.notify_one();
        }
    }

    /// Records a self-originated non-`FileWatcher` domain event into the bounded echo inbox
    /// using stack storage so `Mutex<CoreApi>` callbacks avoid heap allocations.
    fn record_non_watcher_echo(&self, event: &CoreEvent, vault_epoch: u64, now: Instant) {
        let records: [Option<SelfEchoRecord>; 3] = match event {
            CoreEvent::EntityCreated {
                relative_path,
                revision,
                ..
            }
            | CoreEvent::EntityUpdated {
                relative_path,
                revision,
                ..
            } => [
                Some(SelfEchoRecord::file(
                    vault_epoch,
                    relative_path,
                    false,
                    revision.clone(),
                    now,
                )),
                None,
                None,
            ],
            CoreEvent::EntityDeleted { relative_path, .. } => [
                Some(SelfEchoRecord::file(
                    vault_epoch,
                    relative_path,
                    true,
                    None,
                    now,
                )),
                None,
                None,
            ],
            CoreEvent::EntityMoved {
                old_relative_path,
                new_relative_path,
                ..
            }
            | CoreEvent::VaultFileMoved {
                old_relative_path,
                new_relative_path,
            } => [
                Some(SelfEchoRecord::file(
                    vault_epoch,
                    old_relative_path,
                    true,
                    None,
                    now,
                )),
                Some(SelfEchoRecord::file(
                    vault_epoch,
                    new_relative_path,
                    false,
                    None,
                    now,
                )),
                None,
            ],
            CoreEvent::VaultFileChanged {
                change_kind,
                relative_path,
                revision,
            } => [
                Some(SelfEchoRecord::file(
                    vault_epoch,
                    relative_path,
                    *change_kind == VaultFileChangeKind::Deleted,
                    revision.clone(),
                    now,
                )),
                None,
                None,
            ],
            CoreEvent::VaultFileTagsUpdated {
                relative_path,
                sidecar_path,
                ..
            } => {
                let media_record = Some(SelfEchoRecord::file(
                    vault_epoch,
                    relative_path,
                    false,
                    None,
                    now,
                ));
                if let Some(sidecar) = sidecar_path {
                    [
                        media_record,
                        Some(SelfEchoRecord::file(vault_epoch, sidecar, false, None, now)),
                        None,
                    ]
                } else {
                    // Suppress watcher self-echo when clearing the last tag removes preferred or
                    // fallback `.xmp` sidecars from disk.
                    let preferred_sidecar = preferred_xmp_sidecar_path(relative_path);
                    let fallback_record = fallback_xmp_sidecar_path_for_file(relative_path)
                        .map(|path| SelfEchoRecord::file(vault_epoch, &path, true, None, now));
                    [
                        media_record,
                        Some(SelfEchoRecord::file(
                            vault_epoch,
                            &preferred_sidecar,
                            true,
                            None,
                            now,
                        )),
                        fallback_record,
                    ]
                }
            }
            CoreEvent::FolderCreated { relative_path } => [
                Some(SelfEchoRecord::folder(
                    vault_epoch,
                    relative_path,
                    false,
                    now,
                )),
                None,
                None,
            ],
            CoreEvent::FolderDeleted { relative_path } => [
                Some(SelfEchoRecord::folder(
                    vault_epoch,
                    relative_path,
                    true,
                    now,
                )),
                None,
                None,
            ],
            CoreEvent::FolderRenamed {
                old_relative_path,
                new_relative_path,
            } => [
                Some(SelfEchoRecord::folder_subtree(
                    vault_epoch,
                    old_relative_path,
                    true,
                    now,
                )),
                Some(SelfEchoRecord::folder_subtree(
                    vault_epoch,
                    new_relative_path,
                    false,
                    now,
                )),
                None,
            ],
            _ => return,
        };

        let has_folder_echo = records.iter().flatten().any(|record| record.is_folder);
        if let Ok(mut guard) = self.inbox.lock() {
            if guard.shutdown {
                return;
            }
            for record in records.into_iter().flatten() {
                if guard.echo_records.len() >= MAX_ECHO_RECORDS {
                    let _ = guard.echo_records.pop_front();
                }
                guard.echo_records.push_back(record);
            }
            if has_folder_echo {
                self.inbox_wakeup.notify_one();
            }
        }
    }

    /// Applies drained echo records and synchronizes Linux directory watches for in-app folder
    /// creates, renames, copies, and deletes without queueing spurious pending work.
    fn apply_echo_records(
        &self,
        worker: &mut WorkerState,
        incoming: VecDeque<SelfEchoRecord>,
        now: Instant,
    ) {
        let applied = worker.apply_echo_records(incoming, now);
        #[cfg(not(windows))]
        for deleted_folder in &applied.deleted {
            self.unwatch_linux_removed_subtree(worker, deleted_folder);
        }
        if let Some(target) = worker.active_target.clone() {
            for created_folder in &applied.created {
                if target.exclusions.is_dir_excluded(created_folder) {
                    continue;
                }
                if let Some(abs_dir) =
                    resolve_contained_directory_no_symlinks(&target.canonical_root, created_folder)
                {
                    let _ = self.attach_directory_subtree_for_platform(
                        worker,
                        &target,
                        &abs_dir,
                        created_folder,
                        true,
                    );
                }
            }
        }
    }

    /// Main background worker loop coalescing OS events, maintaining platform watches, and calling
    /// epoch-guarded [`CoreBridge`] reconciliation strictly off all local locks.
    fn run_worker_loop(self: &Arc<Self>) {
        let mut worker = WorkerState::new();
        loop {
            let drained = match self.wait_for_inbox_activity(worker.next_deadline()) {
                InboxWaitOutcome::Shutdown => break,
                InboxWaitOutcome::Activity(drained) => drained,
            };

            let now = Instant::now();
            self.apply_echo_records(&mut worker, drained.echo_records, now);
            if let Some(in_progress) = drained.sync_in_progress_hint {
                worker.sync_in_progress = in_progress;
                if !in_progress && !worker.pending.is_empty() {
                    worker.schedule_flush(now + self.debounce);
                }
            }

            if drained.sync_vault_target {
                self.reconcile_watch_target(&mut worker);
            }

            if drained.refresh_vault_shared_digest {
                if let Some(target) = worker.active_target.clone() {
                    #[cfg(not(windows))]
                    self.sync_vault_shared_dir_watch(&mut worker, &target);
                    worker.last_vault_shared_digest =
                        probe_vault_shared_config_digest(&target.canonical_root);
                }
            }

            if drained.overflow_rescan && worker.active_target.is_some() {
                #[cfg(not(windows))]
                if let Some(target) = worker.active_target.clone() {
                    self.sync_vault_shared_dir_watch(&mut worker, &target);
                }
                worker.pending.rescan_vault = true;
                worker.pending.vault_shared_changed = true;
                worker.needs_focus_catchup = true;
                worker.schedule_flush(now + self.debounce);
            }

            if !drained.raw_fs_events.is_empty() {
                self.ingest_raw_fs_events(&mut worker, drained.raw_fs_events, now);
            }

            if drained.window_focused {
                self.handle_window_focused(&mut worker);
            }

            if worker.should_flush_pending(now) {
                self.flush_pending_changes(&mut worker, now);
            }

            if worker.should_flush_retry(now) {
                self.flush_retry_paths(&mut worker);
            }
        }
        self.detach_driver_and_bump_generation();
    }

    /// Reconciles active OS watcher attachment against `CoreBridge::vault_watch_target()`.
    fn reconcile_watch_target(self: &Arc<Self>, worker: &mut WorkerState) {
        let expected_generation = self.current_detach_generation();
        let Ok(next_target) = self.bridge.vault_watch_target() else {
            self.detach_driver_only();
            worker.reset_for_detach();
            return;
        };

        let Some(target) = next_target else {
            if worker.active_target.is_some() || self.is_watching_flag.load(Ordering::Acquire) {
                self.detach_driver_only();
                worker.reset_for_detach();
                self.log_watcher_event(LogLevel::Debug, "vault_watcher.stopped", "vault_closed", 0);
            }
            return;
        };

        worker.sync_in_progress = target.sync_in_progress;
        let previous_epoch = worker.last_seen_epoch;
        let previous_enabled = worker.last_seen_enabled;
        worker.last_seen_epoch = Some(target.vault_epoch);
        worker.last_seen_enabled = Some(target.watch_enabled);

        if !target.watch_enabled {
            if worker.active_target.is_some() || self.is_watching_flag.load(Ordering::Acquire) {
                self.detach_driver_only();
                worker.reset_for_detach();
                self.log_watcher_event(
                    LogLevel::Info,
                    "vault_watcher.stopped",
                    "disabled_by_config",
                    0,
                );
            }
            return;
        }

        let same_attached_vault = !worker.degraded
            && worker.active_target.as_ref().is_some_and(|current| {
                current.vault_epoch == target.vault_epoch
                    && current.canonical_root == target.canonical_root
            })
            && self.is_watching_flag.load(Ordering::Acquire);

        if same_attached_vault {
            let exclusions_changed = worker.active_target.as_ref().is_some_and(|current| {
                current.exclusions.fingerprint() != target.exclusions.fingerprint()
            });
            if exclusions_changed {
                worker.active_target = Some(target.clone());
                self.refresh_attached_watches_for_exclusions(worker, &target);
            }
            return;
        }

        // Attach a fresh OS watcher for this vault epoch.
        self.detach_driver_only();
        worker.reset_for_detach();
        match self.attach_os_driver(worker, &target, expected_generation) {
            AttachDriverOutcome::Attached => {
                worker.active_target = Some(target.clone());
                // Mirror TierTask's false -> true toggle catch-up in the same vault without noisy events.
                let re_enabled_same_vault =
                    previous_epoch == Some(target.vault_epoch) && previous_enabled == Some(false);
                if re_enabled_same_vault {
                    if worker.sync_in_progress {
                        worker.pending.rescan_vault = true;
                    } else if let Err(error) =
                        self.bridge.reconcile_external_vault_rescan_for_epoch(
                            target.vault_epoch,
                            MutationSource::FileWatcher,
                            false,
                        )
                    {
                        match error {
                            CoreBridgeError::Core(CoreError::SyncInProgress) => {
                                worker.sync_in_progress = true;
                                worker.pending.rescan_vault = true;
                            }
                            CoreBridgeError::Core(
                                CoreError::VaultNotOpen | CoreError::StaleVaultEpoch,
                            ) => {}
                            other => {
                                worker.needs_focus_catchup = true;
                                self.log_watcher_error(
                                    LogLevel::Warn,
                                    "vault_watcher.rescan_failed",
                                    &other,
                                );
                            }
                        }
                    }
                }
            }
            AttachDriverOutcome::Superseded => {
                worker.reset_for_detach();
            }
            AttachDriverOutcome::Failed => {
                worker.active_target = Some(target);
                worker.degraded = true;
                self.is_degraded_flag.store(true, Ordering::Release);
                worker.needs_focus_catchup = true;
            }
        }
    }

    /// Creates and installs the OS `notify::RecommendedWatcher` for `target`, aborting cleanly
    /// if `VaultClosing`, `VaultClosed`, or `shutdown` advanced `detach_generation` mid-attach.
    fn attach_os_driver(
        self: &Arc<Self>,
        worker: &mut WorkerState,
        target: &VaultWatchTarget,
        expected_generation: u64,
    ) -> AttachDriverOutcome {
        if self.current_detach_generation() != expected_generation {
            return AttachDriverOutcome::Superseded;
        }
        let watch_epoch = target.vault_epoch;
        let weak_self = Arc::downgrade(self);
        let Ok(mut driver) = notify::recommended_watcher(move |result: notify::Result<Event>| {
            if let Some(active) = weak_self.upgrade() {
                active.push_raw_notify_event(watch_epoch, result);
            }
        }) else {
            self.log_watcher_event(
                LogLevel::Warn,
                "vault_watcher.degraded",
                "driver_init_failed",
                0,
            );
            return AttachDriverOutcome::Failed;
        };

        let configured = configure_platform_watches(&mut driver, target);
        let watched_count = configured.attached_count;
        let degraded = configured.degraded;

        if watched_count == 0 {
            drop(driver);
            if self.current_detach_generation() != expected_generation {
                return AttachDriverOutcome::Superseded;
            }
            self.log_watcher_event(
                LogLevel::Warn,
                "vault_watcher.degraded",
                "root_watch_failed",
                0,
            );
            return AttachDriverOutcome::Failed;
        }

        if !self.install_driver_if_generation_matches(
            driver,
            watched_count,
            degraded,
            expected_generation,
        ) {
            return AttachDriverOutcome::Superseded;
        }

        worker.known_folders = configured.known_folders;
        worker.last_vault_shared_digest = probe_vault_shared_config_digest(&target.canonical_root);
        #[cfg(not(windows))]
        {
            worker.vault_shared_dirs_watched = configured.vault_shared_dirs_watched;
            worker.watched_dirs = configured.watched_dirs;
        }
        worker.degraded = degraded;
        if degraded {
            worker.needs_focus_catchup = true;
            self.log_watcher_event(
                LogLevel::Warn,
                "vault_watcher.degraded",
                "watch_limit_or_partial_attach",
                watched_count,
            );
        } else {
            self.log_watcher_event(
                LogLevel::Info,
                "vault_watcher.started",
                if cfg!(windows) {
                    "windows_recursive"
                } else {
                    "linux_selective_non_recursive"
                },
                watched_count,
            );
        }
        AttachDriverOutcome::Attached
    }

    /// Updates Linux selective directory watches and `known_folders` when `core.excluded_paths` changes.
    fn refresh_attached_watches_for_exclusions(
        &self,
        worker: &mut WorkerState,
        target: &VaultWatchTarget,
    ) {
        if !self.is_watching_flag.load(Ordering::Acquire) {
            return;
        }
        #[cfg(windows)]
        {
            worker.known_folders =
                collect_known_folders_off_lock(&target.canonical_root, &target.exclusions);
        }
        #[cfg(not(windows))]
        {
            let Ok(mut slot) = self.driver_slot.lock() else {
                return;
            };
            let Some(active_driver) = slot.driver.as_mut() else {
                return;
            };
            let (desired_dirs, known_folders, truncated) =
                collect_linux_watch_dirs(&target.canonical_root, &target.exclusions);
            worker.known_folders = known_folders;

            let removed: Vec<PathBuf> = worker
                .watched_dirs
                .keys()
                .filter(|existing| !desired_dirs.contains_key(*existing))
                .cloned()
                .collect();
            for old_dir in removed {
                let _ = active_driver.unwatch(&old_dir);
                worker.watched_dirs.remove(&old_dir);
            }

            let mut degraded = truncated;
            for (new_dir, relative_folder) in desired_dirs {
                if worker.watched_dirs.contains_key(&new_dir) {
                    continue;
                }
                match active_driver.watch(&new_dir, RecursiveMode::NonRecursive) {
                    Ok(()) => {
                        worker.watched_dirs.insert(new_dir, relative_folder);
                    }
                    Err(error) => {
                        let action = classify_linux_watch_error(&error);
                        if action.marks_degraded {
                            degraded = true;
                        }
                        if action.stop_loop {
                            break;
                        }
                    }
                }
            }
            let count = worker.watched_dirs.len();
            self.watched_dirs_count.store(count, Ordering::Release);
            worker.degraded = degraded;
            self.is_degraded_flag.store(degraded, Ordering::Release);
            if worker.degraded {
                worker.needs_focus_catchup = true;
            }
        }
    }

    /// Processes drained raw OS `notify` events, deduplicating normalized paths before statting
    /// and short-circuiting file/dir stats once `worker.pending.rescan_vault` is already set.
    fn ingest_raw_fs_events(
        &self,
        worker: &mut WorkerState,
        events: VecDeque<RawFsEvent>,
        now: Instant,
    ) {
        self.ingest_raw_fs_events_with_stat(worker, events, now, |path| {
            fs::symlink_metadata(path).ok()
        });
    }

    /// Processes drained raw OS `notify` events using `stat_path` for deterministic coalescing tests.
    fn ingest_raw_fs_events_with_stat<F>(
        &self,
        worker: &mut WorkerState,
        events: VecDeque<RawFsEvent>,
        now: Instant,
        mut stat_path: F,
    ) where
        F: FnMut(&Path) -> Option<Metadata>,
    {
        let Some(target) = worker.active_target.clone() else {
            return;
        };
        let case_insensitive = cfg!(windows);
        let mut any_accepted = false;
        let mut coalesced: BTreeMap<String, CoalescedPathEvent> = BTreeMap::new();

        for raw in events {
            if raw.vault_epoch != target.vault_epoch {
                continue;
            }
            if raw.event.need_rescan() {
                #[cfg(not(windows))]
                self.sync_vault_shared_dir_watch(worker, &target);
                worker.pending.rescan_vault = true;
                worker.pending.vault_shared_changed = true;
                worker.needs_focus_catchup = true;
                coalesced.clear();
                any_accepted = true;
                continue;
            }

            for path in &raw.event.paths {
                if let Some(shared_match) =
                    classify_vault_shared_path(path, &target.canonical_root, case_insensitive)
                {
                    if shared_match == VaultSharedPathMatch::SharedSettingsDir {
                        #[cfg(not(windows))]
                        self.sync_vault_shared_dir_watch(worker, &target);
                    }
                    worker.pending.vault_shared_changed = true;
                    any_accepted = true;
                    continue;
                }
                if worker.pending.rescan_vault {
                    any_accepted = true;
                    continue;
                }
                let Some(relative_path) =
                    normalize_vault_relative_path(path, &target.canonical_root, case_insensitive)
                else {
                    continue;
                };
                if let Some(existing) = coalesced.get_mut(&relative_path) {
                    existing.merge_kind(raw.event.kind);
                } else {
                    coalesced.insert(
                        relative_path,
                        CoalescedPathEvent::new(path.clone(), raw.event.kind),
                    );
                }
            }
        }

        if !worker.pending.rescan_vault {
            for (relative_path, coalesced_event) in coalesced {
                if worker.pending.rescan_vault {
                    break;
                }
                if self.ingest_single_event_path(
                    worker,
                    &target,
                    &coalesced_event,
                    relative_path,
                    now,
                    &mut stat_path,
                ) {
                    any_accepted = true;
                }
            }
        }

        if any_accepted {
            worker.schedule_flush(now + self.debounce);
        }
    }

    /// Classifies one deduplicated relative path from an OS `notify` burst into folder or file work.
    fn ingest_single_event_path<F>(
        &self,
        worker: &mut WorkerState,
        target: &VaultWatchTarget,
        coalesced_event: &CoalescedPathEvent,
        relative_path: String,
        now: Instant,
        stat_path: &mut F,
    ) -> bool
    where
        F: FnMut(&Path) -> Option<Metadata>,
    {
        if !self.is_watching_flag.load(Ordering::Acquire) {
            return false;
        }
        let metadata = stat_path(&coalesced_event.absolute_path);
        if metadata.as_ref().is_some_and(is_symlink_or_reparse_point) {
            return false;
        }
        let is_live_dir = metadata.as_ref().is_some_and(Metadata::is_dir);
        let is_live_file = metadata.as_ref().is_some_and(Metadata::is_file);
        let is_dir_excluded = target.exclusions.is_dir_excluded(&relative_path);
        let is_file_excluded = target.exclusions.is_file_excluded(&relative_path);

        if is_live_dir {
            if is_dir_excluded {
                return false;
            }
            let Some(contained_dir) =
                resolve_contained_directory_no_symlinks(&target.canonical_root, &relative_path)
            else {
                return false;
            };
            let was_known = worker.known_folders.contains(&relative_path);
            let is_suppressed =
                worker.is_folder_echo_suppressed(target.vault_epoch, &relative_path, false, now);
            if !was_known {
                worker.known_folders.insert(relative_path.clone());
                let queued_children = self.attach_directory_subtree_for_platform(
                    worker,
                    target,
                    &contained_dir,
                    &relative_path,
                    is_suppressed,
                );
                if !is_suppressed {
                    worker.pending.created_folders.insert(relative_path);
                    return true;
                }
                return queued_children;
            }
            if coalesced_event.dir_create_or_rename {
                // Known directory moved/replaced in place; ensure subdirs remain watched on Linux.
                return self.attach_directory_subtree_for_platform(
                    worker,
                    target,
                    &contained_dir,
                    &relative_path,
                    is_suppressed,
                );
            }
            return false;
        }

        if metadata.is_none() {
            let was_known_folder = worker.known_folders.contains(&relative_path);
            let is_suppressed_folder_delete =
                worker.is_folder_echo_suppressed(target.vault_epoch, &relative_path, true, now);
            let is_folder_remove =
                coalesced_event.folder_remove || was_known_folder || is_suppressed_folder_delete;
            if is_folder_remove {
                if is_dir_excluded {
                    return false;
                }
                worker
                    .known_folders
                    .retain(|entry| !is_same_or_descendant_folder(entry, &relative_path));
                #[cfg(not(windows))]
                self.unwatch_linux_removed_subtree(worker, &relative_path);
                if is_suppressed_folder_delete {
                    return false;
                }
                worker.pending.deleted_folders.insert(relative_path);
                return true;
            }
            if is_file_excluded {
                return false;
            }
            worker
                .pending
                .record_file_flags(relative_path, coalesced_event.file_flags);
            return true;
        }

        if is_live_file {
            if is_file_excluded {
                return false;
            }
            worker
                .pending
                .record_file_flags(relative_path, coalesced_event.file_flags);
            return true;
        }

        false
    }

    /// Scans a newly observed directory subtree and attaches Linux non-recursive watches per folder.
    ///
    /// When `suppress_pending` is true (echo-suppressed in-app folder create, rename, or copy),
    /// platform watches and `known_folders` populate without queueing spurious pending work.
    fn attach_directory_subtree_for_platform(
        &self,
        worker: &mut WorkerState,
        target: &VaultWatchTarget,
        directory_path: &Path,
        relative_folder: &str,
        suppress_pending: bool,
    ) -> bool {
        if !self.is_watching_flag.load(Ordering::Acquire) {
            return false;
        }
        #[cfg(not(windows))]
        let scan =
            scan_new_directory_subtree(target, directory_path, relative_folder, |abs, rel| {
                self.attach_single_linux_dir(worker, abs, rel);
            });
        #[cfg(windows)]
        let scan = scan_new_directory_subtree(target, directory_path, relative_folder, |_, _| {});

        for folder in scan.known_folders {
            worker.known_folders.insert(folder);
        }
        if suppress_pending {
            return false;
        }
        let mut queued = false;
        for folder in scan.created_folders {
            if worker.pending.created_folders.insert(folder) {
                queued = true;
            }
        }
        if scan.overflowed {
            worker.pending.rescan_vault = true;
            queued = true;
        }
        for file_rel in scan.discovered_files {
            worker
                .pending
                .record_file_event(file_rel, EventKind::Create(CreateKind::File));
            queued = true;
        }
        queued
    }

    /// Attaches one Linux `NonRecursive` directory watch when below `MAX_VAULT_WATCH_DIRS`.
    #[cfg(not(windows))]
    fn attach_single_linux_dir(
        &self,
        worker: &mut WorkerState,
        absolute_dir: &Path,
        relative_folder: &str,
    ) {
        if worker.watched_dirs.contains_key(absolute_dir) {
            return;
        }
        if worker.watched_dirs.len() >= MAX_VAULT_WATCH_DIRS {
            worker.degraded = true;
            self.is_degraded_flag.store(true, Ordering::Release);
            worker.needs_focus_catchup = true;
            return;
        }
        let Ok(mut slot) = self.driver_slot.lock() else {
            return;
        };
        let Some(active_driver) = slot.driver.as_mut() else {
            return;
        };
        match active_driver.watch(absolute_dir, RecursiveMode::NonRecursive) {
            Ok(()) => {
                worker
                    .watched_dirs
                    .insert(absolute_dir.to_path_buf(), relative_folder.to_owned());
                self.watched_dirs_count
                    .store(worker.watched_dirs.len(), Ordering::Release);
            }
            Err(error) => {
                let action = classify_linux_watch_error(&error);
                if action.marks_degraded {
                    worker.degraded = true;
                    self.is_degraded_flag.store(true, Ordering::Release);
                    worker.needs_focus_catchup = true;
                }
            }
        }
    }

    /// Unwatches `relative_folder` and its descendants from Linux `inotify` watches.
    #[cfg(not(windows))]
    fn unwatch_linux_removed_subtree(&self, worker: &mut WorkerState, relative_folder: &str) {
        let matching_paths: Vec<PathBuf> = worker
            .watched_dirs
            .iter()
            .filter(|(_, rel)| is_same_or_descendant_folder(rel, relative_folder))
            .map(|(abs, _)| abs.clone())
            .collect();
        if matching_paths.is_empty() {
            return;
        }
        if let Ok(mut slot) = self.driver_slot.lock() {
            if let Some(active_driver) = slot.driver.as_mut() {
                for abs_path in &matching_paths {
                    let _ = active_driver.unwatch(abs_path);
                }
            }
        }
        for abs_path in matching_paths {
            worker.watched_dirs.remove(&abs_path);
        }
        self.watched_dirs_count
            .store(worker.watched_dirs.len(), Ordering::Release);
    }

    /// Keeps Linux non-recursive watches on `.stratomicon`, `.stratomicon/settings`, and
    /// `.stratomicon/settings/plugins` aligned with on-disk presence and Unix `(dev, ino)`
    /// identity so recreated directories immediately re-attach `inotify` watches.
    #[cfg(not(windows))]
    fn sync_vault_shared_dir_watch(&self, worker: &mut WorkerState, target: &VaultWatchTarget) {
        if !self.is_watching_flag.load(Ordering::Acquire) {
            return;
        }
        let desired = resolve_contained_vault_shared_dirs_no_symlinks(&target.canonical_root);
        if worker.vault_shared_dirs_watched == desired {
            return;
        }
        let Ok(mut slot) = self.driver_slot.lock() else {
            return;
        };
        let Some(active_driver) = slot.driver.as_mut() else {
            return;
        };
        let removed_or_replaced: Vec<PathBuf> = worker
            .vault_shared_dirs_watched
            .iter()
            .filter(|(path, old_id)| desired.get(*path) != Some(old_id))
            .map(|(path, _)| path.clone())
            .collect();
        for old_dir in removed_or_replaced {
            let _ = active_driver.unwatch(&old_dir);
            worker.vault_shared_dirs_watched.remove(&old_dir);
        }
        let added_or_reattached: Vec<(PathBuf, Option<(u64, u64)>)> = desired
            .into_iter()
            .filter(|(path, new_id)| worker.vault_shared_dirs_watched.get(path) != Some(new_id))
            .collect();
        for (next_dir, next_id) in added_or_reattached {
            match active_driver.watch(&next_dir, RecursiveMode::NonRecursive) {
                Ok(()) => {
                    worker.vault_shared_dirs_watched.insert(next_dir, next_id);
                }
                Err(error) => {
                    if classify_linux_watch_error(&error).marks_degraded {
                        worker.degraded = true;
                        self.is_degraded_flag.store(true, Ordering::Release);
                        worker.needs_focus_catchup = true;
                    }
                }
            }
        }
    }

    /// Reloads synced `vault_shared` settings via [`CoreBridge::reload_vault_shared_settings_for_epoch`]
    /// whenever the combined bounded per-item SHA-256 fingerprint transitions (including transitions
    /// into blocked/symlink/oversized state so compromised overlays detach and surface warnings).
    fn reload_vault_shared_if_changed(&self, worker: &mut WorkerState, target: &VaultWatchTarget) {
        if !self.is_watching_flag.load(Ordering::Acquire) || worker.sync_in_progress {
            return;
        }
        let current_digest = probe_vault_shared_config_digest(&target.canonical_root);
        if current_digest == worker.last_vault_shared_digest {
            return;
        }
        match self
            .bridge
            .with_source(MutationSource::FileWatcher)
            .reload_vault_shared_settings_for_epoch(target.vault_epoch)
        {
            Ok(_) => {
                worker.last_vault_shared_digest = current_digest;
            }
            Err(CoreBridgeError::Core(CoreError::SyncInProgress)) => {
                worker.sync_in_progress = true;
                worker.pending.vault_shared_changed = true;
            }
            Err(CoreBridgeError::Core(CoreError::VaultNotOpen | CoreError::StaleVaultEpoch)) => {}
            Err(error) => {
                worker.needs_focus_catchup = true;
                self.log_watcher_error(
                    LogLevel::Warn,
                    "vault_watcher.vault_shared_reload_failed",
                    &error,
                );
            }
        }
    }

    /// Rebinds a degraded watcher and executes a silent catch-up rescan on desktop window focus.
    fn handle_window_focused(self: &Arc<Self>, worker: &mut WorkerState) {
        let Some(target) = worker.active_target.clone() else {
            return;
        };
        if !target.watch_enabled || worker.sync_in_progress {
            return;
        }
        let needs_rebind = worker.degraded || !self.is_watching_flag.load(Ordering::Acquire);
        if needs_rebind {
            self.reconcile_watch_target(worker);
        }
        if worker.needs_focus_catchup || needs_rebind {
            worker.needs_focus_catchup = false;
            #[cfg(not(windows))]
            self.sync_vault_shared_dir_watch(worker, &target);
            self.reload_vault_shared_if_changed(worker, &target);
            match self.bridge.reconcile_external_vault_rescan_for_epoch(
                target.vault_epoch,
                MutationSource::FileWatcher,
                false,
            ) {
                Ok(Some(report)) if report.rescan_performed => {
                    worker.known_folders =
                        collect_known_folders_off_lock(&target.canonical_root, &target.exclusions);
                }
                Ok(_)
                | Err(CoreBridgeError::Core(
                    CoreError::VaultNotOpen | CoreError::StaleVaultEpoch,
                )) => {}
                Err(CoreBridgeError::Core(CoreError::SyncInProgress)) => {
                    worker.sync_in_progress = true;
                    worker.needs_focus_catchup = true;
                }
                Err(error) => {
                    worker.needs_focus_catchup = true;
                    self.log_watcher_error(
                        LogLevel::Warn,
                        "vault_watcher.focus_rescan_failed",
                        &error,
                    );
                }
            }
        }
    }

    /// Flushes the debounced batch into [`CoreBridge`], handling self-echo filtering, transient
    /// temp-file elision, `SyncInProgress` deferral, `Trace` latency telemetry, and single
    /// transient I/O retries.
    fn flush_pending_changes(&self, worker: &mut WorkerState, now: Instant) {
        worker.flush_deadline = None;
        let Some(target) = worker.active_target.clone() else {
            worker.pending.clear();
            return;
        };
        if worker.sync_in_progress || worker.pending.is_empty() {
            return;
        }
        let Some(flush_now) =
            self.synchronize_inflight_core_mutations_before_flush(worker, &target, now)
        else {
            return;
        };

        let check_vault_shared = std::mem::replace(&mut worker.pending.vault_shared_changed, false);
        if check_vault_shared {
            #[cfg(not(windows))]
            self.sync_vault_shared_dir_watch(worker, &target);
            self.reload_vault_shared_if_changed(worker, &target);
            if worker.sync_in_progress {
                return;
            }
        }

        let batch = worker.take_filtered_batch(&target, flush_now);
        if batch.is_empty() {
            return;
        }

        let trace_span = PerfTraceSpan::start_if(self.bridge.should_log_core(LogLevel::Trace));
        let created_count = batch.created_folders.len();
        let deleted_count = batch.deleted_folders.len();
        let file_count = batch.file_paths.len();
        let requested_rescan = batch.rescan_vault;

        let (outcome_label, retry_count) = match self.bridge.reconcile_external_changes_for_epoch(
            target.vault_epoch,
            &batch,
            MutationSource::FileWatcher,
        ) {
            Ok(Some(report)) => {
                let retries = report.retry_paths.len();
                if report.rescan_performed {
                    worker.known_folders =
                        collect_known_folders_off_lock(&target.canonical_root, &target.exclusions);
                    #[cfg(not(windows))]
                    self.sync_vault_shared_dir_watch(worker, &target);
                }
                if !report.retry_paths.is_empty() {
                    worker.schedule_retry_paths(
                        report.retry_paths,
                        flush_now + TRANSIENT_IO_RETRY_DELAY,
                    );
                }
                ("ok", retries)
            }
            Ok(None) | Err(CoreBridgeError::Core(CoreError::StaleVaultEpoch)) => {
                worker.pending.clear();
                ("stale_epoch", 0)
            }
            Err(CoreBridgeError::Core(CoreError::SyncInProgress)) => {
                worker.sync_in_progress = true;
                worker.restore_deferred_batch(batch);
                ("deferred_sync", 0)
            }
            Err(error) => {
                worker.needs_focus_catchup = true;
                self.log_watcher_error(LogLevel::Warn, "vault_watcher.flush_failed", &error);
                ("error", 0)
            }
        };

        if trace_span.is_active() {
            trace_span.finish_with(|duration_us, duration_ms| {
                let _ = self.bridge.log_event_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "vault_watcher.flush",
                    None,
                    |fields| {
                        fields.insert("created_folders".to_owned(), created_count.to_string());
                        fields.insert("deleted_folders".to_owned(), deleted_count.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("file_paths".to_owned(), file_count.to_string());
                        fields.insert("outcome".to_owned(), outcome_label.to_owned());
                        fields.insert("rescan_vault".to_owned(), requested_rescan.to_string());
                        fields.insert("retry_paths".to_owned(), retry_count.to_string());
                    },
                );
            });
        }
    }

    /// Waits for any in-flight `CoreApi` mutation to release `Mutex<CoreApi>`, then drains newly
    /// emitted self-echo records, vault-shared digest refreshes, and sync-in-progress hints before
    /// filtering `worker.pending`. Returns `None` when the flush must abort or defer.
    fn synchronize_inflight_core_mutations_before_flush(
        &self,
        worker: &mut WorkerState,
        target: &VaultWatchTarget,
        fallback_now: Instant,
    ) -> Option<Instant> {
        let shared_core = self.bridge.shared_core();
        if let Ok(core_guard) = shared_core.lock() {
            drop(core_guard);
        }
        if !self.is_watching_flag.load(Ordering::Acquire) {
            worker.pending.clear();
            return None;
        }
        let Ok(mut guard) = self.inbox.lock() else {
            return Some(fallback_now);
        };
        let incoming_echoes = std::mem::take(&mut guard.echo_records);
        let refresh_digest = std::mem::replace(&mut guard.refresh_vault_shared_digest, false);
        let sync_hint = guard.sync_in_progress_hint.take();
        drop(guard);

        let flush_now = Instant::now();
        if !incoming_echoes.is_empty() {
            self.apply_echo_records(worker, incoming_echoes, flush_now);
        }
        if refresh_digest {
            #[cfg(not(windows))]
            self.sync_vault_shared_dir_watch(worker, target);
            worker.last_vault_shared_digest =
                probe_vault_shared_config_digest(&target.canonical_root);
        }
        if let Some(in_progress) = sync_hint {
            worker.sync_in_progress = in_progress;
            if in_progress {
                return None;
            }
        }
        Some(flush_now)
    }

    /// Performs a single delayed retry for file paths that previously hit a transient OS lock.
    fn flush_retry_paths(&self, worker: &mut WorkerState) {
        worker.retry_deadline = None;
        let retry_paths = std::mem::take(&mut worker.retry_paths);
        if retry_paths.is_empty() || worker.sync_in_progress {
            return;
        }
        let Some(target) = worker.active_target.clone() else {
            return;
        };
        let batch = ExternalVaultChangeBatch {
            created_folders: Vec::new(),
            deleted_folders: Vec::new(),
            file_paths: retry_paths,
            rescan_vault: false,
        };
        match self.bridge.reconcile_external_changes_for_epoch(
            target.vault_epoch,
            &batch,
            MutationSource::FileWatcher,
        ) {
            Ok(_)
            | Err(CoreBridgeError::Core(CoreError::VaultNotOpen | CoreError::StaleVaultEpoch)) => {}
            Err(CoreBridgeError::Core(CoreError::SyncInProgress)) => {
                worker.sync_in_progress = true;
                worker.restore_deferred_batch(batch);
            }
            Err(error) => {
                worker.needs_focus_catchup = true;
                self.log_watcher_error(LogLevel::Warn, "vault_watcher.retry_failed", &error);
            }
        }
    }

    /// Records a sanitized reconciliation failure diagnostic under [`LogSubsystem::Index`].
    fn log_watcher_error(&self, level: LogLevel, event: &'static str, error: &CoreBridgeError) {
        let error_code = error.code();
        let _ = self
            .bridge
            .log_event_lazy(level, LogSubsystem::Index, event, None, |fields| {
                fields.insert("error_code".to_owned(), error_code.to_owned());
            });
    }

    /// Records a structured diagnostic log entry under [`LogSubsystem::Index`].
    fn log_watcher_event(&self, level: LogLevel, event: &str, detail: &str, watched_dirs: usize) {
        let _ = self
            .bridge
            .log_event_lazy(level, LogSubsystem::Index, event, None, |fields| {
                fields.insert("detail".to_owned(), detail.to_owned());
                fields.insert("watched_dirs".to_owned(), watched_dirs.to_string());
            });
    }

    /// Marks `sync_vault_target` pending and wakes the worker thread without locking `CoreApi`.
    fn signal_target_sync(&self) {
        if let Ok(mut guard) = self.inbox.lock() {
            if !guard.shutdown {
                guard.sync_vault_target = true;
                self.inbox_wakeup.notify_one();
            }
        }
    }

    /// Marks `refresh_vault_shared_digest` pending after an internal `vault_shared` settings write
    /// or sync commit so self-writes do not trigger redundant `reload_vault_shared_settings` calls.
    fn signal_vault_shared_digest_refresh(&self) {
        if let Ok(mut guard) = self.inbox.lock() {
            if !guard.shutdown {
                guard.refresh_vault_shared_digest = true;
                self.inbox_wakeup.notify_one();
            }
        }
    }

    /// Waits on the inbox condvar until either new signals arrive or `deadline` expires.
    fn wait_for_inbox_activity(&self, deadline: Option<Instant>) -> InboxWaitOutcome {
        let Ok(mut guard) = self.inbox.lock() else {
            return InboxWaitOutcome::Shutdown;
        };
        loop {
            if guard.shutdown {
                return InboxWaitOutcome::Shutdown;
            }
            if guard.has_activity() {
                return InboxWaitOutcome::Activity(guard.drain());
            }
            if let Some(target_instant) = deadline {
                let now = Instant::now();
                if now >= target_instant {
                    return InboxWaitOutcome::Activity(guard.drain());
                }
                let wait_for = target_instant.saturating_duration_since(now);
                let Ok((next_guard, timeout_result)) =
                    self.inbox_wakeup.wait_timeout(guard, wait_for)
                else {
                    return InboxWaitOutcome::Shutdown;
                };
                guard = next_guard;
                if timeout_result.timed_out() && !guard.shutdown {
                    return InboxWaitOutcome::Activity(guard.drain());
                }
            } else {
                let Ok(next_guard) = self.inbox_wakeup.wait(guard) else {
                    return InboxWaitOutcome::Shutdown;
                };
                guard = next_guard;
            }
        }
    }
}

impl Drop for DesktopVaultWatcher {
    fn drop(&mut self) {
        self.shutdown_internal(true);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicU64;
    use std::time::{SystemTime, UNIX_EPOCH};

    use notify::event::{DataChange, Flag};
    use stratomicon_core::{RuntimeMode, VAULT_SHARED_SETTINGS_FILE_NAME};
    use stratomicon_library::PathExclusionSet;

    use super::*;

    static DESKTOP_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_desktop_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = DESKTOP_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-watcher-desktop-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        root
    }

    #[test]
    fn ingest_raw_fs_events_deduplicates_duplicate_bursts_and_short_circuits_rescan() {
        let workspace = unique_desktop_temp_dir("coalesce-rescan");
        let vault_root = workspace.join("vault");
        let notes_directory = vault_root.join("Notes");
        fs::create_dir_all(&notes_directory).expect("create Notes dir");
        let alpha_path = notes_directory.join("Alpha.nom");
        let beta_path = notes_directory.join("Beta.nom");
        fs::write(&alpha_path, "NOM 1.0.0\n").expect("write Alpha");
        fs::write(&beta_path, "NOM 1.0.0\n").expect("write Beta");

        let canonical_root = fs::canonicalize(&vault_root).expect("canonical vault root");
        let canonical_alpha = canonical_root.join("Notes").join("Alpha.nom");
        let canonical_beta = canonical_root.join("Notes").join("Beta.nom");
        let canonical_temp = canonical_root.join("Notes").join("ephemeral.tmp");
        let canonical_config = canonical_root
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME);

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let watcher = DesktopVaultWatcher::new_with_debounce(&bridge, Duration::from_millis(25));
        // Stop the live worker thread so this unit test drives `flush_pending_changes`
        // deterministically without racing `reconcile_watch_target` on `is_watching_flag`.
        watcher.shutdown();
        watcher.is_watching_flag.store(true, Ordering::Release);

        let mut worker = WorkerState::new();
        worker.active_target = Some(VaultWatchTarget {
            canonical_root,
            exclusions: Arc::new(PathExclusionSet::empty()),
            sync_in_progress: false,
            vault_epoch: 1,
            watch_enabled: true,
        });

        // 1. Burst of 50 events for Alpha + 20 for Beta + Create/Remove pair for ephemeral.tmp
        //    must coalesce to exactly 3 symlink_metadata calls while preserving all event flags.
        let mut burst = VecDeque::new();
        burst.push_back(RawFsEvent {
            event: Event::new(EventKind::Create(CreateKind::File))
                .add_path(canonical_alpha.clone()),
            vault_epoch: 1,
        });
        for _ in 0..49_usize {
            burst.push_back(RawFsEvent {
                event: Event::new(EventKind::Modify(ModifyKind::Data(DataChange::Content)))
                    .add_path(canonical_alpha.clone()),
                vault_epoch: 1,
            });
        }
        for _ in 0..20_usize {
            burst.push_back(RawFsEvent {
                event: Event::new(EventKind::Modify(ModifyKind::Any))
                    .add_path(canonical_beta.clone()),
                vault_epoch: 1,
            });
        }
        burst.push_back(RawFsEvent {
            event: Event::new(EventKind::Create(CreateKind::File)).add_path(canonical_temp.clone()),
            vault_epoch: 1,
        });
        burst.push_back(RawFsEvent {
            event: Event::new(EventKind::Remove(RemoveKind::File)).add_path(canonical_temp),
            vault_epoch: 1,
        });

        let mut stat_calls = 0_usize;
        let now = Instant::now();
        watcher.ingest_raw_fs_events_with_stat(&mut worker, burst, now, |path| {
            stat_calls = stat_calls.saturating_add(1);
            fs::symlink_metadata(path).ok()
        });
        assert_eq!(
            stat_calls, 3,
            "duplicate raw burst across 72 events must stat each unique normalized path once"
        );
        let alpha_flags = worker
            .pending
            .files
            .get("Notes/Alpha.nom")
            .copied()
            .expect("Alpha pending");
        assert!(alpha_flags.saw_create && alpha_flags.saw_modify && !alpha_flags.saw_remove);
        let temp_flags = worker
            .pending
            .files
            .get("Notes/ephemeral.tmp")
            .copied()
            .expect("ephemeral temp pending");
        assert!(temp_flags.saw_create && temp_flags.saw_remove && !temp_flags.saw_modify);
        assert!(worker.pending.files.contains_key("Notes/Beta.nom"));
        assert!(!worker.pending.rescan_vault);

        // 2. When pending.rescan_vault is already true, file/dir statting is completely skipped
        //    while .stratomicon/config.nom live reload detection remains active.
        worker.pending.clear();
        worker.pending.rescan_vault = true;
        worker.flush_deadline = None;
        let mut rescan_burst = VecDeque::new();
        for _ in 0..50_usize {
            rescan_burst.push_back(RawFsEvent {
                event: Event::new(EventKind::Modify(ModifyKind::Any))
                    .add_path(canonical_alpha.clone()),
                vault_epoch: 1,
            });
        }
        rescan_burst.push_back(RawFsEvent {
            event: Event::new(EventKind::Modify(ModifyKind::Any)).add_path(canonical_config),
            vault_epoch: 1,
        });

        let mut rescan_stat_calls = 0_usize;
        watcher.ingest_raw_fs_events_with_stat(&mut worker, rescan_burst, now, |path| {
            rescan_stat_calls = rescan_stat_calls.saturating_add(1);
            fs::symlink_metadata(path).ok()
        });
        assert_eq!(
            rescan_stat_calls, 0,
            "rescan_vault=true must short-circuit all file/dir symlink_metadata calls"
        );
        assert!(
            worker.pending.vault_shared_changed,
            ".stratomicon/config.nom detection must survive rescan_vault short-circuit"
        );
        assert!(worker.flush_deadline.is_some());

        // 3. A mid-burst Flag::Rescan event skips statting earlier normal entries in the same batch.
        worker.pending.clear();
        let mut flagged_burst = VecDeque::new();
        flagged_burst.push_back(RawFsEvent {
            event: Event::new(EventKind::Modify(ModifyKind::Any)).add_path(canonical_alpha),
            vault_epoch: 1,
        });
        flagged_burst.push_back(RawFsEvent {
            event: Event::new(EventKind::Any).set_flag(Flag::Rescan),
            vault_epoch: 1,
        });
        flagged_burst.push_back(RawFsEvent {
            event: Event::new(EventKind::Modify(ModifyKind::Any)).add_path(canonical_beta),
            vault_epoch: 1,
        });
        let mut flagged_stat_calls = 0_usize;
        watcher.ingest_raw_fs_events_with_stat(&mut worker, flagged_burst, now, |path| {
            flagged_stat_calls = flagged_stat_calls.saturating_add(1);
            fs::symlink_metadata(path).ok()
        });
        assert_eq!(flagged_stat_calls, 0);
        assert!(worker.pending.rescan_vault);
        assert!(worker.pending.vault_shared_changed);

        watcher.shutdown();
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn flush_pending_changes_preserves_vault_shared_changed_on_sync_in_progress() {
        use stratomicon_core::{
            ConfigureWebDavSyncRequest, WebDavSyncMode, LOCAL_SETTINGS_FILE_NAME,
        };

        let workspace = unique_desktop_temp_dir("sync-in-progress-retain");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_root = workspace.join("vault");
        let dot_dir = vault_root.join(".stratomicon");
        fs::create_dir_all(&dot_dir).expect("create vault .stratomicon");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let _ = bridge
            .configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = bridge
            .open_vault(vault_root.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let target = bridge
            .vault_watch_target()
            .expect("watch target")
            .expect("open vault target");

        let prepared_sync = {
            let mut core = bridge.lock_core().expect("lock core");
            let _ = core
                .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                    allow_insecure_local_http: true,
                    base_path: "vault".to_owned(),
                    bearer_token: None,
                    clear_credentials: false,
                    enabled: true,
                    password: None,
                    sync_interval_seconds: 300,
                    sync_mode: WebDavSyncMode::Manual,
                    url: "http://127.0.0.1:8080/dav".to_owned(),
                    username: String::new(),
                })
                .expect("configure webdav");
            core.prepare_sync_run("manual").expect("begin sync run")
        };

        let shared_file = dot_dir.join(VAULT_SHARED_SETTINGS_FILE_NAME);
        fs::write(
            &shared_file,
            "NOM 1.0.0\n\nsettings VaultCfg01 2026-12-31T10:00:00Z {\n    settings_spec 1.0.0\n    tier vault_shared\n\n    editor g-editor 2026-12-31T10:00:00Z {\n        tab_width 2\n    }\n}\n",
        )
        .expect("write external settings.nom");

        let watcher = DesktopVaultWatcher::new_with_debounce(&bridge, Duration::from_millis(25));
        // Stop the live worker thread so this unit test drives `flush_pending_changes`
        // deterministically without racing `reconcile_watch_target` on `is_watching_flag`.
        watcher.shutdown();
        watcher.is_watching_flag.store(true, Ordering::Release);

        let mut worker = WorkerState::new();
        worker.active_target = Some(target);
        worker.sync_in_progress = false;
        worker.pending.vault_shared_changed = true;

        watcher.flush_pending_changes(&mut worker, Instant::now());
        assert!(
            worker.sync_in_progress,
            "SyncInProgress from reload_vault_shared_settings_for_epoch must pause worker"
        );
        assert!(
            worker.pending.vault_shared_changed,
            "flush_pending_changes must NOT wipe re-armed vault_shared_changed via take_filtered_batch"
        );

        {
            let mut core = bridge.lock_core().expect("lock core");
            core.commit_sync_run_failure(
                &prepared_sync,
                &CoreError::SyncRemoteUnavailable {
                    detail: "test end".to_owned(),
                },
            );
        }
        worker.sync_in_progress = false;
        watcher.flush_pending_changes(&mut worker, Instant::now());
        assert!(
            !worker.pending.vault_shared_changed,
            "vault_shared_changed must clear once sync completes and reload succeeds"
        );
        let reloaded_tab_width = bridge
            .lock_core()
            .expect("lock core")
            .settings_document()
            .get_global_i64("editor", "tab_width");
        assert_eq!(reloaded_tab_width, Some(2));

        watcher.shutdown();
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn flush_pending_changes_waits_for_inflight_core_mutation_before_filtering_echoes() {
        use std::sync::mpsc;

        use stratomicon_core::LOCAL_SETTINGS_FILE_NAME;

        let workspace = unique_desktop_temp_dir("inflight-echo-barrier");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault root");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let _ = bridge
            .configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = bridge
            .open_vault(vault_root.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let _ = bridge
            .create_folder("Beta/Nested")
            .expect("create Beta/Nested");
        let _ = bridge
            .create_raw_text_file("Beta/Nested/extra.txt", "nested text")
            .expect("create Beta/Nested/extra.txt");
        let target = bridge
            .vault_watch_target()
            .expect("watch target")
            .expect("open vault target");

        let recorded = Arc::new(Mutex::new(Vec::<CoreEventEnvelope>::new()));
        let recorded_clone = Arc::clone(&recorded);
        let _ = bridge
            .subscribe_events(Arc::new(move |envelope| {
                if let Ok(mut list) = recorded_clone.lock() {
                    list.push(envelope.clone());
                }
            }))
            .expect("subscribe events");

        let watcher = DesktopVaultWatcher::new_with_debounce(&bridge, Duration::from_millis(25));
        // Stop the live worker thread so this unit test drives `flush_pending_changes`
        // deterministically against an active in-flight CoreApi mutation.
        watcher.shutdown();
        watcher.is_watching_flag.store(true, Ordering::Release);

        // Simulate OS notifications arriving during Stage 3 of a slow copy_folder while Mutex<CoreApi>
        // is still held and before Stage 5 pushes FolderCreated/VaultFileChanged echo records.
        let mut worker = WorkerState::new();
        worker.active_target = Some(target);
        worker.pending.created_folders.insert("Gamma".to_owned());
        worker
            .pending
            .created_folders
            .insert("Gamma/Nested".to_owned());
        worker.pending.record_file_event(
            "Gamma/Nested/extra.txt".to_owned(),
            EventKind::Create(CreateKind::File),
        );

        let (lock_acquired_tx, lock_acquired_rx) = mpsc::channel();
        let bridge_for_copy = bridge.clone();
        let watcher_for_copy = Arc::clone(&watcher);
        let copy_thread = thread::spawn(move || {
            let mut core = bridge_for_copy.lock_core().expect("lock core");
            let _ = lock_acquired_tx.send(());
            // Hold CoreApi longer than the test debounce window before completing Stage 3..5.
            thread::sleep(Duration::from_millis(40));
            let _ = core
                .copy_folder("Beta", "Gamma")
                .expect("copy Beta to Gamma");
            // Manually forward the emitted UI events as handle_core_event would while the watcher
            // was subscribed (since shutdown unsubscribed the callback before this unit test).
            let now = Instant::now();
            let copied_revision = super::super::platform::hash_regular_file_if_bounded(
                &fs::canonicalize(&vault_root).expect("canonical vault"),
                "Gamma/Nested/extra.txt",
            );
            if let Ok(mut guard) = watcher_for_copy.inbox.lock() {
                guard
                    .echo_records
                    .push_back(SelfEchoRecord::folder(1, "Gamma", false, now));
                guard
                    .echo_records
                    .push_back(SelfEchoRecord::folder(1, "Gamma/Nested", false, now));
                guard.echo_records.push_back(SelfEchoRecord::file(
                    1,
                    "Gamma/Nested/extra.txt",
                    false,
                    copied_revision,
                    now,
                ));
            }
        });

        lock_acquired_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("copy thread must acquire CoreApi lock");
        let count_before_flush = recorded.lock().expect("lock").len();

        watcher.flush_pending_changes(&mut worker, Instant::now());
        copy_thread.join().expect("join copy thread");

        let watcher_events: Vec<CoreEventEnvelope> = recorded
            .lock()
            .expect("lock")
            .iter()
            .skip(count_before_flush)
            .filter(|env| env.source == MutationSource::FileWatcher)
            .cloned()
            .collect();
        assert!(
            watcher_events.is_empty(),
            "flush_pending_changes firing mid-mutation must wait for Stage 5 echoes and emit zero FileWatcher events: {watcher_events:?}"
        );

        watcher.shutdown();
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn flush_pending_changes_records_vault_watcher_flush_trace_when_trace_enabled() {
        use serde_json::Value as JsonValue;
        use stratomicon_core::LOCAL_SETTINGS_FILE_NAME;
        use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

        let workspace = unique_desktop_temp_dir("flush-trace");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault root");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let _ = bridge
            .configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = bridge
            .open_vault(vault_root.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let logging_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "logging".to_owned(),
        };
        let _ = bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "enabled".to_owned(),
                scope: logging_scope.clone(),
                value: JsonValue::Bool(true),
            })
            .expect("enable logging");
        let _ = bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "level".to_owned(),
                scope: logging_scope,
                value: JsonValue::String("trace".to_owned()),
            })
            .expect("set trace level");

        let external_file = vault_root.join("external.txt");
        fs::write(&external_file, "outside change").expect("write external file");
        let target = bridge
            .vault_watch_target()
            .expect("watch target")
            .expect("open vault target");

        let watcher = DesktopVaultWatcher::new_with_debounce(&bridge, Duration::from_millis(25));
        watcher.shutdown();
        watcher.is_watching_flag.store(true, Ordering::Release);

        let mut worker = WorkerState::new();
        worker.active_target = Some(target);
        worker.pending.record_file_event(
            "external.txt".to_owned(),
            EventKind::Create(CreateKind::File),
        );
        watcher.flush_pending_changes(&mut worker, Instant::now());

        let logs = bridge.get_logs().expect("read logs");
        assert!(
            logs.lines.iter().any(|line| {
                line.event.as_deref() == Some("vault_watcher.flush")
                    && line.level == Some("trace")
                    && line.fields.get("file_paths").map(String::as_str) == Some("1")
                    && line.fields.get("outcome").map(String::as_str) == Some("ok")
                    && line.fields.contains_key("duration_ms")
                    && line.fields.contains_key("duration_us")
            }),
            "expected vault_watcher.flush trace telemetry entry: {:?}",
            logs.lines
        );

        watcher.shutdown();
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn vault_file_tags_cleared_suppresses_deleted_preferred_and_fallback_sidecar_echoes() {
        let workspace = unique_desktop_temp_dir("tags-cleared-sidecar-echo");
        let vault_root = workspace.join("vault");
        fs::create_dir_all(vault_root.join("clips")).expect("create clips dir");
        fs::write(vault_root.join("clips/demo.mp4"), b"mp4").expect("write mp4");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let _ = bridge
            .open_vault(vault_root.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let target = bridge
            .vault_watch_target()
            .expect("watch target")
            .expect("open vault target");

        let watcher = DesktopVaultWatcher::new_with_debounce(&bridge, Duration::from_millis(25));
        watcher.shutdown();
        watcher.inbox.lock().expect("lock inbox").shutdown = false;

        let now = Instant::now();
        watcher.record_non_watcher_echo(
            &CoreEvent::VaultFileTagsUpdated {
                relative_path: "clips/demo.mp4".to_owned(),
                sidecar_path: None,
                source: stratomicon_core::FileTagSource::None,
                tags: Vec::new(),
            },
            target.vault_epoch,
            now,
        );

        let drained = watcher
            .inbox
            .lock()
            .expect("lock inbox")
            .drain()
            .echo_records;
        let mut worker = WorkerState::new();
        worker.active_target = Some(target.clone());
        worker.apply_echo_records(drained, now);

        assert!(
            worker.is_file_echo_suppressed(&target, "clips/demo.mp4.xmp", now),
            "deleting preferred .xmp sidecar on tag clear must be echo-suppressed"
        );
        assert!(
            worker.is_file_echo_suppressed(&target, "clips/demo.xmp", now),
            "deleting fallback .xmp sidecar on tag clear must be echo-suppressed"
        );

        watcher.shutdown();
        let _ = fs::remove_dir_all(&workspace);
    }
}
