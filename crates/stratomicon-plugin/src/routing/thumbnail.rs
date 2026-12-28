// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic plugin `thumbnail_provider` matching and precedence resolution.
//!
//! # Precedence Rule
//!
//! When multiple active plugins with executable WASM declare matching `thumbnail_provider` blocks
//! (by lowercase extension or MIME type), providers rank identically to `file_handler`:
//! 1. Highest numeric `priority` declared in `thumbnail_provider`.
//! 2. `PluginOrigin::Core` over `PluginOrigin::External` on equal priority.
//! 3. Lexicographically smallest `plugin_id` as the final deterministic tie-breaker.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

use crate::manifest::types::{PluginManifest, PluginOrigin, ThumbnailProviderSpec};

/// Deterministic match produced by `PluginRegistry::resolve_thumbnail_provider`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedThumbnailProvider {
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Optional canonical SHA-256 hex digest of the owning package.
    pub package_sha256: Option<String>,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: String,
    /// Winning `thumbnail_provider` manifest specification.
    pub provider: ThumbnailProviderSpec,
    /// Semantic version string of the owning plugin (included in thumbnail cache keys).
    pub version: String,
}

/// Borrowed matching `(provider, origin, plugin_id)` reference used during deterministic ranking.
#[derive(Clone, Copy)]
pub(crate) struct ThumbnailProviderMatchRef<'a> {
    /// Provenance of the owning plugin.
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: &'a str,
    /// Matched thumbnail provider specification.
    pub provider: &'a ThumbnailProviderSpec,
}

/// Builds a [`ResolvedThumbnailProvider`] from an already-selected plugin manifest and provider.
#[must_use]
pub(crate) fn build_resolved_thumbnail_provider(
    manifest: &PluginManifest,
    origin: PluginOrigin,
    package_sha256: Option<&str>,
    provider: &ThumbnailProviderSpec,
) -> ResolvedThumbnailProvider {
    ResolvedThumbnailProvider {
        origin,
        package_sha256: package_sha256.map(str::to_owned),
        plugin_id: manifest.id.clone(),
        provider: provider.clone(),
        version: manifest.version.clone(),
    }
}

/// Selects the highest-priority `thumbnail_provider` within `providers` matching `extension` or
/// `mime_type` (requiring `supports_system_files` when `is_system_file` is true).
#[must_use]
pub(crate) fn find_best_thumbnail_provider<'a>(
    providers: &'a [ThumbnailProviderSpec],
    extension: Option<&str>,
    mime_type: Option<&str>,
    is_system_file: bool,
) -> Option<&'a ThumbnailProviderSpec> {
    let mut best: Option<&'a ThumbnailProviderSpec> = None;
    for provider in providers {
        if is_system_file && !provider.supports_system_files {
            continue;
        }
        if !provider_matches(provider, extension, mime_type) {
            continue;
        }
        let should_replace = match best {
            None => true,
            Some(current) => provider.priority > current.priority,
        };
        if should_replace {
            best = Some(provider);
        }
    }
    best
}

/// Returns true when `candidate` outranks `current` under deterministic thumbnail provider precedence.
#[must_use]
pub(crate) fn is_higher_precedence(
    candidate: ThumbnailProviderMatchRef<'_>,
    current: ThumbnailProviderMatchRef<'_>,
) -> bool {
    compare_provider_precedence(candidate, current) == Ordering::Less
}

/// Orders two matching provider references: highest `priority`, then `Core` over `External`, then `plugin_id`.
fn compare_provider_precedence(
    left: ThumbnailProviderMatchRef<'_>,
    right: ThumbnailProviderMatchRef<'_>,
) -> Ordering {
    right
        .provider
        .priority
        .cmp(&left.provider.priority)
        .then_with(|| {
            let left_rank = u8::from(left.origin == PluginOrigin::Core);
            let right_rank = u8::from(right.origin == PluginOrigin::Core);
            right_rank.cmp(&left_rank)
        })
        .then_with(|| left.plugin_id.cmp(right.plugin_id))
}

/// Returns true when `provider` matches either normalized `extension` or `mime_type`.
fn provider_matches(
    provider: &ThumbnailProviderSpec,
    extension: Option<&str>,
    mime_type: Option<&str>,
) -> bool {
    let extension_matched = extension.is_some_and(|target_extension| {
        provider
            .extensions
            .iter()
            .any(|candidate| candidate == target_extension)
    });
    let mime_matched = mime_type.is_some_and(|target_mime| {
        provider
            .mime_types
            .iter()
            .any(|candidate| candidate == target_mime)
    });
    extension_matched || mime_matched
}

#[cfg(test)]
mod tests {
    use crate::error::PluginError;
    use crate::manifest::parse_plugin_manifest;
    use crate::registry::PluginRegistry;
    use crate::security::PluginTrustPolicy;

    use super::*;

    fn sample_thumbnail_manifest(
        id: &str,
        origin: &str,
        priority: u32,
        supports_system_files: bool,
    ) -> String {
        format!(
            r#"NOM 1.0.0

plugin 9tHuMb1234 2026-12-28T00:00:00Z {{
    plugin_spec 0.4.0
    id {id}
    name "Thumb {id}"
    version 0.1.0
    origin {origin}
    permissions wasm:execute

    wasm wasm-1 2026-12-28T00:00:00Z {{
        path "thumb.wasm"
        mode optional
        commands render_thumb
    }}

    thumbnail_provider tp-1 2026-12-28T00:00:00Z {{
        extensions ".cbz" ".epub"
        mime_types "application/epub+zip"
        priority {priority}
        supports_system_files {supports_system_files}
        wasm_command render_thumb
    }}
}}
"#
        )
    }

    #[test]
    fn manifest_validates_thumbnail_provider_requirements_and_rejects_nom_or_missing_wasm() {
        let valid = parse_plugin_manifest(&sample_thumbnail_manifest(
            "ext-comic",
            "external",
            150,
            true,
        ))
        .expect("valid thumbnail_provider manifest must parse");
        assert_eq!(valid.thumbnail_providers.len(), 1);
        assert_eq!(valid.thumbnail_providers[0].wasm_command, "render_thumb");
        assert!(valid.thumbnail_providers[0].supports_system_files);

        let missing_perm = r#"NOM 1.0.0
plugin 9tHuMb1235 2026-12-28T00:00:00Z {
    plugin_spec 0.4.0
    id bad-perm
    name "Bad"
    version 0.1.0
    origin external
    wasm wasm-1 2026-12-28T00:00:00Z {
        path "thumb.wasm"
        mode optional
        commands render_thumb
    }
    thumbnail_provider tp-1 2026-12-28T00:00:00Z {
        extensions ".cbz"
        wasm_command render_thumb
    }
}
"#;
        assert!(matches!(
            parse_plugin_manifest(missing_perm),
            Err(PluginError::PermissionDenied {
                permission: "wasm:execute"
            })
        ));

        let unknown_command = r#"NOM 1.0.0
plugin 9tHuMb1236 2026-12-28T00:00:00Z {
    plugin_spec 0.4.0
    id bad-cmd
    name "Bad"
    version 0.1.0
    origin external
    permissions wasm:execute
    wasm wasm-1 2026-12-28T00:00:00Z {
        path "thumb.wasm"
        mode optional
        commands inspect
    }
    thumbnail_provider tp-1 2026-12-28T00:00:00Z {
        extensions ".cbz"
        wasm_command render_thumb
    }
}
"#;
        assert!(matches!(
            parse_plugin_manifest(unknown_command),
            Err(PluginError::InvalidCommandName)
        ));
    }

    #[test]
    fn registry_resolves_thumbnail_providers_by_trust_policy_system_flag_and_precedence() {
        let mut policy = PluginTrustPolicy::new();
        policy.set_allow_external_plugins(true);
        let mut registry = PluginRegistry::new(policy);

        let ext_high = parse_plugin_manifest(&sample_thumbnail_manifest(
            "ext-high", "external", 200, false,
        ))
        .expect("parse ext-high");
        let core_mid =
            parse_plugin_manifest(&sample_thumbnail_manifest("core-mid", "core", 150, true))
                .expect("parse core-mid");

        registry
            .register_plugin(
                ext_high,
                PluginOrigin::External,
                None,
                Some(vec![0, 97, 115, 109]),
            )
            .expect("register ext-high");
        registry
            .register_plugin(
                core_mid,
                PluginOrigin::Core,
                None,
                Some(vec![0, 97, 115, 109]),
            )
            .expect("register core-mid");

        // Unapproved external WASM must not execute automatically; Core wins.
        let before_approval = registry
            .resolve_thumbnail_provider("book.cbz", None, false)
            .expect("core provider should resolve");
        assert_eq!(before_approval.plugin_id, "core-mid");

        // Once approved, higher-priority external wins for vault files, but Core still wins for
        // system files because ext-high sets supports_system_files = false.
        registry
            .set_external_wasm_approval("ext-high", true)
            .expect("approve ext-high WASM");
        let after_approval_vault = registry
            .resolve_thumbnail_provider("book.cbz", None, false)
            .expect("ext-high should win vault");
        assert_eq!(after_approval_vault.plugin_id, "ext-high");

        let after_approval_system = registry
            .resolve_thumbnail_provider("book.cbz", None, true)
            .expect("core-mid should win system files");
        assert_eq!(after_approval_system.plugin_id, "core-mid");

        // .nom files never route to plugin thumbnail providers.
        assert!(registry
            .resolve_thumbnail_provider("note.nom", None, false)
            .is_none());
    }
}
