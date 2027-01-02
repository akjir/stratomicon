// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Host-brokered, single-file, read-only capability grants for out-of-vault desktop files opened
//! via `shell.openSystemFile`.
//!
//! Grants bind an unguessable Base62 token to one verified regular non-symlink file, its MIME
//! type, caller and target plugin identifiers, and `vault_epoch` without exposing arbitrary
//! filesystem access to viewer plugins lacking `system_fs:read`.

#[cfg(not(target_os = "android"))]
use std::cmp::Ordering;
#[cfg(not(target_os = "android"))]
use std::collections::{BTreeMap, BTreeSet};
#[cfg(not(target_os = "android"))]
use std::ffi::OsString;
#[cfg(not(target_os = "android"))]
use std::fs::{self, File, Metadata};
#[cfg(not(target_os = "android"))]
use std::io::{Read, Seek, SeekFrom};
#[cfg(all(unix, not(target_os = "android")))]
use std::os::unix::fs::MetadataExt;
#[cfg(not(target_os = "android"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::sync::{Arc, Mutex, Weak};
#[cfg(not(target_os = "android"))]
use std::thread;
#[cfg(not(target_os = "android"))]
use std::time::{Duration, Instant, SystemTime};

#[cfg(not(target_os = "android"))]
use stratomicon_core::{
    if_none_match_matches, parse_single_byte_range, probe_opened_media_file, ByteRangeResult,
    CoreApi, CoreError, PluginPermission, MAX_HTTP_RANGE_CHUNK_BYTES, MAX_VAULT_BINARY_BYTES,
};
#[cfg(not(target_os = "android"))]
use stratomicon_library::{
    encode_base64, generate_base62_id, is_video_container_mime, split_file_name_stem_extension,
};
use stratomicon_protocol::ConditionalBinaryResponse;
#[cfg(not(target_os = "android"))]
use stratomicon_protocol::MediaProbeReportDto;

use crate::dto::PluginDescriptorDto;
use crate::error::IpcError;
#[cfg(not(target_os = "android"))]
use crate::fs_open_flags::is_symlink_or_reparse_point;
#[cfg(not(target_os = "android"))]
use crate::http_conditional::{
    format_http_imf_fixdate, format_weak_etag_from_metadata, matches_http_date_if_range,
    RawIfRangeHeader,
};

use super::dto::SystemFileBinaryDto;
#[cfg(not(target_os = "android"))]
use super::shared::{
    is_hidden_entry_name, open_verified_directory, open_verified_regular_file,
    paths_refer_to_same_entry, validate_system_path, MapSystemFsIo, VerifiedDirectory,
    MAX_DIR_ENTRIES,
};

/// Leading sniff sample size matching `stratomicon-core` file classification (`8 KiB`).
#[cfg(not(target_os = "android"))]
const CLASSIFICATION_SAMPLE_BYTES: usize = 8 * 1024;

/// Maximum byte size accepted when reading an adjacent single companion `.srt` subtitle file (`2 MiB`).
#[cfg(not(target_os = "android"))]
pub(crate) const MAX_COMPANION_SUBTITLE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum consecutive skipped sibling candidates during a single `step_system_file_grant_sibling`.
#[cfg(not(target_os = "android"))]
pub(crate) const MAX_SIBLING_STEP_PROBES: usize = 64;

/// Maximum live out-of-vault single-file capability grants retained concurrently (LRU eviction).
#[cfg(not(target_os = "android"))]
pub(crate) const MAX_SYSTEM_FILE_GRANTS: usize = 64;

/// Maximum retry attempts when generating a non-colliding Base62 capability token.
#[cfg(not(target_os = "android"))]
const MAX_TOKEN_GENERATION_ATTEMPTS: usize = 8;

/// Exact Base62 character length for unguessable system-file capability tokens (~262 bits entropy).
pub(crate) const SYSTEM_FILE_GRANT_TOKEN_LEN: usize = 44;

/// Idle wall-clock TTL after which an unaccessed desktop system-file grant expires (`30 min`).
#[cfg(not(target_os = "android"))]
const SYSTEM_FILE_GRANT_IDLE_TTL: Duration = Duration::from_mins(30);

/// Absolute maximum wall-clock lifetime of a desktop system-file grant regardless of activity (`6 h`).
#[cfg(not(target_os = "android"))]
const SYSTEM_FILE_GRANT_MAX_TTL: Duration = Duration::from_hours(6);

/// Conditional read/HEAD outcome for a verified system-file grant paired with its optional
/// RFC 9110 `IMF-fixdate` `Last-Modified` header value.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ConditionalGrantResponse {
    /// Optional RFC 9110 `IMF-fixdate` `Last-Modified` timestamp derived from the opened file.
    pub(crate) last_modified: Option<String>,
    /// Underlying conditional binary payload or metadata response.
    pub(crate) response: ConditionalBinaryResponse,
}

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
    /// Optional caller-supplied ordered sibling list (validated, deduplicated, bounded).
    pub(crate) explicit_siblings: Option<Vec<PathBuf>>,
    /// Base filename segment.
    pub(crate) file_name: String,
    /// Pinned Unix inode ID.
    #[cfg(unix)]
    pub(crate) inode: u64,
    /// Winning active viewer plugin identifier receiving this grant.
    pub(crate) target_plugin_id: String,
    /// Active `vault_epoch` at grant creation time.
    pub(crate) vault_epoch: u64,
    /// Declared `region window` slot identifier for the target viewer plugin.
    pub(crate) window_slot: String,
}

/// Ordered candidate list prepared for a single sibling-step navigation operation.
#[cfg(not(target_os = "android"))]
pub(crate) struct SystemSiblingStepPlan {
    /// Ordered `(original_index, path)` targets walking strictly in the requested direction.
    pub(crate) candidates: Vec<(usize, PathBuf)>,
    /// True when the list comes from caller-supplied `explicit_siblings` rather than folder scan.
    pub(crate) is_explicit: bool,
    /// Total sibling count prior to probing candidates.
    pub(crate) total_count: usize,
}

/// Single sorted sibling entry discovered inside a verified non-symlink parent directory.
#[cfg(not(target_os = "android"))]
struct SameFolderSiblingEntry {
    file_name: String,
    path: PathBuf,
}

/// Bounded in-memory registry of single-file read-only system-file capability tokens.
pub(super) struct SystemFileGrantRegistry {
    #[cfg(not(target_os = "android"))]
    reconcile_state: Mutex<GrantReconcileState>,
    #[cfg(not(target_os = "android"))]
    state: Mutex<GrantStore>,
}

/// Coalesced background reconciliation state preventing unbounded worker spawns on event bursts.
#[cfg(not(target_os = "android"))]
struct GrantReconcileState {
    active: bool,
    pending_core: Option<Arc<Mutex<CoreApi>>>,
}

#[cfg(not(target_os = "android"))]
impl GrantReconcileState {
    const fn new() -> Self {
        Self {
            active: false,
            pending_core: None,
        }
    }

    fn enqueue(&mut self, core: Arc<Mutex<CoreApi>>) -> (bool, Option<Arc<Mutex<CoreApi>>>) {
        let replaced = self.pending_core.replace(core);
        if self.active {
            (false, replaced)
        } else {
            self.active = true;
            (true, replaced)
        }
    }

    fn next_step(&mut self) -> Option<Arc<Mutex<CoreApi>>> {
        let next = self.pending_core.take();
        if next.is_none() {
            self.active = false;
        }
        next
    }

    fn reset_after_spawn_failure(&mut self) -> Option<Arc<Mutex<CoreApi>>> {
        self.active = false;
        self.pending_core.take()
    }
}

/// Mutable backing map and LRU sequence counter guarded by [`SystemFileGrantRegistry`].
#[cfg(not(target_os = "android"))]
struct GrantStore {
    entries: BTreeMap<String, StoredGrant>,
    next_access_seq: u64,
}

/// Internal stored entry pairing a [`SystemFileGrant`] with its LRU sequence and wall-clock TTLs.
#[cfg(not(target_os = "android"))]
struct StoredGrant {
    grant: SystemFileGrant,
    last_accessed_at: Instant,
    last_accessed_seq: u64,
    minted_at: Instant,
}

#[cfg(not(target_os = "android"))]
impl StoredGrant {
    /// Returns true when this grant exceeded either its idle TTL or its hard maximum lifetime.
    fn is_expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.last_accessed_at) >= SYSTEM_FILE_GRANT_IDLE_TTL
            || now.saturating_duration_since(self.minted_at) >= SYSTEM_FILE_GRANT_MAX_TTL
    }
}

impl SystemFileGrantRegistry {
    /// Creates an empty system-file capability grant registry.
    #[must_use]
    pub(super) fn new() -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            reconcile_state: Mutex::new(GrantReconcileState::new()),
            #[cfg(not(target_os = "android"))]
            state: Mutex::new(GrantStore {
                entries: BTreeMap::new(),
                next_access_seq: 1,
            }),
        }
    }

    /// Returns true when at least one single-file capability grant is currently live.
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub(super) fn has_active_grants(&self) -> bool {
        self.state
            .lock()
            .is_ok_and(|store| !store.entries.is_empty())
    }

    /// Looks up a live grant by token, enforcing wall-clock TTL expiry and updating its LRU
    /// timestamp without holding locks across I/O.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for malformed tokens,
    /// [`IpcError::SystemFsNotFound`] when missing, expired, or revoked, or
    /// [`IpcError::StateUnavailable`] on lock poisoning.
    #[cfg(not(target_os = "android"))]
    pub(super) fn lookup(&self, token: &str) -> Result<SystemFileGrant, IpcError> {
        self.lookup_at(token, Instant::now())
    }

    /// Looks up a live grant at an explicit monotonic timestamp `now` (used by `lookup` and tests).
    #[cfg(not(target_os = "android"))]
    fn lookup_at(&self, token: &str, now: Instant) -> Result<SystemFileGrant, IpcError> {
        if !is_valid_grant_token(token) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        let mut store = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
        let is_expired = store
            .entries
            .get(token)
            .is_some_and(|entry| entry.is_expired(now));
        if is_expired {
            store.entries.remove(token);
            return Err(IpcError::SystemFsNotFound);
        }
        let access_seq = store.next_access_seq;
        store.next_access_seq = store.next_access_seq.saturating_add(1);
        let Some(entry) = store.entries.get_mut(token) else {
            return Err(IpcError::SystemFsNotFound);
        };
        entry.last_accessed_at = now;
        entry.last_accessed_seq = access_seq;
        Ok(entry.grant.clone())
    }

    /// Mints a new single-file capability grant token, opportunistically purging expired entries
    /// before evicting the least-recently-used entry at [`MAX_SYSTEM_FILE_GRANTS`].
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] on lock poison or [`IpcError::SystemFsOperationFailed`]
    /// if a unique token cannot be allocated.
    #[cfg(not(target_os = "android"))]
    pub(super) fn mint(&self, grant: SystemFileGrant) -> Result<String, IpcError> {
        self.mint_at(grant, Instant::now())
    }

    /// Mints a new single-file capability grant at an explicit monotonic timestamp `now`.
    #[cfg(not(target_os = "android"))]
    fn mint_at(&self, grant: SystemFileGrant, now: Instant) -> Result<String, IpcError> {
        let mut store = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
        store.entries.retain(|_, entry| !entry.is_expired(now));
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
                        last_accessed_at: now,
                        last_accessed_seq: access_seq,
                        minted_at: now,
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

    /// Schedules an off-lock plugin permission and active-state reconciliation for live grants.
    #[cfg(not(target_os = "android"))]
    pub(super) fn schedule_plugin_revocation_check(self: &Arc<Self>, core: Arc<Mutex<CoreApi>>) {
        if !self.has_active_grants() {
            return;
        }
        let (should_spawn, replaced_core) = {
            let Ok(mut reconcile) = self.reconcile_state.lock() else {
                return;
            };
            reconcile.enqueue(core)
        };
        drop(replaced_core);
        if !should_spawn {
            return;
        }
        let weak_registry = Arc::downgrade(self);
        if thread::Builder::new()
            .name("stratomicon-sysfs-grant-reconcile".to_owned())
            .spawn(move || run_grant_revocation_reconciler(&weak_registry))
            .is_err()
        {
            let dropped_core = self
                .reconcile_state
                .lock()
                .ok()
                .and_then(|mut reconcile| reconcile.reset_after_spawn_failure());
            drop(dropped_core);
        }
    }

    /// Returns the number of live grants currently stored (test helper).
    #[cfg(all(test, not(target_os = "android")))]
    #[must_use]
    pub(super) fn len(&self) -> usize {
        self.state.lock().map_or(0, |store| store.entries.len())
    }
}

/// Reconciles live single-file grants against `core` under the strict `core -> state` lock order.
#[cfg(not(target_os = "android"))]
fn reconcile_active_grants(core: &Arc<Mutex<CoreApi>>, registry: &SystemFileGrantRegistry) {
    if !registry.has_active_grants() {
        return;
    }
    let Ok(core_guard) = core.lock() else {
        return;
    };
    let Ok(mut store) = registry.state.lock() else {
        return;
    };
    store.entries.retain(|_, entry| {
        let caller_ok = core_guard
            .require_plugin_host_permission(
                &entry.grant.caller_plugin_id,
                PluginPermission::SystemFsRead,
            )
            .is_ok();
        let target_ok = core_guard.is_plugin_active(&entry.grant.target_plugin_id);
        caller_ok && target_ok
    });
}

/// Drains coalesced grant revocation checks until no further `PluginsChanged` signals are pending.
#[cfg(not(target_os = "android"))]
fn run_grant_revocation_reconciler(weak_registry: &Weak<SystemFileGrantRegistry>) {
    loop {
        let Some(registry) = weak_registry.upgrade() else {
            return;
        };
        let next_core = {
            let Ok(mut reconcile) = registry.reconcile_state.lock() else {
                return;
            };
            reconcile.next_step()
        };
        let Some(core_handle) = next_core else {
            return;
        };
        reconcile_active_grants(&core_handle, &registry);
    }
}

/// Returns true when `token` matches the exact Base62 syntax of a system-file capability token.
#[must_use]
pub(crate) fn is_valid_grant_token(token: &str) -> bool {
    token.len() == SYSTEM_FILE_GRANT_TOKEN_LEN
        && token.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

/// Validates, deduplicates, and bounds optional caller-supplied sibling paths, returning `None`
/// when empty or when the currently opened file is not present in the normalized list.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(crate) fn normalize_explicit_siblings(
    raw_siblings: Option<&[String]>,
    validated_current_path: &Path,
    current_canonical_path: &Path,
    allowed_extensions: &BTreeSet<String>,
) -> Option<Vec<PathBuf>> {
    let raw_list = raw_siblings?;
    if raw_list.is_empty() {
        return None;
    }
    let mut seen = BTreeSet::new();
    let mut ordered = Vec::with_capacity(raw_list.len().min(MAX_DIR_ENTRIES));
    let mut includes_current = false;
    for raw_entry in raw_list.iter().take(MAX_DIR_ENTRIES) {
        let Ok(validated) = validate_system_path(raw_entry) else {
            continue;
        };
        let Some(file_name) = validated
            .file_name()
            .and_then(|segment| segment.to_str())
            .filter(|name| !name.is_empty())
        else {
            continue;
        };
        let is_current = !includes_current
            && (validated == validated_current_path
                || validated == current_canonical_path
                || (validated.file_name() == current_canonical_path.file_name()
                    && paths_refer_to_same_entry(&validated, current_canonical_path)));
        if !is_current && !matches_allowed_extension(file_name, allowed_extensions) {
            continue;
        }
        if seen.insert(validated.clone()) {
            if is_current {
                includes_current = true;
            }
            ordered.push(validated);
        }
    }
    if includes_current && !ordered.is_empty() {
        Some(ordered)
    } else {
        None
    }
}

/// Computes `(sibling_index, sibling_count)` for an opened out-of-vault file using optional
/// `explicit_siblings` or bounded same-folder regular-file discovery.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(crate) fn resolve_open_sibling_position(
    validated_current_path: &Path,
    current_canonical_path: &Path,
    current_file_name: &str,
    explicit_siblings: Option<&[PathBuf]>,
    allowed_extensions: &BTreeSet<String>,
) -> (usize, usize) {
    if let Some(explicit) = explicit_siblings {
        if let Some(index) =
            find_explicit_sibling_index(explicit, validated_current_path, current_canonical_path)
        {
            return (index, explicit.len());
        }
    }
    let siblings = scan_same_folder_siblings(
        current_canonical_path,
        Some(current_file_name),
        allowed_extensions,
    );
    let index = siblings
        .iter()
        .position(|entry| entry.path == current_canonical_path)
        .unwrap_or(0);
    (index, siblings.len().max(1))
}

/// Builds an ordered step plan walking strictly in `offset` (`-1` or `1`) direction from `grant`.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(crate) fn build_sibling_step_plan(
    grant: &SystemFileGrant,
    allowed_extensions: &BTreeSet<String>,
    offset: i32,
) -> SystemSiblingStepPlan {
    if let Some(explicit) = grant.explicit_siblings.as_deref() {
        let Some(current_index) =
            find_explicit_sibling_index(explicit, &grant.canonical_path, &grant.canonical_path)
        else {
            return SystemSiblingStepPlan {
                candidates: Vec::new(),
                is_explicit: true,
                total_count: explicit.len(),
            };
        };
        let candidates = if offset < 0 {
            (0..current_index)
                .rev()
                .map(|index| (index, explicit[index].clone()))
                .collect()
        } else {
            ((current_index.saturating_add(1))..explicit.len())
                .map(|index| (index, explicit[index].clone()))
                .collect()
        };
        return SystemSiblingStepPlan {
            candidates,
            is_explicit: true,
            total_count: explicit.len(),
        };
    }

    let siblings = scan_same_folder_siblings(&grant.canonical_path, None, allowed_extensions);
    let total_count = siblings.len();
    if total_count == 0 {
        return SystemSiblingStepPlan {
            candidates: Vec::new(),
            is_explicit: false,
            total_count: 0,
        };
    }

    let candidates = if let Some(current_index) = siblings
        .iter()
        .position(|entry| entry.path == grant.canonical_path)
    {
        if offset < 0 {
            (0..current_index)
                .rev()
                .map(|index| (index, siblings[index].path.clone()))
                .collect()
        } else {
            ((current_index.saturating_add(1))..total_count)
                .map(|index| (index, siblings[index].path.clone()))
                .collect()
        }
    } else {
        // Current file vanished on disk; step cleanly from its sorted position.
        let insert_index = siblings
            .binary_search_by(|entry| compare_sibling_names(&entry.file_name, &grant.file_name))
            .unwrap_or_else(|index| index);
        if offset < 0 {
            (0..insert_index)
                .rev()
                .map(|index| (index, siblings[index].path.clone()))
                .collect()
        } else {
            (insert_index..total_count)
                .map(|index| (index, siblings[index].path.clone()))
                .collect()
        }
    };

    SystemSiblingStepPlan {
        candidates,
        is_explicit: false,
        total_count,
    }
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

/// Verifies `path` is a real non-symlink directory, checks Unix `(dev, ino)` canonical parity,
/// and returns both the pinned [`VerifiedDirectory`] guard and canonical path.
///
/// # Errors
///
/// Returns [`IpcError`] when `path` is a symlink/reparse point, swapped, not a directory, missing,
/// or unreadable.
#[cfg(not(target_os = "android"))]
pub(crate) fn verify_non_symlink_directory(
    path: &Path,
) -> Result<(VerifiedDirectory, PathBuf), IpcError> {
    let verified = open_verified_directory(path)?;
    let canonical = fs::canonicalize(path).map_sysfs_io()?;
    let canonical_meta = fs::symlink_metadata(&canonical).map_sysfs_io()?;
    if is_symlink_or_reparse_point(&canonical_meta) || !canonical_meta.is_dir() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    #[cfg(unix)]
    if !verified.identity().matches_metadata(&canonical_meta) {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok((verified, canonical))
}

/// Evaluates conditional `HEAD` headers (`304`, `206`, `416`, `200`) for one verified grant
/// without reading body bytes, emitting `Last-Modified` and honoring HTTP-date `If-Range`.
///
/// # Errors
///
/// Returns [`IpcError`] when the underlying file vanished, changed identity, or failed metadata reads.
#[cfg(not(target_os = "android"))]
pub(crate) fn head_grant_conditional(
    grant: &SystemFileGrant,
    if_none_match: Option<&str>,
    if_range: &RawIfRangeHeader<'_>,
    range_header: Option<&str>,
) -> Result<ConditionalGrantResponse, IpcError> {
    let (_file, metadata) = open_verified_grant_file(grant)?;
    let (etag, total_size) = format_weak_etag_from_metadata(&metadata);
    let modified = metadata.modified().ok();
    let last_modified = modified.and_then(format_http_imf_fixdate);
    if if_none_match_matches(if_none_match, &etag) {
        return Ok(ConditionalGrantResponse {
            last_modified,
            response: ConditionalBinaryResponse::NotModified { etag },
        });
    }
    let effective_range =
        resolve_grant_effective_range(if_range, range_header, modified, last_modified.as_deref());
    if let Some(raw_range) = effective_range {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return Ok(ConditionalGrantResponse {
                    last_modified: None,
                    response: ConditionalBinaryResponse::RangeNotSatisfiable { total_size },
                });
            }
            ByteRangeResult::Satisfied { end, start } => {
                return Ok(ConditionalGrantResponse {
                    last_modified,
                    response: ConditionalBinaryResponse::PartialHead {
                        content_type: grant.content_type,
                        end,
                        etag,
                        start,
                        total_size,
                    },
                });
            }
        }
    }
    Ok(ConditionalGrantResponse {
        last_modified,
        response: ConditionalBinaryResponse::Head {
            content_type: grant.content_type,
            etag,
            supports_ranges: true,
            total_size,
        },
    })
}

/// Probes bounded media/image container headers from one verified capability grant without
/// buffering full file payloads or enforcing [`MAX_VAULT_BINARY_BYTES`].
///
/// # Errors
///
/// Returns [`IpcError`] when the target vanished, changed identity, or fails header I/O.
#[cfg(not(target_os = "android"))]
pub(crate) fn probe_grant_media(grant: &SystemFileGrant) -> Result<MediaProbeReportDto, IpcError> {
    let (mut file, metadata) = open_verified_grant_file(grant)?;
    let report = probe_opened_media_file(
        &mut file,
        metadata.len(),
        &grant.file_name,
        grant.content_type,
    )?;
    Ok(MediaProbeReportDto::from(report))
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

/// Reads at most one adjacent regular non-symlink `<stem>.srt` subtitle file (`<= 2 MiB`) sitting
/// in the same verified directory as a live video capability grant.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when the granted video itself vanished or changed
/// identity, [`IpcError::Core`] with `BinaryFileTooLarge` when the matched `.srt` exceeds `2 MiB`,
/// or [`IpcError`] on unexpected I/O errors.
#[cfg(not(target_os = "android"))]
pub(crate) fn read_grant_companion_subtitle(
    grant: &SystemFileGrant,
) -> Result<Option<SystemFileBinaryDto>, IpcError> {
    if !is_video_container_mime(grant.content_type) {
        return Ok(None);
    }
    let _verified_video = open_verified_grant_file(grant)?;
    let (video_stem, _) = split_file_name_stem_extension(&grant.file_name);
    if video_stem.is_empty() {
        return Ok(None);
    }
    let Some(parent_dir) = grant.canonical_path.parent() else {
        return Ok(None);
    };
    let Ok(verified_dir) = open_verified_directory(parent_dir) else {
        return Ok(None);
    };
    let Some((matched_raw_name, matched_file_name)) =
        find_companion_srt_in_directory(&verified_dir, video_stem)
    else {
        return Ok(None);
    };
    if verified_dir.verify_path_unchanged().is_err() {
        return Ok(None);
    }
    let subtitle_io_path = verified_dir.child_io_path(&matched_raw_name);
    let Ok(subtitle_file) = open_verified_regular_file(&subtitle_io_path) else {
        return Ok(None);
    };
    let subtitle_metadata = subtitle_file.metadata().map_sysfs_io()?;
    let bytes = read_bounded_file_bytes(
        subtitle_file,
        &subtitle_metadata,
        MAX_COMPANION_SUBTITLE_BYTES,
    )?;
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    Ok(Some(SystemFileBinaryDto {
        bytes_base64: encode_base64(&bytes),
        file_name: matched_file_name,
        mime_type: "application/x-subrip; charset=utf-8".to_owned(),
        size_bytes,
    }))
}

/// Reads conditional `GET` bytes (`304`, `206`, `416`, `200`) from one verified grant, emitting
/// `Last-Modified`, honoring HTTP-date `If-Range`, and tolerating short/empty range reads.
///
/// # Errors
///
/// Returns [`IpcError`] when the target vanished, changed identity, exceeds size bounds, or fails I/O.
#[cfg(not(target_os = "android"))]
pub(crate) fn read_grant_conditional(
    grant: &SystemFileGrant,
    if_none_match: Option<&str>,
    if_range: &RawIfRangeHeader<'_>,
    range_header: Option<&str>,
) -> Result<ConditionalGrantResponse, IpcError> {
    let (mut file, metadata) = open_verified_grant_file(grant)?;
    let (etag, total_size) = format_weak_etag_from_metadata(&metadata);
    let modified = metadata.modified().ok();
    let last_modified = modified.and_then(format_http_imf_fixdate);
    if if_none_match_matches(if_none_match, &etag) {
        return Ok(ConditionalGrantResponse {
            last_modified,
            response: ConditionalBinaryResponse::NotModified { etag },
        });
    }
    let effective_range =
        resolve_grant_effective_range(if_range, range_header, modified, last_modified.as_deref());
    if let Some(raw_range) = effective_range {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return Ok(ConditionalGrantResponse {
                    last_modified: None,
                    response: ConditionalBinaryResponse::RangeNotSatisfiable { total_size },
                });
            }
            ByteRangeResult::Satisfied { end, start } => {
                return read_opened_grant_range_response(
                    &mut file,
                    start,
                    end,
                    total_size,
                    grant.content_type,
                    etag,
                    last_modified,
                );
            }
        }
    }
    let body = read_bounded_grant_bytes(file, &metadata)?;
    Ok(ConditionalGrantResponse {
        last_modified,
        response: ConditionalBinaryResponse::Full {
            body,
            content_type: grant.content_type,
            etag,
            supports_ranges: true,
        },
    })
}

/// Android stub rejecting conditional grant reads.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub(crate) fn android_unavailable_conditional() -> Result<ConditionalGrantResponse, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Compares two filenames ASCII case-insensitively with an exact byte tie-breaker.
#[cfg(not(target_os = "android"))]
fn compare_sibling_names(left: &str, right: &str) -> Ordering {
    for (left_byte, right_byte) in left.bytes().zip(right.bytes()) {
        let ordering = left_byte
            .to_ascii_lowercase()
            .cmp(&right_byte.to_ascii_lowercase());
        if ordering != Ordering::Equal {
            return ordering;
        }
    }
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

/// Finds the current file index inside a caller-supplied explicit sibling list.
#[cfg(not(target_os = "android"))]
fn find_explicit_sibling_index(
    explicit: &[PathBuf],
    validated_current_path: &Path,
    current_canonical_path: &Path,
) -> Option<usize> {
    let target_name = current_canonical_path.file_name();
    explicit.iter().position(|candidate| {
        candidate == validated_current_path
            || candidate == current_canonical_path
            || (candidate.file_name() == target_name
                && paths_refer_to_same_entry(candidate, current_canonical_path))
    })
}

/// Returns true when `path` carries the Windows hidden attribute (always false on Unix).
#[cfg(windows)]
fn is_windows_hidden_sibling(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    fs::symlink_metadata(path)
        .is_ok_and(|metadata| (metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0)
}

/// Returns false on non-Windows platforms.
#[cfg(all(not(windows), not(target_os = "android")))]
const fn is_windows_hidden_sibling(_path: &Path) -> bool {
    false
}

/// Returns true when `file_name` ends with an extension present in `allowed_extensions` (zero alloc).
#[cfg(not(target_os = "android"))]
fn matches_allowed_extension(file_name: &str, allowed_extensions: &BTreeSet<String>) -> bool {
    let (_, extension) = split_file_name_stem_extension(file_name);
    if extension.is_empty() {
        return false;
    }
    allowed_extensions
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(extension))
}

/// Scans immediate regular non-symlink children in `current_canonical_path`'s verified parent
/// directory, filtering to non-hidden files matching `allowed_extensions` and sorting deterministically.
#[cfg(not(target_os = "android"))]
fn scan_same_folder_siblings(
    current_canonical_path: &Path,
    ensure_current_file_name: Option<&str>,
    allowed_extensions: &BTreeSet<String>,
) -> Vec<SameFolderSiblingEntry> {
    let mut entries = Vec::new();
    let Some(parent_dir) = current_canonical_path.parent() else {
        if let Some(current_name) = ensure_current_file_name {
            entries.push(SameFolderSiblingEntry {
                file_name: current_name.to_owned(),
                path: current_canonical_path.to_path_buf(),
            });
        }
        return entries;
    };
    let Ok(verified_dir) = open_verified_directory(parent_dir) else {
        if let Some(current_name) = ensure_current_file_name {
            entries.push(SameFolderSiblingEntry {
                file_name: current_name.to_owned(),
                path: current_canonical_path.to_path_buf(),
            });
        }
        return entries;
    };
    let Ok(read_dir) = verified_dir.read_dir() else {
        if let Some(current_name) = ensure_current_file_name {
            entries.push(SameFolderSiblingEntry {
                file_name: current_name.to_owned(),
                path: current_canonical_path.to_path_buf(),
            });
        }
        return entries;
    };

    let mut inspected_entries = 0_usize;
    let mut saw_current = false;
    for item_result in read_dir {
        if inspected_entries >= MAX_DIR_ENTRIES || entries.len() >= MAX_DIR_ENTRIES {
            break;
        }
        inspected_entries = inspected_entries.saturating_add(1);
        let Ok(item) = item_result else {
            continue;
        };
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
        let raw_name = item.file_name();
        let Some(name_str) = raw_name.to_str().filter(|name| !name.is_empty()) else {
            continue;
        };
        let child_path = verified_dir.child_logical_path(&raw_name);
        let is_current = child_path == current_canonical_path;
        if is_current {
            saw_current = true;
        } else if is_hidden_entry_name(&raw_name)
            || !matches_allowed_extension(name_str, allowed_extensions)
            || is_windows_hidden_sibling(&child_path)
        {
            continue;
        }
        entries.push(SameFolderSiblingEntry {
            file_name: name_str.to_owned(),
            path: child_path,
        });
    }

    if !saw_current {
        if let Some(current_name) = ensure_current_file_name {
            entries.push(SameFolderSiblingEntry {
                file_name: current_name.to_owned(),
                path: current_canonical_path.to_path_buf(),
            });
        }
    }

    entries
        .sort_unstable_by(|left, right| compare_sibling_names(&left.file_name, &right.file_name));
    entries
}

/// Re-opens a grant's canonical path without following symlinks and verifies its pinned file identity.
#[cfg(not(target_os = "android"))]
pub(crate) fn open_verified_grant_file(
    grant: &SystemFileGrant,
) -> Result<(File, Metadata), IpcError> {
    let file = open_verified_regular_file(&grant.canonical_path)?;
    let metadata = file.metadata().map_sysfs_io()?;
    #[cfg(unix)]
    if metadata.dev() != grant.device || metadata.ino() != grant.inode {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok((file, metadata))
}

/// Reads a bounded byte range from an opened grant file without failing on concurrent truncation,
/// returning `RangeNotSatisfiable` on empty reads and clamping `actual_end` on short reads.
#[cfg(not(target_os = "android"))]
fn read_opened_grant_range_response(
    file: &mut File,
    start: u64,
    end: u64,
    total_size: u64,
    content_type: &'static str,
    etag: String,
    last_modified: Option<String>,
) -> Result<ConditionalGrantResponse, IpcError> {
    let slice_len = usize::try_from(end.saturating_sub(start).saturating_add(1))
        .map_err(|_| IpcError::SystemFsOperationFailed)?;
    file.seek(SeekFrom::Start(start)).map_sysfs_io()?;
    let mut body = Vec::with_capacity(slice_len);
    let read_limit = u64::try_from(slice_len).unwrap_or(u64::MAX);
    file.by_ref()
        .take(read_limit)
        .read_to_end(&mut body)
        .map_sysfs_io()?;
    if body.is_empty() {
        let actual_size = file.metadata().map_or(total_size, |meta| meta.len());
        return Ok(ConditionalGrantResponse {
            last_modified: None,
            response: ConditionalBinaryResponse::RangeNotSatisfiable {
                total_size: actual_size,
            },
        });
    }
    let actual_end = start.saturating_add(u64::try_from(body.len()).unwrap_or(1).saturating_sub(1));
    Ok(ConditionalGrantResponse {
        last_modified,
        response: ConditionalBinaryResponse::Partial {
            body,
            content_type,
            end: actual_end,
            etag,
            start,
            total_size,
        },
    })
}

/// Evaluates an incoming `If-Range` header against a grant's `Last-Modified` date per RFC 9110
/// Section 13.1.5, returning `range_header` only when `If-Range` is absent or matches an aged date.
#[cfg(not(target_os = "android"))]
fn resolve_grant_effective_range<'a>(
    if_range: &RawIfRangeHeader<'_>,
    range_header: Option<&'a str>,
    modified: Option<SystemTime>,
    last_modified: Option<&str>,
) -> Option<&'a str> {
    match if_range {
        RawIfRangeHeader::Absent => range_header,
        RawIfRangeHeader::Invalid => None,
        RawIfRangeHeader::Present(candidate) => {
            if matches_http_date_if_range(candidate, modified, last_modified, SystemTime::now()) {
                range_header
            } else {
                None
            }
        }
    }
}

/// Reads an opened grant file into memory enforcing [`MAX_VAULT_BINARY_BYTES`].
#[cfg(not(target_os = "android"))]
fn read_bounded_grant_bytes(file: File, metadata: &Metadata) -> Result<Vec<u8>, IpcError> {
    read_bounded_file_bytes(file, metadata, MAX_VAULT_BINARY_BYTES)
}

/// Reads an opened regular file into memory enforcing `max_bytes` before and after reading.
#[cfg(not(target_os = "android"))]
fn read_bounded_file_bytes(
    file: File,
    metadata: &Metadata,
    max_bytes: usize,
) -> Result<Vec<u8>, IpcError> {
    let declared_len = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if declared_len > max_bytes {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: declared_len,
            max_length: max_bytes,
        }));
    }
    let mut buffer = Vec::with_capacity(declared_len);
    let read_limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(read_limit)
        .read_to_end(&mut buffer)
        .map_sysfs_io()?;
    if buffer.len() > max_bytes {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: buffer.len(),
            max_length: max_bytes,
        }));
    }
    Ok(buffer)
}

/// Finds at most one immediate regular non-symlink, non-hidden `<stem>.srt` file inside
/// `verified_dir`, preferring exact-case stem + lowercase `.srt` deterministically.
#[cfg(not(target_os = "android"))]
fn find_companion_srt_in_directory(
    verified_dir: &VerifiedDirectory,
    video_stem: &str,
) -> Option<(OsString, String)> {
    let read_dir = verified_dir.read_dir().ok()?;
    let video_stem_lower = video_stem.to_lowercase();
    let mut best_candidate: Option<(u8, String, OsString)> = None;
    let mut inspected_entries = 0_usize;

    for item_result in read_dir {
        if inspected_entries >= MAX_DIR_ENTRIES {
            break;
        }
        inspected_entries = inspected_entries.saturating_add(1);
        let Ok(item) = item_result else {
            continue;
        };
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
        let raw_name = item.file_name();
        if is_hidden_entry_name(&raw_name) {
            continue;
        }
        let Some(name_str) = raw_name.to_str().filter(|name| !name.is_empty()) else {
            continue;
        };
        let (subtitle_stem, subtitle_extension) = split_file_name_stem_extension(name_str);
        if !subtitle_extension.eq_ignore_ascii_case(".srt")
            || subtitle_stem.to_lowercase() != video_stem_lower
        {
            continue;
        }
        let child_logical_path = verified_dir.child_logical_path(&raw_name);
        if is_windows_hidden_sibling(&child_logical_path) {
            continue;
        }
        let rank = if subtitle_stem == video_stem && subtitle_extension == ".srt" {
            0_u8
        } else if subtitle_stem == video_stem {
            1_u8
        } else {
            2_u8
        };
        let is_better = match &best_candidate {
            None => true,
            Some((best_rank, best_name, _)) => (rank, name_str) < (*best_rank, best_name.as_str()),
        };
        if is_better {
            best_candidate = Some((rank, name_str.to_owned(), raw_name));
            if rank == 0 {
                break;
            }
        }
    }

    best_candidate.map(|(_, file_name, raw_name)| (raw_name, file_name))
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
            explicit_siblings: None,
            file_name: "photo.webp".to_owned(),
            #[cfg(unix)]
            inode: 2,
            target_plugin_id: target.to_owned(),
            vault_epoch: 7,
            window_slot: "viewer".to_owned(),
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
                "app-media",
                Path::new("/tmp/0.webp"),
            ))
            .expect("mint first");
        assert!(is_valid_grant_token(&first));
        let second = registry
            .mint(sample_grant(
                "ext-files",
                "app-media",
                Path::new("/tmp/1.webp"),
            ))
            .expect("mint second");

        // Touch `first` so `second` becomes LRU.
        assert!(registry.lookup(&first).is_ok());

        for index in 2..MAX_SYSTEM_FILE_GRANTS {
            let path = PathBuf::from(format!("/tmp/{index}.webp"));
            assert!(registry
                .mint(sample_grant("ext-files", "app-media", &path))
                .is_ok());
        }
        assert_eq!(registry.len(), MAX_SYSTEM_FILE_GRANTS);

        // One more mint evicts LRU (`second`) while preserving recently accessed `first`.
        let overflow = registry
            .mint(sample_grant(
                "ext-files",
                "app-media",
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
        registry.revoke_for_plugin("app-media");
        assert_eq!(registry.len(), 0);
    }

    #[test]
    fn grant_registry_enforces_idle_and_max_ttl_and_opportunistically_purges_on_mint() {
        let registry = SystemFileGrantRegistry::new();
        let start = Instant::now();
        let active_token = registry
            .mint_at(
                sample_grant("ext-files", "app-media", Path::new("/tmp/active.webp")),
                start,
            )
            .expect("mint active");
        let idle_token = registry
            .mint_at(
                sample_grant("ext-files", "app-media", Path::new("/tmp/idle.webp")),
                start,
            )
            .expect("mint idle");

        // Accessing `active_token` at +20m extends its idle window past 30m.
        assert!(registry
            .lookup_at(&active_token, start + Duration::from_mins(20))
            .is_ok());

        // At +31m `idle_token` is expired while `active_token` remains live.
        assert!(matches!(
            registry.lookup_at(&idle_token, start + Duration::from_mins(31)),
            Err(IpcError::SystemFsNotFound)
        ));
        assert!(registry
            .lookup_at(&active_token, start + Duration::from_mins(31))
            .is_ok());

        // Opportunistic purge on mint removes expired entries before evicting fresh ones.
        let expired_on_mint = registry
            .mint_at(
                sample_grant("ext-files", "app-media", Path::new("/tmp/stale.webp")),
                start + Duration::from_mins(31),
            )
            .expect("mint stale");
        assert_eq!(registry.len(), 2);
        let fresh_after_purge = registry
            .mint_at(
                sample_grant("ext-files", "app-media", Path::new("/tmp/fresh.webp")),
                start + Duration::from_mins(65),
            )
            .expect("mint after purge");
        assert_eq!(
            registry.len(),
            1,
            "expired entries must be purged opportunistically during mint"
        );
        assert!(matches!(
            registry.lookup_at(&expired_on_mint, start + Duration::from_mins(65)),
            Err(IpcError::SystemFsNotFound)
        ));
        assert!(registry
            .lookup_at(&fresh_after_purge, start + Duration::from_mins(65))
            .is_ok());

        // Hard 6-hour max TTL expires grants even when kept continuously warm.
        let mut cursor = start + Duration::from_mins(65);
        for _ in 0..16 {
            cursor += Duration::from_mins(20);
            assert!(registry.lookup_at(&fresh_after_purge, cursor).is_ok());
        }
        assert!(
            matches!(
                registry.lookup_at(
                    &fresh_after_purge,
                    start + Duration::from_mins(65) + SYSTEM_FILE_GRANT_MAX_TTL,
                ),
                Err(IpcError::SystemFsNotFound)
            ),
            "grant must expire at hard max TTL regardless of recent accesses"
        );
    }

    #[test]
    fn grant_range_read_handles_short_reads_empty_reads_and_large_video_if_range() {
        use std::fs::OpenOptions;
        use std::io::Write;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{Duration, UNIX_EPOCH};

        static GRANT_TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let seq = GRANT_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let temp_dir = std::env::temp_dir().join(format!(
            "stratomicon-grant-range-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&temp_dir).expect("create temp dir");

        // 1. Short read when file shrinks mid-request clamps actual_end instead of failing UnexpectedEof.
        let shrink_path = temp_dir.join("shrink.bin");
        fs::write(&shrink_path, vec![b'A'; 100]).expect("write 100 bytes");
        let mut shrink_file = File::open(&shrink_path).expect("open shrink.bin");
        OpenOptions::new()
            .write(true)
            .open(&shrink_path)
            .expect("open for truncate")
            .set_len(60)
            .expect("truncate to 60 bytes");
        let short_outcome = read_opened_grant_range_response(
            &mut shrink_file,
            50,
            99,
            100,
            "application/octet-stream",
            "W/\"100-1\"".to_owned(),
            Some("Wed, 21 Oct 2026 07:28:00 GMT".to_owned()),
        )
        .expect("short read must return Partial rather than UnexpectedEof");
        match short_outcome.response {
            ConditionalBinaryResponse::Partial {
                body,
                end,
                start,
                total_size,
                ..
            } => {
                assert_eq!(body.len(), 10);
                assert_eq!(start, 50);
                assert_eq!(end, 59);
                assert_eq!(total_size, 100);
            }
            other => assert_eq!(format!("{other:?}"), "Partial"),
        }

        // 2. Empty read when file truncated below start returns RangeNotSatisfiable with actual size.
        OpenOptions::new()
            .write(true)
            .open(&shrink_path)
            .expect("open for second truncate")
            .set_len(20)
            .expect("truncate to 20 bytes");
        let empty_outcome = read_opened_grant_range_response(
            &mut shrink_file,
            50,
            99,
            100,
            "application/octet-stream",
            "W/\"100-1\"".to_owned(),
            None,
        )
        .expect("empty read must return RangeNotSatisfiable");
        assert_eq!(
            empty_outcome.response,
            ConditionalBinaryResponse::RangeNotSatisfiable { total_size: 20 }
        );

        // 3. Large >32 MiB sparse video with aged mtime emits Last-Modified and returns 206 on HTTP-date If-Range.
        let large_size = u64::try_from(MAX_VAULT_BINARY_BYTES).expect("fits") + 1024 * 1024;
        let video_path = temp_dir.join("large-video.mp4");
        {
            let mut file = File::create(&video_path).expect("create sparse video");
            file.set_len(large_size).expect("set sparse length");
            file.seek(SeekFrom::Start(large_size - 8))
                .expect("seek tail");
            file.write_all(b"SYSVIDEO").expect("write tail");
            file.set_modified(SystemTime::now() - Duration::from_secs(10))
                .expect("age mtime >= 1s");
        }
        let meta = open_and_sample_system_file(&video_path).expect("sample large video");
        let grant = SystemFileGrant {
            caller_plugin_id: "ext-files".to_owned(),
            canonical_path: meta.canonical_path,
            content_type: "video/mp4",
            #[cfg(unix)]
            device: meta.device,
            explicit_siblings: None,
            file_name: meta.file_name,
            #[cfg(unix)]
            inode: meta.inode,
            target_plugin_id: "app-media".to_owned(),
            vault_epoch: 1,
            window_slot: "viewer".to_owned(),
        };

        let head = head_grant_conditional(&grant, None, &RawIfRangeHeader::Absent, None)
            .expect("HEAD large grant");
        let expected_mtime_ns = fs::symlink_metadata(&video_path)
            .expect("video metadata")
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map_or(0_u128, |duration| duration.as_nanos());
        let expected_etag =
            stratomicon_library::http::format_weak_mtime_etag(expected_mtime_ns, large_size);
        assert!(
            matches!(
                head.response,
                ConditionalBinaryResponse::Head { ref etag, .. } if etag == &expected_etag
            ),
            "HEAD grant must emit canonical hex weak ETag `{expected_etag}`"
        );
        let last_modified = head
            .last_modified
            .expect("HEAD must emit Last-Modified IMF-fixdate");
        assert!(last_modified.ends_with(" GMT"));

        let range_spec = format!("bytes={}-{}", large_size - 8, large_size - 1);
        let partial = read_grant_conditional(
            &grant,
            None,
            &RawIfRangeHeader::Present(&last_modified),
            Some(&range_spec),
        )
        .expect("matching HTTP-date If-Range must return Partial 206");
        assert_eq!(
            partial.last_modified.as_deref(),
            Some(last_modified.as_str())
        );
        match partial.response {
            ConditionalBinaryResponse::Partial {
                body,
                end,
                start,
                total_size,
                ..
            } => {
                assert_eq!(body.as_slice(), b"SYSVIDEO");
                assert_eq!(start, large_size - 8);
                assert_eq!(end, large_size - 1);
                assert_eq!(total_size, large_size);
            }
            other => assert_eq!(format!("{other:?}"), "Partial"),
        }

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn verify_non_symlink_directory_pins_identity_and_rejects_symlinks_and_files() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::UNIX_EPOCH;

        static VERIFY_DIR_SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = VERIFY_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let temp_root = std::env::temp_dir().join(format!(
            "stratomicon-verify-dir-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let real_directory = temp_root.join("real");
        let regular_file = temp_root.join("plain.txt");
        fs::create_dir_all(&real_directory).expect("create real dir");
        fs::write(&regular_file, "file").expect("write file");

        let (verified, canonical) =
            verify_non_symlink_directory(&real_directory).expect("real dir verifies");
        assert_eq!(
            canonical,
            fs::canonicalize(&real_directory).expect("canonical real dir")
        );
        assert!(verified.verify_path_unchanged().is_ok());

        assert!(matches!(
            verify_non_symlink_directory(&regular_file),
            Err(IpcError::SystemFsInvalidPath)
        ));

        #[cfg(unix)]
        {
            let link_directory = temp_root.join("link-dir");
            std::os::unix::fs::symlink(&real_directory, &link_directory).expect("symlink dir");
            assert!(matches!(
                verify_non_symlink_directory(&link_directory),
                Err(IpcError::SystemFsInvalidPath)
            ));

            // Swapping the directory out from under the pinned VerifiedDirectory is detected.
            let moved_directory = temp_root.join("moved-real");
            fs::rename(&real_directory, &moved_directory).expect("move real dir");
            std::os::unix::fs::symlink(&moved_directory, &real_directory)
                .expect("replace with symlink");
            assert!(matches!(
                verified.verify_path_unchanged(),
                Err(IpcError::SystemFsInvalidPath)
            ));
        }
        drop(verified);

        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn read_grant_companion_subtitle_loads_single_exact_stem_srt_and_enforces_security_bounds() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::UNIX_EPOCH;

        static SUBTITLE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = SUBTITLE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let temp_root = std::env::temp_dir().join(format!(
            "stratomicon-grant-srt-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&temp_root).expect("create temp root");

        let make_video_grant = |video_path: &Path, content_type: &'static str| -> SystemFileGrant {
            let meta = open_and_sample_system_file(video_path).expect("sample system file");
            SystemFileGrant {
                caller_plugin_id: "ext-files".to_owned(),
                canonical_path: meta.canonical_path,
                content_type,
                #[cfg(unix)]
                device: meta.device,
                explicit_siblings: None,
                file_name: meta.file_name,
                #[cfg(unix)]
                inode: meta.inode,
                target_plugin_id: "app-media".to_owned(),
                vault_epoch: 1,
                window_slot: "viewer".to_owned(),
            }
        };

        // 1. Exact stem match loads single .srt while ignoring language-suffixed and other files.
        let video_path = temp_root.join("Episode 01.mp4");
        fs::write(&video_path, b"\x00\x00\x00\x18ftypmp42").expect("write video");
        fs::write(
            temp_root.join("Episode 01.en.srt"),
            "1\n00:00:01,000 --> 00:00:02,000\nWrong lang suffix\n",
        )
        .expect("write lang-suffixed srt");
        fs::write(
            temp_root.join("other.srt"),
            "1\n00:00:01,000 --> 00:00:02,000\nOther\n",
        )
        .expect("write other srt");
        let video_grant = make_video_grant(&video_path, "video/mp4");
        assert!(
            read_grant_companion_subtitle(&video_grant)
                .expect("missing exact stem returns None")
                .is_none(),
            "language-suffixed .en.srt must not match single exact-stem .srt rule"
        );

        let exact_srt_text = "1\n00:00:01,000 --> 00:00:02,500\nHallo Welt\n";
        fs::write(temp_root.join("Episode 01.srt"), exact_srt_text).expect("write exact srt");
        let loaded = read_grant_companion_subtitle(&video_grant)
            .expect("read exact companion srt")
            .expect("exact companion srt present");
        assert_eq!(loaded.file_name, "Episode 01.srt");
        assert_eq!(loaded.mime_type, "application/x-subrip; charset=utf-8");
        assert_eq!(
            loaded.size_bytes,
            u64::try_from(exact_srt_text.len()).expect("len fits")
        );
        assert_eq!(
            loaded.bytes_base64,
            encode_base64(exact_srt_text.as_bytes())
        );

        // 1b. RealMedia video container grants also load exact-stem companion .srt files.
        let rm_path = temp_root.join("Episode 01.rm");
        fs::write(&rm_path, b".RMF\x00\x00\x00\x12").expect("write rm video");
        let rm_grant = make_video_grant(&rm_path, "application/vnd.rn-realmedia");
        let rm_loaded = read_grant_companion_subtitle(&rm_grant)
            .expect("read exact companion srt for realmedia")
            .expect("exact companion srt present for realmedia");
        assert_eq!(rm_loaded.file_name, "Episode 01.srt");

        // 2. Non-video grants never read companion .srt files.
        let image_path = temp_root.join("Episode 01.png");
        fs::write(&image_path, b"\x89PNG\r\n\x1a\n").expect("write png");
        let image_grant = make_video_grant(&image_path, "image/png");
        assert!(
            read_grant_companion_subtitle(&image_grant)
                .expect("non-video grant returns None")
                .is_none(),
            "non-video grants must ignore adjacent .srt files"
        );

        // 3. Symlink .srt is skipped safely without following.
        #[cfg(unix)]
        {
            let link_video = temp_root.join("SymlinkClip.mp4");
            let secret_target = temp_root.join("secret.txt");
            fs::write(&link_video, b"\x00\x00\x00\x18ftypmp42").expect("write symlink clip");
            fs::write(&secret_target, "1\n00:00:00,000 --> 00:00:01,000\nSecret\n")
                .expect("write secret target");
            std::os::unix::fs::symlink(&secret_target, temp_root.join("SymlinkClip.srt"))
                .expect("create srt symlink");
            let link_grant = make_video_grant(&link_video, "video/mp4");
            assert!(
                read_grant_companion_subtitle(&link_grant)
                    .expect("symlink srt must be ignored")
                    .is_none(),
                "symlinked companion .srt must never be read"
            );
        }

        // 4. Oversized >2 MiB companion .srt returns BinaryFileTooLarge.
        let big_video = temp_root.join("HugeSub.mp4");
        fs::write(&big_video, b"\x00\x00\x00\x18ftypmp42").expect("write big video");
        let big_srt_bytes = vec![b'A'; MAX_COMPANION_SUBTITLE_BYTES + 1];
        fs::write(temp_root.join("HugeSub.srt"), &big_srt_bytes).expect("write oversized srt");
        let big_grant = make_video_grant(&big_video, "video/mp4");
        assert!(
            matches!(
                read_grant_companion_subtitle(&big_grant),
                Err(IpcError::Core(CoreError::BinaryFileTooLarge { .. }))
            ),
            "companion .srt exceeding 2 MiB must fail with BinaryFileTooLarge"
        );

        let _ = fs::remove_dir_all(&temp_root);
    }
}
