// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri IPC state management composing [`CoreBridge`] with desktop server and `SystemFsRuntime`.

#[cfg(target_os = "linux")]
use std::collections::BTreeMap;
use std::collections::BTreeSet;
#[cfg(not(target_os = "android"))]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};

use stratomicon_core::{
    CoreError, CoreEvent, CoreEventEnvelope, CoreVaultPhase, EventSubscriptionId, LogLevel,
    LogSubsystem, MutationSource, PluginPermission, RuntimeMode, SystemFileDispatch,
    VaultContainmentCheck, DEFAULT_SETTINGS_SERVER_BIND_ADDRESS,
};
use stratomicon_protocol::{
    CoreBridge, FilePreviewDto, MediaProbeReportDto, ThumbnailResolutionDto,
};

#[cfg(not(target_os = "android"))]
use crate::dev_plugin_watcher::DevPluginWatcher;
use crate::dto::{
    OsMediaSessionUpdateDto, PluginDescriptorDto, ResolvedSystemFileOpenDto, RuntimeStatusDto,
    ServerStatusDto, SystemFileBinaryDto, SystemFsCapabilitiesDto, SystemFsJobOperation,
};
use crate::http_conditional::RawIfRangeHeader;
#[cfg(target_os = "linux")]
use crate::linux_media_stream::{
    is_allowed_stream_media_mime, LinuxMediaStreamServer, MediaStreamResolver, OpenedStreamMedia,
};
use crate::media_session::OsMediaSessionService;
use crate::server_manager::EmbeddedServerManager;
use crate::system_fs::grants::ConditionalGrantResponse;
use crate::system_fs::{self, JobLease, JobProgressEmitter, SystemFsRuntime};
#[cfg(not(target_os = "android"))]
use crate::thumbnails_system::SystemThumbnailProtocolResponse;
use crate::thumbnails_system::{
    self, ResolvedSystemThumbnailTokenDto, SystemThumbnailGrantRegistry,
};
#[cfg(not(target_os = "android"))]
use crate::vault_watcher::VaultWatcherRuntime;
use crate::window_state::WindowStateTracker;

pub use crate::error::IpcError;

/// Owns the Tauri IPC core event bridge subscription and background thread handle for clean exit.
struct CoreEventBridgeHandle {
    subscription_id: EventSubscriptionId,
    worker_handle: Option<JoinHandle<()>>,
}

/// Thread-safe application state composing [`CoreBridge`], embedded server, and `SystemFsRuntime`.
#[derive(Clone)]
pub struct AppState {
    allow_window_close: Arc<AtomicBool>,
    bridge: CoreBridge,
    #[cfg(not(target_os = "android"))]
    dev_plugin_watcher: Arc<Mutex<Option<DevPluginWatcher>>>,
    event_bridge: Arc<Mutex<Option<CoreEventBridgeHandle>>>,
    #[cfg(target_os = "linux")]
    linux_media_stream: Arc<Mutex<Option<LinuxMediaStreamServer>>>,
    media_session: Arc<OsMediaSessionService>,
    server: Arc<Mutex<EmbeddedServerManager>>,
    system_fs: Arc<SystemFsRuntime>,
    system_fs_subscription_id: Arc<Mutex<Option<EventSubscriptionId>>>,
    thumbnail_grants: Arc<SystemThumbnailGrantRegistry>,
    #[cfg(not(target_os = "android"))]
    vault_watcher: Arc<VaultWatcherRuntime>,
    window_close_flush_started: Arc<AtomicBool>,
    window_frame_native: Arc<AtomicBool>,
    window_state: Arc<WindowStateTracker>,
}

impl AppState {
    /// Creates a new managed application state backed by `stratomicon-core`'s `CoreApi`.
    #[must_use]
    pub fn new(mode: RuntimeMode) -> Self {
        let bridge = CoreBridge::new(mode, MutationSource::Ui);
        let system_fs = Arc::new(SystemFsRuntime::new());
        let thumbnail_grants = Arc::new(SystemThumbnailGrantRegistry::new());
        let system_fs_subscription_id =
            subscribe_system_fs_revocations(&bridge, &system_fs, &thumbnail_grants);
        #[cfg(not(target_os = "android"))]
        let vault_watcher = VaultWatcherRuntime::new(&bridge);
        Self {
            allow_window_close: Arc::new(AtomicBool::new(false)),
            bridge,
            #[cfg(not(target_os = "android"))]
            dev_plugin_watcher: Arc::new(Mutex::new(None)),
            event_bridge: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "linux")]
            linux_media_stream: Arc::new(Mutex::new(None)),
            media_session: Arc::new(OsMediaSessionService::new()),
            server: Arc::new(Mutex::new(EmbeddedServerManager::new())),
            system_fs,
            system_fs_subscription_id: Arc::new(Mutex::new(system_fs_subscription_id)),
            thumbnail_grants,
            #[cfg(not(target_os = "android"))]
            vault_watcher,
            window_close_flush_started: Arc::new(AtomicBool::new(false)),
            window_frame_native: Arc::new(AtomicBool::new(cfg!(target_os = "android"))),
            window_state: Arc::new(WindowStateTracker::new()),
        }
    }

    /// Returns the cached desktop window frame mode (`"native"` or `"custom"`) lock-free without
    /// acquiring the [`stratomicon_core::CoreApi`] mutex on the OS UI thread.
    #[must_use]
    pub fn cached_window_frame_mode(&self) -> &'static str {
        if cfg!(target_os = "android") || self.window_frame_native.load(Ordering::Acquire) {
            "native"
        } else {
            "custom"
        }
    }

    /// Clears any active native OS media session state (for example Linux MPRIS2).
    pub fn clear_media_session(&self) {
        self.media_session.clear();
    }

    /// Cleanly unloads the active vault, all vault-scoped subsystems, and desktop OS watchers.
    ///
    /// Watcher teardown runs synchronously via the subscribed `CoreEvent::VaultClosed` handler.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] when the internal state lock is poisoned.
    pub fn close_vault(&self) -> Result<RuntimeStatusDto, IpcError> {
        self.media_session.clear();
        Ok(self.bridge.close_vault()?)
    }

    /// Returns the shared [`CoreBridge`] for entity-neutral core operations not needing app hooks.
    #[must_use]
    pub const fn core(&self) -> &CoreBridge {
        &self.bridge
    }

    /// Returns the lazy Linux loopback media streaming base origin (`http://127.0.0.1:<port>/media/<session>`)
    /// so `WebKitGTK` `<video>`/`<audio>` can stream media cleanly via HTTP byte-range requests.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if internal locks are poisoned.
    #[cfg(target_os = "linux")]
    pub fn get_media_stream_origin(&self) -> Result<Option<String>, IpcError> {
        let mut slot = self
            .linux_media_stream
            .lock()
            .map_err(|_| IpcError::StateUnavailable)?;
        if let Some(existing) = slot.as_ref() {
            return Ok(Some(existing.origin_prefix().to_owned()));
        }
        match LinuxMediaStreamServer::start(Arc::new(self.clone())) {
            Ok(started) => {
                let origin = started.origin_prefix().to_owned();
                *slot = Some(started);
                Ok(Some(origin))
            }
            Err(error) => {
                let io_kind = format!("{:?}", error.kind());
                let _ = self.bridge.log_event_lazy(
                    LogLevel::Warn,
                    LogSubsystem::Transport,
                    "media_stream.start_failed",
                    None,
                    |fields| {
                        fields.insert("error_code".to_owned(), io_kind);
                    },
                );
                Ok(None)
            }
        }
    }

    /// Returns the current embedded desktop server status (or mobile unavailability on Android).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if internal locks are poisoned.
    pub fn get_server_status(&self) -> Result<ServerStatusDto, IpcError> {
        let listen_address = self.lock_server()?.listen_address();
        Ok(self.bridge.build_server_status_from_core(
            listen_address,
            "embedded",
            EmbeddedServerManager::is_desktop_supported(),
        )?)
    }

    /// Returns true when a close request should proceed without intercepting for a frontend state flush.
    #[must_use]
    pub fn is_window_close_allowed(&self) -> bool {
        self.allow_window_close.load(Ordering::SeqCst)
    }

    /// Marks the main window as ready to close after the frontend completed or timed out its flush.
    pub fn mark_window_close_allowed(&self) {
        self.allow_window_close.store(true, Ordering::SeqCst);
    }

    /// Starts the embedded desktop server automatically if `server.auto_start` is true in settings.
    ///
    /// Always returns `Ok(None)` on Android mobile.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] if starting the configured desktop server fails.
    pub fn maybe_auto_start_server(&self) -> Result<Option<ServerStatusDto>, IpcError> {
        if !EmbeddedServerManager::is_desktop_supported() {
            return Ok(None);
        }
        let should_auto_start = {
            let core = self.bridge.lock_core()?;
            core.settings_document()
                .get_global_bool("server", "auto_start")
                .unwrap_or(false)
        };
        if should_auto_start {
            Ok(Some(self.start_server()?))
        } else {
            Ok(None)
        }
    }

    /// Opens a verified host-brokered single-file system capability grant for direct streaming,
    /// rejecting non-media MIME types before opening disk descriptors and revoking the token
    /// immediately if its pinned `(device, inode)` identity changed.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the grant token is invalid, revoked, unauthorized, or file I/O fails.
    #[cfg(target_os = "linux")]
    pub(crate) fn open_verified_system_file_grant(
        &self,
        token: &str,
    ) -> Result<OpenedStreamMedia, IpcError> {
        let grant = self.resolve_verified_grant(token)?;
        if !is_allowed_stream_media_mime(grant.content_type) {
            return Ok(OpenedStreamMedia::UnsupportedMime);
        }
        match system_fs::grants::open_verified_grant_file(&grant) {
            Ok((file, metadata)) => Ok(OpenedStreamMedia::Opened {
                content_type: grant.content_type,
                file,
                metadata,
            }),
            Err(error) => {
                if matches!(error, IpcError::SystemFsInvalidPath) {
                    let _ = self.system_fs.revoke_grant_token(token);
                }
                Err(error)
            }
        }
    }

    /// Opens a verified active-vault media file for direct Linux loopback streaming, rejecting
    /// non-media MIME types, excluded paths, and unsafe symlinks before opening disk descriptors.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the vault is closed, path is invalid/excluded, or file I/O fails.
    #[cfg(target_os = "linux")]
    pub(crate) fn open_verified_vault_file_for_media(
        &self,
        relative_path: &str,
    ) -> Result<OpenedStreamMedia, IpcError> {
        let handle = self
            .bridge
            .resolve_vault_file_handle(relative_path)
            .map_err(IpcError::from)?;
        let content_type = handle.content_type();
        if !is_allowed_stream_media_mime(content_type) {
            return Ok(OpenedStreamMedia::UnsupportedMime);
        }
        let (file, metadata) = handle.open_verified_file().map_err(IpcError::from)?;
        Ok(OpenedStreamMedia::Opened {
            content_type,
            file,
            metadata,
        })
    }

    /// Evaluates conditional `HEAD` headers for a host-brokered single-file system capability grant.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the grant token is invalid, revoked, unauthorized, or file I/O fails.
    pub(crate) fn head_system_file_grant_conditional(
        &self,
        token: &str,
        if_none_match: Option<&str>,
        if_range: &RawIfRangeHeader<'_>,
        range_header: Option<&str>,
    ) -> Result<ConditionalGrantResponse, IpcError> {
        #[cfg(target_os = "android")]
        {
            let _ = (token, if_none_match, if_range, range_header);
            system_fs::grants::android_unavailable_conditional()
        }
        #[cfg(not(target_os = "android"))]
        {
            let grant = self.resolve_verified_grant(token)?;
            let outcome = system_fs::grants::head_grant_conditional(
                &grant,
                if_none_match,
                if_range,
                range_header,
            );
            if matches!(outcome, Err(IpcError::SystemFsInvalidPath)) {
                let _ = self.system_fs.revoke_grant_token(token);
            }
            outcome
        }
    }

    /// Resolves `Settings -> File handling` routing for a validated desktop file path requested by
    /// an active plugin holding hash-pinned `system_fs:read`, delegating in-vault files to
    /// `openVaultFile` and minting a bounded read-only capability grant for plugin-handled
    /// out-of-vault files (including same-folder or caller-supplied sibling navigation metadata).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when `system_fs:read` is unapproved, the path is unsafe or symlinked,
    /// the target file does not exist, the vault epoch changed mid-flight, or the platform is Android.
    pub fn plugin_resolve_system_file_open(
        &self,
        plugin_id: &str,
        raw_path: &str,
        mime_type: Option<&str>,
        siblings: Option<&[String]>,
    ) -> Result<ResolvedSystemFileOpenDto, IpcError> {
        let validated_path = system_fs::grants::validate_open_system_path(raw_path)?;
        #[cfg(target_os = "android")]
        {
            let _ = (plugin_id, validated_path, mime_type, siblings);
            Err(IpcError::SystemFsUnavailable)
        }
        #[cfg(not(target_os = "android"))]
        {
            let expected_epoch = {
                let core = self.bridge.lock_core()?;
                if let Err(error) =
                    core.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)
                {
                    drop(core);
                    let ipc_error = IpcError::from(error);
                    self.log_system_fs_permission_denied(
                        plugin_id,
                        PluginPermission::SystemFsRead.as_str(),
                        &ipc_error,
                    );
                    return Err(ipc_error);
                }
                let epoch = core.get_runtime_status().vault_epoch;
                match core.inspect_system_path_in_vault(&validated_path) {
                    Ok(VaultContainmentCheck::VaultFile { relative_path }) => {
                        return Ok(ResolvedSystemFileOpenDto::VaultFile { relative_path });
                    }
                    Ok(VaultContainmentCheck::InternalOrExcluded) => {
                        return Ok(ResolvedSystemFileOpenDto::Unhandled);
                    }
                    Ok(VaultContainmentCheck::UnsafeVaultSymlink) => {
                        return Err(IpcError::SystemFsInvalidPath);
                    }
                    Ok(VaultContainmentCheck::OutsideVault) => epoch,
                    Err(CoreError::FileNotFound) => return Err(IpcError::SystemFsNotFound),
                    Err(error) => return Err(IpcError::from(error)),
                }
            };

            let meta = system_fs::grants::open_and_sample_system_file(&validated_path)?;
            let (dispatch, allowed_extensions) = {
                let core = self.bridge.lock_core()?;
                if core.get_runtime_status().vault_epoch != expected_epoch {
                    return Err(IpcError::Core(CoreError::StaleVaultEpoch));
                }
                core.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
                match core.inspect_system_path_in_vault(&meta.canonical_path) {
                    Ok(VaultContainmentCheck::VaultFile { relative_path }) => {
                        return Ok(ResolvedSystemFileOpenDto::VaultFile { relative_path });
                    }
                    Ok(VaultContainmentCheck::InternalOrExcluded) => {
                        return Ok(ResolvedSystemFileOpenDto::Unhandled);
                    }
                    Ok(VaultContainmentCheck::UnsafeVaultSymlink) => {
                        return Err(IpcError::SystemFsInvalidPath);
                    }
                    Ok(VaultContainmentCheck::OutsideVault) => {}
                    Err(CoreError::FileNotFound) => return Err(IpcError::SystemFsNotFound),
                    Err(error) => return Err(IpcError::from(error)),
                }
                let classified = core.classify_system_file(
                    &meta.file_name,
                    mime_type,
                    &meta.sample,
                    meta.size_bytes,
                );
                let matching_extensions = match &classified {
                    SystemFileDispatch::PluginHandled {
                        handler,
                        plugin_id: target_plugin_id,
                    } => handler
                        .window_slot
                        .as_deref()
                        .map(str::trim)
                        .filter(|slot_id| !slot_id.is_empty())
                        .map_or_default(|slot_id| {
                            collect_matching_handler_extensions(&core, target_plugin_id, slot_id)
                        }),
                    SystemFileDispatch::ExternalOpen | SystemFileDispatch::Unhandled => {
                        BTreeSet::new()
                    }
                };
                (classified, matching_extensions)
            };

            let content_type = stratomicon_library::mime_type_for_path(&meta.file_name);
            match dispatch {
                SystemFileDispatch::ExternalOpen => Ok(ResolvedSystemFileOpenDto::ExternalOpen {
                    absolute_path: meta.display_path,
                    file_name: meta.file_name,
                    mime_type: content_type.to_owned(),
                }),
                SystemFileDispatch::PluginHandled {
                    handler,
                    plugin_id: target_plugin_id,
                } => {
                    let Some(window_slot) = handler
                        .window_slot
                        .filter(|slot_id| !slot_id.trim().is_empty())
                    else {
                        return Ok(ResolvedSystemFileOpenDto::Unhandled);
                    };
                    let explicit_siblings = system_fs::grants::normalize_explicit_siblings(
                        siblings,
                        &validated_path,
                        &meta.canonical_path,
                        &allowed_extensions,
                    );
                    let (sibling_index, sibling_count) =
                        system_fs::grants::resolve_open_sibling_position(
                            &validated_path,
                            &meta.canonical_path,
                            &meta.file_name,
                            explicit_siblings.as_deref(),
                            &allowed_extensions,
                        );
                    let grant_token =
                        self.system_fs
                            .mint_grant(system_fs::grants::SystemFileGrant {
                                caller_plugin_id: plugin_id.to_owned(),
                                canonical_path: meta.canonical_path,
                                content_type,
                                #[cfg(unix)]
                                device: meta.device,
                                explicit_siblings,
                                file_name: meta.file_name.clone(),
                                #[cfg(unix)]
                                inode: meta.inode,
                                target_plugin_id: target_plugin_id.clone(),
                                vault_epoch: expected_epoch,
                                window_slot: window_slot.clone(),
                            })?;
                    if let Err(error) = self.verify_system_file_grant_postcondition(
                        plugin_id,
                        &target_plugin_id,
                        expected_epoch,
                    ) {
                        let _ = self.system_fs.revoke_grant_token(&grant_token);
                        return Err(error);
                    }
                    Ok(ResolvedSystemFileOpenDto::PluginHandled {
                        display_path: meta.display_path,
                        file_name: meta.file_name,
                        grant_token,
                        mime_type: content_type.to_owned(),
                        plugin_id: target_plugin_id,
                        sibling_count,
                        sibling_index,
                        size_bytes: meta.size_bytes,
                        window_slot,
                    })
                }
                SystemFileDispatch::Unhandled => Ok(ResolvedSystemFileOpenDto::Unhandled),
            }
        }
    }

    /// Probes container, video/audio codec, and image header metadata for one live host-brokered
    /// single-file capability grant in bounded `O(1)` memory.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the grant token is invalid, revoked, unauthorized, or unreadable.
    pub fn probe_system_file_grant_media(
        &self,
        token: &str,
    ) -> Result<MediaProbeReportDto, IpcError> {
        #[cfg(target_os = "android")]
        {
            let _ = token;
            Err(IpcError::SystemFsUnavailable)
        }
        #[cfg(not(target_os = "android"))]
        {
            let trace_span =
                stratomicon_core::PerfTraceSpan::start_if(self.bridge.is_trace_enabled());
            let grant = self.resolve_verified_grant(token)?;
            let outcome = system_fs::grants::probe_grant_media(&grant);
            match &outcome {
                Ok(report) => {
                    trace_span.finish_with(|_, duration_ms| {
                        let _ = self.bridge.log_event_lazy(
                            LogLevel::Trace,
                            LogSubsystem::Core,
                            "media.probe",
                            None,
                            |fields| {
                                fields.insert(
                                    "audio_tracks".to_owned(),
                                    report.audio_tracks.len().to_string(),
                                );
                                fields.insert("container".to_owned(), report.container.clone());
                                fields.insert("duration_ms".to_owned(), duration_ms);
                                fields.insert("extension".to_owned(), report.extension.clone());
                                fields.insert(
                                    "issue_count".to_owned(),
                                    report.issues.len().to_string(),
                                );
                                fields
                                    .insert("media_kind".to_owned(), report.media_kind.to_owned());
                                fields.insert("source_kind".to_owned(), "system".to_owned());
                                fields.insert(
                                    "video_tracks".to_owned(),
                                    report.video_tracks.len().to_string(),
                                );
                            },
                        );
                    });
                    let has_security_or_integrity_issue = report.extension_mismatch
                        || report.issues.iter().any(|code| {
                            stratomicon_library::is_security_or_integrity_probe_issue(code)
                        });
                    if has_security_or_integrity_issue {
                        let _ = self.bridge.log_event_lazy(
                            LogLevel::Warn,
                            LogSubsystem::Core,
                            "media.probe_issue",
                            Some(
                                "System media header probe detected container mismatch or integrity issue.",
                            ),
                            |fields| {
                                fields.insert("container".to_owned(), report.container.clone());
                                fields.insert("extension".to_owned(), report.extension.clone());
                                fields.insert(
                                    "extension_mismatch".to_owned(),
                                    report.extension_mismatch.to_string(),
                                );
                                fields.insert("issues".to_owned(), report.issues.join(","));
                                fields.insert("source_kind".to_owned(), "system".to_owned());
                            },
                        );
                    }
                }
                Err(error) => {
                    let _ = self.bridge.log_event_lazy(
                        LogLevel::Warn,
                        LogSubsystem::Core,
                        "media.probe_failed",
                        Some("System media header probe failed."),
                        |fields| {
                            fields.insert("error_code".to_owned(), error.code().to_owned());
                            fields.insert("source_kind".to_owned(), "system".to_owned());
                        },
                    );
                }
            }
            if matches!(outcome, Err(IpcError::SystemFsInvalidPath)) {
                let _ = self.system_fs.revoke_grant_token(token);
            }
            outcome
        }
    }

    /// Reads a bounded base64 payload from one live host-brokered single-file capability grant.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the grant token is invalid, revoked, unauthorized, oversized, or unreadable.
    pub fn read_system_file_grant_base64(
        &self,
        token: &str,
    ) -> Result<SystemFileBinaryDto, IpcError> {
        #[cfg(target_os = "android")]
        {
            let _ = token;
            Err(IpcError::SystemFsUnavailable)
        }
        #[cfg(not(target_os = "android"))]
        {
            let grant = self.resolve_verified_grant(token)?;
            let outcome = system_fs::grants::read_grant_base64(&grant);
            if matches!(outcome, Err(IpcError::SystemFsInvalidPath)) {
                let _ = self.system_fs.revoke_grant_token(token);
            }
            outcome
        }
    }

    /// Reads at most one adjacent regular `<stem>.srt` subtitle file (`<= 2 MiB`) for a live
    /// host-brokered desktop video capability grant.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the grant token is invalid, revoked, unauthorized, oversized, or unreadable.
    pub fn read_system_file_grant_companion_subtitle(
        &self,
        token: &str,
    ) -> Result<Option<SystemFileBinaryDto>, IpcError> {
        #[cfg(target_os = "android")]
        {
            let _ = token;
            Err(IpcError::SystemFsUnavailable)
        }
        #[cfg(not(target_os = "android"))]
        {
            let grant = self.resolve_verified_grant(token)?;
            let outcome = system_fs::grants::read_grant_companion_subtitle(&grant);
            if matches!(outcome, Err(IpcError::SystemFsInvalidPath)) {
                let _ = self.system_fs.revoke_grant_token(token);
            }
            outcome
        }
    }

    /// Reads conditional `GET` bytes for a host-brokered single-file system capability grant.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the grant token is invalid, revoked, unauthorized, oversized, or unreadable.
    pub(crate) fn read_system_file_grant_conditional(
        &self,
        token: &str,
        if_none_match: Option<&str>,
        if_range: &RawIfRangeHeader<'_>,
        range_header: Option<&str>,
    ) -> Result<ConditionalGrantResponse, IpcError> {
        #[cfg(target_os = "android")]
        {
            let _ = (token, if_none_match, if_range, range_header);
            system_fs::grants::android_unavailable_conditional()
        }
        #[cfg(not(target_os = "android"))]
        {
            let grant = self.resolve_verified_grant(token)?;
            let outcome = system_fs::grants::read_grant_conditional(
                &grant,
                if_none_match,
                if_range,
                range_header,
            );
            if matches!(outcome, Err(IpcError::SystemFsInvalidPath)) {
                let _ = self.system_fs.revoke_grant_token(token);
            }
            outcome
        }
    }

    /// Revokes one host-brokered single-file capability grant token.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the token syntax is invalid, the platform is Android, or locks fail.
    pub fn revoke_system_file_grant(&self, token: &str) -> Result<bool, IpcError> {
        self.system_fs.revoke_grant_token(token)
    }

    /// Resolves a desktop system file thumbnail into base64 PNG (or bounded animated) bytes for
    /// sandboxed iframe RPC (`system_fs:read`, desktop-only).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when permission is denied, path is unsafe/excluded, or generation fails.
    pub fn plugin_get_system_thumbnail(
        &self,
        plugin_id: &str,
        raw_path: &str,
        bucket_name: &str,
        preserve_animation: bool,
    ) -> Result<ThumbnailResolutionDto, IpcError> {
        thumbnails_system::plugin_get_system_thumbnail(
            &self.bridge,
            plugin_id,
            raw_path,
            bucket_name,
            preserve_animation,
        )
    }

    /// Builds a pure-data Tier B structured preview for a validated desktop file or directory
    /// (`system_fs:read`, desktop-only).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when permission is denied, path is unsafe/excluded, or reading fails.
    pub fn plugin_inspect_system_file_preview(
        &self,
        plugin_id: &str,
        raw_path: &str,
    ) -> Result<FilePreviewDto, IpcError> {
        thumbnails_system::plugin_inspect_system_file_preview(&self.bridge, plugin_id, raw_path)
    }

    /// Generates/caches a desktop system file thumbnail and mints a bounded capability token for
    /// `stratomicon-plugin://thumb/system/<token>` (`system_fs:read`, desktop-only).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when permission is denied, path is unsafe/excluded, or generation fails.
    pub fn plugin_resolve_system_thumbnail_token(
        &self,
        plugin_id: &str,
        raw_path: &str,
        bucket_name: &str,
        preserve_animation: bool,
    ) -> Result<ResolvedSystemThumbnailTokenDto, IpcError> {
        thumbnails_system::plugin_resolve_system_thumbnail_token(
            &self.bridge,
            &self.thumbnail_grants,
            plugin_id,
            raw_path,
            bucket_name,
            preserve_animation,
        )
    }

    /// Reads conditional bytes or bodyless `HEAD` metadata for `stratomicon-plugin://thumb/system/<token>`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the token is invalid, revoked, unauthorized, or generation fails.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn read_system_thumbnail_grant_conditional(
        &self,
        token: &str,
        if_none_match: Option<&str>,
        is_head: bool,
    ) -> Result<SystemThumbnailProtocolResponse, IpcError> {
        thumbnails_system::read_system_thumbnail_grant_conditional(
            &self.bridge,
            &self.thumbnail_grants,
            token,
            if_none_match,
            is_head,
        )
    }

    /// Cancels an active desktop System-FS job owned by `plugin_id`, requiring any active
    /// `system_fs:*` permission (`system_fs:read`, `system_fs:write`, or `system_fs:trash`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing, the platform is Android,
    /// or the job ID is invalid.
    pub fn plugin_system_fs_cancel_job(
        &self,
        plugin_id: &str,
        job_id: &str,
    ) -> Result<bool, IpcError> {
        self.require_any_system_fs_permission(plugin_id)?;
        self.system_fs.cancel_job(plugin_id, job_id)
    }

    /// Returns desktop System-FS capability flags for `plugin_id` without throwing on unapproved permissions.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal core state lock is poisoned.
    pub fn plugin_system_fs_capabilities(
        &self,
        plugin_id: &str,
    ) -> Result<SystemFsCapabilitiesDto, IpcError> {
        let core = self.bridge.lock_core()?;
        let approved: BTreeSet<PluginPermission> = core
            .approved_host_permissions_for_active(plugin_id)
            .unwrap_or_default()
            .into_iter()
            .collect();
        Ok(system_fs::get_capabilities(&approved))
    }

    /// Stops a desktop storage device watcher owned by `plugin_id` (`system_devices:read`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing or `watch_id` is invalid.
    pub fn plugin_system_fs_unwatch_devices(
        &self,
        plugin_id: &str,
        watch_id: &str,
    ) -> Result<bool, IpcError> {
        self.require_system_fs_host_permission(plugin_id, PluginPermission::SystemDevicesRead)?;
        self.system_fs.unwatch_devices(plugin_id, watch_id)
    }

    /// Stops a desktop OS directory watcher owned by `plugin_id` (`system_fs:read`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing or `watch_id` is invalid.
    pub fn plugin_system_fs_unwatch_directory(
        &self,
        plugin_id: &str,
        watch_id: &str,
    ) -> Result<bool, IpcError> {
        self.require_system_fs_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        self.system_fs.unwatch_directory(plugin_id, watch_id)
    }

    /// Enforces `permission` for a `system_fs` / `os:launch` call and records a sanitized `Warn`
    /// `system_fs.permission_denied` diagnostic entry on denial.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin is missing, inactive, or lacks approved `permission`.
    pub(crate) fn require_system_fs_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), IpcError> {
        if let Err(error) = self
            .bridge
            .require_plugin_host_permission(plugin_id, permission)
        {
            let ipc_error = IpcError::from(error);
            self.log_system_fs_permission_denied(plugin_id, permission.as_str(), &ipc_error);
            return Err(ipc_error);
        }
        Ok(())
    }

    /// Starts a desktop storage/removable device hotplug watcher owned by `plugin_id` (`system_devices:read`).
    ///
    /// Re-verifies plugin permission and open-vault state after inserting the watcher so a
    /// concurrent permission revocation or vault close during monitor setup cannot leak a handle.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing, no vault is open, or watching fails.
    pub fn plugin_system_fs_watch_devices(&self, plugin_id: &str) -> Result<String, IpcError> {
        let expected_epoch =
            self.verify_host_watch_precondition(plugin_id, PluginPermission::SystemDevicesRead)?;
        let watch_id = self
            .system_fs
            .watch_devices(plugin_id, self.bridge.shared_core())?;
        if let Err(error) = self.verify_host_watch_postcondition(
            plugin_id,
            PluginPermission::SystemDevicesRead,
            expected_epoch,
        ) {
            let _ = self.system_fs.unwatch_devices(plugin_id, &watch_id);
            return Err(error);
        }
        Ok(watch_id)
    }

    /// Starts a non-recursive desktop OS directory watcher owned by `plugin_id` (`system_fs:read`).
    ///
    /// Re-verifies plugin permission and open-vault state after inserting the watcher so a
    /// concurrent permission revocation or vault close during OS watcher setup cannot leak a handle.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing, no vault is open, or watching fails.
    pub fn plugin_system_fs_watch_directory(
        &self,
        plugin_id: &str,
        raw_path: &str,
    ) -> Result<String, IpcError> {
        let expected_epoch =
            self.verify_host_watch_precondition(plugin_id, PluginPermission::SystemFsRead)?;
        let watch_id =
            self.system_fs
                .watch_directory(plugin_id, raw_path, self.bridge.shared_core())?;
        if let Err(error) = self.verify_host_watch_postcondition(
            plugin_id,
            PluginPermission::SystemFsRead,
            expected_epoch,
        ) {
            let _ = self.system_fs.unwatch_directory(plugin_id, &watch_id);
            return Err(error);
        }
        Ok(watch_id)
    }

    /// Atomically rescans active vault `.stratomicon/plugins` (when open and allowed) and
    /// configured desktop `--dev-plugin` directories, reconciling any revoked `system_fs` handles.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when staging plugins fails or internal state locks are poisoned.
    pub fn reload_external_plugins(&self) -> Result<Vec<PluginDescriptorDto>, IpcError> {
        let descriptors = self.bridge.reload_external_plugins()?;
        self.reconcile_system_fs_for_descriptors(&descriptors);
        Ok(descriptors)
    }

    /// Enables or disables external plugin activation globally, stopping watchers and cancelling
    /// active `system_fs` jobs for deactivated or unauthorized plugins.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when state locking or settings persistence fails.
    pub fn set_allow_external_plugins(
        &self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptorDto>, IpcError> {
        let descriptors = self.bridge.set_allow_external_plugins(allowed)?;
        self.reconcile_system_fs_for_descriptors(&descriptors);
        Ok(descriptors)
    }

    /// Updates the lock-free cached desktop window frame mode (`"native"` vs `"custom"`).
    pub fn set_cached_window_frame_mode(&self, frame_mode: &str) {
        let is_native =
            cfg!(target_os = "android") || frame_mode.trim().eq_ignore_ascii_case("native");
        self.window_frame_native.store(is_native, Ordering::Release);
    }

    /// Enables or disables a registered plugin, stopping watchers, cancelling active jobs, and
    /// revoking capability grants across all deactivated descriptors (including transitive
    /// `DisabledByDependency` dependents).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin is missing, required, or persistence fails.
    pub fn set_plugin_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptorDto, IpcError> {
        let descriptor = self.bridge.set_plugin_enabled(plugin_id, enabled)?;
        if !descriptor.active {
            if let Ok(descriptors) = self.bridge.list_plugins() {
                self.reconcile_system_fs_for_descriptors(&descriptors);
            } else {
                self.system_fs.unwatch_all_for_plugin(&descriptor.id);
                self.system_fs
                    .unwatch_all_devices_for_plugin(&descriptor.id);
                self.system_fs.cancel_all_jobs_for_plugin(&descriptor.id);
                self.system_fs.revoke_grants_for_plugin(&descriptor.id);
                self.thumbnail_grants.revoke_for_caller(&descriptor.id);
            }
        }
        Ok(descriptor)
    }

    /// Grants or revokes hash-pinned desktop host permissions, stopping watchers and cancelling
    /// any active `system_fs` jobs whose required permissions were revoked.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin is missing, a permission token is invalid or undeclared,
    /// or state locking/persistence fails.
    pub fn set_plugin_host_permissions(
        &self,
        plugin_id: &str,
        permission_names: &[String],
    ) -> Result<PluginDescriptorDto, IpcError> {
        let descriptor = self
            .bridge
            .set_plugin_host_permissions(plugin_id, permission_names)?;
        if !descriptor
            .approved_host_permissions
            .contains(&PluginPermission::SystemFsRead.as_str())
        {
            self.system_fs.unwatch_all_for_plugin(&descriptor.id);
            self.system_fs.revoke_grants_for_caller(&descriptor.id);
            self.thumbnail_grants.revoke_for_caller(&descriptor.id);
        }
        if !descriptor
            .approved_host_permissions
            .contains(&PluginPermission::SystemDevicesRead.as_str())
        {
            self.system_fs
                .unwatch_all_devices_for_plugin(&descriptor.id);
        }
        self.system_fs.cancel_unauthorized_jobs_for_plugin(
            &descriptor.id,
            descriptor.active,
            &descriptor.approved_host_permissions,
        );
        Ok(descriptor)
    }

    /// Starts the embedded HTTP/MCP server on desktop targets using `server.bind_address` from settings.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android,
    /// [`IpcError::InvalidServerBindAddress`] for invalid addresses, or
    /// [`IpcError::ServerStartFailed`] when socket binding fails.
    pub fn start_server(&self) -> Result<ServerStatusDto, IpcError> {
        let bind_address = {
            let core = self.bridge.lock_core()?;
            core.settings_document()
                .get_global_str("server", "bind_address")
                .map_or_else(
                    || DEFAULT_SETTINGS_SERVER_BIND_ADDRESS.to_owned(),
                    str::to_owned,
                )
        };
        let listen_address = match self
            .lock_server()?
            .start_with_bridge(&self.bridge, &bind_address)
        {
            Ok(address) => {
                let _ = self.bridge.log_event_lazy(
                    LogLevel::Info,
                    LogSubsystem::Transport,
                    "server.started",
                    None,
                    |fields| {
                        fields.insert("listen".to_owned(), address.to_string());
                        fields.insert("mode".to_owned(), "embedded".to_owned());
                    },
                );
                address
            }
            Err(error) => {
                let _ = self.bridge.log_event_lazy(
                    LogLevel::Warn,
                    LogSubsystem::Transport,
                    "server.started",
                    None,
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                        fields.insert("mode".to_owned(), "embedded".to_owned());
                        fields.insert("outcome".to_owned(), "failed".to_owned());
                    },
                );
                return Err(error);
            }
        };
        Ok(self.bridge.build_server_status_from_core(
            Some(listen_address),
            "embedded",
            EmbeddedServerManager::is_desktop_supported(),
        )?)
    }

    /// Steps backward (`-1`) or forward (`1`) from a live system-file capability grant to the
    /// next valid regular non-symlink sibling routed to the exact same viewer plugin and slot,
    /// minting a fresh capability grant or returning `Unhandled` at folder boundaries.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when `offset` is not `-1`/`1`, the grant is invalid or revoked,
    /// `system_fs:read` or target viewer authorization changed, `vault_epoch` changed, or Android.
    pub fn step_system_file_grant_sibling(
        &self,
        token: &str,
        offset: i32,
    ) -> Result<ResolvedSystemFileOpenDto, IpcError> {
        if offset != -1 && offset != 1 {
            return Err(IpcError::SystemFsInvalidPath);
        }
        #[cfg(target_os = "android")]
        {
            let _ = token;
            Err(IpcError::SystemFsUnavailable)
        }
        #[cfg(not(target_os = "android"))]
        {
            let grant = self.system_fs.lookup_grant(token)?;
            let allowed_extensions = {
                let core = self.bridge.lock_core()?;
                let verification = if core.get_runtime_status().vault_epoch != grant.vault_epoch {
                    Err(IpcError::Core(CoreError::StaleVaultEpoch))
                } else if let Err(error) = core.require_plugin_host_permission(
                    &grant.caller_plugin_id,
                    PluginPermission::SystemFsRead,
                ) {
                    Err(IpcError::from(error))
                } else if !core.is_plugin_active(&grant.target_plugin_id) {
                    Err(IpcError::Core(CoreError::Plugin(
                        stratomicon_core::PluginError::PluginDisabled,
                    )))
                } else {
                    Ok(())
                };
                if let Err(error) = verification {
                    drop(core);
                    let _ = self.system_fs.revoke_grant_token(token);
                    return Err(error);
                }
                collect_matching_handler_extensions(
                    &core,
                    &grant.target_plugin_id,
                    &grant.window_slot,
                )
            };

            let step_plan =
                system_fs::grants::build_sibling_step_plan(&grant, &allowed_extensions, offset);
            let mut skipped_count = 0_usize;

            for (candidate_index, candidate_path) in step_plan
                .candidates
                .into_iter()
                .take(system_fs::grants::MAX_SIBLING_STEP_PROBES)
            {
                let Ok(meta) = system_fs::grants::open_and_sample_system_file(&candidate_path)
                else {
                    skipped_count = skipped_count.saturating_add(1);
                    continue;
                };
                let matches_target = {
                    let core = self.bridge.lock_core()?;
                    if core.get_runtime_status().vault_epoch != grant.vault_epoch {
                        return Err(IpcError::Core(CoreError::StaleVaultEpoch));
                    }
                    core.require_plugin_host_permission(
                        &grant.caller_plugin_id,
                        PluginPermission::SystemFsRead,
                    )?;
                    if !core.is_plugin_active(&grant.target_plugin_id) {
                        return Err(IpcError::Core(CoreError::Plugin(
                            stratomicon_core::PluginError::PluginDisabled,
                        )));
                    }
                    matches!(
                        core.inspect_system_path_in_vault(&meta.canonical_path),
                        Ok(VaultContainmentCheck::OutsideVault)
                    ) && matches!(
                        core.classify_system_file(
                            &meta.file_name,
                            None,
                            &meta.sample,
                            meta.size_bytes,
                        ),
                        SystemFileDispatch::PluginHandled {
                            ref handler,
                            ref plugin_id,
                        } if plugin_id == &grant.target_plugin_id
                            && handler.window_slot.as_deref() == Some(grant.window_slot.as_str())
                    )
                };
                if !matches_target {
                    skipped_count = skipped_count.saturating_add(1);
                    continue;
                }

                let content_type = stratomicon_library::mime_type_for_path(&meta.file_name);
                let next_token = self
                    .system_fs
                    .mint_grant(system_fs::grants::SystemFileGrant {
                        caller_plugin_id: grant.caller_plugin_id.clone(),
                        canonical_path: meta.canonical_path,
                        content_type,
                        #[cfg(unix)]
                        device: meta.device,
                        explicit_siblings: grant.explicit_siblings.clone(),
                        file_name: meta.file_name.clone(),
                        #[cfg(unix)]
                        inode: meta.inode,
                        target_plugin_id: grant.target_plugin_id.clone(),
                        vault_epoch: grant.vault_epoch,
                        window_slot: grant.window_slot.clone(),
                    })?;
                if let Err(error) = self.verify_system_file_grant_postcondition(
                    &grant.caller_plugin_id,
                    &grant.target_plugin_id,
                    grant.vault_epoch,
                ) {
                    let _ = self.system_fs.revoke_grant_token(&next_token);
                    return Err(error);
                }

                let (sibling_index, sibling_count) = if step_plan.is_explicit {
                    (candidate_index, step_plan.total_count.max(1))
                } else {
                    let adjusted_count = step_plan.total_count.saturating_sub(skipped_count).max(1);
                    let adjusted_index = if offset > 0 {
                        candidate_index
                            .saturating_sub(skipped_count)
                            .min(adjusted_count.saturating_sub(1))
                    } else {
                        candidate_index.min(adjusted_count.saturating_sub(1))
                    };
                    (adjusted_index, adjusted_count)
                };

                return Ok(ResolvedSystemFileOpenDto::PluginHandled {
                    display_path: meta.display_path,
                    file_name: meta.file_name,
                    grant_token: next_token,
                    mime_type: content_type.to_owned(),
                    plugin_id: grant.target_plugin_id,
                    sibling_count,
                    sibling_index,
                    size_bytes: meta.size_bytes,
                    window_slot: grant.window_slot,
                });
            }

            Ok(ResolvedSystemFileOpenDto::Unhandled)
        }
    }

    /// Stops the embedded HTTP/MCP server cleanly on desktop targets.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android or [`IpcError::StateUnavailable`] on lock failure.
    pub fn stop_server(&self) -> Result<ServerStatusDto, IpcError> {
        let (was_running, stop_result) = {
            let mut server = self.lock_server()?;
            let running = server.listen_address().is_some();
            (running, server.stop())
        };
        if let Err(error) = stop_result {
            let _ = self.bridge.log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Transport,
                "server.stopped",
                None,
                |fields| {
                    fields.insert("error_code".to_owned(), error.code().to_owned());
                    fields.insert("mode".to_owned(), "embedded".to_owned());
                    fields.insert("outcome".to_owned(), "failed".to_owned());
                },
            );
            return Err(error);
        }
        let _ = self.bridge.log_event_lazy(
            LogLevel::Info,
            LogSubsystem::Transport,
            "server.stopped",
            None,
            |fields| {
                fields.insert("mode".to_owned(), "embedded".to_owned());
                fields.insert("was_running".to_owned(), was_running.to_string());
            },
        );
        self.get_server_status()
    }

    /// Registers the desktop off-lock callback receiving tracked System-FS job progress events.
    pub fn set_system_fs_job_progress_emitter(&self, emitter: JobProgressEmitter) {
        self.system_fs.set_job_progress_emitter(emitter);
    }

    /// Returns a cloned handle to the off-lock desktop System-FS job and watcher runtime.
    #[cfg(test)]
    #[must_use]
    pub fn system_fs_runtime(&self) -> Arc<SystemFsRuntime> {
        Arc::clone(&self.system_fs)
    }

    /// Atomically claims the one-shot close-flush handshake so repeated close signals never spawn duplicate timers.
    #[must_use]
    pub fn try_begin_window_close_flush(&self) -> bool {
        !self.window_close_flush_started.swap(true, Ordering::SeqCst)
    }

    /// Verifies `permission`, registers a permission-pinned cancelable job lease, and re-verifies
    /// `permission` plus `vault_epoch` after registration so concurrent revocations or vault
    /// transitions cannot leak an uncancelled job.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when permission approval is missing, the vault epoch changed during
    /// registration, or job registration fails.
    pub(crate) fn register_verified_system_fs_job(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
        operation: SystemFsJobOperation,
        requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        let expected_epoch = self.verify_system_fs_job_precondition(plugin_id, permission)?;
        let lease = self.system_fs.register_job_with_permission(
            plugin_id,
            permission,
            operation,
            requested_id,
        )?;
        if let Err(error) =
            self.verify_system_fs_job_postcondition(plugin_id, permission, expected_epoch)
        {
            drop(lease);
            return Err(error);
        }
        Ok(lease)
    }

    /// Returns the number of live desktop system thumbnail capability grants (tests).
    #[cfg(all(test, not(target_os = "android")))]
    #[must_use]
    pub fn active_thumbnail_grant_count(&self) -> usize {
        self.thumbnail_grants.len()
    }

    /// Returns true when the desktop live vault watcher currently holds an OS watch handle (tests).
    #[cfg(all(test, not(target_os = "android")))]
    #[must_use]
    pub fn is_vault_watcher_active(&self) -> bool {
        self.vault_watcher.is_watching()
    }

    /// Notifies the desktop live vault watcher that the main window regained OS focus.
    #[cfg(not(target_os = "android"))]
    pub fn notify_vault_watcher_window_focused(&self) {
        self.vault_watcher.notify_window_focused();
    }

    /// Pushes sanitized active playback metadata to the native OS media session provider.
    pub fn update_media_session(
        &self,
        app_handle: tauri::AppHandle,
        dto: &OsMediaSessionUpdateDto,
    ) {
        self.media_session.update(app_handle, &self.bridge, dto);
    }

    /// Tears down the embedded server, ephemeral temp cache session directory, active `system_fs`
    /// jobs and directory watches, capability grants, live vault watcher, dev plugin watcher, core
    /// event subscriptions, event bridge thread, and thumbnail workers cleanly on process exit.
    pub fn shutdown_for_exit(&self) {
        let server_was_running = self
            .server
            .lock()
            .is_ok_and(|server| server.listen_address().is_some());
        let _ = self.bridge.log_event_lazy(
            LogLevel::Info,
            LogSubsystem::Core,
            "app.shutdown",
            None,
            |fields| {
                fields.insert("server_running".to_owned(), server_was_running.to_string());
            },
        );
        if let Ok(mut server) = self.server.lock() {
            let _ = server.stop();
        }
        self.media_session.shutdown();
        self.bridge.cleanup_temp_cache_session();
        #[cfg(target_os = "linux")]
        if let Some(mut media_server) = self
            .linux_media_stream
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
        {
            media_server.shutdown();
        }
        self.system_fs.cancel_all_jobs();
        self.system_fs.unwatch_all();
        self.system_fs.revoke_all_grants();
        self.thumbnail_grants.revoke_all();
        #[cfg(not(target_os = "android"))]
        if let Some(mut watcher) = self
            .dev_plugin_watcher
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
        {
            watcher.shutdown();
        }
        #[cfg(not(target_os = "android"))]
        self.vault_watcher.shutdown();
        let system_fs_subscription = self
            .system_fs_subscription_id
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some(subscription_id) = system_fs_subscription {
            if let Ok(mut core) = self.bridge.lock_core() {
                let _ = core.unsubscribe_events(subscription_id);
            }
        }
        let bridge_handle = self
            .event_bridge
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some(handle) = bridge_handle {
            self.teardown_core_event_bridge_handle(handle);
        }
        self.bridge.wipe_credential_cache();
        self.bridge.shutdown_thumbnail_workers();
    }

    /// Registers the active `"stratomicon-event-bridge"` subscription and worker thread handle,
    /// cleanly tearing down any previously attached bridge first.
    pub(crate) fn attach_core_event_bridge(
        &self,
        subscription_id: EventSubscriptionId,
        worker_handle: JoinHandle<()>,
    ) {
        let replacement = CoreEventBridgeHandle {
            subscription_id,
            worker_handle: Some(worker_handle),
        };
        let previous = self
            .event_bridge
            .lock()
            .ok()
            .and_then(|mut slot| slot.replace(replacement));
        if let Some(old_handle) = previous {
            self.teardown_core_event_bridge_handle(old_handle);
        }
    }

    /// Unsubscribes the core event bridge callback (closing its queue sender) and joins its thread
    /// strictly after releasing `Mutex<CoreApi>`.
    fn teardown_core_event_bridge_handle(&self, mut handle: CoreEventBridgeHandle) {
        if let Ok(mut core) = self.bridge.lock_core() {
            let _ = core.unsubscribe_events(handle.subscription_id);
        }
        if let Some(join_handle) = handle.worker_handle.take() {
            if join_handle.thread().id() != thread::current().id() {
                let _ = join_handle.join();
            }
        }
    }

    /// Starts (or replaces) the desktop live `--dev-plugin` filesystem watcher for `dirs`.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn start_dev_plugin_watcher(&self, dirs: &[PathBuf]) {
        let next = if dirs.is_empty() {
            None
        } else {
            DevPluginWatcher::start(self.bridge.clone(), dirs)
        };
        let previous = self
            .dev_plugin_watcher
            .lock()
            .ok()
            .and_then(|mut slot| std::mem::replace(&mut *slot, next));
        if let Some(mut old_watcher) = previous {
            old_watcher.shutdown();
        }
    }

    /// Reconciles active `system_fs` watches, device watches, jobs, single-file grants, and
    /// thumbnail grants against an updated full plugin descriptor snapshot.
    fn reconcile_system_fs_for_descriptors(&self, descriptors: &[PluginDescriptorDto]) {
        let revoked_fs_plugin_ids: Vec<String> = descriptors
            .iter()
            .filter(|descriptor| {
                !descriptor.active
                    || !descriptor
                        .approved_host_permissions
                        .contains(&PluginPermission::SystemFsRead.as_str())
            })
            .map(|descriptor| descriptor.id.clone())
            .collect();
        let revoked_device_plugin_ids: Vec<String> = descriptors
            .iter()
            .filter(|descriptor| {
                !descriptor.active
                    || !descriptor
                        .approved_host_permissions
                        .contains(&PluginPermission::SystemDevicesRead.as_str())
            })
            .map(|descriptor| descriptor.id.clone())
            .collect();
        self.system_fs
            .unwatch_all_for_plugins(&revoked_fs_plugin_ids);
        self.system_fs
            .unwatch_all_devices_for_plugins(&revoked_device_plugin_ids);
        self.system_fs.cancel_jobs_for_descriptors(descriptors);
        self.system_fs.revoke_grants_for_descriptors(descriptors);
        self.thumbnail_grants.revoke_for_descriptors(descriptors);
    }

    /// Returns a cloned handle to the desktop window geometry and startup state tracker.
    #[cfg(any(test, not(target_os = "android")))]
    #[must_use]
    pub(crate) fn window_state(&self) -> Arc<WindowStateTracker> {
        Arc::clone(&self.window_state)
    }

    /// Records a sanitized `Warn` diagnostic entry when a `system_fs` host permission is denied.
    fn log_system_fs_permission_denied(&self, plugin_id: &str, permission: &str, error: &IpcError) {
        let _ = self.bridge.log_event_lazy(
            LogLevel::Warn,
            LogSubsystem::Plugin,
            "system_fs.permission_denied",
            None,
            |fields| {
                fields.insert("error_code".to_owned(), error.code().to_owned());
                fields.insert("permission".to_owned(), permission.to_owned());
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
            },
        );
    }

    /// Locks the embedded desktop server controller, mapping mutex poisoning to [`IpcError::StateUnavailable`].
    fn lock_server(&self) -> Result<MutexGuard<'_, EmbeddedServerManager>, IpcError> {
        self.server.lock().map_err(|_| IpcError::StateUnavailable)
    }

    /// Resolves a grant token and synchronously verifies that its `vault_epoch`, caller
    /// `system_fs:read` approval, and target viewer plugin remain active, revoking stale grants.
    #[cfg(not(target_os = "android"))]
    fn resolve_verified_grant(
        &self,
        token: &str,
    ) -> Result<system_fs::grants::SystemFileGrant, IpcError> {
        let grant = self.system_fs.lookup_grant(token)?;
        let verification = self.verify_system_file_grant_postcondition(
            &grant.caller_plugin_id,
            &grant.target_plugin_id,
            grant.vault_epoch,
        );
        if let Err(error) = verification {
            let _ = self.system_fs.revoke_grant_token(token);
            return Err(error);
        }
        Ok(grant)
    }

    /// Re-verifies `vault_epoch`, caller `system_fs:read` approval, and target viewer active status.
    #[cfg(not(target_os = "android"))]
    fn verify_system_file_grant_postcondition(
        &self,
        caller_plugin_id: &str,
        target_plugin_id: &str,
        expected_epoch: u64,
    ) -> Result<(), IpcError> {
        let core = self.bridge.lock_core()?;
        if core.get_runtime_status().vault_epoch != expected_epoch {
            return Err(IpcError::Core(CoreError::StaleVaultEpoch));
        }
        core.require_plugin_host_permission(caller_plugin_id, PluginPermission::SystemFsRead)?;
        if !core.is_plugin_active(target_plugin_id) {
            return Err(IpcError::Core(CoreError::Plugin(
                stratomicon_core::PluginError::PluginDisabled,
            )));
        }
        Ok(())
    }

    /// Verifies that `plugin_id` is active and holds at least one approved `system_fs:*` permission.
    fn require_any_system_fs_permission(&self, plugin_id: &str) -> Result<(), IpcError> {
        let result = {
            let core = self.bridge.lock_core()?;
            let mut best_error = match core
                .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)
            {
                Ok(()) => return Ok(()),
                Err(error) => error,
            };
            for permission in [
                PluginPermission::SystemFsWrite,
                PluginPermission::SystemFsTrash,
            ] {
                match core.require_plugin_host_permission(plugin_id, permission) {
                    Ok(()) => return Ok(()),
                    Err(error) if error.code() == "host_permission_approval_required" => {
                        best_error = error;
                    }
                    Err(_) => {}
                }
            }
            IpcError::from(best_error)
        };
        self.log_system_fs_permission_denied(plugin_id, "system_fs:*", &result);
        Err(result)
    }

    /// Re-verifies `vault_epoch` and `permission` approval after registering a System-FS job lease.
    fn verify_system_fs_job_postcondition(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
        expected_epoch: u64,
    ) -> Result<(), IpcError> {
        let core = self.bridge.lock_core()?;
        if core.get_runtime_status().vault_epoch != expected_epoch {
            return Err(IpcError::Core(CoreError::StaleVaultEpoch));
        }
        core.require_plugin_host_permission(plugin_id, permission)?;
        Ok(())
    }

    /// Verifies `permission` approval and captures `vault_epoch` before registering a System-FS job.
    fn verify_system_fs_job_precondition(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<u64, IpcError> {
        let core = self.bridge.lock_core()?;
        if let Err(error) = core.require_plugin_host_permission(plugin_id, permission) {
            drop(core);
            let ipc_error = IpcError::from(error);
            self.log_system_fs_permission_denied(plugin_id, permission.as_str(), &ipc_error);
            return Err(ipc_error);
        }
        Ok(core.get_runtime_status().vault_epoch)
    }

    /// Re-verifies open-vault epoch and `permission` approval after inserting an OS watcher.
    fn verify_host_watch_postcondition(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
        expected_epoch: u64,
    ) -> Result<(), IpcError> {
        let core = self.bridge.lock_core()?;
        let status = core.get_runtime_status();
        if status.vault_state != CoreVaultPhase::Open {
            return Err(IpcError::Core(CoreError::VaultNotOpen));
        }
        if status.vault_epoch != expected_epoch {
            return Err(IpcError::Core(CoreError::StaleVaultEpoch));
        }
        core.require_plugin_host_permission(plugin_id, permission)?;
        Ok(())
    }

    /// Verifies open-vault state and `permission` approval before initializing an OS watcher.
    fn verify_host_watch_precondition(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<u64, IpcError> {
        let core = self.bridge.lock_core()?;
        if let Err(error) = core.require_plugin_host_permission(plugin_id, permission) {
            drop(core);
            let ipc_error = IpcError::from(error);
            self.log_system_fs_permission_denied(plugin_id, permission.as_str(), &ipc_error);
            return Err(ipc_error);
        }
        let status = core.get_runtime_status();
        if status.vault_state != CoreVaultPhase::Open {
            return Err(IpcError::Core(CoreError::VaultNotOpen));
        }
        Ok(status.vault_epoch)
    }
}

#[cfg(target_os = "linux")]
impl MediaStreamResolver for AppState {
    fn log_transport_event(
        &self,
        level: LogLevel,
        event: &'static str,
        build_fields: &dyn Fn(&mut BTreeMap<String, String>),
    ) {
        let _ = self
            .bridge
            .log_event_lazy(level, LogSubsystem::Transport, event, None, |fields| {
                build_fields(fields);
            });
    }

    fn open_system_file(&self, token: &str) -> Result<OpenedStreamMedia, IpcError> {
        self.open_verified_system_file_grant(token)
    }

    fn open_vault_file(&self, relative_path: &str) -> Result<OpenedStreamMedia, IpcError> {
        self.open_verified_vault_file_for_media(relative_path)
    }

    fn register_log_secret(&self, secret: &str) {
        if let Ok(mut core) = self.bridge.lock_core() {
            core.register_log_secret(secret);
        }
    }

    fn should_log_transport(&self, level: LogLevel) -> bool {
        self.bridge.should_log_core(level)
    }
}

/// Collects lowercase dot-prefixed extensions currently routing to `(target_plugin_id, window_slot)`
/// under active plugins and `Settings -> File handling` overrides without touching disk.
#[cfg(not(target_os = "android"))]
fn collect_matching_handler_extensions(
    core: &stratomicon_core::CoreApi,
    target_plugin_id: &str,
    window_slot: &str,
) -> BTreeSet<String> {
    let expected_handler = format!("plugin:{target_plugin_id}");
    let mut extensions = BTreeSet::new();
    for entry in core.list_file_handlers() {
        if entry.effective_handler != expected_handler {
            continue;
        }
        let probe_name = format!("probe{}", entry.extension);
        if matches!(
            core.classify_system_file(&probe_name, None, &[], 0),
            SystemFileDispatch::PluginHandled {
                ref handler,
                ref plugin_id,
            } if plugin_id == target_plugin_id
                && handler.window_slot.as_deref() == Some(window_slot)
        ) {
            extensions.insert(entry.extension);
        }
    }
    extensions
}

/// Handles a single core event by revoking affected desktop OS directory watchers and active jobs.
fn handle_system_fs_revocation_event(
    envelope: &CoreEventEnvelope,
    runtime: &Arc<SystemFsRuntime>,
    thumbnail_grants: &Arc<SystemThumbnailGrantRegistry>,
    weak_core: &std::sync::Weak<Mutex<stratomicon_core::CoreApi>>,
) {
    match &envelope.event {
        CoreEvent::VaultClosed { .. } => {
            runtime.unwatch_all();
            runtime.cancel_all_jobs();
            runtime.revoke_all_grants();
            thumbnail_grants.revoke_all();
        }
        CoreEvent::VaultOpened { .. } => {
            runtime.revoke_all_grants();
            thumbnail_grants.revoke_all();
        }
        #[cfg(not(target_os = "android"))]
        CoreEvent::PluginsChanged => {
            let needs_watch_check = runtime.has_active_watches();
            let needs_device_watch_check = runtime.has_active_device_watches();
            let needs_job_check = runtime.has_active_jobs();
            let needs_grant_check = runtime.has_active_grants();
            let needs_thumb_grant_check = thumbnail_grants.has_active_grants();
            if !needs_watch_check
                && !needs_device_watch_check
                && !needs_job_check
                && !needs_grant_check
                && !needs_thumb_grant_check
            {
                return;
            }
            if let Some(core) = weak_core.upgrade() {
                if needs_watch_check {
                    runtime.schedule_plugin_revocation_check(Arc::clone(&core));
                }
                if needs_device_watch_check {
                    runtime.schedule_device_watch_revocation_check(Arc::clone(&core));
                }
                if needs_job_check {
                    runtime.schedule_job_revocation_check(Arc::clone(&core));
                }
                if needs_grant_check {
                    runtime.schedule_grant_revocation_check(Arc::clone(&core));
                }
                if needs_thumb_grant_check {
                    thumbnail_grants.schedule_plugin_revocation_check(core);
                }
            }
        }
        #[cfg(target_os = "android")]
        CoreEvent::PluginsChanged => {
            let _ = weak_core;
        }
        _ => {}
    }
}

/// Subscribes `system_fs` to core plugin and vault-close events without creating reference cycles.
fn subscribe_system_fs_revocations(
    bridge: &CoreBridge,
    system_fs: &Arc<SystemFsRuntime>,
    thumbnail_grants: &Arc<SystemThumbnailGrantRegistry>,
) -> Option<EventSubscriptionId> {
    let weak_system_fs = Arc::downgrade(system_fs);
    let weak_thumbnail_grants = Arc::downgrade(thumbnail_grants);
    let weak_core = Arc::downgrade(&bridge.shared_core());
    let callback = Arc::new(move |envelope: &CoreEventEnvelope| {
        if let (Some(runtime), Some(grants)) =
            (weak_system_fs.upgrade(), weak_thumbnail_grants.upgrade())
        {
            handle_system_fs_revocation_event(envelope, &runtime, &grants, &weak_core);
        }
    });
    bridge.subscribe_events(callback).ok()
}

#[cfg(test)]
#[path = "ipc_tests.rs"]
mod tests;
