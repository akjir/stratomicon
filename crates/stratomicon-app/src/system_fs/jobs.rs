// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin-scoped cancelable desktop System-FS job registry and RAII [`JobLease`] lifecycle.

#[cfg(not(target_os = "android"))]
use std::collections::BTreeMap;
#[cfg(all(test, not(target_os = "android")))]
use std::collections::BTreeSet;
use std::sync::atomic::AtomicBool;
#[cfg(not(target_os = "android"))]
use std::sync::atomic::Ordering;
use std::sync::Arc;
#[cfg(not(target_os = "android"))]
use std::sync::{Mutex, Weak};
#[cfg(not(target_os = "android"))]
use std::thread;

#[cfg(not(target_os = "android"))]
use stratomicon_core::CoreApi;
use stratomicon_core::PluginPermission;
#[cfg(not(target_os = "android"))]
use stratomicon_library::is_forbidden_control_or_bidi;

use crate::dto::PluginDescriptorDto;
use crate::error::IpcError;

/// Maximum concurrent tracked cancelable jobs in [`JobRegistry`].
#[cfg(not(target_os = "android"))]
const MAX_CONCURRENT_JOBS: usize = 64;

/// Maximum UTF-8 byte length permitted for a caller-supplied job identifier.
#[cfg(not(target_os = "android"))]
const MAX_JOB_ID_BYTES: usize = 128;

/// Active RAII lease keeping a cancelable job registered until the blocking task finishes.
pub struct JobLease {
    cancel_flag: Arc<AtomicBool>,
    #[cfg(not(target_os = "android"))]
    lease_id: u64,
    #[cfg(not(target_os = "android"))]
    registry: Arc<JobRegistry>,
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
        #[cfg(not(target_os = "android"))]
        self.registry.unregister_lease(self.lease_id);
    }
}

/// Plugin-scoped registry tracking active cancelable System-FS jobs.
pub(super) struct JobRegistry {
    #[cfg(not(target_os = "android"))]
    reconcile_state: Mutex<JobReconcileState>,
    #[cfg(not(target_os = "android"))]
    state: Mutex<JobRegistryState>,
}

impl JobRegistry {
    /// Creates an empty job registry.
    #[must_use]
    pub(super) fn new() -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            reconcile_state: Mutex::new(JobReconcileState::new()),
            #[cfg(not(target_os = "android"))]
            state: Mutex::new(JobRegistryState {
                explicit_ids: BTreeMap::new(),
                leases: BTreeMap::new(),
                next_lease_id: 1,
            }),
        }
    }

    /// Signals cancellation for every currently active System-FS job across all plugins.
    pub(super) fn cancel_all(&self) {
        #[cfg(not(target_os = "android"))]
        if let Ok(state) = self.state.lock() {
            for entry in state.leases.values() {
                entry.cancel_flag.store(true, Ordering::SeqCst);
            }
        }
    }

    /// Signals cancellation for every currently active job owned by `plugin_id`.
    pub(super) fn cancel_all_for_plugin(&self, plugin_id: &str) {
        #[cfg(not(target_os = "android"))]
        if let Ok(state) = self.state.lock() {
            for entry in state.leases.values() {
                if entry.plugin_id == plugin_id {
                    entry.cancel_flag.store(true, Ordering::SeqCst);
                }
            }
        }
        #[cfg(target_os = "android")]
        let _ = plugin_id;
    }

    /// Signals cancellation for every currently active job owned by any plugin in `plugin_ids`.
    #[cfg(test)]
    pub(super) fn cancel_all_for_plugins(&self, plugin_ids: &[String]) {
        #[cfg(not(target_os = "android"))]
        {
            if plugin_ids.is_empty() {
                return;
            }
            let target_ids: BTreeSet<&str> = plugin_ids.iter().map(String::as_str).collect();
            if let Ok(state) = self.state.lock() {
                for entry in state.leases.values() {
                    if target_ids.contains(entry.plugin_id.as_str()) {
                        entry.cancel_flag.store(true, Ordering::SeqCst);
                    }
                }
            }
        }
        #[cfg(target_os = "android")]
        let _ = plugin_ids;
    }

    /// Signals cancellation for an active job owned by `plugin_id`, returning true if matched.
    ///
    /// Returns `Ok(false)` when the job does not exist or is owned by a different plugin.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for malformed IDs,
    /// [`IpcError::SystemFsUnavailable`] on Android, or [`IpcError::StateUnavailable`] on lock poison.
    #[cfg(not(target_os = "android"))]
    pub(super) fn cancel_job(&self, plugin_id: &str, raw_job_id: &str) -> Result<bool, IpcError> {
        let Some(job_id) = validate_job_id(Some(raw_job_id))? else {
            return Err(IpcError::SystemFsInvalidPath);
        };
        let state = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
        let Some(&lease_id) = state
            .explicit_ids
            .get(plugin_id)
            .and_then(|plugin_jobs| plugin_jobs.get(&job_id))
        else {
            return Ok(false);
        };
        let Some(entry) = state.leases.get(&lease_id) else {
            return Ok(false);
        };
        entry.cancel_flag.store(true, Ordering::SeqCst);
        Ok(true)
    }

    /// Mobile stub rejecting job cancellation on Android.
    ///
    /// # Errors
    ///
    /// Always returns [`IpcError::SystemFsUnavailable`].
    #[cfg(target_os = "android")]
    pub(super) fn cancel_job(&self, _plugin_id: &str, _raw_job_id: &str) -> Result<bool, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Cancels every active job whose plugin is missing from `descriptors`, inactive, or no longer
    /// holds the required `system_fs:*` host permission.
    pub(super) fn cancel_jobs_for_descriptors(&self, descriptors: &[PluginDescriptorDto]) {
        #[cfg(not(target_os = "android"))]
        {
            let by_plugin_id: BTreeMap<&str, (bool, &[&'static str])> = descriptors
                .iter()
                .map(|descriptor| {
                    (
                        descriptor.id.as_str(),
                        (
                            descriptor.active,
                            descriptor.approved_host_permissions.as_slice(),
                        ),
                    )
                })
                .collect();
            if let Ok(state) = self.state.lock() {
                for entry in state.leases.values() {
                    let authorized = by_plugin_id.get(entry.plugin_id.as_str()).is_some_and(
                        |&(active, approved)| {
                            active
                                && is_job_permission_authorized_str(
                                    entry.required_permission,
                                    approved,
                                )
                        },
                    );
                    if !authorized {
                        entry.cancel_flag.store(true, Ordering::SeqCst);
                    }
                }
            }
        }
        #[cfg(target_os = "android")]
        let _ = descriptors;
    }

    /// Cancels active jobs owned by `plugin_id` that are no longer authorized under `(active, approved_permissions)`.
    pub(super) fn cancel_unauthorized_for_plugin(
        &self,
        plugin_id: &str,
        active: bool,
        approved_permissions: &[&str],
    ) {
        #[cfg(not(target_os = "android"))]
        if let Ok(state) = self.state.lock() {
            for entry in state.leases.values() {
                if entry.plugin_id != plugin_id {
                    continue;
                }
                if !active
                    || !is_job_permission_authorized_str(
                        entry.required_permission,
                        approved_permissions,
                    )
                {
                    entry.cancel_flag.store(true, Ordering::SeqCst);
                }
            }
        }
        #[cfg(target_os = "android")]
        let _ = (plugin_id, active, approved_permissions);
    }

    /// Returns true when at least one cancelable System-FS job is currently registered.
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub(super) fn has_active_jobs(&self) -> bool {
        self.state
            .lock()
            .is_ok_and(|state| !state.leases.is_empty())
    }

    /// Registers a cancelable job bound to `plugin_id` and returns an RAII [`JobLease`].
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the job ID is invalid, duplicate, concurrency capacity is full,
    /// or the target platform is Android.
    #[cfg(test)]
    pub(super) fn register_job(
        self: &Arc<Self>,
        plugin_id: &str,
        requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        self.register_job_internal(plugin_id, None, requested_id)
    }

    /// Registers a cancelable job bound to `plugin_id` and pinned to `required_permission`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the job ID is invalid, duplicate, concurrency capacity is full,
    /// or the target platform is Android.
    pub(super) fn register_job_with_permission(
        self: &Arc<Self>,
        plugin_id: &str,
        required_permission: PluginPermission,
        requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        self.register_job_internal(plugin_id, Some(required_permission), requested_id)
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for active jobs.
    #[cfg(not(target_os = "android"))]
    pub(super) fn schedule_plugin_revocation_check(self: &Arc<Self>, core: Arc<Mutex<CoreApi>>) {
        if !self.has_active_jobs() {
            return;
        }
        let (should_spawn, replaced_core) = {
            let Ok(mut reconcile) = self.reconcile_state.lock() else {
                return;
            };
            reconcile.enqueue(core)
        };
        drop(replaced_core);
        if !should_spawn {
            return;
        }
        let weak_registry = Arc::downgrade(self);
        if thread::Builder::new()
            .name("stratomicon-sysfs-job-reconcile".to_owned())
            .spawn(move || run_job_revocation_reconciler(&weak_registry))
            .is_err()
        {
            let dropped_core = self
                .reconcile_state
                .lock()
                .ok()
                .and_then(|mut reconcile| reconcile.reset_after_spawn_failure());
            drop(dropped_core);
        }
    }

    /// Inserts a validated cancelable job entry on desktop targets.
    #[cfg(not(target_os = "android"))]
    fn register_job_internal(
        self: &Arc<Self>,
        plugin_id: &str,
        required_permission: Option<PluginPermission>,
        requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        let custom_id = validate_job_id(requested_id)?;
        let mut state = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
        if state.leases.len() >= MAX_CONCURRENT_JOBS {
            return Err(IpcError::SystemFsOperationFailed);
        }
        if let Some(ref explicit) = custom_id {
            if state
                .explicit_ids
                .get(plugin_id)
                .is_some_and(|plugin_jobs| plugin_jobs.contains_key(explicit))
            {
                return Err(IpcError::SystemFsConflict);
            }
        }
        let lease_id = state.next_lease_id;
        state.next_lease_id = state
            .next_lease_id
            .checked_add(1)
            .ok_or(IpcError::SystemFsOperationFailed)?;
        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Some(ref explicit) = custom_id {
            state
                .explicit_ids
                .entry(plugin_id.to_owned())
                .or_default()
                .insert(explicit.clone(), lease_id);
        }
        state.leases.insert(
            lease_id,
            ActiveJob {
                cancel_flag: Arc::clone(&cancel_flag),
                explicit_id: custom_id,
                plugin_id: plugin_id.to_owned(),
                required_permission,
            },
        );
        Ok(JobLease {
            cancel_flag,
            lease_id,
            registry: Arc::clone(self),
        })
    }

    /// Mobile stub rejecting job registration on Android.
    #[cfg(target_os = "android")]
    fn register_job_internal(
        self: &Arc<Self>,
        _plugin_id: &str,
        _required_permission: Option<PluginPermission>,
        _requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Removes a finished job lease and its optional plugin-scoped explicit ID index entry.
    #[cfg(not(target_os = "android"))]
    fn unregister_lease(&self, lease_id: u64) {
        if let Ok(mut state) = self.state.lock() {
            let Some(removed) = state.leases.remove(&lease_id) else {
                return;
            };
            if let Some(explicit_id) = removed.explicit_id {
                let remove_plugin_bucket =
                    if let Some(plugin_jobs) = state.explicit_ids.get_mut(&removed.plugin_id) {
                        if plugin_jobs.get(&explicit_id).copied() == Some(lease_id) {
                            plugin_jobs.remove(&explicit_id);
                        }
                        plugin_jobs.is_empty()
                    } else {
                        false
                    };
                if remove_plugin_bucket {
                    state.explicit_ids.remove(&removed.plugin_id);
                }
            }
        }
    }
}

/// Active cancelable job entry bound to its owning plugin identifier and optional explicit job ID.
#[cfg(not(target_os = "android"))]
struct ActiveJob {
    cancel_flag: Arc<AtomicBool>,
    explicit_id: Option<String>,
    plugin_id: String,
    required_permission: Option<PluginPermission>,
}

/// Synchronized revocation-reconciliation state coalescing `PluginsChanged` checks under one mutex
/// so scheduling and worker exit share a strict total order without Store-Load reordering races.
#[cfg(not(target_os = "android"))]
struct JobReconcileState {
    core: Option<Arc<Mutex<CoreApi>>>,
    pending: bool,
    running: bool,
}

#[cfg(not(target_os = "android"))]
impl JobReconcileState {
    /// Creates an idle revocation reconciliation state.
    const fn new() -> Self {
        Self {
            core: None,
            pending: false,
            running: false,
        }
    }

    /// Marks reconciliation pending with `core` and reports whether a worker thread must be spawned,
    /// returning any superseded `CoreApi` handle to drop outside the mutex.
    fn enqueue(&mut self, core: Arc<Mutex<CoreApi>>) -> (bool, Option<Arc<Mutex<CoreApi>>>) {
        let replaced_core = self.core.replace(core);
        self.pending = true;
        if self.running {
            (false, replaced_core)
        } else {
            self.running = true;
            (true, replaced_core)
        }
    }

    /// Claims the next pending reconciliation pass or transitions to idle (`running = false`) when
    /// no further checks are queued.
    fn next_step(&mut self) -> Option<Arc<Mutex<CoreApi>>> {
        if self.pending {
            self.pending = false;
            if let Some(core) = self.core.take() {
                return Some(core);
            }
        }
        self.running = false;
        None
    }

    /// Resets the state to idle if spawning the reconciler thread fails, returning any stored
    /// `CoreApi` handle to drop outside the mutex.
    fn reset_after_spawn_failure(&mut self) -> Option<Arc<Mutex<CoreApi>>> {
        self.running = false;
        self.pending = false;
        self.core.take()
    }
}

/// Synchronized active-lease table and per-plugin explicit job-ID lookup index.
#[cfg(not(target_os = "android"))]
struct JobRegistryState {
    explicit_ids: BTreeMap<String, BTreeMap<String, u64>>,
    leases: BTreeMap<u64, ActiveJob>,
    next_lease_id: u64,
}

/// Returns true when `approved_permissions` satisfies `required_permission` (or any `system_fs:*`
/// permission when untagged).
#[cfg(not(target_os = "android"))]
fn is_job_permission_authorized(
    required_permission: Option<PluginPermission>,
    approved_permissions: &[PluginPermission],
) -> bool {
    match required_permission {
        Some(permission) => approved_permissions.contains(&permission),
        None => approved_permissions.iter().any(|permission| {
            matches!(
                permission,
                PluginPermission::SystemFsRead
                    | PluginPermission::SystemFsWrite
                    | PluginPermission::SystemFsTrash
            )
        }),
    }
}

/// Returns true when canonical permission strings in `approved_permissions` satisfy `required_permission`.
#[cfg(not(target_os = "android"))]
fn is_job_permission_authorized_str(
    required_permission: Option<PluginPermission>,
    approved_permissions: &[&str],
) -> bool {
    match required_permission {
        Some(permission) => approved_permissions.contains(&permission.as_str()),
        None => approved_permissions.iter().any(|permission| {
            matches!(
                *permission,
                "system_fs:read" | "system_fs:write" | "system_fs:trash"
            )
        }),
    }
}

/// Reconciles active jobs against `core` under the strict `core -> state` lock hierarchy.
#[cfg(not(target_os = "android"))]
fn reconcile_active_jobs(core: &Arc<Mutex<CoreApi>>, registry: &JobRegistry) {
    if !registry.has_active_jobs() {
        return;
    }
    let Ok(core_guard) = core.lock() else {
        return;
    };
    let Ok(state) = registry.state.lock() else {
        return;
    };
    let mut approved_by_plugin = BTreeMap::<&str, Option<Vec<PluginPermission>>>::new();
    for entry in state.leases.values() {
        let approved = approved_by_plugin
            .entry(entry.plugin_id.as_str())
            .or_insert_with(|| {
                core_guard
                    .approved_host_permissions_for_active(&entry.plugin_id)
                    .ok()
            });
        let authorized = approved.as_deref().is_some_and(|permissions| {
            is_job_permission_authorized(entry.required_permission, permissions)
        });
        if !authorized {
            entry.cancel_flag.store(true, Ordering::SeqCst);
        }
    }
}

/// Drains coalesced job revocation checks until no further `PluginsChanged` signals are pending.
#[cfg(not(target_os = "android"))]
fn run_job_revocation_reconciler(weak_registry: &Weak<JobRegistry>) {
    loop {
        let Some(registry) = weak_registry.upgrade() else {
            return;
        };
        let next_core = {
            let Ok(mut reconcile) = registry.reconcile_state.lock() else {
                return;
            };
            reconcile.next_step()
        };
        let Some(core_handle) = next_core else {
            return;
        };
        reconcile_active_jobs(&core_handle, &registry);
    }
}

/// Validates an optional caller-supplied job identifier.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `raw` exceeds bounds or contains control characters.
#[cfg(not(target_os = "android"))]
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
    use super::*;

    #[test]
    fn job_cancellation_is_strictly_isolated_to_owning_plugin() {
        let registry = Arc::new(JobRegistry::new());
        let lease = registry
            .register_job("plugin-alpha", Some("job-shared-id"))
            .expect("register job for plugin-alpha");

        assert!(
            !registry
                .cancel_job("plugin-beta", "job-shared-id")
                .expect("cross-plugin cancel must return Ok(false)"),
            "Plugin B must never cancel Plugin A's job"
        );
        assert!(
            !lease.cancel_flag().load(Ordering::SeqCst),
            "Plugin A's cancellation flag must remain false after Plugin B attempt"
        );

        assert!(
            registry
                .cancel_job("plugin-alpha", "job-shared-id")
                .expect("owner cancel must succeed"),
            "owning plugin must cancel its own job"
        );
        assert!(lease.cancel_flag().load(Ordering::SeqCst));

        drop(lease);
        assert!(!registry
            .cancel_job("plugin-alpha", "job-shared-id")
            .expect("dropped job must be absent"));
    }

    #[test]
    fn anonymous_jobs_never_overwrite_explicit_ids_evict_leases_or_bypass_concurrency_cap() {
        let registry = Arc::new(JobRegistry::new());
        let lease_a = registry
            .register_job("plugin-a", Some("sysfs-job-1"))
            .expect("register explicit sysfs-job-1");
        let lease_b = registry
            .register_job("plugin-b", None)
            .expect("register anonymous job");

        assert!(
            registry
                .cancel_job("plugin-a", "sysfs-job-1")
                .expect("cancel plugin-a job"),
            "anonymous job must never overwrite explicit sysfs-job-1"
        );
        assert!(
            lease_a.cancel_flag().load(Ordering::SeqCst),
            "plugin-a cancellation flag must be set"
        );
        assert!(
            !lease_b.cancel_flag().load(Ordering::SeqCst),
            "plugin-b anonymous cancellation flag must stay untouched"
        );

        drop(lease_b);
        let lease_c = registry
            .register_job("plugin-c", Some("sysfs-job-1"))
            .expect("plugin-c must be able to register sysfs-job-1 in its own scope");
        drop(lease_a);
        assert!(
            registry
                .cancel_job("plugin-c", "sysfs-job-1")
                .expect("cancel plugin-c job after lease_a drops"),
            "dropping lease_a must never evict plugin-c's active job"
        );
        assert!(lease_c.cancel_flag().load(Ordering::SeqCst));
        drop(lease_c);

        // Interleaving explicit sysfs-job-<n> leases with dropped anonymous jobs must never bypass MAX_CONCURRENT_JOBS.
        let capped_registry = Arc::new(JobRegistry::new());
        let mut live_leases = Vec::new();
        for index in 1..=MAX_CONCURRENT_JOBS {
            let explicit_id = format!("sysfs-job-{index}");
            let lease = capped_registry
                .register_job("plugin-flood", Some(&explicit_id))
                .expect("registration below capacity must succeed");
            live_leases.push(lease);
            if live_leases.len() < MAX_CONCURRENT_JOBS {
                let anonymous = capped_registry
                    .register_job("plugin-flood", None)
                    .expect("anonymous registration below capacity must succeed");
                drop(anonymous);
            }
        }
        assert!(
            matches!(
                capped_registry.register_job("plugin-flood", Some("sysfs-job-overflow")),
                Err(IpcError::SystemFsOperationFailed)
            ),
            "MAX_CONCURRENT_JOBS must enforce the exact count of live JobLease handles"
        );
        assert!(
            matches!(
                capped_registry.register_job("plugin-flood", None),
                Err(IpcError::SystemFsOperationFailed)
            ),
            "anonymous registration must also fail once MAX_CONCURRENT_JOBS leases are live"
        );
        drop(live_leases);
    }

    #[test]
    fn explicit_job_ids_are_scoped_per_plugin_without_cross_plugin_conflict() {
        let registry = Arc::new(JobRegistry::new());
        let lease_alpha = registry
            .register_job("plugin-alpha", Some("shared-name"))
            .expect("register plugin-alpha job");
        let lease_beta = registry
            .register_job("plugin-beta", Some("shared-name"))
            .expect("distinct plugins must not collide on explicit job IDs");

        assert!(
            matches!(
                registry.register_job("plugin-alpha", Some("shared-name")),
                Err(IpcError::SystemFsConflict)
            ),
            "duplicate explicit job ID within the same plugin must still return SystemFsConflict"
        );

        assert!(registry
            .cancel_job("plugin-beta", "shared-name")
            .expect("plugin-beta cancels its own job"));
        assert!(lease_beta.cancel_flag().load(Ordering::SeqCst));
        assert!(
            !lease_alpha.cancel_flag().load(Ordering::SeqCst),
            "cancelling plugin-beta's job must not affect plugin-alpha's job"
        );

        assert!(registry
            .cancel_job("plugin-alpha", "shared-name")
            .expect("plugin-alpha cancels its own job"));
        assert!(lease_alpha.cancel_flag().load(Ordering::SeqCst));

        drop(lease_beta);
        drop(lease_alpha);
    }

    #[test]
    fn reconcile_active_jobs_must_not_cancel_authorized_job_registered_during_core_lock() {
        use std::fs;
        use std::path::PathBuf;
        use std::sync::atomic::AtomicU64;
        use std::time::{Duration, SystemTime, UNIX_EPOCH};

        use stratomicon_core::RuntimeMode;

        static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root: PathBuf = std::env::temp_dir().join(format!(
            "stratomicon-jobs-reconcile-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let vault_dir = root.join("vault");
        let plugins_root = vault_dir.join(".stratomicon").join("plugins");

        for (plugin_id, entity_id) in [
            ("plugin-a", "7jObReCa01"),
            ("plugin-b", "7jObReCb02"),
            ("plugin-c", "7jObReCc03"),
        ] {
            let plugin_dir = plugins_root.join(plugin_id);
            fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
            fs::write(
                plugin_dir.join("plugin.nom"),
                format!(
                    "NOM 1.0.0\n\nplugin {entity_id} 2026-12-06T00:00:00Z {{\n    plugin_spec 0.4.0\n    id {plugin_id}\n    name \"{plugin_id}\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}}\n"
                ),
            )
            .expect("write plugin.nom");
        }

        let mut core_api = CoreApi::new(RuntimeMode::LocalVault);
        core_api
            .configure_config_path(&root.join("config.nom"))
            .expect("configure config path");
        core_api
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let _ = core_api
            .set_allow_external_plugins(true)
            .expect("allow external plugins");
        let _ = core_api
            .set_plugin_host_permissions("plugin-a", &[PluginPermission::SystemFsRead])
            .expect("approve plugin-a");
        let _ = core_api
            .set_plugin_host_permissions("plugin-b", &[PluginPermission::SystemFsRead])
            .expect("approve plugin-b");
        // Leave plugin-c unapproved so reconciliation must still cancel unauthorized concurrent leases.

        let core = Arc::new(Mutex::new(core_api));
        let registry = Arc::new(JobRegistry::new());
        let lease_a = registry
            .register_job_with_permission("plugin-a", PluginPermission::SystemFsRead, Some("job-a"))
            .expect("register lease_a");

        let core_guard = core.lock().expect("hold core lock");
        let core_worker = Arc::clone(&core);
        let registry_worker = Arc::clone(&registry);
        let worker = thread::spawn(move || {
            reconcile_active_jobs(&core_worker, &registry_worker);
        });

        thread::sleep(Duration::from_millis(30));
        let lease_b = registry
            .register_job_with_permission("plugin-b", PluginPermission::SystemFsRead, Some("job-b"))
            .expect("register authorized lease_b while core lock is held");
        let lease_c = registry
            .register_job_with_permission("plugin-c", PluginPermission::SystemFsRead, Some("job-c"))
            .expect("register unauthorized lease_c while core lock is held");

        drop(core_guard);
        worker.join().expect("reconcile worker joins");

        assert!(
            !lease_a.cancel_flag().load(Ordering::SeqCst),
            "authorized plugin-a lease must remain active"
        );
        assert!(
            !lease_b.cancel_flag().load(Ordering::SeqCst),
            "authorized plugin-b lease registered during core lock must not be spuriously cancelled"
        );
        assert!(
            lease_c.cancel_flag().load(Ordering::SeqCst),
            "unauthorized plugin-c lease must still be cancelled"
        );

        drop(lease_c);
        drop(lease_b);
        drop(lease_a);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reconcile_state_serializes_handoff_without_lost_wakeups_or_core_leaks() {
        use std::sync::Barrier;

        use stratomicon_core::RuntimeMode;

        // 1. Direct state-machine checks: enqueue, coalesce, drain, exit, and spawn-failure reset.
        let core_first = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let core_second = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let mut reconcile = JobReconcileState::new();

        let (spawn_first, replaced_first) = reconcile.enqueue(Arc::clone(&core_first));
        assert!(spawn_first, "initial enqueue must request worker spawn");
        assert!(replaced_first.is_none());
        assert!(reconcile.running && reconcile.pending && reconcile.core.is_some());

        let (spawn_second, replaced_second) = reconcile.enqueue(Arc::clone(&core_second));
        assert!(
            !spawn_second,
            "enqueue while running must coalesce without spawning a second worker"
        );
        assert!(
            replaced_second
                .as_ref()
                .is_some_and(|handle| Arc::ptr_eq(handle, &core_first)),
            "coalesced enqueue must return superseded core handle to drop outside the mutex"
        );
        drop(replaced_second);
        assert_eq!(Arc::strong_count(&core_first), 1);

        let claimed = reconcile
            .next_step()
            .expect("pending pass must yield latest core");
        assert!(Arc::ptr_eq(&claimed, &core_second));
        assert!(reconcile.running && !reconcile.pending && reconcile.core.is_none());
        drop(claimed);

        assert!(
            reconcile.next_step().is_none(),
            "idle next_step must exit cleanly"
        );
        assert!(!reconcile.running && !reconcile.pending && reconcile.core.is_none());
        assert_eq!(Arc::strong_count(&core_second), 1);

        let (spawn_after_idle, _) = reconcile.enqueue(Arc::clone(&core_first));
        assert!(spawn_after_idle);
        let dropped_on_failure = reconcile.reset_after_spawn_failure();
        assert!(dropped_on_failure.is_some());
        drop(dropped_on_failure);
        assert!(!reconcile.running && !reconcile.pending && reconcile.core.is_none());
        assert_eq!(Arc::strong_count(&core_first), 1);

        // 2. Concurrent Dekker handoff stress: across every race between producer `enqueue` and
        // worker `next_step`, `spawned || worker_continued` MUST always hold and never leave
        // `pending && !running`.
        let shared_state = Arc::new(Mutex::new(JobReconcileState::new()));
        for _ in 0..200 {
            {
                let mut guard = shared_state.lock().expect("lock shared_state");
                guard.core = None;
                guard.pending = false;
                guard.running = true;
            }
            let barrier = Arc::new(Barrier::new(2));
            let producer_barrier = Arc::clone(&barrier);
            let producer_state = Arc::clone(&shared_state);
            let producer_core = Arc::clone(&core_first);
            let producer = thread::spawn(move || {
                producer_barrier.wait();
                let (spawned, replaced) = producer_state
                    .lock()
                    .expect("producer lock")
                    .enqueue(producer_core);
                drop(replaced);
                spawned
            });

            barrier.wait();
            let worker_continued = shared_state
                .lock()
                .expect("worker lock")
                .next_step()
                .is_some();
            let producer_spawned = producer.join().expect("producer thread joins");

            assert!(
                producer_spawned || worker_continued,
                "Dekker handoff invariant violated: neither producer spawned nor worker continued"
            );

            // Drain any remaining pass and verify exact idle cleanup.
            while shared_state
                .lock()
                .expect("drain lock")
                .next_step()
                .is_some()
            {}
            let final_guard = shared_state.lock().expect("final lock");
            assert!(!final_guard.running && !final_guard.pending && final_guard.core.is_none());
        }
        assert_eq!(Arc::strong_count(&core_first), 1);
    }

    #[test]
    fn schedule_plugin_revocation_check_cancels_revoked_jobs_under_overlap_and_returns_idle() {
        use std::fs;
        use std::path::PathBuf;
        use std::sync::atomic::AtomicU64;
        use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

        use stratomicon_core::RuntimeMode;

        static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root: PathBuf = std::env::temp_dir().join(format!(
            "stratomicon-jobs-schedule-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let vault_dir = root.join("vault");
        let plugins_root = vault_dir.join(".stratomicon").join("plugins");

        for (plugin_id, entity_id) in [("plugin-keep", "7jObKeEp01"), ("plugin-drop", "7jObDrOp02")]
        {
            let plugin_dir = plugins_root.join(plugin_id);
            fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
            fs::write(
                plugin_dir.join("plugin.nom"),
                format!(
                    "NOM 1.0.0\n\nplugin {entity_id} 2026-12-06T00:00:00Z {{\n    plugin_spec 0.4.0\n    id {plugin_id}\n    name \"{plugin_id}\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}}\n"
                ),
            )
            .expect("write plugin.nom");
        }

        let mut core_api = CoreApi::new(RuntimeMode::LocalVault);
        core_api
            .configure_config_path(&root.join("config.nom"))
            .expect("configure config path");
        core_api
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let _ = core_api
            .set_allow_external_plugins(true)
            .expect("allow external plugins");
        let _ = core_api
            .set_plugin_host_permissions("plugin-keep", &[PluginPermission::SystemFsRead])
            .expect("approve plugin-keep");
        let _ = core_api
            .set_plugin_host_permissions("plugin-drop", &[PluginPermission::SystemFsRead])
            .expect("approve plugin-drop");

        let core = Arc::new(Mutex::new(core_api));
        let registry = Arc::new(JobRegistry::new());
        let lease_keep = registry
            .register_job_with_permission("plugin-keep", PluginPermission::SystemFsRead, None)
            .expect("register keep lease");

        for round in 0..25 {
            {
                let mut core_guard = core.lock().expect("lock core to re-approve");
                let _ = core_guard
                    .set_plugin_host_permissions("plugin-drop", &[PluginPermission::SystemFsRead])
                    .expect("re-approve plugin-drop");
            }
            let lease_drop = registry
                .register_job_with_permission("plugin-drop", PluginPermission::SystemFsRead, None)
                .expect("register drop lease");

            // Fire overlapping reconciliation requests before and right after revoking permission.
            registry.schedule_plugin_revocation_check(Arc::clone(&core));
            {
                let mut core_guard = core.lock().expect("lock core to revoke");
                let _ = core_guard
                    .set_plugin_host_permissions("plugin-drop", &[])
                    .expect("revoke plugin-drop");
            }
            registry.schedule_plugin_revocation_check(Arc::clone(&core));
            registry.schedule_plugin_revocation_check(Arc::clone(&core));

            let deadline = Instant::now() + Duration::from_secs(5);
            while !lease_drop.cancel_flag().load(Ordering::SeqCst) {
                assert!(
                    Instant::now() < deadline,
                    "revoked plugin-drop lease was not cancelled on round {round}"
                );
                thread::sleep(Duration::from_millis(2));
            }
            assert!(
                !lease_keep.cancel_flag().load(Ordering::SeqCst),
                "authorized plugin-keep lease must stay uncancelled on round {round}"
            );
            drop(lease_drop);
        }

        // Wait for the background reconciler to exit cleanly and drop its CoreApi handle.
        let idle_deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let is_idle = {
                let guard = registry
                    .reconcile_state
                    .lock()
                    .expect("lock reconcile_state");
                !guard.running && !guard.pending && guard.core.is_none()
            };
            if is_idle && Arc::strong_count(&core) == 1 {
                break;
            }
            assert!(
                Instant::now() < idle_deadline,
                "reconcile_state did not return to idle with core dropped"
            );
            thread::sleep(Duration::from_millis(2));
        }

        drop(lease_keep);
        let _ = fs::remove_dir_all(&root);
    }
}
