// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Platform-agnostic [`OsThumbnailBackend`] trait seam for native OS thumbnailers.

use crate::error::CoreError;

use super::types::{OsThumbnailOutcome, OsThumbnailRequest};

/// Platform-native OS thumbnailer seam executed off the [`crate::CoreApi`] mutex.
///
/// Implementations dock directly onto operating system thumbnail mechanisms (Linux freedesktop
/// `.thumbnailer` descriptors and verified `$XDG_CACHE_HOME/thumbnails/` lookups, Windows Shell
/// `IShellItemImageFactory`, and Android's Kotlin `ThumbnailPlugin` bridge) without pulling extra
/// image-codec dependencies into the Rust binary.
pub trait OsThumbnailBackend: Send + Sync {
    /// Returns a stable lowercase identifier for this backend (used in cache keys and diagnostics).
    fn backend_name(&self) -> &'static str;

    /// Generates a PNG thumbnail for `request` at `request.output_path`, returning
    /// [`OsThumbnailOutcome::Unsupported`] when no OS thumbnailer claims the MIME type or a
    /// strict [`CoreError`] when the OS backend is missing, times out, or fails.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ThumbnailOsBackendUnavailable`], [`CoreError::ThumbnailOsBackendFailed`],
    /// or [`CoreError::ThumbnailTimeout`] without falling back silently.
    fn generate_thumbnail(
        &self,
        request: &OsThumbnailRequest,
    ) -> Result<OsThumbnailOutcome, CoreError>;

    /// Releases any idle background helper processes (called on `trim_memory` or app shutdown).
    fn shutdown(&self) {}
}
