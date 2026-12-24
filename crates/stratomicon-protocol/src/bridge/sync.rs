// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Synchronization status, vault-local `WebDAV` configuration, connection testing, cycle execution,
//! and conflict inspection/resolution methods on [`CoreBridge`].

use stratomicon_core::{
    ConfigureWebDavSyncRequest, CoreApi, ResolveSyncConflictRequest, SyncError,
    TestWebDavConnectionRequest,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::sync::{
    ConfigureWebDavSyncRequestDto, ResolveSyncConflictRequestDto, ResolveSyncConflictResultDto,
    SyncConflictDetailDto, SyncConflictReportDto, SyncCycleSummaryDto, SyncStatusDto,
    TestWebDavConnectionRequestDto, WebDavConnectionTestResultDto, WebDavSyncConfigDto,
};

impl CoreBridge {
    /// Updates vault-local `WebDAV` sync settings and stores or clears credentials strictly in the
    /// runtime credential provider (never in `.nom` files or logs).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, URL/TLS/path/credential validation
    /// fails, or config persistence fails.
    pub fn configure_webdav_sync(
        &self,
        request_dto: ConfigureWebDavSyncRequestDto,
    ) -> Result<WebDavSyncConfigDto, CoreBridgeError> {
        let request = ConfigureWebDavSyncRequest::from(request_dto);
        self.mutate_core("configure_webdav_sync", |api| {
            api.configure_webdav_sync(&request)
        })
        .map(WebDavSyncConfigDto::from)
    }

    /// Loads detailed base/local/remote snapshots, `.nom` block diffs, live OCC revision, and
    /// allowed resolution strategies for one unresolved sync conflict.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the conflict ID is malformed or missing,
    /// or reading `.stratomicon/sync/` fails.
    pub fn get_sync_conflict(
        &self,
        conflict_id: &str,
    ) -> Result<SyncConflictDetailDto, CoreBridgeError> {
        self.read_core("get_sync_conflict", |api| {
            api.get_sync_conflict(conflict_id)
        })
        .map(SyncConflictDetailDto::from)
    }

    /// Returns the aggregate synchronization status snapshot for the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or reading `.stratomicon/sync/` fails.
    pub fn get_sync_status(&self) -> Result<SyncStatusDto, CoreBridgeError> {
        self.read_core("get_sync_status", |api| {
            api.get_sync_status().map_err(SyncError::into_core_error)
        })
        .map(SyncStatusDto::from)
    }

    /// Returns the sanitized vault-local `WebDAV` configuration snapshot (never exposing secrets).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open.
    pub fn get_webdav_sync_config(&self) -> Result<WebDavSyncConfigDto, CoreBridgeError> {
        self.read_core("get_webdav_sync_config", CoreApi::get_webdav_sync_config)
            .map(WebDavSyncConfigDto::from)
    }

    /// Lists all unresolved persistent synchronization conflicts in `.stratomicon/sync/conflicts.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or reading `.stratomicon/sync/` fails.
    pub fn list_sync_conflicts(&self) -> Result<Vec<SyncConflictReportDto>, CoreBridgeError> {
        self.read_core("list_sync_conflicts", |api| {
            api.list_sync_conflicts()
                .map_err(SyncError::into_core_error)
        })
        .map(|reports| {
            reports
                .into_iter()
                .map(SyncConflictReportDto::from)
                .collect()
        })
    }

    /// Resolves one persisted synchronization conflict through `MutationCoordinator` with OCC,
    /// updates local baseline state, clears the conflict record, and emits `SyncConflictsChanged`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the conflict is missing, OCC detects a
    /// concurrent edit, manual `.nom` validation fails, payload bytes are unavailable, or I/O fails.
    pub fn resolve_sync_conflict(
        &self,
        request_dto: ResolveSyncConflictRequestDto,
    ) -> Result<ResolveSyncConflictResultDto, CoreBridgeError> {
        let request = ResolveSyncConflictRequest::from(request_dto);
        self.mutate_core("resolve_sync_conflict", |api| {
            api.resolve_sync_conflict(&request)
        })
        .map(ResolveSyncConflictResultDto::from)
    }

    /// Tests connectivity, TLS, authentication, and `WebDAV` capability off the core writer lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `WebDAV` is unconfigured, or endpoint/TLS
    /// validation fails before probing.
    pub fn test_webdav_connection(
        &self,
        request_dto: TestWebDavConnectionRequestDto,
    ) -> Result<WebDavConnectionTestResultDto, CoreBridgeError> {
        let request = TestWebDavConnectionRequest::from(request_dto);
        let remote = self.mutate_core("test_webdav_connection", |api| {
            api.prepare_webdav_connection_test(&request)
        })?;
        Ok(WebDavConnectionTestResultDto::from(
            remote.test_connection(),
        ))
    }

    /// Executes one full synchronization cycle against the configured `WebDAV` remote for the
    /// active vault, emitting lifecycle events and returning a [`SyncCycleSummaryDto`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, sync is unconfigured or already running,
    /// remote authentication or transport fails, or CAS publish retries are exhausted.
    pub fn trigger_sync(&self) -> Result<SyncCycleSummaryDto, CoreBridgeError> {
        self.mutate_core("trigger_sync", CoreApi::trigger_sync)
            .map(SyncCycleSummaryDto::from)
    }
}
