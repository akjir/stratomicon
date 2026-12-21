// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin-scoped cancelable desktop System-FS job registry and RAII [`JobLease`] lifecycle.

#[cfg(not(target_os = "android"))]
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
#[cfg(not(target_os = "android"))]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
#[cfg(not(target_os = "android"))]
use std::sync::Mutex;

#[cfg(not(target_os = "android"))]
use stratomicon_library::is_forbidden_control_or_bidi;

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
    job_id: String,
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
        self.registry.unregister_job(&self.job_id);
    }
}

/// Plugin-scoped registry tracking active cancelable System-FS jobs.
pub(super) struct JobRegistry {
    #[cfg(not(target_os = "android"))]
    job_counter: AtomicU64,
    #[cfg(not(target_os = "android"))]
    jobs: Mutex<BTreeMap<String, ActiveJob>>,
}

impl JobRegistry {
    /// Creates an empty job registry.
    #[must_use]
    pub(super) fn new() -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            job_counter: AtomicU64::new(1),
            #[cfg(not(target_os = "android"))]
            jobs: Mutex::new(BTreeMap::new()),
        }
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
        let jobs = self.jobs.lock().map_err(|_| IpcError::StateUnavailable)?;
        let Some(entry) = jobs.get(&job_id) else {
            return Ok(false);
        };
        if entry.plugin_id != plugin_id {
            return Ok(false);
        }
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

    /// Registers a cancelable job bound to `plugin_id` and returns an RAII [`JobLease`].
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the job ID is invalid, duplicate, concurrency capacity is full,
    /// or the target platform is Android.
    #[cfg(not(target_os = "android"))]
    pub(super) fn register_job(
        self: &Arc<Self>,
        plugin_id: &str,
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
        jobs.insert(
            job_id.clone(),
            ActiveJob {
                cancel_flag: Arc::clone(&cancel_flag),
                plugin_id: plugin_id.to_owned(),
            },
        );
        Ok(JobLease {
            cancel_flag,
            job_id,
            registry: Arc::clone(self),
        })
    }

    /// Mobile stub rejecting job registration on Android.
    ///
    /// # Errors
    ///
    /// Always returns [`IpcError::SystemFsUnavailable`].
    #[cfg(target_os = "android")]
    pub(super) fn register_job(
        self: &Arc<Self>,
        _plugin_id: &str,
        _requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Removes a finished job identifier from the active cancellation map.
    #[cfg(not(target_os = "android"))]
    fn unregister_job(&self, job_id: &str) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.remove(job_id);
        }
    }
}

/// Active cancelable job entry bound to its owning plugin identifier.
#[cfg(not(target_os = "android"))]
struct ActiveJob {
    cancel_flag: Arc<AtomicBool>,
    plugin_id: String,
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
}
