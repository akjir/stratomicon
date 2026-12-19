// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Off-lock desktop System-FS job cancellation and coalesced OS directory watcher runtime.

use std::collections::BTreeMap;
#[cfg(not(target_os = "android"))]
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(not(target_os = "android"))]
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
#[cfg(not(target_os = "android"))]
use std::sync::Weak;
use std::sync::{Arc, Mutex};
#[cfg(not(target_os = "android"))]
use std::thread;
#[cfg(not(target_os = "android"))]
use std::time::{Duration, Instant};

#[cfg(not(target_os = "android"))]
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use stratomicon_core::CoreApi;
#[cfg(not(target_os = "android"))]
use stratomicon_core::PluginPermission;
use stratomicon_library::is_forbidden_control_or_bidi;

use crate::error::IpcError;

#[cfg(not(target_os = "android"))]
use super::shared::validate_system_path;

/// Maximum active OS directory watchers registered simultaneously.
#[cfg(not(target_os = "android"))]
const MAX_ACTIVE_WATCHES: usize = 64;

/// Maximum deduplicated watcher events buffered in a single coalesced flush batch.
#[cfg(not(target_os = "android"))]
const MAX_COALESCED_WATCH_BATCH: usize = 256;

/// Maximum concurrent tracked cancelable jobs in [`SystemFsRuntime`].
const MAX_CONCURRENT_JOBS: usize = 64;

/// Maximum UTF-8 byte length permitted for a caller-supplied job identifier.
const MAX_JOB_ID_BYTES: usize = 128;

/// Coalescing window batching bursty OS `notify` callbacks before locking `CoreApi`.
#[cfg(not(target_os = "android"))]
const WATCH_DEBOUNCE_WINDOW: Duration = Duration::from_millis(40);

/// Bounded channel capacity decoupling raw OS `notify` callbacks from the coalescer thread.
#[cfg(not(target_os = "android"))]
const WATCH_EVENT_QUEUE_CAPACITY: usize = 1_024;

/// Active RAII lease keeping a cancelable job registered until the blocking task finishes.
pub struct JobLease {
    cancel_flag: Arc<AtomicBool>,
    job_id: String,
    runtime: Arc<SystemFsRuntime>,
}

impl JobLease {
    /// Returns the shared cancellation flag checked by long-running filesystem tasks.
    #[must_use]
    pub fn cancel_flag(&self) -> &Arc<AtomicBool> {
        &self.cancel_flag
    }
}

impl Drop for JobLease {
    fn drop(&mut self) {
        self.runtime.unregister_job(&self.job_id);
    }
}

/// Off-lock runtime managing cancelable desktop System-FS jobs and active OS directory watches.
pub struct SystemFsRuntime {
    job_counter: AtomicU64,
    jobs: Mutex<BTreeMap<String, Arc<AtomicBool>>>,
    #[cfg(not(target_os = "android"))]
    revocation_signal: Arc<RevocationSignal>,
    #[cfg(not(target_os = "android"))]
    watch_counter: AtomicU64,
    #[cfg(not(target_os = "android"))]
    watch_event_sender: Mutex<Option<SyncSender<WatchWorkerMessage>>>,
    #[cfg(not(target_os = "android"))]
    watches: Mutex<BTreeMap<String, ActiveWatch>>,
}

impl SystemFsRuntime {
    /// Creates an empty desktop System-FS job and watcher runtime.
    #[must_use]
    pub fn new() -> Self {
        Self {
            job_counter: AtomicU64::new(1),
            jobs: Mutex::new(BTreeMap::new()),
            #[cfg(not(target_os = "android"))]
            revocation_signal: Arc::new(RevocationSignal::new()),
            #[cfg(not(target_os = "android"))]
            watch_counter: AtomicU64::new(1),
            #[cfg(not(target_os = "android"))]
            watch_event_sender: Mutex::new(None),
            #[cfg(not(target_os = "android"))]
            watches: Mutex::new(BTreeMap::new()),
        }
    }

    /// Signals cancellation for an active job identifier, returning true if the job existed.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the job registry lock is poisoned.
    pub fn cancel_job(&self, raw_job_id: &str) -> Result<bool, IpcError> {
        let Some(job_id) = validate_job_id(Some(raw_job_id))? else {
            return Err(IpcError::SystemFsInvalidPath);
        };
        let jobs = self.jobs.lock().map_err(|_| IpcError::StateUnavailable)?;
        let Some(flag) = jobs.get(&job_id) else {
            return Ok(false);
        };
        flag.store(true, Ordering::SeqCst);
        Ok(true)
    }

    /// Registers a cancelable job and returns an RAII [`JobLease`] that unregisters it on drop.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the job ID is invalid, duplicate, or concurrency capacity is full.
    pub fn register_job(
        self: &Arc<Self>,
        requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        let custom_id = validate_job_id(requested_id)?;
        let mut jobs = self.jobs.lock().map_err(|_| IpcError::StateUnavailable)?;
        if jobs.len() >= MAX_CONCURRENT_JOBS {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let job_id = if let Some(explicit) = custom_id {
            if jobs.contains_key(&explicit) {
                return Err(IpcError::SystemFsConflict);
            }
            explicit
        } else {
            let sequence = self.job_counter.fetch_add(1, Ordering::Relaxed);
            format!("sysfs-job-{sequence}")
        };
        let cancel_flag = Arc::new(AtomicBool::new(false));
        jobs.insert(job_id.clone(), Arc::clone(&cancel_flag));
        Ok(JobLease {
            cancel_flag,
            job_id,
            runtime: Arc::clone(self),
        })
    }

    /// Returns true when at least one OS directory watcher is currently registered.
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub fn has_active_watches(&self) -> bool {
        self.watches.lock().is_ok_and(|watches| !watches.is_empty())
    }

    /// Returns true when the specific watcher identifier is currently active.
    #[cfg(test)]
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub(crate) fn has_active_watch(&self, watch_id: &str) -> bool {
        self.watches
            .lock()
            .is_ok_and(|watches| watches.contains_key(watch_id))
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for active watchers.
    #[cfg(not(target_os = "android"))]
    pub fn schedule_plugin_revocation_check(self: &Arc<Self>, core: Arc<Mutex<CoreApi>>) {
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
    pub fn unwatch_all(&self) {
        #[cfg(not(target_os = "android"))]
        {
            let removed = {
                let Ok(mut watches) = self.watches.lock() else {
                    return;
                };
                std::mem::take(&mut *watches)
            };
            drop(removed);
        }
    }

    /// Stops and removes all directory watchers currently registered for `plugin_id`.
    pub fn unwatch_all_for_plugin(&self, plugin_id: &str) {
        #[cfg(not(target_os = "android"))]
        {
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
        #[cfg(target_os = "android")]
        let _ = plugin_id;
    }

    /// Stops and removes all directory watchers owned by any plugin in `plugin_ids` under one lock.
    pub fn unwatch_all_for_plugins(&self, plugin_ids: &[String]) {
        #[cfg(not(target_os = "android"))]
        {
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
        #[cfg(target_os = "android")]
        let _ = plugin_ids;
    }

    /// Stops and removes one watcher belonging to `plugin_id`, returning true if it existed.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on Android or if the watcher registry lock is poisoned.
    #[cfg(not(target_os = "android"))]
    pub fn unwatch_directory(&self, plugin_id: &str, watch_id: &str) -> Result<bool, IpcError> {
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

    /// Mobile stub rejecting OS directory watch removal on Android.
    ///
    /// # Errors
    ///
    /// Always returns [`IpcError::SystemFsUnavailable`].
    #[cfg(target_os = "android")]
    pub fn unwatch_directory(&self, _plugin_id: &str, _watch_id: &str) -> Result<bool, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Starts a non-recursive OS directory watcher forwarding coalesced events into `CoreApi`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when `raw_path` is invalid, missing, not a directory, at capacity, or OS watch fails.
    #[cfg(not(target_os = "android"))]
    pub fn watch_directory(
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

    /// Mobile stub rejecting OS directory watching on Android.
    ///
    /// # Errors
    ///
    /// Always returns [`IpcError::SystemFsUnavailable`].
    #[cfg(target_os = "android")]
    pub fn watch_directory(
        &self,
        _plugin_id: &str,
        _raw_path: &str,
        _core: Arc<Mutex<CoreApi>>,
    ) -> Result<String, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Lazily spawns the bounded watcher coalescer thread and returns a cloned sender handle.
    #[cfg(not(target_os = "android"))]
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
        thread::Builder::new()
            .name("stratomicon-watch-coalescer".to_owned())
            .spawn(move || run_watch_event_coalescer(&receiver, &revocation_signal))
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        *guard = Some(sender.clone());
        Ok(sender)
    }

    /// Removes a finished job identifier from the active cancellation map.
    fn unregister_job(&self, job_id: &str) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.remove(job_id);
        }
    }
}

impl Default for SystemFsRuntime {
    fn default() -> Self {
        Self::new()
    }
}

/// Active OS directory watcher entry owned by a single plugin.
#[cfg(not(target_os = "android"))]
struct ActiveWatch {
    plugin_id: String,
    _watcher: RecommendedWatcher,
}

/// Coalesced watcher records grouped for emission against a single shared [`CoreApi`].
#[cfg(not(target_os = "android"))]
struct CoalescedCoreWatchGroup {
    core: Arc<Mutex<CoreApi>>,
    events: Vec<WatchEmitRecord>,
}

/// Normalized `notify` event queued for coalesced delivery into `CoreApi`.
#[cfg(not(target_os = "android"))]
struct PendingWatchEvent {
    change_kind: &'static str,
    core: Arc<Mutex<CoreApi>>,
    path: String,
    watch_id: String,
}

/// Lossless out-of-band signal ensuring plugin revocation runs even when the event channel is full.
#[cfg(not(target_os = "android"))]
struct RevocationSignal {
    pending: AtomicBool,
    target: Mutex<Option<RevocationTarget>>,
}

#[cfg(not(target_os = "android"))]
impl RevocationSignal {
    /// Creates an idle revocation signal.
    const fn new() -> Self {
        Self {
            pending: AtomicBool::new(false),
            target: Mutex::new(None),
        }
    }

    /// Marks plugin watcher reconciliation as pending and stores the latest `(core, runtime)` handles.
    fn mark_pending(&self, core: Arc<Mutex<CoreApi>>, runtime: Weak<SystemFsRuntime>) {
        if let Ok(mut guard) = self.target.lock() {
            *guard = Some(RevocationTarget { core, runtime });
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

/// Captured `(core, runtime)` handles stored inside [`RevocationSignal`].
#[cfg(not(target_os = "android"))]
struct RevocationTarget {
    core: Arc<Mutex<CoreApi>>,
    runtime: Weak<SystemFsRuntime>,
}

/// Deduplicated watcher record ready to emit into `CoreApi::emit_system_fs_changed`.
#[cfg(not(target_os = "android"))]
struct WatchEmitRecord {
    change_kind: &'static str,
    path: String,
    watch_id: String,
}

/// Message processed by the background watcher coalescer and revocation thread.
#[cfg(not(target_os = "android"))]
enum WatchWorkerMessage {
    Event(PendingWatchEvent),
    WakeReconcile,
}

/// Drains additional watcher events within [`WATCH_DEBOUNCE_WINDOW`] into `batch`.
#[cfg(not(target_os = "android"))]
fn collect_coalesced_watch_events(
    receiver: &Receiver<WatchWorkerMessage>,
    revocation_signal: &RevocationSignal,
    batch: &mut BTreeMap<(String, &'static str, String), Arc<Mutex<CoreApi>>>,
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
#[cfg(not(target_os = "android"))]
fn drain_pending_revocation(revocation_signal: &RevocationSignal) {
    if let Some(target) = revocation_signal.take_pending() {
        reconcile_plugin_watchers(&target.core, &target.runtime);
    }
}

/// Acquires `core` once and emits every deduplicated watch event in `events`.
#[cfg(not(target_os = "android"))]
fn emit_watch_event_batch(core: &Arc<Mutex<CoreApi>>, events: Vec<WatchEmitRecord>) {
    let Ok(mut guard) = core.lock() else {
        return;
    };
    for record in events {
        guard.emit_system_fs_changed(record.watch_id, record.path, record.change_kind.to_owned());
    }
}

/// Enqueues a translated `notify` event onto the bounded coalescer channel without locking `CoreApi`.
#[cfg(not(target_os = "android"))]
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

/// Groups deduplicated watcher events by `CoreApi` instance and flushes each group under one lock.
#[cfg(not(target_os = "android"))]
fn flush_coalesced_watch_events(
    batch: &mut BTreeMap<(String, &'static str, String), Arc<Mutex<CoreApi>>>,
) {
    let drained = std::mem::take(batch);
    let mut grouped: Vec<CoalescedCoreWatchGroup> = Vec::new();
    for ((watch_id, change_kind, path), core) in drained {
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
#[cfg(not(target_os = "android"))]
fn insert_pending_watch_event(
    batch: &mut BTreeMap<(String, &'static str, String), Arc<Mutex<CoreApi>>>,
    event: PendingWatchEvent,
) {
    batch.insert((event.watch_id, event.change_kind, event.path), event.core);
}

/// Translates `notify::EventKind` into canonical `core:fs:changed` change-kind tokens.
#[cfg(not(target_os = "android"))]
const fn map_notify_event_kind(kind: EventKind) -> Option<&'static str> {
    match kind {
        EventKind::Create(_) => Some("created"),
        EventKind::Modify(_) => Some("modified"),
        EventKind::Remove(_) => Some("deleted"),
        EventKind::Any | EventKind::Other => Some("changed"),
        EventKind::Access(_) => None,
    }
}

/// Unwatches any plugin whose active state or `system_fs:read` approval was revoked.
#[cfg(not(target_os = "android"))]
fn reconcile_plugin_watchers(core: &Arc<Mutex<CoreApi>>, weak_runtime: &Weak<SystemFsRuntime>) {
    let Some(runtime) = weak_runtime.upgrade() else {
        return;
    };
    let watched_plugin_ids: Vec<String> = {
        let Ok(watches) = runtime.watches.lock() else {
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
    runtime.unwatch_all_for_plugins(&revoked_plugin_ids);
}

/// Runs the background watcher coalescer loop until all runtime senders drop.
#[cfg(not(target_os = "android"))]
fn run_watch_event_coalescer(
    receiver: &Receiver<WatchWorkerMessage>,
    revocation_signal: &RevocationSignal,
) {
    let mut batch: BTreeMap<(String, &'static str, String), Arc<Mutex<CoreApi>>> = BTreeMap::new();
    while let Ok(message) = receiver.recv() {
        drain_pending_revocation(revocation_signal);
        match message {
            WatchWorkerMessage::Event(first_event) => {
                insert_pending_watch_event(&mut batch, first_event);
                collect_coalesced_watch_events(receiver, revocation_signal, &mut batch);
                drain_pending_revocation(revocation_signal);
                flush_coalesced_watch_events(&mut batch);
            }
            WatchWorkerMessage::WakeReconcile => {
                drain_pending_revocation(revocation_signal);
            }
        }
    }
}

/// Validates an optional caller-supplied job identifier.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `raw` exceeds bounds or contains control characters.
fn validate_job_id(raw: Option<&str>) -> Result<Option<String>, IpcError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_JOB_ID_BYTES
        || trimmed.contains('\0')
        || trimmed.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(Some(trimmed.to_owned()))
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use std::fs;
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_core::{CoreApi, RuntimeMode};

    use super::*;

    #[test]
    fn revocation_signal_reconciles_even_when_event_channel_is_full() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("stratomicon-revocation-full-{nanos}"));
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");

        let runtime = Arc::new(SystemFsRuntime::new());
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
            let mut slot = runtime.watch_event_sender.lock().expect("sender lock");
            *slot = Some(sender.clone());
        }

        let watch_id = runtime
            .watch_directory(
                "revoked-plugin",
                watched_dir.to_str().expect("utf8 path"),
                Arc::clone(&core),
            )
            .expect("register watch");
        assert!(runtime.has_active_watch(&watch_id));

        // Channel is full so try_send(WakeReconcile) fails, yet RevocationSignal must retain it.
        runtime.schedule_plugin_revocation_check(Arc::clone(&core));
        assert!(
            runtime.revocation_signal.pending.load(Ordering::Acquire),
            "pending revocation flag must remain set when channel is saturated"
        );

        drop(sender);
        {
            let mut slot = runtime.watch_event_sender.lock().expect("sender lock");
            *slot = None;
        }
        run_watch_event_coalescer(&receiver, &runtime.revocation_signal);

        assert!(
            !runtime.has_active_watch(&watch_id),
            "coalescer loop must reconcile and drop revoked watcher despite saturated channel"
        );
        let _ = fs::remove_dir_all(&root);
    }
}
