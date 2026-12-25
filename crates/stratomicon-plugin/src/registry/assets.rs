// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded ruleset, vault-seed, and inline-asset verification and reading helpers for registered plugins.

use std::collections::{BTreeMap, BTreeSet};

use crate::error::PluginError;
use crate::manifest::paths;
use crate::manifest::types::{
    PluginManifest, PluginOrigin, VaultSeedSpec, MAX_RULESET_FILE_BYTES, MAX_SEED_FILE_BYTES,
};
use crate::package::directory::PluginPackageSource;
use crate::registry::dispatch;
use crate::registry::types::{
    ActiveCoreVaultSeed, ActivePluginRuleset, RegisteredPlugin, ResolvedPluginAsset,
};
use crate::security::PluginTrustPolicy;
use crate::views::{
    parse_declarative_view, DeclarativeViewDiagnostic, DeclarativeViewSpec, MAX_VIEW_FILE_BYTES,
};

/// Reads all `STRAT-RULESET 0.5.0` `.nom` files declared by active [`PluginOrigin::Core`] plugins.
pub(crate) fn read_active_core_plugin_rulesets(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
) -> Result<Vec<ActivePluginRuleset>, PluginError> {
    read_active_plugin_rulesets_for_origin(plugins, policy, Some(PluginOrigin::Core))
}

/// Reads all starter vault seed `.nom` files declared by active [`PluginOrigin::Core`] plugins.
pub(crate) fn read_active_core_vault_seeds(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
) -> Result<Vec<ActiveCoreVaultSeed>, PluginError> {
    let mut collected = Vec::new();
    for entry in plugins.values() {
        if entry.origin != PluginOrigin::Core
            || !dispatch::is_entry_active(policy, entry)
            || entry.manifest.vault_seeds.is_empty()
        {
            continue;
        }
        collect_entry_vault_seeds(entry, &mut collected)?;
    }
    Ok(collected)
}

/// Reads all `STRAT-RULESET 0.5.0` `.nom` files declared by currently active plugins.
pub(crate) fn read_active_plugin_rulesets(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
) -> Result<Vec<ActivePluginRuleset>, PluginError> {
    read_active_plugin_rulesets_for_origin(plugins, policy, None)
}

/// Reads all declared ruleset files for one active [`RegisteredPlugin`] in sorted path order.
pub(crate) fn collect_entry_rulesets(
    entry: &RegisteredPlugin,
    output: &mut Vec<ActivePluginRuleset>,
) -> Result<(), PluginError> {
    let mut paths: Vec<&str> = entry
        .manifest
        .rulesets
        .iter()
        .map(|spec| spec.path.as_str())
        .collect();
    paths.sort_unstable();

    for path in paths {
        let raw_nom = read_entry_ruleset(entry, path)?;
        output.push(ActivePluginRuleset {
            origin: entry.origin,
            path: path.to_owned(),
            plugin_id: entry.manifest.id.clone(),
            raw_nom,
        });
    }
    Ok(())
}

/// Reads all declared starter vault seeds for one active Core [`RegisteredPlugin`] in sorted target order.
pub(crate) fn collect_entry_vault_seeds(
    entry: &RegisteredPlugin,
    output: &mut Vec<ActiveCoreVaultSeed>,
) -> Result<(), PluginError> {
    let mut seed_entries: Vec<&VaultSeedSpec> = entry.manifest.vault_seeds.iter().collect();
    seed_entries.sort_unstable_by(|left, right| left.target.cmp(&right.target));

    for seed in seed_entries {
        let raw_nom = read_entry_vault_seed(entry, &seed.source)?;
        output.push(ActiveCoreVaultSeed {
            plugin_id: entry.manifest.id.clone(),
            raw_nom,
            source: seed.source.clone(),
            target: seed.target.clone(),
        });
    }
    Ok(())
}

/// Reads a validated read-only plugin UI asset directly from an active plugin package.
pub(crate) fn read_plugin_asset(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    plugin_id: &str,
    raw_asset_path: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, PluginError> {
    let entry = dispatch::require_active_plugin(plugins, policy, plugin_id)?;
    let validated = paths::validate_runtime_asset_path_str(raw_asset_path)?;
    entry.package_source.read_file(validated, max_bytes)
}

/// Resolves a validated active plugin asset handle for off-lock `ETag` checks and reading.
pub(crate) fn resolve_plugin_asset(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    plugin_id: &str,
    raw_asset_path: &str,
) -> Result<ResolvedPluginAsset, PluginError> {
    let entry = dispatch::require_active_plugin(plugins, policy, plugin_id)?;
    let normalized = paths::validate_runtime_asset_path_str(raw_asset_path)?.to_owned();
    Ok(ResolvedPluginAsset {
        asset_path: normalized,
        origin: entry.origin,
        package_sha256: entry.package_sha256.clone(),
        package_source: entry.package_source.clone(),
    })
}

/// Attaches an in-memory `STRAT-RULESET 0.5.0` `.nom` source to an inline-registered plugin.
pub(crate) fn register_inline_ruleset(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    plugin_id: &str,
    path: &str,
    raw_nom: String,
) -> Result<(), PluginError> {
    let normalized = paths::validate_manifest_runtime_path(path)?;
    if raw_nom.len() > MAX_RULESET_FILE_BYTES {
        return Err(PluginError::RulesetFileTooLarge {
            length: raw_nom.len(),
            max_length: MAX_RULESET_FILE_BYTES,
        });
    }
    let entry = plugins
        .get_mut(plugin_id)
        .ok_or(PluginError::PluginNotFound)?;
    if !entry
        .manifest
        .rulesets
        .iter()
        .any(|spec| spec.path == normalized)
    {
        return Err(PluginError::RulesetFileNotFound { path: normalized });
    }
    entry.inline_rulesets.insert(normalized, raw_nom);
    Ok(())
}

/// Attaches an in-memory starter vault seed `.nom` source to an inline-registered Core plugin.
pub(crate) fn register_inline_vault_seed(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    plugin_id: &str,
    source: &str,
    raw_nom: String,
) -> Result<(), PluginError> {
    let normalized = paths::validate_manifest_runtime_path(source)?;
    if raw_nom.len() > MAX_SEED_FILE_BYTES {
        return Err(PluginError::SeedFileTooLarge {
            length: raw_nom.len(),
            max_length: MAX_SEED_FILE_BYTES,
        });
    }
    let entry = plugins
        .get_mut(plugin_id)
        .ok_or(PluginError::PluginNotFound)?;
    if entry.origin != PluginOrigin::Core {
        return Err(PluginError::OriginMismatch);
    }
    if !entry
        .manifest
        .vault_seeds
        .iter()
        .any(|spec| spec.source == normalized)
    {
        return Err(PluginError::SeedFileNotFound { path: normalized });
    }
    entry.inline_vault_seeds.insert(normalized, raw_nom);
    Ok(())
}

/// Attaches and validates an in-memory declarative `.nom` view definition for an inline plugin.
pub(crate) fn register_inline_view(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    plugin_id: &str,
    path: &str,
    raw_nom: &str,
) -> Result<DeclarativeViewSpec, PluginError> {
    let normalized = paths::validate_manifest_runtime_path(path)?;
    if raw_nom.len() > MAX_VIEW_FILE_BYTES {
        return Err(PluginError::ViewFileTooLarge {
            length: raw_nom.len(),
            max_length: MAX_VIEW_FILE_BYTES,
        });
    }
    let entry = plugins
        .get_mut(plugin_id)
        .ok_or(PluginError::PluginNotFound)?;
    if !entry
        .manifest
        .views
        .iter()
        .any(|spec| spec.path == normalized)
    {
        return Err(PluginError::ViewFileNotFound { path: normalized });
    }
    let parsed = parse_declarative_view(raw_nom)?;
    if entry
        .declarative_views
        .iter()
        .any(|existing| existing.id == parsed.id)
    {
        return Err(PluginError::ViewInvalidValue { line: 1 });
    }
    entry.declarative_views.push(parsed.clone());
    sort_declarative_views(&mut entry.declarative_views);
    Ok(parsed)
}

/// Verifies every declared `ruleset_file` exists, fits within size caps, and decodes as UTF-8.
pub(crate) fn verify_package_rulesets(
    manifest: &PluginManifest,
    package_source: &PluginPackageSource,
) -> Result<(), PluginError> {
    for ruleset in &manifest.rulesets {
        let _ = read_package_ruleset(package_source, &ruleset.path)?;
    }
    Ok(())
}

/// Verifies every declared `view_file` exists, fits within size caps, decodes as UTF-8, and parses
/// valid declarative views while recording non-crashing diagnostics for invalid view schemas.
pub(crate) fn verify_and_load_package_views(
    manifest: &PluginManifest,
    package_source: &PluginPackageSource,
) -> Result<(Vec<DeclarativeViewSpec>, Vec<DeclarativeViewDiagnostic>), PluginError> {
    let mut views = Vec::with_capacity(manifest.views.len());
    let mut diagnostics = Vec::new();
    let mut seen_ids = BTreeSet::new();
    let mut paths: Vec<&str> = manifest
        .views
        .iter()
        .map(|spec| spec.path.as_str())
        .collect();
    paths.sort_unstable();

    for path in paths {
        let raw_nom = read_package_view(package_source, path)?;
        match parse_declarative_view(&raw_nom) {
            Ok(parsed) => {
                if seen_ids.insert(parsed.id.clone()) {
                    views.push(parsed);
                } else {
                    diagnostics.push(DeclarativeViewDiagnostic {
                        code: "view_duplicate_id".to_owned(),
                        line: None,
                        message: format!(
                            "Declarative view ID `{}` is already declared in this plugin.",
                            parsed.id
                        ),
                        path: path.to_owned(),
                    });
                }
            }
            Err(error) => {
                diagnostics.push(DeclarativeViewDiagnostic {
                    code: error.code().to_owned(),
                    line: error.line(),
                    message: error.to_string(),
                    path: path.to_owned(),
                });
            }
        }
    }

    sort_declarative_views(&mut views);
    Ok((views, diagnostics))
}

/// Verifies every declared `vault_seed` exists, fits within size caps, and decodes as UTF-8.
pub(crate) fn verify_package_vault_seeds(
    manifest: &PluginManifest,
    package_source: &PluginPackageSource,
) -> Result<(), PluginError> {
    for seed in &manifest.vault_seeds {
        let _ = read_package_vault_seed(package_source, &seed.source)?;
    }
    Ok(())
}

/// Reads active plugin rulesets filtered optionally by [`PluginOrigin`] in deterministic order.
fn read_active_plugin_rulesets_for_origin(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    origin_filter: Option<PluginOrigin>,
) -> Result<Vec<ActivePluginRuleset>, PluginError> {
    let mut collected = Vec::new();
    for entry in plugins.values() {
        if origin_filter.is_some_and(|origin| entry.origin != origin)
            || !dispatch::is_entry_active(policy, entry)
            || entry.manifest.rulesets.is_empty()
        {
            continue;
        }
        collect_entry_rulesets(entry, &mut collected)?;
    }
    Ok(collected)
}

/// Reads one declared ruleset UTF-8 source from an inline cache or backing package.
fn read_entry_ruleset(entry: &RegisteredPlugin, path: &str) -> Result<String, PluginError> {
    if let Some(inline) = entry.inline_rulesets.get(path) {
        return Ok(inline.clone());
    }
    read_package_ruleset(&entry.package_source, path)
}

/// Reads one declared vault seed UTF-8 source from an inline cache or backing package.
fn read_entry_vault_seed(entry: &RegisteredPlugin, source: &str) -> Result<String, PluginError> {
    if let Some(inline) = entry.inline_vault_seeds.get(source) {
        return Ok(inline.clone());
    }
    read_package_vault_seed(&entry.package_source, source)
}

/// Reads and UTF-8-validates one declared ruleset file from `package_source` within `MAX_RULESET_FILE_BYTES`.
fn read_package_ruleset(
    package_source: &PluginPackageSource,
    path: &str,
) -> Result<String, PluginError> {
    let bytes = package_source
        .read_file(path, MAX_RULESET_FILE_BYTES)
        .map_err(|error| match error {
            PluginError::AssetNotFound => PluginError::RulesetFileNotFound {
                path: path.to_owned(),
            },
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::RulesetFileTooLarge { length, max_length }
            }
            other => other,
        })?;
    String::from_utf8(bytes).map_err(|_| PluginError::RulesetInvalidUtf8 {
        path: path.to_owned(),
    })
}

/// Reads and UTF-8-validates one declared vault seed file from `package_source` within `MAX_SEED_FILE_BYTES`.
fn read_package_vault_seed(
    package_source: &PluginPackageSource,
    path: &str,
) -> Result<String, PluginError> {
    let bytes = package_source
        .read_file(path, MAX_SEED_FILE_BYTES)
        .map_err(|error| match error {
            PluginError::AssetNotFound => PluginError::SeedFileNotFound {
                path: path.to_owned(),
            },
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::SeedFileTooLarge { length, max_length }
            }
            other => other,
        })?;
    String::from_utf8(bytes).map_err(|_| PluginError::SeedInvalidUtf8 {
        path: path.to_owned(),
    })
}

/// Reads and UTF-8-validates one declared view file from `package_source` within `MAX_VIEW_FILE_BYTES`.
fn read_package_view(
    package_source: &PluginPackageSource,
    path: &str,
) -> Result<String, PluginError> {
    let bytes = package_source
        .read_file(path, MAX_VIEW_FILE_BYTES)
        .map_err(|error| match error {
            PluginError::AssetNotFound => PluginError::ViewFileNotFound {
                path: path.to_owned(),
            },
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::ViewFileTooLarge { length, max_length }
            }
            other => other,
        })?;
    String::from_utf8(bytes).map_err(|_| PluginError::ViewInvalidUtf8 {
        path: path.to_owned(),
    })
}

/// Sorts declarative views deterministically by ascending `(order, id)`.
fn sort_declarative_views(views: &mut [DeclarativeViewSpec]) {
    views.sort_unstable_by(|left, right| {
        left.order
            .cmp(&right.order)
            .then_with(|| left.id.cmp(&right.id))
    });
}
