// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri v2 IPC command handlers grouped by domain responsibility.

pub(crate) mod config_logs;
pub(crate) mod entities;
pub(crate) mod files;
pub(crate) mod platform_window;
pub(crate) mod plugins;
pub(crate) mod system_fs;
pub(crate) mod vault;

use std::env;

/// Environment variable name enabling verbose stderr diagnostics.
const LOG_LEVEL_ENV_VAR: &str = "STRATOMICON_LOG";

/// Returns true when the raw log-level string selects debug diagnostics.
pub(crate) fn is_debug_log_value(raw_value: Option<&str>) -> bool {
    raw_value.is_some_and(|value| value.trim().eq_ignore_ascii_case("debug"))
}

/// Emits a structured stderr debug log line when `STRATOMICON_LOG=debug` is set.
pub(crate) fn log_debug(subsystem: &str, message: &str) {
    let env_value = env::var(LOG_LEVEL_ENV_VAR).ok();
    if is_debug_log_value(env_value.as_deref()) {
        eprintln!("[debug][{subsystem}] {message}");
    }
}
