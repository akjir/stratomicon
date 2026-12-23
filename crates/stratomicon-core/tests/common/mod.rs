// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared integration test helpers for `CoreApi` test suites.

use std::path::PathBuf;
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_core::{CoreApi, RuntimeMode};

static TEMP_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Returns a `CoreApi` instance preconfigured with bundled Core plugins.
///
/// # Panics
///
/// Panics if loading bundled Core plugins fails.
#[must_use]
pub fn core_with_app_plugins() -> CoreApi {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let configured = core.configure_core_plugins_dir(&repo_core_plugins_dir());
    assert!(
        configured.is_ok(),
        "bundled core plugins must load: {configured:?}"
    );
    core
}

/// Returns the repository path to bundled Core plugins.
#[must_use]
pub fn repo_core_plugins_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core")
}

/// Builds a unique temporary directory path for an isolated integration test vault.
#[must_use]
pub fn unique_temp_vault(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let sequence = TEMP_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "stratomicon-core-api-{label}-{}-{nanos}-{sequence}",
        process::id()
    ))
}
