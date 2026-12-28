// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Host-brokered, single-file, read-only capability grants for out-of-vault desktop files opened
//! via `shell.openSystemFile`.
//!
//! Grants bind an unguessable Base62 token to one verified regular non-symlink file, its MIME
//! type, caller and target plugin identifiers, and `vault_epoch` without exposing arbitrary
//! filesystem access to viewer plugins lacking `system_fs:read`.

#[cfg(not(target_os = "android"))]
use std::collections::BTreeMap;
#[cfg(not(target_os = "android"))]
use std::fs::{self, File, Metadata};
#[cfg(not(target_os = "android"))]
use std::io::{Read, Seek, SeekFrom};
#[cfg(all(unix, not(target_os = "android")))]
use std::os::unix::fs::MetadataExt;
#[cfg(not(target_os = "android"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::sync::Mutex;
#[cfg(not(target_os = "android"))]
use std::time::UNIX_EPOCH;

#[cfg(not(target_os = "android"))]
use stratomicon_core::{
    if_none_match_matches, parse_single_byte_range, ByteRangeResult, CoreError, PluginPermission,
    MAX_HTTP_RANGE_CHUNK_BYTES, MAX_VAULT_BINARY_BYTES,
};
#[cfg(not(target_os = "android"))]
use stratomicon_library::{encode_base64, generate_base62_id};
use stratomicon_protocol::ConditionalBinaryResponse;

use crate::dto::PluginDescriptorDto;
use crate::error::IpcError;

use super::dto::SystemFileBinaryDto;
#[cfg(not(target_os = "android"))]
use super::shared::{open_verified_regular_file, validate_system_path, MapSystemFsIo};

/// Leading sniff sample size matching `stratomicon-core` file classification (`8 KiB`).
#[cfg(not(target_os = "android"))]
const CLASSIFICATION_SAMPLE_BYTES: usize = 8 * 1024;

/// Maximum live out-of-vault single-file capability grants retained concurrently (LRU eviction).
#[cfg(not(target_os = "android"))]
pub(crate) const MAX_SYSTEM_FILE_GRANTS: usize = 64;

/// Maximum retry attempts when generating a non-colliding Base62 capability token.
#[cfg(not(target_os = "android"))]
const MAX_TOKEN_GENERATION_ATTEMPTS: usize = 8;

/// Exact Base62 character length for unguessable system-file capability tokens (~262 bits entropy).
pub(crate) const SYSTEM_FILE_GRANT_TOKEN_LEN: usize = 44;

/// Verified metadata and sniff sample read from an out-of-vault regular non-symlink file.
#[cfg(not(target_os = "android"))]
#[derive(Clone, Debug)]
pub(crate) struct OpenedSystemFileMeta {
    /// Canonical filesystem path of the opened regular file.
    pub(crate) canonical_path: PathBuf,
    /// Unix device identifier pinned to reject mid-grant file replacement.
    #[cfg(unix)]
    pub(crate) device: u64,
    /// Validated display path string presented to the user in read-only viewer chrome.
    pub(crate) display_path: String,
    /// Base filename segment.
    pub(crate) file_name: String,
    /// Unix inode identifier pinned to reject mid-grant file replacement.
    #[cfg(unix)]
    pub(crate) inode: u64,
    /// Leading sniff bytes for `CoreApi::classify_system_file`.
    pub(crate) sample: Vec<u8>,
    /// File length in bytes observed on the opened descriptor.
    pub(crate) size_bytes: u64,
}

/// Immutable descriptor cloned out of [`SystemFileGrantRegistry`] for off-lock verification and reading.
#[cfg(not(target_os = "android"))]
#[derive(Clone, Debug)]
pub(crate) struct SystemFileGrant {
    /// Plugin holding `system_fs:read` that requested `shell.openSystemFile`.
    pub(crate) caller_plugin_id: String,
    /// Canonical path of the granted regular file.
    pub(crate) canonical_path: PathBuf,
    /// Static MIME content type derived from the file extension.
    pub(crate) content_type: &'static str,
    /// Pinned Unix device ID.
    #[cfg(unix)]
    pub(crate) device: u64,
    /// Base filename segment.
    pub(crate) file_name: String,
    /// Pinned Unix inode ID.
    #[cfg(unix)]
    pub(crate) inode: u64,
    /// Winning active viewer plugin identifier receiving this grant.
    pub(crate) target_plugin_id: String,
    /// Active `vault_epoch` at grant creation time.
    pub(crate) vault_epoch: u64,
}

/// Bounded in-memory registry of single-file read-only system-file capability tokens.
pub(super) struct SystemFileGrantRegistry {
    #[cfg(not(target_os = "android"))]
    state: Mutex<GrantStore>,
}

/// Mutable backing map and LRU sequence counter guarded by [`SystemFileGrantRegistry`].
#[cfg(not(target_os = "android"))]
struct GrantStore {
    entries: BTreeMap<String, StoredGrant>,
    next_access_seq: u64,
}

/// Internal stored entry pairing a [`SystemFileGrant`] with its last-access LRU sequence.
#[cfg(not(target_os = "android"))]
struct StoredGrant {
    grant: SystemFileGrant,
    last_accessed_seq: u64,
}

impl SystemFileGrantRegistry {
    /// Creates an empty system-file capability grant registry.
    #[must_use]
    pub(super) fn new() -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            state: Mutex::new(GrantStore {
                entries: BTreeMap::new(),
                next_access_seq: 1,
            }),
        }
    }

    /// Looks up a live grant by token, updating its LRU timestamp without holding locks across I/O.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for malformed tokens,
    /// [`IpcError::SystemFsNotFound`] when missing or revoked, or [`IpcError::StateUnavailable`]
    /// on lock poisoning.
    #[cfg(not(target_os = "android"))]
    pub(super) fn lookup(&self, token: &str) -> Result<SystemFileGrant, IpcError> {
        if !is_valid_grant_token(token) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        let mut store = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
        let access_seq = store.next_access_seq;
        store.next_access_seq = store.next_access_seq.saturating_add(1);
        let Some(entry) = store.entries.get_mut(token) else {
            return Err(IpcError::SystemFsNotFound);
        };
        entry.last_accessed_seq = access_seq;
        Ok(entry.grant.clone())
    }

    /// Mints a new single-file capability grant token, evicting the least-recently-used entry when
    /// at [`MAX_SYSTEM_FILE_GRANTS`].
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] on lock poison or [`IpcError::SystemFsOperationFailed`]
    /// if a unique token cannot be allocated.
    #[cfg(not(target_os = "android"))]
    pub(super) fn mint(&self, grant: SystemFileGrant) -> Result<String, IpcError> {
        let mut store = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
        if store.entries.len() >= MAX_SYSTEM_FILE_GRANTS {
            let lru_token = store
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_accessed_seq)
                .map(|(token, _)| token.clone());
            if let Some(evicted) = lru_token {
                store.entries.remove(&evicted);
            }
        }
        for _ in 0..MAX_TOKEN_GENERATION_ATTEMPTS {
            let token = generate_base62_id(SYSTEM_FILE_GRANT_TOKEN_LEN);
            if !store.entries.contains_key(&token) {
                let access_seq = store.next_access_seq;
                store.next_access_seq = store.next_access_seq.saturating_add(1);
                store.entries.insert(
                    token.clone(),
                    StoredGrant {
                        grant,
                        last_accessed_seq: access_seq,
                    },
                );
                return Ok(token);
            }
        }
        Err(IpcError::SystemFsOperationFailed)
    }

    /// Revokes every active single-file capability grant (used on vault close/open transitions).
    pub(super) fn revoke_all(&self) {
        #[cfg(not(target_os = "android"))]
        if let Ok(mut store) = self.state.lock() {
            store.entries.clear();
        }
    }

    /// Revokes every grant requested by `caller_plugin_id` (used when `system_fs:read` is revoked).
    pub(super) fn revoke_for_caller(&self, caller_plugin_id: &str) {
        #[cfg(not(target_os = "android"))]
        if let Ok(mut store) = self.state.lock() {
            store
                .entries
                .retain(|_, entry| entry.grant.caller_plugin_id != caller_plugin_id);
        }
        #[cfg(target_os = "android")]
        let _ = caller_plugin_id;
    }

    /// Reconciles live grants against `descriptors`, removing any grant whose caller is inactive
    /// or lacks `system_fs:read`, or whose target viewer plugin is inactive.
    pub(super) fn revoke_for_descriptors(&self, descriptors: &[PluginDescriptorDto]) {
        #[cfg(not(target_os = "android"))]
        {
            let by_id: BTreeMap<&str, (bool, bool)> = descriptors
                .iter()
                .map(|descriptor| {
                    let has_read = descriptor
                        .approved_host_permissions
                        .contains(&PluginPermission::SystemFsRead.as_str());
                    (descriptor.id.as_str(), (descriptor.active, has_read))
                })
                .collect();
            if let Ok(mut store) = self.state.lock() {
                store.entries.retain(|_, entry| {
                    let caller_ok = by_id
                        .get(entry.grant.caller_plugin_id.as_str())
                        .is_some_and(|&(active, has_read)| active && has_read);
                    let target_ok = by_id
                        .get(entry.grant.target_plugin_id.as_str())
                        .is_some_and(|&(active, _)| active);
                    caller_ok && target_ok
                });
            }
        }
        #[cfg(target_os = "android")]
        let _ = descriptors;
    }

    /// Revokes every grant where `plugin_id` is either the caller or the target viewer plugin.
    pub(super) fn revoke_for_plugin(&self, plugin_id: &str) {
        #[cfg(not(target_os = "android"))]
        if let Ok(mut store) = self.state.lock() {
            store.entries.retain(|_, entry| {
                entry.grant.caller_plugin_id != plugin_id
                    && entry.grant.target_plugin_id != plugin_id
            });
        }
        #[cfg(target_os = "android")]
        let _ = plugin_id;
    }

    /// Revokes one grant by token, returning true when a matching grant was present.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for malformed tokens or
    /// [`IpcError::StateUnavailable`] on lock poison.
    pub(super) fn revoke_token(&self, token: &str) -> Result<bool, IpcError> {
        #[cfg(target_os = "android")]
        {
            let _ = token;
            Err(IpcError::SystemFsUnavailable)
        }
        #[cfg(not(target_os = "android"))]
        {
            if !is_valid_grant_token(token) {
                return Err(IpcError::SystemFsInvalidPath);
            }
            let mut store = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
            Ok(store.entries.remove(token).is_some())
        }
    }

    /// Returns the number of live grants currently stored (test helper).
    #[cfg(all(test, not(target_os = "android")))]
    #[must_use]
    pub(super) fn len(&self) -> usize {
        self.state.lock().map_or(0, |store| store.entries.len())
    }
}

/// Returns true when `token` matches the exact Base62 syntax of a system-file capability token.
#[must_use]
pub(crate) fn is_valid_grant_token(token: &str) -> bool {
    token.len() == SYSTEM_FILE_GRANT_TOKEN_LEN
        && token.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

/// Validates an absolute desktop path and reads a bounded classification sniff sample off-lock,
/// strictly rejecting symlinks, directories, and non-regular files.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`], [`IpcError::SystemFsNotFound`], or
/// [`IpcError::SystemFsOperationFailed`].
#[cfg(not(target_os = "android"))]
pub(crate) fn open_and_sample_system_file(path: &Path) -> Result<OpenedSystemFileMeta, IpcError> {
    let file = open_verified_regular_file(path)?;
    let metadata = file.metadata().map_sysfs_io()?;
    let size_bytes = metadata.len();
    let canonical_path = fs::canonicalize(path).map_sysfs_io()?;
    #[cfg(unix)]
    {
        let canonical_meta = fs::symlink_metadata(&canonical_path).map_sysfs_io()?;
        if canonical_meta.dev() != metadata.dev() || canonical_meta.ino() != metadata.ino() {
            return Err(IpcError::SystemFsInvalidPath);
        }
    }
    let file_name = path
        .file_name()
        .and_then(|segment| segment.to_str())
        .filter(|name| !name.is_empty())
        .ok_or(IpcError::SystemFsInvalidPath)?
        .to_owned();
    let sample_cap = usize::try_from(size_bytes)
        .unwrap_or(CLASSIFICATION_SAMPLE_BYTES)
        .min(CLASSIFICATION_SAMPLE_BYTES);
    let mut sample = Vec::with_capacity(sample_cap);
    let sample_limit = u64::try_from(CLASSIFICATION_SAMPLE_BYTES).unwrap_or(u64::MAX);
    file.take(sample_limit)
        .read_to_end(&mut sample)
        .map_sysfs_io()?;
    Ok(OpenedSystemFileMeta {
        canonical_path,
        #[cfg(unix)]
        device: metadata.dev(),
        display_path: path.to_string_lossy().into_owned(),
        file_name,
        #[cfg(unix)]
        inode: metadata.ino(),
        sample,
        size_bytes,
    })
}

/// Validates a raw desktop path string using the shared `system_fs` path validator.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when unsafe or relative, or
/// [`IpcError::SystemFsUnavailable`] on Android.
pub(crate) fn validate_open_system_path(raw_path: &str) -> Result<std::path::PathBuf, IpcError> {
    #[cfg(target_os = "android")]
    {
        let _ = raw_path;
        Err(IpcError::SystemFsUnavailable)
    }
    #[cfg(not(target_os = "android"))]
    {
        validate_system_path(raw_path)
    }
}

/// Opens a regular non-symlink desktop file and verifies its pinned `(device, inode)` on Unix.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when the file is missing, symlinked, swapped, or not regular.
#[cfg(not(target_os = "android"))]
pub(crate) fn open_verified_pinned_regular_file(
    canonical_path: &Path,
    #[cfg(unix)] expected_device: u64,
    #[cfg(unix)] expected_inode: u64,
) -> Result<(File, Metadata), IpcError> {
    let file = open_verified_regular_file(canonical_path)?;
    let metadata = file.metadata().map_sysfs_io()?;
    #[cfg(unix)]
    if metadata.dev() != expected_device || metadata.ino() != expected_inode {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok((file, metadata))
}

/// Verifies `path` is a real non-symlink directory and returns its canonical path.
///
/// # Errors
///
/// Returns [`IpcError`] when `path` is a symlink, not a directory, missing, or unreadable.
#[cfg(not(target_os = "android"))]
pub(crate) fn verify_non_symlink_directory(path: &Path) -> Result<PathBuf, IpcError> {
    let _verified = super::shared::open_verified_directory(path)?;
    let canonical = fs::canonicalize(path).map_sysfs_io()?;
    let canonical_meta = fs::symlink_metadata(&canonical).map_sysfs_io()?;
    if !canonical_meta.is_dir() || canonical_meta.file_type().is_symlink() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(canonical)
}

/// Evaluates conditional `HEAD` headers (`304`, `206`, `416`, `200`) for one verified grant
/// without reading body bytes.
///
/// # Errors
///
/// Returns [`IpcError`] when the underlying file vanished, changed identity, or failed metadata reads.
#[cfg(not(target_os = "android"))]
pub(crate) fn head_grant_conditional(
    grant: &SystemFileGrant,
    if_none_match: Option<&str>,
    range_header: Option<&str>,
) -> Result<ConditionalBinaryResponse, IpcError> {
    let (_file, metadata) = open_verified_grant_file(grant)?;
    let total_size = metadata.len();
    let etag = format_weak_etag(&metadata);
    if if_none_match_matches(if_none_match, &etag) {
        return Ok(ConditionalBinaryResponse::NotModified { etag });
    }
    if let Some(raw_range) = range_header {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return Ok(ConditionalBinaryResponse::RangeNotSatisfiable { total_size });
            }
            ByteRangeResult::Satisfied { end, start } => {
                return Ok(ConditionalBinaryResponse::PartialHead {
                    content_type: grant.content_type,
                    end,
                    etag,
                    start,
                    total_size,
                });
            }
        }
    }
    Ok(ConditionalBinaryResponse::Head {
        content_type: grant.content_type,
        etag,
        supports_ranges: true,
        total_size,
    })
}

/// Reads a bounded base64 representation (`<= MAX_VAULT_BINARY_BYTES`) from one verified grant.
///
/// # Errors
///
/// Returns [`IpcError`] when the target vanished, changed identity, exceeds size bounds, or fails I/O.
#[cfg(not(target_os = "android"))]
pub(crate) fn read_grant_base64(grant: &SystemFileGrant) -> Result<SystemFileBinaryDto, IpcError> {
    let (file, metadata) = open_verified_grant_file(grant)?;
    let bytes = read_bounded_grant_bytes(file, &metadata)?;
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    Ok(SystemFileBinaryDto {
        bytes_base64: encode_base64(&bytes),
        file_name: grant.file_name.clone(),
        mime_type: grant.content_type.to_owned(),
        size_bytes,
    })
}

/// Reads conditional `GET` bytes (`304`, `206`, `416`, `200`) from one verified grant.
///
/// # Errors
///
/// Returns [`IpcError`] when the target vanished, changed identity, exceeds size bounds, or fails I/O.
#[cfg(not(target_os = "android"))]
pub(crate) fn read_grant_conditional(
    grant: &SystemFileGrant,
    if_none_match: Option<&str>,
    range_header: Option<&str>,
) -> Result<ConditionalBinaryResponse, IpcError> {
    let (mut file, metadata) = open_verified_grant_file(grant)?;
    let total_size = metadata.len();
    let etag = format_weak_etag(&metadata);
    if if_none_match_matches(if_none_match, &etag) {
        return Ok(ConditionalBinaryResponse::NotModified { etag });
    }
    if let Some(raw_range) = range_header {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return Ok(ConditionalBinaryResponse::RangeNotSatisfiable { total_size });
            }
            ByteRangeResult::Satisfied { end, start } => {
                let slice_len = usize::try_from(end.saturating_sub(start).saturating_add(1))
                    .map_err(|_| IpcError::SystemFsOperationFailed)?;
                file.seek(SeekFrom::Start(start)).map_sysfs_io()?;
                let mut body = vec![0_u8; slice_len];
                file.read_exact(&mut body).map_sysfs_io()?;
                return Ok(ConditionalBinaryResponse::Partial {
                    body,
                    content_type: grant.content_type,
                    end,
                    etag,
                    start,
                    total_size,
                });
            }
        }
    }
    let body = read_bounded_grant_bytes(file, &metadata)?;
    Ok(ConditionalBinaryResponse::Full {
        body,
        content_type: grant.content_type,
        etag,
        supports_ranges: true,
    })
}

/// Android stub rejecting conditional grant reads.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub(crate) fn android_unavailable_conditional() -> Result<ConditionalBinaryResponse, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Formats a weak RFC 9110 `ETag` validator (`W/"<len>-<mtime_ns>"`) from opened file metadata.
#[cfg(not(target_os = "android"))]
fn format_weak_etag(metadata: &Metadata) -> String {
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0_u128, |duration| duration.as_nanos());
    format!("W/\"{}-{mtime_ns}\"", metadata.len())
}

/// Re-opens a grant's canonical path without following symlinks and verifies its pinned file identity.
#[cfg(not(target_os = "android"))]
fn open_verified_grant_file(grant: &SystemFileGrant) -> Result<(File, Metadata), IpcError> {
    let file = open_verified_regular_file(&grant.canonical_path)?;
    let metadata = file.metadata().map_sysfs_io()?;
    #[cfg(unix)]
    if metadata.dev() != grant.device || metadata.ino() != grant.inode {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok((file, metadata))
}

/// Reads an opened grant file into memory enforcing [`MAX_VAULT_BINARY_BYTES`].
#[cfg(not(target_os = "android"))]
fn read_bounded_grant_bytes(file: File, metadata: &Metadata) -> Result<Vec<u8>, IpcError> {
    let declared_len = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if declared_len > MAX_VAULT_BINARY_BYTES {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: declared_len,
            max_length: MAX_VAULT_BINARY_BYTES,
        }));
    }
    let mut buffer = Vec::with_capacity(declared_len);
    let read_limit = u64::try_from(MAX_VAULT_BINARY_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(read_limit)
        .read_to_end(&mut buffer)
        .map_sysfs_io()?;
    if buffer.len() > MAX_VAULT_BINARY_BYTES {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: buffer.len(),
            max_length: MAX_VAULT_BINARY_BYTES,
        }));
    }
    Ok(buffer)
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use super::*;

    fn sample_grant(caller: &str, target: &str, path: &Path) -> SystemFileGrant {
        SystemFileGrant {
            caller_plugin_id: caller.to_owned(),
            canonical_path: path.to_path_buf(),
            content_type: "image/webp",
            #[cfg(unix)]
            device: 1,
            file_name: "photo.webp".to_owned(),
            #[cfg(unix)]
            inode: 2,
            target_plugin_id: target.to_owned(),
            vault_epoch: 7,
        }
    }

    #[test]
    fn grant_registry_enforces_lru_cap_token_syntax_and_revocation_hooks() {
        let registry = SystemFileGrantRegistry::new();
        assert!(!is_valid_grant_token(""));
        assert!(!is_valid_grant_token("short"));
        assert!(!is_valid_grant_token(&"../".repeat(20)));

        let first = registry
            .mint(sample_grant(
                "ext-files",
                "app-images",
                Path::new("/tmp/0.webp"),
            ))
            .expect("mint first");
        assert!(is_valid_grant_token(&first));
        let second = registry
            .mint(sample_grant(
                "ext-files",
                "app-images",
                Path::new("/tmp/1.webp"),
            ))
            .expect("mint second");

        // Touch `first` so `second` becomes LRU.
        assert!(registry.lookup(&first).is_ok());

        for index in 2..MAX_SYSTEM_FILE_GRANTS {
            let path = PathBuf::from(format!("/tmp/{index}.webp"));
            assert!(registry
                .mint(sample_grant("ext-files", "app-images", &path))
                .is_ok());
        }
        assert_eq!(registry.len(), MAX_SYSTEM_FILE_GRANTS);

        // One more mint evicts LRU (`second`) while preserving recently accessed `first`.
        let overflow = registry
            .mint(sample_grant(
                "ext-files",
                "app-images",
                Path::new("/tmp/overflow.webp"),
            ))
            .expect("mint overflow");
        assert_eq!(registry.len(), MAX_SYSTEM_FILE_GRANTS);
        assert!(matches!(
            registry.lookup(&second),
            Err(IpcError::SystemFsNotFound)
        ));
        assert!(registry.lookup(&first).is_ok());
        assert!(registry.lookup(&overflow).is_ok());

        // Explicit token revoke and plugin revoke clear targeted grants.
        assert!(registry.revoke_token(&overflow).expect("revoke"));
        assert!(!registry.revoke_token(&overflow).expect("revoke again"));
        registry.revoke_for_plugin("app-images");
        assert_eq!(registry.len(), 0);
    }
}
