// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared desktop storage and removable-device hotplug watcher registry with owner scoping and
//! lossless `system_devices:read` permission revocation.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use stratomicon_core::{CoreApi, PluginPermission, SystemDeviceChangeEvent};
use stratomicon_library::is_forbidden_control_or_bidi;

use crate::error::IpcError;

use super::devices::{self, diff_device_snapshots, DeviceDiffNotice};
#[cfg(target_os = "linux")]
use super::devices_linux;
use super::dto::SystemDeviceEntryDto;

/// Debounce window allowing OS mount/automount pipelines to settle after a hotplug signal.
const DEVICE_WATCH_DEBOUNCE_WINDOW: Duration = Duration::from_millis(150);

/// Fallback snapshot polling interval when native D-Bus signals are unavailable (or on Windows).
const DEVICE_WATCH_POLL_INTERVAL: Duration = Duration::from_millis(1_500);

/// Maximum active desktop device watchers registered simultaneously across all plugins.
const MAX_ACTIVE_DEVICE_WATCHES: usize = 64;

/// Pluggable device-snapshot callback enabling deterministic hotplug unit tests.
type DeviceSnapshotProvider = Arc<dyn Fn() -> Vec<SystemDeviceEntryDto> + Send + Sync>;

/// Off-lock registry multiplexing all plugin device-inventory watches onto one background monitor.
///
/// Lock ordering is strictly `core -> monitor -> watches`, matching [`super::watcher::WatchRegistry`].
/// Joining or dropping the background monitor handle always occurs outside all locks.
pub(super) struct DeviceWatchRegistry {
    monitor: Mutex<Option<DeviceMonitorHandle>>,
    poll_interval: Duration,
    revocation_signal: Arc<DeviceRevocationSignal>,
    snapshot_provider: DeviceSnapshotProvider,
    use_native_signal_monitor: bool,
    watch_counter: AtomicU64,
    watches: Arc<Mutex<DeviceWatchTable>>,
}

impl DeviceWatchRegistry {
    /// Creates an empty desktop storage-device watcher registry backed by live OS enumeration.
    #[must_use]
    pub(super) fn new() -> Self {
        Self {
            monitor: Mutex::new(None),
            poll_interval: DEVICE_WATCH_POLL_INTERVAL,
            revocation_signal: Arc::new(DeviceRevocationSignal::new()),
            snapshot_provider: Arc::new(devices::list_devices_for_places),
            use_native_signal_monitor: cfg!(target_os = "linux"),
            watch_counter: AtomicU64::new(1),
            watches: Arc::new(Mutex::new(DeviceWatchTable::new())),
        }
    }

    /// Creates a test registry backed by an injected deterministic snapshot provider.
    #[cfg(test)]
    #[must_use]
    fn with_provider_for_tests(
        snapshot_provider: DeviceSnapshotProvider,
        poll_interval: Duration,
    ) -> Self {
        Self {
            monitor: Mutex::new(None),
            poll_interval,
            revocation_signal: Arc::new(DeviceRevocationSignal::new()),
            snapshot_provider,
            use_native_signal_monitor: false,
            watch_counter: AtomicU64::new(1),
            watches: Arc::new(Mutex::new(DeviceWatchTable::new())),
        }
    }

    /// Returns true when `watch_id` is currently registered.
    #[cfg(test)]
    #[must_use]
    pub(super) fn has_active_watch(&self, watch_id: &str) -> bool {
        self.watches
            .lock()
            .is_ok_and(|table| table.by_id.contains_key(watch_id))
    }

    /// Returns true when at least one device watcher is currently registered.
    #[must_use]
    pub(super) fn has_active_watches(&self) -> bool {
        self.watches
            .lock()
            .is_ok_and(|table| !table.by_id.is_empty())
    }

    /// Schedules an off-lock `system_devices:read` revocation check on the active monitor thread.
    pub(super) fn schedule_plugin_revocation_check(self: &Arc<Self>, core: Arc<Mutex<CoreApi>>) {
        if !self.has_active_watches() {
            return;
        }
        self.revocation_signal
            .mark_pending(core, Arc::downgrade(self));
        if let Ok(guard) = self.monitor.lock() {
            if let Some(handle) = guard.as_ref() {
                handle.wake();
            }
        }
    }

    /// Stops and removes all registered device watchers across all plugins.
    pub(super) fn unwatch_all(&self) {
        let monitor_to_stop = {
            let Ok(mut monitor_guard) = self.monitor.lock() else {
                return;
            };
            let Ok(mut table) = self.watches.lock() else {
                return;
            };
            table.by_id.clear();
            drop(table);
            monitor_guard.take()
        };
        if let Some(handle) = monitor_to_stop {
            handle.stop_and_join();
        }
    }

    /// Stops and removes all device watchers owned by `plugin_id`.
    pub(super) fn unwatch_all_for_plugin(&self, plugin_id: &str) {
        let monitor_to_stop =
            detach_device_watches_matching(&self.monitor, &self.watches, |active| {
                active.plugin_id == plugin_id
            });
        if let Some(handle) = monitor_to_stop {
            handle.stop_and_join();
        }
    }

    /// Stops and removes all device watchers owned by any plugin in `plugin_ids` under one lock.
    pub(super) fn unwatch_all_for_plugins(&self, plugin_ids: &[String]) {
        if plugin_ids.is_empty() {
            return;
        }
        let targets: BTreeSet<&str> = plugin_ids.iter().map(String::as_str).collect();
        let monitor_to_stop =
            detach_device_watches_matching(&self.monitor, &self.watches, |active| {
                targets.contains(active.plugin_id.as_str())
            });
        if let Some(handle) = monitor_to_stop {
            handle.stop_and_join();
        }
    }

    /// Stops and removes one device watch owned by `plugin_id`, returning `true` if matched.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for malformed IDs or [`IpcError::StateUnavailable`] on poison.
    pub(super) fn unwatch_devices(
        &self,
        plugin_id: &str,
        watch_id: &str,
    ) -> Result<bool, IpcError> {
        let trimmed = watch_id.trim();
        if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        let (existed, monitor_to_stop) = {
            let mut monitor_guard = self
                .monitor
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            let mut table = self
                .watches
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            let owned = table
                .by_id
                .get(trimmed)
                .is_some_and(|active| active.plugin_id == plugin_id);
            let existed = if owned {
                let _ = table.by_id.remove(trimmed);
                true
            } else {
                false
            };
            let is_empty = table.by_id.is_empty();
            drop(table);
            let stop = if is_empty { monitor_guard.take() } else { None };
            (existed, stop)
        };
        if let Some(handle) = monitor_to_stop {
            handle.stop_and_join();
        }
        Ok(existed)
    }

    /// Registers one plugin device-inventory watch and lazily starts the shared background monitor,
    /// capturing the initial OS device snapshot strictly off `self.monitor` and `self.watches`
    /// locks so slow UDisks2/Win32 volume scans never stall revocation or app shutdown.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsOperationFailed`] when at capacity or thread spawn fails.
    pub(super) fn watch_devices(
        &self,
        plugin_id: &str,
        core: Arc<Mutex<CoreApi>>,
    ) -> Result<String, IpcError> {
        let sequence = self.watch_counter.fetch_add(1, Ordering::Relaxed);
        let watch_id = format!("sysdev-watch-{sequence}");

        // Fast path: when the shared monitor is already running, insert without re-scanning OS devices.
        {
            let monitor_guard = self
                .monitor
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            let mut table = self
                .watches
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            if table.by_id.len() >= MAX_ACTIVE_DEVICE_WATCHES {
                return Err(IpcError::SystemFsOperationFailed);
            }
            if monitor_guard.is_some() {
                table.by_id.insert(
                    watch_id.clone(),
                    ActiveDeviceWatch {
                        core,
                        plugin_id: plugin_id.to_owned(),
                        watch_id: watch_id.clone(),
                    },
                );
                return Ok(watch_id);
            }
        }

        // Capture initial baseline snapshot strictly off all registry locks.
        let initial_snapshot = (self.snapshot_provider)();

        let mut monitor_guard = self
            .monitor
            .lock()
            .map_err(|_| IpcError::StateUnavailable)?;
        {
            let mut table = self
                .watches
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            if table.by_id.len() >= MAX_ACTIVE_DEVICE_WATCHES {
                return Err(IpcError::SystemFsOperationFailed);
            }
            table.by_id.insert(
                watch_id.clone(),
                ActiveDeviceWatch {
                    core,
                    plugin_id: plugin_id.to_owned(),
                    watch_id: watch_id.clone(),
                },
            );
        }

        if monitor_guard.is_none() {
            let handle = spawn_device_monitor_thread(
                Arc::downgrade(&self.watches),
                Arc::clone(&self.revocation_signal),
                Arc::clone(&self.snapshot_provider),
                initial_snapshot,
                self.poll_interval,
                self.use_native_signal_monitor,
            );
            match handle {
                Ok(started) => *monitor_guard = Some(started),
                Err(error) => {
                    if let Ok(mut table) = self.watches.lock() {
                        let _ = table.by_id.remove(&watch_id);
                    }
                    return Err(error);
                }
            }
        }
        Ok(watch_id)
    }
}

/// Active device-inventory subscription registered by one plugin.
struct ActiveDeviceWatch {
    core: Arc<Mutex<CoreApi>>,
    plugin_id: String,
    watch_id: String,
}

/// Control handle for the single shared device-hotplug monitor thread.
struct DeviceMonitorHandle {
    join_handle: Option<JoinHandle<()>>,
    stop_flag: Arc<AtomicBool>,
    wakeup: Arc<(Mutex<bool>, Condvar)>,
}

impl DeviceMonitorHandle {
    /// Signals the monitor thread to stop and joins it outside all registry locks.
    fn stop_and_join(mut self) {
        self.stop_flag.store(true, Ordering::Release);
        self.wake();
        if let Some(handle) = self.join_handle.take() {
            if handle.thread().id() != thread::current().id() {
                let _ = handle.join();
            }
        }
    }

    /// Wakes the monitor thread immediately from its `Condvar` wait.
    fn wake(&self) {
        let (lock, condvar) = &*self.wakeup;
        if let Ok(mut signalled) = lock.lock() {
            *signalled = true;
            condvar.notify_all();
        }
    }
}

impl Drop for DeviceMonitorHandle {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        self.wake();
    }
}

/// Lossless pending revocation slot ensuring `PluginsChanged` revocation checks are never dropped.
struct DeviceRevocationSignal {
    pending: AtomicBool,
    target: Mutex<Option<DeviceRevocationTarget>>,
}

impl DeviceRevocationSignal {
    /// Creates an idle revocation signal slot.
    fn new() -> Self {
        Self {
            pending: AtomicBool::new(false),
            target: Mutex::new(None),
        }
    }

    /// Returns true when a pending revocation reconciliation has not yet been drained.
    #[cfg(target_os = "linux")]
    fn is_pending(&self) -> bool {
        self.pending.load(Ordering::Acquire)
    }

    /// Marks reconciliation pending with the latest `(core, registry)` pair.
    fn mark_pending(&self, core: Arc<Mutex<CoreApi>>, registry: Weak<DeviceWatchRegistry>) {
        if let Ok(mut guard) = self.target.lock() {
            *guard = Some(DeviceRevocationTarget { core, registry });
            self.pending.store(true, Ordering::Release);
        }
    }

    /// Atomically consumes a pending reconciliation target when flagged.
    fn take_pending(&self) -> Option<DeviceRevocationTarget> {
        if !self.pending.swap(false, Ordering::AcqRel) {
            return None;
        }
        let Ok(mut guard) = self.target.lock() else {
            return None;
        };
        guard.take()
    }
}

/// Captured `(core, registry)` handles stored in [`DeviceRevocationSignal`].
struct DeviceRevocationTarget {
    core: Arc<Mutex<CoreApi>>,
    registry: Weak<DeviceWatchRegistry>,
}

/// Grouped active device watches sharing one [`CoreApi`] instance.
struct GroupedDeviceWatchBatch {
    core: Arc<Mutex<CoreApi>>,
    watch_entries: Vec<(String, String)>,
}

/// Active device watches keyed by `watch_id`.
struct DeviceWatchTable {
    by_id: BTreeMap<String, ActiveDeviceWatch>,
}

impl DeviceWatchTable {
    /// Creates an empty active device-watch table.
    const fn new() -> Self {
        Self {
            by_id: BTreeMap::new(),
        }
    }
}

/// Removes watches matching `predicate` under `monitor -> watches`, returning the monitor handle
/// to stop off-lock once zero watches remain.
fn detach_device_watches_matching(
    monitor: &Mutex<Option<DeviceMonitorHandle>>,
    watches: &Mutex<DeviceWatchTable>,
    mut predicate: impl FnMut(&ActiveDeviceWatch) -> bool,
) -> Option<DeviceMonitorHandle> {
    let Ok(mut monitor_guard) = monitor.lock() else {
        return None;
    };
    let is_empty = {
        let Ok(mut table) = watches.lock() else {
            return None;
        };
        table.by_id.retain(|_, active| !predicate(active));
        table.by_id.is_empty()
    };
    if is_empty {
        monitor_guard.take()
    } else {
        None
    }
}

/// Executes any pending `system_devices:read` revocation check outside the watch table lock.
fn drain_pending_device_revocation(revocation_signal: &DeviceRevocationSignal) {
    let Some(target) = revocation_signal.take_pending() else {
        return;
    };
    reconcile_device_watchers(&target.core, &target.registry);
}

/// Emits `notices` to every currently authorized active device watch, grouping by `CoreApi` instance
/// and checking pending revocations under the core lock before delivering any event.
fn emit_device_diff_notices(
    weak_watches: &Weak<Mutex<DeviceWatchTable>>,
    revocation_signal: &DeviceRevocationSignal,
    notices: &[DeviceDiffNotice],
) {
    if notices.is_empty() {
        return;
    }
    let Some(watches) = weak_watches.upgrade() else {
        return;
    };

    let targets: Vec<(Arc<Mutex<CoreApi>>, String, String)> = {
        let Ok(table) = watches.lock() else {
            return;
        };
        table
            .by_id
            .values()
            .map(|active| {
                (
                    Arc::clone(&active.core),
                    active.watch_id.clone(),
                    active.plugin_id.clone(),
                )
            })
            .collect()
    };
    if targets.is_empty() {
        return;
    }

    let mut grouped: Vec<GroupedDeviceWatchBatch> = Vec::new();
    for (core, watch_id, plugin_id) in targets {
        if let Some(group) = grouped
            .iter_mut()
            .find(|existing| Arc::ptr_eq(&existing.core, &core))
        {
            group.watch_entries.push((watch_id, plugin_id));
        } else {
            grouped.push(GroupedDeviceWatchBatch {
                core,
                watch_entries: vec![(watch_id, plugin_id)],
            });
        }
    }

    for GroupedDeviceWatchBatch {
        core,
        watch_entries,
    } in grouped
    {
        let mut stopped_monitor = None;
        let mut deferred_revocation = None;
        {
            let Ok(mut core_guard) = core.lock() else {
                continue;
            };
            if let Some(target) = revocation_signal.take_pending() {
                if Arc::ptr_eq(&target.core, &core) {
                    if let Some(registry) = target.registry.upgrade() {
                        stopped_monitor = reconcile_device_watches_under_core_lock(
                            &core_guard,
                            &registry.monitor,
                            &registry.watches,
                        );
                    }
                } else {
                    deferred_revocation = Some(target);
                }
            }
            let live_watch_entries: Vec<(String, String)> = watches.lock().map_or_else(
                |_| Vec::new(),
                |table| {
                    watch_entries
                        .into_iter()
                        .filter(|(watch_id, _)| table.by_id.contains_key(watch_id))
                        .collect()
                },
            );
            for (watch_id, plugin_id) in live_watch_entries {
                let authorized = core_guard
                    .approved_host_permissions_for_active(&plugin_id)
                    .is_ok_and(|approved| approved.contains(&PluginPermission::SystemDevicesRead));
                if !authorized {
                    continue;
                }
                for notice in notices {
                    core_guard.emit_system_devices_changed(SystemDeviceChangeEvent {
                        bus_type: notice.bus_type.clone(),
                        change_kind: notice.change_kind.to_owned(),
                        device_id: notice.device_id.clone(),
                        fs_type: notice.fs_type.clone(),
                        is_mounted: notice.is_mounted,
                        is_removable: notice.is_removable,
                        label: notice.label.clone(),
                        mount_path: notice.mount_path.clone(),
                        owner_plugin_id: Some(plugin_id.clone()),
                        watch_id: watch_id.clone(),
                    });
                }
            }
        }
        if let Some(handle) = stopped_monitor {
            handle.stop_and_join();
        }
        if let Some(target) = deferred_revocation {
            reconcile_device_watchers(&target.core, &target.registry);
        }
    }
}

/// Refreshes the device inventory snapshot, diffs against `previous`, and emits changes.
fn poll_and_emit_device_changes(
    snapshot_provider: &DeviceSnapshotProvider,
    previous: &mut Vec<SystemDeviceEntryDto>,
    weak_watches: &Weak<Mutex<DeviceWatchTable>>,
    revocation_signal: &DeviceRevocationSignal,
) {
    drain_pending_device_revocation(revocation_signal);
    let current = snapshot_provider();
    let notices = diff_device_snapshots(previous, &current);
    *previous = current;
    emit_device_diff_notices(weak_watches, revocation_signal, &notices);
}

/// Detaches device watches whose plugin is inactive or lost `system_devices:read`.
fn reconcile_device_watchers(
    core: &Arc<Mutex<CoreApi>>,
    weak_registry: &Weak<DeviceWatchRegistry>,
) {
    let Some(registry) = weak_registry.upgrade() else {
        return;
    };
    if !registry.has_active_watches() {
        return;
    }
    let stopped_monitor = {
        let Ok(core_guard) = core.lock() else {
            return;
        };
        reconcile_device_watches_under_core_lock(&core_guard, &registry.monitor, &registry.watches)
    };
    if let Some(handle) = stopped_monitor {
        handle.stop_and_join();
    }
}

/// Evaluates `system_devices:read` authorization under `core -> monitor -> watches`.
fn reconcile_device_watches_under_core_lock(
    core_guard: &CoreApi,
    monitor: &Mutex<Option<DeviceMonitorHandle>>,
    watches: &Mutex<DeviceWatchTable>,
) -> Option<DeviceMonitorHandle> {
    let mut authorized_by_plugin = BTreeMap::<String, bool>::new();
    detach_device_watches_matching(monitor, watches, |active| {
        let authorized = *authorized_by_plugin
            .entry(active.plugin_id.clone())
            .or_insert_with(|| {
                core_guard
                    .approved_host_permissions_for_active(&active.plugin_id)
                    .is_ok_and(|approved| approved.contains(&PluginPermission::SystemDevicesRead))
            });
        !authorized
    })
}

/// Runs the interruptible `Condvar` snapshot-polling fallback loop until `stop_flag` is set.
fn run_polling_device_monitor(
    stop_flag: &AtomicBool,
    wakeup: &(Mutex<bool>, Condvar),
    poll_interval: Duration,
    snapshot_provider: &DeviceSnapshotProvider,
    previous: &mut Vec<SystemDeviceEntryDto>,
    weak_watches: &Weak<Mutex<DeviceWatchTable>>,
    revocation_signal: &DeviceRevocationSignal,
) {
    let (lock, condvar) = wakeup;
    while !stop_flag.load(Ordering::Acquire) {
        if let Ok(mut signalled) = lock.lock() {
            if *signalled {
                *signalled = false;
            } else {
                let _ = condvar.wait_timeout(signalled, poll_interval);
            }
        }
        if stop_flag.load(Ordering::Acquire) {
            break;
        }
        poll_and_emit_device_changes(snapshot_provider, previous, weak_watches, revocation_signal);
    }
}

/// Spawns the shared background device-hotplug monitor thread.
fn spawn_device_monitor_thread(
    weak_watches: Weak<Mutex<DeviceWatchTable>>,
    revocation_signal: Arc<DeviceRevocationSignal>,
    snapshot_provider: DeviceSnapshotProvider,
    mut previous_snapshot: Vec<SystemDeviceEntryDto>,
    poll_interval: Duration,
    use_native_signal_monitor: bool,
) -> Result<DeviceMonitorHandle, IpcError> {
    let stop_flag = Arc::new(AtomicBool::new(false));
    let wakeup = Arc::new((Mutex::new(false), Condvar::new()));

    let worker_stop = Arc::clone(&stop_flag);
    let worker_wakeup = Arc::clone(&wakeup);
    let join_handle = thread::Builder::new()
        .name("stratomicon-device-watch".to_owned())
        .spawn(move || {
            #[cfg(target_os = "linux")]
            if use_native_signal_monitor {
                let signal_result = devices_linux::run_udisks2_signal_monitor(
                    &worker_stop,
                    || {
                        thread::sleep(DEVICE_WATCH_DEBOUNCE_WINDOW);
                        if !worker_stop.load(Ordering::Acquire) {
                            poll_and_emit_device_changes(
                                &snapshot_provider,
                                &mut previous_snapshot,
                                &weak_watches,
                                &revocation_signal,
                            );
                        }
                    },
                    || {
                        if revocation_signal.is_pending() {
                            drain_pending_device_revocation(&revocation_signal);
                        }
                    },
                );
                if signal_result.is_ok() || worker_stop.load(Ordering::Acquire) {
                    return;
                }
            }
            #[cfg(not(target_os = "linux"))]
            let _ = (use_native_signal_monitor, DEVICE_WATCH_DEBOUNCE_WINDOW);

            run_polling_device_monitor(
                &worker_stop,
                &worker_wakeup,
                poll_interval,
                &snapshot_provider,
                &mut previous_snapshot,
                &weak_watches,
                &revocation_signal,
            );
        })
        .map_err(|_| IpcError::SystemFsOperationFailed)?;

    Ok(DeviceMonitorHandle {
        join_handle: Some(join_handle),
        stop_flag,
        wakeup,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    use stratomicon_core::{CoreEvent, RuntimeMode};

    use super::*;

    type ObservedDeviceEvents = Arc<Mutex<Vec<(String, String, Option<String>, String)>>>;

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-devwatch-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ))
    }

    fn write_device_plugin(vault_dir: &std::path::Path, plugin_id: &str, entity_id: &str) {
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join(plugin_id);
        fs::create_dir_all(&plugin_dir).expect("create plugin dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            format!(
                "NOM 1.0.0\n\n\
                 plugin {entity_id} 2026-12-30T00:00:00Z {{\n\
                 \tplugin_spec 0.5.0\n\
                 \tid {plugin_id}\n\
                 \tname \"Plugin {plugin_id}\"\n\
                 \tversion 1.0.0\n\
                 \torigin external\n\
                 \tpermissions system_devices:read\n\
                 }}\n"
            ),
        )
        .expect("write plugin manifest");
    }

    fn sample_usb(mounted: bool) -> SystemDeviceEntryDto {
        SystemDeviceEntryDto {
            available_bytes: if mounted { Some(1_000) } else { None },
            bus_type: "usb".to_owned(),
            can_eject: true,
            can_mount: !mounted,
            can_unmount: mounted,
            device_id: "udisks2:sdb1".to_owned(),
            free_bytes: if mounted { Some(1_000) } else { None },
            fs_type: Some("exfat".to_owned()),
            is_mounted: mounted,
            is_read_only: false,
            is_removable: true,
            label: "USB Stick".to_owned(),
            model: Some("Flash".to_owned()),
            mount_path: if mounted {
                Some("/run/media/user/USB".to_owned())
            } else {
                None
            },
            total_bytes: Some(4_000),
            volume_label: Some("USB".to_owned()),
        }
    }

    #[test]
    fn device_watch_emits_owner_scoped_hotplug_events_and_revokes_on_permission_drop() {
        let workspace = unique_temp_dir("owner-revoke");
        let settings_path = workspace.join(stratomicon_core::LOCAL_SETTINGS_FILE_NAME);
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(&vault_dir).expect("create vault");
        write_device_plugin(&vault_dir, "dev-alpha", "8dEvAlP001");
        write_device_plugin(&vault_dir, "dev-beta", "8dEvBeT002");

        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let observed: ObservedDeviceEvents = Arc::new(Mutex::new(Vec::new()));
        let observed_handle = Arc::clone(&observed);
        {
            let mut guard = core.lock().expect("lock core");
            let _ = guard
                .configure_settings_path(&settings_path)
                .expect("settings");
            let _ = guard
                .set_allow_external_plugins(true)
                .expect("allow external");
            let _ = guard
                .open_vault(vault_dir.to_str().expect("utf8"), false)
                .expect("open vault");
            let _ = guard
                .set_plugin_host_permissions("dev-alpha", &[PluginPermission::SystemDevicesRead])
                .expect("approve alpha");
            let _ = guard
                .set_plugin_host_permissions("dev-beta", &[PluginPermission::SystemDevicesRead])
                .expect("approve beta");
            let _ = guard
                .subscribe_events(Arc::new(move |envelope| {
                    if let CoreEvent::SystemDevicesChanged {
                        change_kind,
                        device_id,
                        owner_plugin_id,
                        watch_id,
                        ..
                    } = &envelope.event
                    {
                        if let Ok(mut list) = observed_handle.lock() {
                            list.push((
                                watch_id.clone(),
                                change_kind.clone(),
                                owner_plugin_id.clone(),
                                device_id.clone(),
                            ));
                        }
                    }
                }))
                .expect("subscribe");
        }

        let snapshot_state = Arc::new(Mutex::new(Vec::<SystemDeviceEntryDto>::new()));
        let provider_state = Arc::clone(&snapshot_state);
        let registry = Arc::new(DeviceWatchRegistry::with_provider_for_tests(
            Arc::new(move || provider_state.lock().expect("snap").clone()),
            Duration::from_millis(20),
        ));

        let alpha_watch = registry
            .watch_devices("dev-alpha", Arc::clone(&core))
            .expect("watch alpha");
        let beta_watch = registry
            .watch_devices("dev-beta", Arc::clone(&core))
            .expect("watch beta");

        // Cross-plugin unwatch must be rejected (return false) and preserve alpha's watch.
        assert!(!registry
            .unwatch_devices("dev-beta", &alpha_watch)
            .expect("unwatch mismatch"));
        assert!(registry.has_active_watch(&alpha_watch));

        // Simulate plugging in a mounted USB stick.
        snapshot_state.lock().expect("snap").push(sample_usb(true));
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if observed.lock().expect("obs").len() >= 2 {
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }

        let events_after_attach = observed.lock().expect("obs").clone();
        assert!(
            events_after_attach.iter().any(|(wid, kind, owner, dev)| {
                wid == &alpha_watch
                    && kind == "added"
                    && owner.as_deref() == Some("dev-alpha")
                    && dev == "udisks2:sdb1"
            }),
            "alpha watch must receive owner-scoped added event: {events_after_attach:?}"
        );
        assert!(
            events_after_attach.iter().any(|(wid, kind, owner, dev)| {
                wid == &beta_watch
                    && kind == "added"
                    && owner.as_deref() == Some("dev-beta")
                    && dev == "udisks2:sdb1"
            }),
            "beta watch must receive owner-scoped added event: {events_after_attach:?}"
        );

        // Revoke dev-alpha's system_devices:read and schedule reconciliation.
        {
            let mut guard = core.lock().expect("lock core");
            let _ = guard
                .set_plugin_host_permissions("dev-alpha", &[])
                .expect("revoke alpha");
        }
        registry.schedule_plugin_revocation_check(Arc::clone(&core));
        let revoke_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < revoke_deadline && registry.has_active_watch(&alpha_watch) {
            thread::sleep(Duration::from_millis(15));
        }
        assert!(
            !registry.has_active_watch(&alpha_watch),
            "revoked plugin device watch must be detached"
        );
        assert!(
            registry.has_active_watch(&beta_watch),
            "authorized sibling watch must stay active"
        );

        // Simulate removing the USB stick: only dev-beta should observe removed.
        observed.lock().expect("obs").clear();
        snapshot_state.lock().expect("snap").clear();
        let remove_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < remove_deadline {
            if !observed.lock().expect("obs").is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        let remove_events = observed.lock().expect("obs").clone();
        assert_eq!(remove_events.len(), 1);
        assert_eq!(remove_events[0].0, beta_watch);
        assert_eq!(remove_events[0].1, "removed");
        assert_eq!(remove_events[0].2.as_deref(), Some("dev-beta"));

        assert!(registry
            .unwatch_devices("dev-beta", &beta_watch)
            .expect("unwatch beta"));
        assert!(!registry.has_active_watches());
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn watch_devices_captures_initial_snapshot_off_monitor_lock_without_stalling_reconcile_or_unwatch(
    ) {
        use std::sync::mpsc;

        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let entered_slot = Arc::new(Mutex::new(Some(entered_tx)));
        let release_slot = Arc::new(Mutex::new(Some(release_rx)));

        let registry = Arc::new(DeviceWatchRegistry::with_provider_for_tests(
            Arc::new(move || {
                if let Some(sender) = entered_slot.lock().expect("entered slot").take() {
                    let _ = sender.send(());
                }
                if let Some(receiver) = release_slot.lock().expect("release slot").take() {
                    let _ = receiver.recv_timeout(Duration::from_secs(5));
                }
                Vec::new()
            }),
            Duration::from_millis(25),
        ));

        let watch_registry = Arc::clone(&registry);
        let watch_core = Arc::clone(&core);
        let watcher_thread =
            thread::spawn(move || watch_registry.watch_devices("dev-alpha", watch_core));

        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("snapshot_provider must enter initial scan");

        // While initial snapshot scan is blocked, both reconcile under CoreApi lock and unwatch_all
        // must complete promptly without blocking on self.monitor.
        let reconcile_started = Instant::now();
        {
            let core_guard = core.lock().expect("lock core");
            let stopped = reconcile_device_watches_under_core_lock(
                &core_guard,
                &registry.monitor,
                &registry.watches,
            );
            assert!(stopped.is_none());
        }
        assert!(
            reconcile_started.elapsed() < Duration::from_millis(250),
            "reconcile_device_watches_under_core_lock stalled during slow initial snapshot scan"
        );

        let unwatch_started = Instant::now();
        registry.unwatch_all();
        assert!(
            unwatch_started.elapsed() < Duration::from_millis(250),
            "unwatch_all stalled during slow initial snapshot scan"
        );

        let _ = release_tx.send(());
        let watch_id = watcher_thread
            .join()
            .expect("join watch_devices thread")
            .expect("watch_devices must finish cleanly after scan completes");
        assert!(registry.has_active_watch(&watch_id));
        registry.unwatch_all();
        assert!(!registry.has_active_watches());
    }
}
