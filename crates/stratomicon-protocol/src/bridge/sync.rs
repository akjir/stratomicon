// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Persistent synchronization conflict inspection and OCC-protected resolution methods on [`CoreBridge`].

use stratomicon_core::{ResolveSyncConflictRequest, SyncError};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::sync::{
    ResolveSyncConflictRequestDto, ResolveSyncConflictResultDto, SyncConflictDetailDto,
    SyncConflictReportDto,
};

impl CoreBridge {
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
}
