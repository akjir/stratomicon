// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri IPC state management composing [`CoreBridge`] with desktop server and `SystemFsRuntime`.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use stratomicon_core::{
    ConfigScope, ConfigValue, CoreEvent, CoreEventEnvelope, MutationSource, PluginPermission,
    RuntimeMode, DEFAULT_SERVER_BIND_ADDRESS,
};
use stratomicon_protocol::CoreBridge;

use crate::dto::{PluginDescriptorDto, RuntimeStatusDto, ServerStatusDto, SystemFsCapabilitiesDto};
use crate::server_manager::EmbeddedServerManager;
use crate::system_fs::{self, SystemFsRuntime};

pub use crate::error::IpcError;

/// Thread-safe application state composing [`CoreBridge`], embedded server, and `SystemFsRuntime`.
#[derive(Clone)]
pub struct AppState {
    allow_window_close: Arc<AtomicBool>,
    bridge: CoreBridge,
    server: Arc<Mutex<EmbeddedServerManager>>,
    system_fs: Arc<SystemFsRuntime>,
    window_close_flush_started: Arc<AtomicBool>,
}

impl AppState {
    /// Creates a new managed application state backed by `stratomicon-core`'s `CoreApi`.
    #[must_use]
    pub fn new(mode: RuntimeMode) -> Self {
        let bridge = CoreBridge::new(mode, MutationSource::Ui);
        let system_fs = Arc::new(SystemFsRuntime::new());
        subscribe_system_fs_revocations(&bridge, &system_fs);
        Self {
            allow_window_close: Arc::new(AtomicBool::new(false)),
            bridge,
            server: Arc::new(Mutex::new(EmbeddedServerManager::new())),
            system_fs,
            window_close_flush_started: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Cleanly unloads the active vault, all vault-scoped subsystems, and desktop OS watchers.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] when the internal state lock is poisoned.
    pub fn close_vault(&self) -> Result<RuntimeStatusDto, IpcError> {
        let mut core = self.bridge.lock_core()?;
        let inactive_candidates: Vec<String> = core
            .list_plugins()
            .into_iter()
            .map(|descriptor| descriptor.id)
            .collect();
        let status = core.with_mutation_source(MutationSource::Ui, |api| {
            let _ = api.close_vault();
            api.get_runtime_status()
        });
        drop(core);
        self.system_fs.unwatch_all_for_plugins(&inactive_candidates);
        Ok(RuntimeStatusDto::from(status))
    }

    /// Returns the shared [`CoreBridge`] for entity-neutral core operations not needing app hooks.
    #[must_use]
    pub const fn core(&self) -> &CoreBridge {
        &self.bridge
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

    /// Starts the embedded desktop server automatically if `server.auto_start` is true in `config.nom`.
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
        let server_scope = ConfigScope::Module("server".to_owned());
        let should_auto_start = matches!(
            self.bridge.get_config_option(&server_scope, "auto_start")?,
            Some(ConfigValue::Bool(true))
        );
        if should_auto_start {
            Ok(Some(self.start_server()?))
        } else {
            Ok(None)
        }
    }

    /// Cancels an active desktop System-FS job on behalf of an active plugin holding `system_fs:read`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing or the job ID is invalid.
    pub fn plugin_system_fs_cancel_job(
        &self,
        plugin_id: &str,
        job_id: &str,
    ) -> Result<bool, IpcError> {
        self.bridge
            .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        self.system_fs.cancel_job(job_id)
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
        self.bridge
            .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        self.system_fs.unwatch_directory(plugin_id, watch_id)
    }

    /// Starts a non-recursive desktop OS directory watcher owned by `plugin_id` (`system_fs:read`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing or watching fails.
    pub fn plugin_system_fs_watch_directory(
        &self,
        plugin_id: &str,
        raw_path: &str,
    ) -> Result<String, IpcError> {
        self.bridge
            .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        self.system_fs
            .watch_directory(plugin_id, raw_path, self.bridge.shared_core())
    }

    /// Enables or disables external plugin activation globally and stops watchers for deactivated plugins.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when state locking or `config.nom` persistence fails.
    pub fn set_allow_external_plugins(
        &self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptorDto>, IpcError> {
        let descriptors = self.bridge.set_allow_external_plugins(allowed)?;
        let revoked_plugin_ids: Vec<String> = descriptors
            .iter()
            .filter(|descriptor| {
                !descriptor.active
                    || !descriptor
                        .approved_host_permissions
                        .contains(&PluginPermission::SystemFsRead.as_str())
            })
            .map(|descriptor| descriptor.id.clone())
            .collect();
        self.system_fs.unwatch_all_for_plugins(&revoked_plugin_ids);
        Ok(descriptors)
    }

    /// Enables or disables a registered plugin and stops its desktop OS watchers when inactive.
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
            self.system_fs.unwatch_all_for_plugin(&descriptor.id);
        }
        Ok(descriptor)
    }

    /// Grants or revokes hash-pinned desktop host permissions and stops watchers if `system_fs:read` is revoked.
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
        }
        Ok(descriptor)
    }

    /// Atomically claims the one-shot close-flush handshake so repeated close signals never spawn duplicate timers.
    #[must_use]
    pub fn try_begin_window_close_flush(&self) -> bool {
        !self.window_close_flush_started.swap(true, Ordering::SeqCst)
    }

    /// Starts the embedded HTTP/MCP server on desktop targets using `server.bind_address` from `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android,
    /// [`IpcError::InvalidServerBindAddress`] for invalid addresses, or
    /// [`IpcError::ServerStartFailed`] when socket binding fails.
    pub fn start_server(&self) -> Result<ServerStatusDto, IpcError> {
        let server_scope = ConfigScope::Module("server".to_owned());
        let bind_address = match self
            .bridge
            .get_config_option(&server_scope, "bind_address")?
        {
            Some(ConfigValue::String(address)) => address,
            _ => DEFAULT_SERVER_BIND_ADDRESS.to_owned(),
        };
        let listen_address = self
            .lock_server()?
            .start(self.bridge.shared_core(), &bind_address)?;
        Ok(self.bridge.build_server_status_from_core(
            Some(listen_address),
            "embedded",
            EmbeddedServerManager::is_desktop_supported(),
        )?)
    }

    /// Stops the embedded HTTP/MCP server cleanly on desktop targets.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android or [`IpcError::StateUnavailable`] on lock failure.
    pub fn stop_server(&self) -> Result<ServerStatusDto, IpcError> {
        self.lock_server()?.stop()?;
        self.get_server_status()
    }

    /// Returns a cloned handle to the off-lock desktop System-FS job and watcher runtime.
    #[must_use]
    pub fn system_fs_runtime(&self) -> Arc<SystemFsRuntime> {
        Arc::clone(&self.system_fs)
    }

    /// Locks the embedded desktop server controller, mapping mutex poisoning to [`IpcError::StateUnavailable`].
    fn lock_server(&self) -> Result<MutexGuard<'_, EmbeddedServerManager>, IpcError> {
        self.server.lock().map_err(|_| IpcError::StateUnavailable)
    }
}

/// Handles a single core event by revoking affected desktop OS directory watchers.
fn handle_system_fs_revocation_event(
    envelope: &CoreEventEnvelope,
    runtime: &Arc<SystemFsRuntime>,
    weak_core: &std::sync::Weak<Mutex<stratomicon_core::CoreApi>>,
) {
    match &envelope.event {
        CoreEvent::VaultClosed { .. } => runtime.unwatch_all(),
        #[cfg(not(target_os = "android"))]
        CoreEvent::PluginsChanged => {
            if let Some(core) = weak_core.upgrade().filter(|_| runtime.has_active_watches()) {
                runtime.schedule_plugin_revocation_check(core);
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
fn subscribe_system_fs_revocations(bridge: &CoreBridge, system_fs: &Arc<SystemFsRuntime>) {
    let weak_system_fs = Arc::downgrade(system_fs);
    let weak_core = Arc::downgrade(&bridge.shared_core());
    let callback = Arc::new(move |envelope: &CoreEventEnvelope| {
        if let Some(runtime) = weak_system_fs.upgrade() {
            handle_system_fs_revocation_event(envelope, &runtime, &weak_core);
        }
    });
    let _ = bridge.subscribe_events(callback);
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::error::Error;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::Value;
    use stratomicon_core::CoreError;
    use stratomicon_protocol::{
        ConfigScopeDto, CoreBridgeError, CoreEventDto, CoreEventEnvelopeDto,
        CreateEntityRequestDto, EntityFilterDto, NomArgTokenDto, NomBlockDto, NomBlockMemberDto,
        NomFieldDto, OpenedVaultFileDto,
    };

    use crate::core_plugins::build_core_plugin_whitelist;

    use super::*;

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("stratomicon-ipc-{label}-{nanos}"))
    }

    #[test]
    fn runtime_status_response_maps_core_metadata_and_json_contract() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let status = state
            .core()
            .get_runtime_status()
            .expect("initial status request must succeed");

        assert_eq!(status.application_name, "Stratomicon");
        assert_eq!(status.core_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(status.health, "ready");
        assert_eq!(status.mode, "local_vault");
        assert!(status.external_plugins_path.is_none());
        assert!(status.vault_path.is_none());

        let json = serde_json::to_value(&status).expect("status must serialize to JSON");
        assert_eq!(json["applicationName"], Value::String("Stratomicon".into()));
        assert_eq!(
            json["coreVersion"],
            Value::String(env!("CARGO_PKG_VERSION").into())
        );
        assert_eq!(json["externalPluginsPath"], Value::Null);
        assert_eq!(json["health"], Value::String("ready".into()));
        assert_eq!(json["mode"], Value::String("local_vault".into()));
        assert_eq!(json["vaultPath"], Value::Null);
    }

    #[test]
    fn set_vault_path_updates_state_and_returns_normalized_status() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let updated = state
            .core()
            .set_vault_path("  /home/stefan/stratomicon-vault/ ")
            .expect("valid vault path must succeed");

        assert_eq!(
            updated.vault_path.as_deref(),
            Some("/home/stefan/stratomicon-vault")
        );

        let persisted = state
            .core()
            .get_runtime_status()
            .expect("subsequent status request must succeed");
        assert_eq!(persisted, updated);
    }

    #[test]
    fn ipc_error_preserves_source_and_serializes_sanitized_payload() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let secret_attempt = "/private/../../secret-token-value";
        let error = IpcError::from(
            state
                .core()
                .set_vault_path(secret_attempt)
                .expect_err("traversal path must be rejected"),
        );

        assert_eq!(error.code(), "invalid_vault_path_segment");
        assert!(error.source().is_some(), "Core variant must chain source");

        let serialized = serde_json::to_value(&error).expect("IpcError must serialize");
        assert_eq!(
            serialized["code"],
            Value::String("invalid_vault_path_segment".into())
        );
        let message = serialized["message"]
            .as_str()
            .expect("serialized message must be a string");
        assert!(
            !message.contains("secret-token-value"),
            "serialized message must never leak raw user input"
        );

        let unavailable = IpcError::StateUnavailable;
        assert!(unavailable.source().is_none());
        let unavailable_json =
            serde_json::to_value(&unavailable).expect("StateUnavailable must serialize");
        assert_eq!(
            unavailable_json["code"],
            Value::String("state_unavailable".into())
        );

        let syntax_error = IpcError::Core(CoreError::NomBase(stratomicon_core::NomBaseError::new(
            stratomicon_core::NomBaseErrorCode::UnexpectedToken,
            7,
            1,
        )));
        let syntax_json = serde_json::to_value(&syntax_error).expect("NomBase must serialize");
        assert_eq!(
            syntax_json["code"],
            Value::String("nom_unexpected_token".into())
        );
        let syntax_message = syntax_json["message"]
            .as_str()
            .expect("syntax error message must be a string");
        assert!(
            syntax_message.contains("line 7"),
            "serialized syntax error must include sanitized line number: {syntax_message}"
        );
    }

    fn repo_core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    #[test]
    fn app_state_executes_full_vault_crud_move_raw_and_rebuild_flow() {
        let temp_vault = unique_temp_vault("flow");
        let state = AppState::new(RuntimeMode::LocalVault);
        let core = state.core();
        core.configure_core_plugins_dir(&repo_core_plugins_dir())
            .expect("core plugins must load");

        let schema = core
            .get_active_schema()
            .expect("get_active_schema must succeed");
        assert!(schema
            .entity_rules
            .iter()
            .any(|rule| rule.directive == "document"));

        assert_eq!(
            core.list_entities(EntityFilterDto::default())
                .expect_err("unopened vault must fail")
                .code(),
            "vault_not_open"
        );

        let snapshot = core
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("open_vault must seed and index");
        assert!(snapshot.stats.entity_count >= 6);
        assert!(snapshot.folders.contains(&"projects".to_owned()));

        let created_folders = core
            .create_folder("inbox/sub")
            .expect("create_folder must succeed over IPC");
        assert!(created_folders.contains(&"inbox/sub".to_owned()));
        assert_eq!(
            core.list_folders().expect("list_folders must succeed"),
            created_folders
        );
        assert_eq!(
            core.create_folder("../escape")
                .expect_err("traversal folder must fail")
                .code(),
            "invalid_relative_folder_path"
        );

        let created = core
            .create_entity(CreateEntityRequestDto {
                blocks: Vec::new(),
                directive: "document".into(),
                fields: vec![
                    NomFieldDto {
                        arguments: vec![NomArgTokenDto::Bare("0.1.0".into())],
                        name: "doc_spec".into(),
                    },
                    NomFieldDto {
                        arguments: vec![NomArgTokenDto::Bare("8tPlT4sK1b".into())],
                        name: "template".into(),
                    },
                ],
                relative_path: Some("notes/IPC Demo.nom".into()),
                title: "IPC Demo".into(),
            })
            .expect("create_entity must succeed");
        assert_eq!(created.relative_path, "notes/IPC Demo.nom");
        assert_eq!(created.title, "IPC Demo");

        let mut edited = created.file.clone();
        edited.entity.blocks.push(NomBlockDto {
            children: vec![NomBlockMemberDto::Field(NomFieldDto {
                arguments: vec![NomArgTokenDto::Quoted(
                    "Updated IPC **body** linking [[4wElC0mE1a]]".into(),
                )],
                name: "body".into(),
            })],
            directive: "text".into(),
            id: "b1IpCn".into(),
            modified: None,
        });
        let saved = core.save_entity(edited).expect("save_entity must succeed");
        assert!(saved.raw_nom.contains("Updated IPC **body**"));
        assert!(!saved.raw_nom.contains("\n    title "));

        let moved = core
            .move_entity(&saved.file.entity.id, "archive/IPC Renamed.nom")
            .expect("move_entity must succeed");
        assert_eq!(moved.relative_path, "archive/IPC Renamed.nom");
        assert_eq!(moved.title, "IPC Renamed");

        let raw_saved = core
            .save_raw_nom(&moved.file.entity.id, &moved.raw_nom)
            .expect("save_raw_nom must succeed");
        assert_eq!(raw_saved.file.entity.id, moved.file.entity.id);

        let rebuilt = core.rebuild_index().expect("rebuild_index must succeed");
        assert_eq!(rebuilt.entity_count, snapshot.stats.entity_count + 1);

        let after_delete = core
            .delete_entity(&moved.file.entity.id)
            .expect("delete_entity must succeed");
        assert_eq!(after_delete.entity_count, snapshot.stats.entity_count);

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn poisoned_state_returns_state_unavailable_error() {
        let state = Arc::new(AppState::new(RuntimeMode::LocalVault));
        let poison_target = Arc::clone(&state);

        let handle = thread::spawn(move || {
            let shared = poison_target.bridge.shared_core();
            let guard = shared.lock().expect("fresh mutex lock must succeed");
            assert!(
                guard.get_runtime_status().vault_path.is_some(),
                "intentional failure while holding lock to poison state"
            );
        });
        assert!(handle.join().is_err(), "poisoning thread must panic");

        assert!(matches!(
            state.core().get_runtime_status(),
            Err(CoreBridgeError::StateUnavailable)
        ));
        assert!(matches!(
            state.core().set_vault_path("/home/stefan/vault"),
            Err(CoreBridgeError::StateUnavailable)
        ));
    }

    #[test]
    fn app_state_dispatches_vault_files_runs_pdf_wasm_and_persists_raw_text() {
        let temp_vault = unique_temp_vault("plugin-ipc");
        let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .core()
            .configure_core_plugins_dir(&core_plugins)
            .expect("core plugins must load");
        let _ = state
            .core()
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        fs::write(
            temp_vault.join("paper.pdf"),
            "%PDF-1.5\n1 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
        )
        .expect("pdf write must succeed");
        fs::write(temp_vault.join("readme.txt"), "Raw text").expect("txt write must succeed");
        fs::write(temp_vault.join("opaque.bin"), b"\x00\xFF\x01").expect("bin write must succeed");

        let plugins = state
            .core()
            .list_plugins()
            .expect("list_plugins must succeed");
        assert!(plugins
            .iter()
            .any(|plugin| plugin.id == "pdf" && plugin.risk_label == "High (WASM)"));

        let opened_pdf = state
            .core()
            .open_vault_file("paper.pdf", None)
            .expect("open_vault_file must handle pdf");
        assert!(matches!(
            opened_pdf,
            OpenedVaultFileDto::PluginHandled {
                ref plugin_id,
                wasm_enabled: true,
                ..
            } if plugin_id == "pdf"
        ));

        let metadata = state
            .core()
            .invoke_plugin_command(
                "pdf",
                "inspect_pdf",
                &serde_json::json!({ "relativePath": "paper.pdf" }),
            )
            .expect("pdf WASM command must succeed over AppState");
        assert_eq!(metadata["pdfVersion"], Value::String("1.5".into()));
        assert_eq!(metadata["isValidPdf"], Value::Bool(true));

        let opened_txt = state
            .core()
            .open_vault_file("readme.txt", None)
            .expect("open_vault_file must handle raw text");
        assert!(matches!(
            opened_txt,
            OpenedVaultFileDto::RawText { ref content, .. } if content == "Raw text"
        ));
        let saved_txt = state
            .core()
            .save_raw_text_file("readme.txt", "Raw text edited")
            .expect("save_raw_text_file must persist");
        assert_eq!(saved_txt.content, "Raw text edited");

        let opened_bin = state
            .core()
            .open_vault_file("opaque.bin", None)
            .expect("open_vault_file must classify binary");
        assert!(matches!(
            opened_bin,
            OpenedVaultFileDto::BinaryUnsupported { size_bytes: 3, .. }
        ));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[cfg(not(target_os = "android"))]
    fn send_embedded_mcp_create_entity(listen: &str) {
        use std::io::{Read, Write};
        use std::net::TcpStream;

        let mcp_body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "create_entity",
                "arguments": {
                    "directive": "document",
                    "relativePath": "notes/Created via embedded MCP.nom",
                    "title": "Created via embedded MCP",
                    "fields": [
                        { "name": "doc_spec", "arguments": [{ "kind": "bare", "value": "0.1.0" }] }
                    ],
                    "blocks": []
                },
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {}
                }
            }
        })
        .to_string();
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: {listen}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nMCP-Protocol-Version: 2026-07-28\r\nMcp-Method: tools/call\r\nMcp-Name: create_entity\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{mcp_body}",
            mcp_body.len()
        );
        let mut stream = TcpStream::connect(listen).expect("TCP connect to embedded server");
        stream
            .write_all(request.as_bytes())
            .expect("HTTP request write");
        let mut raw_reply = String::new();
        stream
            .read_to_string(&mut raw_reply)
            .expect("HTTP reply read");
        assert!(
            raw_reply.starts_with("HTTP/1.1 200 OK"),
            "expected HTTP 200 from embedded MCP server: {raw_reply}"
        );
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn desktop_app_starts_stops_embedded_server_shares_live_core_and_enforces_config_nom() {
        let temp_vault = unique_temp_vault("embedded-server");
        let config_path = temp_vault.join(".stratomicon").join("config.nom");
        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .core()
            .configure_core_plugins_dir(&repo_core_plugins_dir())
            .expect("core plugins must load");
        let _ = state
            .core()
            .configure_config_path(&config_path)
            .expect("config.nom must initialize");
        let _ = state
            .core()
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        let server_scope = ConfigScopeDto {
            kind: "module".into(),
            name: "server".into(),
        };
        let _ = state
            .core()
            .set_config_option(
                server_scope.clone(),
                "bind_address",
                &serde_json::json!("127.0.0.1:0"),
            )
            .expect("bind_address must persist to config.nom");
        assert!(state
            .maybe_auto_start_server()
            .expect("auto_start check")
            .is_none());
        assert_eq!(state.get_server_status().expect("status").state, "stopped");

        let _ = state
            .core()
            .set_config_option(server_scope, "auto_start", &serde_json::json!(true))
            .expect("auto_start must persist");
        let auto_status = state
            .maybe_auto_start_server()
            .expect("auto_start must start server")
            .expect("auto_start must return running status");
        assert_eq!(auto_status.mode, "embedded");
        assert_eq!(auto_status.state, "running");
        let listen = auto_status
            .listen_address
            .as_deref()
            .expect("listen address must be present");

        send_embedded_mcp_create_entity(listen);

        // Live shared CoreApi proof: AppState immediately sees the entity created via HTTP MCP.
        let entities = state
            .core()
            .list_entities(EntityFilterDto {
                search_query: Some("Created via embedded MCP".into()),
                ..EntityFilterDto::default()
            })
            .expect("AppState list_entities must succeed");
        assert_eq!(
            entities.len(),
            1,
            "entity created via embedded MCP must immediately appear in AppState"
        );

        verify_app_state_plugin_config_isolation(&state);

        let stopped = state.stop_server().expect("stop_server must succeed");
        assert_eq!(stopped.state, "stopped");
        assert!(stopped.listen_address.is_none());

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[cfg(not(target_os = "android"))]
    fn verify_app_state_plugin_config_isolation(state: &AppState) {
        let read_auto = state
            .core()
            .plugin_get_config(
                "pdf",
                ConfigScopeDto {
                    kind: "module".into(),
                    name: "server".into(),
                },
                Some("auto_start"),
            )
            .expect("pdf plugin must read server.auto_start");
        assert_eq!(read_auto, Value::Bool(true));

        let pdf_cfg = state
            .core()
            .plugin_set_config_option("pdf", None, "default_zoom", &serde_json::json!(110))
            .expect("pdf plugin must set own config option");
        assert_eq!(pdf_cfg["default_zoom"], serde_json::json!(110));

        assert_eq!(
            state
                .core()
                .plugin_set_config_option(
                    "pdf",
                    Some(ConfigScopeDto {
                        kind: "module".into(),
                        name: "server".into(),
                    }),
                    "auto_start",
                    &serde_json::json!(false),
                )
                .expect_err("plugin must not modify server module scope")
                .code(),
            "config_scope_forbidden"
        );
    }

    #[test]
    fn app_state_verifies_core_plugin_whitelist_and_enforces_logging_isolation() {
        let temp_root = unique_temp_vault("logging-ipc");
        let state = setup_verified_logging_app_state(&temp_root);

        let initial_logs = state.core().get_logs().expect("get_logs must succeed");
        assert!(!initial_logs.enabled);
        assert!(initial_logs.lines.is_empty());

        let _ = state
            .core()
            .set_config_option(
                ConfigScopeDto {
                    kind: "module".into(),
                    name: "logging".into(),
                },
                "enabled",
                &serde_json::json!(true),
            )
            .expect("enabling logging must persist");

        let mut fields = BTreeMap::new();
        fields.insert("action".into(), "ipc_test".into());
        assert!(
            state
                .core()
                .log_event("info", "ui", "shell.ready", &fields, Some("IPC ready"))
                .expect("host log_event must succeed")
                .recorded
        );
        assert!(
            state
                .core()
                .plugin_log_event(
                    "ext-tool",
                    "warn",
                    "tool.notice",
                    &BTreeMap::new(),
                    Some("External plugin warning"),
                )
                .expect("external plugin must emit attributed logs")
                .recorded
        );

        let core_view = state
            .core()
            .plugin_get_logs("app-log")
            .expect("verified Core app-log plugin must read logs");
        assert!(core_view.enabled);
        assert!(core_view.lines.iter().any(|line| {
            line.text.contains("PLUGIN:ext-tool") && line.text.contains("tool.notice")
        }));
        assert!(core_view.plugin_sources.contains(&"ext-tool".to_owned()));

        assert_eq!(
            state
                .core()
                .plugin_get_logs("ext-tool")
                .expect_err("external plugin must not read full logs")
                .code(),
            "plugin_permission_denied"
        );
        assert_eq!(
            state
                .core()
                .plugin_clear_logs("ext-tool")
                .expect_err("external plugin must not clear logs")
                .code(),
            "plugin_permission_denied"
        );
        assert_eq!(
            state
                .core()
                .plugin_get_logs("pdf")
                .expect_err("core plugin without log:read must not read full logs")
                .code(),
            "plugin_permission_denied"
        );

        let cleared = state
            .core()
            .plugin_clear_logs("app-log")
            .expect("verified Core app-log plugin must clear logs");
        assert!(cleared.enabled);
        assert_eq!(cleared.total_entries, 0);

        let _ = fs::remove_dir_all(&temp_root);
    }

    fn setup_verified_logging_app_state(temp_root: &Path) -> AppState {
        let temp_vault = temp_root.join("vault");
        let config_path = temp_root.join("config.nom");
        let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let whitelist =
            build_core_plugin_whitelist().expect("compiled core plugin whitelist must build");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .configure_config_path(&config_path)
            .expect("config.nom must initialize");
        let report = state
            .core()
            .configure_core_plugins_dir_verified(&core_plugins, &whitelist, &[])
            .expect("verified core plugin loading must succeed");
        assert!(report.rejected.is_empty());
        assert!(report.loaded_ids.iter().any(|id| id == "app-base"));
        assert!(report.loaded_ids.iter().any(|id| id == "app-log"));
        assert!(report.loaded_ids.iter().any(|id| id == "pdf"));

        let ext_dir = temp_vault
            .join(".stratomicon")
            .join("plugins")
            .join("ext-tool");
        fs::create_dir_all(&ext_dir).expect("external plugin dir");
        fs::write(
            ext_dir.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 1eXtToOl01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id ext-tool\n    name \"External Tool\"\n    version 0.1.0\n    origin external\n    permissions file:read\n}\n",
        )
        .expect("write external plugin manifest");

        let _ = state
            .core()
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");
        let _ = state
            .set_allow_external_plugins(true)
            .expect("allowing external plugins must succeed");
        state
    }

    #[test]
    fn app_state_manages_vault_registry_create_open_rename_move_and_remove() {
        let workspace = unique_temp_vault("vault-mgr");
        let config_path = workspace.join("config.nom");
        let parent_dir = workspace.join("vaults");
        let target_dir = workspace.join("moved");
        fs::create_dir_all(&parent_dir).expect("parent dir");
        fs::create_dir_all(&target_dir).expect("target dir");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .configure_config_path(&config_path)
            .expect("config.nom init");

        let created = state
            .core()
            .create_vault(parent_dir.to_str().expect("utf8"), "Alpha", false)
            .expect("create_vault via IPC must succeed");
        assert!(created.active_vault_changed);
        assert_eq!(created.vault.name, "Alpha");
        let alpha_id = created.vault.id.clone();

        let renamed = state
            .core()
            .rename_vault(&alpha_id, "AlphaRenamed")
            .expect("rename_vault via IPC must succeed");
        assert_eq!(renamed.vault.id, alpha_id);
        assert_eq!(renamed.vault.name, "AlphaRenamed");

        let moved = state
            .core()
            .move_vault(&alpha_id, target_dir.to_str().expect("utf8"))
            .expect("move_vault via IPC must succeed");
        assert_eq!(moved.vault.id, alpha_id);
        assert!(target_dir.join("AlphaRenamed").is_dir());
        assert_eq!(
            state
                .core()
                .resolve_vault_directory_path(&alpha_id)
                .expect("resolve dir"),
            target_dir.join("AlphaRenamed")
        );
        assert_eq!(
            state
                .core()
                .preferred_startup_vault_path()
                .expect("startup path")
                .as_deref(),
            Some(moved.vault.path.as_str())
        );

        let after_remove = state
            .core()
            .remove_vault_from_list(&alpha_id)
            .expect("remove_vault_from_list must succeed");
        assert!(after_remove.vaults.is_empty());
        assert!(target_dir.join("AlphaRenamed").is_dir());

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn app_state_forwards_core_events_for_ipc_and_embedded_server_mutations() {
        let workspace = unique_temp_vault("reactive-bridge");
        let vault_dir = workspace.join("vault");
        let state = AppState::new(RuntimeMode::LocalVault);
        let observed: Arc<Mutex<Vec<CoreEventEnvelopeDto>>> = Arc::new(Mutex::new(Vec::new()));
        let observed_clone = Arc::clone(&observed);
        let _sub = state
            .core()
            .subscribe_events(Arc::new(move |envelope| {
                if let Ok(mut guard) = observed_clone.lock() {
                    guard.push(CoreEventEnvelopeDto::from(envelope.clone()));
                }
            }))
            .expect("core event subscription must succeed");

        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8"), true)
            .expect("open vault");
        let created = state
            .core()
            .create_entity(CreateEntityRequestDto {
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: Vec::new(),
                relative_path: Some("notes/ui-note.nom".to_owned()),
                title: "UI Note".to_owned(),
            })
            .expect("create entity via UI IPC");
        let closed = state.close_vault().expect("close vault via UI IPC");
        assert_eq!(closed.vault_state, "closed");
        assert!(closed.vault_epoch >= 2);

        let events = observed.lock().expect("lock").clone();
        assert!(events.iter().any(|dto| {
            dto.source == "ui"
                && matches!(
                    &dto.event,
                    CoreEventDto::EntityCreated { entity_id, .. }
                        if entity_id == &created.file.entity.id
                )
        }));
        assert!(events.iter().any(|dto| {
            dto.source == "ui" && matches!(&dto.event, CoreEventDto::VaultClosed { .. })
        }));

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn platform_ipc_errors_serialize_stable_codes_and_sentence_case_messages() {
        let cases = [
            (IpcError::ClipboardTextTooLarge, "clipboard_text_too_large"),
            (IpcError::ClipboardWriteFailed, "clipboard_write_failed"),
            (IpcError::ExternalOpenFailed, "external_open_failed"),
            (
                IpcError::ExternalOpenUnsupported,
                "external_open_unsupported",
            ),
            (IpcError::FilePickerUnavailable, "file_picker_unavailable"),
            (
                IpcError::FolderPickerUnavailable,
                "folder_picker_unavailable",
            ),
            (IpcError::InvalidClipboardText, "invalid_clipboard_text"),
        ];

        for (error, expected_code) in cases {
            assert_eq!(error.code(), expected_code, "error code mismatch");
            assert!(
                error.source().is_none(),
                "platform error `{expected_code}` must not wrap CoreError"
            );
            let serialized = serde_json::to_value(&error).expect("IpcError must serialize");
            assert_eq!(
                serialized["code"],
                Value::String(expected_code.into()),
                "serialized code mismatch for `{expected_code}`"
            );
            let message = serialized["message"]
                .as_str()
                .expect("serialized message must be a string");
            assert!(
                !message.is_empty() && message.ends_with('.'),
                "message for `{expected_code}` must be a complete Sentence-case string: {message}"
            );
            assert_eq!(error.to_string(), message);
        }
    }

    #[test]
    fn app_state_lists_sets_and_routes_file_handlers_with_camel_case_json() {
        let workspace = unique_temp_vault("ipc-file-handlers");
        let config_path = workspace.join("config.nom");
        let vault_dir = workspace.join("vault");
        let nested_dir = vault_dir.join("notes").join("daily");
        fs::create_dir_all(&nested_dir).expect("nested dir");
        fs::write(nested_dir.join("spec.pdf"), b"%PDF-1.7\n%%EOF").expect("write pdf");
        fs::write(nested_dir.join("archive.bin"), b"\0BIN").expect("write bin");
        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .configure_config_path(&config_path)
            .expect("config.nom init");
        let _ = state
            .core()
            .configure_core_plugins_dir(&core_plugins_dir)
            .expect("core plugins");
        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let initial = state
            .core()
            .list_file_handlers()
            .expect("list file handlers");
        let pdf_entry = initial
            .iter()
            .find(|entry| entry.extension == ".pdf")
            .expect(".pdf entry");
        let encoded_entry = serde_json::to_value(pdf_entry).expect("serialize preference dto");
        assert_eq!(encoded_entry["extension"], Value::String(".pdf".into()));
        assert_eq!(encoded_entry["isBinary"], Value::Bool(true));
        assert_eq!(
            encoded_entry["defaultPluginId"],
            Value::String("pdf".into())
        );
        assert_eq!(
            encoded_entry["effectiveHandler"],
            Value::String("plugin:pdf".into())
        );
        assert_eq!(
            encoded_entry["availablePlugins"][0]["handlerId"],
            Value::String("plugin:pdf".into())
        );

        let binary_opened = state
            .core()
            .open_vault_file("notes/daily/archive.bin", None)
            .expect("open binary");
        let binary_json = serde_json::to_value(&binary_opened).expect("serialize binary");
        assert_eq!(
            binary_json["kind"],
            Value::String("binary_unsupported".into())
        );
        assert_eq!(
            binary_json["folderPath"],
            Value::String("notes/daily".into())
        );
        assert_eq!(binary_json["extension"], Value::String(".bin".into()));
        assert_eq!(binary_json["isKnownExtension"], Value::Bool(true));

        let updated = state
            .core()
            .set_file_handler(".pdf", "external")
            .expect("set .pdf external");
        let updated_pdf = updated
            .iter()
            .find(|entry| entry.extension == ".pdf")
            .expect(".pdf entry");
        assert_eq!(updated_pdf.effective_handler, "external");

        let external_opened = state
            .core()
            .open_vault_file("notes/daily/spec.pdf", None)
            .expect("open pdf external");
        let external_json = serde_json::to_value(&external_opened).expect("serialize external");
        assert_eq!(external_json["kind"], Value::String("external_open".into()));
        assert_eq!(
            external_json["folderPath"],
            Value::String("notes/daily".into())
        );
        assert_eq!(external_json["extension"], Value::String(".pdf".into()));

        let invalid = state
            .core()
            .set_file_handler(".nom", "external")
            .expect_err(".nom must be rejected");
        assert_eq!(invalid.code(), "unsupported_file_handler_extension");

        let _ = fs::remove_dir_all(&workspace);
    }

    fn copy_dir_recursive(source: &Path, destination: &Path) -> std::io::Result<()> {
        fs::create_dir_all(destination)?;
        for entry_result in fs::read_dir(source)? {
            let entry = entry_result?;
            let from = entry.path();
            let to = destination.join(entry.file_name());
            if from.is_dir() {
                copy_dir_recursive(&from, &to)?;
            } else if from.is_file() {
                fs::copy(&from, &to)?;
            }
        }
        Ok(())
    }

    #[test]
    fn app_state_exposes_external_plugins_path_and_rejects_mock_external_from_core_whitelist() {
        let workspace = unique_temp_vault("ipc-mock-external");
        let config_path = workspace.join("config.nom");
        let vault_dir = workspace.join("vault");
        let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("examples")
            .join("mock-external");
        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let mixed_core_dir = workspace.join("mixed-core");
        copy_dir_recursive(&core_plugins_dir, &mixed_core_dir).expect("copy core plugins");
        copy_dir_recursive(&mock_source, &mixed_core_dir.join("mock-external"))
            .expect("copy mock external into mixed dir");

        let whitelist = build_core_plugin_whitelist().expect("compiled whitelist must build");
        assert!(
            whitelist.expected_hash("mock-external").is_none(),
            "mock-external must never be present in the compiled Core plugin whitelist"
        );

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .configure_config_path(&config_path)
            .expect("config.nom init");
        let report = state
            .core()
            .configure_core_plugins_dir_verified(&mixed_core_dir, &whitelist, &[])
            .expect("verified core scan must succeed while rejecting unwhitelisted entries");
        assert!(report.rejected.iter().any(|entry| {
            entry.plugin_id == "mock-external" && entry.reason_code == "core_plugin_not_whitelisted"
        }));

        let external_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("mock-external");
        copy_dir_recursive(&mock_source, &external_dir).expect("copy mock external into vault");

        let snapshot = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("vault must open");
        let expected_path = format!("{}/.stratomicon/plugins", snapshot.vault_path);

        let open_status = state
            .core()
            .get_runtime_status()
            .expect("status while open");
        let open_json = serde_json::to_value(&open_status).expect("serialize status");
        assert_eq!(
            open_json["externalPluginsPath"],
            Value::String(expected_path)
        );

        let locked_plugins = state.core().list_plugins().expect("list plugins");
        let locked_mock = locked_plugins
            .iter()
            .find(|descriptor| descriptor.id == "mock-external")
            .expect("mock-external must appear on startup");
        assert_eq!(locked_mock.origin, "external");
        assert_eq!(locked_mock.status, "disabled_by_external_policy");
        assert!(!locked_mock.active);
        assert_eq!(
            state
                .core()
                .read_plugin_asset("mock-external", "ui/mock-external.js")
                .expect_err("locked external plugin asset must fail")
                .code(),
            "plugin_disabled"
        );

        let active_plugins = state
            .set_allow_external_plugins(true)
            .expect("enabling external plugins must succeed");
        let active_mock = active_plugins
            .iter()
            .find(|descriptor| descriptor.id == "mock-external")
            .expect("mock-external must activate");
        assert_eq!(active_mock.status, "active");
        assert!(active_mock.active);
        assert!(state
            .core()
            .read_plugin_asset("mock-external", "ui/mock-external.js")
            .is_ok());

        let closed_status = state.close_vault().expect("close vault");
        let closed_json = serde_json::to_value(&closed_status).expect("serialize closed status");
        assert_eq!(closed_json["externalPluginsPath"], Value::Null);

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn move_vault_file_and_plugin_move_vault_file_enforce_file_write_permission() {
        let workspace = unique_temp_vault("move-vault-file-ipc");
        let config_path = workspace.join("config.nom");
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(vault_dir.join("notes")).expect("notes dir");
        fs::create_dir_all(vault_dir.join("archive")).expect("archive dir");
        fs::write(vault_dir.join("notes").join("draft.txt"), "draft body").expect("seed txt");

        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .configure_config_path(&config_path)
            .expect("config init");
        state
            .core()
            .configure_core_plugins_dir(&core_plugins_dir)
            .expect("core plugins load");
        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8 path"), true)
            .expect("open vault");

        let moved_nom = state
            .core()
            .plugin_move_vault_file(
                "app-base",
                "Welcome to Stratomicon.nom",
                "archive/Welcome Moved.nom",
            )
            .expect("app-base with file:write must move .nom file");
        assert!(moved_nom.is_nom);
        assert_eq!(moved_nom.new_relative_path, "archive/Welcome Moved.nom");

        let moved_txt = state
            .core()
            .move_vault_file("notes/draft.txt", "archive/final.txt")
            .expect("host move_vault_file must move non-.nom file");
        assert!(!moved_txt.is_nom);
        assert_eq!(moved_txt.new_relative_path, "archive/final.txt");
        assert_eq!(
            state
                .core()
                .resolve_vault_file_path("archive/final.txt")
                .expect("moved file path must resolve"),
            vault_dir.join("archive").join("final.txt")
        );

        let denied = state
            .core()
            .plugin_move_vault_file("pdf", "archive/final.txt", "final.txt")
            .expect_err("pdf plugin without file:write must be denied");
        assert_eq!(denied.code(), "plugin_permission_denied");

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn rename_folder_and_plugin_rename_folder_serialize_dto_enforce_permissions_and_report_collisions(
    ) {
        let workspace = unique_temp_vault("rename-folder-ipc");
        let config_path = workspace.join("config.nom");
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(vault_dir.join("notes")).expect("notes dir");
        fs::create_dir_all(vault_dir.join("archive")).expect("archive dir");
        fs::write(vault_dir.join("README"), "readme body").expect("seed README");

        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .configure_config_path(&config_path)
            .expect("config init");
        state
            .core()
            .configure_core_plugins_dir(&core_plugins_dir)
            .expect("core plugins load");
        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8 path"), true)
            .expect("open vault");

        let renamed = state
            .core()
            .plugin_rename_folder("app-base", "projects", "initiatives")
            .expect("app-base must rename folder");
        let renamed_json = serde_json::to_value(&renamed).expect("serialize RenamedFolderDto");
        assert_eq!(
            renamed_json["oldRelativePath"],
            Value::String("projects".into())
        );
        assert_eq!(
            renamed_json["newRelativePath"],
            Value::String("initiatives".into())
        );
        assert_eq!(renamed_json["movedEntityCount"], Value::from(1));
        assert!(renamed_json["folders"]
            .as_array()
            .expect("folders array")
            .contains(&Value::String("initiatives".into())));

        let direct = state
            .core()
            .rename_folder("notes", "journal")
            .expect("host rename_folder must succeed");
        assert_eq!(direct.new_relative_path, "journal");

        assert_eq!(
            state
                .core()
                .plugin_rename_folder("app-base", "journal", "archive")
                .expect_err("existing folder collision")
                .code(),
            "folder_already_exists"
        );
        assert_eq!(
            state
                .core()
                .plugin_rename_folder("app-base", "journal", "README")
                .expect_err("existing file collision")
                .code(),
            "target_path_is_file"
        );
        assert_eq!(
            state
                .core()
                .plugin_rename_folder("app-base", "missing", "valid")
                .expect_err("missing source folder")
                .code(),
            "folder_not_found"
        );
        assert_eq!(
            state
                .core()
                .plugin_rename_folder("app-base", "journal", "bad/name")
                .expect_err("invalid folder name")
                .code(),
            "invalid_folder_name"
        );
        assert_eq!(
            state
                .core()
                .plugin_rename_folder("pdf", "journal", "blocked")
                .expect_err("pdf without file:write must be denied")
                .code(),
            "plugin_permission_denied"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn app_state_saves_validates_and_reopens_invalid_nom_file_until_fixed() {
        let workspace = unique_temp_vault("invalid-nom-ipc");
        let vault_dir = workspace.join("vault");
        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .core()
            .configure_core_plugins_dir(&repo_core_plugins_dir())
            .expect("core plugins must load");
        let snapshot = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8 path"), true)
            .expect("open seeded vault");
        let target_entity = snapshot.entities[0].clone();
        let original = state
            .core()
            .get_entity(&target_entity.id)
            .expect("load seeded entity");

        let broken_source =
            "NOM 1.0.0\n\ndocument 4bRoKeN001 2026-12-06T00:00:00Z {\n    text b1 2026-12-06T00:00:00Z {\n        body \"unterminated\n    }\n}\n";
        let validation = state
            .core()
            .validate_raw_nom(Some(&original.relative_path), broken_source)
            .expect("validate_raw_nom must succeed");
        assert!(!validation.valid);
        let diag = validation
            .diagnostic
            .expect("broken source must report diagnostic");
        assert_eq!(diag.start_line, 5);

        let saved_invalid = state
            .core()
            .save_raw_nom_file(&original.relative_path, broken_source)
            .expect("saving faulty .nom must succeed");
        let saved_json =
            serde_json::to_value(&saved_invalid).expect("serialize RawNomSaveResultDto");
        assert_eq!(saved_json["status"], Value::String("invalid".into()));
        assert_eq!(saved_json["diagnostic"]["startLine"], Value::from(5));

        let reopened = state
            .core()
            .open_vault_file(&original.relative_path, None)
            .expect("opening broken .nom must return InvalidNom");
        let reopened_json = serde_json::to_value(&reopened).expect("serialize OpenedVaultFileDto");
        assert_eq!(reopened_json["kind"], Value::String("invalid_nom".into()));
        assert_eq!(reopened_json["rawNom"], Value::String(broken_source.into()));

        let recovered = state
            .core()
            .save_raw_nom_file(&original.relative_path, &original.raw_nom)
            .expect("saving repaired .nom must succeed");
        let recovered_json = serde_json::to_value(&recovered).expect("serialize recovered result");
        assert_eq!(recovered_json["status"], Value::String("valid".into()));
        assert_eq!(
            recovered_json["detail"]["file"]["entity"]["id"],
            Value::String(original.file.entity.id)
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn app_state_enforces_host_permission_approval_capabilities_and_watch_cleanup() {
        use stratomicon_core::CoreEvent;

        let root = unique_temp_vault("appstate-perm");
        let vault_dir = root.join("vault");
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("files-host");
        fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 7fIlEsHo02 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read system_fs:write\n}\n",
        )
        .expect("write plugin.nom");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .configure_config_path(&root.join("config.nom"))
            .expect("configure config.nom");
        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let _ = state
            .set_allow_external_plugins(true)
            .expect("allow external");

        let unapproved_caps = state
            .plugin_system_fs_capabilities("files-host")
            .expect("capabilities must not throw");
        assert!(!unapproved_caps.can_read);
        assert!(!unapproved_caps.can_write);
        assert!(state
            .core()
            .require_plugin_host_permission("files-host", PluginPermission::SystemFsRead)
            .is_err());

        let approved = state
            .set_plugin_host_permissions("files-host", &["system_fs:write".to_owned()])
            .expect("approve system_fs:write");
        assert!(approved
            .approved_host_permissions
            .contains(&"system_fs:read"));
        assert!(approved
            .approved_host_permissions
            .contains(&"system_fs:write"));

        let approved_caps = state
            .plugin_system_fs_capabilities("files-host")
            .expect("approved capabilities");
        assert!(approved_caps.can_read);
        assert!(approved_caps.can_write);
        assert!(!approved_caps.can_trash);
        assert!(!approved_caps.can_open_terminal);

        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured_clone = Arc::clone(&captured);
        let _sub_id = state
            .core()
            .subscribe_events(Arc::new(move |envelope| {
                if let CoreEvent::SystemFsChanged { watch_id, .. } = &envelope.event {
                    if let Ok(mut list) = captured_clone.lock() {
                        list.push(watch_id.clone());
                    }
                }
            }))
            .expect("subscribe core events");

        let watch_id = state
            .plugin_system_fs_watch_directory(
                "files-host",
                watched_dir.to_str().expect("utf8 watched"),
            )
            .expect("start watch");
        fs::write(watched_dir.join("ping.txt"), "hi").expect("write watched file");

        let mut received = false;
        for _ in 0..40 {
            if captured
                .lock()
                .expect("lock captured")
                .iter()
                .any(|id| id == &watch_id)
            {
                received = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert!(
            received,
            "directory watcher must emit SystemFsChanged event"
        );

        let _ = state
            .set_plugin_host_permissions("files-host", &[])
            .expect("revoke host permissions");
        let after_revoke_caps = state
            .plugin_system_fs_capabilities("files-host")
            .expect("post-revoke capabilities");
        assert!(!after_revoke_caps.can_read);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn core_plugin_and_vault_close_events_revoke_system_fs_watchers() {
        let root = unique_temp_vault("appstate-event-revoke");
        let vault_dir = root.join("vault");
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("files-host");
        fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 7fIlEsHo03 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
        )
        .expect("write plugin.nom");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .configure_config_path(&root.join("config.nom"))
            .expect("configure config.nom");
        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let _ = state
            .core()
            .set_allow_external_plugins(true)
            .expect("allow external");
        let _ = state
            .core()
            .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
            .expect("approve system_fs:read");

        let first_watch = state
            .plugin_system_fs_watch_directory(
                "files-host",
                watched_dir.to_str().expect("utf8 watched"),
            )
            .expect("start first watch");
        // Simulate revocation triggered via CoreApi/embedded HTTP rather than AppState wrapper.
        let _ = state
            .core()
            .set_plugin_host_permissions("files-host", &[])
            .expect("revoke via core");

        let mut revoked_on_plugins_changed = false;
        for _ in 0..40 {
            if !state.system_fs_runtime().has_active_watch(&first_watch) {
                revoked_on_plugins_changed = true;
                break;
            }
            thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            revoked_on_plugins_changed,
            "CoreEvent::PluginsChanged must revoke active watcher"
        );

        let _ = state
            .core()
            .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
            .expect("re-approve system_fs:read");
        let second_watch = state
            .plugin_system_fs_watch_directory(
                "files-host",
                watched_dir.to_str().expect("utf8 watched"),
            )
            .expect("start second watch");

        // Simulate vault close triggered via CoreApi/embedded HTTP rather than AppState::close_vault.
        let _ = state.core().close_vault().expect("close vault via core");
        assert!(
            !state.system_fs_runtime().has_active_watch(&second_watch),
            "CoreEvent::VaultClosed must immediately revoke active watcher"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn app_state_window_close_handshake_is_one_shot_until_allowed() {
        let state = AppState::new(RuntimeMode::LocalVault);
        assert!(
            !state.is_window_close_allowed(),
            "native close must initially intercept for frontend state flush"
        );
        assert!(
            state.try_begin_window_close_flush(),
            "first native close request must claim close-flush handshake"
        );
        assert!(
            !state.try_begin_window_close_flush(),
            "duplicate native close requests must not spawn parallel fallback timers"
        );
        state.mark_window_close_allowed();
        assert!(
            state.is_window_close_allowed(),
            "window close must proceed after frontend flush or fallback timeout completes"
        );
    }
}
