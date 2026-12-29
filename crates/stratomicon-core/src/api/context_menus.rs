// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade exposing device-local custom radial context menu persistence
//! (`context_menus.json`).

use crate::api::CoreApi;
use crate::config::ConfigScope;
use crate::context_menus::{ContextMenusConfig, ContextMenusSnapshot};
use crate::error::CoreError;
use crate::events::CoreEvent;

impl CoreApi {
    /// Returns the active device-local custom radial context menus snapshot (`config: None` when
    /// using the built-in default radial layout).
    #[must_use]
    pub fn get_context_menus(&self) -> ContextMenusSnapshot {
        self.context_menus.snapshot()
    }

    /// Resets device-local custom radial context menus back to built-in defaults, removing
    /// `context_menus.json` if present and emitting a `ConfigChanged` notification.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when disk cleanup fails or target path is unsafe.
    pub fn reset_context_menus(&mut self) -> Result<ContextMenusSnapshot, CoreError> {
        let snapshot = self.context_menus.reset()?;
        if let Ok(scope) = ConfigScope::module("app") {
            self.emit_event(CoreEvent::ConfigChanged {
                keys: vec!["context_menus".to_owned()],
                scope,
            });
        }
        Ok(snapshot)
    }

    /// Validates and atomically persists device-local custom radial context menus to
    /// `context_menus.json`, emitting a `ConfigChanged` notification on success.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ContextMenusInvalidPayload`], [`CoreError::ContextMenusTooLarge`],
    /// or [`CoreError::Io`] on validation or persistence failure.
    pub fn save_context_menus(
        &mut self,
        config: ContextMenusConfig,
    ) -> Result<ContextMenusSnapshot, CoreError> {
        let now = self.clock.now_utc();
        let snapshot = self.context_menus.save(config, now)?;
        if let Ok(scope) = ConfigScope::module("app") {
            self.emit_event(CoreEvent::ConfigChanged {
                keys: vec!["context_menus".to_owned()],
                scope,
            });
        }
        Ok(snapshot)
    }
}
