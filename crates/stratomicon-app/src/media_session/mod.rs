// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Cross-platform OS media session coordinator.
//!
//! On Linux desktops, [`OsMediaSessionService`] bridges active playback metadata and external
//! media control actions to the session D-Bus via `media_session::linux` (MPRIS2). On Windows
//! (`WebView2` SMTC) and Android (`WebView` `MediaSession`), the frontend synchronizes
//! `navigator.mediaSession` directly while this service acts as a bounded no-op so IPC contracts
//! stay uniform across every target.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(any(target_os = "linux", test))]
mod state;

#[cfg(target_os = "linux")]
use std::time::Instant;

use stratomicon_protocol::CoreBridge;
use tauri::AppHandle;

use crate::dto::OsMediaSessionUpdateDto;

#[cfg(target_os = "linux")]
use self::linux::LinuxMprisService;
#[cfg(target_os = "linux")]
use self::state::sanitize_media_session_update;

/// Thread-safe native OS media session coordinator stored inside [`crate::ipc::AppState`].
pub(crate) struct OsMediaSessionService {
    #[cfg(target_os = "linux")]
    linux_mpris: LinuxMprisService,
}

impl OsMediaSessionService {
    /// Creates an idle OS media session coordinator without acquiring D-Bus names until playback starts.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(target_os = "linux")]
            linux_mpris: LinuxMprisService::new(),
        }
    }

    /// Clears the active OS media session and releases any active desktop bus registration.
    pub(crate) fn clear(&self) {
        #[cfg(target_os = "linux")]
        self.linux_mpris.clear();
        #[cfg(not(target_os = "linux"))]
        let _ = self;
    }

    /// Tears down background OS media session resources cleanly during application exit.
    pub(crate) fn shutdown(&self) {
        #[cfg(target_os = "linux")]
        self.linux_mpris.shutdown();
        #[cfg(not(target_os = "linux"))]
        let _ = self;
    }

    /// Sanitizes `dto` and synchronizes it with the active native OS media session provider.
    #[cfg(target_os = "linux")]
    pub(crate) fn update(
        &self,
        app_handle: AppHandle,
        bridge: &CoreBridge,
        dto: &OsMediaSessionUpdateDto,
    ) {
        let sanitized = sanitize_media_session_update(dto, Instant::now());
        self.linux_mpris.update(app_handle, bridge, sanitized);
    }

    /// No-op on non-Linux targets where the frontend synchronizes `navigator.mediaSession` directly.
    #[cfg(not(target_os = "linux"))]
    pub(crate) fn update(
        &self,
        app_handle: AppHandle,
        bridge: &CoreBridge,
        dto: &OsMediaSessionUpdateDto,
    ) {
        let _ = (self, app_handle, bridge, dto);
    }
}
