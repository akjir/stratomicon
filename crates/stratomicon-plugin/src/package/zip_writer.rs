// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic pure-Rust `.nomp` PKWARE ZIP archive writer and canonical runtime file scanner
//! matching [`crate::NompArchive`] reader invariants.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, DirEntry, File, OpenOptions};
use std::io::{BufWriter, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};

use flate2::write::DeflateEncoder;
use flate2::{Compression, Crc};
use serde::Serialize;
use stratomicon_library::semver::SemVer;
use stratomicon_library::{CanonicalDigestHasher, PLUGIN_PACKAGE_HASH_DOMAIN};

use crate::error::PluginError;
use crate::manifest::parser;
use crate::manifest::paths;
use crate::manifest::types::{PluginManifest, MAX_MANIFEST_BYTES, PLUGIN_MANIFEST_FILE_NAME};
use crate::package::archive::{
    self, NompArchive, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES, MAX_ARCHIVE_UNCOMPRESSED_BYTES,
};
use crate::package::safe_fs::{
    self, FileIdentity, PackageHashSummary, RegularFileOpenPolicy, VerifiedPackageFile,
};

/// Canonical top-level runtime asset directories retained when `PackOptions::canonical_runtime_only` is set.
const CANONICAL_RUNTIME_TOP_DIRS: &[&str] =
    &["assets", "rulesets", "seeds", "ui", "vendor", "views"];

/// Fixed byte length of a PKWARE ZIP Central Directory file header.
const CENTRAL_DIRECTORY_HEADER_LENGTH: usize = 46;

/// Little-endian signature of a ZIP Central Directory file header (`PK\x01\x02`).
const CENTRAL_DIRECTORY_SIGNATURE: u32 = 0x0201_4B50;

/// ZIP compression method `8` (RFC 1951 raw DEFLATE).
const COMPRESSION_DEFLATE: u16 = 8;

/// Deterministic MS-DOS date stamp encoding `2026-01-01` (`((2026 - 1980) << 9) | (1 << 5) | 1`).
const DETERMINISTIC_DOS_DATE: u16 = 0x5C21;

/// Deterministic MS-DOS time stamp encoding `00:00:00`.
const DETERMINISTIC_DOS_TIME: u16 = 0x0000;

/// Fixed byte length of a ZIP End of Central Directory record.
const EOCD_LENGTH: usize = 22;

/// Little-endian signature of a ZIP End of Central Directory record (`PK\x05\x06`).
const EOCD_SIGNATURE: u32 = 0x0605_4B50;

/// General purpose bit flag indicating UTF-8 encoded entry filenames (`EFS`).
const FLAG_UTF8: u16 = 0x0800;

/// Maximum initial buffer reservation when reading a single source file (64 KiB).
const INITIAL_READ_RESERVE_BYTES: usize = 64 * 1024;

/// Fixed byte length of a PKWARE ZIP Local File Header.
const LOCAL_FILE_HEADER_LENGTH: usize = 30;

/// Little-endian signature of a ZIP Local File Header (`PK\x03\x04`).
const LOCAL_FILE_HEADER_SIGNATURE: u32 = 0x0403_4B50;

/// Maximum total directory entries inspected during a single pack scan to bound traversal work.
const MAX_SCANNED_PACK_ENTRIES: usize = MAX_ARCHIVE_ENTRIES * 8;

/// POSIX regular file mode (`0o100644`) shifted into the upper 16 bits of ZIP external attributes.
const POSIX_REGULAR_FILE_ATTRIBUTES: u32 = 0o100_644_u32 << 16;

/// Monotonic sequence counter diversifying sibling temporary `.nomp` filenames within one process.
static TEMP_PACK_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// ZIP `version_made_by` combining Unix host system (`3`) and PKWARE spec version `2.0` (`20`).
const VERSION_MADE_BY_UNIX: u16 = 0x0314;

/// ZIP `version_needed_to_extract` for DEFLATE entries (`2.0`).
const VERSION_NEEDED_DEFLATE: u16 = 20;

/// Configuration options controlling which files are collected when scanning or packing a plugin
/// directory.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct PackOptions {
    /// When `true`, includes only canonical runtime files (`plugin.nom`, root `*.wasm`,
    /// `assets/`, `rulesets/`, `seeds/`, `ui/`, `vendor/`, `views/`, plus files and top-level
    /// directories explicitly referenced in `plugin.nom`), cleanly excluding repository development
    /// trees such as `.git/`, `.github/`, `docs/`, `scripts/`, `types/`, `dist/`, and `jsconfig.json`.
    pub canonical_runtime_only: bool,
}

/// Deterministic report describing a packaged and round-trip verified `.nomp` plugin archive.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPackReport {
    /// Total `.nomp` archive size in bytes on disk.
    pub compressed_bytes: u64,
    /// Number of regular runtime files written into the `.nomp` archive.
    pub file_count: usize,
    /// Output filesystem path of the written `.nomp` archive.
    pub output_path: String,
    /// Canonical `stratomicon-plugin-sha256-v1` lowercase hexadecimal digest verified on round-trip.
    pub package_sha256: String,
    /// Validated `plugin.nom` plugin identifier.
    pub plugin_id: String,
    /// Validated `plugin.nom` Semantic Versioning 2.0.0 version string.
    pub plugin_version: String,
    /// Cumulative uncompressed byte length across all packed runtime files.
    pub uncompressed_bytes: u64,
}

/// Manifest-referenced runtime files and top-level directories allowed under canonical filtering.
#[derive(Clone, Debug)]
pub(crate) struct ManifestRuntimeAllowlist {
    referenced_root_files: BTreeSet<String>,
    referenced_top_dirs: BTreeSet<String>,
}

impl ManifestRuntimeAllowlist {
    /// Extracts all runtime paths declared in `manifest` into root-file and top-directory allowlists.
    pub(crate) fn from_manifest(manifest: &PluginManifest) -> Self {
        let mut referenced_root_files = BTreeSet::new();
        let mut referenced_top_dirs = BTreeSet::new();
        let mut record = |raw_path: &str| {
            if let Some((top_dir, _)) = raw_path.split_once('/') {
                referenced_top_dirs.insert(top_dir.to_owned());
            } else {
                referenced_root_files.insert(raw_path.to_owned());
            }
        };

        if let Some(ui) = &manifest.ui {
            record(&ui.entry);
            if let Some(styles) = &ui.styles {
                record(styles);
            }
        }
        for slot in &manifest.ui_slots {
            if let Some(entry) = &slot.entry {
                record(entry);
            }
            if let Some(styles) = &slot.styles {
                record(styles);
            }
        }
        for ruleset in &manifest.rulesets {
            record(&ruleset.path);
        }
        for view in &manifest.views {
            record(&view.path);
        }
        for seed in &manifest.vault_seeds {
            record(&seed.source);
        }
        if let Some(wasm) = &manifest.wasm {
            record(&wasm.path);
        }

        Self {
            referenced_root_files,
            referenced_top_dirs,
        }
    }

    /// Returns true when a validated normalized relative path belongs to the canonical runtime tree.
    pub(crate) fn allows_relative_path(&self, normalized_relative_path: &str) -> bool {
        if let Some((top_dir, _)) = normalized_relative_path.split_once('/') {
            self.allows_top_dir(top_dir)
        } else {
            self.allows_top_file(normalized_relative_path)
        }
    }

    /// Returns true when a top-level directory `name` belongs to the canonical runtime tree.
    fn allows_top_dir(&self, name: &str) -> bool {
        CANONICAL_RUNTIME_TOP_DIRS.contains(&name) || self.referenced_top_dirs.contains(name)
    }

    /// Returns true when a top-level file `name` belongs to the canonical runtime tree.
    fn allows_top_file(&self, name: &str) -> bool {
        name == PLUGIN_MANIFEST_FILE_NAME
            || paths::has_non_empty_extension(name, ".wasm")
            || self.referenced_root_files.contains(name)
    }
}

/// Case-folding path collision tracker mirroring `zip_codec` Central Directory rules.
struct PackPathTracker {
    lowercase_dirs: HashMap<String, String>,
    lowercase_files: HashSet<String>,
}

impl PackPathTracker {
    /// Creates an empty collision tracker.
    fn new() -> Self {
        Self {
            lowercase_dirs: HashMap::new(),
            lowercase_files: HashSet::new(),
        }
    }

    /// Records a directory path and rejects file-vs-directory or case-conflicting collisions.
    fn record_directory(&mut self, relative_path: &str) -> Result<(), PluginError> {
        let folded = relative_path.to_ascii_lowercase();
        if self.lowercase_files.contains(&folded) {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory contains conflicting file and directory paths".into(),
            });
        }
        self.record_directory_spelling(relative_path, &folded)
    }

    /// Records a regular file path and all implicit ancestor directories, rejecting duplicates
    /// and case-colliding spellings.
    fn record_file(&mut self, relative_path: &str) -> Result<(), PluginError> {
        let folded = relative_path.to_ascii_lowercase();
        if self.lowercase_dirs.contains_key(&folded) || !self.lowercase_files.insert(folded.clone())
        {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory contains duplicate or case-colliding entry paths".into(),
            });
        }
        for (index, byte) in folded.bytes().enumerate() {
            if byte != b'/' {
                continue;
            }
            let Some(folded_ancestor) = folded.get(..index) else {
                return Err(PluginError::InvalidRelativePath);
            };
            let Some(original_ancestor) = relative_path.get(..index) else {
                return Err(PluginError::InvalidRelativePath);
            };
            if self.lowercase_files.contains(folded_ancestor) {
                return Err(PluginError::InvalidArchive {
                    reason: "plugin directory contains conflicting file and directory paths".into(),
                });
            }
            self.record_directory_spelling(original_ancestor, folded_ancestor)?;
        }
        Ok(())
    }

    /// Records canonical original casing for `folded_dir` or rejects case-conflicting spellings.
    fn record_directory_spelling(
        &mut self,
        original_dir: &str,
        folded_dir: &str,
    ) -> Result<(), PluginError> {
        if let Some(existing) = self.lowercase_dirs.get(folded_dir) {
            if existing != original_dir {
                return Err(PluginError::InvalidArchive {
                    reason: "plugin directory contains case-conflicting directory paths".into(),
                });
            }
            return Ok(());
        }
        self.lowercase_dirs
            .insert(folded_dir.to_owned(), original_dir.to_owned());
        Ok(())
    }
}

/// Mutable state maintained while walking a plugin directory for packaging or validation.
struct PackScanState {
    allowlist: ManifestRuntimeAllowlist,
    collected: Vec<ScannedPackFile>,
    options: PackOptions,
    path_tracker: PackPathTracker,
    pending: Vec<(String, PathBuf)>,
    scanned_entries: usize,
    total_declared_bytes: u64,
}

/// Verified regular file discovered during plugin directory scanning.
struct ScannedPackFile {
    canonical_path: PathBuf,
    identity: FileIdentity,
    relative_path: String,
}

/// RAII cleanup guard deleting a sibling temporary `.nomp` file unless explicitly disarmed.
struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    /// Creates an armed cleanup guard for `path`.
    const fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    /// Disarms the guard after atomic rename succeeds.
    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// Metadata recorded per written ZIP entry to emit the Central Directory deterministically.
struct ZipCentralRecord {
    archive_name: Vec<u8>,
    compressed_size: u32,
    crc32: u32,
    local_header_offset: u32,
    uncompressed_size: u32,
}

/// Scans `source_dir` using strict packaging rules and returns the sorted list of validated
/// runtime relative paths.
///
/// # Errors
///
/// Returns [`PluginError`] when `source_dir` is unreadable, `plugin.nom` is missing or invalid,
/// symlinks/reparse points, hidden dot-segments, nested `.nomp` archives, or case collisions are
/// encountered, or archive entry/byte bounds are exceeded.
pub fn collect_plugin_runtime_files(
    source_dir: &Path,
    options: PackOptions,
) -> Result<Vec<String>, PluginError> {
    let (_, _, files) = scan_plugin_directory(source_dir, options)?;
    Ok(files.into_iter().map(|entry| entry.relative_path).collect())
}

/// Scans `source_dir` under `options`, verifies all packaging security and size invariants, and
/// returns `(package_sha256, sorted_runtime_files)` in one bounded pass.
///
/// # Errors
///
/// Returns [`PluginError`] when scanning, manifest validation, bounded reads, or archive bounds fail.
pub fn compute_plugin_package_sha256_with_options(
    source_dir: &Path,
    options: PackOptions,
) -> Result<(String, Vec<String>), PluginError> {
    let summary = compute_package_sha256_summary_with_options(source_dir, options)?;
    let paths = summary.file_digests.into_keys().collect();
    Ok((summary.package_sha256, paths))
}

/// Scans `source_dir` under `options`, verifies all packaging security and size invariants, and
/// returns the canonical package SHA-256 digest paired with per-file digests in one bounded pass.
///
/// # Errors
///
/// Returns [`PluginError`] when scanning, manifest validation, bounded reads, or archive bounds fail.
pub(crate) fn compute_package_sha256_summary_with_options(
    source_dir: &Path,
    options: PackOptions,
) -> Result<PackageHashSummary, PluginError> {
    let (canonical_root, _, files) = scan_plugin_directory(source_dir, options)?;
    let mut hasher = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
    let mut scratch = Vec::new();
    let mut total_bytes: usize = 0;
    let mut file_digests = BTreeMap::new();

    for entry in files {
        let remaining = MAX_ARCHIVE_UNCOMPRESSED_BYTES.saturating_sub(total_bytes);
        let entry_max = MAX_ARCHIVE_FILE_BYTES.min(remaining);
        read_verified_pack_file(&canonical_root, &entry, entry_max, &mut scratch)?;
        total_bytes = total_bytes.saturating_add(scratch.len());
        if total_bytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory exceeds maximum total uncompressed size".into(),
            });
        }
        hasher.add_entry(&entry.relative_path, &scratch);
        file_digests.insert(
            entry.relative_path,
            VerifiedPackageFile::from_bytes(&scratch),
        );
    }

    Ok(PackageHashSummary {
        file_digests,
        package_sha256: hasher.finalize_hex(),
    })
}

/// Packs an unpacked plugin directory into a deterministic, round-trip verified `.nomp` archive
/// matching [`crate::compute_directory_package_sha256`] and [`NompArchive`] invariants.
///
/// Fails closed on symlinks, Windows reparse points, traversal paths, hidden dot-segments, nested
/// `.nomp` archives, case-colliding paths, invalid `plugin.nom`, or archive size/entry limit
/// violations without leaving partial output files.
///
/// # Errors
///
/// Returns [`PluginError`] on any manifest, security, archive bound, I/O, or round-trip digest failure.
pub fn pack_plugin_directory(
    source_dir: &Path,
    output_path: &Path,
) -> Result<PluginPackReport, PluginError> {
    pack_plugin_directory_with_options(source_dir, output_path, PackOptions::default())
}

/// Packs an unpacked plugin directory into a deterministic `.nomp` archive using explicit
/// [`PackOptions`].
///
/// # Errors
///
/// Returns [`PluginError`] on any manifest, security, archive bound, I/O, or round-trip digest failure.
pub fn pack_plugin_directory_with_options(
    source_dir: &Path,
    output_path: &Path,
    options: PackOptions,
) -> Result<PluginPackReport, PluginError> {
    let (canonical_root, manifest, files) = scan_plugin_directory(source_dir, options)?;
    ensure_safe_output_target(output_path)?;

    let parent_dir = resolve_output_parent_dir(output_path);
    fs::create_dir_all(parent_dir)?;

    let temp_path = build_sibling_temp_path(parent_dir, output_path);
    let mut temp_guard = TempFileGuard::new(temp_path.clone());
    let temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)?;

    let (package_sha256, uncompressed_bytes) =
        write_deterministic_nomp(temp_file, &canonical_root, &files)?;

    let temp_meta = fs::symlink_metadata(&temp_path)?;
    let compressed_bytes = temp_meta.len();
    let compressed_usize = usize::try_from(compressed_bytes).unwrap_or(usize::MAX);
    if compressed_usize > MAX_ARCHIVE_FILE_BYTES {
        return Err(PluginError::ArchiveTooLarge {
            length: compressed_usize,
            max_length: MAX_ARCHIVE_FILE_BYTES,
        });
    }

    let verified_archive = NompArchive::open(&temp_path)?;
    let verified_summary = verified_archive.compute_sha256_summary()?;
    drop(verified_archive);
    if verified_summary.package_sha256 != package_sha256 {
        return Err(PluginError::InvalidArchive {
            reason: "packed archive digest failed round-trip verification".into(),
        });
    }

    publish_temp_archive(&temp_path, output_path)?;
    temp_guard.disarm();

    Ok(PluginPackReport {
        compressed_bytes,
        file_count: files.len(),
        output_path: output_path.to_string_lossy().into_owned(),
        package_sha256,
        plugin_id: manifest.id,
        plugin_version: manifest.version,
        uncompressed_bytes,
    })
}

/// Builds a unique sibling temporary path next to `output_path` using an atomic sequence counter.
fn build_sibling_temp_path(parent_dir: &Path, output_path: &Path) -> PathBuf {
    let sequence = TEMP_PACK_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let stem = output_path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("plugin");
    parent_dir.join(format!(
        ".{stem}.pack-tmp-{}-{sequence}.nomp",
        process::id()
    ))
}

/// Verifies `output_path`, if it already exists, is a regular non-symlink file rather than a
/// directory or symbolic link.
fn ensure_safe_output_target(output_path: &Path) -> Result<(), PluginError> {
    match fs::symlink_metadata(output_path) {
        Ok(metadata) => {
            if safe_fs::is_symlink_or_reparse_point(&metadata) || !metadata.is_file() {
                return Err(PluginError::InvalidArchive {
                    reason: "output archive path must not be a directory or symbolic link".into(),
                });
            }
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(PluginError::Io(error)),
    }
}

/// Joins an optional slash-delimited `prefix` with `entry_name` without `format!` overhead in loops.
fn join_relative_segment(prefix: &str, entry_name: &str) -> String {
    if prefix.is_empty() {
        return entry_name.to_owned();
    }
    let mut joined = String::with_capacity(prefix.len() + 1 + entry_name.len());
    joined.push_str(prefix);
    joined.push('/');
    joined.push_str(entry_name);
    joined
}

/// Maps cumulative budget overflow during pack reads to [`PluginError::InvalidArchive`] while
/// preserving per-file [`PluginError::AssetTooLarge`] errors above [`MAX_ARCHIVE_FILE_BYTES`].
fn map_pack_size_error(error: PluginError) -> PluginError {
    match error {
        PluginError::AssetTooLarge { length, .. } if length > MAX_ARCHIVE_FILE_BYTES => {
            PluginError::AssetTooLarge {
                length,
                max_length: MAX_ARCHIVE_FILE_BYTES,
            }
        }
        PluginError::AssetTooLarge { .. } => PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum total uncompressed size".into(),
        },
        other => other,
    }
}

/// Processes one directory entry during plugin pack scanning while enforcing symlink, hidden-path,
/// nested-`.nomp`, canonical-filter, containment, collision, and size invariants.
fn process_pack_directory_entry(
    canonical_root: &Path,
    prefix: &str,
    entry: &DirEntry,
    state: &mut PackScanState,
) -> Result<(), PluginError> {
    state.scanned_entries = state.scanned_entries.saturating_add(1);
    if state.scanned_entries > MAX_SCANNED_PACK_ENTRIES {
        return Err(PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum scanned entry count".into(),
        });
    }

    let entry_path = entry.path();
    let entry_meta = safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(&entry_path))?;
    let file_name = entry.file_name();
    let Some(entry_name) = file_name.to_str() else {
        if prefix.is_empty() && state.options.canonical_runtime_only {
            return Ok(());
        }
        return Err(PluginError::InvalidRelativePath);
    };

    if prefix.is_empty() {
        if paths::is_excluded_top_dir(entry_name) {
            return Ok(());
        }
        if state.options.canonical_runtime_only {
            if entry_name.starts_with('.') {
                return Ok(());
            }
            if !state.allowlist.allows_top_dir(entry_name)
                && !state.allowlist.allows_top_file(entry_name)
            {
                return Ok(());
            }
        }
    }

    if safe_fs::is_symlink_or_reparse_point(&entry_meta) {
        return Err(PluginError::InvalidArchive {
            reason: "symbolic links are forbidden inside plugin packages".into(),
        });
    }
    if entry_name.starts_with('.') {
        return Err(PluginError::InvalidRelativePath);
    }

    let relative = join_relative_segment(prefix, entry_name);
    if entry_meta.is_dir() {
        if prefix.is_empty()
            && state.options.canonical_runtime_only
            && !state.allowlist.allows_top_dir(entry_name)
        {
            return Ok(());
        }
        let _ = paths::validate_plugin_relative_path(&relative)?;
        let canonical_dir = safe_fs::canonicalize_verified_directory(&entry_path)?;
        safe_fs::verify_canonical_runtime_relative_path(
            canonical_root,
            &canonical_dir,
            &relative,
            true,
        )?;
        state.path_tracker.record_directory(&relative)?;
        state.pending.push((relative, canonical_dir));
        return Ok(());
    }

    if !entry_meta.is_file() {
        return Err(PluginError::InvalidRelativePath);
    }
    if archive::has_nomp_extension(entry_name) {
        return Err(PluginError::InvalidArchive {
            reason: "nested .nomp archives are forbidden inside plugin packages".into(),
        });
    }
    if prefix.is_empty()
        && state.options.canonical_runtime_only
        && !state.allowlist.allows_top_file(entry_name)
    {
        return Ok(());
    }
    if state.collected.len() >= MAX_ARCHIVE_ENTRIES {
        return Err(PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum permitted entry count".into(),
        });
    }

    let _ = paths::validate_runtime_asset_path_str(&relative)?;
    let entry_identity = FileIdentity::from_metadata(&entry_meta);
    let (canonical_entry, canonical_meta) =
        safe_fs::canonicalize_verified_regular_file(&entry_path, entry_identity)?;
    safe_fs::verify_canonical_runtime_relative_path(
        canonical_root,
        &canonical_entry,
        &relative,
        false,
    )?;
    state.path_tracker.record_file(&relative)?;

    let entry_size = canonical_meta.len();
    let entry_size_usize = usize::try_from(entry_size).unwrap_or(usize::MAX);
    if entry_size_usize > MAX_ARCHIVE_FILE_BYTES {
        return Err(PluginError::AssetTooLarge {
            length: entry_size_usize,
            max_length: MAX_ARCHIVE_FILE_BYTES,
        });
    }
    let max_total_bytes = u64::try_from(MAX_ARCHIVE_UNCOMPRESSED_BYTES).unwrap_or(u64::MAX);
    state.total_declared_bytes = state.total_declared_bytes.saturating_add(entry_size);
    if state.total_declared_bytes > max_total_bytes {
        return Err(PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum total uncompressed size".into(),
        });
    }

    state.collected.push(ScannedPackFile {
        canonical_path: canonical_entry,
        identity: entry_identity,
        relative_path: relative,
    });
    Ok(())
}

/// Atomically renames `temp_path` into `output_path`, handling existing regular target files on Windows.
fn publish_temp_archive(temp_path: &Path, output_path: &Path) -> Result<(), PluginError> {
    ensure_safe_output_target(output_path)?;
    match fs::rename(temp_path, output_path) {
        Ok(()) => Ok(()),
        #[cfg(windows)]
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::AlreadyExists | ErrorKind::PermissionDenied
            ) =>
        {
            ensure_safe_output_target(output_path)?;
            let _ = fs::remove_file(output_path);
            fs::rename(temp_path, output_path)?;
            Ok(())
        }
        Err(error) => Err(PluginError::Io(error)),
    }
}

/// Reads and validates root `plugin.nom` inside `canonical_root` with strict symlink, descriptor
/// containment, and size bounds, returning the parsed manifest, `SemVer`, and verified digest.
pub(crate) fn read_and_validate_root_manifest_verified(
    canonical_root: &Path,
) -> Result<(PluginManifest, SemVer, VerifiedPackageFile), PluginError> {
    let manifest_path = canonical_root.join(PLUGIN_MANIFEST_FILE_NAME);
    let metadata =
        match safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(&manifest_path)) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(PluginError::InvalidArchive {
                    reason: "plugin directory must contain plugin.nom at package root".into(),
                });
            }
            Err(error) => return Err(PluginError::Io(error)),
        };
    if safe_fs::is_symlink_or_reparse_point(&metadata) || !metadata.is_file() {
        return Err(PluginError::InvalidArchive {
            reason: "plugin.nom must be a regular non-symlink file".into(),
        });
    }
    let identity = FileIdentity::from_metadata(&metadata);
    let (canonical_manifest, _) =
        safe_fs::canonicalize_verified_regular_file(&manifest_path, identity)?;
    safe_fs::verify_canonical_runtime_relative_path(
        canonical_root,
        &canonical_manifest,
        PLUGIN_MANIFEST_FILE_NAME,
        false,
    )?;
    let (file, open_meta, _) = safe_fs::open_verified_regular_file(
        &canonical_manifest,
        Some(identity),
        RegularFileOpenPolicy::DirectoryAsset,
    )?;
    safe_fs::verify_opened_fd_contained(&file, canonical_root, PLUGIN_MANIFEST_FILE_NAME)?;
    let open_length = usize::try_from(open_meta.len()).unwrap_or(usize::MAX);
    if open_length > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: open_length,
            max_length: MAX_MANIFEST_BYTES,
        });
    }

    let mut raw_bytes = Vec::with_capacity(open_length.min(INITIAL_READ_RESERVE_BYTES));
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
    let manifest_file = VerifiedPackageFile::from_bytes(&raw_bytes);
    let source = String::from_utf8(raw_bytes).map_err(|_| PluginError::InvalidArchive {
        reason: "plugin.nom must be valid UTF-8".into(),
    })?;
    let (manifest, version) = parser::parse_plugin_manifest_with_version(&source)?;
    manifest.validate()?;
    Ok((manifest, version, manifest_file))
}

/// Reads and validates root `plugin.nom` inside `canonical_root` with strict symlink and size bounds.
fn read_and_validate_root_manifest(canonical_root: &Path) -> Result<PluginManifest, PluginError> {
    read_and_validate_root_manifest_verified(canonical_root).map(|(manifest, _, _)| manifest)
}

/// Reads one verified regular file into `output` with identity pinning, descriptor containment,
/// and strict `Read::take(entry_max + 1)` caps.
fn read_verified_pack_file(
    canonical_root: &Path,
    entry: &ScannedPackFile,
    entry_max: usize,
    output: &mut Vec<u8>,
) -> Result<(), PluginError> {
    let (file, open_meta, _) = safe_fs::open_verified_regular_file(
        &entry.canonical_path,
        Some(entry.identity),
        RegularFileOpenPolicy::DirectoryAsset,
    )?;
    safe_fs::verify_opened_fd_contained(&file, canonical_root, &entry.relative_path)?;
    let open_length = usize::try_from(open_meta.len()).unwrap_or(usize::MAX);
    if open_length > entry_max {
        return Err(map_pack_size_error(PluginError::AssetTooLarge {
            length: open_length,
            max_length: entry_max,
        }));
    }

    output.clear();
    let reserve = open_length.min(INITIAL_READ_RESERVE_BYTES);
    if reserve > output.capacity() {
        output
            .try_reserve(reserve)
            .map_err(|_| PluginError::InvalidArchive {
                reason: "unable to allocate buffer for plugin file".into(),
            })?;
    }
    let limit = u64::try_from(entry_max)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(limit).read_to_end(output)?;
    if output.len() > entry_max {
        return Err(map_pack_size_error(PluginError::AssetTooLarge {
            length: output.len(),
            max_length: entry_max,
        }));
    }
    Ok(())
}

/// Resolves the parent directory of `output_path`, falling back to `.` for bare filenames.
fn resolve_output_parent_dir(output_path: &Path) -> &Path {
    match output_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    }
}

/// Validates `source_dir`, parses `plugin.nom`, and collects sorted verified regular runtime files.
fn scan_plugin_directory(
    source_dir: &Path,
    options: PackOptions,
) -> Result<(PathBuf, PluginManifest, Vec<ScannedPackFile>), PluginError> {
    let canonical_root = safe_fs::canonicalize_verified_directory(source_dir)?;
    let manifest = read_and_validate_root_manifest(&canonical_root)?;
    let allowlist = ManifestRuntimeAllowlist::from_manifest(&manifest);

    let mut state = PackScanState {
        allowlist,
        collected: Vec::new(),
        options,
        path_tracker: PackPathTracker::new(),
        pending: vec![(String::new(), canonical_root.clone())],
        scanned_entries: 0,
        total_declared_bytes: 0,
    };

    while let Some((prefix, current_dir)) = state.pending.pop() {
        for entry_result in fs::read_dir(&current_dir)? {
            let entry = entry_result?;
            process_pack_directory_entry(&canonical_root, &prefix, &entry, &mut state)?;
        }
    }

    state
        .collected
        .sort_unstable_by(|left, right| left.relative_path.cmp(&right.relative_path));
    if !state
        .collected
        .iter()
        .any(|entry| entry.relative_path == PLUGIN_MANIFEST_FILE_NAME)
    {
        return Err(PluginError::InvalidArchive {
            reason: "plugin directory must contain plugin.nom at package root".into(),
        });
    }

    Ok((canonical_root, manifest, state.collected))
}

/// Writes the ZIP Central Directory and EOCD record to `writer`.
fn write_central_directory<W: Write>(
    writer: &mut W,
    records: &[ZipCentralRecord],
    central_offset: u64,
) -> Result<(), PluginError> {
    let central_start = u32::try_from(central_offset).map_err(|_| PluginError::InvalidArchive {
        reason: "archive central directory offset exceeds 32-bit ZIP limit".into(),
    })?;
    let entry_count = u16::try_from(records.len()).map_err(|_| PluginError::InvalidArchive {
        reason: "archive entry count exceeds 16-bit ZIP limit".into(),
    })?;

    let mut central_size: u64 = 0;
    for record in records {
        let written = write_central_directory_header(writer, record)?;
        central_size = central_size.saturating_add(written);
    }

    let central_size_u32 =
        u32::try_from(central_size).map_err(|_| PluginError::InvalidArchive {
            reason: "archive central directory size exceeds 32-bit ZIP limit".into(),
        })?;
    let mut eocd = [0_u8; EOCD_LENGTH];
    eocd[0..4].copy_from_slice(&EOCD_SIGNATURE.to_le_bytes());
    eocd[8..10].copy_from_slice(&entry_count.to_le_bytes());
    eocd[10..12].copy_from_slice(&entry_count.to_le_bytes());
    eocd[12..16].copy_from_slice(&central_size_u32.to_le_bytes());
    eocd[16..20].copy_from_slice(&central_start.to_le_bytes());
    writer.write_all(&eocd)?;
    Ok(())
}

/// Writes one 46-byte PKWARE Central Directory file header plus UTF-8 entry path.
fn write_central_directory_header<W: Write>(
    writer: &mut W,
    record: &ZipCentralRecord,
) -> Result<u64, PluginError> {
    let name_len =
        u16::try_from(record.archive_name.len()).map_err(|_| PluginError::InvalidRelativePath)?;
    let mut header = [0_u8; CENTRAL_DIRECTORY_HEADER_LENGTH];
    header[0..4].copy_from_slice(&CENTRAL_DIRECTORY_SIGNATURE.to_le_bytes());
    header[4..6].copy_from_slice(&VERSION_MADE_BY_UNIX.to_le_bytes());
    header[6..8].copy_from_slice(&VERSION_NEEDED_DEFLATE.to_le_bytes());
    header[8..10].copy_from_slice(&FLAG_UTF8.to_le_bytes());
    header[10..12].copy_from_slice(&COMPRESSION_DEFLATE.to_le_bytes());
    header[12..14].copy_from_slice(&DETERMINISTIC_DOS_TIME.to_le_bytes());
    header[14..16].copy_from_slice(&DETERMINISTIC_DOS_DATE.to_le_bytes());
    header[16..20].copy_from_slice(&record.crc32.to_le_bytes());
    header[20..24].copy_from_slice(&record.compressed_size.to_le_bytes());
    header[24..28].copy_from_slice(&record.uncompressed_size.to_le_bytes());
    header[28..30].copy_from_slice(&name_len.to_le_bytes());
    header[38..42].copy_from_slice(&POSIX_REGULAR_FILE_ATTRIBUTES.to_le_bytes());
    header[42..46].copy_from_slice(&record.local_header_offset.to_le_bytes());

    writer.write_all(&header)?;
    writer.write_all(&record.archive_name)?;
    u64::try_from(CENTRAL_DIRECTORY_HEADER_LENGTH + record.archive_name.len()).map_err(|_| {
        PluginError::InvalidArchive {
            reason: "central directory header length overflow".into(),
        }
    })
}

/// Streams all sorted verified files into `output_file` as a deterministic PKWARE ZIP archive
/// while simultaneously computing the canonical `stratomicon-plugin-sha256-v1` digest.
fn write_deterministic_nomp(
    output_file: File,
    canonical_root: &Path,
    files: &[ScannedPackFile],
) -> Result<(String, u64), PluginError> {
    let mut writer = BufWriter::new(output_file);
    let mut hasher = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
    let mut scratch = Vec::new();
    let mut records = Vec::with_capacity(files.len());
    let mut total_uncompressed: usize = 0;
    let mut current_offset: u64 = 0;

    for entry in files {
        let remaining = MAX_ARCHIVE_UNCOMPRESSED_BYTES.saturating_sub(total_uncompressed);
        let entry_max = MAX_ARCHIVE_FILE_BYTES.min(remaining);
        read_verified_pack_file(canonical_root, entry, entry_max, &mut scratch)?;

        total_uncompressed = total_uncompressed.saturating_add(scratch.len());
        if total_uncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory exceeds maximum total uncompressed size".into(),
            });
        }

        hasher.add_entry(&entry.relative_path, &scratch);
        let record = write_single_deflated_entry(
            &mut writer,
            &entry.relative_path,
            &scratch,
            &mut current_offset,
        )?;
        records.push(record);
    }

    write_central_directory(&mut writer, &records, current_offset)?;
    writer.flush()?;
    let uncompressed_u64 = u64::try_from(total_uncompressed).unwrap_or(u64::MAX);
    Ok((hasher.finalize_hex(), uncompressed_u64))
}

/// Writes one 30-byte PKWARE Local File Header plus UTF-8 entry path.
fn write_local_file_header<W: Write>(
    writer: &mut W,
    name_bytes: &[u8],
    name_len: u16,
) -> Result<(), PluginError> {
    let mut header = [0_u8; LOCAL_FILE_HEADER_LENGTH];
    header[0..4].copy_from_slice(&LOCAL_FILE_HEADER_SIGNATURE.to_le_bytes());
    header[4..6].copy_from_slice(&VERSION_NEEDED_DEFLATE.to_le_bytes());
    header[6..8].copy_from_slice(&FLAG_UTF8.to_le_bytes());
    header[8..10].copy_from_slice(&COMPRESSION_DEFLATE.to_le_bytes());
    header[10..12].copy_from_slice(&DETERMINISTIC_DOS_TIME.to_le_bytes());
    header[12..14].copy_from_slice(&DETERMINISTIC_DOS_DATE.to_le_bytes());
    header[26..28].copy_from_slice(&name_len.to_le_bytes());
    writer.write_all(&header)?;
    writer.write_all(name_bytes)?;
    Ok(())
}

/// Writes one DEFLATE entry to `writer`, patches CRC-32 and byte sizes into its Local File Header,
/// and returns its [`ZipCentralRecord`].
fn write_single_deflated_entry<W: Write + Seek>(
    writer: &mut W,
    relative_path: &str,
    payload: &[u8],
    current_offset: &mut u64,
) -> Result<ZipCentralRecord, PluginError> {
    let name_bytes = relative_path.as_bytes().to_vec();
    let name_len = u16::try_from(name_bytes.len()).map_err(|_| PluginError::InvalidRelativePath)?;
    let local_header_offset =
        u32::try_from(*current_offset).map_err(|_| PluginError::InvalidArchive {
            reason: "archive offset exceeds 32-bit ZIP limit".into(),
        })?;
    let uncompressed_size =
        u32::try_from(payload.len()).map_err(|_| PluginError::AssetTooLarge {
            length: payload.len(),
            max_length: MAX_ARCHIVE_FILE_BYTES,
        })?;

    let mut crc = Crc::new();
    crc.update(payload);
    let crc32 = crc.sum();

    write_local_file_header(writer, &name_bytes, name_len)?;
    let payload_start = writer.stream_position()?;
    let mut encoder = DeflateEncoder::new(&mut *writer, Compression::default());
    encoder.write_all(payload)?;
    let _ = encoder.finish()?;
    let payload_end = writer.stream_position()?;

    let compressed_len_u64 =
        payload_end
            .checked_sub(payload_start)
            .ok_or_else(|| PluginError::InvalidArchive {
                reason: "deflated payload position underflow".into(),
            })?;
    let compressed_size =
        u32::try_from(compressed_len_u64).map_err(|_| PluginError::InvalidArchive {
            reason: "compressed entry size exceeds 32-bit ZIP limit".into(),
        })?;

    let max_archive_u64 = u64::try_from(MAX_ARCHIVE_FILE_BYTES).unwrap_or(u64::MAX);
    if payload_end > max_archive_u64 {
        return Err(PluginError::ArchiveTooLarge {
            length: usize::try_from(payload_end).unwrap_or(usize::MAX),
            max_length: MAX_ARCHIVE_FILE_BYTES,
        });
    }

    let mut patch = [0_u8; 12];
    patch[0..4].copy_from_slice(&crc32.to_le_bytes());
    patch[4..8].copy_from_slice(&compressed_size.to_le_bytes());
    patch[8..12].copy_from_slice(&uncompressed_size.to_le_bytes());
    writer.seek(SeekFrom::Start(u64::from(local_header_offset) + 14))?;
    writer.write_all(&patch)?;
    writer.seek(SeekFrom::Start(payload_end))?;
    *current_offset = payload_end;

    Ok(ZipCentralRecord {
        archive_name: name_bytes,
        compressed_size,
        crc32,
        local_header_offset,
        uncompressed_size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_dos_date_encodes_2026_01_01() {
        let year = ((DETERMINISTIC_DOS_DATE >> 9) & 0x7F) + 1980;
        let month = (DETERMINISTIC_DOS_DATE >> 5) & 0x0F;
        let day = DETERMINISTIC_DOS_DATE & 0x1F;
        assert_eq!((year, month, day), (2026, 1, 1));
        assert_eq!(DETERMINISTIC_DOS_TIME, 0);
    }

    #[test]
    fn pack_path_tracker_rejects_case_and_file_dir_collisions() {
        let mut tracker = PackPathTracker::new();
        tracker.record_file("ui/view.js").expect("first file");
        assert!(matches!(
            tracker.record_file("ui/View.js"),
            Err(PluginError::InvalidArchive { .. })
        ));
        assert!(matches!(
            tracker.record_file("UI/other.js"),
            Err(PluginError::InvalidArchive { .. })
        ));
        assert!(matches!(
            tracker.record_directory("ui/view.js"),
            Err(PluginError::InvalidArchive { .. })
        ));
    }

    #[test]
    fn resolve_output_parent_dir_handles_bare_filename() {
        assert_eq!(
            resolve_output_parent_dir(Path::new("out.nomp")),
            Path::new(".")
        );
        assert_eq!(
            resolve_output_parent_dir(Path::new("dist/out.nomp")),
            Path::new("dist")
        );
    }
}
