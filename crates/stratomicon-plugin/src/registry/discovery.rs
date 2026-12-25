// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin directory and `.nomp` archive discovery, `SemVer` 2.0.0 winner selection,
//! exclusion filtering, whitelist verification, and registration staging.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{Error as IoError, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error::PluginError;
use crate::manifest::parser;
use crate::manifest::types::{
    PluginManifest, PluginOrigin, MAX_MANIFEST_BYTES, PLUGIN_MANIFEST_FILE_NAME,
};
use crate::package::archive::{self, NompArchive};
use crate::package::directory::{PluginPackageFormat, PluginPackageSource};
use crate::package::whitelist::{self, CorePluginLoadReport, CorePluginWhitelist};
use crate::registry::assets;
use crate::registry::types::{
    DiscoveredPlugin, ExternalPluginLoadReport, RegisteredPlugin, SkippedPluginCandidate,
    StagedExternalPlugins, MAX_DISCOVERED_PACKAGES, MAX_REGISTERED_PLUGINS,
};

/// Exclusion sentinel matching every mandatory (`origin core`, `required true`) Core plugin
/// without coupling bare App Shell skeleton mode to plugin ID string prefixes.
pub const EXCLUDE_REQUIRED_CORE_PLUGINS: &str = "@required";

/// Scans `directory` for Core plugin packages and loads only candidates verified against `whitelist`.
pub(crate) fn load_core_plugins_dir_verified(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &mut BTreeSet<String>,
    directory: &Path,
    whitelist: &CorePluginWhitelist,
    excluded_ids: &[&str],
) -> Result<CorePluginLoadReport, PluginError> {
    if !directory.exists() {
        return Ok(CorePluginLoadReport::default());
    }

    let winners = discover_winning_packages(
        plugins,
        Some(excluded_core_ids),
        directory,
        PluginOrigin::Core,
        excluded_ids,
        None,
        false,
    )?;
    let mut report = CorePluginLoadReport::default();
    let mut verified = Vec::with_capacity(winners.len());

    for winner in winners {
        match whitelist::verify_core_candidate(&winner.manifest.id, whitelist, || {
            winner.package_source.compute_sha256_hex()
        }) {
            Ok(digest) if winner.manifest.origin == PluginOrigin::Core => {
                verified.push((winner, digest));
            }
            Ok(_) => report.rejected.push(whitelist::rejected_core_plugin(
                &winner.manifest.id,
                &PluginError::OriginMismatch,
            )),
            Err(rejection) => report.rejected.push(rejection),
        }
    }

    if plugins.len().saturating_add(verified.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    for (winner, digest) in verified {
        let plugin_id = winner.manifest.id.clone();
        report.loaded_ids.push(plugin_id.clone());
        plugins.insert(
            plugin_id,
            RegisteredPlugin::new(
                winner.manifest,
                PluginOrigin::Core,
                winner.package_source,
                Some(digest),
                None,
                winner.declarative_views,
                winner.declarative_view_diagnostics,
            ),
        );
    }
    report.loaded_ids.sort_unstable();
    Ok(report)
}

/// Scans `directory` for external plugins while isolating per-candidate discovery errors so one
/// malformed `plugin.nom`, corrupt `.nomp`, hijacked Core ID, or ambiguous version tie logs a
/// diagnostic and is skipped instead of aborting vault open.
pub(crate) fn load_external_plugins_dir_resilient(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    directory: &Path,
) -> Result<ExternalPluginLoadReport, PluginError> {
    if !directory.exists() {
        return Ok(ExternalPluginLoadReport::default());
    }

    let child_paths = collect_sorted_child_paths(directory)?;
    let mut grouped: BTreeMap<String, Vec<DiscoveredPlugin>> = BTreeMap::new();
    let mut skipped: Vec<SkippedPluginCandidate> = Vec::new();

    for path in child_paths {
        let candidate_name = path.file_name().map_or_else(
            || "<unknown>".to_owned(),
            |name| name.to_string_lossy().into_owned(),
        );
        match discover_plugin_candidate(&path, PluginOrigin::External, &[], None, true) {
            Ok(Some(candidate)) => {
                if plugins.contains_key(&candidate.manifest.id) {
                    skipped.push(SkippedPluginCandidate {
                        candidate_name,
                        reason: PluginError::DuplicatePluginId.to_string(),
                    });
                    continue;
                }
                grouped
                    .entry(candidate.manifest.id.clone())
                    .or_default()
                    .push(candidate);
            }
            Ok(None) => {}
            Err(error) => {
                skipped.push(SkippedPluginCandidate {
                    candidate_name,
                    reason: error.to_string(),
                });
            }
        }
    }

    let mut loaded_count = 0;
    for (plugin_id, candidates) in grouped {
        let winner = match select_winning_package(candidates) {
            Ok(selected) => selected,
            Err(error) => {
                skipped.push(SkippedPluginCandidate {
                    candidate_name: plugin_id,
                    reason: error.to_string(),
                });
                continue;
            }
        };
        if plugins.len() >= MAX_REGISTERED_PLUGINS {
            skipped.push(SkippedPluginCandidate {
                candidate_name: plugin_id,
                reason: PluginError::RegistryLimitExceeded {
                    max_plugins: MAX_REGISTERED_PLUGINS,
                }
                .to_string(),
            });
            continue;
        }
        let package_sha256 = match winner.package_source.compute_sha256_hex() {
            Ok(digest) => digest,
            Err(error) => {
                skipped.push(SkippedPluginCandidate {
                    candidate_name: plugin_id,
                    reason: error.to_string(),
                });
                continue;
            }
        };
        plugins.insert(
            plugin_id,
            RegisteredPlugin::new(
                winner.manifest,
                PluginOrigin::External,
                winner.package_source,
                package_sha256,
                None,
                winner.declarative_views,
                winner.declarative_view_diagnostics,
            ),
        );
        loaded_count += 1;
    }

    Ok(ExternalPluginLoadReport {
        loaded_count,
        skipped,
    })
}

/// Scans direct child folders and `.nomp` archives in `directory`, resolves versions, and inserts winners.
pub(crate) fn load_plugins_from_dir(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: Option<&mut BTreeSet<String>>,
    directory: &Path,
    origin: PluginOrigin,
    excluded_ids: &[&str],
) -> Result<usize, PluginError> {
    if !directory.exists() {
        return Ok(0);
    }

    let winners = discover_winning_packages(
        plugins,
        excluded_core_ids,
        directory,
        origin,
        excluded_ids,
        None,
        true,
    )?;
    if plugins.len().saturating_add(winners.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    let loaded_count = winners.len();
    for winner in winners {
        let package_sha256 = winner.package_source.compute_sha256_hex()?;
        let plugin_id = winner.manifest.id.clone();
        plugins.insert(
            plugin_id,
            RegisteredPlugin::new(
                winner.manifest,
                origin,
                winner.package_source,
                package_sha256,
                None,
                winner.declarative_views,
                winner.declarative_view_diagnostics,
            ),
        );
    }
    Ok(loaded_count)
}

/// Scans `directory` and stages validated external plugins without mutating `plugins`.
pub(crate) fn prepare_external_plugins_reload(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    directory: &Path,
) -> Result<StagedExternalPlugins, PluginError> {
    if !directory.exists() {
        return Ok(StagedExternalPlugins {
            entries: Vec::new(),
        });
    }

    let winners = discover_winning_packages(
        plugins,
        None,
        directory,
        PluginOrigin::External,
        &[],
        Some(PluginOrigin::External),
        true,
    )?;
    let retained_count = plugins
        .values()
        .filter(|plugin| plugin.origin != PluginOrigin::External)
        .count();
    if retained_count.saturating_add(winners.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    let mut entries = Vec::with_capacity(winners.len());
    for winner in winners {
        let package_sha256 = winner.package_source.compute_sha256_hex()?;
        entries.push(RegisteredPlugin::new(
            winner.manifest,
            PluginOrigin::External,
            winner.package_source,
            package_sha256,
            None,
            winner.declarative_views,
            winner.declarative_view_diagnostics,
        ));
    }
    Ok(StagedExternalPlugins { entries })
}

/// Registers a parsed [`PluginManifest`] with an optional root directory and optional in-memory WASM bytes.
pub(crate) fn register_plugin(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    manifest: PluginManifest,
    origin: PluginOrigin,
    root_directory: Option<PathBuf>,
    inline_wasm_bytes: Option<Vec<u8>>,
) -> Result<(), PluginError> {
    manifest.validate()?;
    if manifest.origin != origin
        || (origin == PluginOrigin::External && manifest.uses_core_only_features())
    {
        return Err(PluginError::OriginMismatch);
    }
    if plugins.contains_key(&manifest.id) {
        return Err(PluginError::DuplicatePluginId);
    }
    if plugins.len() >= MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    let (package_source, declarative_views, declarative_view_diagnostics) = match root_directory {
        Some(path) => {
            let source = PluginPackageSource::Directory(fs::canonicalize(path)?);
            assets::verify_package_rulesets(&manifest, &source)?;
            assets::verify_package_vault_seeds(&manifest, &source)?;
            let (views, diagnostics) = assets::verify_and_load_package_views(&manifest, &source)?;
            (source, views, diagnostics)
        }
        None => (PluginPackageSource::Inline, Vec::new(), Vec::new()),
    };
    let package_sha256 = package_source.compute_sha256_hex()?;
    let plugin_id = manifest.id.clone();
    plugins.insert(
        plugin_id,
        RegisteredPlugin::new(
            manifest,
            origin,
            package_source,
            package_sha256,
            inline_wasm_bytes,
            declarative_views,
            declarative_view_diagnostics,
        ),
    );
    Ok(())
}

/// Collects direct non-symlink child paths of `directory` in sorted order enforcing [`MAX_DISCOVERED_PACKAGES`].
fn collect_sorted_child_paths(directory: &Path) -> Result<Vec<PathBuf>, PluginError> {
    let mut children = Vec::new();
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || (!file_type.is_dir() && !file_type.is_file()) {
            continue;
        }
        if children.len() >= MAX_DISCOVERED_PACKAGES {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }
        children.push(entry.path());
    }
    children.sort_unstable();
    Ok(children)
}

/// Compares two candidates for the same `plugin_id` by `SemVer` version, then Directory > Archive.
fn compare_package_precedence(left: &DiscoveredPlugin, right: &DiscoveredPlugin) -> Ordering {
    let version_order = left.version.cmp(&right.version);
    if version_order != Ordering::Equal {
        return version_order;
    }
    let left_is_directory = left.package_source.format() == PluginPackageFormat::Directory;
    let right_is_directory = right.package_source.format() == PluginPackageFormat::Directory;
    left_is_directory.cmp(&right_is_directory)
}

/// Inspects one direct child path and loads a plugin candidate when it is a folder or `.nomp` archive.
fn discover_plugin_candidate(
    candidate_path: &Path,
    origin: PluginOrigin,
    excluded_ids: &[&str],
    excluded_core_ids: Option<&mut BTreeSet<String>>,
    strict_origin_match: bool,
) -> Result<Option<DiscoveredPlugin>, PluginError> {
    let link_metadata = fs::symlink_metadata(candidate_path)?;
    if link_metadata.file_type().is_symlink() {
        return Ok(None);
    }

    if link_metadata.is_dir() {
        return load_directory_candidate(
            candidate_path,
            origin,
            excluded_ids,
            excluded_core_ids,
            strict_origin_match,
        );
    }

    if link_metadata.is_file() {
        let Some(file_name) = candidate_path.file_name().and_then(|name| name.to_str()) else {
            return Ok(None);
        };
        if archive::has_nomp_extension(file_name) {
            return load_archive_candidate(
                candidate_path,
                origin,
                excluded_ids,
                excluded_core_ids,
                strict_origin_match,
            );
        }
    }

    Ok(None)
}

/// Scans `directory`, resolves winning candidates per plugin ID, and rejects existing duplicates
/// (optionally ignoring existing entries with `replacing_origin` during atomic reload staging).
fn discover_winning_packages(
    existing_plugins: &BTreeMap<String, RegisteredPlugin>,
    mut excluded_core_ids: Option<&mut BTreeSet<String>>,
    directory: &Path,
    origin: PluginOrigin,
    excluded_ids: &[&str],
    replacing_origin: Option<PluginOrigin>,
    strict_origin_match: bool,
) -> Result<Vec<DiscoveredPlugin>, PluginError> {
    let child_paths = collect_sorted_child_paths(directory)?;
    let mut grouped: BTreeMap<String, Vec<DiscoveredPlugin>> = BTreeMap::new();
    for path in child_paths {
        let Some(candidate) = discover_plugin_candidate(
            &path,
            origin,
            excluded_ids,
            excluded_core_ids.as_deref_mut(),
            strict_origin_match,
        )?
        else {
            continue;
        };
        if existing_plugins
            .get(&candidate.manifest.id)
            .is_some_and(|existing| Some(existing.origin) != replacing_origin)
        {
            return Err(PluginError::DuplicatePluginId);
        }
        grouped
            .entry(candidate.manifest.id.clone())
            .or_default()
            .push(candidate);
    }

    let mut winners = Vec::with_capacity(grouped.len());
    for (_, candidates) in grouped {
        winners.push(select_winning_package(candidates)?);
    }
    Ok(winners)
}

/// Returns true when `manifest` matches [`EXCLUDE_REQUIRED_CORE_PLUGINS`], an exact ID, or a trailing-`*` prefix pattern.
fn is_excluded_manifest(manifest: &PluginManifest, excluded_ids: &[&str]) -> bool {
    excluded_ids.iter().any(|pattern| {
        if *pattern == EXCLUDE_REQUIRED_CORE_PLUGINS {
            manifest.origin == PluginOrigin::Core && manifest.required
        } else if let Some(prefix) = pattern.strip_suffix('*') {
            !prefix.is_empty() && manifest.id.starts_with(prefix)
        } else {
            *pattern == manifest.id
        }
    })
}

/// Opens a `.nomp` archive, validates its root `plugin.nom`, and builds a [`DiscoveredPlugin`].
fn load_archive_candidate(
    archive_path: &Path,
    origin: PluginOrigin,
    excluded_ids: &[&str],
    excluded_core_ids: Option<&mut BTreeSet<String>>,
    strict_origin_match: bool,
) -> Result<Option<DiscoveredPlugin>, PluginError> {
    let archive = NompArchive::open(archive_path)?;
    let raw_manifest = archive
        .read_entry(PLUGIN_MANIFEST_FILE_NAME, MAX_MANIFEST_BYTES)
        .map_err(|error| match error {
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::ManifestFileTooLarge { length, max_length }
            }
            other => other,
        })?;
    let source = String::from_utf8(raw_manifest).map_err(|_| PluginError::InvalidArchive {
        reason: "plugin.nom inside archive must be valid UTF-8".into(),
    })?;
    parse_discovered_manifest(
        &source,
        origin,
        excluded_ids,
        excluded_core_ids,
        strict_origin_match,
        PluginPackageSource::Archive(Arc::new(archive)),
    )
}

/// Loads `plugin.nom` from an unpacked directory when present and builds a [`DiscoveredPlugin`].
fn load_directory_candidate(
    plugin_directory: &Path,
    origin: PluginOrigin,
    excluded_ids: &[&str],
    excluded_core_ids: Option<&mut BTreeSet<String>>,
    strict_origin_match: bool,
) -> Result<Option<DiscoveredPlugin>, PluginError> {
    let manifest_path = plugin_directory.join(PLUGIN_MANIFEST_FILE_NAME);
    let Ok(link_metadata) = fs::symlink_metadata(&manifest_path) else {
        return Ok(None);
    };
    if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
        return Ok(None);
    }

    let declared_length = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
    if declared_length > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: declared_length,
            max_length: MAX_MANIFEST_BYTES,
        });
    }

    let file = File::open(&manifest_path)?;
    let open_metadata = file.metadata()?;
    if !open_metadata.is_file() {
        return Ok(None);
    }
    let open_length = usize::try_from(open_metadata.len()).unwrap_or(usize::MAX);
    if open_length > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: open_length,
            max_length: MAX_MANIFEST_BYTES,
        });
    }

    let mut raw_bytes = Vec::with_capacity(open_length);
    let limit = u64::try_from(MAX_MANIFEST_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(limit).read_to_end(&mut raw_bytes)?;
    if raw_bytes.len() > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: raw_bytes.len(),
            max_length: MAX_MANIFEST_BYTES,
        });
    }
    let source = String::from_utf8(raw_bytes).map_err(|_| {
        PluginError::Io(IoError::new(
            ErrorKind::InvalidData,
            "plugin.nom must be valid UTF-8",
        ))
    })?;
    let canonical_root = fs::canonicalize(plugin_directory)?;
    parse_discovered_manifest(
        &source,
        origin,
        excluded_ids,
        excluded_core_ids,
        strict_origin_match,
        PluginPackageSource::Directory(canonical_root),
    )
}

/// Parses and validates a candidate `plugin.nom` manifest together with exclusion, origin, and asset checks.
fn parse_discovered_manifest(
    source: &str,
    origin: PluginOrigin,
    excluded_ids: &[&str],
    excluded_core_ids: Option<&mut BTreeSet<String>>,
    strict_origin_match: bool,
    package_source: PluginPackageSource,
) -> Result<Option<DiscoveredPlugin>, PluginError> {
    let (manifest, version) = parser::parse_plugin_manifest_with_version(source)?;
    if origin == PluginOrigin::External
        && (manifest.origin != PluginOrigin::External || manifest.uses_core_only_features())
    {
        return Err(PluginError::OriginMismatch);
    }
    if strict_origin_match && manifest.origin != origin {
        return Err(PluginError::OriginMismatch);
    }
    if is_excluded_manifest(&manifest, excluded_ids) {
        if origin == PluginOrigin::Core && manifest.origin == PluginOrigin::Core {
            if let Some(tracked) = excluded_core_ids {
                tracked.insert(manifest.id);
            }
        }
        return Ok(None);
    }
    assets::verify_package_rulesets(&manifest, &package_source)?;
    assets::verify_package_vault_seeds(&manifest, &package_source)?;
    let (declarative_views, declarative_view_diagnostics) =
        assets::verify_and_load_package_views(&manifest, &package_source)?;
    Ok(Some(DiscoveredPlugin {
        declarative_view_diagnostics,
        declarative_views,
        manifest,
        package_source,
        version,
    }))
}

/// Selects the unique winning package for one `plugin_id`: highest `SemVer` wins regardless of
/// format, directory overrides `.nomp` on equal `SemVer`, and winning ties fail cleanly.
fn select_winning_package(
    candidates: Vec<DiscoveredPlugin>,
) -> Result<DiscoveredPlugin, PluginError> {
    let mut best: Option<DiscoveredPlugin> = None;
    let mut tied_at_best = false;

    for candidate in candidates {
        let Some(current) = &best else {
            best = Some(candidate);
            continue;
        };
        let order = compare_package_precedence(&candidate, current);
        if order == Ordering::Greater {
            best = Some(candidate);
            tied_at_best = false;
        } else if order == Ordering::Equal {
            tied_at_best = true;
        }
    }

    if tied_at_best {
        return Err(PluginError::DuplicatePluginId);
    }
    best.ok_or(PluginError::PluginNotFound)
}
