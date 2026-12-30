// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Off-lock desktop System-FS runtime composing [`JobRegistry`] and OS directory [`WatchRegistry`].

use std::sync::{Arc, Mutex};

use stratomicon_core::{CoreApi, PluginPermission};

use crate::dto::PluginDescriptorDto;
use crate::error::IpcError;

#[cfg(not(target_os = "android"))]
use super::device_watcher::DeviceWatchRegistry;
use super::dto::SystemFsJobOperation;
#[cfg(not(target_os = "android"))]
use super::grants::SystemFileGrant;
use super::grants::SystemFileGrantRegistry;
use super::jobs::{JobLease, JobProgressEmitter, JobRegistry};
#[cfg(not(target_os = "android"))]
use super::watcher::WatchRegistry;

/// Off-lock runtime managing cancelable desktop System-FS jobs, capability grants, directory watches,
/// and storage device inventory watches.
pub struct SystemFsRuntime {
    #[cfg(not(target_os = "android"))]
    device_watches: Arc<DeviceWatchRegistry>,
    grants: Arc<SystemFileGrantRegistry>,
    jobs: Arc<JobRegistry>,
    #[cfg(not(target_os = "android"))]
    watches: Arc<WatchRegistry>,
}

impl SystemFsRuntime {
    /// Creates an empty desktop System-FS job, grant, and watcher runtime.
    #[must_use]
    pub fn new() -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            device_watches: Arc::new(DeviceWatchRegistry::new()),
            grants: Arc::new(SystemFileGrantRegistry::new()),
            jobs: Arc::new(JobRegistry::new()),
            #[cfg(not(target_os = "android"))]
            watches: Arc::new(WatchRegistry::new()),
        }
    }

    /// Signals cancellation for every active desktop System-FS job across all plugins.
    pub fn cancel_all_jobs(&self) {
        self.jobs.cancel_all();
    }

    /// Signals cancellation for every active desktop System-FS job owned by `plugin_id`.
    pub fn cancel_all_jobs_for_plugin(&self, plugin_id: &str) {
        self.jobs.cancel_all_for_plugin(plugin_id);
    }

    /// Signals cancellation for every active desktop System-FS job owned by any plugin in `plugin_ids`.
    #[cfg(test)]
    pub(crate) fn cancel_all_jobs_for_plugins(&self, plugin_ids: &[String]) {
        self.jobs.cancel_all_for_plugins(plugin_ids);
    }

    /// Signals cancellation for an active job owned by `plugin_id`, returning true if matched.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for malformed IDs,
    /// [`IpcError::SystemFsUnavailable`] on Android, or [`IpcError::StateUnavailable`] on lock poison.
    pub fn cancel_job(&self, plugin_id: &str, raw_job_id: &str) -> Result<bool, IpcError> {
        self.jobs.cancel_job(plugin_id, raw_job_id)
    }

    /// Cancels every active job whose plugin is missing from `descriptors`, inactive, or no longer
    /// holds the required `system_fs:*` host permission.
    pub fn cancel_jobs_for_descriptors(&self, descriptors: &[PluginDescriptorDto]) {
        self.jobs.cancel_jobs_for_descriptors(descriptors);
    }

    /// Cancels active jobs owned by `plugin_id` no longer authorized under `(active, approved_permissions)`.
    pub fn cancel_unauthorized_jobs_for_plugin(
        &self,
        plugin_id: &str,
        active: bool,
        approved_permissions: &[&str],
    ) {
        self.jobs
            .cancel_unauthorized_for_plugin(plugin_id, active, approved_permissions);
    }

    /// Returns true when the specific device watcher identifier is currently active.
    #[cfg(all(test, not(target_os = "android")))]
    #[must_use]
    pub(crate) fn has_active_device_watch(&self, watch_id: &str) -> bool {
        self.device_watches.has_active_watch(watch_id)
    }

    /// Returns true when at least one desktop device-inventory watcher is currently registered.
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub fn has_active_device_watches(&self) -> bool {
        self.device_watches.has_active_watches()
    }

    /// Returns true when at least one single-file capability grant is currently live.
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub fn has_active_grants(&self) -> bool {
        self.grants.has_active_grants()
    }

    /// Returns true when at least one cancelable System-FS job is currently registered.
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub fn has_active_jobs(&self) -> bool {
        self.jobs.has_active_jobs()
    }

    /// Returns true when the specific watcher identifier is currently active.
    #[cfg(all(test, not(target_os = "android")))]
    #[must_use]
    pub(crate) fn has_active_watch(&self, watch_id: &str) -> bool {
        self.watches.has_active_watch(watch_id)
    }

    /// Returns true when at least one OS directory watcher is currently registered.
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub fn has_active_watches(&self) -> bool {
        self.watches.has_active_watches()
    }

    /// Looks up a live single-file capability grant by token.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] for invalid, missing, or revoked tokens.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn lookup_grant(&self, token: &str) -> Result<SystemFileGrant, IpcError> {
        self.grants.lookup(token)
    }

    /// Mints a bounded single-file capability grant token for an out-of-vault desktop file.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on lock failure or token allocation error.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn mint_grant(&self, grant: SystemFileGrant) -> Result<String, IpcError> {
        self.grants.mint(grant)
    }

    /// Revokes every live system-file capability grant (on vault close/open transitions).
    pub fn revoke_all_grants(&self) {
        self.grants.revoke_all();
    }

    /// Revokes every system-file grant requested by `caller_plugin_id`.
    pub fn revoke_grants_for_caller(&self, caller_plugin_id: &str) {
        self.grants.revoke_for_caller(caller_plugin_id);
    }

    /// Reconciles live system-file grants against refreshed plugin descriptors.
    pub fn revoke_grants_for_descriptors(&self, descriptors: &[PluginDescriptorDto]) {
        self.grants.revoke_for_descriptors(descriptors);
    }

    /// Revokes every system-file grant involving `plugin_id` as caller or target viewer.
    pub fn revoke_grants_for_plugin(&self, plugin_id: &str) {
        self.grants.revoke_for_plugin(plugin_id);
    }

    /// Revokes one system-file capability grant by token.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on invalid token syntax, Android unavailability, or lock poison.
    pub fn revoke_grant_token(&self, token: &str) -> Result<bool, IpcError> {
        self.grants.revoke_token(token)
    }

    /// Returns the number of live system-file capability grants (test helper).
    #[cfg(all(test, not(target_os = "android")))]
    #[must_use]
    pub(crate) fn active_grant_count(&self) -> usize {
        self.grants.len()
    }

    /// Registers a cancelable job bound to `plugin_id` and returns an RAII [`JobLease`].
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the job ID is invalid, duplicate, concurrency capacity is full,
    /// or the platform is Android.
    #[cfg(test)]
    pub fn register_job(
        &self,
        plugin_id: &str,
        requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        self.jobs.register_job(plugin_id, requested_id)
    }

    /// Registers a cancelable job bound to `plugin_id`, pinned to `required_permission` and `operation`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the job ID is invalid, duplicate, concurrency capacity is full,
    /// or the platform is Android.
    pub fn register_job_with_permission(
        &self,
        plugin_id: &str,
        required_permission: PluginPermission,
        operation: SystemFsJobOperation,
        requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        self.jobs.register_job_with_permission(
            plugin_id,
            required_permission,
            operation,
            requested_id,
        )
    }

    /// Registers the off-lock callback receiving desktop System-FS job progress updates.
    pub fn set_job_progress_emitter(&self, emitter: JobProgressEmitter) {
        self.jobs.set_progress_emitter(emitter);
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for device watchers.
    #[cfg(not(target_os = "android"))]
    pub fn schedule_device_watch_revocation_check(&self, core: Arc<Mutex<CoreApi>>) {
        self.device_watches.schedule_plugin_revocation_check(core);
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for active grants.
    #[cfg(not(target_os = "android"))]
    pub fn schedule_grant_revocation_check(&self, core: Arc<Mutex<CoreApi>>) {
        self.grants.schedule_plugin_revocation_check(core);
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for active jobs.
    #[cfg(not(target_os = "android"))]
    pub fn schedule_job_revocation_check(&self, core: Arc<Mutex<CoreApi>>) {
        self.jobs.schedule_plugin_revocation_check(core);
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for active watchers.
    #[cfg(not(target_os = "android"))]
    pub fn schedule_plugin_revocation_check(&self, core: Arc<Mutex<CoreApi>>) {
        self.watches.schedule_plugin_revocation_check(core);
    }

    /// Stops and removes all currently registered directory and device watchers across all plugins.
    pub fn unwatch_all(&self) {
        #[cfg(not(target_os = "android"))]
        {
            self.watches.unwatch_all();
            self.device_watches.unwatch_all();
        }
    }

    /// Stops and removes all currently registered device watchers for `plugin_id`.
    pub fn unwatch_all_devices_for_plugin(&self, plugin_id: &str) {
        #[cfg(not(target_os = "android"))]
        self.device_watches.unwatch_all_for_plugin(plugin_id);
        #[cfg(target_os = "android")]
        let _ = plugin_id;
    }

    /// Stops and removes all device watchers owned by any plugin in `plugin_ids` under one lock.
    pub fn unwatch_all_devices_for_plugins(&self, plugin_ids: &[String]) {
        #[cfg(not(target_os = "android"))]
        self.device_watches.unwatch_all_for_plugins(plugin_ids);
        #[cfg(target_os = "android")]
        let _ = plugin_ids;
    }

    /// Stops and removes all directory watchers currently registered for `plugin_id`.
    pub fn unwatch_all_for_plugin(&self, plugin_id: &str) {
        #[cfg(not(target_os = "android"))]
        self.watches.unwatch_all_for_plugin(plugin_id);
        #[cfg(target_os = "android")]
        let _ = plugin_id;
    }

    /// Stops and removes all directory watchers owned by any plugin in `plugin_ids` under one lock.
    pub fn unwatch_all_for_plugins(&self, plugin_ids: &[String]) {
        #[cfg(not(target_os = "android"))]
        self.watches.unwatch_all_for_plugins(plugin_ids);
        #[cfg(target_os = "android")]
        let _ = plugin_ids;
    }

    /// Stops and removes one device watcher belonging to `plugin_id`, returning true if matched.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on Android, invalid watch IDs, or lock poisoning.
    #[cfg(not(target_os = "android"))]
    pub fn unwatch_devices(&self, plugin_id: &str, watch_id: &str) -> Result<bool, IpcError> {
        self.device_watches.unwatch_devices(plugin_id, watch_id)
    }

    /// Mobile stub rejecting desktop device watch removal on Android.
    ///
    /// # Errors
    ///
    /// Always returns [`IpcError::SystemFsUnavailable`].
    #[cfg(target_os = "android")]
    pub fn unwatch_devices(&self, _plugin_id: &str, _watch_id: &str) -> Result<bool, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Starts a desktop storage/removable device hotplug watcher forwarding events into `CoreApi`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on Android, capacity exhaustion, or monitor spawn failure.
    #[cfg(not(target_os = "android"))]
    pub fn watch_devices(
        &self,
        plugin_id: &str,
        core: Arc<Mutex<CoreApi>>,
    ) -> Result<String, IpcError> {
        self.device_watches.watch_devices(plugin_id, core)
    }

    /// Mobile stub rejecting desktop device watching on Android.
    ///
    /// # Errors
    ///
    /// Always returns [`IpcError::SystemFsUnavailable`].
    #[cfg(target_os = "android")]
    pub fn watch_devices(
        &self,
        _plugin_id: &str,
        _core: Arc<Mutex<CoreApi>>,
    ) -> Result<String, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Stops and removes one watcher belonging to `plugin_id`, returning true if it existed.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on Android, invalid watch IDs, or lock poisoning.
    #[cfg(not(target_os = "android"))]
    pub fn unwatch_directory(&self, plugin_id: &str, watch_id: &str) -> Result<bool, IpcError> {
        self.watches.unwatch_directory(plugin_id, watch_id)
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
        self.watches.watch_directory(plugin_id, raw_path, core)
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
}

impl Default for SystemFsRuntime {
    fn default() -> Self {
        Self::new()
    }
}
