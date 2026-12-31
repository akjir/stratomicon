// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Android Tauri v2 plugin bridge invoking `platforms/android/ScreenshotPlugin.kt` to capture
//! the live Stratomicon `WebView` viewport as lossless PNG bytes.

#![cfg(target_os = "android")]

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder as PluginBuilder, PluginHandle, TauriPlugin};
use tauri::{Manager, WebviewWindow, Wry};

use crate::error::IpcError;

/// Android Kotlin package name containing `ScreenshotPlugin.kt`.
const ANDROID_PLUGIN_PACKAGE: &str = "dev.stratomicon.app";

/// Android Kotlin class name implementing native WebView screenshot capture.
const ANDROID_PLUGIN_CLASS: &str = "ScreenshotPlugin";

/// Raw screenshot payload returned by `ScreenshotPlugin.captureWindowScreenshot` before validation.
pub(crate) struct RawAndroidScreenshot {
    pub(crate) height: Option<u32>,
    pub(crate) png_base64: String,
    pub(crate) scale_factor: Option<f64>,
    pub(crate) width: Option<u32>,
}

/// Empty request payload dispatched to `ScreenshotPlugin.captureWindowScreenshot`.
#[derive(Serialize)]
struct AndroidScreenshotRequest {}

/// JSON response returned by `ScreenshotPlugin.captureWindowScreenshot`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AndroidScreenshotResponse {
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    png_base64: Option<String>,
    #[serde(default)]
    scale_factor: Option<f64>,
    status: String,
    #[serde(default)]
    width: Option<u32>,
}

/// Managed Tauri state retaining the Android `ScreenshotPlugin` handle.
struct AndroidScreenshotPluginState {
    handle: Mutex<Option<PluginHandle<Wry>>>,
}

/// Captures the visible Android WebView through `ScreenshotPlugin.kt`.
///
/// # Errors
///
/// Returns [`IpcError::ScreenshotUnavailable`] when the Android plugin is not registered or
/// [`IpcError::ScreenshotCaptureFailed`] when native capture fails.
pub(crate) fn capture_android_window_screenshot_raw(
    window: &WebviewWindow,
) -> Result<RawAndroidScreenshot, IpcError> {
    let state = window.state::<AndroidScreenshotPluginState>();
    let handle_guard = state
        .handle
        .lock()
        .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    let handle = handle_guard
        .as_ref()
        .ok_or(IpcError::ScreenshotUnavailable)?;
    let response: AndroidScreenshotResponse = handle
        .run_mobile_plugin("captureWindowScreenshot", AndroidScreenshotRequest {})
        .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    if response.status != "ok" {
        return Err(IpcError::ScreenshotCaptureFailed);
    }
    let png_base64 = response
        .png_base64
        .ok_or(IpcError::ScreenshotCaptureFailed)?;
    Ok(RawAndroidScreenshot {
        height: response.height,
        png_base64,
        scale_factor: response.scale_factor,
        width: response.width,
    })
}

/// Initializes the Android Tauri screenshot plugin bridge and registers its handle in app state.
pub(crate) fn init_android_screenshot_plugin() -> TauriPlugin<Wry> {
    PluginBuilder::new("stratomicon-screenshot")
        .setup(|app, api| {
            let handle =
                api.register_android_plugin(ANDROID_PLUGIN_PACKAGE, ANDROID_PLUGIN_CLASS)?;
            app.manage(AndroidScreenshotPluginState {
                handle: Mutex::new(Some(handle)),
            });
            Ok(())
        })
        .build()
}
