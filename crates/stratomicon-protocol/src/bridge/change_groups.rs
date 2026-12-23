// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded change group lifecycle, progress inspection, and cooperative cancellation on [`CoreBridge`].

use stratomicon_core::BeginChangeGroupRequest;

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::change_groups::{BeginChangeGroupRequestDto, ChangeGroupSummaryDto};

impl CoreBridge {
    /// Starts a new bounded change group bound to the active open vault epoch.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, metadata is invalid, or group capacity is full.
    pub fn begin_change_group(
        &self,
        request_dto: BeginChangeGroupRequestDto,
    ) -> Result<ChangeGroupSummaryDto, CoreBridgeError> {
        let request = BeginChangeGroupRequest::from(request_dto);
        self.mutate_core("begin_change_group", |api| api.begin_change_group(&request))
            .map(ChangeGroupSummaryDto::from)
    }

    /// Cancels an active change group cooperatively so subsequent mutations are rejected before Stage 3.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the group does not exist, already finished, or reason is invalid.
    pub fn cancel_change_group(
        &self,
        change_group_id: &str,
        reason: Option<&str>,
    ) -> Result<ChangeGroupSummaryDto, CoreBridgeError> {
        self.mutate_core("cancel_change_group", |api| {
            api.cancel_change_group(change_group_id, reason)
        })
        .map(ChangeGroupSummaryDto::from)
    }

    /// Finishes an active change group and records its consolidated audit entry in `LogStore`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the group does not exist or was cancelled.
    pub fn finish_change_group(
        &self,
        change_group_id: &str,
    ) -> Result<ChangeGroupSummaryDto, CoreBridgeError> {
        self.mutate_core("finish_change_group", |api| {
            api.finish_change_group(change_group_id)
        })
        .map(ChangeGroupSummaryDto::from)
    }

    /// Returns the structured progress summary, before/after revision log, and failure details
    /// of a tracked change group.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the group does not exist or locking fails.
    pub fn get_change_group(
        &self,
        change_group_id: &str,
    ) -> Result<ChangeGroupSummaryDto, CoreBridgeError> {
        self.read_core("get_change_group", |api| {
            api.get_change_group(change_group_id)
        })
        .map(ChangeGroupSummaryDto::from)
    }
}
