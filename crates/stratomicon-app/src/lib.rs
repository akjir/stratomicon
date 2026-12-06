// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri v2 shell for Stratomicon on Windows, Linux, and Android.

#![forbid(unsafe_code)]

pub mod core_bundle;
pub mod core_whitelist;
pub mod dto;
pub mod error;
pub mod ipc;
pub mod platform_os;
pub mod protocol;
pub mod server_manager;
pub mod system_fs;

mod commands;

use std::collections::BTreeMap;
use std::env;
use std::path::{Component, Path, PathBuf};
use std::process;
use std::sync::Arc;

use stratomicon_core::{
    CoreEventEnvelope, CorePluginLoadReport, CorePluginWhitelist, RuntimeMode, CONFIG_FILE_NAME,
};
use stratomicon_library::{is_forbidden_control_or_bidi, is_truthy_env_flag};
use tauri::http::Response as HttpResponse;
use tauri::utils::config::{AppDirectoriesOverride, AppDirectoryOverrides};
use tauri::{AppHandle, Emitter, Manager};

use crate::core_bundle::materialize_embedded_core_plugins;
use crate::core_whitelist::build_core_plugin_whitelist;
use crate::dto::CoreEventEnvelopeDto;
use crate::error::IpcError;
use crate::ipc::AppState;
use crate::protocol::{resolve_protocol_response, PLUGIN_PROTOCOL_SCHEME};

/// Canonical Tauri IPC event channel carrying normalized [`CoreEventEnvelopeDto`] payloads.
pub const CORE_EVENT_IPC_CHANNEL: &str = "stratomicon://core-event";

/// Prefix pattern excluding all bundled `app-*` Core UI plugins in bare App Shell skeleton mode.
const APP_PLUGINS_EXCLUSION_PATTERN: &str = "app-*";

/// Environment variable overriding the active `config.nom` file path.
const CONFIG_PATH_ENV_VAR: &str = "STRATOMICON_CONFIG_PATH";

/// Environment variable overriding the bundled core plugins directory path.
const CORE_PLUGINS_DIR_ENV_VAR: &str = "STRATOMICON_CORE_PLUGINS_DIR";

/// Environment variable overriding the application data, config, log, and `WebView` storage root.
const DATA_DIR_ENV_VAR: &str = "STRATOMICON_DATA_DIR";

/// Suffix appended to desktop debug window titles to distinguish development runs from installed builds.
const DEV_WINDOW_TITLE_SUFFIX: &str = " (Dev)";

/// Environment variable disabling all bundled `app-*` Core plugins to inspect bare App Shell skeleton mode.
const DISABLE_APP_PLUGINS_ENV_VAR: &str = "STRATOMICON_DISABLE_APP_PLUGINS";

/// Canonical XDG and local application directory name used by installed desktop release builds.
const RELEASE_STORAGE_DIRECTORY_NAME: &str = "stratomicon";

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

/// Launches the Tauri v2 application shell and exits with status 1 on startup failure.
#[cfg_attr(target_os = "android", tauri::mobile_entry_point)]
pub fn run() {
    if let Err(error) = try_run() {
        eprintln!("[error][transport] Failed to launch Stratomicon shell: {error}");
        process::exit(1);
    }
}

/// Builds and runs the configured Tauri v2 application instance.
///
/// # Errors
///
/// Returns [`tauri::Error`] if Tauri fails to initialize the runtime or main webview window.
pub fn try_run() -> Result<(), tauri::Error> {
    commands::log_debug("transport", "Starting Stratomicon Tauri v2 shell.");
    let context = build_runtime_context();
    let app_state = AppState::new(RuntimeMode::LocalVault);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .setup(|app| {
            initialize_core_event_bridge(app.handle());
            initialize_config(app.handle());
            initialize_core_plugins(app.handle());
            initialize_embedded_server(app.handle());
            Ok(())
        })
        .register_uri_scheme_protocol(PLUGIN_PROTOCOL_SCHEME, |context, request| {
            let state = context.app_handle().state::<AppState>();
            let origin_header = request
                .headers()
                .get("origin")
                .and_then(|value| value.to_str().ok());
            build_plugin_protocol_http_response(state.inner(), request.uri().path(), origin_header)
        });
    register_ipc_handlers(builder).run(context)
}

/// Builds the complete audited Tauri v2 IPC invoke handler table.
macro_rules! build_tauri_invoke_handler {
    () => {
        tauri::generate_handler![
            commands::config_logs::clear_logs,
            commands::config_logs::get_config,
            commands::config_logs::get_logs,
            commands::config_logs::log_event,
            commands::config_logs::plugin_clear_logs,
            commands::config_logs::plugin_get_config,
            commands::config_logs::plugin_get_logs,
            commands::config_logs::plugin_log_event,
            commands::config_logs::plugin_remove_config_option,
            commands::config_logs::plugin_set_config_option,
            commands::config_logs::remove_config_option,
            commands::config_logs::save_raw_config_nom,
            commands::config_logs::set_config_option,
            commands::entities::create_entity,
            commands::entities::create_folder,
            commands::entities::delete_entity,
            commands::entities::delete_folder,
            commands::entities::get_active_schema,
            commands::entities::get_entity,
            commands::entities::list_entities,
            commands::entities::list_folders,
            commands::entities::move_entity,
            commands::entities::move_folder,
            commands::entities::plugin_delete_folder,
            commands::entities::plugin_move_folder,
            commands::entities::plugin_rename_folder,
            commands::entities::rebuild_index,
            commands::entities::rename_folder,
            commands::entities::save_entity,
            commands::entities::save_raw_nom,
            commands::entities::save_raw_nom_file,
            commands::entities::validate_raw_nom,
            commands::files::copy_vault_file,
            commands::files::delete_vault_file,
            commands::files::get_sync_rules_for,
            commands::files::list_file_handlers,
            commands::files::list_vault_files,
            commands::files::move_vault_file,
            commands::files::open_vault_file,
            commands::files::plugin_copy_vault_file,
            commands::files::plugin_delete_vault_file,
            commands::files::plugin_get_sync_rules_for,
            commands::files::plugin_move_vault_file,
            commands::files::plugin_read_vault_file_base64,
            commands::files::plugin_save_raw_text_file,
            commands::files::read_vault_file_base64,
            commands::files::save_raw_text_file,
            commands::files::set_file_handler,
            commands::platform_window::get_platform_capabilities,
            commands::platform_window::open_file_externally,
            commands::platform_window::pick_file,
            commands::platform_window::pick_files,
            commands::platform_window::pick_folder,
            commands::platform_window::reveal_file_in_explorer,
            commands::platform_window::reveal_vault_in_explorer,
            commands::platform_window::save_file,
            commands::platform_window::window_close,
            commands::platform_window::window_get_state,
            commands::platform_window::window_minimize,
            commands::platform_window::window_start_dragging,
            commands::platform_window::window_toggle_maximize,
            commands::plugins::invoke_plugin_command,
            commands::plugins::list_plugins,
            commands::plugins::set_allow_external_plugins,
            commands::plugins::set_global_wasm_enabled,
            commands::plugins::set_plugin_enabled,
            commands::plugins::set_plugin_host_permissions,
            commands::plugins::set_plugin_wasm_approval,
            commands::system_fs::plugin_system_fs_cancel_job,
            commands::system_fs::plugin_system_fs_compress_entries,
            commands::system_fs::plugin_system_fs_copy_entries,
            commands::system_fs::plugin_system_fs_create_directory,
            commands::system_fs::plugin_system_fs_create_file,
            commands::system_fs::plugin_system_fs_delete_permanently,
            commands::system_fs::plugin_system_fs_empty_trash,
            commands::system_fs::plugin_system_fs_get_capabilities,
            commands::system_fs::plugin_system_fs_list_directory,
            commands::system_fs::plugin_system_fs_list_open_with_apps,
            commands::system_fs::plugin_system_fs_list_places,
            commands::system_fs::plugin_system_fs_list_recents,
            commands::system_fs::plugin_system_fs_list_trash,
            commands::system_fs::plugin_system_fs_move_entries,
            commands::system_fs::plugin_system_fs_open_terminal,
            commands::system_fs::plugin_system_fs_open_with_app,
            commands::system_fs::plugin_system_fs_rename_entry,
            commands::system_fs::plugin_system_fs_restore_trash_entries,
            commands::system_fs::plugin_system_fs_search_directory,
            commands::system_fs::plugin_system_fs_set_executable,
            commands::system_fs::plugin_system_fs_stat_path,
            commands::system_fs::plugin_system_fs_trash_entries,
            commands::system_fs::plugin_system_fs_unwatch_directory,
            commands::system_fs::plugin_system_fs_watch_directory,
            commands::vault::close_vault,
            commands::vault::create_vault,
            commands::vault::get_runtime_status,
            commands::vault::get_server_status,
            commands::vault::list_vaults,
            commands::vault::move_vault,
            commands::vault::open_vault,
            commands::vault::remove_vault_from_list,
            commands::vault::rename_vault,
            commands::vault::set_vault_path,
            commands::vault::start_server,
            commands::vault::stop_server,
        ]
    };
}

/// Registers all audited Tauri v2 IPC command handlers on the application builder.
fn register_ipc_handlers(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.invoke_handler(build_tauri_invoke_handler!())
}

/// Generates the Tauri runtime context with profile-isolated storage directories and window branding.
fn build_runtime_context() -> tauri::Context {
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

/// Loads `config.nom` during startup and applies the configured desktop window frame.
fn initialize_config(app_handle: &AppHandle) {
    let config_path = resolve_config_path(app_handle);
    let state = app_handle.state::<AppState>();
    if let Err(error) = state.configure_config_path(&config_path) {
        eprintln!("[warn][core] Failed to initialize config.nom: {error}");
        return;
    }

    commands::platform_window::apply_configured_window_frame(app_handle, state.inner());
}

/// Subscribes to `CoreApi`'s bounded event bus and forwards committed domain events to the webview.
fn initialize_core_event_bridge(app_handle: &AppHandle) {
    let state = app_handle.state::<AppState>();
    let emitter = app_handle.clone();
    let callback = Arc::new(move |envelope: &CoreEventEnvelope| {
        let dto = CoreEventEnvelopeDto::from(envelope.clone());
        let _ = emitter.emit(CORE_EVENT_IPC_CHANNEL, dto);
    });
    if let Err(error) = state.subscribe_core_events(callback) {
        eprintln!("[warn][transport] Failed to subscribe Tauri IPC core event bridge: {error}");
    }
}

/// Discovers and loads bundled Core plugins strictly verified against the compiled SHA-256 whitelist.
fn initialize_core_plugins(app_handle: &AppHandle) {
    let Some(source) = resolve_core_plugins_source(app_handle) else {
        commands::log_debug("plugin", "No bundled core plugins directory found.");
        return;
    };
    let whitelist = match build_core_plugin_whitelist() {
        Ok(list) => list,
        Err(error) => {
            eprintln!(
                "[error][plugin] Failed to construct compiled core plugin whitelist: {error}"
            );
            return;
        }
    };
    let disable_flag = env::var(DISABLE_APP_PLUGINS_ENV_VAR).ok();
    let excluded_plugins = resolve_excluded_core_plugins(disable_flag.as_deref());
    let state = app_handle.state::<AppState>();
    if !excluded_plugins.is_empty() {
        eprintln!(
            "[info][plugin] Skipping bundled core plugins matching `{APP_PLUGINS_EXCLUSION_PATTERN}` because {DISABLE_APP_PLUGINS_ENV_VAR} is set."
        );
    }
    match load_verified_core_plugins(state.inner(), &source, &whitelist, excluded_plugins) {
        Ok(report) => {
            commands::log_debug(
                "plugin",
                &format!(
                    "Verified and loaded {} bundled core plugin(s).",
                    report.loaded_ids.len()
                ),
            );
            for rejected in &report.rejected {
                eprintln!(
                    "[error][plugin] Rejected bundled core plugin `{}` ({}): {}",
                    rejected.plugin_id, rejected.reason_code, rejected.detail
                );
            }
        }
        Err(error) => {
            eprintln!("[warn][plugin] Failed to load bundled core plugins: {error}");
        }
    }
}

/// Starts the embedded desktop HTTP and MCP server if `server.auto_start` is true in `config.nom`.
fn initialize_embedded_server(app_handle: &AppHandle) {
    let state = app_handle.state::<AppState>();
    match state.maybe_auto_start_server() {
        Ok(Some(status)) => {
            if let Some(listen) = status.listen_address {
                let mut fields = BTreeMap::new();
                fields.insert("listen".to_owned(), listen.clone());
                let _ = state.log_event("info", "transport", "server.auto_start", &fields, None);
                eprintln!(
                    "[info][transport] Auto-started embedded HTTP and MCP server on http://{listen}"
                );
            }
        }
        Ok(None) => {}
        Err(error) => {
            let _ = state.log_event(
                "warn",
                "transport",
                "server.auto_start_failed",
                &BTreeMap::new(),
                Some(&error.to_string()),
            );
            eprintln!("[warn][transport] Failed to auto-start embedded server: {error}");
        }
    }
}

/// Loads Core plugins from `source`, force-rematerializing once when a cached bundle was corrupted.
fn load_verified_core_plugins(
    state: &AppState,
    source: &CorePluginsSource,
    whitelist: &CorePluginWhitelist,
    excluded_plugins: &[&str],
) -> Result<CorePluginLoadReport, IpcError> {
    let first_attempt =
        state.configure_core_plugins_dir_verified(source.directory(), whitelist, excluded_plugins);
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
    let Ok(refreshed_dir) = materialize_embedded_core_plugins(storage_root, true) else {
        return first_attempt;
    };
    state.configure_core_plugins_dir_verified(&refreshed_dir, whitelist, excluded_plugins)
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

    if let Ok(resource_dir) = app_handle.path().resource_dir() {
        let bundled = resource_dir.join("plugins").join("core");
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
            eprintln!("[error][plugin] Failed to materialize embedded core plugins: {error}");
            None
        }
    }
}

/// Builds a sanitized HTTP response for a `stratomicon-plugin://` request with validated CORS.
fn build_plugin_protocol_http_response(
    state: &AppState,
    uri_path: &str,
    raw_origin: Option<&str>,
) -> HttpResponse<Vec<u8>> {
    let resolved = resolve_protocol_response(state, uri_path);
    let mut builder = HttpResponse::builder()
        .status(resolved.status_code)
        .header("Content-Type", resolved.content_type)
        .header("X-Content-Type-Options", "nosniff")
        .header("Vary", "Origin");
    if let Some(allowed_origin) = allowed_plugin_protocol_origin(raw_origin) {
        builder = builder.header("Access-Control-Allow-Origin", allowed_origin);
    }
    builder
        .body(resolved.body)
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Returns the validated Tauri `WebView` origin permitted to receive CORS headers for
/// `stratomicon-plugin://` assets, rejecting external web origins.
fn allowed_plugin_protocol_origin(raw_origin: Option<&str>) -> Option<&'static str> {
    match raw_origin.map(str::trim) {
        Some("tauri://localhost") => Some("tauri://localhost"),
        Some("http://tauri.localhost") => Some("http://tauri.localhost"),
        Some("https://tauri.localhost") => Some("https://tauri.localhost"),
        _ => None,
    }
}

/// Returns the static list of bundled core plugin exclusion patterns based on `STRATOMICON_DISABLE_APP_PLUGINS`.
fn resolve_excluded_core_plugins(
    disable_app_plugins_value: Option<&str>,
) -> &'static [&'static str] {
    if is_truthy_env_flag(disable_app_plugins_value) {
        &[APP_PLUGINS_EXCLUSION_PATTERN]
    } else {
        &[]
    }
}

/// Resolves Tauri storage directory overrides isolating desktop release builds from development builds.
///
/// Desktop release builds write to `<local_data>/stratomicon`, `<config>/stratomicon`, and
/// `<cache>/stratomicon`, while desktop debug builds retain Tauri's default `dev.stratomicon.app`
/// directories so local development never collides with an installed system instance.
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

/// Returns true only for desktop debug builds permitted to load Core plugins directly from the workspace tree.
const fn should_use_workspace_core_plugins(is_debug_build: bool, is_android: bool) -> bool {
    is_debug_build && !is_android
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    #[test]
    fn plugin_protocol_cors_allows_only_tauri_webview_origins() {
        assert_eq!(
            allowed_plugin_protocol_origin(Some("tauri://localhost")),
            Some("tauri://localhost")
        );
        assert_eq!(
            allowed_plugin_protocol_origin(Some("http://tauri.localhost")),
            Some("http://tauri.localhost")
        );
        assert_eq!(
            allowed_plugin_protocol_origin(Some("https://tauri.localhost")),
            Some("https://tauri.localhost")
        );
        for blocked in [
            None,
            Some(""),
            Some("*"),
            Some("null"),
            Some("https://evil.example"),
            Some("http://tauri.localhost.evil.com"),
            Some("http://127.0.0.1:3847"),
        ] {
            assert_eq!(
                allowed_plugin_protocol_origin(blocked),
                None,
                "expected CORS rejection for `{blocked:?}`"
            );
        }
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
        let perm_names: Vec<&str> = permissions
            .iter()
            .map(|entry| entry.as_str().expect("permission string"))
            .collect();
        assert!(perm_names.contains(&"core:window:allow-start-dragging"));
        assert!(perm_names.contains(&"core:window:allow-minimize"));
        assert!(perm_names.contains(&"core:window:allow-toggle-maximize"));
        assert!(perm_names.contains(&"core:window:allow-close"));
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
                &[APP_PLUGINS_EXCLUSION_PATTERN],
                "truthy flag `{truthy}` must exclude all app-* core plugins"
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
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let storage_root = std::env::temp_dir().join(format!(
            "stratomicon-app-bundle-heal-{}-{nanos}",
            std::process::id()
        ));
        let directory = materialize_embedded_core_plugins(&storage_root, false)
            .expect("materialize embedded bundle");
        std::fs::write(directory.join("app-base").join("plugin.nom"), b"corrupted")
            .expect("corrupt cached manifest");

        let source = CorePluginsSource::MaterializedBundle {
            directory,
            storage_root: storage_root.clone(),
        };
        let whitelist = build_core_plugin_whitelist().expect("compiled whitelist");
        let state = AppState::new(RuntimeMode::LocalVault);
        let report = load_verified_core_plugins(&state, &source, &whitelist, &[])
            .expect("self-healing materialized core plugin load must succeed");
        assert_eq!(report.loaded_ids.len(), 3);
        assert!(report.rejected.is_empty());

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
