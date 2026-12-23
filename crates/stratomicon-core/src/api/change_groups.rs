// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for bounded change group lifecycle, progress inspection,
//! dry-run preview coordination, and cooperative cancellation.
//!
//! # Guarantee Boundary
//!
//! Change groups explicitly do **not** provide cross-file ACID transactions. Individual mutations
//! already committed to disk before [`CoreApi::cancel_change_group`] or partial failure stay on
//! disk; before/after content revisions recorded in [`ChangeGroupSummary`] establish the audit
//! trail for future local version history recovery.

use crate::api::CoreApi;
use crate::change_group::{BeginChangeGroupRequest, ChangeGroupSummary};
use crate::error::CoreError;
use crate::services::EventLogSink;

impl CoreApi {
    /// Starts a new bounded change group bound to the currently open vault epoch.
    ///
    /// When `request.dry_run` is `true`, every mutation executed with the returned
    /// `change_group_id` runs Stage 1 (validation) and Stage 2 (OCC revision check) only,
    /// guaranteeing zero disk, index, or entity-event side effects.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open,
    /// [`CoreError::ChangeGroupInvalidInput`] on invalid metadata, or
    /// [`CoreError::ChangeGroupLimitExceeded`] when the active group limit is reached.
    pub fn begin_change_group(
        &mut self,
        request: &BeginChangeGroupRequest,
    ) -> Result<ChangeGroupSummary, CoreError> {
        let _ = self.vault_session.open_vault_ref()?;
        let vault_epoch = self.vault_session.vault_epoch();
        let source = self.active_source;
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            source,
        );
        self.change_groups
            .begin(request, vault_epoch, source, &mut sink)
    }

    /// Cancels an active change group cooperatively so subsequent mutations carrying
    /// `change_group_id` are rejected before Stage 3 with [`CoreError::ChangeGroupCancelled`].
    ///
    /// Individual mutations already committed before cancellation remain on disk (change groups
    /// do not perform multi-file ACID rollbacks).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ChangeGroupNotFound`], [`CoreError::ChangeGroupAlreadyFinished`],
    /// or [`CoreError::ChangeGroupInvalidInput`].
    pub fn cancel_change_group(
        &mut self,
        change_group_id: &str,
        reason: Option<&str>,
    ) -> Result<ChangeGroupSummary, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let source = self.active_source;
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            source,
        );
        self.change_groups
            .cancel(change_group_id, reason, source, &mut sink)
    }

    /// Finishes an active change group (`Completed` when zero steps failed, else
    /// `PartiallyFailed`) and writes a consolidated audit log entry to `LogStore`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ChangeGroupNotFound`] or [`CoreError::ChangeGroupCancelled`].
    pub fn finish_change_group(
        &mut self,
        change_group_id: &str,
    ) -> Result<ChangeGroupSummary, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let source = self.active_source;
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            source,
        );
        self.change_groups
            .finish(change_group_id, source, &mut sink)
    }

    /// Returns the structured progress summary, before/after revision log, and failure details
    /// of a tracked change group.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ChangeGroupNotFound`] when the group does not exist.
    pub fn get_change_group(&self, change_group_id: &str) -> Result<ChangeGroupSummary, CoreError> {
        self.change_groups.get(change_group_id)
    }
}
