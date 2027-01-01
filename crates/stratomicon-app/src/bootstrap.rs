// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri v2 runtime context setup, storage isolation, Core plugin verification,
//! event bridge wiring, and embedded desktop server startup.

use std::collections::{BTreeMap, VecDeque};
use std::env;
use std::fs::{self, Metadata};
use std::io::{Error as IoError, ErrorKind};
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

use stratomicon_core::{
    CoreError, CoreEventEnvelope, CorePluginLoadReport, CorePluginWhitelist, LogLevel,
    LogSubsystem, StorageRoots, EXCLUDE_REQUIRED_CORE_PLUGINS, LOCAL_SETTINGS_FILE_NAME,
};
use stratomicon_library::{is_forbidden_control_or_bidi, is_truthy_env_flag};
use stratomicon_protocol::{CoreBridgeError, CoreEventDto};
use tauri::utils::config::{
    AppDirectoriesOverride, AppDirectoryOverrides, Csp, CspDirectiveSources,
};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(not(target_os = "android"))]
use tauri::{PhysicalPosition, PhysicalSize, Position, Size};
#[cfg(target_os = "linux")]
use webkit2gtk::WebViewExt;

use crate::cli::AppCliOptions;
use crate::commands;
use crate::core_plugins::{
    build_core_plugin_whitelist, bundle_contains_all_core_plugin_manifests,
    materialize_embedded_core_plugins,
};
#[cfg(not(target_os = "android"))]
use crate::credentials::build_desktop_host_secret_store;
use crate::dto::CoreEventEnvelopeDto;
use crate::error::IpcError;
use crate::ipc::AppState;
#[cfg(not(target_os = "android"))]
use crate::window_state::{
    resolve_restored_placement, scale_factor_to_percent, MonitorRect, WindowStartupState,
    WINDOW_STATE_FILE_NAME,
};
use crate::CORE_EVENT_IPC_CHANNEL;
#[cfg(not(target_os = "android"))]
use crate::SYSTEM_FS_JOB_PROGRESS_IPC_CHANNEL;

/// Environment variable overriding the active device `settings.json` file path.
const CONFIG_PATH_ENV_VAR: &str = "STRATOMICON_CONFIG_PATH";

/// Bounded queue depth decoupling `CoreApi` event callbacks from `WebView` IPC emission.
const CORE_EVENT_BRIDGE_CAPACITY: usize = 256;

/// Environment variable overriding the bundled core plugins directory path.
const CORE_PLUGINS_DIR_ENV_VAR: &str = "STRATOMICON_CORE_PLUGINS_DIR";

/// Environment variable overriding the application data, config, log, and `WebView` storage root.
const DATA_DIR_ENV_VAR: &str = "STRATOMICON_DATA_DIR";

/// Suffix appended to desktop debug window titles to distinguish development runs from installed builds.
const DEV_WINDOW_TITLE_SUFFIX: &str = " (Dev)";

/// Environment variable disabling all mandatory (`required true`) bundled Core plugins to inspect bare App Shell skeleton mode.
const DISABLE_APP_PLUGINS_ENV_VAR: &str = "STRATOMICON_DISABLE_APP_PLUGINS";

/// Loopback media-stream origin added strictly to `media-src` on Linux `WebKitGTK` builds.
const LINUX_MEDIA_STREAM_CSP_SOURCE: &str = "http://127.0.0.1:*";

/// Canonical XDG and local application directory name used by installed desktop release builds.
const RELEASE_STORAGE_DIRECTORY_NAME: &str = "stratomicon";

/// Synthetic resync reason emitted when the bounded Tauri IPC event bridge drops events on bursts.
const STREAM_LAGGED_RESYNC_REASON: &str = "stream_lagged";

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symbolic links and NTFS junctions.
#[cfg(windows)]
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Origin of the on-disk directory used to load and verify bundled Core plugins.
#[derive(Clone, Debug, Eq, PartialEq)]
enum CorePluginsSource {
    /// External directory from environment override, Tauri resources, or desktop workspace dev tree.
    ExternalDirectory(PathBuf),
    /// Content-addressed directory materialized from the compile-time embedded Core plugin bundle.
    MaterializedBundle {
        directory: PathBuf,
        storage_root: PathBuf,
    },
}

impl CorePluginsSource {
    /// Returns the filesystem directory containing the Core plugin packages to inspect.
    fn directory(&self) -> &Path {
        match self {
            Self::ExternalDirectory(path) => path.as_path(),
            Self::MaterializedBundle { directory, .. } => directory.as_path(),
        }
    }
}

/// Outcome returned by [`EventBridgeReceiver::recv_batch`].
enum EventBridgeBatchStatus {
    /// Producer dropped and all queued envelopes and pending resync signals were delivered.
    Closed,
    /// Batch swapped into the caller's scratch queue, optionally followed by a synthetic resync.
    Ready {
        resync: Option<Box<CoreEventEnvelopeDto>>,
    },
}

/// Synchronized bounded queue and lag tracker decoupling core event callbacks from IPC emission.
struct EventBridgeQueue {
    capacity: usize,
    state: Mutex<EventBridgeQueueInner>,
    wakeup: Condvar,
}

impl EventBridgeQueue {
    /// Creates a bounded `(EventBridgeSender, EventBridgeReceiver)` channel pair.
    fn channel(capacity: usize) -> (EventBridgeSender, EventBridgeReceiver) {
        let bounded_capacity = capacity.max(1);
        let queue = Arc::new(Self {
            capacity: bounded_capacity,
            state: Mutex::new(EventBridgeQueueInner::with_capacity(bounded_capacity)),
            wakeup: Condvar::new(),
        });
        (
            EventBridgeSender {
                queue: Arc::clone(&queue),
            },
            EventBridgeReceiver { queue },
        )
    }
}

/// Mutex-protected queue buffer, lag flag, monotonic cursor, and disconnect marker.
struct EventBridgeQueueInner {
    closed: bool,
    lagged: bool,
    latest_sequence: u64,
    latest_vault_epoch: u64,
    pending: VecDeque<CoreEventEnvelopeDto>,
}

impl EventBridgeQueueInner {
    /// Creates an empty inner event bridge queue pre-allocated to `capacity`.
    fn with_capacity(capacity: usize) -> Self {
        Self {
            closed: false,
            lagged: false,
            latest_sequence: 0,
            latest_vault_epoch: 0,
            pending: VecDeque::with_capacity(capacity),
        }
    }
}

/// Consumer endpoint draining committed events and synthetic overflow resync envelopes in order.
struct EventBridgeReceiver {
    queue: Arc<EventBridgeQueue>,
}

impl EventBridgeReceiver {
    /// Returns the bounded queue capacity for pre-sizing the consumer scratch buffer.
    fn capacity(&self) -> usize {
        self.queue.capacity
    }

    /// Blocks until events, a lag flag, or sender closure arrives, atomically draining queued
    /// events and capturing any synthetic `resync_required` envelope without losing wakeups.
    fn recv_batch(
        &self,
        batch: &mut VecDeque<CoreEventEnvelopeDto>,
        last_sequence: &mut u64,
        last_vault_epoch: &mut u64,
    ) -> EventBridgeBatchStatus {
        let Ok(mut guard) = self.queue.state.lock() else {
            return EventBridgeBatchStatus::Closed;
        };
        while guard.pending.is_empty() && !guard.lagged && !guard.closed {
            guard = match self.queue.wakeup.wait(guard) {
                Ok(next) => next,
                Err(_) => return EventBridgeBatchStatus::Closed,
            };
        }
        if guard.pending.is_empty() && !guard.lagged && guard.closed {
            return EventBridgeBatchStatus::Closed;
        }

        batch.clear();
        std::mem::swap(&mut guard.pending, batch);
        for envelope in batch.iter() {
            *last_sequence = (*last_sequence).max(envelope.seq);
            *last_vault_epoch = (*last_vault_epoch).max(envelope.vault_epoch);
        }

        let resync = if guard.lagged {
            guard.lagged = false;
            let seq = guard.latest_sequence.max(*last_sequence);
            let vault_epoch = guard.latest_vault_epoch.max(*last_vault_epoch);
            *last_sequence = seq;
            *last_vault_epoch = vault_epoch;
            Some(Box::new(CoreEventEnvelopeDto {
                event: CoreEventDto::ResyncRequired {
                    reason: STREAM_LAGGED_RESYNC_REASON.to_owned(),
                },
                seq,
                source: "core",
                vault_epoch,
            }))
        } else {
            None
        };
        EventBridgeBatchStatus::Ready { resync }
    }
}

/// Non-blocking producer endpoint pushing committed core events and waking the bridge consumer.
struct EventBridgeSender {
    queue: Arc<EventBridgeQueue>,
}

impl EventBridgeSender {
    /// Enqueues one event DTO if below capacity and not lagged, otherwise records overflow lag,
    /// waking the consumer atomically under the shared queue mutex.
    fn enqueue(&self, envelope: &CoreEventEnvelope) {
        let Ok(mut guard) = self.queue.state.lock() else {
            return;
        };
        if guard.closed {
            return;
        }
        guard.latest_sequence = guard.latest_sequence.max(envelope.seq);
        guard.latest_vault_epoch = guard.latest_vault_epoch.max(envelope.vault_epoch);
        if !guard.lagged && guard.pending.len() < self.queue.capacity {
            guard
                .pending
                .push_back(CoreEventEnvelopeDto::from(envelope.clone()));
        } else {
            guard.lagged = true;
        }
        self.queue.wakeup.notify_one();
    }
}

impl Drop for EventBridgeSender {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.queue.state.lock() {
            guard.closed = true;
            self.queue.wakeup.notify_one();
        }
    }
}

/// Generates the Tauri runtime context with profile-isolated storage directories and window branding.
pub(crate) fn build_runtime_context() -> tauri::Context {
    let mut context = tauri::generate_context!();
    let data_dir_override = env::var(DATA_DIR_ENV_VAR).ok();
    configure_runtime_context(
        context.config_mut(),
        data_dir_override.as_deref(),
        cfg!(debug_assertions),
        cfg!(target_os = "android"),
        cfg!(target_os = "linux"),
    );
    context
}

/// Installs the platform OS keyring [`stratomicon_core::HostSecretStore`] on desktop builds
/// (Android wires `AndroidKeyStore` via [`crate::credentials::android::init_android_credential_plugin`]).
pub(crate) fn initialize_credentials(app_handle: &AppHandle) {
    #[cfg(not(target_os = "android"))]
    {
        let data_dir_override = env::var(DATA_DIR_ENV_VAR).ok();
        let store =
            build_desktop_host_secret_store(data_dir_override.as_deref(), cfg!(debug_assertions));
        let state = app_handle.state::<AppState>();
        let _ = state.core().set_host_secret_store(store);
    }
    #[cfg(target_os = "android")]
    {
        let _ = app_handle;
    }
}

/// Suppresses native `WebKitGTK` fallback context menus on Linux when no frontend surface handled
/// the `contextmenu` event, preventing browser menus (`Back`/`Forward`/`Stop`/`Reload`) on empty
/// chrome, media players, or non-JS frames without blocking Stratomicon's custom JS menus.
pub(crate) fn initialize_native_context_menu_guard(app_handle: &AppHandle) {
    #[cfg(target_os = "linux")]
    {
        let Some(window) = app_handle.get_webview_window("main") else {
            return;
        };
        if window
            .with_webview(|platform_webview| {
                let webkit_view = platform_webview.inner();
                webkit_view.connect_context_menu(|_, _, _, _| true);
            })
            .is_err()
        {
            let state = app_handle.state::<AppState>();
            let _ = state.core().log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Transport,
                "transport.native_context_menu_guard_failed",
                None,
                |fields| {
                    fields.insert("platform".to_owned(), "linux-webkitgtk".to_owned());
                },
            );
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app_handle;
    }
}

/// Loads device `settings.json` during startup, ensures the OS-native [`StorageRoots`] are
/// configured even if `settings.json` cannot be attached, and applies the desktop window frame.
pub(crate) fn initialize_settings(app_handle: &AppHandle) {
    let storage_roots = resolve_app_storage_roots(app_handle);
    let settings_path = resolve_settings_path(app_handle);
    let state = app_handle.state::<AppState>();
    if !initialize_settings_with_storage_roots(state.inner(), storage_roots, &settings_path) {
        return;
    }

    commands::platform_window::apply_configured_window_frame(app_handle, state.inner());
}

/// Wires desktop `SystemFsRuntime` job progress updates directly onto Tauri's IPC event channel
/// off-lock without acquiring `CoreApi` or occupying the core `EventBus` ring buffer.
pub(crate) fn initialize_system_fs_job_progress_bridge(app_handle: &AppHandle) {
    #[cfg(not(target_os = "android"))]
    {
        let state = app_handle.state::<AppState>();
        let emitter = app_handle.clone();
        state.set_system_fs_job_progress_emitter(Arc::new(move |progress| {
            let _ = emitter.emit(SYSTEM_FS_JOB_PROGRESS_IPC_CHANNEL, progress);
        }));
    }
    #[cfg(target_os = "android")]
    {
        let _ = app_handle;
    }
}

/// Restores saved desktop window position, size, and startup mode (`normal`, `maximized`,
/// or `minimized`) from `<app_local_data_dir>/window_state.json` (no-op on Android).
pub(crate) fn initialize_window_state(app_handle: &AppHandle) {
    #[cfg(not(target_os = "android"))]
    {
        let Some(window) = app_handle.get_webview_window("main") else {
            return;
        };
        let state = app_handle.state::<AppState>();
        let tracker = state.window_state();
        let file_path = resolve_app_storage_root(app_handle).join(WINDOW_STATE_FILE_NAME);
        let current_position = window
            .outer_position()
            .ok()
            .map(|position| (position.x, position.y));
        let current_size = window
            .inner_size()
            .ok()
            .map(|size| (size.width, size.height));
        let initial_maximized = window.is_maximized().unwrap_or(false);

        let Some(saved) = tracker.attach_and_load(file_path) else {
            tracker.seed_initial_normal_bounds(current_position, current_size, initial_maximized);
            return;
        };

        let monitors = collect_available_monitors(&window);
        let placement = resolve_restored_placement(&saved, &monitors);
        let target_maximized = placement.state == WindowStartupState::Maximized;
        tracker.begin_startup_restore(target_maximized);
        if let Some((x, y, width, height)) = placement.bounds {
            let _ = window.set_size(Size::Physical(PhysicalSize::new(width, height)));
            let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
        }
        match placement.state {
            WindowStartupState::Normal => {}
            WindowStartupState::Maximized => {
                let _ = window.maximize();
            }
            WindowStartupState::Minimized => {
                let _ = window.minimize();
            }
        }
        let _ = state.core().log_event_lazy(
            LogLevel::Info,
            LogSubsystem::Transport,
            "transport.window_state.restored",
            None,
            |fields| {
                fields.insert("state".to_owned(), placement.state.as_str().to_owned());
                fields.insert(
                    "restored_bounds".to_owned(),
                    placement.bounds.is_some().to_string(),
                );
            },
        );
    }
    #[cfg(target_os = "android")]
    {
        let _ = app_handle;
    }
}

/// Converts Tauri's connected desktop monitors into physical-pixel [`MonitorRect`] descriptors.
#[cfg(not(target_os = "android"))]
fn collect_available_monitors(window: &tauri::WebviewWindow) -> Vec<MonitorRect> {
    let Ok(monitors) = window.available_monitors() else {
        return Vec::new();
    };
    let mut rects = Vec::with_capacity(monitors.len());
    for monitor in monitors {
        let position = monitor.position();
        let size = monitor.size();
        rects.push(MonitorRect {
            height: size.height,
            scale_percent: scale_factor_to_percent(monitor.scale_factor()),
            width: size.width,
            x: position.x,
            y: position.y,
        });
    }
    rects
}

/// Subscribes to `CoreApi`'s event bus and forwards committed domain events asynchronously to the
/// webview, emitting synthetic `resync_required` (`"stream_lagged"`) on channel overflow and
/// syncing desktop `app.window_frame` native decorations on `settings_changed` events.
pub(crate) fn initialize_core_event_bridge(app_handle: &AppHandle) {
    let state = app_handle.state::<AppState>();
    let emitter = app_handle.clone();
    let _ = start_core_event_bridge_with_emitter(state.inner(), move |envelope| {
        #[cfg(not(target_os = "android"))]
        if should_sync_window_frame_for_event(&envelope.event) {
            let app_state = emitter.state::<AppState>();
            commands::platform_window::apply_configured_window_frame(&emitter, app_state.inner());
        }
        let _ = emitter.emit(CORE_EVENT_IPC_CHANNEL, envelope);
    });
}

/// Spawns the `"stratomicon-event-bridge"` thread, subscribes to `CoreApi`, and stores both the
/// [`stratomicon_core::EventSubscriptionId`] and [`std::thread::JoinHandle`] inside `state` for
/// deterministic teardown during [`AppState::shutdown_for_exit`].
pub(crate) fn start_core_event_bridge_with_emitter<F>(state: &AppState, emit_envelope: F) -> bool
where
    F: FnMut(CoreEventEnvelopeDto) + Send + 'static,
{
    let (sender, receiver) = EventBridgeQueue::channel(CORE_EVENT_BRIDGE_CAPACITY);

    let worker_handle = match thread::Builder::new()
        .name("stratomicon-event-bridge".to_owned())
        .spawn(move || {
            run_core_event_bridge_loop(&receiver, emit_envelope);
        }) {
        Ok(handle) => handle,
        Err(error) => {
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!(
                "[warn][transport] Failed to spawn Tauri IPC event bridge thread: {sanitized_error}"
            );
            return false;
        }
    };

    let callback = Arc::new(move |envelope: &CoreEventEnvelope| {
        enqueue_bridge_event(&sender, envelope);
    });
    match state.core().subscribe_events(callback) {
        Ok(subscription_id) => {
            state.attach_core_event_bridge(subscription_id, worker_handle);
            true
        }
        Err(error) => {
            // `callback` (and its `EventBridgeSender`) was dropped on Err, closing the queue.
            let _ = worker_handle.join();
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!(
                "[warn][transport] Failed to subscribe Tauri IPC core event bridge: {sanitized_error}"
            );
            false
        }
    }
}

/// Discovers and loads bundled Core plugins strictly verified against the compiled SHA-256 whitelist.
pub(crate) fn initialize_core_plugins(app_handle: &AppHandle) {
    let Some(source) = resolve_core_plugins_source(app_handle) else {
        commands::log_debug("plugin", "No bundled core plugins directory found.");
        return;
    };
    let state = app_handle.state::<AppState>();
    let whitelist = match build_core_plugin_whitelist() {
        Ok(list) => list,
        Err(error) => {
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            let _ = state.core().log_event_lazy(
                LogLevel::Error,
                LogSubsystem::Plugin,
                "plugin.core_whitelist.failed",
                Some(&sanitized_error),
                |_| {},
            );
            eprintln!(
                "[error][plugin] Failed to construct compiled core plugin whitelist: {sanitized_error}"
            );
            return;
        }
    };
    let disable_flag = env::var(DISABLE_APP_PLUGINS_ENV_VAR).ok();
    let excluded_plugins = resolve_excluded_core_plugins(disable_flag.as_deref());
    if !excluded_plugins.is_empty() {
        eprintln!(
            "[info][plugin] Skipping bundled core plugins matching `{EXCLUDE_REQUIRED_CORE_PLUGINS}` because {DISABLE_APP_PLUGINS_ENV_VAR} is set."
        );
    }
    let result = load_verified_core_plugins(state.inner(), &source, &whitelist, excluded_plugins);
    record_core_plugin_load_diagnostics(state.inner(), &result);
}

/// Configures explicit desktop `--dev-plugin` checkouts and starts the live dev plugin watcher
/// (no-op on Android or when no `--dev-plugin` directories were supplied).
pub(crate) fn initialize_dev_plugins(app_handle: &AppHandle, cli_options: &AppCliOptions) {
    #[cfg(target_os = "android")]
    {
        let _ = (app_handle, cli_options);
    }
    #[cfg(not(target_os = "android"))]
    {
        if cli_options.dev_plugin_dirs.is_empty() {
            return;
        }
        let state = app_handle.state::<AppState>();
        let _ = configure_dev_plugins_for_state(
            state.inner(),
            &cli_options.dev_plugin_dirs,
            cli_options.dev_trust_host_permissions,
        );
    }
}

/// Starts the embedded desktop HTTP and MCP server if `server.auto_start` is true in settings.
pub(crate) fn initialize_embedded_server(app_handle: &AppHandle) {
    let state = app_handle.state::<AppState>();
    match state.maybe_auto_start_server() {
        Ok(Some(status)) => {
            if let Some(listen) = status.listen_address {
                let mut fields = BTreeMap::new();
                fields.insert("listen".to_owned(), listen.clone());
                let _ =
                    state
                        .core()
                        .log_event("info", "transport", "server.auto_start", &fields, None);
                let sanitized_listen = sanitize_stderr_text(&listen);
                eprintln!(
                    "[info][transport] Auto-started embedded HTTP and MCP server on http://{sanitized_listen}"
                );
            }
        }
        Ok(None) => {}
        Err(error) => {
            let error_text = error.to_string();
            let _ = state.core().log_event(
                "warn",
                "transport",
                "server.auto_start_failed",
                &BTreeMap::new(),
                Some(&error_text),
            );
            let sanitized_error = sanitize_stderr_text(&error_text);
            eprintln!("[warn][transport] Failed to auto-start embedded server: {sanitized_error}");
        }
    }
}

/// Loads explicit desktop `--dev-plugin` directories, starts the live watcher, and mirrors
/// diagnostics into `LogStore` (`Plugin`).
#[cfg(not(target_os = "android"))]
fn configure_dev_plugins_for_state(
    state: &AppState,
    dev_plugin_dirs: &[PathBuf],
    dev_trust_host_permissions: bool,
) -> bool {
    match state
        .core()
        .configure_dev_plugin_dirs(dev_plugin_dirs, dev_trust_host_permissions)
    {
        Ok(descriptors) => {
            let dev_count = descriptors.iter().filter(|entry| entry.dev_mode).count();
            let _ = state.core().log_event_lazy(
                LogLevel::Info,
                LogSubsystem::Plugin,
                "plugin.dev.loaded",
                None,
                |fields| {
                    fields.insert(
                        "auto_trust_host_permissions".to_owned(),
                        dev_trust_host_permissions.to_string(),
                    );
                    fields.insert("count".to_owned(), dev_count.to_string());
                },
            );
            eprintln!(
                "[info][plugin] Loaded {dev_count} desktop dev plugin(s) (session auto-trust host permissions: {dev_trust_host_permissions})."
            );
            state.start_dev_plugin_watcher(dev_plugin_dirs);
            true
        }
        Err(error) => {
            let error_code = error.code();
            let dir_count = dev_plugin_dirs.len();
            let _ = state.core().log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Plugin,
                "plugin.dev.load_failed",
                None,
                |fields| {
                    fields.insert("dir_count".to_owned(), dir_count.to_string());
                    fields.insert("error_code".to_owned(), error_code.to_owned());
                },
            );
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!(
                "[warn][plugin] Failed to load configured --dev-plugin directories: {sanitized_error}"
            );
            false
        }
    }
}

/// Appends `http://127.0.0.1:*` strictly to the `media-src` CSP directive on Linux so `WebKitGTK`
/// `<video>`/`<audio>` can stream from the lazy loopback media bridge without relaxing other directives.
fn append_linux_media_stream_csp(csp: &mut Csp) {
    match csp {
        Csp::Policy(policy) => {
            let mut rebuilt =
                String::with_capacity(policy.len() + LINUX_MEDIA_STREAM_CSP_SOURCE.len() + 2);
            let mut patched = false;
            for raw_directive in policy.split(';') {
                let trimmed = raw_directive.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if !rebuilt.is_empty() {
                    rebuilt.push_str("; ");
                }
                rebuilt.push_str(trimmed);
                if trimmed
                    .split_whitespace()
                    .next()
                    .is_some_and(|name| name.eq_ignore_ascii_case("media-src"))
                {
                    patched = true;
                    let already_present = trimmed
                        .split_whitespace()
                        .any(|token| token == LINUX_MEDIA_STREAM_CSP_SOURCE);
                    if !already_present {
                        rebuilt.push(' ');
                        rebuilt.push_str(LINUX_MEDIA_STREAM_CSP_SOURCE);
                    }
                }
            }
            if patched {
                *policy = rebuilt;
            }
        }
        Csp::DirectiveMap(map) => {
            if let Some(sources) = map.get_mut("media-src") {
                match sources {
                    CspDirectiveSources::Inline(value) => {
                        let already_present = value
                            .split_whitespace()
                            .any(|token| token == LINUX_MEDIA_STREAM_CSP_SOURCE);
                        if !already_present {
                            if !value.is_empty() {
                                value.push(' ');
                            }
                            value.push_str(LINUX_MEDIA_STREAM_CSP_SOURCE);
                        }
                    }
                    CspDirectiveSources::List(values) => {
                        if !values
                            .iter()
                            .any(|token| token == LINUX_MEDIA_STREAM_CSP_SOURCE)
                        {
                            values.push(LINUX_MEDIA_STREAM_CSP_SOURCE.to_owned());
                        }
                    }
                }
            }
        }
    }
}

/// Applies isolated storage directories, desktop dev branding, and Linux media-stream CSP before Tauri starts.
fn configure_runtime_context(
    config: &mut tauri::Config,
    data_dir_override: Option<&str>,
    is_debug_build: bool,
    is_android: bool,
    is_linux: bool,
) {
    config.app.app_directories_override =
        resolve_runtime_directories_override(data_dir_override, is_debug_build, is_android);
    if is_debug_build && !is_android {
        for window in &mut config.app.windows {
            if !window.title.ends_with(DEV_WINDOW_TITLE_SUFFIX) {
                window.title.push_str(DEV_WINDOW_TITLE_SUFFIX);
            }
        }
    }
    if is_linux && !is_android {
        if let Some(csp) = config.app.security.csp.as_mut() {
            append_linux_media_stream_csp(csp);
        }
    }
}

/// Pushes one core event DTO onto the bounded bridge queue, setting lag on overflow.
fn enqueue_bridge_event(sender: &EventBridgeSender, envelope: &CoreEventEnvelope) {
    sender.enqueue(envelope);
}

/// Configures OS-native [`StorageRoots`] (`LOCAL_APP_DATA`, `LOCAL_CACHE`, `LOCAL_TEMP`,
/// `LOCAL_THUMBNAILS`) before attaching `settings_path` so vaults never write local state into
/// `<vault_root>/.stratomicon/` even if `settings.json` fails to attach.
fn initialize_settings_with_storage_roots(
    state: &AppState,
    storage_roots: Result<StorageRoots, CoreError>,
    settings_path: &Path,
) -> bool {
    match storage_roots {
        Ok(roots) => {
            if let Err(error) = state.core().configure_storage_roots(roots) {
                let sanitized_error = sanitize_stderr_text(&error.to_string());
                eprintln!("[warn][core] Failed to configure OS storage roots: {sanitized_error}");
            }
        }
        Err(error) => {
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!("[warn][core] Failed to resolve OS storage roots: {sanitized_error}");
        }
    }
    initialize_settings_at_path(state, settings_path)
}

/// Configures `storage_root` as an override root before attaching `settings_path`.
#[cfg(test)]
fn initialize_settings_with_storage_root(
    state: &AppState,
    storage_root: &Path,
    settings_path: &Path,
) -> bool {
    let effective_local_root = settings_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(storage_root);
    initialize_settings_with_storage_roots(
        state,
        StorageRoots::from_override_root(effective_local_root),
        settings_path,
    )
}

/// Attaches `settings_path` to `state`, replacing a corrupt regular `settings.json` with a fresh
/// empty canonical file on disk so global settings and vault registry persistence stay active.
fn initialize_settings_at_path(state: &AppState, settings_path: &Path) -> bool {
    match state.core().configure_settings_path(settings_path) {
        Ok(_) => true,
        Err(error) if is_corrupt_settings_content_error(&error) => {
            let reason_code = error.code();
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            if let Err(remove_error) = remove_corrupt_regular_settings_file(settings_path) {
                let io_kind = format!("{:?}", remove_error.kind());
                let _ = state.core().log_event_lazy(
                    LogLevel::Warn,
                    LogSubsystem::Core,
                    "settings.corrupt_reset_failed",
                    None,
                    |fields| {
                        fields.insert("io_kind".to_owned(), io_kind);
                        fields.insert("reason_code".to_owned(), reason_code.to_owned());
                    },
                );
                let sanitized_remove = sanitize_stderr_text(&remove_error.to_string());
                eprintln!(
                    "[warn][core] Failed to replace corrupt settings.json ({sanitized_error}): {sanitized_remove}"
                );
                return false;
            }
            match state.core().configure_settings_path(settings_path) {
                Ok(_) => {
                    let _ = state.core().log_event_lazy(
                        LogLevel::Warn,
                        LogSubsystem::Core,
                        "settings.corrupt_reset",
                        None,
                        |fields| {
                            fields.insert("reason_code".to_owned(), reason_code.to_owned());
                        },
                    );
                    eprintln!(
                        "[warn][core] Replaced corrupt settings.json with an empty file: {sanitized_error}"
                    );
                    true
                }
                Err(retry_error) => {
                    let retry_code = retry_error.code();
                    let _ = state.core().log_event_lazy(
                        LogLevel::Error,
                        LogSubsystem::Core,
                        "settings.corrupt_reset_failed",
                        None,
                        |fields| {
                            fields.insert("reason_code".to_owned(), reason_code.to_owned());
                            fields.insert("retry_error_code".to_owned(), retry_code.to_owned());
                        },
                    );
                    let sanitized_retry = sanitize_stderr_text(&retry_error.to_string());
                    eprintln!(
                        "[warn][core] Failed to initialize fresh settings.json after reset: {sanitized_retry}"
                    );
                    false
                }
            }
        }
        Err(error) => {
            let error_code = error.code();
            let _ = state.core().log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Core,
                "settings.init_failed",
                None,
                |fields| {
                    fields.insert("error_code".to_owned(), error_code.to_owned());
                },
            );
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!("[warn][core] Failed to initialize settings.json: {sanitized_error}");
            false
        }
    }
}

/// Returns true when `configure_settings_path` failed because the file contents were corrupt or
/// incompatible (never for path/symlink security errors, I/O failures, or lock poisoning).
const fn is_corrupt_settings_content_error(error: &CoreBridgeError) -> bool {
    matches!(
        error,
        CoreBridgeError::Core(
            CoreError::ConfigControlCharacter { .. }
                | CoreError::ConfigFileTooLarge { .. }
                | CoreError::ConfigInvalidEscape { .. }
                | CoreError::ConfigInvalidKey
                | CoreError::ConfigInvalidScope
                | CoreError::ConfigInvalidValue { .. }
                | CoreError::ConfigMaxOptionsExceeded { .. }
                | CoreError::ConfigMaxScopesExceeded { .. }
                | CoreError::ConfigScopeForbidden
                | CoreError::ConfigUnexpectedToken { .. }
                | CoreError::ConfigUnterminatedString { .. }
                | CoreError::ConfigValueTooLarge { .. }
                | CoreError::NomBase(_)
                | CoreError::VaultLimitExceeded { .. }
        )
    )
}

/// Returns true when `metadata` represents a symbolic link or Windows reparse point.
fn is_symlink_or_reparse_point(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// Loads Core plugins from `source`, force-rematerializing once when a cached bundle was corrupted
/// or is missing any allowlisted Core plugin directory or `plugin.nom` manifest.
fn load_verified_core_plugins(
    state: &AppState,
    source: &CorePluginsSource,
    whitelist: &CorePluginWhitelist,
    excluded_plugins: &[&str],
) -> Result<CorePluginLoadReport, IpcError> {
    let first_attempt = state
        .core()
        .configure_core_plugins_dir_verified(source.directory(), whitelist, excluded_plugins)
        .map_err(IpcError::from);
    let is_materialized = matches!(source, CorePluginsSource::MaterializedBundle { .. });
    let needs_refresh = match &first_attempt {
        Ok(report) => {
            !report.rejected.is_empty()
                || (is_materialized
                    && ((excluded_plugins.is_empty()
                        && report.loaded_ids.len() != whitelist.len())
                        || !bundle_contains_all_core_plugin_manifests(source.directory())))
        }
        Err(_) => true,
    };
    if !needs_refresh {
        return first_attempt;
    }

    let CorePluginsSource::MaterializedBundle { storage_root, .. } = source else {
        return first_attempt;
    };
    let Ok(refreshed_directory) = materialize_embedded_core_plugins(storage_root, true) else {
        return first_attempt;
    };
    Ok(state.core().configure_core_plugins_dir_verified(
        &refreshed_directory,
        whitelist,
        excluded_plugins,
    )?)
}

/// Mirrors bundled Core plugin load outcomes and whitelist rejections to stderr and `LogStore`.
fn record_core_plugin_load_diagnostics(
    state: &AppState,
    result: &Result<CorePluginLoadReport, IpcError>,
) {
    match result {
        Ok(report) => {
            if commands::is_debug_logging_enabled() {
                commands::log_debug(
                    "plugin",
                    &format!(
                        "Verified and loaded {} bundled core plugin(s).",
                        report.loaded_ids.len()
                    ),
                );
            }
            for rejected in &report.rejected {
                let sanitized_id = sanitize_stderr_text(&rejected.plugin_id);
                let sanitized_reason = sanitize_stderr_text(rejected.reason_code);
                let sanitized_detail = sanitize_stderr_text(&rejected.detail);
                let _ = state.core().log_event_lazy(
                    LogLevel::Error,
                    LogSubsystem::Plugin,
                    "plugin.core_whitelist.rejected",
                    Some(&sanitized_detail),
                    |fields| {
                        fields.insert("plugin_id".to_owned(), sanitized_id.clone());
                        fields.insert("reason_code".to_owned(), sanitized_reason.clone());
                    },
                );
                eprintln!(
                    "[error][plugin] Rejected bundled core plugin `{sanitized_id}` ({sanitized_reason}): {sanitized_detail}"
                );
            }
        }
        Err(error) => {
            let error_code = error.code();
            let _ = state.core().log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Plugin,
                "plugin.core_load.failed",
                None,
                |fields| {
                    fields.insert("error_code".to_owned(), error_code.to_owned());
                },
            );
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!("[warn][plugin] Failed to load bundled core plugins: {sanitized_error}");
        }
    }
}

/// Removes a verified non-symlink regular `settings.json` file so a fresh empty file can be written.
fn remove_corrupt_regular_settings_file(path: &Path) -> Result<(), IoError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
        return Err(IoError::new(
            ErrorKind::InvalidInput,
            "Refusing to remove non-regular or symlinked settings.json.",
        ));
    }
    fs::remove_file(path)
}

/// Resolves the platform local application storage root with a temp-directory fallback.
fn resolve_app_storage_root(app_handle: &AppHandle) -> PathBuf {
    app_handle
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| env::temp_dir().join("stratomicon"))
}

/// Resolves OS-native [`StorageRoots`] (`LOCAL_APP_DATA`, `LOCAL_CACHE`, `LOCAL_TEMP`,
/// `LOCAL_THUMBNAILS`) from `STRATOMICON_DATA_DIR`, Tauri's `PathResolver`, and OS temp roots.
fn resolve_app_storage_roots(app_handle: &AppHandle) -> Result<StorageRoots, CoreError> {
    if let Some(custom_root) =
        sanitize_data_dir_override(env::var(DATA_DIR_ENV_VAR).ok().as_deref())
    {
        if let Ok(roots) = StorageRoots::from_override_root(&custom_root) {
            return Ok(roots);
        }
    }

    let local_app_data = resolve_app_storage_root(app_handle);
    let local_cache = if cfg!(windows) {
        local_app_data.join("cache")
    } else {
        app_handle
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| local_app_data.join("cache"))
    };
    let local_thumbnails = local_cache.join("thumbnails");
    let local_temp = if cfg!(target_os = "android") {
        local_cache.join("temp")
    } else {
        let dir_name = if cfg!(debug_assertions) {
            "dev.stratomicon.app"
        } else {
            RELEASE_STORAGE_DIRECTORY_NAME
        };
        StorageRoots::resolve_os_temp_dir(dir_name).unwrap_or_else(|_| local_cache.join("temp"))
    };
    StorageRoots::new(
        local_app_data.clone(),
        local_cache,
        local_temp,
        local_thumbnails,
    )
    .or_else(|_| StorageRoots::from_override_root(&local_app_data))
}

/// Resolves the active device `settings.json` path from env override or platform local app data directory.
fn resolve_settings_path(app_handle: &AppHandle) -> PathBuf {
    if let Ok(override_path) = env::var(CONFIG_PATH_ENV_VAR) {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    resolve_app_storage_root(app_handle).join(LOCAL_SETTINGS_FILE_NAME)
}

/// Resolves the Core plugins source from env override, resources, desktop dev tree, or embedded bundle.
fn resolve_core_plugins_source(app_handle: &AppHandle) -> Option<CorePluginsSource> {
    if let Ok(override_path) = env::var(CORE_PLUGINS_DIR_ENV_VAR) {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_dir() {
                return Some(CorePluginsSource::ExternalDirectory(candidate));
            }
        }
    }

    if let Ok(resource_directory) = app_handle.path().resource_dir() {
        let bundled = resource_directory.join("plugins").join("core");
        if bundled.is_dir() {
            return Some(CorePluginsSource::ExternalDirectory(bundled));
        }
    }

    if should_use_workspace_core_plugins(cfg!(debug_assertions), cfg!(target_os = "android")) {
        let workspace_dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        if workspace_dev.is_dir() {
            return Some(CorePluginsSource::ExternalDirectory(workspace_dev));
        }
    }

    let storage_root = resolve_app_storage_root(app_handle);
    match materialize_embedded_core_plugins(&storage_root, false) {
        Ok(directory) => Some(CorePluginsSource::MaterializedBundle {
            directory,
            storage_root,
        }),
        Err(error) => {
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!(
                "[error][plugin] Failed to materialize embedded core plugins: {sanitized_error}"
            );
            None
        }
    }
}

/// Returns the static list of bundled core plugin exclusion patterns based on `STRATOMICON_DISABLE_APP_PLUGINS`.
fn resolve_excluded_core_plugins(
    disable_app_plugins_value: Option<&str>,
) -> &'static [&'static str] {
    if is_truthy_env_flag(disable_app_plugins_value) {
        &[EXCLUDE_REQUIRED_CORE_PLUGINS]
    } else {
        &[]
    }
}

/// Resolves Tauri storage directory overrides isolating desktop release builds from development builds.
fn resolve_runtime_directories_override(
    data_dir_override: Option<&str>,
    is_debug_build: bool,
    is_android: bool,
) -> Option<AppDirectoriesOverride> {
    if let Some(custom_root) = sanitize_data_dir_override(data_dir_override) {
        return Some(AppDirectoriesOverride::Root(custom_root));
    }
    if is_android || is_debug_build {
        return None;
    }
    let cache_dir = if cfg!(windows) {
        format!("$LOCALDATA/{RELEASE_STORAGE_DIRECTORY_NAME}/cache")
    } else {
        format!("$CACHE/{RELEASE_STORAGE_DIRECTORY_NAME}")
    };
    Some(AppDirectoriesOverride::Directories(AppDirectoryOverrides {
        cache: Some(PathBuf::from(cache_dir)),
        config: Some(PathBuf::from(format!(
            "$CONFIG/{RELEASE_STORAGE_DIRECTORY_NAME}"
        ))),
        data: Some(PathBuf::from(format!(
            "$DATA/{RELEASE_STORAGE_DIRECTORY_NAME}"
        ))),
        local_data: Some(PathBuf::from(format!(
            "$LOCALDATA/{RELEASE_STORAGE_DIRECTORY_NAME}"
        ))),
        log: Some(PathBuf::from(format!(
            "$LOCALDATA/{RELEASE_STORAGE_DIRECTORY_NAME}/logs"
        ))),
    }))
}

/// Drains committed core events from `receiver` and emits a synthetic `resync_required`
/// (`reason: "stream_lagged"`) envelope whenever channel overflow occurs, strictly after any
/// older buffered envelopes and before exiting on sender disconnect.
fn run_core_event_bridge_loop<F>(receiver: &EventBridgeReceiver, mut emit_envelope: F)
where
    F: FnMut(CoreEventEnvelopeDto),
{
    let mut batch = VecDeque::with_capacity(receiver.capacity());
    let mut last_sequence = 0_u64;
    let mut last_vault_epoch = 0_u64;
    while let EventBridgeBatchStatus::Ready { resync } =
        receiver.recv_batch(&mut batch, &mut last_sequence, &mut last_vault_epoch)
    {
        for envelope in batch.drain(..) {
            emit_envelope(envelope);
        }
        if let Some(resync_envelope) = resync {
            emit_envelope(*resync_envelope);
        }
    }
}

/// Validates an optional `STRATOMICON_DATA_DIR` override, requiring a clean absolute path without traversal.
fn sanitize_data_dir_override(raw: Option<&str>) -> Option<PathBuf> {
    let value = raw?;
    if value.chars().any(is_forbidden_control_or_bidi) {
        return None;
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = Path::new(trimmed);
    if !candidate.is_absolute()
        || candidate
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }
    Some(candidate.to_path_buf())
}

/// Replaces control and `BiDi` characters with spaces before writing diagnostics to stderr.
fn sanitize_stderr_text(raw: &str) -> String {
    let mut sanitized = String::with_capacity(raw.len());
    for character in raw.chars() {
        if is_forbidden_control_or_bidi(character) {
            sanitized.push(' ');
        } else {
            sanitized.push(character);
        }
    }
    sanitized
}

/// Returns true when a committed core event may have changed desktop `app.window_frame` decorations.
#[cfg(any(test, not(target_os = "android")))]
fn should_sync_window_frame_for_event(event: &CoreEventDto) -> bool {
    match event {
        CoreEventDto::SettingsChanged { keys, scope, .. } => {
            if keys.is_empty() {
                return true;
            }
            scope.kind == "global"
                && scope.name == "app"
                && keys.iter().any(|key| key == "window_frame")
        }
        CoreEventDto::ResyncRequired { .. } => true,
        _ => false,
    }
}

/// Returns true only for desktop debug builds permitted to load Core plugins directly from the workspace tree.
const fn should_use_workspace_core_plugins(is_debug_build: bool, is_android: bool) -> bool {
    is_debug_build && !is_android
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    use serde_json::Value;
    use stratomicon_core::{
        CoreEvent, MutationSource, RuntimeMode, MAX_LOCAL_SETTINGS_FILE_BYTES,
        SETTINGS_JSON_SCHEMA_VERSION,
    };
    use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

    use super::*;

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-app-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn event_bridge_overflow_emits_synthetic_resync_required_after_draining() {
        let (sender, receiver) = EventBridgeQueue::channel(2);

        for seq in 1_u64..=5_u64 {
            let envelope = CoreEventEnvelope {
                event: CoreEvent::PluginsChanged,
                seq,
                source: MutationSource::Api,
                vault_epoch: 7,
            };
            enqueue_bridge_event(&sender, &envelope);
        }
        drop(sender);

        let mut emitted = Vec::new();
        run_core_event_bridge_loop(&receiver, |dto| emitted.push(dto));

        assert_eq!(emitted.len(), 3, "2 buffered events + 1 synthetic resync");
        assert_eq!(emitted[0].seq, 1);
        assert_eq!(emitted[1].seq, 2);
        assert_eq!(
            emitted[2],
            CoreEventEnvelopeDto {
                event: CoreEventDto::ResyncRequired {
                    reason: "stream_lagged".to_owned(),
                },
                seq: 5,
                source: "core",
                vault_epoch: 7,
            }
        );
    }

    #[test]
    fn event_bridge_lost_wakeup_and_disconnect_must_still_emit_synthetic_resync() {
        let (sender, receiver) = EventBridgeQueue::channel(1);
        let (first_started_sender, first_started_receiver) = mpsc::channel();
        let (release_first_sender, release_first_receiver) = mpsc::channel();
        let (emitted_sender, emitted_receiver) = mpsc::channel();

        let worker = thread::spawn(move || {
            run_core_event_bridge_loop(&receiver, |dto| {
                if dto.seq == 1 {
                    let _ = first_started_sender.send(());
                    let _ = release_first_receiver.recv();
                }
                let _ = emitted_sender.send(dto);
            });
        });

        // Deliver seq 1 and pause consumer while emitting so seq 2 fills queue and seq 3 overflows.
        enqueue_bridge_event(
            &sender,
            &CoreEventEnvelope {
                event: CoreEvent::PluginsChanged,
                seq: 1,
                source: MutationSource::Api,
                vault_epoch: 1,
            },
        );
        first_started_receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("worker must start emitting seq 1");

        enqueue_bridge_event(
            &sender,
            &CoreEventEnvelope {
                event: CoreEvent::PluginsChanged,
                seq: 2,
                source: MutationSource::Api,
                vault_epoch: 1,
            },
        );
        enqueue_bridge_event(
            &sender,
            &CoreEventEnvelope {
                event: CoreEvent::PluginsChanged,
                seq: 3,
                source: MutationSource::Api,
                vault_epoch: 1,
            },
        );
        // Disconnect immediately while lagged before releasing consumer.
        drop(sender);
        let _ = release_first_sender.send(());

        let delivered_one = emitted_receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("seq 1 must be delivered");
        let delivered_two = emitted_receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("seq 2 must be delivered before resync");
        let resync = emitted_receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("synthetic resync_required must be emitted even on immediate disconnect");
        assert_eq!(delivered_one.seq, 1);
        assert_eq!(delivered_two.seq, 2);
        assert_eq!(
            resync,
            CoreEventEnvelopeDto {
                event: CoreEventDto::ResyncRequired {
                    reason: "stream_lagged".to_owned(),
                },
                seq: 3,
                source: "core",
                vault_epoch: 1,
            }
        );
        worker.join().expect("bridge worker must exit cleanly");
    }

    #[test]
    fn event_bridge_burst_over_capacity_never_delivers_older_events_after_resync() {
        let (sender, receiver) = EventBridgeQueue::channel(CORE_EVENT_BRIDGE_CAPACITY);
        let total_burst = u64::try_from(CORE_EVENT_BRIDGE_CAPACITY).unwrap_or(256) + 50;
        for seq in 1_u64..=total_burst {
            enqueue_bridge_event(
                &sender,
                &CoreEventEnvelope {
                    event: CoreEvent::PluginsChanged,
                    seq,
                    source: MutationSource::Api,
                    vault_epoch: 3,
                },
            );
        }
        drop(sender);

        let mut emitted = Vec::new();
        run_core_event_bridge_loop(&receiver, |dto| emitted.push(dto));

        assert_eq!(emitted.len(), CORE_EVENT_BRIDGE_CAPACITY + 1);
        let mut previous_seq = 0_u64;
        for envelope in &emitted {
            assert!(
                envelope.seq >= previous_seq,
                "emitted sequence {} regressed below {}",
                envelope.seq,
                previous_seq
            );
            previous_seq = envelope.seq;
        }
        assert!(matches!(
            emitted.last(),
            Some(CoreEventEnvelopeDto {
                event: CoreEventDto::ResyncRequired { ref reason },
                seq,
                vault_epoch: 3,
                ..
            }) if reason == "stream_lagged" && *seq == total_burst
        ));
    }

    #[test]
    fn window_frame_sync_triggers_for_app_window_frame_and_resync_only() {
        assert!(should_sync_window_frame_for_event(
            &CoreEventDto::SettingsChanged {
                bucket: "device",
                keys: vec!["window_frame".to_owned()],
                scope: SettingsScopeDto {
                    kind: "global".to_owned(),
                    name: "app".to_owned(),
                },
            }
        ));
        assert!(should_sync_window_frame_for_event(
            &CoreEventDto::SettingsChanged {
                bucket: "device",
                keys: Vec::new(),
                scope: SettingsScopeDto {
                    kind: "global".to_owned(),
                    name: "global".to_owned(),
                },
            }
        ));
        assert!(should_sync_window_frame_for_event(
            &CoreEventDto::ResyncRequired {
                reason: "stream_lagged".to_owned(),
            }
        ));
        assert!(!should_sync_window_frame_for_event(
            &CoreEventDto::SettingsChanged {
                bucket: "device",
                keys: vec!["auto_start".to_owned()],
                scope: SettingsScopeDto {
                    kind: "global".to_owned(),
                    name: "server".to_owned(),
                },
            }
        ));
        assert!(!should_sync_window_frame_for_event(
            &CoreEventDto::SettingsChanged {
                bucket: "device",
                keys: vec!["window_frame".to_owned()],
                scope: SettingsScopeDto {
                    kind: "plugin".to_owned(),
                    name: "app".to_owned(),
                },
            }
        ));
        assert!(!should_sync_window_frame_for_event(
            &CoreEventDto::PluginsChanged
        ));
    }

    #[test]
    fn debug_log_value_matches_case_insensitively() {
        assert!(commands::is_debug_log_value(Some("debug")));
        assert!(commands::is_debug_log_value(Some("  DEBUG  ")));
        assert!(!commands::is_debug_log_value(Some("info")));
        assert!(!commands::is_debug_log_value(Some("")));
        assert!(!commands::is_debug_log_value(None));
    }

    #[test]
    fn sanitize_stderr_text_neutralizes_control_and_bidi_characters() {
        assert_eq!(
            sanitize_stderr_text("plugin\nforged\rline\x1b[31m\u{202E}bad\0"),
            "plugin forged line [31m bad "
        );
    }

    fn extract_capability_permission_identifier(entry: &Value) -> &str {
        if let Some(identifier) = entry.as_str() {
            return identifier;
        }
        entry
            .as_object()
            .and_then(|object| object.get("identifier"))
            .and_then(Value::as_str)
            .expect(
                "capability permission entry must be a string or an object with string identifier",
            )
    }

    #[test]
    fn default_capability_targets_only_windows_linux_and_android() {
        let capability: Value = serde_json::from_str(include_str!("../capabilities/default.json"))
            .expect("default capability JSON must parse");
        let platforms = capability["platforms"]
            .as_array()
            .expect("default capability must explicitly declare platforms");

        let mut names: Vec<&str> = platforms
            .iter()
            .map(|entry| entry.as_str().expect("platform entry must be a string"))
            .collect();
        names.sort_unstable();

        assert_eq!(names, vec!["android", "linux", "windows"]);

        let permissions = capability["permissions"]
            .as_array()
            .expect("default capability must declare permissions");
        let permission_identifiers: Vec<&str> = permissions
            .iter()
            .map(extract_capability_permission_identifier)
            .collect();
        assert!(
            !permission_identifiers
                .iter()
                .any(|permission| permission.starts_with("clipboard-manager:")),
            "default capability must never grant raw WebView clipboard-manager permissions"
        );
    }

    #[test]
    fn android_manifest_and_file_provider_enforce_security_and_vault_handoff_paths() {
        let manifest = include_str!("../../../platforms/android/AndroidManifest.xml");
        assert!(
            manifest.contains("android:allowBackup=\"false\""),
            "AndroidManifest.xml must disable cloud/ADB backups"
        );
        assert!(
            manifest.contains("androidx.core.content.FileProvider"),
            "AndroidManifest.xml must declare FileProvider for external file handoff"
        );

        let file_paths = include_str!("../../../platforms/android/res/xml/file_paths.xml");
        assert!(
            file_paths.contains("files-path name=\"app_local_files\" path=\".\""),
            "file_paths.xml must expose app-local files directory for FileProvider"
        );
        assert!(
            file_paths.contains("external-files-path name=\"app_external_files\" path=\".\""),
            "file_paths.xml must expose app external files directory for FileProvider"
        );
        assert!(
            manifest.contains("android:windowSoftInputMode=\"adjustResize\""),
            "AndroidManifest.xml must resize viewport when soft keyboard opens"
        );

        let main_activity = include_str!("../../../platforms/android/MainActivity.kt");
        assert!(
            main_activity.contains("WindowInsetsCompat.Type.systemBars()"),
            "MainActivity.kt must apply Android system bar insets"
        );
        assert!(
            main_activity.contains("WindowInsetsCompat.Type.displayCutout()"),
            "MainActivity.kt must apply display cutout insets"
        );
        assert!(
            main_activity.contains("WindowInsetsCompat.Type.ime()"),
            "MainActivity.kt must apply IME keyboard insets"
        );

        let credential_plugin = include_str!("../../../platforms/android/CredentialStorePlugin.kt");
        assert!(
            credential_plugin.contains("\"AndroidKeyStore\""),
            "CredentialStorePlugin.kt must use native AndroidKeyStore"
        );
        assert!(
            credential_plugin.contains("\"AES/GCM/NoPadding\""),
            "CredentialStorePlugin.kt must encrypt credentials with AES-GCM"
        );
        assert!(
            credential_plugin.contains("noBackupFilesDir"),
            "CredentialStorePlugin.kt must store ciphertext strictly in noBackupFilesDir"
        );
        assert!(
            credential_plugin.contains("updateAAD"),
            "CredentialStorePlugin.kt must bind AES-GCM AAD to service, namespace, and account"
        );
    }

    #[test]
    fn tauri_config_targets_minimal_frontend_and_supported_platforms() {
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json must parse");
        assert_eq!(
            config["app"]["windows"][0]["url"],
            Value::String("index.html".into())
        );

        let targets = config["bundle"]["targets"]
            .as_array()
            .expect("bundle.targets must explicitly list supported targets");

        let mut names: Vec<&str> = targets
            .iter()
            .map(|entry| entry.as_str().expect("bundle target must be a string"))
            .collect();
        names.sort_unstable();

        assert_eq!(names, vec!["appimage", "deb", "msi", "nsis", "rpm"]);
        assert_eq!(
            config["app"]["windows"][0]["decorations"],
            Value::Bool(false)
        );
    }

    #[test]
    fn desktop_capability_targets_only_linux_and_windows_with_window_permissions() {
        let capability: Value = serde_json::from_str(include_str!("../capabilities/desktop.json"))
            .expect("desktop capability JSON must parse");
        let platforms = capability["platforms"]
            .as_array()
            .expect("desktop capability must declare platforms");
        let mut names: Vec<&str> = platforms
            .iter()
            .map(|entry| entry.as_str().expect("platform string"))
            .collect();
        names.sort_unstable();
        assert_eq!(names, vec!["linux", "windows"]);

        let permissions = capability["permissions"]
            .as_array()
            .expect("desktop capability must declare permissions");
        let permission_identifiers: Vec<&str> = permissions
            .iter()
            .map(extract_capability_permission_identifier)
            .collect();
        assert!(permission_identifiers.contains(&"core:window:allow-start-dragging"));
        assert!(permission_identifiers.contains(&"core:window:allow-minimize"));
        assert!(permission_identifiers.contains(&"core:window:allow-toggle-maximize"));
        assert!(permission_identifiers.contains(&"core:window:allow-close"));
        assert!(
            !permission_identifiers
                .iter()
                .any(|permission| permission.starts_with("clipboard-manager:")),
            "desktop capability must never grant raw WebView clipboard-manager permissions"
        );
    }

    #[test]
    fn window_frame_mode_defaults_to_custom_and_supports_native_override() {
        let mut global_domains = std::collections::BTreeMap::new();
        assert_eq!(
            commands::platform_window::resolve_window_frame_mode_from_global(&global_domains),
            "custom"
        );

        let mut app_domain = std::collections::BTreeMap::new();
        app_domain.insert("window_frame".into(), Value::String("native".into()));
        global_domains.insert("app".into(), app_domain);
        assert_eq!(
            commands::platform_window::resolve_window_frame_mode_from_global(&global_domains),
            "native"
        );

        let mut custom_domain = std::collections::BTreeMap::new();
        custom_domain.insert("window_frame".into(), Value::String("unknown".into()));
        global_domains.insert("app".into(), custom_domain);
        assert_eq!(
            commands::platform_window::resolve_window_frame_mode_from_global(&global_domains),
            "custom"
        );
    }

    #[test]
    fn disable_app_plugins_env_flag_parses_truthy_and_falsy_values() {
        assert_eq!(
            DISABLE_APP_PLUGINS_ENV_VAR,
            "STRATOMICON_DISABLE_APP_PLUGINS"
        );
        for truthy in ["1", "true", "TRUE", "  True ", "yes", "YES", "on", "ON"] {
            assert!(
                is_truthy_env_flag(Some(truthy)),
                "expected `{truthy}` to evaluate truthy"
            );
            assert_eq!(
                resolve_excluded_core_plugins(Some(truthy)),
                &[EXCLUDE_REQUIRED_CORE_PLUGINS],
                "truthy flag `{truthy}` must exclude required core plugins"
            );
        }

        for falsy in [
            None,
            Some(""),
            Some("   "),
            Some("0"),
            Some("false"),
            Some("no"),
            Some("off"),
            Some("other"),
        ] {
            assert!(
                !is_truthy_env_flag(falsy),
                "expected `{falsy:?}` to evaluate falsy"
            );
            assert!(
                resolve_excluded_core_plugins(falsy).is_empty(),
                "falsy flag `{falsy:?}` must not exclude core plugins"
            );
        }
    }

    #[test]
    fn load_verified_core_plugins_recovers_automatically_from_tampered_materialized_bundle() {
        let storage_root = unique_temp_dir("bundle-heal");
        let directory = materialize_embedded_core_plugins(&storage_root, false)
            .expect("materialize embedded bundle");
        std::fs::write(directory.join("app-docs").join("plugin.nom"), b"corrupted")
            .expect("corrupt cached manifest");

        let source = CorePluginsSource::MaterializedBundle {
            directory,
            storage_root: storage_root.clone(),
        };
        let whitelist = build_core_plugin_whitelist().expect("compiled whitelist");
        let state = AppState::new(RuntimeMode::LocalVault);
        let report = load_verified_core_plugins(&state, &source, &whitelist, &[])
            .expect("self-healing materialized core plugin load must succeed");
        assert_eq!(
            report.loaded_ids.len(),
            crate::core_plugins::CORE_PLUGIN_IDS.len()
        );
        assert_eq!(report.rejected, Vec::new());

        let _ = std::fs::remove_dir_all(&storage_root);
    }

    #[test]
    fn load_verified_core_plugins_recovers_when_plugin_dir_or_manifest_is_deleted() {
        let storage_root = unique_temp_dir("bundle-heal-deleted");
        let directory = materialize_embedded_core_plugins(&storage_root, false)
            .expect("materialize embedded bundle");

        // Case 1: delete an entire mandatory Core plugin directory while .bundle-ready stays intact.
        std::fs::remove_dir_all(directory.join("app-docs")).expect("remove app-docs dir");

        let source = CorePluginsSource::MaterializedBundle {
            directory: directory.clone(),
            storage_root: storage_root.clone(),
        };
        let whitelist = build_core_plugin_whitelist().expect("compiled whitelist");
        let state = AppState::new(RuntimeMode::LocalVault);
        let report = load_verified_core_plugins(&state, &source, &whitelist, &[])
            .expect("self-healing materialized core plugin load must succeed");
        assert_eq!(
            report.loaded_ids.len(),
            crate::core_plugins::CORE_PLUGIN_IDS.len(),
            "all Core plugins must reload after deleting app-docs directory"
        );
        assert!(
            report.loaded_ids.iter().any(|id| id == "app-docs"),
            "app-docs must be restored and loaded"
        );
        assert_eq!(report.rejected, Vec::new());

        // Case 2: delete only app-docs/plugin.nom while running with EXCLUDE_REQUIRED_CORE_PLUGINS.
        std::fs::remove_file(directory.join("app-docs").join("plugin.nom"))
            .expect("remove app-docs manifest");
        let excluded_state = AppState::new(RuntimeMode::LocalVault);
        let excluded_report = load_verified_core_plugins(
            &excluded_state,
            &source,
            &whitelist,
            &[EXCLUDE_REQUIRED_CORE_PLUGINS],
        )
        .expect("self-healing under EXCLUDE_REQUIRED_CORE_PLUGINS must succeed");
        assert_eq!(excluded_report.rejected, Vec::new());
        assert!(
            directory.join("app-docs").join("plugin.nom").is_file(),
            "deleted plugin.nom must be restored even when required plugins are excluded"
        );

        let _ = std::fs::remove_dir_all(&storage_root);
    }

    #[test]
    fn runtime_directories_override_isolates_release_from_dev_and_validates_env_override() {
        let release_override = resolve_runtime_directories_override(None, false, false);
        let expected_cache = if cfg!(windows) {
            PathBuf::from("$LOCALDATA/stratomicon/cache")
        } else {
            PathBuf::from("$CACHE/stratomicon")
        };
        assert_eq!(
            release_override,
            Some(AppDirectoriesOverride::Directories(AppDirectoryOverrides {
                cache: Some(expected_cache),
                config: Some(PathBuf::from("$CONFIG/stratomicon")),
                data: Some(PathBuf::from("$DATA/stratomicon")),
                local_data: Some(PathBuf::from("$LOCALDATA/stratomicon")),
                log: Some(PathBuf::from("$LOCALDATA/stratomicon/logs")),
            })),
            "desktop release builds must isolate production XDG directories from dev.stratomicon.app"
        );

        assert_eq!(
            resolve_runtime_directories_override(None, true, false),
            None,
            "desktop debug builds must keep dev.stratomicon.app storage separate from installed release"
        );
        assert_eq!(
            resolve_runtime_directories_override(None, false, true),
            None,
            "Android release builds must keep native app sandbox storage"
        );
        assert_eq!(
            resolve_runtime_directories_override(None, true, true),
            None,
            "Android debug builds must keep native app sandbox storage"
        );

        let custom_dir = std::env::temp_dir().join("stratomicon-custom-profile");
        let custom_str = custom_dir.to_string_lossy().into_owned();
        assert_eq!(
            resolve_runtime_directories_override(Some(&format!("  {custom_str}  ")), true, false),
            Some(AppDirectoriesOverride::Root(custom_dir.clone())),
            "explicit absolute STRATOMICON_DATA_DIR must override debug storage root"
        );
        assert_eq!(
            resolve_runtime_directories_override(Some(&custom_str), false, false),
            Some(AppDirectoriesOverride::Root(custom_dir)),
            "explicit absolute STRATOMICON_DATA_DIR must override release storage root"
        );

        let traversal = std::env::temp_dir()
            .join("..")
            .join("escape")
            .to_string_lossy()
            .into_owned();
        let control_injected = format!("{custom_str}\0evil");
        let newline_injected = format!("{custom_str}\nevil");
        let bidi_injected = format!("{custom_str}\u{202E}evil");
        for invalid in [
            "",
            "   ",
            "relative/profile",
            traversal.as_str(),
            control_injected.as_str(),
            newline_injected.as_str(),
            bidi_injected.as_str(),
        ] {
            assert_eq!(
                resolve_runtime_directories_override(Some(invalid), true, false),
                None,
                "invalid STRATOMICON_DATA_DIR `{invalid:?}` must fall back cleanly in debug mode"
            );
            assert_eq!(
                resolve_runtime_directories_override(Some(invalid), false, false),
                release_override,
                "invalid STRATOMICON_DATA_DIR `{invalid:?}` must fall back to release isolation"
            );
        }
    }

    #[test]
    fn workspace_core_plugins_lookup_is_restricted_to_desktop_debug_builds() {
        assert!(should_use_workspace_core_plugins(true, false));
        assert!(!should_use_workspace_core_plugins(false, false));
        assert!(!should_use_workspace_core_plugins(true, true));
        assert!(!should_use_workspace_core_plugins(false, true));
    }

    #[test]
    fn configure_runtime_context_applies_dev_title_release_isolation_and_linux_media_csp() {
        let mut debug_config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json"))
                .expect("tauri.conf.json must deserialize into tauri::Config");
        configure_runtime_context(&mut debug_config, None, true, false, false);
        assert_eq!(debug_config.app.app_directories_override, None);
        assert_eq!(debug_config.app.windows[0].title, "Stratomicon (Dev)");
        let non_linux_csp = debug_config
            .app
            .security
            .csp
            .as_ref()
            .expect("non-linux CSP")
            .to_string();
        assert!(
            !non_linux_csp.contains(LINUX_MEDIA_STREAM_CSP_SOURCE),
            "non-Linux CSP must not include loopback media-src: {non_linux_csp}"
        );

        let mut release_config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json"))
                .expect("tauri.conf.json must deserialize into tauri::Config");
        configure_runtime_context(&mut release_config, None, false, false, true);
        assert!(
            release_config.app.app_directories_override.is_some(),
            "release desktop build must apply isolated storage directories"
        );
        assert_eq!(release_config.app.windows[0].title, "Stratomicon");
        let linux_csp = release_config
            .app
            .security
            .csp
            .as_ref()
            .expect("linux CSP")
            .to_string();
        for directive in linux_csp.split(';').map(str::trim) {
            if directive.starts_with("media-src ") {
                assert!(
                    directive.contains(LINUX_MEDIA_STREAM_CSP_SOURCE),
                    "Linux media-src must include loopback media origin: {directive}"
                );
            } else {
                assert!(
                    !directive.contains(LINUX_MEDIA_STREAM_CSP_SOURCE),
                    "Non-media directive must not include loopback origin: {directive}"
                );
            }
        }
    }

    #[test]
    fn initialize_settings_at_path_replaces_corrupt_or_legacy_file_and_persists_subsequent_writes()
    {
        let root = unique_temp_dir("corrupt-settings-reset");
        let vault_dir = root.join("vault");
        std::fs::create_dir_all(&vault_dir).expect("create temp vault dir");

        let oversized = vec![b'x'; MAX_LOCAL_SETTINGS_FILE_BYTES + 1];
        let legacy_nom = concat!(
            "NOM 1.0.0\n\n",
            "config acYf4gwl1i 2026-12-25T17:26:56Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n",
            "}\n",
        );
        let wrong_bucket = r#"{"schemaVersion":1,"bucket":"vault_local","global":{},"plugins":{}}"#;
        let corrupt_cases: [(&str, &[u8]); 6] = [
            ("legacy_nom_in_json", legacy_nom.as_bytes()),
            ("empty_file", b""),
            ("invalid_json", b"{ broken"),
            ("invalid_utf8", &[0xff, 0xfe, 0x00]),
            ("wrong_bucket", wrong_bucket.as_bytes()),
            ("oversized", &oversized),
        ];

        for (label, bytes) in corrupt_cases {
            let case_dir = root.join(label);
            std::fs::create_dir_all(&case_dir).expect("create case dir");
            let settings_path = case_dir.join(LOCAL_SETTINGS_FILE_NAME);
            std::fs::write(&settings_path, bytes).expect("seed corrupt settings.json");

            let state = AppState::new(RuntimeMode::LocalVault);
            assert!(
                initialize_settings_at_path(&state, &settings_path),
                "corrupt case `{label}` must be replaced with a fresh empty settings.json"
            );

            let disk_after_reset = std::fs::read_to_string(&settings_path)
                .expect("read reset settings.json from disk");
            let parsed_disk: Value = serde_json::from_str(&disk_after_reset)
                .expect("reset settings.json must be valid JSON");
            assert_eq!(
                parsed_disk["schemaVersion"],
                Value::from(SETTINGS_JSON_SCHEMA_VERSION),
                "reset settings.json for `{label}` must declare schemaVersion {SETTINGS_JSON_SCHEMA_VERSION}"
            );
            assert_eq!(
                parsed_disk["tier"],
                Value::String("device".to_owned()),
                "reset settings.json for `{label}` must declare tier device"
            );
            let snapshot = state.core().get_settings().expect("get reset settings");
            assert_eq!(
                snapshot.device_path.as_deref(),
                Some(settings_path.to_string_lossy().as_ref()),
                "device_path must stay attached after reset for `{label}`"
            );

            // Global settings and vault selection must now persist to disk across reloads.
            let _ = state
                .core()
                .settings_set(SettingsSetRequestDto {
                    bucket: "device".to_owned(),
                    expected_vault_epoch: None,
                    key: "theme".to_owned(),
                    scope: SettingsScopeDto {
                        kind: "global".to_owned(),
                        name: "global".to_owned(),
                    },
                    value: Value::String("light".to_owned()),
                })
                .expect("persist global.theme after reset");
            let vault_str = vault_dir.to_string_lossy().into_owned();
            let _ = state
                .core()
                .open_vault(&vault_str, false)
                .expect("open vault after reset");

            let reloaded = AppState::new(RuntimeMode::LocalVault);
            assert!(
                initialize_settings_at_path(&reloaded, &settings_path),
                "reloading persisted settings.json after reset must succeed for `{label}`"
            );
            let reloaded_settings = reloaded
                .core()
                .get_settings()
                .expect("get reloaded settings");
            assert_eq!(
                reloaded_settings.effective.global["global"]["theme"],
                Value::String("light".to_owned()),
                "global.theme must survive restart after reset for `{label}`"
            );
            let registry = reloaded
                .core()
                .list_vaults()
                .expect("list persisted vaults");
            assert_eq!(
                registry.vaults.len(),
                1,
                "opened vault must survive restart after reset for `{label}`"
            );
            assert!(
                registry.active_vault_id.is_some(),
                "active vault must survive restart after reset for `{label}`"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn initialize_settings_at_path_refuses_to_remove_directory_or_symlink() {
        let root = unique_temp_dir("corrupt-settings-symlink-guard");
        let blocking_dir = root.join("dir-as-settings");
        std::fs::create_dir_all(&blocking_dir).expect("create blocking dir");

        let state = AppState::new(RuntimeMode::LocalVault);
        assert!(
            !initialize_settings_at_path(&state, &blocking_dir),
            "directory at settings_path must fail without deleting directory"
        );
        assert!(blocking_dir.is_dir(), "directory must remain untouched");

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let target_file = root.join("target.json");
            std::fs::write(&target_file, "corrupt target content").expect("write target");
            let live_link = root.join("live-link.json");
            symlink(&target_file, &live_link).expect("create live symlink");

            let link_state = AppState::new(RuntimeMode::LocalVault);
            assert!(
                !initialize_settings_at_path(&link_state, &live_link),
                "live symlink at settings_path must fail without replacing symlink or target"
            );
            assert!(
                std::fs::symlink_metadata(&live_link)
                    .expect("symlink metadata")
                    .file_type()
                    .is_symlink(),
                "live symlink must remain untouched"
            );
            assert_eq!(
                std::fs::read_to_string(&target_file).expect("read untouched target"),
                "corrupt target content"
            );

            let dangling_link = root.join("dangling-link.json");
            symlink(root.join("missing.json"), &dangling_link).expect("create dangling symlink");
            let dangling_state = AppState::new(RuntimeMode::LocalVault);
            assert!(
                !initialize_settings_at_path(&dangling_state, &dangling_link),
                "dangling symlink at settings_path must fail without deleting symlink"
            );
            assert!(
                std::fs::symlink_metadata(&dangling_link)
                    .expect("dangling metadata")
                    .file_type()
                    .is_symlink(),
                "dangling symlink must remain untouched"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn initialize_settings_with_storage_root_isolates_vault_runtime_state_even_if_settings_fails() {
        let root = unique_temp_dir("fallback-local-data-dir");
        let storage_root = root.join("app-data");
        let blocking_settings_dir = storage_root.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_dir = root.join("onedrive-vault");
        std::fs::create_dir_all(&blocking_settings_dir).expect("create blocking settings dir");
        std::fs::create_dir_all(&vault_dir).expect("create vault dir");

        let state = AppState::new(RuntimeMode::LocalVault);
        assert!(
            !initialize_settings_with_storage_root(&state, &storage_root, &blocking_settings_dir),
            "directory at settings.json must fail settings attachment"
        );
        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
            .expect("open vault after settings failure");

        assert!(
            !vault_dir
                .join(".stratomicon")
                .join("index.sqlite3")
                .exists(),
            "SQLite index must never fall back into <vault_root>/.stratomicon/"
        );
        assert!(
            storage_root.join("vaults").is_dir(),
            "runtime state must be created under <app_local_data_dir>/vaults/"
        );

        let _ = state.core().close_vault();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn bootstrap_mirrors_core_whitelist_rejections_corrupt_settings_and_dev_plugin_failures_to_logs(
    ) {
        use stratomicon_core::RejectedCorePlugin;

        let root = unique_temp_dir("bootstrap-log-mirror");
        std::fs::create_dir_all(&root).expect("create temp root");
        let state = AppState::new(RuntimeMode::LocalVault);
        let logging_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "logging".to_owned(),
        };
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "enabled".to_owned(),
                scope: logging_scope.clone(),
                value: Value::Bool(true),
            })
            .expect("enable logging");
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "level".to_owned(),
                scope: logging_scope.clone(),
                value: Value::String("info".to_owned()),
            })
            .expect("set info level");

        // 1. Core plugin whitelist rejection mirrors into LogStore under Plugin subsystem.
        let rejected_report = CorePluginLoadReport {
            loaded_ids: Vec::new(),
            rejected: vec![RejectedCorePlugin {
                detail: "SHA-256 digest mismatch for app-docs.".to_owned(),
                plugin_id: "app-docs".to_owned(),
                reason_code: "core_plugin_hash_mismatch",
            }],
        };
        record_core_plugin_load_diagnostics(&state, &Ok(rejected_report));

        // 2. Desktop --dev-plugin load failure mirrors into LogStore without leaking OS path.
        #[cfg(not(target_os = "android"))]
        {
            let missing_dev_dir = root.join("secret-dev-checkout-dir");
            assert!(!configure_dev_plugins_for_state(
                &state,
                std::slice::from_ref(&missing_dev_dir),
                false,
            ));
        }

        // Verify pre-reset startup security logs before corrupt settings.json replaces device
        // settings (which resets `logging.enabled = false` and clears the log buffer by spec).
        let pre_reset_logs = state.core().get_logs().expect("read pre-reset logs");
        assert!(
            pre_reset_logs.lines.iter().any(|line| {
                line.event.as_deref() == Some("plugin.core_whitelist.rejected")
                    && line.level == Some("error")
                    && line.fields.get("plugin_id").map(String::as_str) == Some("app-docs")
                    && line.fields.get("reason_code").map(String::as_str)
                        == Some("core_plugin_hash_mismatch")
            }),
            "core plugin whitelist rejection must mirror into LogStore: {:?}",
            pre_reset_logs.lines
        );
        #[cfg(not(target_os = "android"))]
        assert!(
            pre_reset_logs.lines.iter().any(|line| {
                line.event.as_deref() == Some("plugin.dev.load_failed")
                    && line.level == Some("warn")
            }),
            "dev-plugin load failure must mirror into LogStore: {:?}",
            pre_reset_logs.lines
        );

        // 3. Corrupt settings.json reset + failing-to-remove directory error mirror into LogStore.
        let corrupt_path = root.join(LOCAL_SETTINGS_FILE_NAME);
        std::fs::write(&corrupt_path, b"{ broken json").expect("seed corrupt settings.json");
        let _ = initialize_settings_at_path(&state, &corrupt_path);
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "enabled".to_owned(),
                scope: logging_scope.clone(),
                value: Value::Bool(true),
            })
            .expect("re-enable logging");
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "level".to_owned(),
                scope: logging_scope,
                value: Value::String("warn".to_owned()),
            })
            .expect("set warn level");
        let blocking_dir = root.join("settings-as-dir");
        std::fs::create_dir_all(&blocking_dir).expect("create blocking dir");
        assert!(!initialize_settings_at_path(&state, &blocking_dir));

        let logs = state.core().get_logs().expect("read logs");
        assert!(
            logs.lines
                .iter()
                .any(|line| line.event.as_deref() == Some("settings.init_failed")),
            "settings init failure must mirror into LogStore: {:?}",
            logs.lines
        );
        for line in &logs.lines {
            assert!(
                !line.text.contains("secret-dev-checkout-dir"),
                "bootstrap logs must not leak raw OS paths: {}",
                line.text
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn shutdown_for_exit_unsubscribes_all_app_listeners_and_joins_event_bridge_thread() {
        use std::sync::atomic::AtomicBool;
        use stratomicon_core::MAX_EVENT_SUBSCRIBERS;

        struct ThreadExitSentinel(Arc<AtomicBool>);

        impl Drop for ThreadExitSentinel {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
            }
        }

        let state = AppState::new(RuntimeMode::LocalVault);
        let thread_exited = Arc::new(AtomicBool::new(false));
        let (delivered_sender, delivered_receiver) = mpsc::channel();
        let sentinel = ThreadExitSentinel(Arc::clone(&thread_exited));

        assert!(
            start_core_event_bridge_with_emitter(&state, move |envelope| {
                let _keep_alive = &sentinel;
                let _ = delivered_sender.send(envelope);
            }),
            "event bridge must start and subscribe cleanly"
        );

        // Emit one event through CoreApi to confirm the bridge thread is actively running.
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "tab_width".to_owned(),
                scope: SettingsScopeDto {
                    kind: "global".to_owned(),
                    name: "editor".to_owned(),
                },
                value: Value::from(2),
            })
            .expect("settings change emits CoreEvent");
        let received = delivered_receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("event bridge must forward live CoreEvent");
        assert!(matches!(
            received.event,
            CoreEventDto::SettingsChanged { .. }
        ));
        assert!(
            !thread_exited.load(Ordering::Acquire),
            "event bridge thread must remain alive before shutdown_for_exit"
        );

        state.shutdown_for_exit();
        assert!(
            thread_exited.load(Ordering::Acquire),
            "shutdown_for_exit must unsubscribe, close the queue, and synchronously join stratomicon-event-bridge"
        );

        // Registering MAX_EVENT_SUBSCRIBERS fresh subscribers succeeds iff 0 subscriptions remain.
        let mut core = state.core().lock_core().expect("lock core after shutdown");
        let mut probe_ids = Vec::with_capacity(MAX_EVENT_SUBSCRIBERS);
        for _ in 0..MAX_EVENT_SUBSCRIBERS {
            let subscription_id = core.subscribe_events(Arc::new(|_| {})).expect(
                "zero leaked subscriptions must leave all MAX_EVENT_SUBSCRIBERS slots free",
            );
            probe_ids.push(subscription_id);
        }
        assert!(
            matches!(
                core.subscribe_events(Arc::new(|_| {})),
                Err(CoreError::EventSubscriberLimitExceeded { .. })
            ),
            "cap must still trigger at MAX_EVENT_SUBSCRIBERS + 1"
        );
        for subscription_id in probe_ids {
            assert!(core.unsubscribe_events(subscription_id));
        }
    }
}
