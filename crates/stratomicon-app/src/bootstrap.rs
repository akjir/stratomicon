// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri v2 runtime context setup, storage isolation, Core plugin verification,
//! event bridge wiring, and embedded desktop server startup.

use std::collections::BTreeMap;
use std::env;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::Arc;
use std::thread;

use stratomicon_core::{
    CoreEventEnvelope, CorePluginLoadReport, CorePluginWhitelist, CONFIG_FILE_NAME,
    EXCLUDE_REQUIRED_CORE_PLUGINS,
};
#[cfg(not(target_os = "android"))]
use stratomicon_core::{LogLevel, LogSubsystem};
use stratomicon_library::{is_forbidden_control_or_bidi, is_truthy_env_flag};
use stratomicon_protocol::CoreEventDto;
use tauri::utils::config::{AppDirectoriesOverride, AppDirectoryOverrides};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(not(target_os = "android"))]
use tauri::{PhysicalPosition, PhysicalSize, Position, Size};

use crate::commands;
use crate::core_plugins::{build_core_plugin_whitelist, materialize_embedded_core_plugins};
use crate::dto::CoreEventEnvelopeDto;
use crate::error::IpcError;
use crate::ipc::AppState;
#[cfg(not(target_os = "android"))]
use crate::window_state::{
    resolve_restored_placement, scale_factor_to_percent, MonitorRect, WindowStartupState,
    WINDOW_STATE_FILE_NAME,
};
use crate::CORE_EVENT_IPC_CHANNEL;

/// Environment variable overriding the active `config.nom` file path.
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

/// Canonical XDG and local application directory name used by installed desktop release builds.
const RELEASE_STORAGE_DIRECTORY_NAME: &str = "stratomicon";

/// Synthetic resync reason emitted when the bounded Tauri IPC event bridge drops events on bursts.
const STREAM_LAGGED_RESYNC_REASON: &str = "stream_lagged";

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

/// Lock-free lag tracker signaling overflow in the bounded Tauri IPC event bridge.
struct EventBridgeLagState {
    lagged: AtomicBool,
    latest_sequence: AtomicU64,
    latest_vault_epoch: AtomicU64,
}

impl EventBridgeLagState {
    /// Creates an idle event bridge lag tracker.
    const fn new() -> Self {
        Self {
            lagged: AtomicBool::new(false),
            latest_sequence: AtomicU64::new(0),
            latest_vault_epoch: AtomicU64::new(0),
        }
    }

    /// Builds a synthetic `resync_required` (`reason: "stream_lagged"`) envelope at the latest cursor.
    fn build_resync_envelope(
        &self,
        last_sequence: u64,
        last_vault_epoch: u64,
    ) -> CoreEventEnvelopeDto {
        let seq = self
            .latest_sequence
            .load(Ordering::Acquire)
            .max(last_sequence);
        let vault_epoch = self
            .latest_vault_epoch
            .load(Ordering::Acquire)
            .max(last_vault_epoch);
        CoreEventEnvelopeDto {
            event: CoreEventDto::ResyncRequired {
                reason: STREAM_LAGGED_RESYNC_REASON.to_owned(),
            },
            seq,
            source: "core",
            vault_epoch,
        }
    }

    /// Flags that at least one domain event was dropped because the bounded bridge channel was full.
    fn mark_lagged(&self) {
        self.lagged.store(true, Ordering::Release);
    }

    /// Records the latest observed event sequence and vault epoch monotonically.
    fn record_cursor(&self, sequence: u64, vault_epoch: u64) {
        self.latest_sequence.fetch_max(sequence, Ordering::AcqRel);
        self.latest_vault_epoch
            .fetch_max(vault_epoch, Ordering::AcqRel);
    }

    /// Atomically consumes and clears the lag flag, returning true when a synthetic resync is required.
    fn take_lagged(&self) -> bool {
        self.lagged.swap(false, Ordering::AcqRel)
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
    );
    context
}

/// Loads `config.nom` during startup and applies the configured desktop window frame.
pub(crate) fn initialize_config(app_handle: &AppHandle) {
    let config_path = resolve_config_path(app_handle);
    let state = app_handle.state::<AppState>();
    if let Err(error) = state.core().configure_config_path(&config_path) {
        let sanitized_error = sanitize_stderr_text(&error.to_string());
        eprintln!("[warn][core] Failed to initialize config.nom: {sanitized_error}");
        return;
    }

    commands::platform_window::apply_configured_window_frame(app_handle, state.inner());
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
/// syncing desktop `app.window_frame` native decorations on `config_changed` events.
pub(crate) fn initialize_core_event_bridge(app_handle: &AppHandle) {
    let state = app_handle.state::<AppState>();
    let emitter = app_handle.clone();
    let (sender, receiver) = mpsc::sync_channel::<CoreEventEnvelopeDto>(CORE_EVENT_BRIDGE_CAPACITY);
    let lag_state = Arc::new(EventBridgeLagState::new());
    let worker_lag_state = Arc::clone(&lag_state);

    if let Err(error) = thread::Builder::new()
        .name("stratomicon-event-bridge".to_owned())
        .spawn(move || {
            run_core_event_bridge_loop(&receiver, &worker_lag_state, |envelope| {
                #[cfg(not(target_os = "android"))]
                if should_sync_window_frame_for_event(&envelope.event) {
                    let app_state = emitter.state::<AppState>();
                    commands::platform_window::apply_configured_window_frame(
                        &emitter,
                        app_state.inner(),
                    );
                }
                let _ = emitter.emit(CORE_EVENT_IPC_CHANNEL, envelope);
            });
        })
    {
        let sanitized_error = sanitize_stderr_text(&error.to_string());
        eprintln!(
            "[warn][transport] Failed to spawn Tauri IPC event bridge thread: {sanitized_error}"
        );
        return;
    }

    let callback = Arc::new(move |envelope: &CoreEventEnvelope| {
        enqueue_bridge_event(&sender, &lag_state, envelope);
    });
    if let Err(error) = state.core().subscribe_events(callback) {
        let sanitized_error = sanitize_stderr_text(&error.to_string());
        eprintln!(
            "[warn][transport] Failed to subscribe Tauri IPC core event bridge: {sanitized_error}"
        );
    }
}

/// Discovers and loads bundled Core plugins strictly verified against the compiled SHA-256 whitelist.
pub(crate) fn initialize_core_plugins(app_handle: &AppHandle) {
    let Some(source) = resolve_core_plugins_source(app_handle) else {
        commands::log_debug("plugin", "No bundled core plugins directory found.");
        return;
    };
    let whitelist = match build_core_plugin_whitelist() {
        Ok(list) => list,
        Err(error) => {
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!(
                "[error][plugin] Failed to construct compiled core plugin whitelist: {sanitized_error}"
            );
            return;
        }
    };
    let disable_flag = env::var(DISABLE_APP_PLUGINS_ENV_VAR).ok();
    let excluded_plugins = resolve_excluded_core_plugins(disable_flag.as_deref());
    let state = app_handle.state::<AppState>();
    if !excluded_plugins.is_empty() {
        eprintln!(
            "[info][plugin] Skipping bundled core plugins matching `{EXCLUDE_REQUIRED_CORE_PLUGINS}` because {DISABLE_APP_PLUGINS_ENV_VAR} is set."
        );
    }
    match load_verified_core_plugins(state.inner(), &source, &whitelist, excluded_plugins) {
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
                eprintln!(
                    "[error][plugin] Rejected bundled core plugin `{sanitized_id}` ({sanitized_reason}): {sanitized_detail}"
                );
            }
        }
        Err(error) => {
            let sanitized_error = sanitize_stderr_text(&error.to_string());
            eprintln!("[warn][plugin] Failed to load bundled core plugins: {sanitized_error}");
        }
    }
}

/// Starts the embedded desktop HTTP and MCP server if `server.auto_start` is true in `config.nom`.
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

/// Applies isolated storage directories and desktop development window branding before Tauri starts.
fn configure_runtime_context(
    config: &mut tauri::Config,
    data_dir_override: Option<&str>,
    is_debug_build: bool,
    is_android: bool,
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
}

/// Drains up to [`CORE_EVENT_BRIDGE_CAPACITY`] immediately buffered events without blocking.
fn drain_ready_bridge_events<F>(
    receiver: &Receiver<CoreEventEnvelopeDto>,
    last_sequence: &mut u64,
    last_vault_epoch: &mut u64,
    emit_envelope: &mut F,
) where
    F: FnMut(CoreEventEnvelopeDto),
{
    for _ in 0..CORE_EVENT_BRIDGE_CAPACITY {
        let Ok(envelope) = receiver.try_recv() else {
            break;
        };
        *last_sequence = (*last_sequence).max(envelope.seq);
        *last_vault_epoch = (*last_vault_epoch).max(envelope.vault_epoch);
        emit_envelope(envelope);
    }
}

/// Pushes one core event DTO onto the bounded bridge channel, flagging overflow on `Full`.
fn enqueue_bridge_event(
    sender: &SyncSender<CoreEventEnvelopeDto>,
    lag_state: &EventBridgeLagState,
    envelope: &CoreEventEnvelope,
) {
    lag_state.record_cursor(envelope.seq, envelope.vault_epoch);
    let dto = CoreEventEnvelopeDto::from(envelope.clone());
    if matches!(sender.try_send(dto), Err(TrySendError::Full(_))) {
        lag_state.mark_lagged();
    }
}

/// Loads Core plugins from `source`, force-rematerializing once when a cached bundle was corrupted.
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
    let needs_refresh = match &first_attempt {
        Ok(report) => !report.rejected.is_empty(),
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

/// Resolves the platform local application storage root with a temp-directory fallback.
fn resolve_app_storage_root(app_handle: &AppHandle) -> PathBuf {
    app_handle
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| env::temp_dir().join("stratomicon"))
}

/// Resolves the active `config.nom` path from env override or platform local app data directory.
fn resolve_config_path(app_handle: &AppHandle) -> PathBuf {
    if let Ok(override_path) = env::var(CONFIG_PATH_ENV_VAR) {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    resolve_app_storage_root(app_handle).join(CONFIG_FILE_NAME)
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
    Some(AppDirectoriesOverride::Directories(AppDirectoryOverrides {
        cache: Some(PathBuf::from(format!(
            "$CACHE/{RELEASE_STORAGE_DIRECTORY_NAME}"
        ))),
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
/// (`reason: "stream_lagged"`) envelope whenever `lag_state` indicates channel overflow.
fn run_core_event_bridge_loop<F>(
    receiver: &Receiver<CoreEventEnvelopeDto>,
    lag_state: &EventBridgeLagState,
    mut emit_envelope: F,
) where
    F: FnMut(CoreEventEnvelopeDto),
{
    let mut last_sequence = 0_u64;
    let mut last_vault_epoch = 0_u64;
    while let Ok(first_envelope) = receiver.recv() {
        last_sequence = last_sequence.max(first_envelope.seq);
        last_vault_epoch = last_vault_epoch.max(first_envelope.vault_epoch);
        emit_envelope(first_envelope);
        drain_ready_bridge_events(
            receiver,
            &mut last_sequence,
            &mut last_vault_epoch,
            &mut emit_envelope,
        );
        if lag_state.take_lagged() {
            let resync = lag_state.build_resync_envelope(last_sequence, last_vault_epoch);
            last_sequence = last_sequence.max(resync.seq);
            last_vault_epoch = last_vault_epoch.max(resync.vault_epoch);
            emit_envelope(resync);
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
        CoreEventDto::ConfigChanged { keys, scope } => {
            if keys.is_empty() {
                return true;
            }
            (scope.kind == "module" || scope.kind == "section")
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
    use serde_json::Value;
    use stratomicon_core::{CoreEvent, MutationSource, RuntimeMode};
    use stratomicon_protocol::ConfigScopeDto;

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
        let (sender, receiver) = mpsc::sync_channel::<CoreEventEnvelopeDto>(2);
        let lag_state = EventBridgeLagState::new();

        for seq in 1_u64..=5_u64 {
            let envelope = CoreEventEnvelope {
                event: CoreEvent::PluginsChanged,
                seq,
                source: MutationSource::Api,
                vault_epoch: 7,
            };
            enqueue_bridge_event(&sender, &lag_state, &envelope);
        }
        drop(sender);

        let mut emitted = Vec::new();
        run_core_event_bridge_loop(&receiver, &lag_state, |dto| emitted.push(dto));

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
    fn window_frame_sync_triggers_for_app_window_frame_and_raw_config_save_only() {
        assert!(should_sync_window_frame_for_event(
            &CoreEventDto::ConfigChanged {
                keys: vec!["window_frame".to_owned()],
                scope: ConfigScopeDto {
                    kind: "module".to_owned(),
                    name: "app".to_owned(),
                },
            }
        ));
        assert!(should_sync_window_frame_for_event(
            &CoreEventDto::ConfigChanged {
                keys: vec!["window_frame".to_owned()],
                scope: ConfigScopeDto {
                    kind: "section".to_owned(),
                    name: "app".to_owned(),
                },
            }
        ));
        assert!(should_sync_window_frame_for_event(
            &CoreEventDto::ConfigChanged {
                keys: Vec::new(),
                scope: ConfigScopeDto {
                    kind: "module".to_owned(),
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
            &CoreEventDto::ConfigChanged {
                keys: vec!["auto_start".to_owned()],
                scope: ConfigScopeDto {
                    kind: "module".to_owned(),
                    name: "server".to_owned(),
                },
            }
        ));
        assert!(!should_sync_window_frame_for_event(
            &CoreEventDto::ConfigChanged {
                keys: vec!["window_frame".to_owned()],
                scope: ConfigScopeDto {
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
        let mut modules = std::collections::BTreeMap::new();
        assert_eq!(
            commands::platform_window::resolve_window_frame_mode_from_modules(&modules),
            "custom"
        );

        let mut app_section = std::collections::BTreeMap::new();
        app_section.insert("window_frame".into(), Value::String("native".into()));
        modules.insert("app".into(), app_section);
        assert_eq!(
            commands::platform_window::resolve_window_frame_mode_from_modules(&modules),
            "native"
        );

        let mut custom_section = std::collections::BTreeMap::new();
        custom_section.insert("window_frame".into(), Value::String("unknown".into()));
        modules.insert("app".into(), custom_section);
        assert_eq!(
            commands::platform_window::resolve_window_frame_mode_from_modules(&modules),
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
    fn runtime_directories_override_isolates_release_from_dev_and_validates_env_override() {
        let release_override = resolve_runtime_directories_override(None, false, false);
        assert_eq!(
            release_override,
            Some(AppDirectoriesOverride::Directories(AppDirectoryOverrides {
                cache: Some(PathBuf::from("$CACHE/stratomicon")),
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
    fn configure_runtime_context_applies_dev_title_and_release_directory_isolation() {
        let mut debug_config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json"))
                .expect("tauri.conf.json must deserialize into tauri::Config");
        configure_runtime_context(&mut debug_config, None, true, false);
        assert_eq!(debug_config.app.app_directories_override, None);
        assert_eq!(debug_config.app.windows[0].title, "Stratomicon (Dev)");

        let mut release_config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json"))
                .expect("tauri.conf.json must deserialize into tauri::Config");
        configure_runtime_context(&mut release_config, None, false, false);
        assert!(
            release_config.app.app_directories_override.is_some(),
            "release desktop build must apply isolated storage directories"
        );
        assert_eq!(release_config.app.windows[0].title, "Stratomicon");
    }
}
