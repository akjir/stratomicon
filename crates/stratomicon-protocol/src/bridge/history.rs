// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local version history inspection, OCC-protected restore, and privacy purge methods on [`CoreBridge`].

use stratomicon_core::{HistoryDocumentTarget, HistoryListRequest, HistoryRestoreRequest};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::history::{
    DocumentHistoryListDto, HistorySnapshotDto, ListDocumentHistoryRequestDto,
    PurgeDocumentHistoryRequestDto, PurgeHistoryResultDto, RestoreDocumentVersionRequestDto,
    RestoreDocumentVersionResultDto,
};

impl CoreBridge {
    /// Reads one verified local version history snapshot by `entry_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the entry is missing/corrupt, or I/O fails.
    pub fn get_history_snapshot(
        &self,
        entry_id: &str,
    ) -> Result<HistorySnapshotDto, CoreBridgeError> {
        self.read_core("get_history_snapshot", |api| {
            api.get_history_snapshot(entry_id)
        })
        .map(HistorySnapshotDto::from)
    }

    /// Lists local version history entries matching optional entity, path, and change-group filters.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, filters are invalid, or reading fails.
    pub fn list_document_history(
        &self,
        request_dto: ListDocumentHistoryRequestDto,
    ) -> Result<DocumentHistoryListDto, CoreBridgeError> {
        let request = HistoryListRequest::from(request_dto);
        self.read_core("list_document_history", |api| {
            api.list_document_history(&request)
        })
        .map(DocumentHistoryListDto::from)
    }

    /// Permanently erases all local history entries and unreferenced blobs for one document.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, target is invalid, or deletion fails.
    pub fn purge_document_history(
        &self,
        request_dto: PurgeDocumentHistoryRequestDto,
    ) -> Result<PurgeHistoryResultDto, CoreBridgeError> {
        let target = HistoryDocumentTarget::from(request_dto);
        self.mutate_core("purge_document_history", |api| {
            api.purge_document_history(&target)
        })
        .map(PurgeHistoryResultDto::from)
    }

    /// Permanently erases the entire local version history store for the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or deletion fails.
    pub fn purge_vault_history(&self) -> Result<PurgeHistoryResultDto, CoreBridgeError> {
        self.mutate_core(
            "purge_vault_history",
            stratomicon_core::CoreApi::purge_vault_history,
        )
        .map(PurgeHistoryResultDto::from)
    }

    /// Restores a captured local version history snapshot through `MutationCoordinator` with OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the snapshot is missing/corrupt,
    /// `expectedRevision` is invalid or stale, validation fails, or persistence fails.
    pub fn restore_document_version(
        &self,
        request_dto: RestoreDocumentVersionRequestDto,
    ) -> Result<RestoreDocumentVersionResultDto, CoreBridgeError> {
        let request = HistoryRestoreRequest::from(request_dto);
        self.mutate_core("restore_document_version", |api| {
            api.restore_document_version(&request)
        })
        .map(RestoreDocumentVersionResultDto::from)
    }
}
