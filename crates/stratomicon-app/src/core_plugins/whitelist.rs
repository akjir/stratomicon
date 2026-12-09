// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Immutable compile-time Core plugin whitelist pairing authorized first-party plugin IDs
//! with their canonical SHA-256 package digests computed during `stratomicon-app` compilation.

use stratomicon_core::{CorePluginWhitelist, PluginError};

include!(concat!(env!("OUT_DIR"), "/core_plugin_whitelist.rs"));

/// Builds the verified [`CorePluginWhitelist`] enforced by `stratomicon-app` when loading Core plugins.
///
/// # Errors
///
/// Returns [`PluginError`] if any compiled whitelist entry fails identifier or SHA-256 validation.
pub fn build_core_plugin_whitelist() -> Result<CorePluginWhitelist, PluginError> {
    CorePluginWhitelist::from_static_pairs(CORE_PLUGIN_WHITELIST_ENTRIES)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use stratomicon_plugin::compute_directory_package_sha256;

    use super::*;

    #[test]
    fn compiled_core_plugin_whitelist_matches_live_workspace_core_plugins() {
        let whitelist = build_core_plugin_whitelist().expect("compiled whitelist must be valid");
        assert_eq!(whitelist.len(), CORE_PLUGIN_IDS.len());

        let core_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        for &plugin_id in CORE_PLUGIN_IDS {
            let live_hash = compute_directory_package_sha256(&core_dir.join(plugin_id))
                .expect("live core plugin directory must hash");
            assert!(
                whitelist.verify(plugin_id, &live_hash).is_ok(),
                "compiled whitelist hash must match runtime hash for `{plugin_id}`"
            );
        }

        assert!(matches!(
            whitelist.verify("rogue-core", &"0".repeat(64)),
            Err(PluginError::CorePluginNotWhitelisted)
        ));
        assert!(matches!(
            whitelist.verify("app-log", &"0".repeat(64)),
            Err(PluginError::CorePluginHashMismatch)
        ));
    }
}
