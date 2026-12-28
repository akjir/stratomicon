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
use std::fs;
#[cfg(not(target_os = "android"))]
use std::io::Read;
#[cfg(not(target_os = "android"))]
use std::path::PathBuf;
#[cfg(not(target_os = "android"))]
use std::sync::Mutex;

use serde::Serialize;
#[cfg(not(target_os = "android"))]
use stratomicon_core::{
    build_folder_preview, build_regular_file_preview, encode_base64, if_none_match_matches,
    CoreError, PluginPermission, PreparedThumbnailJob, ThumbnailArtifact, ThumbnailBucket,
    ThumbnailDomain, ThumbnailResolution, VaultContainmentCheck,
};
#[cfg(not(target_os = "android"))]
use stratomicon_library::{encode_hex_lower, generate_base62_id, mime_type_for_path, sha256_bytes};
#[cfg(not(target_os = "android"))]
use stratomicon_protocol::{parse_thumbnail_bucket, CoreBridge};
use stratomicon_protocol::{ConditionalThumbnailResponse, FilePreviewDto, ThumbnailResolutionDto};

use crate::dto::PluginDescriptorDto;
use crate::error::IpcError;
#[cfg(not(target_os = "android"))]
use crate::system_fs::grants::{
    is_valid_grant_token, open_and_sample_system_file, open_verified_pinned_regular_file,
    validate_open_system_path, verify_non_symlink_directory, SYSTEM_FILE_GRANT_TOKEN_LEN,
};

/// Maximum live desktop system-file thumbnail capability grants retained concurrently (LRU).
#[cfg(not(target_os = "android"))]
pub(crate) const MAX_SYSTEM_THUMB_GRANTS: usize = 512;

/// Maximum animated source raster bytes served directly over `stratomicon-plugin://thumb/system/<token>` (`16 MiB`).
#[cfg(not(target_os = "android"))]
const MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum animated source raster bytes returned as base64 over sandboxed iframe RPC (`8 MiB`).
#[cfg(not(target_os = "android"))]
const MAX_RPC_ANIMATED_PASSTHROUGH_BYTES: u64 = 8 * 1024 * 1024;

/// Maximum retry attempts when generating a non-colliding Base62 thumbnail capability token.
#[cfg(not(target_os = "android"))]
const MAX_TOKEN_GENERATION_ATTEMPTS: usize = 8;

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

/// Bounded in-memory LRU registry mapping Base62 capability tokens to [`SystemThumbnailGrant`].
pub(crate) struct SystemThumbnailGrantRegistry {
    #[cfg(not(target_os = "android"))]
    state: Mutex<ThumbnailGrantStore>,
}

#[cfg(not(target_os = "android"))]
struct ThumbnailGrantStore {
    entries: BTreeMap<String, StoredThumbnailGrant>,
    next_access_seq: u64,
}

#[cfg(not(target_os = "android"))]
struct StoredThumbnailGrant {
    grant: SystemThumbnailGrant,
    last_accessed_seq: u64,
}

impl SystemThumbnailGrantRegistry {
    /// Creates an empty system thumbnail capability grant registry.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            state: Mutex::new(ThumbnailGrantStore {
                entries: BTreeMap::new(),
                next_access_seq: 1,
            }),
        }
    }

    /// Looks up a live grant by token, updating its LRU timestamp without holding locks across I/O.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn lookup(&self, token: &str) -> Result<SystemThumbnailGrant, IpcError> {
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

    /// Mints a new bounded capability token, evicting the least-recently-used entry at capacity.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn mint(&self, grant: SystemThumbnailGrant) -> Result<String, IpcError> {
        let mut store = self.state.lock().map_err(|_| IpcError::StateUnavailable)?;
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
                        last_accessed_seq: access_seq,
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
            let resolution = execute_system_thumbnail_job(
                bridge,
                &canonical_path,
                &file_name,
                &mime_type,
                bucket,
                vault_epoch,
            )?;
            verify_caller_postcondition(bridge, plugin_id, vault_epoch)?;
            match resolution {
                ThumbnailResolution::Ready(artifact) => {
                    if preserve_animation
                        && artifact.animated
                        && is_safe_animated_passthrough_mime(&mime_type)
                        && size_bytes <= MAX_RPC_ANIMATED_PASSTHROUGH_BYTES
                    {
                        let animated_bytes = read_pinned_animated_bytes(
                            &canonical_path,
                            #[cfg(unix)]
                            device,
                            #[cfg(unix)]
                            inode,
                            MAX_RPC_ANIMATED_PASSTHROUGH_BYTES,
                        )?;
                        let etag = strong_etag_for_bytes(&animated_bytes);
                        return Ok(ThumbnailResolutionDto::Ready {
                            animated: true,
                            bytes_base64: encode_base64(&animated_bytes),
                            cache_hit: artifact.cache_hit,
                            content_type: content_type.to_owned(),
                            etag,
                            height: artifact.source_height.unwrap_or(artifact.height),
                            provider_id: artifact.provider_id,
                            source_height: artifact.source_height,
                            source_width: artifact.source_width,
                            width: artifact.source_width.unwrap_or(artifact.width),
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
            let resolution = execute_system_thumbnail_job(
                bridge,
                &canonical_path,
                &file_name,
                &mime_type,
                bucket,
                vault_epoch,
            )?;
            match resolution {
                ThumbnailResolution::Ready(artifact) => {
                    let stream_animated = preserve_animation
                        && artifact.animated
                        && is_safe_animated_passthrough_mime(&mime_type)
                        && size_bytes <= MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES;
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
                    Ok(ResolvedSystemThumbnailTokenDto::Ready {
                        animated: artifact.animated,
                        cache_hit: artifact.cache_hit,
                        content_type: served_content_type.to_owned(),
                        etag: artifact.etag,
                        height: if stream_animated {
                            artifact.source_height.unwrap_or(artifact.height)
                        } else {
                            artifact.height
                        },
                        provider_id: artifact.provider_id,
                        source_height: artifact.source_height,
                        source_width: artifact.source_width,
                        token,
                        width: if stream_animated {
                            artifact.source_width.unwrap_or(artifact.width)
                        } else {
                            artifact.width
                        },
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

/// Reads conditional bytes for `stratomicon-plugin://thumb/system/<token>`, verifying caller
/// `system_fs:read`, `vault_epoch`, and pinned Unix `(device, inode)` identity.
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
) -> Result<ConditionalThumbnailResponse, IpcError> {
    let grant = grants.lookup(token)?;
    if let Err(error) =
        verify_caller_postcondition(bridge, &grant.caller_plugin_id, grant.vault_epoch)
    {
        let _ = grants.revoke_token(token);
        return Err(error);
    }

    // Re-open with O_NOFOLLOW and verify pinned (dev, ino) before serving cache or animated bytes.
    let opened = open_verified_pinned_regular_file(
        &grant.canonical_path,
        #[cfg(unix)]
        grant.device,
        #[cfg(unix)]
        grant.inode,
    );
    if let Err(error) = opened {
        let _ = grants.revoke_token(token);
        return Err(error);
    }

    if grant.preserve_animation_source {
        let bytes = read_pinned_animated_bytes(
            &grant.canonical_path,
            #[cfg(unix)]
            grant.device,
            #[cfg(unix)]
            grant.inode,
            MAX_DIRECT_ANIMATED_PASSTHROUGH_BYTES,
        )?;
        let etag = strong_etag_for_bytes(&bytes);
        if if_none_match_matches(if_none_match, &etag) {
            return Ok(ConditionalThumbnailResponse::NotModified { etag });
        }
        let header = stratomicon_library::inspect_image_header(&bytes);
        return Ok(ConditionalThumbnailResponse::Ready(ThumbnailArtifact {
            animated: true,
            bytes,
            cache_hit: false,
            cache_key: String::new(),
            content_type: grant.content_type,
            etag,
            height: header.map_or(0, |info| info.height),
            provider_id: "os:animated:passthrough".to_owned(),
            source_height: header.map(|info| info.height),
            source_width: header.map(|info| info.width),
            width: header.map_or(0, |info| info.width),
        }));
    }

    match execute_system_thumbnail_job(
        bridge,
        &grant.canonical_path,
        &grant.file_name,
        &grant.mime_type,
        grant.bucket,
        grant.vault_epoch,
    )? {
        ThumbnailResolution::Ready(artifact) => {
            if if_none_match_matches(if_none_match, &artifact.etag) {
                Ok(ConditionalThumbnailResponse::NotModified {
                    etag: artifact.etag,
                })
            } else {
                Ok(ConditionalThumbnailResponse::Ready(artifact))
            }
        }
        ThumbnailResolution::Unsupported {
            animated,
            mime_type,
        } => Ok(ConditionalThumbnailResponse::Unsupported {
            animated,
            mime_type,
        }),
    }
}

/// Mobile stub rejecting system thumbnail protocol reads on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub(crate) fn read_system_thumbnail_grant_conditional(
    _bridge: &stratomicon_protocol::CoreBridge,
    _grants: &SystemThumbnailGrantRegistry,
    _token: &str,
    _if_none_match: Option<&str>,
) -> Result<ConditionalThumbnailResponse, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Builds a pure-data Tier B [`FilePreviewDto`] for a validated desktop regular file or folder,
/// enforcing approved `system_fs:read`, symlink rejection, and vault exclusion boundaries.
///
/// # Errors
///
/// Returns [`IpcError`] on permission denial, invalid/excluded/symlinked path, Android
/// unavailability, or read failure.
#[cfg(not(target_os = "android"))]
pub(crate) fn plugin_inspect_system_file_preview(
    bridge: &CoreBridge,
    plugin_id: &str,
    raw_path: &str,
) -> Result<FilePreviewDto, IpcError> {
    let validated_path = validate_open_system_path(raw_path)?;
    {
        let core = bridge.lock_core()?;
        core.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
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
            Ok(VaultContainmentCheck::OutsideVault) => {}
            Err(CoreError::FileNotFound) => return Err(IpcError::SystemFsNotFound),
            Err(error) => return Err(IpcError::from(error)),
        }
    }

    let link_metadata = fs::symlink_metadata(&validated_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            IpcError::SystemFsNotFound
        } else {
            IpcError::SystemFsOperationFailed
        }
    })?;
    if link_metadata.file_type().is_symlink() {
        return Err(IpcError::SystemFsInvalidPath);
    }

    if link_metadata.is_dir() {
        let canonical_dir = verify_non_symlink_directory(&validated_path)?;
        check_outside_vault_canonical(bridge, plugin_id, &canonical_dir)?;
        let folder_name = validated_path
            .file_name()
            .and_then(|segment| segment.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or("Folder");
        let preview = build_folder_preview(&canonical_dir, folder_name)?;
        return Ok(FilePreviewDto::from(preview));
    }

    let meta = open_and_sample_system_file(&validated_path)?;
    check_outside_vault_canonical(bridge, plugin_id, &meta.canonical_path)?;
    let mime_type = mime_type_for_path(&meta.file_name);
    let preview = build_regular_file_preview(&meta.canonical_path, &meta.file_name, mime_type)?;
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

/// Verifies canonical `path` did not resolve into an excluded or internal vault location via symlink swap.
#[cfg(not(target_os = "android"))]
fn check_outside_vault_canonical(
    bridge: &CoreBridge,
    plugin_id: &str,
    canonical_path: &std::path::Path,
) -> Result<(), IpcError> {
    let core = bridge.lock_core()?;
    core.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
    match core.inspect_system_path_in_vault(canonical_path) {
        Ok(VaultContainmentCheck::InternalOrExcluded) => {
            Err(IpcError::Core(CoreError::PathExcluded))
        }
        Ok(VaultContainmentCheck::UnsafeVaultSymlink) => Err(IpcError::SystemFsInvalidPath),
        Ok(VaultContainmentCheck::OutsideVault | VaultContainmentCheck::VaultFile { .. }) => Ok(()),
        Err(CoreError::FileNotFound) => Err(IpcError::SystemFsNotFound),
        Err(error) => Err(IpcError::from(error)),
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

/// Reads bounded bytes from a verified pinned regular file for native animation passthrough.
#[cfg(not(target_os = "android"))]
fn read_pinned_animated_bytes(
    canonical_path: &std::path::Path,
    #[cfg(unix)] expected_device: u64,
    #[cfg(unix)] expected_inode: u64,
    max_bytes: u64,
) -> Result<Vec<u8>, IpcError> {
    let (file, metadata) = open_verified_pinned_regular_file(
        canonical_path,
        #[cfg(unix)]
        expected_device,
        #[cfg(unix)]
        expected_inode,
    )?;
    let declared_len = metadata.len();
    if declared_len > max_bytes {
        return Err(IpcError::Core(CoreError::ThumbnailTooLarge {
            length: usize::try_from(declared_len).unwrap_or(usize::MAX),
            max_length: usize::try_from(max_bytes).unwrap_or(usize::MAX),
        }));
    }
    let capacity = usize::try_from(declared_len).unwrap_or(0);
    let mut bytes = Vec::with_capacity(capacity);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| IpcError::SystemFsOperationFailed)?;
    if (bytes.len() as u64) > max_bytes {
        return Err(IpcError::Core(CoreError::ThumbnailTooLarge {
            length: bytes.len(),
            max_length: usize::try_from(max_bytes).unwrap_or(usize::MAX),
        }));
    }
    Ok(bytes)
}

/// Computes a strong quoted 128-bit SHA-256 `ETag` validator for direct animated passthrough bytes.
#[cfg(not(target_os = "android"))]
fn strong_etag_for_bytes(bytes: &[u8]) -> String {
    let digest = sha256_bytes(bytes);
    let prefix = digest.get(..16).unwrap_or(&digest);
    format!("\"{}\"", encode_hex_lower(prefix))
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
}
