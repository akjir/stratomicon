// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Device-local custom radial context menu operations on [`CoreBridge`].

use stratomicon_core::{ContextMenusConfig, CoreApi};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::context_menus::{ContextMenusConfigDto, ContextMenusSnapshotDto};

impl CoreBridge {
    /// Returns the active device-local custom radial context menus snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] when the internal state lock is poisoned.
    pub fn get_context_menus(&self) -> Result<ContextMenusSnapshotDto, CoreBridgeError> {
        self.read_core("get_context_menus", |core| Ok(core.get_context_menus()))
            .map(ContextMenusSnapshotDto::from)
    }

    /// Resets device-local custom radial context menus back to built-in defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails or disk cleanup fails.
    pub fn reset_context_menus(&self) -> Result<ContextMenusSnapshotDto, CoreBridgeError> {
        self.mutate_core("reset_context_menus", CoreApi::reset_context_menus)
            .map(ContextMenusSnapshotDto::from)
    }

    /// Validates and atomically persists custom radial context menus to `context_menus.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking, validation, bounds, or atomic persistence fail.
    pub fn save_context_menus(
        &self,
        config: ContextMenusConfigDto,
    ) -> Result<ContextMenusSnapshotDto, CoreBridgeError> {
        let domain_config = ContextMenusConfig::from(config);
        self.mutate_core("save_context_menus", |api| {
            api.save_context_menus(domain_config)
        })
        .map(ContextMenusSnapshotDto::from)
    }
}
