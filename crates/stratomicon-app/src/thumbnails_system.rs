// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only out-of-vault `system_fs` thumbnail capability grants, off-lock thumbnail
//! resolution, bounded animated raster passthrough, and Tier B desktop file/folder previews.
//!
//! Android targets return explicit [`IpcError::SystemFsUnavailable`] stubs without compiling
//! desktop filesystem grant registries.

#[cfg(not(target_os = "android"))]
use std::collections::BTreeMap;
#[cfg(not(target_os = "android"))]
use std::fs::{self, File, Metadata};
#[cfg(not(target_os = "android"))]
use std::io::{Read, Seek, SeekFrom};
#[cfg(not(target_os = "android"))]
use std::path::PathBuf;
#[cfg(not(target_os = "android"))]
use std::sync::{Arc, Mutex, Weak};
#[cfg(not(target_os = "android"))]
use std::thread;
#[cfg(not(target_os = "android"))]
use std::time::{Duration, Instant};

use serde::Serialize;
#[cfg(not(target_os = "android"))]
use stratomicon_core::{
    build_folder_preview, build_regular_file_preview, encode_base64, if_none_match_matches,
    CoreApi, CoreError, PluginPermission, PreparedThumbnailJob, ThumbnailArtifact, ThumbnailBucket,
    ThumbnailDomain, ThumbnailResolution, VaultContainmentCheck,
};
#[cfg(not(target_os = "android"))]
use stratomicon_library::{
    encode_hex_lower, generate_base62_id, inspect_image_header, mime_type_for_path,
    ImageHeaderInfo, Sha256,
};
#[cfg(not(target_os = "android"))]
use stratomicon_protocol::{parse_thumbnail_bucket, CoreBridge};
use stratomicon_protocol::{FilePreviewDto, ThumbnailResolutionDto};

use crate::dto::PluginDescriptorDto;
use crate::error::IpcError;
#[cfg(not(target_os = "android"))]
use crate::fs_open_flags::is_symlink_or_reparse_point;
#[cfg(not(target_os = "android"))]
use crate::system_fs::grants::{
    is_valid_grant_token, open_and_sample_system_file, open_verified_pinned_regular_file,
    validate_open_system_path, verify_non_symlink_directory, SYSTEM_FILE_GRANT_TOKEN_LEN,
};

/// Maximum live desktop system-file thumbnail capability grants retained concurrently (LRU).
#[cfg(not(target_os = "android"))]
pub(crate) const MAX_SYSTEM_THUMB_GRANTS: usize = 512;

/// Leading bytes buffered during streaming animated-source hashing for natural header inspection.
#[cfg(not(target_os = "android"))]
const ANIMATED_HEADER_SAMPLE_BYTES: usize = 64 * 1024;

/// Canonical provider identifier reported for bounded native animated raster passthroughs.
#[cfg(not(target_os = "android"))]
const ANIMATED_PASSTHROUGH_PROVIDER_ID: &str = "os:animated:passthrough";

/// Maximum animated source raster bytes served directly over `stratomicon-plugin://thumb/system/<token>` (`16 MiB`).
#[cfg(not(target_os = "android"))]
const MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum animated source raster bytes returned as base64 over sandboxed iframe RPC (`8 MiB`).
#[cfg(not(target_os = "android"))]
const MAX_RPC_ANIMATED_PASSTHROUGH_BYTES: u64 = 8 * 1024 * 1024;

/// Maximum retry attempts when generating a non-colliding Base62 thumbnail capability token.
#[cfg(not(target_os = "android"))]
const MAX_TOKEN_GENERATION_ATTEMPTS: usize = 8;

/// Idle wall-clock TTL after which an unaccessed desktop thumbnail grant expires (`30 min`).
#[cfg(not(target_os = "android"))]
const SYSTEM_THUMB_GRANT_IDLE_TTL: Duration = Duration::from_mins(30);

/// Absolute maximum wall-clock lifetime of a desktop thumbnail grant regardless of activity (`6 h`).
#[cfg(not(target_os = "android"))]
const SYSTEM_THUMB_GRANT_MAX_TTL: Duration = Duration::from_hours(6);

/// Serializable wire response for `plugin_resolve_system_thumbnail_token`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "status")]
pub enum ResolvedSystemThumbnailTokenDto {
    /// Out-of-vault desktop file thumbnail (or bounded animated raster) ready via `/thumb/system/<token>`.
    #[serde(rename_all = "camelCase")]
    Ready {
        /// True when the source raster container is animated (`GIF`/`APNG`/`WebP`).
        animated: bool,
        /// True when served directly from Stratomicon's disposable disk cache.
        cache_hit: bool,
        /// MIME content type served at `/thumb/system/<token>` (`image/png`, or animated raster MIME).
        content_type: String,
        /// Strong quoted RFC 9110 `ETag` validator.
        etag: String,
        /// Rendered thumbnail height in pixels (or natural height when streaming animated source).
        height: u32,
        /// Winning provider identifier (`plugin:<id>` or `os:<platform>:<name>`).
        provider_id: String,
        /// Optional natural source image height in pixels.
        source_height: Option<u32>,
        /// Optional natural source image width in pixels.
        source_width: Option<u32>,
        /// Unguessable 44-character Base62 capability token for `stratomicon-plugin://thumb/system/<token>`.
        token: String,
        /// Rendered thumbnail width in pixels (or natural width when streaming animated source).
        width: u32,
    },
    /// No plugin provider or OS thumbnailer claims this file type (non-error steady state).
    #[serde(rename_all = "camelCase")]
    Unsupported {
        /// True when source header inspection detected a multi-frame animated raster image.
        animated: bool,
        /// Normalized bare lowercase MIME essence of the file.
        mime_type: String,
    },
    /// Target desktop path resides inside the open vault; caller must delegate to the vault thumbnail route.
    #[serde(rename_all = "camelCase")]
    VaultFile {
        /// Normalized vault-relative path inside the active vault.
        relative_path: String,
    },
}

/// Immutable desktop thumbnail capability grant cloned out of [`SystemThumbnailGrantRegistry`].
#[cfg(not(target_os = "android"))]
#[derive(Clone, Debug)]
pub(crate) struct SystemThumbnailGrant {
    /// Requested discrete thumbnail size bucket.
    pub(crate) bucket: ThumbnailBucket,
    /// Plugin holding approved `system_fs:read` that requested this thumbnail.
    pub(crate) caller_plugin_id: String,
    /// Canonical absolute path of the verified regular non-symlink source file.
    pub(crate) canonical_path: PathBuf,
    /// Static MIME content type (`"image/png"` or verified animated raster MIME).
    pub(crate) content_type: &'static str,
    /// Pinned Unix device ID preventing mid-grant file replacement.
    #[cfg(unix)]
    pub(crate) device: u64,
    /// Base filename segment.
    pub(crate) file_name: String,
    /// Pinned Unix inode ID preventing mid-grant file replacement.
    #[cfg(unix)]
    pub(crate) inode: u64,
    /// Bare lowercase MIME essence of the source file.
    pub(crate) mime_type: String,
    /// True when serving `/thumb/system/<token>` streams the bounded animated source file directly.
    pub(crate) preserve_animation_source: bool,
    /// Active `vault_epoch` at grant minting time.
    pub(crate) vault_epoch: u64,
}

#[cfg(not(target_os = "android"))]
impl SystemThumbnailGrant {
    /// Returns true when `self` and `other` request the exact same caller, canonical path,
    /// bucket, animation mode, and vault epoch.
    fn matches_dedup_key(&self, other: &Self) -> bool {
        self.caller_plugin_id == other.caller_plugin_id
            && self.canonical_path == other.canonical_path
            && self.bucket == other.bucket
            && self.preserve_animation_source == other.preserve_animation_source
            && self.vault_epoch == other.vault_epoch
    }

    /// Returns true when `self` and `other` still pin the exact same file identity and content type.
    fn matches_pinned_identity(&self, other: &Self) -> bool {
        #[cfg(unix)]
        if self.device != other.device || self.inode != other.inode {
            return false;
        }
        self.content_type == other.content_type
    }
}

/// Conditional response returned by [`read_system_thumbnail_grant_conditional`] supporting
/// bodyless `HEAD` probes without buffering up to 16 MiB of animated passthrough payloads.
#[cfg(not(target_os = "android"))]
pub(crate) enum SystemThumbnailProtocolResponse {
    /// Bodyless `200 OK` metadata response for `HEAD` probes (`Content-Length` preserved).
    Head {
        animated: bool,
        cache_hit: bool,
        content_length: u64,
        content_type: &'static str,
        etag: String,
        height: u32,
        provider_id: String,
        source_height: Option<u32>,
        source_width: Option<u32>,
        width: u32,
    },
    /// Client `If-None-Match` validator matched the strong `ETag` (`304 Not Modified`).
    NotModified { etag: String },
    /// Validated PNG thumbnail or bounded animated passthrough payload (`200 OK`).
    Ready(ThumbnailArtifact),
    /// Neither active plugin providers nor the OS backend support thumbnails for this MIME type.
    Unsupported { animated: bool },
}

/// Bounded in-memory LRU registry mapping Base62 capability tokens to [`SystemThumbnailGrant`].
pub(crate) struct SystemThumbnailGrantRegistry {
    #[cfg(not(target_os = "android"))]
    reconcile_state: Mutex<ThumbnailGrantReconcileState>,
    #[cfg(not(target_os = "android"))]
    state: Mutex<ThumbnailGrantStore>,
}

/// Coalesced background reconciliation state preventing unbounded spawns on `PluginsChanged` bursts.
#[cfg(not(target_os = "android"))]
struct ThumbnailGrantReconcileState {
    active: bool,
    pending_core: Option<Arc<Mutex<CoreApi>>>,
}

#[cfg(not(target_os = "android"))]
impl ThumbnailGrantReconcileState {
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

#[cfg(not(target_os = "android"))]
struct ThumbnailGrantStore {
    entries: BTreeMap<String, StoredThumbnailGrant>,
    next_access_seq: u64,
}

#[cfg(not(target_os = "android"))]
struct StoredThumbnailGrant {
    grant: SystemThumbnailGrant,
    last_accessed_at: Instant,
    last_accessed_seq: u64,
    minted_at: Instant,
}

#[cfg(not(target_os = "android"))]
impl StoredThumbnailGrant {
    /// Returns true when this grant exceeded either its idle TTL or its hard maximum lifetime.
    fn is_expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.last_accessed_at) >= SYSTEM_THUMB_GRANT_IDLE_TTL
            || now.saturating_duration_since(self.minted_at) >= SYSTEM_THUMB_GRANT_MAX_TTL
    }
}

impl SystemThumbnailGrantRegistry {
    /// Creates an empty system thumbnail capability grant registry.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            reconcile_state: Mutex::new(ThumbnailGrantReconcileState::new()),
            #[cfg(not(target_os = "android"))]
            state: Mutex::new(ThumbnailGrantStore {
                entries: BTreeMap::new(),
                next_access_seq: 1,
            }),
        }
    }

    /// Returns true when at least one system thumbnail capability grant is currently live.
    #[cfg(not(target_os = "android"))]
    #[must_use]
    pub(crate) fn has_active_grants(&self) -> bool {
        self.state
            .lock()
            .is_ok_and(|store| !store.entries.is_empty())
    }

    /// Returns the number of currently live system thumbnail capability grants (tests).
    #[cfg(all(test, not(target_os = "android")))]
    #[must_use]
    pub(crate) fn len(&self) -> usize {
        self.state.lock().map_or(0, |store| store.entries.len())
    }

    /// Looks up a live grant by token, enforcing wall-clock TTL expiry and updating LRU state
    /// without holding locks across I/O.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn lookup(&self, token: &str) -> Result<SystemThumbnailGrant, IpcError> {
        self.lookup_at(token, Instant::now())
    }

    /// Looks up a live grant at an explicit monotonic timestamp `now` (used by `lookup` and tests).
    #[cfg(not(target_os = "android"))]
    fn lookup_at(&self, token: &str, now: Instant) -> Result<SystemThumbnailGrant, IpcError> {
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

    /// Mints (or reuses an active deduplicated) bounded capability token, purging expired entries
    /// first and evicting the least-recently-used entry only when still at capacity.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn mint(&self, grant: SystemThumbnailGrant) -> Result<String, IpcError> {
        self.mint_at(grant, Instant::now())
    }

    /// Mints or deduplicates a grant at an explicit monotonic timestamp `now`.
    #[cfg(not(target_os = "android"))]
    fn mint_at(&self, grant: SystemThumbnailGrant, now: Instant) -> Result<String, IpcError> {
        let mut store = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
        store.entries.retain(|_, entry| !entry.is_expired(now));

        let existing_match = store
            .entries
            .iter()
            .find(|(_, entry)| entry.grant.matches_dedup_key(&grant))
            .map(|(token, entry)| (token.clone(), entry.grant.matches_pinned_identity(&grant)));
        if let Some((existing_token, same_identity)) = existing_match {
            if same_identity {
                let access_seq = store.next_access_seq;
                store.next_access_seq = store.next_access_seq.saturating_add(1);
                if let Some(entry) = store.entries.get_mut(&existing_token) {
                    entry.last_accessed_at = now;
                    entry.last_accessed_seq = access_seq;
                    return Ok(existing_token);
                }
            } else {
                store.entries.remove(&existing_token);
            }
        }

        if store.entries.len() >= MAX_SYSTEM_THUMB_GRANTS {
            let oldest_token = store
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_accessed_seq)
                .map(|(token, _)| token.clone());
            if let Some(evicted) = oldest_token {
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
                    StoredThumbnailGrant {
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

    /// Revokes every active thumbnail grant (vault close/open lifecycle transitions).
    pub(crate) fn revoke_all(&self) {
        #[cfg(not(target_os = "android"))]
        if let Ok(mut store) = self.state.lock() {
            store.entries.clear();
        }
    }

    /// Revokes every grant requested by `caller_plugin_id`.
    pub(crate) fn revoke_for_caller(&self, caller_plugin_id: &str) {
        #[cfg(not(target_os = "android"))]
        if let Ok(mut store) = self.state.lock() {
            store
                .entries
                .retain(|_, entry| entry.grant.caller_plugin_id != caller_plugin_id);
        }
        #[cfg(target_os = "android")]
        let _ = caller_plugin_id;
    }

    /// Reconciles live grants against updated plugin descriptors, dropping any revoked callers.
    pub(crate) fn revoke_for_descriptors(&self, descriptors: &[PluginDescriptorDto]) {
        #[cfg(not(target_os = "android"))]
        {
            let allowed: BTreeMap<&str, bool> = descriptors
                .iter()
                .map(|descriptor| {
                    let permitted = descriptor.active
                        && descriptor
                            .approved_host_permissions
                            .contains(&PluginPermission::SystemFsRead.as_str());
                    (descriptor.id.as_str(), permitted)
                })
                .collect();
            if let Ok(mut store) = self.state.lock() {
                store.entries.retain(|_, entry| {
                    allowed
                        .get(entry.grant.caller_plugin_id.as_str())
                        .copied()
                        .unwrap_or(false)
                });
            }
        }
        #[cfg(target_os = "android")]
        let _ = descriptors;
    }

    /// Removes one grant token, returning true when present.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn revoke_token(&self, token: &str) -> bool {
        self.state
            .lock()
            .is_ok_and(|mut store| store.entries.remove(token).is_some())
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for live thumbnail grants.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn schedule_plugin_revocation_check(self: &Arc<Self>, core: Arc<Mutex<CoreApi>>) {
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
            .name("stratomicon-thumb-grant-reconcile".to_owned())
            .spawn(move || run_thumbnail_grant_revocation_reconciler(&weak_registry))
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
}

/// Streaming metadata and strong `ETag` computed over a verified animated source without buffering.
#[cfg(not(target_os = "android"))]
struct StreamedAnimatedSourceSummary {
    byte_len: u64,
    etag: String,
    header: Option<ImageHeaderInfo>,
}

/// Outcome of validating a desktop path against `system_fs:read`, regular-file safety, and vault containment.
#[cfg(not(target_os = "android"))]
enum PreparedSystemFileTarget {
    InVault(String),
    OutsideVault {
        canonical_path: PathBuf,
        content_type: &'static str,
        #[cfg(unix)]
        device: u64,
        file_name: String,
        #[cfg(unix)]
        inode: u64,
        mime_type: String,
        size_bytes: u64,
        vault_epoch: u64,
    },
}

/// Returns true only for safe animated raster formats eligible for native animation passthrough.
///
/// Explicitly excludes `image/svg+xml` and all active/scriptable formats.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(crate) fn is_safe_animated_passthrough_mime(mime_type: &str) -> bool {
    matches!(
        mime_type.trim().to_ascii_lowercase().as_str(),
        "image/gif" | "image/webp" | "image/apng" | "image/png"
    )
}

/// Resolves a desktop file thumbnail for sandboxed iframe RPC (`plugin_get_system_thumbnail`),
/// enforcing approved `system_fs:read`, vault-containment delegation, and strict error propagation.
///
/// # Errors
///
/// Returns [`IpcError`] on permission denial, invalid/excluded path, Android unavailability, or
/// strict OS/provider thumbnail failure.
#[cfg(not(target_os = "android"))]
pub(crate) fn plugin_get_system_thumbnail(
    bridge: &CoreBridge,
    plugin_id: &str,
    raw_path: &str,
    bucket_name: &str,
    preserve_animation: bool,
) -> Result<ThumbnailResolutionDto, IpcError> {
    let bucket = parse_thumbnail_bucket(bucket_name)?;
    let target = prepare_verified_system_file_target(bridge, plugin_id, raw_path)?;
    match target {
        PreparedSystemFileTarget::InVault(relative_path) => {
            Ok(bridge.plugin_get_vault_thumbnail(plugin_id, &relative_path, bucket_name)?)
        }
        PreparedSystemFileTarget::OutsideVault {
            canonical_path,
            content_type,
            #[cfg(unix)]
            device,
            file_name,
            #[cfg(unix)]
            inode,
            mime_type,
            size_bytes,
            vault_epoch,
        } => {
            if preserve_animation
                && is_safe_animated_passthrough_mime(&mime_type)
                && size_bytes <= MAX_RPC_ANIMATED_PASSTHROUGH_BYTES
            {
                if let Some((file, metadata, header)) = try_open_animated_passthrough_candidate(
                    &canonical_path,
                    #[cfg(unix)]
                    device,
                    #[cfg(unix)]
                    inode,
                    MAX_RPC_ANIMATED_PASSTHROUGH_BYTES,
                )? {
                    let (animated_bytes, etag) = read_and_hash_verified_animated_bytes(
                        file,
                        &metadata,
                        MAX_RPC_ANIMATED_PASSTHROUGH_BYTES,
                    )?;
                    verify_caller_postcondition(bridge, plugin_id, vault_epoch)?;
                    return Ok(ThumbnailResolutionDto::Ready {
                        animated: true,
                        bytes_base64: encode_base64(&animated_bytes),
                        cache_hit: false,
                        content_type: content_type.to_owned(),
                        etag,
                        height: header.height,
                        provider_id: ANIMATED_PASSTHROUGH_PROVIDER_ID.to_owned(),
                        source_height: Some(header.height),
                        source_width: Some(header.width),
                        width: header.width,
                    });
                }
            }
            let (pinned_file, pinned_metadata) = open_verified_pinned_regular_file(
                &canonical_path,
                #[cfg(unix)]
                device,
                #[cfg(unix)]
                inode,
            )?;
            let resolution = execute_system_thumbnail_job(
                bridge,
                &canonical_path,
                &file_name,
                &mime_type,
                bucket,
                vault_epoch,
            )?;
            verify_pinned_path_still_matches(
                &canonical_path,
                &pinned_file,
                &pinned_metadata,
                #[cfg(unix)]
                device,
                #[cfg(unix)]
                inode,
            )?;
            drop((pinned_file, pinned_metadata));
            verify_caller_postcondition(bridge, plugin_id, vault_epoch)?;
            match resolution {
                ThumbnailResolution::Ready(artifact) => {
                    if preserve_animation
                        && artifact.animated
                        && is_safe_animated_passthrough_mime(&mime_type)
                        && size_bytes <= MAX_RPC_ANIMATED_PASSTHROUGH_BYTES
                    {
                        let (file, metadata) = open_verified_pinned_regular_file(
                            &canonical_path,
                            #[cfg(unix)]
                            device,
                            #[cfg(unix)]
                            inode,
                        )?;
                        let (animated_bytes, etag) = read_and_hash_verified_animated_bytes(
                            file,
                            &metadata,
                            MAX_RPC_ANIMATED_PASSTHROUGH_BYTES,
                        )?;
                        let header = inspect_image_header(&animated_bytes);
                        return Ok(ThumbnailResolutionDto::Ready {
                            animated: true,
                            bytes_base64: encode_base64(&animated_bytes),
                            cache_hit: false,
                            content_type: content_type.to_owned(),
                            etag,
                            height: header
                                .map(|info| info.height)
                                .or(artifact.source_height)
                                .unwrap_or(artifact.height),
                            provider_id: ANIMATED_PASSTHROUGH_PROVIDER_ID.to_owned(),
                            source_height: header
                                .map(|info| info.height)
                                .or(artifact.source_height),
                            source_width: header.map(|info| info.width).or(artifact.source_width),
                            width: header
                                .map(|info| info.width)
                                .or(artifact.source_width)
                                .unwrap_or(artifact.width),
                        });
                    }
                    Ok(ThumbnailResolutionDto::from_artifact(artifact))
                }
                ThumbnailResolution::Unsupported {
                    animated,
                    mime_type: unsupported_mime,
                } => Ok(ThumbnailResolutionDto::Unsupported {
                    animated,
                    mime_type: unsupported_mime,
                }),
            }
        }
    }
}

/// Mobile stub rejecting `plugin_get_system_thumbnail` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub(crate) fn plugin_get_system_thumbnail(
    _bridge: &stratomicon_protocol::CoreBridge,
    _plugin_id: &str,
    _raw_path: &str,
    _bucket_name: &str,
    _preserve_animation: bool,
) -> Result<ThumbnailResolutionDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Generates/caches a desktop system file thumbnail and mints a read-only single-file capability
/// token for `stratomicon-plugin://thumb/system/<token>`, delegating in-vault files cleanly.
///
/// # Errors
///
/// Returns [`IpcError`] on permission denial, invalid/excluded path, stale epoch, Android
/// unavailability, or strict OS/provider failure.
#[cfg(not(target_os = "android"))]
pub(crate) fn plugin_resolve_system_thumbnail_token(
    bridge: &CoreBridge,
    grants: &SystemThumbnailGrantRegistry,
    plugin_id: &str,
    raw_path: &str,
    bucket_name: &str,
    preserve_animation: bool,
) -> Result<ResolvedSystemThumbnailTokenDto, IpcError> {
    let bucket = parse_thumbnail_bucket(bucket_name)?;
    let target = prepare_verified_system_file_target(bridge, plugin_id, raw_path)?;
    match target {
        PreparedSystemFileTarget::InVault(relative_path) => {
            Ok(ResolvedSystemThumbnailTokenDto::VaultFile { relative_path })
        }
        PreparedSystemFileTarget::OutsideVault {
            canonical_path,
            content_type,
            #[cfg(unix)]
            device,
            file_name,
            #[cfg(unix)]
            inode,
            mime_type,
            size_bytes,
            vault_epoch,
        } => {
            if preserve_animation
                && is_safe_animated_passthrough_mime(&mime_type)
                && size_bytes <= MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES
            {
                if let Some((mut file, metadata, header)) = try_open_animated_passthrough_candidate(
                    &canonical_path,
                    #[cfg(unix)]
                    device,
                    #[cfg(unix)]
                    inode,
                    MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES,
                )? {
                    let summary = stream_hash_verified_animated_file(
                        &mut file,
                        &metadata,
                        MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES,
                    )?;
                    let token = grants.mint(SystemThumbnailGrant {
                        bucket,
                        caller_plugin_id: plugin_id.to_owned(),
                        canonical_path,
                        content_type,
                        #[cfg(unix)]
                        device,
                        file_name,
                        #[cfg(unix)]
                        inode,
                        mime_type,
                        preserve_animation_source: true,
                        vault_epoch,
                    })?;
                    if let Err(error) = verify_caller_postcondition(bridge, plugin_id, vault_epoch)
                    {
                        let _ = grants.revoke_token(&token);
                        return Err(error);
                    }
                    let resolved_header = summary.header.unwrap_or(header);
                    return Ok(ResolvedSystemThumbnailTokenDto::Ready {
                        animated: true,
                        cache_hit: false,
                        content_type: content_type.to_owned(),
                        etag: summary.etag,
                        height: resolved_header.height,
                        provider_id: ANIMATED_PASSTHROUGH_PROVIDER_ID.to_owned(),
                        source_height: Some(resolved_header.height),
                        source_width: Some(resolved_header.width),
                        token,
                        width: resolved_header.width,
                    });
                }
            }
            let (pinned_file, pinned_metadata) = open_verified_pinned_regular_file(
                &canonical_path,
                #[cfg(unix)]
                device,
                #[cfg(unix)]
                inode,
            )?;
            let resolution = execute_system_thumbnail_job(
                bridge,
                &canonical_path,
                &file_name,
                &mime_type,
                bucket,
                vault_epoch,
            )?;
            verify_pinned_path_still_matches(
                &canonical_path,
                &pinned_file,
                &pinned_metadata,
                #[cfg(unix)]
                device,
                #[cfg(unix)]
                inode,
            )?;
            drop((pinned_file, pinned_metadata));
            match resolution {
                ThumbnailResolution::Ready(artifact) => {
                    let stream_animated = preserve_animation
                        && artifact.animated
                        && is_safe_animated_passthrough_mime(&mime_type)
                        && size_bytes <= MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES;
                    let animated_summary = if stream_animated {
                        let (mut file, metadata) = open_verified_pinned_regular_file(
                            &canonical_path,
                            #[cfg(unix)]
                            device,
                            #[cfg(unix)]
                            inode,
                        )?;
                        Some(stream_hash_verified_animated_file(
                            &mut file,
                            &metadata,
                            MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES,
                        )?)
                    } else {
                        None
                    };
                    let served_content_type = if stream_animated {
                        content_type
                    } else {
                        artifact.content_type
                    };
                    let token = grants.mint(SystemThumbnailGrant {
                        bucket,
                        caller_plugin_id: plugin_id.to_owned(),
                        canonical_path,
                        content_type: served_content_type,
                        #[cfg(unix)]
                        device,
                        file_name,
                        #[cfg(unix)]
                        inode,
                        mime_type,
                        preserve_animation_source: stream_animated,
                        vault_epoch,
                    })?;
                    if let Err(error) = verify_caller_postcondition(bridge, plugin_id, vault_epoch)
                    {
                        let _ = grants.revoke_token(&token);
                        return Err(error);
                    }
                    if let Some(summary) = animated_summary {
                        return Ok(ResolvedSystemThumbnailTokenDto::Ready {
                            animated: true,
                            cache_hit: false,
                            content_type: served_content_type.to_owned(),
                            etag: summary.etag,
                            height: summary
                                .header
                                .map(|info| info.height)
                                .or(artifact.source_height)
                                .unwrap_or(artifact.height),
                            provider_id: ANIMATED_PASSTHROUGH_PROVIDER_ID.to_owned(),
                            source_height: summary
                                .header
                                .map(|info| info.height)
                                .or(artifact.source_height),
                            source_width: summary
                                .header
                                .map(|info| info.width)
                                .or(artifact.source_width),
                            token,
                            width: summary
                                .header
                                .map(|info| info.width)
                                .or(artifact.source_width)
                                .unwrap_or(artifact.width),
                        });
                    }
                    Ok(ResolvedSystemThumbnailTokenDto::Ready {
                        animated: artifact.animated,
                        cache_hit: artifact.cache_hit,
                        content_type: served_content_type.to_owned(),
                        etag: artifact.etag,
                        height: artifact.height,
                        provider_id: artifact.provider_id,
                        source_height: artifact.source_height,
                        source_width: artifact.source_width,
                        token,
                        width: artifact.width,
                    })
                }
                ThumbnailResolution::Unsupported {
                    animated,
                    mime_type: unsupported_mime,
                } => Ok(ResolvedSystemThumbnailTokenDto::Unsupported {
                    animated,
                    mime_type: unsupported_mime,
                }),
            }
        }
    }
}

/// Mobile stub rejecting `plugin_resolve_system_thumbnail_token` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub(crate) fn plugin_resolve_system_thumbnail_token(
    _bridge: &stratomicon_protocol::CoreBridge,
    _grants: &SystemThumbnailGrantRegistry,
    _plugin_id: &str,
    _raw_path: &str,
    _bucket_name: &str,
    _preserve_animation: bool,
) -> Result<ResolvedSystemThumbnailTokenDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Reads conditional bytes or bodyless `HEAD` metadata for `stratomicon-plugin://thumb/system/<token>`,
/// verifying caller `system_fs:read`, `vault_epoch`, and pinned Unix `(device, inode)` identity
/// while reusing one verified `(File, Metadata)` handle without buffering up to 16 MiB on `HEAD`.
///
/// # Errors
///
/// Returns [`IpcError`] when the token is invalid, revoked, unauthorized, swapped, or thumbnail
/// generation fails strictly.
#[cfg(not(target_os = "android"))]
pub(crate) fn read_system_thumbnail_grant_conditional(
    bridge: &CoreBridge,
    grants: &SystemThumbnailGrantRegistry,
    token: &str,
    if_none_match: Option<&str>,
    is_head: bool,
) -> Result<SystemThumbnailProtocolResponse, IpcError> {
    let grant = grants.lookup(token)?;
    if let Err(error) =
        verify_caller_postcondition(bridge, &grant.caller_plugin_id, grant.vault_epoch)
    {
        let _ = grants.revoke_token(token);
        return Err(error);
    }

    // Re-open with O_NOFOLLOW and verify pinned (dev, ino) once, reusing the verified handle below.
    let (mut file, metadata) = match open_verified_pinned_regular_file(
        &grant.canonical_path,
        #[cfg(unix)]
        grant.device,
        #[cfg(unix)]
        grant.inode,
    ) {
        Ok(opened) => opened,
        Err(error) => {
            let _ = grants.revoke_token(token);
            return Err(error);
        }
    };

    if grant.preserve_animation_source {
        if is_head || if_none_match.is_some() {
            let summary = stream_hash_verified_animated_file(
                &mut file,
                &metadata,
                MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES,
            )?;
            if if_none_match_matches(if_none_match, &summary.etag) {
                return Ok(SystemThumbnailProtocolResponse::NotModified { etag: summary.etag });
            }
            if is_head {
                return Ok(SystemThumbnailProtocolResponse::Head {
                    animated: true,
                    cache_hit: false,
                    content_length: summary.byte_len,
                    content_type: grant.content_type,
                    etag: summary.etag,
                    height: summary.header.map_or(0, |info| info.height),
                    provider_id: ANIMATED_PASSTHROUGH_PROVIDER_ID.to_owned(),
                    source_height: summary.header.map(|info| info.height),
                    source_width: summary.header.map(|info| info.width),
                    width: summary.header.map_or(0, |info| info.width),
                });
            }
            file.seek(SeekFrom::Start(0))
                .map_err(|_| IpcError::SystemFsOperationFailed)?;
            let refreshed_metadata = file
                .metadata()
                .map_err(|_| IpcError::SystemFsOperationFailed)?;
            let (bytes, etag) = read_and_hash_verified_animated_bytes(
                file,
                &refreshed_metadata,
                MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES,
            )?;
            if if_none_match_matches(if_none_match, &etag) {
                return Ok(SystemThumbnailProtocolResponse::NotModified { etag });
            }
            let header = inspect_image_header(&bytes);
            return Ok(SystemThumbnailProtocolResponse::Ready(ThumbnailArtifact {
                animated: true,
                bytes,
                cache_hit: false,
                cache_key: String::new(),
                content_type: grant.content_type,
                etag,
                height: header.map_or(0, |info| info.height),
                provider_id: ANIMATED_PASSTHROUGH_PROVIDER_ID.to_owned(),
                source_height: header.map(|info| info.height),
                source_width: header.map(|info| info.width),
                width: header.map_or(0, |info| info.width),
            }));
        }
        let (bytes, etag) = read_and_hash_verified_animated_bytes(
            file,
            &metadata,
            MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES,
        )?;
        let header = inspect_image_header(&bytes);
        return Ok(SystemThumbnailProtocolResponse::Ready(ThumbnailArtifact {
            animated: true,
            bytes,
            cache_hit: false,
            cache_key: String::new(),
            content_type: grant.content_type,
            etag,
            height: header.map_or(0, |info| info.height),
            provider_id: ANIMATED_PASSTHROUGH_PROVIDER_ID.to_owned(),
            source_height: header.map(|info| info.height),
            source_width: header.map(|info| info.width),
            width: header.map_or(0, |info| info.width),
        }));
    }

    let resolution = execute_system_thumbnail_job(
        bridge,
        &grant.canonical_path,
        &grant.file_name,
        &grant.mime_type,
        grant.bucket,
        grant.vault_epoch,
    )?;
    if let Err(error) = verify_pinned_path_still_matches(
        &grant.canonical_path,
        &file,
        &metadata,
        #[cfg(unix)]
        grant.device,
        #[cfg(unix)]
        grant.inode,
    ) {
        let _ = grants.revoke_token(token);
        return Err(error);
    }
    drop((file, metadata));
    match resolution {
        ThumbnailResolution::Ready(artifact) => {
            if if_none_match_matches(if_none_match, &artifact.etag) {
                Ok(SystemThumbnailProtocolResponse::NotModified {
                    etag: artifact.etag,
                })
            } else if is_head {
                Ok(SystemThumbnailProtocolResponse::Head {
                    animated: artifact.animated,
                    cache_hit: artifact.cache_hit,
                    content_length: u64::try_from(artifact.bytes.len()).unwrap_or(u64::MAX),
                    content_type: artifact.content_type,
                    etag: artifact.etag,
                    height: artifact.height,
                    provider_id: artifact.provider_id,
                    source_height: artifact.source_height,
                    source_width: artifact.source_width,
                    width: artifact.width,
                })
            } else {
                Ok(SystemThumbnailProtocolResponse::Ready(artifact))
            }
        }
        ThumbnailResolution::Unsupported { animated, .. } => {
            Ok(SystemThumbnailProtocolResponse::Unsupported { animated })
        }
    }
}

/// Builds a pure-data Tier B [`FilePreviewDto`] for a validated desktop regular file or folder,
/// enforcing approved `system_fs:read`, symlink rejection, `vault_epoch` stability, and vault
/// exclusion / `file:read` boundaries both before and after canonicalization.
///
/// # Errors
///
/// Returns [`IpcError`] on permission denial, invalid/excluded/symlinked path, stale epoch,
/// Android unavailability, or read failure.
#[cfg(not(target_os = "android"))]
pub(crate) fn plugin_inspect_system_file_preview(
    bridge: &CoreBridge,
    plugin_id: &str,
    raw_path: &str,
) -> Result<FilePreviewDto, IpcError> {
    let validated_path = validate_open_system_path(raw_path)?;
    let expected_epoch = {
        let core = bridge.lock_core()?;
        core.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        let epoch = core.vault_epoch();
        match core.inspect_system_path_in_vault(&validated_path) {
            Ok(VaultContainmentCheck::VaultFile { relative_path }) => {
                return Ok(FilePreviewDto::from(
                    core.inspect_vault_file_preview(&relative_path, Some(plugin_id))?,
                ));
            }
            Ok(VaultContainmentCheck::InternalOrExcluded) => {
                return Err(IpcError::Core(CoreError::PathExcluded));
            }
            Ok(VaultContainmentCheck::UnsafeVaultSymlink) => {
                return Err(IpcError::SystemFsInvalidPath);
            }
            Ok(VaultContainmentCheck::OutsideVault) => epoch,
            Err(CoreError::FileNotFound) => return Err(IpcError::SystemFsNotFound),
            Err(error) => return Err(IpcError::from(error)),
        }
    };

    let link_metadata = fs::symlink_metadata(&validated_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            IpcError::SystemFsNotFound
        } else {
            IpcError::SystemFsOperationFailed
        }
    })?;
    if is_symlink_or_reparse_point(&link_metadata) {
        return Err(IpcError::SystemFsInvalidPath);
    }

    if link_metadata.is_dir() {
        let (verified_dir, canonical_dir) = verify_non_symlink_directory(&validated_path)?;
        if let Some(vault_preview) = recheck_canonical_system_preview_target(
            bridge,
            plugin_id,
            &canonical_dir,
            expected_epoch,
        )? {
            return Ok(vault_preview);
        }
        verified_dir.verify_path_unchanged()?;
        let folder_name = validated_path
            .file_name()
            .and_then(|segment| segment.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or("Folder");
        let preview = build_folder_preview(&canonical_dir, folder_name)?;
        verified_dir.verify_path_unchanged()?;
        drop(verified_dir);
        return Ok(FilePreviewDto::from(preview));
    }

    let meta = open_and_sample_system_file(&validated_path)?;
    if let Some(vault_preview) = recheck_canonical_system_preview_target(
        bridge,
        plugin_id,
        &meta.canonical_path,
        expected_epoch,
    )? {
        return Ok(vault_preview);
    }
    let (pinned_file, pinned_metadata) = open_verified_pinned_regular_file(
        &meta.canonical_path,
        #[cfg(unix)]
        meta.device,
        #[cfg(unix)]
        meta.inode,
    )?;
    let mime_type = mime_type_for_path(&meta.file_name);
    let preview = build_regular_file_preview(&meta.canonical_path, &meta.file_name, mime_type)?;
    verify_pinned_path_still_matches(
        &meta.canonical_path,
        &pinned_file,
        &pinned_metadata,
        #[cfg(unix)]
        meta.device,
        #[cfg(unix)]
        meta.inode,
    )?;
    drop((pinned_file, pinned_metadata));
    Ok(FilePreviewDto::from(preview))
}

/// Mobile stub rejecting `plugin_inspect_system_file_preview` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub(crate) fn plugin_inspect_system_file_preview(
    _bridge: &stratomicon_protocol::CoreBridge,
    _plugin_id: &str,
    _raw_path: &str,
) -> Result<FilePreviewDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Re-verifies `vault_epoch`, caller `system_fs:read`, and vault containment for a canonicalized
/// preview target, delegating any discovered in-vault path to `core.inspect_vault_file_preview`
/// so vault `file:read` permissions and `core.excluded_paths` rules cannot be bypassed.
#[cfg(not(target_os = "android"))]
fn recheck_canonical_system_preview_target(
    bridge: &CoreBridge,
    plugin_id: &str,
    canonical_path: &std::path::Path,
    expected_epoch: u64,
) -> Result<Option<FilePreviewDto>, IpcError> {
    let core = bridge.lock_core()?;
    if core.vault_epoch() != expected_epoch {
        return Err(IpcError::Core(CoreError::StaleVaultEpoch));
    }
    core.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
    match core.inspect_system_path_in_vault(canonical_path) {
        Ok(VaultContainmentCheck::VaultFile { relative_path }) => Ok(Some(FilePreviewDto::from(
            core.inspect_vault_file_preview(&relative_path, Some(plugin_id))?,
        ))),
        Ok(VaultContainmentCheck::InternalOrExcluded) => {
            Err(IpcError::Core(CoreError::PathExcluded))
        }
        Ok(VaultContainmentCheck::UnsafeVaultSymlink) => Err(IpcError::SystemFsInvalidPath),
        Ok(VaultContainmentCheck::OutsideVault) => Ok(None),
        Err(CoreError::FileNotFound) => Err(IpcError::SystemFsNotFound),
        Err(error) => Err(IpcError::from(error)),
    }
}

/// Reconciles live system thumbnail grants against `core` under the strict `core -> state` order.
#[cfg(not(target_os = "android"))]
fn reconcile_active_thumbnail_grants(
    core: &Arc<Mutex<CoreApi>>,
    registry: &SystemThumbnailGrantRegistry,
) {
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
        core_guard
            .require_plugin_host_permission(
                &entry.grant.caller_plugin_id,
                PluginPermission::SystemFsRead,
            )
            .is_ok()
    });
}

/// Drains coalesced thumbnail grant revocation checks until no further signals are pending.
#[cfg(not(target_os = "android"))]
fn run_thumbnail_grant_revocation_reconciler(weak_registry: &Weak<SystemThumbnailGrantRegistry>) {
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
        reconcile_active_thumbnail_grants(&core_handle, &registry);
    }
}

/// Prepares and runs one off-lock `ThumbnailDomain::System` thumbnail job on `ThumbnailRuntime`.
#[cfg(not(target_os = "android"))]
fn execute_system_thumbnail_job(
    bridge: &CoreBridge,
    canonical_path: &std::path::Path,
    file_name: &str,
    mime_type: &str,
    bucket: ThumbnailBucket,
    vault_epoch: u64,
) -> Result<ThumbnailResolution, IpcError> {
    let context = bridge.prepare_system_thumbnail_context(file_name, Some(mime_type))?;
    let job = PreparedThumbnailJob {
        bucket,
        canonical_path: canonical_path.to_path_buf(),
        canonical_root: None,
        canonical_target: canonical_path.to_string_lossy().into_owned(),
        config: context.config,
        domain: ThumbnailDomain::System,
        file_name: file_name.to_owned(),
        mime_type: mime_type.to_owned(),
        plugin_provider: context.plugin_provider,
        vault_epoch,
    };
    Ok(context.runtime.execute_job(&job)?)
}

/// Validates caller permission, path safety, regular-file identity, and vault containment before
/// dispatching an out-of-vault desktop thumbnail request.
#[cfg(not(target_os = "android"))]
fn prepare_verified_system_file_target(
    bridge: &CoreBridge,
    plugin_id: &str,
    raw_path: &str,
) -> Result<PreparedSystemFileTarget, IpcError> {
    let validated_path = validate_open_system_path(raw_path)?;
    let expected_epoch = {
        let core = bridge.lock_core()?;
        core.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        let epoch = core.vault_epoch();
        match core.inspect_system_path_in_vault(&validated_path) {
            Ok(VaultContainmentCheck::VaultFile { relative_path }) => {
                return Ok(PreparedSystemFileTarget::InVault(relative_path));
            }
            Ok(VaultContainmentCheck::InternalOrExcluded) => {
                return Err(IpcError::Core(CoreError::PathExcluded));
            }
            Ok(VaultContainmentCheck::UnsafeVaultSymlink) => {
                return Err(IpcError::SystemFsInvalidPath);
            }
            Ok(VaultContainmentCheck::OutsideVault) => epoch,
            Err(CoreError::FileNotFound) => return Err(IpcError::SystemFsNotFound),
            Err(error) => return Err(IpcError::from(error)),
        }
    };

    let meta = open_and_sample_system_file(&validated_path)?;
    {
        let core = bridge.lock_core()?;
        if core.vault_epoch() != expected_epoch {
            return Err(IpcError::Core(CoreError::StaleVaultEpoch));
        }
        core.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        match core.inspect_system_path_in_vault(&meta.canonical_path) {
            Ok(VaultContainmentCheck::VaultFile { relative_path }) => {
                return Ok(PreparedSystemFileTarget::InVault(relative_path));
            }
            Ok(VaultContainmentCheck::InternalOrExcluded) => {
                return Err(IpcError::Core(CoreError::PathExcluded));
            }
            Ok(VaultContainmentCheck::UnsafeVaultSymlink) => {
                return Err(IpcError::SystemFsInvalidPath);
            }
            Ok(VaultContainmentCheck::OutsideVault) => {}
            Err(CoreError::FileNotFound) => return Err(IpcError::SystemFsNotFound),
            Err(error) => return Err(IpcError::from(error)),
        }
    }

    let content_type = mime_type_for_path(&meta.file_name);
    let bare_mime = content_type
        .split(';')
        .next()
        .map_or("application/octet-stream", str::trim)
        .to_ascii_lowercase();
    Ok(PreparedSystemFileTarget::OutsideVault {
        canonical_path: meta.canonical_path,
        content_type,
        #[cfg(unix)]
        device: meta.device,
        file_name: meta.file_name,
        #[cfg(unix)]
        inode: meta.inode,
        mime_type: bare_mime,
        size_bytes: meta.size_bytes,
        vault_epoch: expected_epoch,
    })
}

/// Reads bounded bytes and computes the canonical 128-bit SHA-256 `ETag` in a single streaming
/// pass over an already-verified pinned regular file handle.
#[cfg(not(target_os = "android"))]
fn read_and_hash_verified_animated_bytes(
    mut file: File,
    metadata: &Metadata,
    max_bytes: u64,
) -> Result<(Vec<u8>, String), IpcError> {
    let declared_len = metadata.len();
    if declared_len > max_bytes {
        return Err(IpcError::Core(CoreError::ThumbnailTooLarge {
            length: usize::try_from(declared_len).unwrap_or(usize::MAX),
            max_length: usize::try_from(max_bytes).unwrap_or(usize::MAX),
        }));
    }
    let capacity = usize::try_from(declared_len).unwrap_or(0);
    let mut bytes = Vec::with_capacity(capacity);
    let mut hasher = Sha256::new();
    let mut reader = file.by_ref().take(max_bytes.saturating_add(1));
    let mut buffer = [0_u8; 8 * 1024];
    loop {
        let read_count = reader
            .read(&mut buffer)
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        if read_count == 0 {
            break;
        }
        let next_len = bytes.len().saturating_add(read_count);
        if u64::try_from(next_len).unwrap_or(u64::MAX) > max_bytes {
            return Err(IpcError::Core(CoreError::ThumbnailTooLarge {
                length: next_len,
                max_length: usize::try_from(max_bytes).unwrap_or(usize::MAX),
            }));
        }
        let chunk = &buffer[..read_count];
        hasher.update(chunk);
        bytes.extend_from_slice(chunk);
    }
    let digest = hasher.finalize();
    Ok((bytes, strong_etag_for_digest(&digest)))
}

/// Stream-hashes an already-verified pinned animated source file using a small fixed scratch
/// buffer and bounded header sample without allocating up to 16 MiB on token mints or `HEAD` probes.
#[cfg(not(target_os = "android"))]
fn stream_hash_verified_animated_file(
    file: &mut File,
    metadata: &Metadata,
    max_bytes: u64,
) -> Result<StreamedAnimatedSourceSummary, IpcError> {
    let declared_len = metadata.len();
    if declared_len > max_bytes {
        return Err(IpcError::Core(CoreError::ThumbnailTooLarge {
            length: usize::try_from(declared_len).unwrap_or(usize::MAX),
            max_length: usize::try_from(max_bytes).unwrap_or(usize::MAX),
        }));
    }
    let mut reader = file.by_ref().take(max_bytes.saturating_add(1));
    let mut hasher = Sha256::new();
    let mut header_sample = Vec::with_capacity(
        usize::try_from(declared_len)
            .unwrap_or(ANIMATED_HEADER_SAMPLE_BYTES)
            .min(ANIMATED_HEADER_SAMPLE_BYTES),
    );
    let mut buffer = [0_u8; 8 * 1024];
    let mut total_bytes = 0_u64;
    loop {
        let read_count = reader
            .read(&mut buffer)
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        if read_count == 0 {
            break;
        }
        total_bytes = total_bytes.saturating_add(u64::try_from(read_count).unwrap_or(u64::MAX));
        if total_bytes > max_bytes {
            return Err(IpcError::Core(CoreError::ThumbnailTooLarge {
                length: usize::try_from(total_bytes).unwrap_or(usize::MAX),
                max_length: usize::try_from(max_bytes).unwrap_or(usize::MAX),
            }));
        }
        let chunk = &buffer[..read_count];
        hasher.update(chunk);
        let remaining_sample = ANIMATED_HEADER_SAMPLE_BYTES.saturating_sub(header_sample.len());
        if remaining_sample > 0 {
            header_sample.extend_from_slice(&chunk[..read_count.min(remaining_sample)]);
        }
    }
    let digest = hasher.finalize();
    let etag = strong_etag_for_digest(&digest);
    let header = inspect_image_header(&header_sample);
    Ok(StreamedAnimatedSourceSummary {
        byte_len: total_bytes,
        etag,
        header,
    })
}

/// Formats the canonical 128-bit strong quoted `ETag` from a finalized SHA-256 digest.
#[cfg(not(target_os = "android"))]
fn strong_etag_for_digest(digest: &[u8; 32]) -> String {
    let prefix = digest.get(..16).unwrap_or(digest);
    format!("\"{}\"", encode_hex_lower(prefix))
}

/// Inspects the leading 64 KiB header of a pinned regular file to detect multi-frame animation
/// before invoking OS or plugin static PNG thumbnail generation.
#[cfg(not(target_os = "android"))]
fn try_open_animated_passthrough_candidate(
    canonical_path: &std::path::Path,
    #[cfg(unix)] device: u64,
    #[cfg(unix)] inode: u64,
    max_bytes: u64,
) -> Result<Option<(File, Metadata, ImageHeaderInfo)>, IpcError> {
    let (mut file, metadata) = open_verified_pinned_regular_file(
        canonical_path,
        #[cfg(unix)]
        device,
        #[cfg(unix)]
        inode,
    )?;
    if metadata.len() > max_bytes {
        return Ok(None);
    }
    let sample_limit = usize::try_from(metadata.len())
        .unwrap_or(ANIMATED_HEADER_SAMPLE_BYTES)
        .min(ANIMATED_HEADER_SAMPLE_BYTES);
    let mut header_sample = Vec::with_capacity(sample_limit);
    file.by_ref()
        .take(u64::try_from(ANIMATED_HEADER_SAMPLE_BYTES).unwrap_or(u64::MAX))
        .read_to_end(&mut header_sample)
        .map_err(|_| IpcError::SystemFsOperationFailed)?;
    let Some(header) = inspect_image_header(&header_sample) else {
        return Ok(None);
    };
    if !header.animated {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| IpcError::SystemFsOperationFailed)?;
    Ok(Some((file, metadata, header)))
}

/// Re-verifies `vault_epoch` and caller `system_fs:read` approval after off-lock work or grant minting.
#[cfg(not(target_os = "android"))]
fn verify_caller_postcondition(
    bridge: &CoreBridge,
    caller_plugin_id: &str,
    expected_epoch: u64,
) -> Result<(), IpcError> {
    let core = bridge.lock_core()?;
    if core.vault_epoch() != expected_epoch {
        return Err(IpcError::Core(CoreError::StaleVaultEpoch));
    }
    core.require_plugin_host_permission(caller_plugin_id, PluginPermission::SystemFsRead)?;
    Ok(())
}

/// Re-opens `canonical_path` with `O_NOFOLLOW` while `pinned_file` stays open, failing closed if
/// the path was swapped, unlinked, or replaced with a symlink/reparse point during path-based I/O.
#[cfg(not(target_os = "android"))]
fn verify_pinned_path_still_matches(
    canonical_path: &std::path::Path,
    pinned_file: &File,
    pinned_metadata: &Metadata,
    #[cfg(unix)] expected_device: u64,
    #[cfg(unix)] expected_inode: u64,
) -> Result<(), IpcError> {
    let _ = pinned_file;
    let (_reopened, reopened_metadata) = open_verified_pinned_regular_file(
        canonical_path,
        #[cfg(unix)]
        expected_device,
        #[cfg(unix)]
        expected_inode,
    )?;
    #[cfg(not(unix))]
    {
        if reopened_metadata.len() != pinned_metadata.len()
            || reopened_metadata.modified().ok() != pinned_metadata.modified().ok()
        {
            return Err(IpcError::SystemFsInvalidPath);
        }
    }
    #[cfg(unix)]
    let _ = (pinned_metadata, reopened_metadata);
    Ok(())
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use super::*;

    #[test]
    fn animated_passthrough_whitelist_excludes_svg_and_active_documents() {
        assert!(is_safe_animated_passthrough_mime("image/gif"));
        assert!(is_safe_animated_passthrough_mime("image/webp"));
        assert!(is_safe_animated_passthrough_mime("image/apng"));
        assert!(is_safe_animated_passthrough_mime("image/png"));
        assert!(!is_safe_animated_passthrough_mime("image/svg+xml"));
        assert!(!is_safe_animated_passthrough_mime("text/html"));
        assert!(!is_safe_animated_passthrough_mime("application/pdf"));
    }

    #[test]
    fn thumbnail_grant_registry_mints_looks_up_and_revokes_by_caller() {
        let registry = SystemThumbnailGrantRegistry::new();
        let grant = SystemThumbnailGrant {
            bucket: ThumbnailBucket::Md,
            caller_plugin_id: "ext-files".to_owned(),
            canonical_path: PathBuf::from("/tmp/demo.png"),
            content_type: "image/png",
            #[cfg(unix)]
            device: 1,
            file_name: "demo.png".to_owned(),
            #[cfg(unix)]
            inode: 2,
            mime_type: "image/png".to_owned(),
            preserve_animation_source: false,
            vault_epoch: 3,
        };
        let token = registry.mint(grant).expect("mint token");
        assert!(is_valid_grant_token(&token));
        assert!(registry.lookup(&token).is_ok());

        registry.revoke_for_caller("ext-files");
        assert!(matches!(
            registry.lookup(&token),
            Err(IpcError::SystemFsNotFound)
        ));
    }

    #[test]
    fn thumbnail_grant_registry_deduplicates_active_grants_and_enforces_ttl_expiry() {
        let registry = SystemThumbnailGrantRegistry::new();
        let base_time = Instant::now();
        let make_grant = |bucket: ThumbnailBucket, inode: u64| {
            #[cfg(not(unix))]
            let _ = inode;
            SystemThumbnailGrant {
                bucket,
                caller_plugin_id: "ext-files".to_owned(),
                canonical_path: PathBuf::from("/tmp/dedup.png"),
                content_type: "image/png",
                #[cfg(unix)]
                device: 7,
                file_name: "dedup.png".to_owned(),
                #[cfg(unix)]
                inode,
                mime_type: "image/png".to_owned(),
                preserve_animation_source: false,
                vault_epoch: 3,
            }
        };

        let first = registry
            .mint_at(make_grant(ThumbnailBucket::Md, 99), base_time)
            .expect("mint first");
        let second = registry
            .mint_at(
                make_grant(ThumbnailBucket::Md, 99),
                base_time + Duration::from_mins(5),
            )
            .expect("dedup second");
        assert_eq!(
            first, second,
            "identical active thumbnail grant must reuse existing token"
        );
        assert_eq!(registry.len(), 1);

        // Distinct bucket or animation mode mints a separate grant.
        let lg_token = registry
            .mint_at(
                make_grant(ThumbnailBucket::Lg, 99),
                base_time + Duration::from_mins(5),
            )
            .expect("mint lg");
        assert_ne!(lg_token, first);
        assert_eq!(registry.len(), 2);

        // Idle expiry after 30 minutes evicts unaccessed grants cleanly.
        assert!(matches!(
            registry.lookup_at(&lg_token, base_time + Duration::from_mins(36)),
            Err(IpcError::SystemFsNotFound)
        ));

        // Repeated lookups refresh idle TTL until the 6-hour hard maximum lifetime.
        let mut current_time = base_time + Duration::from_mins(20);
        for _ in 0..16 {
            assert!(registry.lookup_at(&first, current_time).is_ok());
            current_time += Duration::from_mins(20);
        }
        assert!(
            matches!(
                registry.lookup_at(&first, base_time + SYSTEM_THUMB_GRANT_MAX_TTL),
                Err(IpcError::SystemFsNotFound)
            ),
            "thumbnail grant must expire at hard max TTL even when actively polled"
        );

        // Unix inode replacement for the same dedup key revokes the stale token and mints fresh.
        #[cfg(unix)]
        {
            let fresh_token = registry
                .mint_at(make_grant(ThumbnailBucket::Md, 99), base_time)
                .expect("mint pre-swap");
            let replacement_token = registry
                .mint_at(
                    make_grant(ThumbnailBucket::Md, 100),
                    base_time + Duration::from_secs(10),
                )
                .expect("mint post-swap");
            assert_ne!(replacement_token, fresh_token);
            assert!(matches!(
                registry.lookup_at(&fresh_token, base_time + Duration::from_secs(11)),
                Err(IpcError::SystemFsNotFound)
            ));
        }
    }

    #[test]
    fn verify_pinned_path_still_matches_detects_unix_file_replacement_toctou() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static PIN_SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let root = std::env::temp_dir().join(format!(
            "stratomicon-thumb-pin-toctou-{}-{nanos}-{}",
            std::process::id(),
            PIN_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&root).expect("create root");
        let target = root.join("image.png");
        fs::write(&target, b"original-png").expect("write original");
        let meta = open_and_sample_system_file(&target).expect("sample original");
        let (pinned_file, pinned_meta) = open_verified_pinned_regular_file(
            &meta.canonical_path,
            #[cfg(unix)]
            meta.device,
            #[cfg(unix)]
            meta.inode,
        )
        .expect("open pinned");
        assert!(verify_pinned_path_still_matches(
            &meta.canonical_path,
            &pinned_file,
            &pinned_meta,
            #[cfg(unix)]
            meta.device,
            #[cfg(unix)]
            meta.inode,
        )
        .is_ok());

        // Replace target atomically while pinned_file stays open (Unix allows renaming over
        // an open file handle; Windows rejects renaming over an open handle with sharing error).
        #[cfg(unix)]
        {
            let replacement = root.join("replacement.png");
            fs::write(&replacement, b"swapped-longer-payload").expect("write replacement");
            fs::rename(&replacement, &meta.canonical_path).expect("swap target");
            assert!(
                matches!(
                    verify_pinned_path_still_matches(
                        &meta.canonical_path,
                        &pinned_file,
                        &pinned_meta,
                        meta.device,
                        meta.inode,
                    ),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "swapping file while handle is pinned must fail closed"
            );
        }
        drop((pinned_file, pinned_meta));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preview_canonical_recheck_enforces_vault_epoch_file_read_and_exclusions() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        use stratomicon_core::{
            MutationSource, RuntimeMode, SettingsBucket, SettingsScope, SettingsValue,
            SettingsWriteOptions, LOCAL_SETTINGS_FILE_NAME,
        };

        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let root = std::env::temp_dir().join(format!(
            "stratomicon-thumb-preview-recheck-{}-{nanos}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let vault = root.join("vault");
        let plugin_no_vault_read = vault.join(".stratomicon").join("plugins").join("sys-only");
        let plugin_with_vault_read = vault
            .join(".stratomicon")
            .join("plugins")
            .join("sys-and-vault");
        fs::create_dir_all(&plugin_no_vault_read).expect("create sys-only plugin dir");
        fs::create_dir_all(&plugin_with_vault_read).expect("create sys-and-vault plugin dir");
        fs::create_dir_all(vault.join("notes")).expect("create vault notes dir");
        fs::create_dir_all(vault.join("secret")).expect("create excluded secret dir");
        fs::write(
            plugin_no_vault_read.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 7sYsOnLy01 2026-12-30T00:00:00Z {\n    plugin_spec 0.5.0\n    id sys-only\n    name \"Sys Only\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
        )
        .expect("write sys-only plugin.nom");
        fs::write(
            plugin_with_vault_read.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 7sYsVaUl01 2026-12-30T00:00:00Z {\n    plugin_spec 0.5.0\n    id sys-and-vault\n    name \"Sys And Vault\"\n    version 0.1.0\n    origin external\n    permissions file:read system_fs:read\n}\n",
        )
        .expect("write sys-and-vault plugin.nom");
        let vault_note = vault.join("notes").join("inside.txt");
        let excluded_note = vault.join("secret").join("hidden.txt");
        fs::write(&vault_note, "vault note text").expect("write vault note");
        fs::write(&excluded_note, "excluded secret text").expect("write excluded note");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let _ = bridge
            .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings");
        let _ = bridge
            .open_vault(vault.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        {
            let mut core = bridge.lock_core().expect("lock core");
            let _ = core
                .settings_set(
                    &SettingsScope::global("core").expect("core scope"),
                    "excluded_paths",
                    SettingsValue::StringList(vec!["secret/".to_owned()]),
                    SettingsWriteOptions::new(SettingsBucket::VaultShared),
                )
                .expect("exclude secret/");
        }
        let _ = bridge
            .set_allow_external_plugins(true)
            .expect("allow external");
        let _ = bridge
            .set_plugin_host_permissions("sys-only", &["system_fs:read".to_owned()])
            .expect("approve sys-only");
        let _ = bridge
            .set_plugin_host_permissions("sys-and-vault", &["system_fs:read".to_owned()])
            .expect("approve sys-and-vault");

        let current_epoch = bridge
            .get_runtime_status()
            .expect("runtime status")
            .vault_epoch;
        let canonical_vault_note = fs::canonicalize(&vault_note).expect("canonical vault note");
        let canonical_excluded = fs::canonicalize(&excluded_note).expect("canonical excluded");

        // 1. Stale vault_epoch must fail closed with StaleVaultEpoch.
        assert!(matches!(
            recheck_canonical_system_preview_target(
                &bridge,
                "sys-and-vault",
                &canonical_vault_note,
                current_epoch.saturating_add(1),
            ),
            Err(IpcError::Core(CoreError::StaleVaultEpoch))
        ));

        // 2. Canonical vault file for plugin lacking vault file:read must be rejected (no bypass).
        let denied = recheck_canonical_system_preview_target(
            &bridge,
            "sys-only",
            &canonical_vault_note,
            current_epoch,
        )
        .expect_err("plugin without file:read must not bypass vault preview permission");
        assert_eq!(denied.code(), "plugin_permission_denied");

        // 3. Canonical excluded vault file must return PathExcluded.
        assert!(matches!(
            recheck_canonical_system_preview_target(
                &bridge,
                "sys-and-vault",
                &canonical_excluded,
                current_epoch,
            ),
            Err(IpcError::Core(CoreError::PathExcluded))
        ));

        // 4. Plugin holding both system_fs:read and file:read delegates cleanly to vault preview.
        let delegated = recheck_canonical_system_preview_target(
            &bridge,
            "sys-and-vault",
            &canonical_vault_note,
            current_epoch,
        )
        .expect("delegated vault preview must succeed")
        .expect("canonical in-vault path must delegate to vault preview");
        assert_eq!(delegated.kind, "text");

        #[cfg(unix)]
        {
            // End-to-end: symlinked parent directory aliasing the vault must not bypass file:read.
            let vault_alias = root.join("vault-alias");
            std::os::unix::fs::symlink(&vault, &vault_alias).expect("create vault alias symlink");
            let aliased_note = vault_alias.join("notes").join("inside.txt");
            let aliased_err = plugin_inspect_system_file_preview(
                &bridge,
                "sys-only",
                aliased_note.to_str().expect("utf8 aliased path"),
            )
            .expect_err("aliased vault path must enforce vault file:read after canonicalization");
            assert_eq!(aliased_err.code(), "plugin_permission_denied");
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn animated_system_thumbnail_passthrough_matches_etag_provider_and_avoids_head_buffering() {
        use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        use stratomicon_core::{
            MutationSource, OsThumbnailBackend, OsThumbnailOutcome, OsThumbnailRequest, RuntimeMode,
        };
        use stratomicon_library::crc32_ieee;

        struct FakePngOsBackend {
            calls: Arc<AtomicUsize>,
            png_bytes: Vec<u8>,
        }

        impl OsThumbnailBackend for FakePngOsBackend {
            fn backend_name(&self) -> &'static str {
                "os:test:animated"
            }

            fn generate_thumbnail(
                &self,
                request: &OsThumbnailRequest,
            ) -> Result<OsThumbnailOutcome, CoreError> {
                self.calls.fetch_add(1, Ordering::AcqRel);
                fs::write(&request.output_path, &self.png_bytes)?;
                Ok(OsThumbnailOutcome::Generated {
                    provider_id: "os:test:animated".to_owned(),
                    source_height: Some(12),
                    source_width: Some(16),
                })
            }
        }

        fn build_minimal_png_1x1() -> Vec<u8> {
            fn push_chunk(target: &mut Vec<u8>, kind: [u8; 4], data: &[u8]) {
                let len = u32::try_from(data.len()).unwrap_or(0);
                target.extend_from_slice(&len.to_be_bytes());
                let start = target.len();
                target.extend_from_slice(&kind);
                target.extend_from_slice(data);
                let crc = crc32_ieee(&target[start..]);
                target.extend_from_slice(&crc.to_be_bytes());
            }
            let mut png = Vec::with_capacity(96);
            png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
            let mut ihdr = Vec::with_capacity(13);
            ihdr.extend_from_slice(&1_u32.to_be_bytes());
            ihdr.extend_from_slice(&1_u32.to_be_bytes());
            ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
            push_chunk(&mut png, *b"IHDR", &ihdr);
            let raw = [0_u8, 255, 0, 0, 255];
            let mut s1: u32 = 1;
            let mut s2: u32 = 0;
            for byte in raw {
                s1 = (s1 + u32::from(byte)) % 65_521;
                s2 = (s2 + s1) % 65_521;
            }
            let adler = (s2 << 16) | s1;
            let mut zlib = Vec::with_capacity(16);
            zlib.extend_from_slice(&[0x78, 0x01, 0x01, 0x05, 0x00, 0xFA, 0xFF]);
            zlib.extend_from_slice(&raw);
            zlib.extend_from_slice(&adler.to_be_bytes());
            push_chunk(&mut png, *b"IDAT", &zlib);
            push_chunk(&mut png, *b"IEND", &[]);
            png
        }

        static SEQ: AtomicU64 = AtomicU64::new(0);

        let mut gif_bytes = Vec::new();
        gif_bytes.extend_from_slice(b"GIF89a");
        gif_bytes.extend_from_slice(&16_u16.to_le_bytes());
        gif_bytes.extend_from_slice(&12_u16.to_le_bytes());
        gif_bytes.extend_from_slice(&[0x00, 0x00, 0x00]);
        gif_bytes.extend_from_slice(&[0x2C, 0, 0, 0, 0, 8, 0, 8, 0, 0, 2, 0]);
        gif_bytes.extend_from_slice(&[0x2C, 0, 0, 0, 0, 8, 0, 8, 0, 0, 2, 0]);
        gif_bytes.push(0x3B);

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let root = std::env::temp_dir().join(format!(
            "stratomicon-thumb-anim-parity-{}-{nanos}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let vault = root.join("vault");
        let outside = root.join("outside");
        let plugin_dir = vault
            .join(".stratomicon")
            .join("plugins")
            .join("files-host");
        fs::create_dir_all(&plugin_dir).expect("create plugin dir");
        fs::create_dir_all(&outside).expect("create outside dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 7aNiMpAs01 2026-12-30T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
        )
        .expect("write plugin.nom");
        let gif_path = outside.join("loop.gif");
        fs::write(&gif_path, &gif_bytes).expect("write animated gif");

        let backend_calls = Arc::new(AtomicUsize::new(0));
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        {
            let mut core = bridge.lock_core().expect("lock core");
            core.configure_settings_path(&root.join(stratomicon_core::LOCAL_SETTINGS_FILE_NAME))
                .expect("settings path");
            core.set_thumbnail_cache_dir(root.join("cache"));
            core.set_os_thumbnail_backend(Arc::new(FakePngOsBackend {
                calls: Arc::clone(&backend_calls),
                png_bytes: build_minimal_png_1x1(),
            }));
            core.open_vault(vault.to_str().expect("utf8 vault"), false)
                .expect("open vault");
        }
        let _ = bridge
            .set_allow_external_plugins(true)
            .expect("allow external");
        let _ = bridge
            .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
            .expect("approve system_fs:read");

        let grants = SystemThumbnailGrantRegistry::new();
        let resolved = plugin_resolve_system_thumbnail_token(
            &bridge,
            &grants,
            "files-host",
            gif_path.to_str().expect("utf8 gif"),
            "md",
            true,
        )
        .expect("resolve animated token");
        assert_eq!(
            backend_calls.load(Ordering::Acquire),
            0,
            "header-first animated passthrough must bypass static PNG generation for token resolution"
        );

        let rpc_resolved = plugin_get_system_thumbnail(
            &bridge,
            "files-host",
            gif_path.to_str().expect("utf8 gif"),
            "md",
            true,
        )
        .expect("resolve animated RPC thumbnail");
        assert_eq!(
            backend_calls.load(Ordering::Acquire),
            0,
            "header-first animated passthrough must bypass static PNG generation for RPC thumbnails"
        );

        let (token, token_etag, token_provider) = match resolved {
            ResolvedSystemThumbnailTokenDto::Ready {
                animated,
                cache_hit,
                content_type,
                etag,
                height,
                provider_id,
                token,
                width,
                ..
            } => {
                assert!(animated);
                assert!(!cache_hit);
                assert_eq!(content_type, "image/gif");
                assert_eq!(width, 16);
                assert_eq!(height, 12);
                (token, etag, provider_id)
            }
            other => {
                let _ = fs::remove_dir_all(&root);
                assert!(
                    matches!(other, ResolvedSystemThumbnailTokenDto::Ready { .. }),
                    "expected Ready token response, got {other:?}"
                );
                return;
            }
        };
        assert_eq!(token_provider, ANIMATED_PASSTHROUGH_PROVIDER_ID);
        assert!(matches!(
            rpc_resolved,
            ThumbnailResolutionDto::Ready {
                animated: true,
                cache_hit: false,
                ref bytes_base64,
                ref content_type,
                ref etag,
                height: 12,
                ref provider_id,
                width: 16,
                ..
            } if content_type == "image/gif"
                && etag == &token_etag
                && provider_id == &token_provider
                && bytes_base64 == &encode_base64(&gif_bytes)
        ));

        // HEAD probe uses streaming hash and returns identical ETag + provider without buffering payload.
        let head_outcome =
            read_system_thumbnail_grant_conditional(&bridge, &grants, &token, None, true)
                .expect("HEAD animated grant");
        assert!(matches!(
            head_outcome,
            SystemThumbnailProtocolResponse::Head {
                animated: true,
                cache_hit: false,
                content_length,
                content_type: "image/gif",
                ref etag,
                height: 12,
                ref provider_id,
                width: 16,
                ..
            } if content_length == u64::try_from(gif_bytes.len()).unwrap_or(0)
                && etag == &token_etag
                && provider_id == &token_provider
        ));

        // Conditional GET with token_etag returns 304 NotModified with exact ETag.
        let not_modified = read_system_thumbnail_grant_conditional(
            &bridge,
            &grants,
            &token,
            Some(&token_etag),
            false,
        )
        .expect("304 animated grant");
        assert!(matches!(
            not_modified,
            SystemThumbnailProtocolResponse::NotModified { ref etag } if etag == &token_etag
        ));

        // Conditional GET with mismatched If-None-Match reads and hashes once, returning full payload.
        let mismatched_get = read_system_thumbnail_grant_conditional(
            &bridge,
            &grants,
            &token,
            Some("\"stale-etag\""),
            false,
        )
        .expect("GET animated grant with stale If-None-Match");
        assert!(matches!(
            mismatched_get,
            SystemThumbnailProtocolResponse::Ready(ref artifact)
                if artifact.animated
                    && !artifact.cache_hit
                    && artifact.content_type == "image/gif"
                    && artifact.etag == token_etag
                    && artifact.provider_id == token_provider
                    && artifact.bytes == gif_bytes
        ));

        // Unconditional GET returns full animated GIF bytes with identical ETag and provider_id.
        let get_outcome =
            read_system_thumbnail_grant_conditional(&bridge, &grants, &token, None, false)
                .expect("GET animated grant");
        assert!(matches!(
            get_outcome,
            SystemThumbnailProtocolResponse::Ready(ref artifact)
                if artifact.animated
                    && !artifact.cache_hit
                    && artifact.content_type == "image/gif"
                    && artifact.etag == token_etag
                    && artifact.provider_id == token_provider
                    && artifact.bytes == gif_bytes
        ));

        // Requesting preserve_animation = false invokes the static PNG OS backend as expected.
        let static_resolved = plugin_get_system_thumbnail(
            &bridge,
            "files-host",
            gif_path.to_str().expect("utf8 gif"),
            "md",
            false,
        )
        .expect("static PNG thumbnail for animated gif");
        assert_eq!(backend_calls.load(Ordering::Acquire), 1);
        assert!(matches!(
            static_resolved,
            ThumbnailResolutionDto::Ready {
                ref content_type,
                ..
            } if content_type == "image/png"
        ));

        // Real directory preview succeeds while symlinked directory preview is rejected.
        let folder_preview = plugin_inspect_system_file_preview(
            &bridge,
            "files-host",
            outside.to_str().expect("utf8 outside dir"),
        )
        .expect("real folder preview must succeed");
        assert_eq!(folder_preview.kind, "folder");
        #[cfg(unix)]
        {
            let dir_link = root.join("outside-link");
            std::os::unix::fs::symlink(&outside, &dir_link).expect("create dir symlink");
            assert!(matches!(
                plugin_inspect_system_file_preview(
                    &bridge,
                    "files-host",
                    dir_link.to_str().expect("utf8 symlink dir"),
                ),
                Err(IpcError::SystemFsInvalidPath)
            ));
        }

        let _ = fs::remove_dir_all(&root);
    }
}
