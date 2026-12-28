// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Android Tauri v2 plugin bridge docking `stratomicon-core`'s [`OsThumbnailBackend`] onto
//! `platforms/android/ThumbnailPlugin.kt` (`ImageDecoder`, `PdfRenderer`, `MediaMetadataRetriever`).

#![cfg(target_os = "android")]

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use stratomicon_core::{CoreError, OsThumbnailBackend, OsThumbnailOutcome, OsThumbnailRequest};
use tauri::plugin::{Builder as PluginBuilder, PluginHandle, TauriPlugin};
use tauri::{Manager, Wry};

use crate::ipc::AppState;

/// Android Kotlin package name containing `ThumbnailPlugin.kt`.
const ANDROID_PLUGIN_PACKAGE: &str = "dev.stratomicon.app";

/// Android Kotlin class name implementing native thumbnail generation.
const ANDROID_PLUGIN_CLASS: &str = "ThumbnailPlugin";

/// JSON payload dispatched to `ThumbnailPlugin.generateThumbnail`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AndroidThumbnailRequest {
    max_edge_px: u32,
    mime_type: String,
    output_path: String,
    source_path: String,
}

/// JSON response returned by `ThumbnailPlugin.generateThumbnail`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AndroidThumbnailResponse {
    #[serde(default)]
    detail: Option<String>,
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    source_height: Option<u32>,
    #[serde(default)]
    source_width: Option<u32>,
    status: String,
}

/// Native Android [`OsThumbnailBackend`] backed by Tauri v2's Kotlin `PluginHandle`.
struct AndroidOsThumbnailBackend {
    handle: PluginHandle<Wry>,
}

impl AndroidOsThumbnailBackend {
    fn new(handle: PluginHandle<Wry>) -> Self {
        Self { handle }
    }
}

impl OsThumbnailBackend for AndroidOsThumbnailBackend {
    fn backend_name(&self) -> &'static str {
        "os:android:plugin"
    }

    fn generate_thumbnail(
        &self,
        request: &OsThumbnailRequest,
    ) -> Result<OsThumbnailOutcome, CoreError> {
        let payload = AndroidThumbnailRequest {
            max_edge_px: request.bucket.max_edge_px(),
            mime_type: request.mime_type.clone(),
            output_path: request.output_path.to_string_lossy().into_owned(),
            source_path: request.canonical_path.to_string_lossy().into_owned(),
        };
        let response: AndroidThumbnailResponse = self
            .handle
            .run_mobile_plugin("generateThumbnail", payload)
            .map_err(|error| CoreError::ThumbnailOsBackendFailed {
                detail: error.to_string(),
            })?;
        match response.status.as_str() {
            "ok" => Ok(OsThumbnailOutcome::Generated {
                provider_id: response
                    .provider_id
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or_else(|| "os:android:media".to_owned()),
                source_height: response.source_height,
                source_width: response.source_width,
            }),
            "unsupported" => Ok(OsThumbnailOutcome::Unsupported),
            _ => Err(CoreError::ThumbnailOsBackendFailed {
                detail: response
                    .detail
                    .unwrap_or_else(|| "Android thumbnail plugin reported failure".to_owned()),
            }),
        }
    }
}

/// Initializes the Android Tauri plugin bridge and installs [`AndroidOsThumbnailBackend`] into `AppState`.
pub(crate) fn init_android_thumbnail_plugin() -> TauriPlugin<Wry> {
    PluginBuilder::new("stratomicon-thumbnails")
        .setup(|app, api| {
            let handle =
                api.register_android_plugin(ANDROID_PLUGIN_PACKAGE, ANDROID_PLUGIN_CLASS)?;
            let state = app.state::<AppState>();
            if let Ok(core) = state.core().lock_core() {
                core.set_os_thumbnail_backend(Arc::new(AndroidOsThumbnailBackend::new(handle)));
            }
            Ok(())
        })
        .build()
}
