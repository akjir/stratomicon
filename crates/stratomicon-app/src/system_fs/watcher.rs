// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Coalesced desktop OS directory watcher registry and lossless revocation reconciliation.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use stratomicon_core::{CoreApi, PluginPermission};
use stratomicon_library::is_forbidden_control_or_bidi;

use crate::error::IpcError;

use super::shared::validate_system_path;

/// Maximum active OS directory watchers registered simultaneously.
const MAX_ACTIVE_WATCHES: usize = 64;

/// Maximum deduplicated watcher events buffered in a single coalesced flush batch.
const MAX_COALESCED_WATCH_BATCH: usize = 256;

/// Coalescing window batching bursty OS `notify` callbacks before locking `CoreApi`.
const WATCH_DEBOUNCE_WINDOW: Duration = Duration::from_millis(40);

/// Bounded channel capacity decoupling raw OS `notify` callbacks from the coalescer thread.
const WATCH_EVENT_QUEUE_CAPACITY: usize = 1_024;

/// Off-lock registry managing active desktop OS directory watchers and coalesced event delivery.
pub(super) struct WatchRegistry {
    revocation_signal: Arc<RevocationSignal>,
    watch_counter: AtomicU64,
    watch_event_sender: Mutex<Option<SyncSender<WatchWorkerMessage>>>,
    watches: Arc<Mutex<BTreeMap<String, ActiveWatch>>>,
}

impl WatchRegistry {
    /// Creates an empty desktop OS directory watcher registry.
    #[must_use]
    pub(super) fn new() -> Self {
        Self {
            revocation_signal: Arc::new(RevocationSignal::new()),
            watch_counter: AtomicU64::new(1),
            watch_event_sender: Mutex::new(None),
            watches: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    /// Returns true when the specific watcher identifier is currently active.
    #[cfg(test)]
    #[must_use]
    pub(super) fn has_active_watch(&self, watch_id: &str) -> bool {
        self.watches
            .lock()
            .is_ok_and(|watches| watches.contains_key(watch_id))
    }

    /// Returns true when at least one OS directory watcher is currently registered.
    #[must_use]
    pub(super) fn has_active_watches(&self) -> bool {
        self.watches.lock().is_ok_and(|watches| !watches.is_empty())
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for active watchers.
    pub(super) fn schedule_plugin_revocation_check(self: &Arc<Self>, core: Arc<Mutex<CoreApi>>) {
        if !self.has_active_watches() {
            return;
        }
        self.revocation_signal
            .mark_pending(core, Arc::downgrade(self));
        let sender = {
            let Ok(guard) = self.watch_event_sender.lock() else {
                return;
            };
            guard.clone()
        };
        if let Some(worker_sender) = sender {
            let _ = worker_sender.try_send(WatchWorkerMessage::WakeReconcile);
        }
    }

    /// Stops and removes all currently registered directory watchers across all plugins.
    pub(super) fn unwatch_all(&self) {
        let removed = {
            let Ok(mut watches) = self.watches.lock() else {
                return;
            };
            std::mem::take(&mut *watches)
        };
        drop(removed);
    }

    /// Stops and removes all directory watchers currently registered for `plugin_id`.
    pub(super) fn unwatch_all_for_plugin(&self, plugin_id: &str) {
        let removed = {
            let Ok(mut watches) = self.watches.lock() else {
                return;
            };
            let keys_to_remove: Vec<String> = watches
                .iter()
                .filter(|(_, active)| active.plugin_id == plugin_id)
                .map(|(watch_id, _)| watch_id.clone())
                .collect();
            let mut detached = Vec::with_capacity(keys_to_remove.len());
            for key in keys_to_remove {
                if let Some(entry) = watches.remove(&key) {
                    detached.push(entry);
                }
            }
            detached
        };
        drop(removed);
    }

    /// Stops and removes all directory watchers owned by any plugin in `plugin_ids` under one lock.
    pub(super) fn unwatch_all_for_plugins(&self, plugin_ids: &[String]) {
        if plugin_ids.is_empty() {
            return;
        }
        let target_ids: BTreeSet<&str> = plugin_ids.iter().map(String::as_str).collect();
        let removed = {
            let Ok(mut watches) = self.watches.lock() else {
                return;
            };
            let keys_to_remove: Vec<String> = watches
                .iter()
                .filter(|(_, active)| target_ids.contains(active.plugin_id.as_str()))
                .map(|(watch_id, _)| watch_id.clone())
                .collect();
            let mut detached = Vec::with_capacity(keys_to_remove.len());
            for key in keys_to_remove {
                if let Some(entry) = watches.remove(&key) {
                    detached.push(entry);
                }
            }
            detached
        };
        drop(removed);
    }

    /// Stops and removes one watcher belonging to `plugin_id`, returning true if it existed.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for invalid IDs or [`IpcError::StateUnavailable`] on lock poison.
    pub(super) fn unwatch_directory(
        &self,
        plugin_id: &str,
        watch_id: &str,
    ) -> Result<bool, IpcError> {
        let trimmed = watch_id.trim();
        if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        let removed = {
            let mut watches = self
                .watches
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            let owned = watches
                .get(trimmed)
                .is_some_and(|active| active.plugin_id == plugin_id);
            if owned {
                watches.remove(trimmed)
            } else {
                None
            }
        };
        let existed = removed.is_some();
        drop(removed);
        Ok(existed)
    }

    /// Starts a non-recursive OS directory watcher forwarding coalesced events into `CoreApi`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when `raw_path` is invalid, missing, not a directory, at capacity, or OS watch fails.
    pub(super) fn watch_directory(
        &self,
        plugin_id: &str,
        raw_path: &str,
        core: Arc<Mutex<CoreApi>>,
    ) -> Result<String, IpcError> {
        let directory = validate_system_path(raw_path)?;
        if !directory.is_dir() {
            return Err(IpcError::SystemFsNotFound);
        }
        {
            let watch_registry = self
                .watches
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            if watch_registry.len() >= MAX_ACTIVE_WATCHES {
                return Err(IpcError::SystemFsOperationFailed);
            }
        }

        let event_sender = self.ensure_watch_event_sender()?;
        let sequence = self.watch_counter.fetch_add(1, Ordering::Relaxed);
        let watch_id = format!("sysfs-watch-{sequence}");
        let emit_watch_id = watch_id.clone();
        let fallback_path = directory.to_string_lossy().into_owned();

        let mut watcher =
            notify::recommended_watcher(move |event_result: notify::Result<Event>| {
                if let Ok(event) = event_result {
                    enqueue_notify_event(
                        &event_sender,
                        &core,
                        &emit_watch_id,
                        &fallback_path,
                        &event,
                    );
                }
            })
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        watcher
            .watch(&directory, RecursiveMode::NonRecursive)
            .map_err(|_| IpcError::SystemFsOperationFailed)?;

        let inserted = {
            let mut watch_registry = self
                .watches
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            if watch_registry.len() >= MAX_ACTIVE_WATCHES {
                Err(watcher)
            } else {
                watch_registry.insert(
                    watch_id.clone(),
                    ActiveWatch {
                        plugin_id: plugin_id.to_owned(),
                        _watcher: watcher,
                    },
                );
                Ok(())
            }
        };
        if let Err(excess_watcher) = inserted {
            drop(excess_watcher);
            return Err(IpcError::SystemFsOperationFailed);
        }
        Ok(watch_id)
    }

    /// Lazily spawns the bounded watcher coalescer thread and returns a cloned sender handle.
    fn ensure_watch_event_sender(&self) -> Result<SyncSender<WatchWorkerMessage>, IpcError> {
        let mut guard = self
            .watch_event_sender
            .lock()
            .map_err(|_| IpcError::StateUnavailable)?;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        let (sender, receiver) = mpsc::sync_channel(WATCH_EVENT_QUEUE_CAPACITY);
        let revocation_signal = Arc::clone(&self.revocation_signal);
        let weak_watches = Arc::downgrade(&self.watches);
        thread::Builder::new()
            .name("stratomicon-watch-coalescer".to_owned())
            .spawn(move || run_watch_event_coalescer(&receiver, &revocation_signal, &weak_watches))
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        *guard = Some(sender.clone());
        Ok(sender)
    }
}

/// Active OS directory watcher entry owned by a single plugin.
struct ActiveWatch {
    plugin_id: String,
    _watcher: RecommendedWatcher,
}

/// Coalesced watcher records grouped for emission against a single shared [`CoreApi`].
struct CoalescedCoreWatchGroup {
    core: Arc<Mutex<CoreApi>>,
    events: Vec<WatchEmitRecord>,
}

/// Normalized `notify` event queued for coalesced delivery into `CoreApi`.
struct PendingWatchEvent {
    change_kind: &'static str,
    core: Arc<Mutex<CoreApi>>,
    path: String,
    watch_id: String,
}

/// Lossless out-of-band signal ensuring plugin revocation runs even when the event channel is full.
struct RevocationSignal {
    pending: AtomicBool,
    target: Mutex<Option<RevocationTarget>>,
}

impl RevocationSignal {
    /// Creates an idle revocation signal.
    const fn new() -> Self {
        Self {
            pending: AtomicBool::new(false),
            target: Mutex::new(None),
        }
    }

    /// Marks plugin watcher reconciliation as pending and stores the latest `(core, registry)` handles.
    fn mark_pending(&self, core: Arc<Mutex<CoreApi>>, registry: Weak<WatchRegistry>) {
        if let Ok(mut guard) = self.target.lock() {
            *guard = Some(RevocationTarget { core, registry });
            self.pending.store(true, Ordering::Release);
        }
    }

    /// Consumes and returns the pending reconciliation target when flagged, without locking on idle paths.
    fn take_pending(&self) -> Option<RevocationTarget> {
        if !self.pending.swap(false, Ordering::AcqRel) {
            return None;
        }
        let Ok(mut guard) = self.target.lock() else {
            return None;
        };
        guard.take()
    }
}

/// Captured `(core, registry)` handles stored inside [`RevocationSignal`].
struct RevocationTarget {
    core: Arc<Mutex<CoreApi>>,
    registry: Weak<WatchRegistry>,
}

/// Deduplicated watcher record ready to emit into `CoreApi::emit_system_fs_changed`.
struct WatchEmitRecord {
    change_kind: &'static str,
    path: String,
    watch_id: String,
}

/// Coalescing map deduplicating watcher events by `(watch_id, change_kind, path)`.
type WatchEventBatch = BTreeMap<WatchBatchKey, Arc<Mutex<CoreApi>>>;

/// Deduplicated key `(watch_id, change_kind, path)` for coalescing bursty watcher events.
type WatchBatchKey = (String, &'static str, String);

/// Message processed by the background watcher coalescer and revocation thread.
enum WatchWorkerMessage {
    Event(PendingWatchEvent),
    WakeReconcile,
}

/// Drains additional watcher events within [`WATCH_DEBOUNCE_WINDOW`] into `batch`.
fn collect_coalesced_watch_events(
    receiver: &Receiver<WatchWorkerMessage>,
    revocation_signal: &RevocationSignal,
    batch: &mut WatchEventBatch,
) {
    let deadline = Instant::now() + WATCH_DEBOUNCE_WINDOW;
    while batch.len() < MAX_COALESCED_WATCH_BATCH {
        drain_pending_revocation(revocation_signal);
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        if remaining.is_zero() {
            break;
        }
        match receiver.recv_timeout(remaining) {
            Ok(WatchWorkerMessage::Event(event)) => insert_pending_watch_event(batch, event),
            Ok(WatchWorkerMessage::WakeReconcile) => drain_pending_revocation(revocation_signal),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
        }
    }
}

/// Executes a queued plugin revocation check when [`RevocationSignal`] is flagged.
fn drain_pending_revocation(revocation_signal: &RevocationSignal) {
    if let Some(target) = revocation_signal.take_pending() {
        reconcile_plugin_watchers(&target.core, &target.registry);
    }
}

/// Acquires `core` once and emits every deduplicated watch event in `events`.
fn emit_watch_event_batch(core: &Arc<Mutex<CoreApi>>, events: Vec<WatchEmitRecord>) {
    let Ok(mut guard) = core.lock() else {
        return;
    };
    for record in events {
        guard.emit_system_fs_changed(record.watch_id, record.path, record.change_kind.to_owned());
    }
}

/// Enqueues a translated `notify` event onto the bounded coalescer channel without locking `CoreApi`.
fn enqueue_notify_event(
    sender: &SyncSender<WatchWorkerMessage>,
    core: &Arc<Mutex<CoreApi>>,
    watch_id: &str,
    fallback_path: &str,
    event: &Event,
) {
    let Some(change_kind) = map_notify_event_kind(event.kind) else {
        return;
    };
    let target_path = event.paths.first().map_or_else(
        || fallback_path.to_owned(),
        |path| path.to_string_lossy().into_owned(),
    );
    let _ = sender.try_send(WatchWorkerMessage::Event(PendingWatchEvent {
        change_kind,
        core: Arc::clone(core),
        path: target_path,
        watch_id: watch_id.to_owned(),
    }));
}

/// Filters `batch` against currently active watchers so revoked watches never emit buffered events,
/// then groups remaining events by `CoreApi` instance and flushes each group under one lock.
fn flush_coalesced_watch_events(
    batch: &mut WatchEventBatch,
    weak_watches: &Weak<Mutex<BTreeMap<String, ActiveWatch>>>,
) {
    let drained = std::mem::take(batch);
    if drained.is_empty() {
        return;
    }
    let Some(watches) = weak_watches.upgrade() else {
        return;
    };
    let retained: Vec<(WatchBatchKey, Arc<Mutex<CoreApi>>)> = {
        let Ok(guard) = watches.lock() else {
            return;
        };
        drained
            .into_iter()
            .filter(|((watch_id, _, _), _)| guard.contains_key(watch_id))
            .collect()
    };
    let mut grouped: Vec<CoalescedCoreWatchGroup> = Vec::new();
    for ((watch_id, change_kind, path), core) in retained {
        let record = WatchEmitRecord {
            change_kind,
            path,
            watch_id,
        };
        if let Some(group) = grouped
            .iter_mut()
            .find(|existing| Arc::ptr_eq(&existing.core, &core))
        {
            group.events.push(record);
        } else {
            grouped.push(CoalescedCoreWatchGroup {
                core,
                events: vec![record],
            });
        }
    }
    for group in grouped {
        emit_watch_event_batch(&group.core, group.events);
    }
}

/// Inserts one pending watch event into the deduplicated coalescing batch map.
fn insert_pending_watch_event(batch: &mut WatchEventBatch, event: PendingWatchEvent) {
    batch.insert((event.watch_id, event.change_kind, event.path), event.core);
}

/// Translates `notify::EventKind` into canonical `core:fs:changed` change-kind tokens
/// (`"created"`, `"modified"`, `"deleted"`, or `"renamed"`).
const fn map_notify_event_kind(kind: EventKind) -> Option<&'static str> {
    match kind {
        EventKind::Create(_) => Some("created"),
        EventKind::Modify(ModifyKind::Name(_)) => Some("renamed"),
        EventKind::Modify(_) | EventKind::Any | EventKind::Other => Some("modified"),
        EventKind::Remove(_) => Some("deleted"),
        EventKind::Access(_) => None,
    }
}

/// Unwatches any plugin whose active state or `system_fs:read` approval was revoked.
fn reconcile_plugin_watchers(core: &Arc<Mutex<CoreApi>>, weak_registry: &Weak<WatchRegistry>) {
    let Some(registry) = weak_registry.upgrade() else {
        return;
    };
    let watched_plugin_ids: Vec<String> = {
        let Ok(watches) = registry.watches.lock() else {
            return;
        };
        let unique: BTreeSet<String> = watches
            .values()
            .map(|entry| entry.plugin_id.clone())
            .collect();
        unique.into_iter().collect()
    };
    if watched_plugin_ids.is_empty() {
        return;
    }
    let revoked_plugin_ids: Vec<String> = {
        let Ok(guard) = core.lock() else {
            return;
        };
        watched_plugin_ids
            .into_iter()
            .filter(|plugin_id| {
                !guard
                    .approved_host_permissions_for_active(plugin_id)
                    .is_ok_and(|approved| approved.contains(&PluginPermission::SystemFsRead))
            })
            .collect()
    };
    registry.unwatch_all_for_plugins(&revoked_plugin_ids);
}

/// Runs the background watcher coalescer loop until all runtime senders drop.
fn run_watch_event_coalescer(
    receiver: &Receiver<WatchWorkerMessage>,
    revocation_signal: &RevocationSignal,
    weak_watches: &Weak<Mutex<BTreeMap<String, ActiveWatch>>>,
) {
    let mut batch: WatchEventBatch = BTreeMap::new();
    while let Ok(message) = receiver.recv() {
        drain_pending_revocation(revocation_signal);
        match message {
            WatchWorkerMessage::Event(first_event) => {
                insert_pending_watch_event(&mut batch, first_event);
                collect_coalesced_watch_events(receiver, revocation_signal, &mut batch);
                drain_pending_revocation(revocation_signal);
                flush_coalesced_watch_events(&mut batch, weak_watches);
            }
            WatchWorkerMessage::WakeReconcile => {
                drain_pending_revocation(revocation_signal);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use notify::event::{AccessKind, CreateKind, DataChange, MetadataKind, RemoveKind, RenameMode};
    use stratomicon_core::{CoreApi, CoreEvent, RuntimeMode};

    use super::*;

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-watch-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn map_notify_event_kind_produces_only_spec_change_kind_enum_values() {
        assert_eq!(
            map_notify_event_kind(EventKind::Create(CreateKind::File)),
            Some("created")
        );
        assert_eq!(
            map_notify_event_kind(EventKind::Modify(ModifyKind::Name(RenameMode::Both))),
            Some("renamed")
        );
        assert_eq!(
            map_notify_event_kind(EventKind::Modify(ModifyKind::Data(DataChange::Content))),
            Some("modified")
        );
        assert_eq!(
            map_notify_event_kind(EventKind::Modify(ModifyKind::Metadata(MetadataKind::Any))),
            Some("modified")
        );
        assert_eq!(
            map_notify_event_kind(EventKind::Remove(RemoveKind::File)),
            Some("deleted")
        );
        assert_eq!(map_notify_event_kind(EventKind::Any), Some("modified"));
        assert_eq!(map_notify_event_kind(EventKind::Other), Some("modified"));
        assert_eq!(
            map_notify_event_kind(EventKind::Access(AccessKind::Any)),
            None
        );
    }

    #[test]
    fn flush_coalesced_watch_events_drops_buffered_events_for_revoked_watchers() {
        let root = unique_temp_dir("filter");
        let dir_active = root.join("active");
        let dir_revoked = root.join("revoked");
        fs::create_dir_all(&dir_active).expect("create active dir");
        fs::create_dir_all(&dir_revoked).expect("create revoked dir");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));

        let captured = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let captured_clone = Arc::clone(&captured);
        let _ = core
            .lock()
            .expect("lock core")
            .subscribe_events(Arc::new(move |envelope| {
                if let CoreEvent::SystemFsChanged {
                    watch_id,
                    change_kind,
                    ..
                } = &envelope.event
                {
                    if let Ok(mut list) = captured_clone.lock() {
                        list.push((watch_id.clone(), change_kind.clone()));
                    }
                }
            }))
            .expect("subscribe core events");

        let active_id = registry
            .watch_directory(
                "plugin-active",
                dir_active.to_str().expect("utf8 active"),
                Arc::clone(&core),
            )
            .expect("watch active dir");
        let revoked_id = registry
            .watch_directory(
                "plugin-revoked",
                dir_revoked.to_str().expect("utf8 revoked"),
                Arc::clone(&core),
            )
            .expect("watch revoked dir");

        registry.unwatch_all_for_plugin("plugin-revoked");

        let mut batch = BTreeMap::new();
        batch.insert(
            (
                active_id.clone(),
                "renamed",
                dir_active.to_string_lossy().into_owned(),
            ),
            Arc::clone(&core),
        );
        batch.insert(
            (
                revoked_id.clone(),
                "modified",
                dir_revoked.to_string_lossy().into_owned(),
            ),
            Arc::clone(&core),
        );

        let weak_watches = Arc::downgrade(&registry.watches);
        flush_coalesced_watch_events(&mut batch, &weak_watches);

        let emitted = captured.lock().expect("lock captured").clone();
        assert_eq!(
            emitted,
            vec![(active_id, "renamed".to_owned())],
            "revoked watcher must never emit buffered events to CoreApi"
        );

        registry.unwatch_all();
        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn revocation_signal_reconciles_even_when_event_channel_is_full() {
        let root = unique_temp_dir("revocation-full");
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));

        let (sender, receiver) = mpsc::sync_channel::<WatchWorkerMessage>(1);
        sender
            .try_send(WatchWorkerMessage::Event(PendingWatchEvent {
                change_kind: "modified",
                core: Arc::clone(&core),
                path: watched_dir.to_string_lossy().into_owned(),
                watch_id: "sysfs-watch-flood".to_owned(),
            }))
            .expect("fill bounded channel to capacity");
        {
            let mut slot = registry.watch_event_sender.lock().expect("sender lock");
            *slot = Some(sender.clone());
        }

        let watch_id = registry
            .watch_directory(
                "revoked-plugin",
                watched_dir.to_str().expect("utf8 path"),
                Arc::clone(&core),
            )
            .expect("register watch");
        assert!(registry.has_active_watch(&watch_id));

        // Channel is full so try_send(WakeReconcile) fails, yet RevocationSignal must retain it.
        registry.schedule_plugin_revocation_check(Arc::clone(&core));
        assert!(
            registry.revocation_signal.pending.load(Ordering::Acquire),
            "pending revocation flag must remain set when channel is saturated"
        );

        drop(sender);
        {
            let mut slot = registry.watch_event_sender.lock().expect("sender lock");
            *slot = None;
        }
        let weak_watches = Arc::downgrade(&registry.watches);
        run_watch_event_coalescer(&receiver, &registry.revocation_signal, &weak_watches);

        assert!(
            !registry.has_active_watch(&watch_id),
            "coalescer loop must reconcile and drop revoked watcher despite saturated channel"
        );
        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }
}
