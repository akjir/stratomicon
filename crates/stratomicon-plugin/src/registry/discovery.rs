// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin directory and `.nomp` archive discovery, `SemVer` 2.0.0 winner selection,
//! exclusion filtering, whitelist verification, and registration staging.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fs;
use std::io::{Error as IoError, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::Arc;
use std::thread;

use stratomicon_library::semver::SemVer;

use crate::error::PluginError;
use crate::manifest::parser::{self, ManifestIdentityHint};
use crate::manifest::types::{
    PluginManifest, PluginOrigin, MAX_MANIFEST_BYTES, PLUGIN_MANIFEST_FILE_NAME,
};
use crate::manifest::validate;
use crate::package::archive::{self, NompArchive};
use crate::package::directory::{PluginPackageFormat, PluginPackageSource};
use crate::package::safe_fs::{
    self, FileIdentity, PackageHashSummary, RegularFileOpenPolicy, VerifiedPackageFile,
};
use crate::package::whitelist::{
    self, CorePluginLoadReport, CorePluginWhitelist, RejectedCorePlugin,
};
use crate::package::zip_writer::{self, ManifestRuntimeAllowlist};
use crate::registry::assets;
use crate::registry::types::{
    DiscoveredPlugin, ExternalPluginLoadReport, IgnoredOlderPluginCandidate,
    PreparedCorePluginsReload, RegisteredPlugin, RegisteredPluginInit, SkippedPluginCandidate,
    StagedCorePlugins, StagedExternalPlugins, MAX_DISCOVERED_PACKAGES, MAX_REGISTERED_PLUGINS,
};

/// Exclusion sentinel matching every mandatory (`origin core`, `required true`) Core plugin
/// without coupling bare App Shell skeleton mode to plugin ID string prefixes.
pub const EXCLUDE_REQUIRED_CORE_PLUGINS: &str = "@required";

/// Maximum scoped worker threads used to verify and hash bundled Core plugins concurrently.
const MAX_CORE_VERIFICATION_WORKERS: usize = 4;

/// Maximum UTF-8 scalar characters retained in sanitized candidate display names.
const MAX_DIAGNOSTIC_NAME_SCALARS: usize = 128;

/// Per-candidate outcome produced while verifying a Core plugin directory or `.nomp` archive.
enum CoreCandidateOutcome {
    DuplicatePluginId,
    Excluded {
        plugin_id: String,
    },
    Rejected(RejectedCorePlugin),
    Skipped,
    Verified {
        candidate: Box<VerifiedCoreCandidate>,
        plugin_id: String,
    },
}

/// Read-only context governing package discovery, origin enforcement, and duplicate detection.
struct DiscoveryContext<'a> {
    excluded_core_ids: &'a BTreeSet<String>,
    excluded_ids: &'a [&'a str],
    existing_plugins: &'a BTreeMap<String, RegisteredPlugin>,
    origin: PluginOrigin,
    replacing_origin: Option<PluginOrigin>,
    strict_origin_match: bool,
}

/// Candidate package whose root `plugin.nom` parsed cleanly prior to whitelist or asset checks.
struct RawDiscoveredManifest {
    candidate_name: String,
    manifest: PluginManifest,
    manifest_file: VerifiedPackageFile,
    package_source: PluginPackageSource,
    version: SemVer,
}

/// Deferred per-candidate failure captured during resilient external discovery prior to
/// superseded-version reconciliation against active loaded winners.
struct ExternalCandidateFailure {
    candidate_name: String,
    error: PluginError,
    identity_hint: Option<ManifestIdentityHint>,
}

/// Candidate error paired with optional Layer 1 manifest identity extracted from the already-read
/// `plugin.nom` buffer without additional disk or archive I/O (boxed to keep `Result` small).
type CandidateDiscoveryError = Box<(PluginError, Option<ManifestIdentityHint>)>;

/// Boxes a candidate discovery failure alongside an optional manifest identity hint.
fn discovery_error(
    error: PluginError,
    hint: Option<ManifestIdentityHint>,
) -> CandidateDiscoveryError {
    Box::new((error, hint))
}

/// Whitelist-verified Core candidate ready for `SemVer` winner selection and registration.
struct VerifiedCoreCandidate {
    discovered: DiscoveredPlugin,
    hash_summary: PackageHashSummary,
}

/// Scans `directory` for Core plugin packages and loads only candidates verified against `whitelist`.
///
/// Whitelist membership and canonical SHA-256 verification execute before origin checks,
/// exclusion tracking, ruleset/seed/view validation, and `SemVer` winner selection so untrusted
/// or tampered candidates are recorded in [`CorePluginLoadReport::rejected`] without shadowing,
/// aborting, or poisoning intact whitelisted Core plugins.
pub(crate) fn load_core_plugins_dir_verified(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &mut BTreeSet<String>,
    directory: &Path,
    whitelist: &CorePluginWhitelist,
    excluded_ids: &[&str],
) -> Result<CorePluginLoadReport, PluginError> {
    let (report, staged) =
        stage_verified_core_plugins(plugins, directory, whitelist, excluded_ids, false)?;
    excluded_core_ids.extend(staged.excluded_core_ids);
    for (plugin_id, registered) in staged.entries {
        plugins.insert(plugin_id, registered);
    }
    Ok(report)
}

/// Scans `directory` for external plugins while isolating per-candidate discovery errors so one
/// malformed `plugin.nom`, legacy `plugin_spec`, corrupt `.nomp`, hijacked Core ID, or ambiguous
/// version tie is recorded in [`ExternalPluginLoadReport`] instead of aborting vault open.
pub(crate) fn load_external_plugins_dir_resilient(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &BTreeSet<String>,
    directory: &Path,
) -> Result<ExternalPluginLoadReport, PluginError> {
    let dev_override_versions = collect_loaded_dev_versions(plugins);
    let (staged_entries, report) = stage_external_plugins_resilient(
        plugins,
        excluded_core_ids,
        &dev_override_versions,
        directory,
        false,
        plugins.len(),
    )?;
    for entry in staged_entries {
        plugins.insert(entry.manifest.id.clone(), entry);
    }
    Ok(report)
}

/// Scans direct child folders and `.nomp` archives in `directory`, resolves versions, hashes all
/// winners before committing, and inserts winners atomically without partial state on error.
pub(crate) fn load_plugins_from_dir(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &mut BTreeSet<String>,
    directory: &Path,
    origin: PluginOrigin,
    excluded_ids: &[&str],
) -> Result<usize, PluginError> {
    let context = DiscoveryContext {
        excluded_core_ids,
        excluded_ids,
        existing_plugins: plugins,
        origin,
        replacing_origin: None,
        strict_origin_match: true,
    };
    let (winners, pending_excluded_core_ids) = discover_winning_packages(&context, directory)?;
    if plugins.len().saturating_add(winners.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    let staged = hash_and_build_winners_parallel(winners, origin)?;

    let loaded_count = staged.len();
    if origin == PluginOrigin::Core {
        excluded_core_ids.extend(pending_excluded_core_ids);
    }
    for (plugin_id, registered) in staged {
        plugins.insert(plugin_id, registered);
    }
    Ok(loaded_count)
}

/// Scans `directory` and stages validated Core plugins without mutating `plugins` or
/// `excluded_core_ids`, enabling atomic Core-origin replacement on success.
pub(crate) fn prepare_core_plugins_reload(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    directory: &Path,
    excluded_ids: &[&str],
) -> Result<StagedCorePlugins, PluginError> {
    let empty_excluded = BTreeSet::new();
    let context = DiscoveryContext {
        excluded_core_ids: &empty_excluded,
        excluded_ids,
        existing_plugins: plugins,
        origin: PluginOrigin::Core,
        replacing_origin: Some(PluginOrigin::Core),
        strict_origin_match: true,
    };
    let (winners, pending_excluded_core_ids) = discover_winning_packages(&context, directory)?;
    let retained_count = plugins
        .values()
        .filter(|plugin| plugin.origin != PluginOrigin::Core)
        .count();
    if retained_count.saturating_add(winners.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    let entries = hash_and_build_winners_parallel(winners, PluginOrigin::Core)?;
    Ok(StagedCorePlugins {
        entries,
        excluded_core_ids: pending_excluded_core_ids,
    })
}

/// Scans `directory` and stages Core plugins (optionally verified against `whitelist`) into a
/// [`PreparedCorePluginsReload`] without mutating `plugins`, skipping `excluded_ids` prior to
/// scanning/hashing/manifest parsing when matched by candidate package name.
pub(crate) fn prepare_core_plugins_reload_excluding(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    directory: &Path,
    whitelist: Option<&CorePluginWhitelist>,
    excluded_ids: &[&str],
) -> Result<PreparedCorePluginsReload, PluginError> {
    if let Some(active_whitelist) = whitelist {
        let (report, staged) = prepare_core_plugins_reload_verified(
            plugins,
            directory,
            active_whitelist,
            excluded_ids,
        )?;
        return Ok(PreparedCorePluginsReload { report, staged });
    }
    let staged = prepare_core_plugins_reload(plugins, directory, excluded_ids)?;
    let mut loaded_ids: Vec<String> = staged.entries.iter().map(|(id, _)| id.clone()).collect();
    loaded_ids.sort_unstable();
    Ok(PreparedCorePluginsReload {
        report: CorePluginLoadReport {
            loaded_ids,
            rejected: Vec::new(),
        },
        staged,
    })
}

/// Scans `directory` and stages whitelist-verified Core plugins without mutating `plugins` or
/// `excluded_core_ids`, enabling atomic Core-origin replacement on success.
pub(crate) fn prepare_core_plugins_reload_verified(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    directory: &Path,
    whitelist: &CorePluginWhitelist,
    excluded_ids: &[&str],
) -> Result<(CorePluginLoadReport, StagedCorePlugins), PluginError> {
    stage_verified_core_plugins(plugins, directory, whitelist, excluded_ids, true)
}

/// Scans explicit desktop `--dev-plugin` root directories with canonical-runtime filtering and
/// stages validated dev-mode external plugins without mutating `plugins`.
pub(crate) fn prepare_dev_plugins_reload(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &BTreeSet<String>,
    dirs: &[PathBuf],
) -> Result<StagedExternalPlugins, PluginError> {
    let mut entries = Vec::with_capacity(dirs.len());
    let mut seen_ids = BTreeSet::new();

    for dir in dirs {
        let entry = discover_dev_plugin_directory(dir)?;
        if !seen_ids.insert(entry.manifest.id.clone())
            || excluded_core_ids.contains(&entry.manifest.id)
            || plugins
                .get(&entry.manifest.id)
                .is_some_and(|existing| existing.origin != PluginOrigin::External)
        {
            return Err(PluginError::DuplicatePluginId);
        }
        entries.push(entry);
    }

    let retained_count = plugins
        .iter()
        .filter(|(plugin_id, entry)| !entry.dev_mode && !seen_ids.contains(*plugin_id))
        .count();
    if retained_count.saturating_add(entries.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }
    Ok(StagedExternalPlugins { entries })
}

/// Scans an optional vault external plugins directory together with explicit desktop `--dev-plugin`
/// directories without mutating `plugins`, letting dev plugins override matching vault IDs.
pub(crate) fn prepare_external_and_dev_plugins_reload(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &BTreeSet<String>,
    external_dir: Option<&Path>,
    dev_dirs: &[PathBuf],
) -> Result<StagedExternalPlugins, PluginError> {
    let staged_dev = prepare_dev_plugins_reload(plugins, excluded_core_ids, dev_dirs)?;
    let dev_ids: BTreeSet<String> = staged_dev
        .entries
        .iter()
        .map(|entry| entry.manifest.id.clone())
        .collect();

    let mut merged = match external_dir {
        Some(directory) => prepare_external_plugins_reload(plugins, excluded_core_ids, directory)?
            .entries
            .into_iter()
            .filter(|entry| !dev_ids.contains(&entry.manifest.id))
            .collect(),
        None => Vec::new(),
    };
    merged.extend(staged_dev.entries);

    let retained_non_external_count = plugins
        .values()
        .filter(|plugin| plugin.origin != PluginOrigin::External)
        .count();
    if retained_non_external_count.saturating_add(merged.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }
    Ok(StagedExternalPlugins { entries: merged })
}

/// Scans an optional vault external plugins directory resiliently together with strict desktop
/// `--dev-plugin` checkouts without mutating `plugins`, isolating broken vault external packages
/// into [`ExternalPluginLoadReport`] while keeping `--dev-plugin` staging atomic fail-closed.
pub(crate) fn prepare_external_and_dev_plugins_reload_resilient(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &BTreeSet<String>,
    external_dir: Option<&Path>,
    dev_dirs: &[PathBuf],
) -> Result<(StagedExternalPlugins, ExternalPluginLoadReport), PluginError> {
    let staged_dev = prepare_dev_plugins_reload(plugins, excluded_core_ids, dev_dirs)?;
    let dev_override_versions = collect_staged_dev_versions(&staged_dev.entries);
    let retained_count = plugins
        .values()
        .filter(|plugin| plugin.origin != PluginOrigin::External)
        .count()
        .saturating_add(staged_dev.entries.len());

    let (mut merged, report) = match external_dir {
        Some(directory) => stage_external_plugins_resilient(
            plugins,
            excluded_core_ids,
            &dev_override_versions,
            directory,
            true,
            retained_count,
        )?,
        None => (Vec::new(), ExternalPluginLoadReport::default()),
    };
    merged.extend(staged_dev.entries);
    Ok((StagedExternalPlugins { entries: merged }, report))
}

/// Scans `directory` and stages validated external plugins without mutating `plugins`.
pub(crate) fn prepare_external_plugins_reload(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &BTreeSet<String>,
    directory: &Path,
) -> Result<StagedExternalPlugins, PluginError> {
    let context = DiscoveryContext {
        excluded_core_ids,
        excluded_ids: &[],
        existing_plugins: plugins,
        origin: PluginOrigin::External,
        replacing_origin: Some(PluginOrigin::External),
        strict_origin_match: true,
    };
    let (winners, _) = discover_winning_packages(&context, directory)?;
    let retained_count = plugins
        .values()
        .filter(|plugin| plugin.origin != PluginOrigin::External)
        .count();
    if retained_count.saturating_add(winners.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    let entries = hash_and_build_winners_parallel(winners, PluginOrigin::External)?
        .into_iter()
        .map(|(_, entry)| entry)
        .collect();
    Ok(StagedExternalPlugins { entries })
}

/// Registers a parsed [`PluginManifest`] with an optional root directory and optional in-memory WASM bytes.
pub(crate) fn register_plugin(
    plugins: &mut BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &BTreeSet<String>,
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
    if plugins.contains_key(&manifest.id)
        || (origin == PluginOrigin::External && excluded_core_ids.contains(&manifest.id))
    {
        return Err(PluginError::DuplicatePluginId);
    }
    if plugins.len() >= MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    let mut parsed_file_digests = BTreeMap::new();
    let (package_source, declarative_views, declarative_view_diagnostics) = match root_directory {
        Some(path) => {
            let source = PluginPackageSource::Directory(fs::canonicalize(path)?);
            assets::verify_package_rulesets(&manifest, &source, None, &mut parsed_file_digests)?;
            assets::verify_package_vault_seeds(&manifest, &source, None, &mut parsed_file_digests)?;
            let (views, diagnostics) = assets::verify_and_load_package_views(
                &manifest,
                &source,
                None,
                &mut parsed_file_digests,
            )?;
            (source, views, diagnostics)
        }
        None => (PluginPackageSource::Inline, Vec::new(), Vec::new()),
    };
    let hash_summary = package_source.compute_sha256_summary()?;
    verify_parsed_files_match_summary(hash_summary.as_ref(), &parsed_file_digests, origin)?;
    let plugin_id = manifest.id.clone();
    plugins.insert(
        plugin_id,
        RegisteredPlugin::new(RegisteredPluginInit {
            declarative_view_diagnostics,
            declarative_views,
            hash_summary,
            inline_wasm_bytes,
            manifest,
            origin,
            package_source,
            whitelist_verified: false,
        }),
    );
    Ok(())
}

/// Canonicalizes `directory` when present, returning `Ok(None)` when `directory` does not exist.
fn canonicalize_plugins_directory_if_present(
    directory: &Path,
) -> Result<Option<PathBuf>, PluginError> {
    match fs::canonicalize(directory) {
        Ok(canonical_path) => Ok(Some(canonical_path)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(PluginError::Io(error)),
    }
}

/// Returns true when two direct child entry names refer to the same directory entry on this OS.
fn child_names_match(expected: Option<&OsStr>, canonical: Option<&OsStr>) -> bool {
    let (Some(expected_name), Some(canonical_name)) = (expected, canonical) else {
        return false;
    };
    #[cfg(windows)]
    {
        if let (Some(left), Some(right)) = (expected_name.to_str(), canonical_name.to_str()) {
            return left.eq_ignore_ascii_case(right);
        }
        expected_name == canonical_name
    }
    #[cfg(not(windows))]
    {
        expected_name == canonical_name
    }
}

/// Collects direct non-symlink child paths of `directory` in sorted order while bounding total
/// scanned directory entries (including symlinks and special files) at [`MAX_DISCOVERED_PACKAGES`].
fn collect_sorted_child_paths(directory: &Path) -> Result<Vec<PathBuf>, PluginError> {
    let mut children = Vec::new();
    let mut scanned_entries: usize = 0;
    for entry_result in fs::read_dir(directory)? {
        scanned_entries = scanned_entries.saturating_add(1);
        if scanned_entries > MAX_DISCOVERED_PACKAGES {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || (!file_type.is_dir() && !file_type.is_file()) {
            continue;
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

/// Validates and loads one explicit desktop `--dev-plugin` checkout root directory with strict
/// canonical-runtime filtering, zero-symlink containment, and full `plugin_spec 0.5.0` validation.
fn discover_dev_plugin_directory(dev_dir: &Path) -> Result<RegisteredPlugin, PluginError> {
    let canonical_root = safe_fs::canonicalize_verified_directory(dev_dir)?;
    let (manifest, version, manifest_file) =
        zip_writer::read_and_validate_root_manifest_verified(&canonical_root)?;
    if manifest.origin != PluginOrigin::External || manifest.uses_core_only_features() {
        return Err(PluginError::OriginMismatch);
    }
    let allowlist = Arc::new(ManifestRuntimeAllowlist::from_manifest(&manifest));
    let package_source = PluginPackageSource::DevDirectory {
        allowlist,
        canonical_root,
    };
    let discovered = finalize_candidate_assets(
        RawDiscoveredManifest {
            candidate_name: path_display_name(dev_dir),
            manifest,
            manifest_file,
            package_source,
            version,
        },
        None,
    )?;
    let hash_summary = discovered.package_source.compute_sha256_summary()?;
    verify_parsed_files_match_summary(
        hash_summary.as_ref(),
        &discovered.parsed_file_digests,
        PluginOrigin::External,
    )?;
    Ok(RegisteredPlugin::new(RegisteredPluginInit {
        declarative_view_diagnostics: discovered.declarative_view_diagnostics,
        declarative_views: discovered.declarative_views,
        hash_summary,
        inline_wasm_bytes: None,
        manifest: discovered.manifest,
        origin: PluginOrigin::External,
        package_source: discovered.package_source,
        whitelist_verified: false,
    }))
}

/// Inspects one direct child path and loads a plugin candidate when it is a folder or `.nomp` archive.
fn discover_plugin_candidate(
    canonical_plugins_dir: &Path,
    candidate_path: &Path,
    origin: PluginOrigin,
    excluded_ids: &[&str],
    pending_excluded_core_ids: Option<&mut BTreeSet<String>>,
    strict_origin_match: bool,
) -> Result<Option<DiscoveredPlugin>, PluginError> {
    let Some(raw) = read_raw_candidate_manifest(canonical_plugins_dir, candidate_path)? else {
        return Ok(None);
    };
    if origin == PluginOrigin::External
        && (raw.manifest.origin != PluginOrigin::External || raw.manifest.uses_core_only_features())
    {
        return Err(PluginError::OriginMismatch);
    }
    if strict_origin_match && raw.manifest.origin != origin {
        return Err(PluginError::OriginMismatch);
    }
    if is_excluded_manifest(&raw.manifest, excluded_ids) {
        if origin == PluginOrigin::Core && raw.manifest.origin == PluginOrigin::Core {
            if let Some(tracked) = pending_excluded_core_ids {
                tracked.insert(raw.manifest.id);
            }
        }
        return Ok(None);
    }
    finalize_candidate_assets(raw, None).map(Some)
}

/// Scans `directory`, resolves winning candidates per plugin ID, and stages any excluded Core IDs
/// without mutating caller state.
fn discover_winning_packages(
    context: &DiscoveryContext<'_>,
    directory: &Path,
) -> Result<(Vec<DiscoveredPlugin>, BTreeSet<String>), PluginError> {
    let Some(canonical_plugins_dir) = canonicalize_plugins_directory_if_present(directory)? else {
        return Ok((Vec::new(), BTreeSet::new()));
    };
    let child_paths = collect_sorted_child_paths(&canonical_plugins_dir)?;
    let mut grouped: BTreeMap<String, Vec<DiscoveredPlugin>> = BTreeMap::new();
    let mut pending_excluded_core_ids = BTreeSet::new();
    for path in child_paths {
        if context.origin == PluginOrigin::Core && !context.excluded_ids.is_empty() {
            if let Some(excluded_id) = match_excluded_candidate_id(&path, context.excluded_ids) {
                if context
                    .existing_plugins
                    .get(&excluded_id)
                    .is_some_and(|existing| Some(existing.origin) != context.replacing_origin)
                {
                    return Err(PluginError::DuplicatePluginId);
                }
                pending_excluded_core_ids.insert(excluded_id);
                continue;
            }
        }
        let Some(candidate) = discover_plugin_candidate(
            &canonical_plugins_dir,
            &path,
            context.origin,
            context.excluded_ids,
            Some(&mut pending_excluded_core_ids),
            context.strict_origin_match,
        )?
        else {
            continue;
        };
        if context.origin == PluginOrigin::External
            && context.excluded_core_ids.contains(&candidate.manifest.id)
        {
            return Err(PluginError::DuplicatePluginId);
        }
        if context
            .existing_plugins
            .get(&candidate.manifest.id)
            .is_some_and(|existing| Some(existing.origin) != context.replacing_origin)
        {
            return Err(PluginError::DuplicatePluginId);
        }
        grouped
            .entry(candidate.manifest.id.clone())
            .or_default()
            .push(candidate);
    }

    for excluded_id in &pending_excluded_core_ids {
        if context
            .existing_plugins
            .get(excluded_id)
            .is_some_and(|existing| Some(existing.origin) != context.replacing_origin)
        {
            return Err(PluginError::DuplicatePluginId);
        }
    }

    let mut winners = Vec::with_capacity(grouped.len());
    for (_, candidates) in grouped {
        winners.push(select_winning_package(candidates)?);
    }
    Ok((winners, pending_excluded_core_ids))
}

/// Validates declared rulesets, vault seeds, and declarative views for a parsed manifest candidate,
/// pinning reads against `pinned_summary` when already computed and recording all parsed file digests.
fn finalize_candidate_assets(
    raw: RawDiscoveredManifest,
    pinned_summary: Option<(&PackageHashSummary, PluginOrigin)>,
) -> Result<DiscoveredPlugin, PluginError> {
    let mut parsed_file_digests = BTreeMap::new();
    parsed_file_digests.insert(PLUGIN_MANIFEST_FILE_NAME.to_owned(), raw.manifest_file);
    assets::verify_package_rulesets(
        &raw.manifest,
        &raw.package_source,
        pinned_summary,
        &mut parsed_file_digests,
    )?;
    assets::verify_package_vault_seeds(
        &raw.manifest,
        &raw.package_source,
        pinned_summary,
        &mut parsed_file_digests,
    )?;
    let (declarative_views, declarative_view_diagnostics) = assets::verify_and_load_package_views(
        &raw.manifest,
        &raw.package_source,
        pinned_summary,
        &mut parsed_file_digests,
    )?;
    Ok(DiscoveredPlugin {
        candidate_name: raw.candidate_name,
        declarative_view_diagnostics,
        declarative_views,
        manifest: raw.manifest,
        package_source: raw.package_source,
        parsed_file_digests,
        version: raw.version,
    })
}

/// Returns true when `candidate_id` matches an exact ID or trailing-`*` prefix pattern in
/// `excluded_ids` (excluding the manifest-dependent [`EXCLUDE_REQUIRED_CORE_PLUGINS`] sentinel).
fn is_excluded_id_pattern(candidate_id: &str, excluded_ids: &[&str]) -> bool {
    excluded_ids.iter().any(|pattern| {
        if *pattern == EXCLUDE_REQUIRED_CORE_PLUGINS {
            false
        } else if let Some(prefix) = pattern.strip_suffix('*') {
            !prefix.is_empty() && candidate_id.starts_with(prefix)
        } else {
            *pattern == candidate_id
        }
    })
}

/// Extracts a validated plugin identifier from a `.nomp` archive filename stem (`<id>` or
/// `<id>-<semver>`), returning `None` when the stem does not follow canonical plugin naming.
fn extract_archive_candidate_id(stem: &str) -> Option<&str> {
    if validate::is_valid_plugin_identifier(stem) {
        return Some(stem);
    }
    for (index, byte) in stem.bytes().enumerate() {
        if byte != b'-' {
            continue;
        }
        let Some(prefix) = stem.get(..index) else {
            continue;
        };
        let Some(version_part) = stem.get(index + 1..) else {
            continue;
        };
        if validate::is_valid_plugin_identifier(prefix) && SemVer::parse(version_part).is_ok() {
            return Some(prefix);
        }
    }
    None
}

/// Checks whether a candidate child directory or `.nomp` archive basename matches `excluded_ids`
/// prior to opening archives, scanning directories, hashing files, or parsing `plugin.nom`.
fn match_excluded_candidate_id(path: &Path, excluded_ids: &[&str]) -> Option<String> {
    if excluded_ids.is_empty() {
        return None;
    }
    let file_name = path.file_name()?.to_str()?;
    let link_metadata = fs::symlink_metadata(path).ok()?;
    if safe_fs::is_symlink_or_reparse_point(&link_metadata) {
        return None;
    }
    let candidate_id = if link_metadata.is_dir() {
        validate::is_valid_plugin_identifier(file_name).then_some(file_name)?
    } else if link_metadata.is_file() && archive::has_nomp_extension(file_name) {
        let stem_len = file_name.len().saturating_sub(5);
        let stem = file_name.get(..stem_len)?;
        extract_archive_candidate_id(stem)?
    } else {
        return None;
    };
    is_excluded_id_pattern(candidate_id, excluded_ids).then(|| candidate_id.to_owned())
}

/// Computes canonical package SHA-256 summaries and verifies parsed-file digests for `winners`
/// across at most [`MAX_CORE_VERIFICATION_WORKERS`] scoped worker threads, preserving
/// deterministic sorted winner order and exact first-error semantics.
fn hash_and_build_winners_parallel(
    winners: Vec<DiscoveredPlugin>,
    origin: PluginOrigin,
) -> Result<Vec<(String, RegisteredPlugin)>, PluginError> {
    let worker_count = resolve_core_verification_worker_count(winners.len());
    let summaries: Vec<Result<Option<PackageHashSummary>, PluginError>> =
        if worker_count <= 1 {
            winners
                .iter()
                .map(|winner| {
                    let summary = winner.package_source.compute_sha256_summary()?;
                    verify_parsed_files_match_summary(
                        summary.as_ref(),
                        &winner.parsed_file_digests,
                        origin,
                    )?;
                    Ok(summary)
                })
                .collect()
        } else {
            let next_index = AtomicUsize::new(0);
            let winners_ref = &winners;
            let mut indexed: Vec<(usize, Result<Option<PackageHashSummary>, PluginError>)> =
                Vec::with_capacity(winners.len());
            thread::scope(|scope| {
                let mut handles = Vec::with_capacity(worker_count);
                for _ in 0..worker_count {
                    let next_ref = &next_index;
                    handles.push(scope.spawn(move || {
                        let mut local = Vec::new();
                        loop {
                            let index = next_ref.fetch_add(1, AtomicOrdering::Relaxed);
                            let Some(winner) = winners_ref.get(index) else {
                                break;
                            };
                            let result = winner.package_source.compute_sha256_summary().and_then(
                                |summary| {
                                    verify_parsed_files_match_summary(
                                        summary.as_ref(),
                                        &winner.parsed_file_digests,
                                        origin,
                                    )?;
                                    Ok(summary)
                                },
                            );
                            local.push((index, result));
                        }
                        local
                    }));
                }
                for handle in handles {
                    if let Ok(local_batch) = handle.join() {
                        indexed.extend(local_batch);
                    }
                }
            });
            indexed.sort_unstable_by_key(|(index, _)| *index);
            indexed.into_iter().map(|(_, result)| result).collect()
        };

    if summaries.len() != winners.len() {
        return Err(PluginError::InvalidArchive {
            reason: "parallel plugin hashing worker did not complete".into(),
        });
    }

    let mut staged = Vec::with_capacity(winners.len());
    for (winner, summary_result) in winners.into_iter().zip(summaries) {
        let hash_summary = summary_result?;
        let plugin_id = winner.manifest.id.clone();
        staged.push((
            plugin_id,
            RegisteredPlugin::new(RegisteredPluginInit {
                declarative_view_diagnostics: winner.declarative_view_diagnostics,
                declarative_views: winner.declarative_views,
                hash_summary,
                inline_wasm_bytes: None,
                manifest: winner.manifest,
                origin,
                package_source: winner.package_source,
                whitelist_verified: false,
            }),
        ));
    }
    Ok(staged)
}

/// Returns true when `manifest` matches [`EXCLUDE_REQUIRED_CORE_PLUGINS`], an exact ID, or a trailing-`*` prefix pattern.
fn is_excluded_manifest(manifest: &PluginManifest, excluded_ids: &[&str]) -> bool {
    excluded_ids.iter().any(|pattern| {
        if *pattern == EXCLUDE_REQUIRED_CORE_PLUGINS {
            manifest.origin == PluginOrigin::Core && manifest.required
        } else {
            is_excluded_id_pattern(&manifest.id, &[*pattern])
        }
    })
}

/// Opens a `.nomp` archive contained directly under `canonical_plugins_dir` and parses `plugin.nom`,
/// preserving a lightweight Layer 1 identity hint when manifest validation fails.
fn load_archive_raw_manifest_with_hint(
    canonical_plugins_dir: &Path,
    archive_path: &Path,
) -> Result<RawDiscoveredManifest, CandidateDiscoveryError> {
    let archive = NompArchive::open(archive_path).map_err(|error| discovery_error(error, None))?;
    if archive.canonical_path().parent() != Some(canonical_plugins_dir)
        || !child_names_match(
            archive_path.file_name(),
            archive.canonical_path().file_name(),
        )
    {
        return Err(discovery_error(PluginError::InvalidRelativePath, None));
    }
    let raw_manifest = archive
        .read_entry(PLUGIN_MANIFEST_FILE_NAME, MAX_MANIFEST_BYTES)
        .map_err(|error| match error {
            PluginError::AssetTooLarge { length, max_length } => discovery_error(
                PluginError::ManifestFileTooLarge { length, max_length },
                None,
            ),
            other => discovery_error(other, None),
        })?;
    let manifest_file = VerifiedPackageFile::from_bytes(&raw_manifest);
    let source = String::from_utf8(raw_manifest).map_err(|_| {
        discovery_error(
            PluginError::InvalidArchive {
                reason: "plugin.nom inside archive must be valid UTF-8".into(),
            },
            None,
        )
    })?;
    let (manifest, version) = parser::parse_plugin_manifest_with_version(&source)
        .map_err(|error| discovery_error(error, parser::peek_manifest_identity(&source)))?;
    Ok(RawDiscoveredManifest {
        candidate_name: path_display_name(archive_path),
        manifest,
        manifest_file,
        package_source: PluginPackageSource::Archive(Arc::new(archive)),
        version,
    })
}

/// Reads and parses `plugin.nom` from an unpacked child directory verified to stay strictly inside
/// `canonical_plugins_dir` across pre-open, kernel fd containment, and post-open identity checks,
/// preserving a lightweight Layer 1 identity hint when manifest validation fails.
fn load_directory_raw_manifest_with_hint(
    canonical_plugins_dir: &Path,
    plugin_directory: &Path,
    expected_directory_identity: FileIdentity,
) -> Result<Option<RawDiscoveredManifest>, CandidateDiscoveryError> {
    let canonical_root = verify_child_directory_contained(
        canonical_plugins_dir,
        plugin_directory,
        expected_directory_identity,
    )
    .map_err(|error| discovery_error(error, None))?;
    let manifest_path = canonical_root.join(PLUGIN_MANIFEST_FILE_NAME);
    let link_metadata = match fs::symlink_metadata(&manifest_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(discovery_error(PluginError::Io(error), None)),
    };
    if safe_fs::is_symlink_or_reparse_point(&link_metadata) || !link_metadata.is_file() {
        return Ok(None);
    }

    let declared_length = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
    if declared_length > MAX_MANIFEST_BYTES {
        return Err(discovery_error(
            PluginError::ManifestFileTooLarge {
                length: declared_length,
                max_length: MAX_MANIFEST_BYTES,
            },
            None,
        ));
    }

    let expected_identity = FileIdentity::from_metadata(&link_metadata);
    let (file, open_metadata, open_identity) = safe_fs::open_verified_regular_file(
        &manifest_path,
        Some(expected_identity),
        RegularFileOpenPolicy::DirectoryAsset,
    )
    .map_err(|error| discovery_error(error, None))?;
    safe_fs::verify_opened_fd_contained(&file, &canonical_root, PLUGIN_MANIFEST_FILE_NAME)
        .map_err(|error| discovery_error(error, None))?;
    let post_canonical_root = verify_child_directory_contained(
        canonical_plugins_dir,
        plugin_directory,
        expected_directory_identity,
    )
    .map_err(|error| discovery_error(error, None))?;
    if post_canonical_root != canonical_root {
        return Err(discovery_error(PluginError::InvalidRelativePath, None));
    }
    let post_manifest_metadata = fs::symlink_metadata(&manifest_path)
        .map_err(|error| discovery_error(PluginError::Io(error), None))?;
    if safe_fs::is_symlink_or_reparse_point(&post_manifest_metadata)
        || !post_manifest_metadata.is_file()
        || FileIdentity::from_metadata(&post_manifest_metadata) != open_identity
    {
        return Err(discovery_error(PluginError::InvalidRelativePath, None));
    }

    let open_length = usize::try_from(open_metadata.len()).unwrap_or(usize::MAX);
    if open_length > MAX_MANIFEST_BYTES {
        return Err(discovery_error(
            PluginError::ManifestFileTooLarge {
                length: open_length,
                max_length: MAX_MANIFEST_BYTES,
            },
            None,
        ));
    }

    let mut raw_bytes = Vec::with_capacity(open_length);
    let limit = u64::try_from(MAX_MANIFEST_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(limit)
        .read_to_end(&mut raw_bytes)
        .map_err(|error| discovery_error(PluginError::Io(error), None))?;
    if raw_bytes.len() > MAX_MANIFEST_BYTES {
        return Err(discovery_error(
            PluginError::ManifestFileTooLarge {
                length: raw_bytes.len(),
                max_length: MAX_MANIFEST_BYTES,
            },
            None,
        ));
    }
    let manifest_file = VerifiedPackageFile::from_bytes(&raw_bytes);
    let source = String::from_utf8(raw_bytes).map_err(|_| {
        discovery_error(
            PluginError::Io(IoError::new(
                ErrorKind::InvalidData,
                "plugin.nom must be valid UTF-8",
            )),
            None,
        )
    })?;
    let (manifest, version) = parser::parse_plugin_manifest_with_version(&source)
        .map_err(|error| discovery_error(error, parser::peek_manifest_identity(&source)))?;
    Ok(Some(RawDiscoveredManifest {
        candidate_name: path_display_name(plugin_directory),
        manifest,
        manifest_file,
        package_source: PluginPackageSource::Directory(canonical_root),
        version,
    }))
}

/// Extracts a sanitized, bounded fallback display label from a candidate file or directory path,
/// stripping C0/C1 control characters and Unicode `BiDi` overrides to prevent UI/log spoofing.
fn path_display_name(path: &Path) -> String {
    let Some(raw_name) = path.file_name() else {
        return "<unknown>".to_owned();
    };
    let lossy = raw_name.to_string_lossy();
    let mut sanitized = String::with_capacity(lossy.len().min(MAX_DIAGNOSTIC_NAME_SCALARS));
    let mut count = 0usize;
    for ch in lossy.chars() {
        if count >= MAX_DIAGNOSTIC_NAME_SCALARS {
            break;
        }
        if ch.is_control()
            || matches!(
                ch,
                '\u{061C}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
        {
            continue;
        }
        sanitized.push(ch);
        count += 1;
    }
    if sanitized.trim().is_empty() {
        "<unknown>".to_owned()
    } else {
        sanitized
    }
}

/// Inspects `candidate_path` under `canonical_plugins_dir` and parses its raw `plugin.nom`
/// manifest when it is a contained plugin folder or `.nomp` archive, returning `Ok(None)` for
/// symlinks and unrelated files or folders.
fn read_raw_candidate_manifest(
    canonical_plugins_dir: &Path,
    candidate_path: &Path,
) -> Result<Option<RawDiscoveredManifest>, PluginError> {
    read_raw_candidate_manifest_with_hint(canonical_plugins_dir, candidate_path)
        .map_err(|boxed| boxed.0)
}

/// Inspects `candidate_path` under `canonical_plugins_dir` while retaining an optional Layer 1
/// manifest identity hint on parse failures for superseded-version reconciliation.
fn read_raw_candidate_manifest_with_hint(
    canonical_plugins_dir: &Path,
    candidate_path: &Path,
) -> Result<Option<RawDiscoveredManifest>, CandidateDiscoveryError> {
    let link_metadata = fs::symlink_metadata(candidate_path)
        .map_err(|error| discovery_error(PluginError::Io(error), None))?;
    if safe_fs::is_symlink_or_reparse_point(&link_metadata) {
        return Ok(None);
    }

    if link_metadata.is_dir() {
        let expected_directory_identity = FileIdentity::from_metadata(&link_metadata);
        return load_directory_raw_manifest_with_hint(
            canonical_plugins_dir,
            candidate_path,
            expected_directory_identity,
        );
    }

    if link_metadata.is_file() {
        let Some(file_name) = candidate_path.file_name().and_then(|name| name.to_str()) else {
            return Ok(None);
        };
        if archive::has_nomp_extension(file_name) {
            return load_archive_raw_manifest_with_hint(canonical_plugins_dir, candidate_path)
                .map(Some);
        }
    }

    Ok(None)
}

/// Collects active `--dev-plugin` versions from currently loaded registry entries.
fn collect_loaded_dev_versions(
    plugins: &BTreeMap<String, RegisteredPlugin>,
) -> BTreeMap<String, (SemVer, String)> {
    plugins
        .values()
        .filter(|entry| entry.dev_mode)
        .filter_map(|entry| {
            SemVer::parse(&entry.manifest.version).ok().map(|parsed| {
                (
                    entry.manifest.id.clone(),
                    (parsed, entry.manifest.version.clone()),
                )
            })
        })
        .collect()
}

/// Collects active `--dev-plugin` versions from newly staged dev entries.
fn collect_staged_dev_versions(entries: &[RegisteredPlugin]) -> BTreeMap<String, (SemVer, String)> {
    entries
        .iter()
        .filter_map(|entry| {
            SemVer::parse(&entry.manifest.version).ok().map(|parsed| {
                (
                    entry.manifest.id.clone(),
                    (parsed, entry.manifest.version.clone()),
                )
            })
        })
        .collect()
}

/// Builds a [`ManifestIdentityHint`] from an already-parsed [`PluginManifest`].
fn hint_from_manifest(manifest: &PluginManifest, version: &SemVer) -> ManifestIdentityHint {
    ManifestIdentityHint {
        id: manifest.id.clone(),
        origin: Some(manifest.origin),
        uses_core_only: manifest.uses_core_only_features(),
        version: version.clone(),
        version_raw: manifest.version.clone(),
    }
}

/// Inspects one external plugin candidate while retaining its [`ManifestIdentityHint`] on failure.
fn discover_external_candidate_with_hint(
    canonical_plugins_dir: &Path,
    candidate_path: &Path,
) -> Result<Option<DiscoveredPlugin>, CandidateDiscoveryError> {
    let Some(raw) = read_raw_candidate_manifest_with_hint(canonical_plugins_dir, candidate_path)?
    else {
        return Ok(None);
    };
    let hint = hint_from_manifest(&raw.manifest, &raw.version);
    if raw.manifest.origin != PluginOrigin::External || raw.manifest.uses_core_only_features() {
        return Err(discovery_error(PluginError::OriginMismatch, Some(hint)));
    }
    finalize_candidate_assets(raw, None)
        .map(Some)
        .map_err(|error| discovery_error(error, Some(hint)))
}

/// Formats an explicit, candidate-attributed diagnostic message for a skipped external plugin.
fn format_external_failure_reason(
    candidate_name: &str,
    hint: Option<&ManifestIdentityHint>,
    error: &PluginError,
) -> String {
    match hint {
        Some(identity) => format!(
            "External plugin package '{candidate_name}' ({} {}) failed to load: {error}",
            identity.id, identity.version_raw
        ),
        None => format!("External plugin package '{candidate_name}' failed to load: {error}"),
    }
}

/// Selects the unique winning package for one `plugin_id` while collecting superseded lower-ranked
/// valid candidates, or returns `(version, tied_candidate_names)` when two or more candidates tie.
fn select_winning_package_with_losers(
    candidates: Vec<DiscoveredPlugin>,
) -> Result<(DiscoveredPlugin, Vec<DiscoveredPlugin>), (String, Vec<String>)> {
    let mut best: Option<DiscoveredPlugin> = None;
    let mut losers: Vec<DiscoveredPlugin> = Vec::new();
    let mut tied_at_best: Vec<DiscoveredPlugin> = Vec::new();

    for candidate in candidates {
        let Some(current) = best.take() else {
            best = Some(candidate);
            continue;
        };
        match compare_package_precedence(&candidate, &current) {
            Ordering::Greater => {
                losers.push(current);
                losers.append(&mut tied_at_best);
                best = Some(candidate);
            }
            Ordering::Less => {
                losers.push(candidate);
                best = Some(current);
            }
            Ordering::Equal => {
                tied_at_best.push(candidate);
                best = Some(current);
            }
        }
    }

    let Some(winner) = best else {
        return Err((String::new(), Vec::new()));
    };
    if !tied_at_best.is_empty() {
        let mut tied_names = Vec::with_capacity(tied_at_best.len() + 1);
        tied_names.push(winner.candidate_name);
        tied_names.extend(tied_at_best.into_iter().map(|item| item.candidate_name));
        tied_names.sort_unstable();
        return Err((winner.manifest.version, tied_names));
    }
    Ok((winner, losers))
}

/// Unified resilient external plugin staging routine shared by vault startup, external-policy
/// opt-in, explicit reload, and dev-plugin reload paths.
///
/// Isolates per-candidate manifest, archive, origin, collision, tie, and capacity errors into
/// [`ExternalPluginLoadReport::skipped`] while classifying strictly older versions superseded by
/// an active valid winner into [`ExternalPluginLoadReport::ignored_older_versions`].
fn stage_external_plugins_resilient(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    excluded_core_ids: &BTreeSet<String>,
    dev_override_versions: &BTreeMap<String, (SemVer, String)>,
    directory: &Path,
    replacing_external: bool,
    retained_count: usize,
) -> Result<(Vec<RegisteredPlugin>, ExternalPluginLoadReport), PluginError> {
    let Some(canonical_plugins_dir) = canonicalize_plugins_directory_if_present(directory)? else {
        return Ok((Vec::new(), ExternalPluginLoadReport::default()));
    };

    let child_paths = collect_sorted_child_paths(&canonical_plugins_dir)?;
    let mut grouped: BTreeMap<String, Vec<DiscoveredPlugin>> = BTreeMap::new();
    let mut deferred_failures: Vec<ExternalCandidateFailure> = Vec::new();
    let mut ignored_older_versions: Vec<IgnoredOlderPluginCandidate> = Vec::new();
    let mut skipped: Vec<SkippedPluginCandidate> = Vec::new();

    for path in child_paths {
        let candidate_name = path_display_name(&path);
        match discover_external_candidate_with_hint(&canonical_plugins_dir, &path) {
            Ok(Some(candidate)) => {
                let plugin_id = candidate.manifest.id.clone();
                if let Some((dev_semver, dev_version_raw)) = dev_override_versions.get(&plugin_id) {
                    if *dev_semver > candidate.version {
                        ignored_older_versions.push(IgnoredOlderPluginCandidate {
                            active_version: dev_version_raw.clone(),
                            candidate_name,
                            plugin_id,
                            superseded_error_code: None,
                            version: candidate.manifest.version,
                        });
                    }
                    continue;
                }
                let collides_with_existing = plugins.get(&plugin_id).is_some_and(|existing| {
                    if replacing_external {
                        existing.origin != PluginOrigin::External
                    } else {
                        !existing.dev_mode
                    }
                });
                let is_core_collision = excluded_core_ids.contains(&plugin_id)
                    || plugins
                        .get(&plugin_id)
                        .is_some_and(|existing| existing.origin == PluginOrigin::Core);
                if collides_with_existing || excluded_core_ids.contains(&plugin_id) {
                    let reason = if is_core_collision {
                        format!(
                            "External plugin package '{candidate_name}' cannot register built-in Core plugin ID '{plugin_id}'."
                        )
                    } else {
                        format!(
                            "External plugin package '{candidate_name}' duplicates already-registered plugin ID '{plugin_id}'."
                        )
                    };
                    skipped.push(SkippedPluginCandidate {
                        candidate_name: candidate_name.clone(),
                        error_code: PluginError::DuplicatePluginId.code(),
                        plugin_id: Some(plugin_id.clone()),
                        reason,
                        version: Some(candidate.manifest.version),
                    });
                    continue;
                }
                grouped.entry(plugin_id).or_default().push(candidate);
            }
            Ok(None) => {}
            Err(boxed) => {
                let (error, identity_hint) = *boxed;
                deferred_failures.push(ExternalCandidateFailure {
                    candidate_name,
                    error,
                    identity_hint,
                });
            }
        }
    }

    let mut entries: Vec<RegisteredPlugin> = Vec::with_capacity(grouped.len());
    let mut active_winners: BTreeMap<String, (SemVer, String)> = BTreeMap::new();

    for (plugin_id, candidates) in grouped {
        let (winner, losers) = match select_winning_package_with_losers(candidates) {
            Ok(pair) => pair,
            Err((tied_version, tied_names)) => {
                let joined_names = tied_names.join(", ");
                skipped.push(SkippedPluginCandidate {
                    candidate_name: joined_names.clone(),
                    error_code: PluginError::DuplicatePluginId.code(),
                    plugin_id: Some(plugin_id.clone()),
                    reason: format!(
                        "External plugin '{plugin_id}' has ambiguous duplicate packages at version {tied_version} ({joined_names}). Remove duplicate packages so only one remains."
                    ),
                    version: Some(tied_version),
                });
                continue;
            }
        };
        if retained_count.saturating_add(entries.len()) >= MAX_REGISTERED_PLUGINS {
            let limit_error = PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            };
            skipped.push(SkippedPluginCandidate {
                candidate_name: winner.candidate_name.clone(),
                error_code: limit_error.code(),
                plugin_id: Some(plugin_id.clone()),
                reason: format!(
                    "External plugin package '{}' ({plugin_id} {}) could not be loaded: {limit_error}",
                    winner.candidate_name, winner.manifest.version
                ),
                version: Some(winner.manifest.version),
            });
            continue;
        }
        let hash_summary = match winner.package_source.compute_sha256_summary() {
            Ok(summary) => summary,
            Err(error) => {
                skipped.push(SkippedPluginCandidate {
                    candidate_name: winner.candidate_name.clone(),
                    error_code: error.code(),
                    plugin_id: Some(plugin_id.clone()),
                    reason: format!(
                        "External plugin package '{}' ({plugin_id} {}) failed integrity hashing: {error}",
                        winner.candidate_name, winner.manifest.version
                    ),
                    version: Some(winner.manifest.version),
                });
                continue;
            }
        };
        if let Err(error) = verify_parsed_files_match_summary(
            hash_summary.as_ref(),
            &winner.parsed_file_digests,
            PluginOrigin::External,
        ) {
            skipped.push(SkippedPluginCandidate {
                candidate_name: winner.candidate_name.clone(),
                error_code: error.code(),
                plugin_id: Some(plugin_id.clone()),
                reason: format!(
                    "External plugin package '{}' ({plugin_id} {}) changed during verification: {error}",
                    winner.candidate_name, winner.manifest.version
                ),
                version: Some(winner.manifest.version),
            });
            continue;
        }
        let active_version = winner.manifest.version.clone();
        active_winners.insert(plugin_id.clone(), (winner.version, active_version.clone()));
        for loser in losers {
            ignored_older_versions.push(IgnoredOlderPluginCandidate {
                active_version: active_version.clone(),
                candidate_name: loser.candidate_name,
                plugin_id: plugin_id.clone(),
                superseded_error_code: None,
                version: loser.manifest.version,
            });
        }
        entries.push(RegisteredPlugin::new(RegisteredPluginInit {
            declarative_view_diagnostics: winner.declarative_view_diagnostics,
            declarative_views: winner.declarative_views,
            hash_summary,
            inline_wasm_bytes: None,
            manifest: winner.manifest,
            origin: PluginOrigin::External,
            package_source: winner.package_source,
            whitelist_verified: false,
        }));
    }

    for failure in deferred_failures {
        let collides_with_core = failure.identity_hint.as_ref().is_some_and(|hint| {
            excluded_core_ids.contains(&hint.id)
                || plugins
                    .get(&hint.id)
                    .is_some_and(|existing| existing.origin == PluginOrigin::Core)
        });
        let is_security_violation = collides_with_core
            || matches!(
                failure.error,
                PluginError::OriginMismatch
                    | PluginError::DuplicatePluginId
                    | PluginError::CorePluginHashMismatch
                    | PluginError::CorePluginNotWhitelisted
            )
            || failure
                .identity_hint
                .as_ref()
                .is_some_and(|hint| hint.origin == Some(PluginOrigin::Core) || hint.uses_core_only);

        if !is_security_violation {
            if let Some(hint) = &failure.identity_hint {
                let active_winner = active_winners
                    .get(&hint.id)
                    .or_else(|| dev_override_versions.get(&hint.id));
                if let Some((winner_semver, winner_raw)) = active_winner {
                    if *winner_semver > hint.version {
                        ignored_older_versions.push(IgnoredOlderPluginCandidate {
                            active_version: winner_raw.clone(),
                            candidate_name: failure.candidate_name,
                            plugin_id: hint.id.clone(),
                            superseded_error_code: Some(failure.error.code()),
                            version: hint.version_raw.clone(),
                        });
                        continue;
                    }
                }
            }
        }

        let reason = format_external_failure_reason(
            &failure.candidate_name,
            failure.identity_hint.as_ref(),
            &failure.error,
        );
        skipped.push(SkippedPluginCandidate {
            candidate_name: failure.candidate_name,
            error_code: failure.error.code(),
            plugin_id: failure.identity_hint.as_ref().map(|hint| hint.id.clone()),
            reason,
            version: failure
                .identity_hint
                .as_ref()
                .map(|hint| hint.version_raw.clone()),
        });
    }

    skipped.sort_unstable_by(|left, right| {
        (&left.candidate_name, left.error_code).cmp(&(&right.candidate_name, right.error_code))
    });
    ignored_older_versions.sort_unstable_by(|left, right| {
        (&left.plugin_id, &left.candidate_name).cmp(&(&right.plugin_id, &right.candidate_name))
    });

    let loaded_count = entries.len();
    Ok((
        entries,
        ExternalPluginLoadReport {
            ignored_older_versions,
            loaded_count,
            skipped,
        },
    ))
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

/// Selects the unique winning whitelist-verified Core package using standard `SemVer` and format precedence.
fn select_winning_verified_core(
    candidates: Vec<VerifiedCoreCandidate>,
) -> Result<VerifiedCoreCandidate, PluginError> {
    let mut best: Option<VerifiedCoreCandidate> = None;
    let mut tied_at_best = false;

    for candidate in candidates {
        let Some(current) = &best else {
            best = Some(candidate);
            continue;
        };
        let order = compare_package_precedence(&candidate.discovered, &current.discovered);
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

/// Scans `directory`, verifies Core plugin candidates in parallel against `whitelist`, resolves
/// `SemVer` winners, checks capacity against retained plugins, and stages verified entries without
/// mutating `plugins`.
fn stage_verified_core_plugins(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    directory: &Path,
    whitelist: &CorePluginWhitelist,
    excluded_ids: &[&str],
    replacing_core: bool,
) -> Result<(CorePluginLoadReport, StagedCorePlugins), PluginError> {
    let Some(canonical_plugins_dir) = canonicalize_plugins_directory_if_present(directory)? else {
        return Ok((
            CorePluginLoadReport::default(),
            StagedCorePlugins {
                entries: Vec::new(),
                excluded_core_ids: BTreeSet::new(),
            },
        ));
    };

    let child_paths = collect_sorted_child_paths(&canonical_plugins_dir)?;
    let existing_plugin_ids: BTreeSet<&str> = plugins
        .iter()
        .filter(|(_, plugin)| !replacing_core || plugin.origin != PluginOrigin::Core)
        .map(|(plugin_id, _)| plugin_id.as_str())
        .collect();
    let evaluated = evaluate_core_candidates_parallel(
        &canonical_plugins_dir,
        &child_paths,
        whitelist,
        &existing_plugin_ids,
        excluded_ids,
    );

    let mut report = CorePluginLoadReport::default();
    let mut pending_excluded_core_ids = BTreeSet::new();
    let mut grouped: BTreeMap<String, Vec<VerifiedCoreCandidate>> = BTreeMap::new();

    for outcome in evaluated {
        match outcome {
            CoreCandidateOutcome::Skipped => {}
            CoreCandidateOutcome::Rejected(rejection) => report.rejected.push(rejection),
            CoreCandidateOutcome::DuplicatePluginId => return Err(PluginError::DuplicatePluginId),
            CoreCandidateOutcome::Excluded { plugin_id } => {
                pending_excluded_core_ids.insert(plugin_id);
            }
            CoreCandidateOutcome::Verified {
                candidate,
                plugin_id,
            } => {
                grouped.entry(plugin_id).or_default().push(*candidate);
            }
        }
    }

    let mut winners = Vec::with_capacity(grouped.len());
    for (_, candidates) in grouped {
        winners.push(select_winning_verified_core(candidates)?);
    }

    let retained_count = existing_plugin_ids.len();
    if retained_count.saturating_add(winners.len()) > MAX_REGISTERED_PLUGINS {
        return Err(PluginError::RegistryLimitExceeded {
            max_plugins: MAX_REGISTERED_PLUGINS,
        });
    }

    let mut entries = Vec::with_capacity(winners.len());
    for winner in winners {
        let plugin_id = winner.discovered.manifest.id.clone();
        report.loaded_ids.push(plugin_id.clone());
        entries.push((
            plugin_id,
            RegisteredPlugin::new(RegisteredPluginInit {
                declarative_view_diagnostics: winner.discovered.declarative_view_diagnostics,
                declarative_views: winner.discovered.declarative_views,
                hash_summary: Some(winner.hash_summary),
                inline_wasm_bytes: None,
                manifest: winner.discovered.manifest,
                origin: PluginOrigin::Core,
                package_source: winner.discovered.package_source,
                whitelist_verified: true,
            }),
        ));
    }
    report.loaded_ids.sort_unstable();
    Ok((
        report,
        StagedCorePlugins {
            entries,
            excluded_core_ids: pending_excluded_core_ids,
        },
    ))
}

/// Returns true when `summary` recorded `relative_path` with a digest matching `expected_file`.
fn summary_matches_file(
    summary: &PackageHashSummary,
    relative_path: &str,
    expected_file: VerifiedPackageFile,
) -> bool {
    summary
        .file_digests
        .get(relative_path)
        .is_some_and(|hashed_file| hashed_file.matches(expected_file))
}

/// Verifies that `plugin_directory` remains a non-symlink direct child directory of
/// `canonical_plugins_dir` with matching name and pinned [`FileIdentity`].
fn verify_child_directory_contained(
    canonical_plugins_dir: &Path,
    plugin_directory: &Path,
    expected_directory_identity: FileIdentity,
) -> Result<PathBuf, PluginError> {
    let link_metadata = fs::symlink_metadata(plugin_directory)?;
    if safe_fs::is_symlink_or_reparse_point(&link_metadata)
        || !link_metadata.is_dir()
        || FileIdentity::from_metadata(&link_metadata) != expected_directory_identity
    {
        return Err(PluginError::InvalidRelativePath);
    }
    let canonical_root = fs::canonicalize(plugin_directory)?;
    if canonical_root.parent() != Some(canonical_plugins_dir)
        || !child_names_match(plugin_directory.file_name(), canonical_root.file_name())
    {
        return Err(PluginError::InvalidRelativePath);
    }
    let canonical_metadata = fs::symlink_metadata(&canonical_root)?;
    if safe_fs::is_symlink_or_reparse_point(&canonical_metadata)
        || !canonical_metadata.is_dir()
        || FileIdentity::from_metadata(&canonical_metadata) != expected_directory_identity
    {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(canonical_root)
}

/// Verifies in constant time that every manifest, ruleset, seed, or view file parsed prior to
/// hashing matches the exact bytes hashed into `hash_summary`.
fn verify_parsed_files_match_summary(
    hash_summary: Option<&PackageHashSummary>,
    parsed_file_digests: &BTreeMap<String, VerifiedPackageFile>,
    origin: PluginOrigin,
) -> Result<(), PluginError> {
    if parsed_file_digests.is_empty() {
        return Ok(());
    }
    let Some(summary) = hash_summary else {
        return Err(safe_fs::integrity_mismatch_error(origin));
    };
    for (relative_path, expected_file) in parsed_file_digests {
        if !summary_matches_file(summary, relative_path, *expected_file) {
            return Err(safe_fs::integrity_mismatch_error(origin));
        }
    }
    Ok(())
}

/// Evaluates one Core plugin candidate path (manifest parse, whitelist SHA-256 verification,
/// origin/exclusion checks, and pinned asset loading) without mutating shared registry state.
fn evaluate_core_candidate(
    canonical_plugins_dir: &Path,
    path: &Path,
    whitelist: &CorePluginWhitelist,
    existing_plugin_ids: &BTreeSet<&str>,
    excluded_ids: &[&str],
) -> CoreCandidateOutcome {
    if let Some(excluded_id) = match_excluded_candidate_id(path, excluded_ids) {
        if whitelist.expected_hash(&excluded_id).is_some() {
            if existing_plugin_ids.contains(excluded_id.as_str()) {
                return CoreCandidateOutcome::DuplicatePluginId;
            }
            return CoreCandidateOutcome::Excluded {
                plugin_id: excluded_id,
            };
        }
    }

    let candidate_name = path_display_name(path);
    let raw = match read_raw_candidate_manifest(canonical_plugins_dir, path) {
        Ok(Some(raw)) => raw,
        Ok(None) => return CoreCandidateOutcome::Skipped,
        Err(error) => {
            return CoreCandidateOutcome::Rejected(whitelist::rejected_core_plugin(
                &candidate_name,
                &error,
            ));
        }
    };

    let hash_summary = match whitelist::verify_core_candidate(&raw.manifest.id, whitelist, || {
        raw.package_source.compute_sha256_summary()
    }) {
        Ok(summary) => summary,
        Err(rejection) => return CoreCandidateOutcome::Rejected(rejection),
    };

    if !summary_matches_file(&hash_summary, PLUGIN_MANIFEST_FILE_NAME, raw.manifest_file) {
        return CoreCandidateOutcome::Rejected(whitelist::rejected_core_plugin(
            &raw.manifest.id,
            &PluginError::CorePluginHashMismatch,
        ));
    }
    if raw.manifest.origin != PluginOrigin::Core {
        return CoreCandidateOutcome::Rejected(whitelist::rejected_core_plugin(
            &raw.manifest.id,
            &PluginError::OriginMismatch,
        ));
    }
    if existing_plugin_ids.contains(raw.manifest.id.as_str()) {
        return CoreCandidateOutcome::DuplicatePluginId;
    }
    if is_excluded_manifest(&raw.manifest, excluded_ids) {
        return CoreCandidateOutcome::Excluded {
            plugin_id: raw.manifest.id,
        };
    }

    let plugin_id = raw.manifest.id.clone();
    match finalize_candidate_assets(raw, Some((&hash_summary, PluginOrigin::Core))) {
        Ok(discovered) => CoreCandidateOutcome::Verified {
            candidate: Box::new(VerifiedCoreCandidate {
                discovered,
                hash_summary,
            }),
            plugin_id,
        },
        Err(error) => {
            CoreCandidateOutcome::Rejected(whitelist::rejected_core_plugin(&plugin_id, &error))
        }
    }
}

/// Evaluates sorted Core plugin candidate paths concurrently using a bounded `std::thread::scope`
/// work-stealing index while returning outcomes in the exact deterministic `child_paths` order.
fn evaluate_core_candidates_parallel(
    canonical_plugins_dir: &Path,
    child_paths: &[PathBuf],
    whitelist: &CorePluginWhitelist,
    existing_plugin_ids: &BTreeSet<&str>,
    excluded_ids: &[&str],
) -> Vec<CoreCandidateOutcome> {
    let worker_count = resolve_core_verification_worker_count(child_paths.len());
    if worker_count <= 1 {
        return child_paths
            .iter()
            .map(|path| {
                evaluate_core_candidate(
                    canonical_plugins_dir,
                    path,
                    whitelist,
                    existing_plugin_ids,
                    excluded_ids,
                )
            })
            .collect();
    }

    let next_index = AtomicUsize::new(0);
    let mut indexed_results: Vec<(usize, CoreCandidateOutcome)> =
        Vec::with_capacity(child_paths.len());
    thread::scope(|scope| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let next_ref = &next_index;
            handles.push(scope.spawn(move || {
                let mut local = Vec::new();
                loop {
                    let index = next_ref.fetch_add(1, AtomicOrdering::Relaxed);
                    let Some(path) = child_paths.get(index) else {
                        break;
                    };
                    let outcome = evaluate_core_candidate(
                        canonical_plugins_dir,
                        path,
                        whitelist,
                        existing_plugin_ids,
                        excluded_ids,
                    );
                    local.push((index, outcome));
                }
                local
            }));
        }
        for handle in handles {
            if let Ok(local_batch) = handle.join() {
                indexed_results.extend(local_batch);
            }
        }
    });
    indexed_results.sort_unstable_by_key(|(index, _)| *index);
    indexed_results
        .into_iter()
        .map(|(_, outcome)| outcome)
        .collect()
}

/// Computes the bounded scoped worker thread count for Core plugin verification.
fn resolve_core_verification_worker_count(candidate_count: usize) -> usize {
    if candidate_count <= 1 {
        return candidate_count;
    }
    let available = thread::available_parallelism().map_or(2, std::num::NonZeroUsize::get);
    candidate_count
        .min(available)
        .min(MAX_CORE_VERIFICATION_WORKERS)
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn verify_child_directory_contained_rejects_outside_and_sibling_symlinks() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicU64, Ordering};

        use super::*;

        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-discovery-containment-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&root);
        let plugins_dir = root.join("plugins");
        let real_child = plugins_dir.join("alpha");
        let sibling_child = plugins_dir.join("beta");
        let outside_dir = root.join("outside");
        fs::create_dir_all(&real_child).expect("mkdir alpha");
        fs::create_dir_all(&sibling_child).expect("mkdir beta");
        fs::create_dir_all(&outside_dir).expect("mkdir outside");

        let canonical_plugins = fs::canonicalize(&plugins_dir).expect("canonical plugins");
        let real_metadata = fs::symlink_metadata(&real_child).expect("alpha metadata");
        let real_identity = FileIdentity::from_metadata(&real_metadata);
        let verified =
            verify_child_directory_contained(&canonical_plugins, &real_child, real_identity)
                .expect("real child must verify");
        assert_eq!(
            verified,
            fs::canonicalize(&real_child).expect("canonical alpha")
        );

        // Symlink pointing outside plugins_dir must be rejected.
        let outside_link = plugins_dir.join("escape-link");
        symlink(&outside_dir, &outside_link).expect("symlink outside");
        assert!(matches!(
            verify_child_directory_contained(&canonical_plugins, &outside_link, real_identity),
            Err(PluginError::InvalidRelativePath)
        ));

        // Symlink pointing to a sibling inside plugins_dir must also be rejected.
        let sibling_link = plugins_dir.join("sibling-link");
        symlink(&sibling_child, &sibling_link).expect("symlink sibling");
        assert!(matches!(
            verify_child_directory_contained(&canonical_plugins, &sibling_link, real_identity),
            Err(PluginError::InvalidRelativePath)
        ));

        // Wrong expected FileIdentity on a real child must be rejected.
        let sibling_metadata = fs::symlink_metadata(&sibling_child).expect("beta metadata");
        let sibling_identity = FileIdentity::from_metadata(&sibling_metadata);
        assert!(matches!(
            verify_child_directory_contained(&canonical_plugins, &real_child, sibling_identity),
            Err(PluginError::InvalidRelativePath)
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parallel_core_plugin_verification_preserves_deterministic_loaded_and_rejected_order() {
        use std::sync::atomic::{AtomicU64, Ordering};

        use super::*;

        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-discovery-parallel-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&root);
        let plugins_dir = root.join("plugins");
        fs::create_dir_all(&plugins_dir).expect("mkdir plugins");

        let valid_ids = ["alpha-core", "beta-core", "gamma-core", "delta-core"];
        let mut whitelist_entries = Vec::new();
        for (index, plugin_id) in valid_ids.iter().enumerate() {
            let dir = plugins_dir.join(plugin_id);
            fs::create_dir_all(dir.join("ui")).expect("mkdir plugin ui");
            let manifest = format!(
                concat!(
                    "NOM 1.0.0\n\n",
                    "plugin 4pArAl000{index} 2026-12-27T00:00:00Z {{\n",
                    "    plugin_spec 0.5.0\n",
                    "    id {plugin_id}\n",
                    "    name \"Core {plugin_id}\"\n",
                    "    version 0.1.0\n",
                    "    description \"Parallel verification fixture.\"\n",
                    "    origin core\n",
                    "    required true\n",
                    "}}\n"
                ),
                index = index,
                plugin_id = plugin_id
            );
            fs::write(dir.join("plugin.nom"), manifest).expect("write plugin.nom");
            fs::write(
                dir.join("ui/entry.js"),
                format!("export const id = \"{plugin_id}\";\n"),
            )
            .expect("write ui entry");
            let source =
                PluginPackageSource::Directory(fs::canonicalize(&dir).expect("canonical dir"));
            let digest = source
                .compute_sha256_summary()
                .expect("hash valid plugin")
                .expect("directory summary")
                .package_sha256;
            whitelist_entries.push(((*plugin_id).to_owned(), digest));
        }

        // Add two invalid/unwhitelisted candidates interleaved alphabetically.
        let bad_dir = plugins_dir.join("bad-unwhitelisted");
        fs::create_dir_all(&bad_dir).expect("mkdir bad");
        fs::write(
            bad_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 4bAdUnWh01 2026-12-27T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id bad-unwhitelisted\n",
                "    name \"Bad\"\n",
                "    version 0.1.0\n",
                "    description \"Not in whitelist.\"\n",
                "    origin core\n",
                "    required false\n",
                "}\n"
            ),
        )
        .expect("write bad manifest");

        let broken_dir = plugins_dir.join("zzz-broken");
        fs::create_dir_all(&broken_dir).expect("mkdir broken");
        fs::write(broken_dir.join("plugin.nom"), "not valid nom").expect("write corrupt manifest");

        let mut whitelist = CorePluginWhitelist::new();
        for (plugin_id, digest) in whitelist_entries {
            whitelist
                .insert(plugin_id, digest)
                .expect("insert whitelist entry");
        }
        let mut plugins = BTreeMap::new();
        let mut excluded_core_ids = BTreeSet::new();
        let report = load_core_plugins_dir_verified(
            &mut plugins,
            &mut excluded_core_ids,
            &plugins_dir,
            &whitelist,
            &[],
        )
        .expect("load_core_plugins_dir_verified");

        assert_eq!(
            report.loaded_ids,
            vec!["alpha-core", "beta-core", "delta-core", "gamma-core"],
            "loaded Core plugin IDs must remain sorted deterministically"
        );
        let rejected_ids: Vec<&str> = report
            .rejected
            .iter()
            .map(|entry| entry.plugin_id.as_str())
            .collect();
        assert_eq!(
            rejected_ids,
            vec!["bad-unwhitelisted", "zzz-broken"],
            "rejected candidates must preserve deterministic sorted directory order"
        );
        assert_eq!(plugins.len(), 4);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn load_and_prepare_reload_verified_share_parallel_behavior_and_origin_collision_rules() {
        use std::sync::atomic::{AtomicU64, Ordering};

        use super::*;

        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-discovery-parity-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&root);
        let plugins_dir = root.join("plugins");
        fs::create_dir_all(&plugins_dir).expect("mkdir plugins");

        let mut whitelist = CorePluginWhitelist::new();
        for (index, (plugin_id, required)) in [
            ("alpha-core", true),
            ("beta-core", false),
            ("gamma-core", false),
        ]
        .iter()
        .enumerate()
        {
            let dir = plugins_dir.join(plugin_id);
            fs::create_dir_all(dir.join("ui")).expect("mkdir plugin ui");
            let manifest = format!(
                concat!(
                    "NOM 1.0.0\n\n",
                    "plugin 4pArIt000{index} 2026-12-27T00:00:00Z {{\n",
                    "    plugin_spec 0.5.0\n",
                    "    id {plugin_id}\n",
                    "    name \"Core {plugin_id}\"\n",
                    "    version 0.2.0\n",
                    "    description \"Verified parity fixture.\"\n",
                    "    origin core\n",
                    "    required {required}\n",
                    "}}\n"
                ),
                index = index,
                plugin_id = plugin_id,
                required = required,
            );
            fs::write(dir.join("plugin.nom"), manifest).expect("write manifest");
            fs::write(dir.join("ui/index.js"), b"export default {};\n").expect("write ui");
            let source =
                PluginPackageSource::Directory(fs::canonicalize(&dir).expect("canonical dir"));
            let digest = source
                .compute_sha256_summary()
                .expect("hash core fixture")
                .expect("directory summary")
                .package_sha256;
            whitelist
                .insert((*plugin_id).to_owned(), digest)
                .expect("insert whitelist");
        }

        // Add an unwhitelisted Core candidate to confirm rejected report parity.
        let rogue_dir = plugins_dir.join("rogue-core");
        fs::create_dir_all(&rogue_dir).expect("mkdir rogue");
        fs::write(
            rogue_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 4rOgUe0001 2026-12-27T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id rogue-core\n",
                "    name \"Rogue\"\n",
                "    version 0.1.0\n",
                "    description \"Unwhitelisted.\"\n",
                "    origin core\n",
                "    required false\n",
                "}\n"
            ),
        )
        .expect("write rogue manifest");

        let excluded = &["beta-core"];
        let mut loaded_plugins = BTreeMap::new();
        let mut loaded_excluded = BTreeSet::new();
        let load_report = load_core_plugins_dir_verified(
            &mut loaded_plugins,
            &mut loaded_excluded,
            &plugins_dir,
            &whitelist,
            excluded,
        )
        .expect("initial verified load");

        let (reload_report, staged) = prepare_core_plugins_reload_verified(
            &BTreeMap::new(),
            &plugins_dir,
            &whitelist,
            excluded,
        )
        .expect("empty-state verified reload prepare");

        assert_eq!(load_report, reload_report);
        assert_eq!(loaded_excluded, staged.excluded_core_ids);
        let staged_ids: Vec<&str> = staged.entries.iter().map(|(id, _)| id.as_str()).collect();
        let loaded_ids: Vec<&str> = loaded_plugins.keys().map(String::as_str).collect();
        assert_eq!(loaded_ids, staged_ids);
        assert_eq!(loaded_ids, vec!["alpha-core", "gamma-core"]);
        assert!(loaded_excluded.contains("beta-core"));
        assert_eq!(load_report.rejected.len(), 1);
        assert_eq!(load_report.rejected[0].plugin_id, "rogue-core");

        // Reloading over already-loaded Core plugins succeeds in prepare_core_plugins_reload_verified
        // while load_core_plugins_dir_verified rejects duplicate Core IDs.
        let (reloaded_report, reloaded_staged) = prepare_core_plugins_reload_verified(
            &loaded_plugins,
            &plugins_dir,
            &whitelist,
            excluded,
        )
        .expect("reload over existing Core plugins must succeed");
        assert_eq!(reloaded_report, load_report);
        assert_eq!(reloaded_staged.entries.len(), 2);

        let mut duplicate_excluded = BTreeSet::new();
        let duplicate_load = load_core_plugins_dir_verified(
            &mut loaded_plugins,
            &mut duplicate_excluded,
            &plugins_dir,
            &whitelist,
            excluded,
        );
        assert!(
            matches!(duplicate_load, Err(PluginError::DuplicatePluginId)),
            "incremental load must reject existing Core plugin IDs"
        );

        // Colliding with an existing External plugin ID must fail in BOTH paths.
        let (external_manifest, _) = parser::parse_plugin_manifest_with_version(concat!(
            "NOM 1.0.0\n\n",
            "plugin 4eXtCoLl01 2026-12-27T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id alpha-core\n",
            "    name \"External Collision\"\n",
            "    version 0.1.0\n",
            "    description \"External plugin colliding with Core ID.\"\n",
            "    origin external\n",
            "}\n"
        ))
        .expect("parse external manifest");
        let mut with_external = BTreeMap::new();
        with_external.insert(
            "alpha-core".to_owned(),
            RegisteredPlugin::new(RegisteredPluginInit {
                declarative_view_diagnostics: Vec::new(),
                declarative_views: Vec::new(),
                hash_summary: None,
                inline_wasm_bytes: None,
                manifest: external_manifest,
                origin: PluginOrigin::External,
                package_source: PluginPackageSource::Inline,
                whitelist_verified: false,
            }),
        );

        assert!(
            matches!(
                prepare_core_plugins_reload_verified(
                    &with_external,
                    &plugins_dir,
                    &whitelist,
                    excluded
                ),
                Err(PluginError::DuplicatePluginId)
            ),
            "verified reload must fail on collision with External plugin"
        );
        let mut external_excluded = BTreeSet::new();
        assert!(
            matches!(
                load_core_plugins_dir_verified(
                    &mut with_external,
                    &mut external_excluded,
                    &plugins_dir,
                    &whitelist,
                    excluded
                ),
                Err(PluginError::DuplicatePluginId)
            ),
            "verified load must fail on collision with External plugin"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn path_display_name_strips_control_and_bidi_characters_and_preserves_tied_losers() {
        use super::*;

        assert_eq!(
            path_display_name(Path::new("/vault/plugins/evil\n\u{202E}plugin.nomp")),
            "evilplugin.nomp"
        );
        assert_eq!(
            path_display_name(Path::new("/vault/plugins/\n\r")),
            "<unknown>"
        );

        let build_candidate = |name: &str, version: &str| {
            let source = format!(
                "NOM 1.0.0\n\nplugin 9tIeLoS001 2026-12-30T00:00:00Z {{\n    plugin_spec 0.5.0\n    id demo-tie\n    name \"Demo\"\n    version {version}\n    origin external\n}}\n"
            );
            let (manifest, parsed_version) =
                parser::parse_plugin_manifest_with_version(&source).expect("parse manifest");
            DiscoveredPlugin {
                candidate_name: name.to_owned(),
                declarative_view_diagnostics: Vec::new(),
                declarative_views: Vec::new(),
                manifest,
                package_source: PluginPackageSource::Inline,
                parsed_file_digests: BTreeMap::new(),
                version: parsed_version,
            }
        };

        // Two tied lower candidates followed by a strictly higher winner must preserve BOTH losers.
        let (winner, losers) = select_winning_package_with_losers(vec![
            build_candidate("demo-0.21.0-a.nomp", "0.21.0"),
            build_candidate("demo-0.21.0-b.nomp", "0.21.0"),
            build_candidate("demo-0.22.0.nomp", "0.22.0"),
        ])
        .expect("higher 0.22.0 must resolve lower 0.21.0 tie");
        assert_eq!(winner.candidate_name, "demo-0.22.0.nomp");
        let mut loser_names: Vec<String> =
            losers.into_iter().map(|item| item.candidate_name).collect();
        loser_names.sort_unstable();
        assert_eq!(
            loser_names,
            vec![
                "demo-0.21.0-a.nomp".to_owned(),
                "demo-0.21.0-b.nomp".to_owned(),
            ]
        );
    }

    #[test]
    fn older_spec_external_package_declaring_sync_manage_lands_in_skipped_not_ignored() {
        use std::sync::atomic::{AtomicU64, Ordering};

        use super::*;

        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-discovery-sync-manage-skip-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&root);
        let plugins_dir = root.join("external");
        fs::create_dir_all(plugins_dir.join("demo-old")).expect("mkdir old");
        fs::create_dir_all(plugins_dir.join("demo-new")).expect("mkdir new");

        // Older-spec 0.4.0 external package requesting Core-only `sync:manage`.
        fs::write(
            plugins_dir.join("demo-old").join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 5sYnCsKp01 2026-12-30T00:00:00Z {\n",
                "    plugin_spec 0.4.0\n",
                "    id sync-demo\n",
                "    name \"Sync demo\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    permissions file:read sync:manage\n",
                "}\n"
            ),
        )
        .expect("write older manifest");

        // Newer valid 0.5.0 external package with the same plugin ID.
        fs::write(
            plugins_dir.join("demo-new").join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 5sYnCsKp02 2026-12-30T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id sync-demo\n",
                "    name \"Sync demo\"\n",
                "    version 0.2.0\n",
                "    origin external\n",
                "    permissions file:read\n",
                "}\n"
            ),
        )
        .expect("write newer manifest");

        let mut plugins = BTreeMap::new();
        let excluded_core_ids = BTreeSet::new();
        let report =
            load_external_plugins_dir_resilient(&mut plugins, &excluded_core_ids, &plugins_dir)
                .expect("resilient external load");

        assert_eq!(report.loaded_count, 1);
        assert!(plugins.contains_key("sync-demo"));
        assert_eq!(
            report.ignored_older_versions,
            Vec::new(),
            "older-spec package with Core-only sync:manage must not be silently ignored"
        );
        assert_eq!(report.skipped.len(), 1);
        assert_eq!(report.skipped[0].candidate_name, "demo-old");
        assert_eq!(report.skipped[0].plugin_id.as_deref(), Some("sync-demo"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prepare_core_plugins_reload_excluding_skips_before_manifest_parse_and_hashes_in_parallel() {
        use std::sync::atomic::{AtomicU64, Ordering};

        use crate::registry::PluginRegistry;
        use crate::security::PluginTrustPolicy;

        use super::*;

        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-discovery-prep-excl-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&root);
        let plugins_dir = root.join("core");
        fs::create_dir_all(&plugins_dir).expect("mkdir core");

        let mut whitelist = CorePluginWhitelist::new();
        for (index, plugin_id) in [
            "core-alpha",
            "core-beta",
            "core-delta",
            "core-gamma",
            "core-omega",
        ]
        .iter()
        .enumerate()
        {
            let dir = plugins_dir.join(plugin_id);
            fs::create_dir_all(dir.join("ui")).expect("mkdir ui");
            fs::write(
                dir.join("plugin.nom"),
                format!(
                    concat!(
                        "NOM 1.0.0\n\n",
                        "plugin 5pRePx000{index} 2026-12-30T00:00:00Z {{\n",
                        "    plugin_spec 0.5.0\n",
                        "    id {plugin_id}\n",
                        "    name \"Core {plugin_id}\"\n",
                        "    version 0.1.0\n",
                        "    origin core\n",
                        "}}\n"
                    ),
                    index = index,
                    plugin_id = plugin_id
                ),
            )
            .expect("write manifest");
            fs::write(
                dir.join("ui").join("main.js"),
                format!("export const pluginId = \"{plugin_id}\";\n"),
            )
            .expect("write main.js");
            let source =
                PluginPackageSource::Directory(fs::canonicalize(&dir).expect("canonical dir"));
            let digest = source
                .compute_sha256_summary()
                .expect("hash core plugin")
                .expect("directory summary")
                .package_sha256;
            whitelist
                .insert((*plugin_id).to_owned(), digest)
                .expect("insert whitelist");
        }

        // Corrupt the excluded candidate's plugin.nom so any manifest parse/scan/hash would fail.
        let skipped_dir = plugins_dir.join("app-skipped");
        fs::create_dir_all(&skipped_dir).expect("mkdir app-skipped");
        fs::write(skipped_dir.join("plugin.nom"), "<<< CORRUPT NOT NOM >>>")
            .expect("write corrupt excluded manifest");
        let valid_dummy_sha = "0".repeat(64);
        whitelist
            .insert("app-skipped".to_owned(), valid_dummy_sha)
            .expect("insert excluded id into whitelist");

        // 1. Unverified prepare_core_plugins_reload_excluding skips `app-skipped` before parse
        //    and hashes all 5 remaining plugins across parallel scoped workers.
        let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
        let prepared_unverified = registry
            .prepare_core_plugins_reload_excluding(&plugins_dir, None, &["app-*"])
            .expect("unverified reload excluding corrupt app-skipped must succeed");
        assert_eq!(prepared_unverified.loaded_count(), 5);
        assert_eq!(
            prepared_unverified.report().loaded_ids,
            vec![
                "core-alpha".to_owned(),
                "core-beta".to_owned(),
                "core-delta".to_owned(),
                "core-gamma".to_owned(),
                "core-omega".to_owned(),
            ]
        );
        let applied_report = registry
            .try_apply_prepared_core_plugins_reload(prepared_unverified)
            .expect("apply unverified prepared reload");
        assert_eq!(applied_report.loaded_ids.len(), 5);
        assert!(registry.is_known_core_plugin("app-skipped"));

        // 2. Verified prepare_core_plugins_reload_excluding also skips whitelisted `app-skipped`
        //    before manifest parsing/hashing without recording it in `report.rejected`.
        let prepared_verified = registry
            .prepare_core_plugins_reload_excluding(&plugins_dir, Some(&whitelist), &["app-*"])
            .expect("verified reload excluding whitelisted app-skipped must succeed");
        assert_eq!(prepared_verified.loaded_count(), 5);
        assert_eq!(prepared_verified.report().rejected, Vec::new());

        // 3. prepare_core_plugins_reload delegates with excluded_ids = &[], so corrupt app-skipped
        //    IS parsed and rejected/errored when not excluded.
        assert!(
            registry
                .prepare_core_plugins_reload(&plugins_dir, None)
                .is_err(),
            "prepare_core_plugins_reload without exclusions must parse app-skipped and fail"
        );
        let verified_no_excl = registry
            .prepare_core_plugins_reload(&plugins_dir, Some(&whitelist))
            .expect(
                "verified prepare without exclusions isolates corrupt app-skipped into rejected",
            );
        assert_eq!(verified_no_excl.loaded_count(), 5);
        assert_eq!(verified_no_excl.report().rejected.len(), 1);
        assert_eq!(
            verified_no_excl.report().rejected[0].plugin_id,
            "app-skipped"
        );

        // 4. load_plugins_from_dir also skips excluded candidate and hashes >= 4 winners in parallel.
        let mut fresh_plugins = BTreeMap::new();
        let mut fresh_excluded = BTreeSet::new();
        let loaded_count = load_plugins_from_dir(
            &mut fresh_plugins,
            &mut fresh_excluded,
            &plugins_dir,
            PluginOrigin::Core,
            &["app-*"],
        )
        .expect("load_plugins_from_dir with parallel hashing must succeed");
        assert_eq!(loaded_count, 5);
        assert!(fresh_excluded.contains("app-skipped"));
        let loaded_keys: Vec<&str> = fresh_plugins.keys().map(String::as_str).collect();
        assert_eq!(
            loaded_keys,
            vec![
                "core-alpha",
                "core-beta",
                "core-delta",
                "core-gamma",
                "core-omega"
            ]
        );

        let _ = fs::remove_dir_all(&root);
    }
}
