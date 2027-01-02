// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unit tests for [`crate::ipc::AppState`], IPC error serialization, and desktop `system_fs` gating.

#[cfg(test)]
use std::collections::BTreeMap;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use stratomicon_core::{CoreError, CORE_VERSION, LOCAL_SETTINGS_FILE_NAME};
use stratomicon_protocol::{
    CoreBridgeError, CoreEventDto, CoreEventEnvelopeDto, CreateEntityRequestDto, EntityFilterDto,
    NomArgTokenDto, NomBlockDto, NomBlockMemberDto, NomFieldDto, OpenedVaultFileDto,
    PluginSettingsGetRequestDto, PluginSettingsSetRequestDto, SettingsScopeDto,
    SettingsSetRequestDto,
};

use crate::core_plugins::build_core_plugin_whitelist;

use super::*;

static TEMP_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_temp_vault(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .as_nanos();
    let sequence = TEMP_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "stratomicon-ipc-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ))
}

#[test]
fn runtime_status_response_maps_core_metadata_and_json_contract() {
    let state = AppState::new(RuntimeMode::LocalVault);
    let status = state
        .core()
        .get_runtime_status()
        .expect("initial status request must succeed");

    assert_eq!(status.application_name, "Stratomicon");
    assert_eq!(status.core_version, CORE_VERSION);
    assert_eq!(status.health, "ready");
    assert_eq!(status.mode, "local_vault");
    assert!(status.external_plugins_path.is_none());
    assert!(status.vault_path.is_none());

    let json = serde_json::to_value(&status).expect("status must serialize to JSON");
    assert_eq!(json["applicationName"], Value::String("Stratomicon".into()));
    assert_eq!(json["coreVersion"], Value::String(CORE_VERSION.into()));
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
            attributes: BTreeMap::new(),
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
        attributes: BTreeMap::new(),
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
    let saved = core
        .save_entity(edited, &created.revision)
        .expect("save_entity must succeed");
    assert!(saved.raw_nom.contains("Updated IPC **body**"));
    assert!(!saved.raw_nom.contains("\n    title "));
    assert_ne!(saved.revision, created.revision);

    let moved = core
        .move_entity(
            &saved.file.entity.id,
            "archive/IPC Renamed.nom",
            Some(&saved.revision),
        )
        .expect("move_entity must succeed");
    assert_eq!(moved.relative_path, "archive/IPC Renamed.nom");
    assert_eq!(moved.title, "IPC Renamed");

    let raw_saved = core
        .save_raw_nom(&moved.file.entity.id, &moved.raw_nom, &moved.revision)
        .expect("save_raw_nom must succeed");
    assert_eq!(raw_saved.file.entity.id, moved.file.entity.id);

    let rebuilt = core.rebuild_index().expect("rebuild_index must succeed");
    assert_eq!(rebuilt.entity_count, snapshot.stats.entity_count + 1);

    let after_delete = core
        .delete_entity(&moved.file.entity.id, Some(&raw_saved.revision))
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
        .any(|plugin| plugin.id == "app-pdf" && plugin.risk_label == "High (WASM + host)"));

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
        } if plugin_id == "app-pdf"
    ));

    let metadata = state
        .core()
        .invoke_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "paper.pdf" }),
        )
        .expect("app-pdf WASM command must succeed over AppState");
    assert_eq!(metadata["pdfVersion"], Value::String("1.5".into()));
    assert_eq!(metadata["isValidPdf"], Value::Bool(true));

    let opened_txt = state
        .core()
        .open_vault_file("readme.txt", None)
        .expect("open_vault_file must handle raw text");
    let txt_revision = match opened_txt {
        OpenedVaultFileDto::RawText {
            content, revision, ..
        } => {
            assert_eq!(content, "Raw text");
            Some(revision)
        }
        _ => None,
    }
    .expect("expected RawText");
    let saved_txt = state
        .core()
        .save_raw_text_file("readme.txt", "Raw text edited", &txt_revision)
        .expect("save_raw_text_file must persist");
    assert_eq!(saved_txt.content, "Raw text edited");
    assert_ne!(saved_txt.revision, txt_revision);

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
fn desktop_app_starts_stops_embedded_server_shares_live_core_and_enforces_settings() {
    use std::net::TcpListener;

    let temp_root = unique_temp_vault("embedded-server");
    let temp_vault = temp_root.join("vault");
    let settings_path = temp_root.join(LOCAL_SETTINGS_FILE_NAME);
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&repo_core_plugins_dir())
        .expect("core plugins must load");
    let _ = state
        .core()
        .configure_settings_path(&settings_path)
        .expect("settings.json must initialize");
    let _ = state
        .core()
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open");

    let ephemeral_port = TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .expect("ephemeral addr")
        .port();
    let bind_address = format!("127.0.0.1:{ephemeral_port}");

    let server_scope = SettingsScopeDto {
        kind: "global".into(),
        name: "server".into(),
    };
    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "device".into(),
            expected_vault_epoch: None,
            key: "bind_address".into(),
            scope: server_scope.clone(),
            value: serde_json::json!(bind_address),
        })
        .expect("bind_address must persist to settings.json");
    assert!(state
        .maybe_auto_start_server()
        .expect("auto_start check")
        .is_none());
    assert_eq!(state.get_server_status().expect("status").state, "stopped");

    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "device".into(),
            expected_vault_epoch: None,
            key: "auto_start".into(),
            scope: server_scope,
            value: serde_json::json!(true),
        })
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

    verify_app_state_plugin_settings_isolation(&state);

    let stopped = state.stop_server().expect("stop_server must succeed");
    assert_eq!(stopped.state, "stopped");
    assert!(stopped.listen_address.is_none());

    let _ = fs::remove_dir_all(&temp_root);
}

#[cfg(not(target_os = "android"))]
fn verify_app_state_plugin_settings_isolation(state: &AppState) {
    let read_editor = state
        .core()
        .plugin_settings_get(PluginSettingsGetRequestDto {
            key: Some("tab_width".into()),
            plugin_id: "app-pdf".into(),
            scope: SettingsScopeDto {
                kind: "global".into(),
                name: "editor".into(),
            },
            view: None,
        })
        .expect("app-pdf plugin must read public editor.tab_width");
    assert_eq!(read_editor.value, Some(serde_json::json!(4)));

    assert_eq!(
        state
            .core()
            .plugin_settings_get(PluginSettingsGetRequestDto {
                key: Some("auto_start".into()),
                plugin_id: "app-pdf".into(),
                scope: SettingsScopeDto {
                    kind: "global".into(),
                    name: "server".into(),
                },
                view: None,
            })
            .expect_err("app-pdf must not read non-public global:server domain")
            .code(),
        "config_scope_forbidden"
    );

    let pdf_settings = state
        .core()
        .plugin_settings_set(PluginSettingsSetRequestDto {
            bucket: "device".into(),
            expected_vault_epoch: None,
            key: "default_zoom".into(),
            plugin_id: "app-pdf".into(),
            scope: SettingsScopeDto {
                kind: "plugin".into(),
                name: "app-pdf".into(),
            },
            value: serde_json::json!(110),
        })
        .expect("app-pdf plugin must set own settings option");
    assert_eq!(
        pdf_settings.effective_entries["default_zoom"],
        serde_json::json!(110)
    );

    assert_eq!(
        state
            .core()
            .plugin_settings_set(PluginSettingsSetRequestDto {
                bucket: "device".into(),
                expected_vault_epoch: None,
                key: "auto_start".into(),
                plugin_id: "app-pdf".into(),
                scope: SettingsScopeDto {
                    kind: "global".into(),
                    name: "server".into(),
                },
                value: serde_json::json!(false),
            })
            .expect_err("plugin must not modify global:server scope")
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
    assert_eq!(initial_logs.lines, Vec::new());

    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "device".into(),
            expected_vault_epoch: None,
            key: "enabled".into(),
            scope: SettingsScopeDto {
                kind: "global".into(),
                name: "logging".into(),
            },
            value: serde_json::json!(true),
        })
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
            .plugin_get_logs("app-pdf")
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
    let settings_path = temp_root.join(LOCAL_SETTINGS_FILE_NAME);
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
        .configure_settings_path(&settings_path)
        .expect("settings.json must initialize");
    let report = state
        .core()
        .configure_core_plugins_dir_verified(&core_plugins, &whitelist, &[])
        .expect("verified core plugin loading must succeed");
    assert_eq!(report.rejected, Vec::new());
    assert!(report.loaded_ids.iter().any(|id| id == "app-docs"));
    assert!(report.loaded_ids.iter().any(|id| id == "app-log"));
    assert!(report.loaded_ids.iter().any(|id| id == "app-pdf"));

    let ext_dir = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("ext-tool");
    fs::create_dir_all(&ext_dir).expect("external plugin dir");
    fs::write(
        ext_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 1eXtToOl01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-tool\n    name \"External Tool\"\n    version 0.1.0\n    origin external\n    permissions file:read\n}\n",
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
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let parent_dir = workspace.join("vaults");
    let target_dir = workspace.join("moved");
    fs::create_dir_all(&parent_dir).expect("parent dir");
    fs::create_dir_all(&target_dir).expect("target dir");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&settings_path)
        .expect("settings.json init");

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
    assert_eq!(after_remove.vaults, Vec::new());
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
            attributes: BTreeMap::new(),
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
        (IpcError::InvalidClipboardFiles, "invalid_clipboard_files"),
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
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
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
        .configure_settings_path(&settings_path)
        .expect("settings.json init");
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
        Value::String("app-pdf".into())
    );
    assert_eq!(
        encoded_entry["effectiveHandler"],
        Value::String("plugin:app-pdf".into())
    );
    assert_eq!(
        encoded_entry["availablePlugins"][0]["handlerId"],
        Value::String("plugin:app-pdf".into())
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
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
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
        .configure_settings_path(&settings_path)
        .expect("settings.json init");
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
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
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
        .configure_settings_path(&settings_path)
        .expect("settings init");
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
            "app-docs",
            "Welcome to Stratomicon.nom",
            "archive/Welcome Moved.nom",
            None,
        )
        .expect("app-base with file:write must move .nom file");
    assert!(moved_nom.is_nom);
    assert_eq!(moved_nom.new_relative_path, "archive/Welcome Moved.nom");

    let moved_txt = state
        .core()
        .move_vault_file("notes/draft.txt", "archive/final.txt", None)
        .expect("host move_vault_file must move non-.nom file");
    assert!(!moved_txt.is_nom);
    assert_eq!(moved_txt.new_relative_path, "archive/final.txt");
    assert_eq!(
        state
            .core()
            .resolve_vault_file_path("archive/final.txt")
            .expect("moved file path must resolve"),
        fs::canonicalize(vault_dir.join("archive").join("final.txt"))
            .expect("canonical moved file path")
    );

    let denied = state
        .core()
        .plugin_move_vault_file("app-graph", "archive/final.txt", "final.txt", None)
        .expect_err("app-graph plugin without file:write must be denied");
    assert_eq!(denied.code(), "plugin_permission_denied");

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn rename_folder_and_plugin_rename_folder_serialize_dto_enforce_permissions_and_report_collisions()
{
    let workspace = unique_temp_vault("rename-folder-ipc");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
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
        .configure_settings_path(&settings_path)
        .expect("settings init");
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
        .plugin_rename_folder("app-docs", "projects", "initiatives")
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
            .plugin_rename_folder("app-docs", "journal", "archive")
            .expect_err("existing folder collision")
            .code(),
        "folder_already_exists"
    );
    assert_eq!(
        state
            .core()
            .plugin_rename_folder("app-docs", "journal", "README")
            .expect_err("existing file collision")
            .code(),
        "target_path_is_file"
    );
    assert_eq!(
        state
            .core()
            .plugin_rename_folder("app-docs", "missing", "valid")
            .expect_err("missing source folder")
            .code(),
        "folder_not_found"
    );
    assert_eq!(
        state
            .core()
            .plugin_rename_folder("app-docs", "journal", "bad/name")
            .expect_err("invalid folder name")
            .code(),
        "invalid_folder_name"
    );
    assert_eq!(
        state
            .core()
            .plugin_rename_folder("app-graph", "journal", "blocked")
            .expect_err("app-graph without file:write must be denied")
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
        .save_raw_nom_file(&original.relative_path, broken_source, &original.revision)
        .expect("saving faulty .nom must succeed");
    let saved_json = serde_json::to_value(&saved_invalid).expect("serialize RawNomSaveResultDto");
    assert_eq!(saved_json["status"], Value::String("invalid".into()));
    assert_eq!(saved_json["diagnostic"]["startLine"], Value::from(5));
    let invalid_rev = saved_json["revision"]
        .as_str()
        .expect("invalid save must return revision")
        .to_owned();

    let reopened = state
        .core()
        .open_vault_file(&original.relative_path, None)
        .expect("opening broken .nom must return InvalidNom");
    let reopened_json = serde_json::to_value(&reopened).expect("serialize OpenedVaultFileDto");
    assert_eq!(reopened_json["kind"], Value::String("invalid_nom".into()));
    assert_eq!(reopened_json["rawNom"], Value::String(broken_source.into()));
    assert_eq!(
        reopened_json["revision"],
        Value::String(invalid_rev.clone())
    );

    let recovered = state
        .core()
        .save_raw_nom_file(&original.relative_path, &original.raw_nom, &invalid_rev)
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
        "NOM 1.0.0\n\nplugin 7fIlEsHo02 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read system_fs:write\n}\n",
    )
    .expect("write plugin.nom");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings.json");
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
    assert!(approved_caps.can_disk_space);
    assert!(approved_caps.can_write);
    assert!(!approved_caps.can_trash);
    assert!(!approved_caps.can_open_terminal);
    assert!(!approved_caps.can_read_devices);
    assert!(!approved_caps.can_watch_devices);
    assert!(!approved_caps.can_unmount);
    assert!(!approved_caps.can_eject);
    assert!(!approved_caps.can_mount_device);

    let captured = Arc::new(Mutex::new(Vec::<(String, Option<String>)>::new()));
    let captured_clone = Arc::clone(&captured);
    let _sub_id = state
        .core()
        .subscribe_events(Arc::new(move |envelope| {
            if let CoreEvent::SystemFsChanged {
                owner_plugin_id,
                watch_id,
                ..
            } = &envelope.event
            {
                if let Ok(mut list) = captured_clone.lock() {
                    list.push((watch_id.clone(), owner_plugin_id.clone()));
                }
            }
        }))
        .expect("subscribe core events");

    let watch_id = state
        .plugin_system_fs_watch_directory("files-host", watched_dir.to_str().expect("utf8 watched"))
        .expect("start watch");
    fs::write(watched_dir.join("ping.txt"), "hi").expect("write watched file");

    let mut received = false;
    for _ in 0..40 {
        if captured
            .lock()
            .expect("lock captured")
            .iter()
            .any(|(id, owner)| id == &watch_id && owner.as_deref() == Some("files-host"))
        {
            received = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(
        received,
        "directory watcher must emit owner-scoped SystemFsChanged event"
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
fn system_devices_permissions_gate_capabilities_disk_space_and_device_watch_revocation() {
    let root = unique_temp_vault("appstate-devices-perms");
    let vault_dir = root.join("vault");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("devices-host");
    fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 9dEvIpC001 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id devices-host
    name "Devices host"
    version 1.0.0
    origin external
    permissions system_fs:read system_devices:read system_devices:manage
    ui ui-main 2026-12-30T00:00:00Z {
        entry "ui/index.js"
    }
}
"#,
    )
    .expect("write plugin manifest");
    fs::write(
        plugin_dir.join("ui/index.js"),
        "export function activate() {}\n",
    )
    .expect("write ui entry");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");

    // Unapproved plugin cannot start a device watch.
    assert!(state
        .plugin_system_fs_watch_devices("devices-host")
        .is_err());

    // Approving system_devices:manage automatically grants declared system_devices:read.
    let approved = state
        .set_plugin_host_permissions("devices-host", &["system_devices:manage".to_owned()])
        .expect("approve system_devices:manage");
    assert!(approved
        .approved_host_permissions
        .contains(&"system_devices:read"));
    assert!(approved
        .approved_host_permissions
        .contains(&"system_devices:manage"));

    let caps = state
        .plugin_system_fs_capabilities("devices-host")
        .expect("device capabilities");
    assert!(caps.can_read_devices);
    assert!(caps.can_watch_devices);
    assert!(caps.can_unmount);
    assert!(caps.can_eject);
    assert_eq!(caps.can_mount_device, cfg!(target_os = "linux"));
    assert!(!caps.can_disk_space);

    let watch_id = state
        .plugin_system_fs_watch_devices("devices-host")
        .expect("watch devices");
    assert!(state.system_fs_runtime().has_active_device_watch(&watch_id));

    // Revoking host permissions detaches active device watches immediately.
    let _ = state
        .set_plugin_host_permissions("devices-host", &[])
        .expect("revoke device permissions");
    assert!(
        !state.system_fs_runtime().has_active_device_watch(&watch_id),
        "revoking system_devices:read must detach active device watches"
    );

    // Verify desktop disk space and enriched places return populated capacity on temp dir.
    let space = crate::system_fs::get_disk_space(
        vault_dir.to_str().expect("utf8 vault"),
        Some(state.core()),
    )
    .expect("get disk space");
    assert!(space.total_bytes > 0, "expected positive total_bytes");
    assert!(space.available_bytes <= space.total_bytes);

    let places = crate::system_fs::list_places();
    assert!(
        places
            .iter()
            .any(|place| place.total_bytes.unwrap_or(0) > 0),
        "list_places must enrich places with disk space metadata"
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn plugin_system_fs_cancel_job_enforces_ownership_and_any_system_fs_permission() {
    let root = unique_temp_vault("appstate-cancel-isolation");
    let vault_dir = root.join("vault");
    let plugins_root = vault_dir.join(".stratomicon").join("plugins");

    for (id, entity_id, perms) in [
        ("plugin-alpha", "7pLuGaLp01", "system_fs:read"),
        ("plugin-beta", "7pLuGbEt02", "system_fs:trash"),
        ("plugin-launch", "7pLuGlAu03", "os:launch"),
    ] {
        let dir = plugins_root.join(id);
        fs::create_dir_all(dir.join("ui")).expect("create plugin dir");
        fs::write(
            dir.join("plugin.nom"),
            format!(
                "NOM 1.0.0\n\nplugin {entity_id} 2026-12-06T00:00:00Z {{\n    plugin_spec 0.5.0\n    id {id}\n    name \"{id}\"\n    version 0.1.0\n    origin external\n    permissions {perms}\n}}\n"
            ),
        )
        .expect("write plugin.nom");
    }

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = state
        .set_plugin_host_permissions("plugin-alpha", &["system_fs:read".to_owned()])
        .expect("approve alpha read");
    let _ = state
        .set_plugin_host_permissions("plugin-beta", &["system_fs:trash".to_owned()])
        .expect("approve beta trash");
    let _ = state
        .set_plugin_host_permissions("plugin-launch", &["os:launch".to_owned()])
        .expect("approve launch only");

    let lease = state
        .system_fs_runtime()
        .register_job("plugin-alpha", Some("alpha-job-1"))
        .expect("register alpha job");

    // Plugin holding only os:launch (no system_fs:*) must be denied by permission gate.
    assert_eq!(
        state
            .plugin_system_fs_cancel_job("plugin-launch", "alpha-job-1")
            .expect_err("os:launch-only plugin must be denied cancel_job")
            .code(),
        "plugin_permission_denied"
    );

    // Plugin B holds system_fs:trash (passes permission gate) but cannot cancel Plugin A's job.
    assert!(
        !state
            .plugin_system_fs_cancel_job("plugin-beta", "alpha-job-1")
            .expect("cross-plugin cancel must return Ok(false)"),
        "Plugin B must never cancel Plugin A's job"
    );
    assert!(!lease.cancel_flag().load(Ordering::SeqCst));

    // Plugin B CAN cancel its own job while holding only system_fs:trash (without system_fs:read).
    let beta_lease = state
        .system_fs_runtime()
        .register_job("plugin-beta", Some("beta-job-1"))
        .expect("register beta job");
    assert!(state
        .plugin_system_fs_cancel_job("plugin-beta", "beta-job-1")
        .expect("trash-only plugin must cancel its own job"));
    assert!(beta_lease.cancel_flag().load(Ordering::SeqCst));

    // Plugin A cancels its own job cleanly.
    assert!(state
        .plugin_system_fs_cancel_job("plugin-alpha", "alpha-job-1")
        .expect("owner must cancel its own job"));
    assert!(lease.cancel_flag().load(Ordering::SeqCst));

    drop(lease);
    drop(beta_lease);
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
        "NOM 1.0.0\n\nplugin 7fIlEsHo03 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
    )
    .expect("write plugin.nom");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings.json");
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
        .plugin_system_fs_watch_directory("files-host", watched_dir.to_str().expect("utf8 watched"))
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
        .plugin_system_fs_watch_directory("files-host", watched_dir.to_str().expect("utf8 watched"))
        .expect("start second watch");

    // Simulate vault close triggered via CoreApi/embedded HTTP rather than AppState::close_vault.
    let _ = state.core().close_vault().expect("close vault via core");
    assert!(
        !state.system_fs_runtime().has_active_watch(&second_watch),
        "CoreEvent::VaultClosed must immediately revoke active watcher"
    );

    // Post-condition guard also rejects starting a watcher when no vault is open.
    assert!(state
        .plugin_system_fs_watch_directory("files-host", watched_dir.to_str().expect("utf8 watched"))
        .is_err());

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

#[test]
fn ipc_error_propagates_structured_revision_conflict_details_for_modified_and_deleted_files() {
    let vault_dir = unique_temp_vault("ipc-occ");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&repo_core_plugins_dir())
        .expect("core plugins must load");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("open vault");

    let initial = state
        .core()
        .get_entity("4wElC0mE1a")
        .expect("load seeded entity");
    let mut updated = initial.file.clone();
    updated.entity.blocks.push(NomBlockDto {
        attributes: BTreeMap::new(),
        children: vec![NomBlockMemberDto::Field(NomFieldDto {
            arguments: vec![NomArgTokenDto::Quoted("Concurrent update".into())],
            name: "body".into(),
        })],
        directive: "text".into(),
        id: "b1IpCc".into(),
        modified: None,
    });
    let saved = state
        .core()
        .save_entity(updated, &initial.revision)
        .expect("first save succeeds");

    let stale_err: IpcError = state
        .core()
        .save_entity(initial.file, &initial.revision)
        .expect_err("stale save must fail with RevisionConflict")
        .into();
    let stale_json = serde_json::to_value(&stale_err).expect("serialize IpcError");
    assert_eq!(
        stale_json["code"],
        Value::String("revision_conflict".into())
    );
    assert_eq!(
        stale_json["expectedRevision"],
        Value::String(initial.revision.clone())
    );
    assert_eq!(stale_json["currentRevision"], Value::String(saved.revision));

    let deleted_conflict = IpcError::Core(CoreError::RevisionConflict {
        current_revision: None,
        expected_revision: initial.revision.clone(),
        target: "notes/Missing.nom".to_owned(),
    });
    let deleted_json = serde_json::to_value(&deleted_conflict).expect("serialize deleted conflict");
    assert_eq!(
        deleted_json["code"],
        Value::String("revision_conflict".into())
    );
    assert_eq!(
        deleted_json["expectedRevision"],
        Value::String(initial.revision)
    );
    assert_eq!(deleted_json["currentRevision"], Value::Null);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[cfg(not(target_os = "android"))]
#[test]
fn revoking_host_permissions_disabling_plugin_or_closing_vault_cancels_active_system_fs_jobs() {
    let root = unique_temp_vault("job-revocation");
    let vault_dir = root.join("vault");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsJb01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read system_fs:write\n}\n",
    )
    .expect("write plugin.nom");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings.json");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:write".to_owned()])
        .expect("approve system_fs:write");

    // 1. Revoking host permissions via AppState must cancel active job immediately.
    let perm_lease = state
        .system_fs_runtime()
        .register_job("files-host", Some("delete-job-1"))
        .expect("register job 1");
    let _ = state
        .set_plugin_host_permissions("files-host", &[])
        .expect("revoke host permissions");
    assert!(
        perm_lease.cancel_flag().load(Ordering::SeqCst),
        "revoking host permissions must immediately cancel active system_fs jobs"
    );
    drop(perm_lease);

    // 2. Disabling plugin via AppState must cancel active job immediately.
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:write".to_owned()])
        .expect("re-approve system_fs:write");
    let disable_lease = state
        .system_fs_runtime()
        .register_job("files-host", Some("delete-job-2"))
        .expect("register job 2");
    let _ = state
        .set_plugin_enabled("files-host", false)
        .expect("disable plugin");
    assert!(
        disable_lease.cancel_flag().load(Ordering::SeqCst),
        "disabling plugin must immediately cancel active system_fs jobs"
    );
    drop(disable_lease);

    // 3. Disabling external plugins globally must cancel active job immediately.
    let _ = state
        .set_plugin_enabled("files-host", true)
        .expect("re-enable plugin");
    let external_lease = state
        .system_fs_runtime()
        .register_job("files-host", Some("delete-job-3"))
        .expect("register job 3");
    let _ = state
        .set_allow_external_plugins(false)
        .expect("disable external plugins");
    assert!(
        external_lease.cancel_flag().load(Ordering::SeqCst),
        "disabling external plugins must immediately cancel active system_fs jobs"
    );
    drop(external_lease);

    // 4. Revoking via CoreApi directly (emitting CoreEvent::PluginsChanged without active watches)
    // must reconcile and cancel active jobs off-lock.
    let _ = state
        .set_allow_external_plugins(true)
        .expect("re-allow external");
    let core_event_lease = state
        .system_fs_runtime()
        .register_job("files-host", Some("delete-job-4"))
        .expect("register job 4");
    let _ = state
        .core()
        .set_plugin_host_permissions("files-host", &[])
        .expect("revoke via core directly");
    let mut cancelled_on_event = false;
    for _ in 0..40 {
        if core_event_lease.cancel_flag().load(Ordering::SeqCst) {
            cancelled_on_event = true;
            break;
        }
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(
        cancelled_on_event,
        "CoreEvent::PluginsChanged must cancel active system_fs jobs even with zero active watches"
    );
    drop(core_event_lease);

    // 5. Closing the vault must cancel active jobs immediately.
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:write".to_owned()])
        .expect("re-approve for vault close");
    let close_lease = state
        .system_fs_runtime()
        .register_job("files-host", Some("delete-job-5"))
        .expect("register job 5");
    let _ = state.close_vault().expect("close vault");
    assert!(
        close_lease.cancel_flag().load(Ordering::SeqCst),
        "closing the vault must immediately cancel active system_fs jobs"
    );
    drop(close_lease);

    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn permission_scoped_system_fs_jobs_cancel_selectively_and_reject_stale_vault_epoch() {
    let root = unique_temp_vault("job-perm-scoped");
    let vault_dir = root.join("vault");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsJb02 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read system_fs:write\n}\n",
    )
    .expect("write plugin.nom");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = state
        .set_plugin_host_permissions(
            "files-host",
            &["system_fs:read".to_owned(), "system_fs:write".to_owned()],
        )
        .expect("approve read and write");

    let read_lease = state
        .register_verified_system_fs_job(
            "files-host",
            PluginPermission::SystemFsRead,
            SystemFsJobOperation::Search,
            Some("search-job-1"),
        )
        .expect("register verified read job");
    let write_lease = state
        .register_verified_system_fs_job(
            "files-host",
            PluginPermission::SystemFsWrite,
            SystemFsJobOperation::Delete,
            Some("delete-job-1"),
        )
        .expect("register verified write job");

    // Revoking only system_fs:write must cancel the write job while preserving the read job.
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
        .expect("revoke write only");
    assert!(
        write_lease.cancel_flag().load(Ordering::SeqCst),
        "revoking system_fs:write must cancel active SystemFsWrite job"
    );
    assert!(
        !read_lease.cancel_flag().load(Ordering::SeqCst),
        "retaining system_fs:read must preserve active SystemFsRead job"
    );

    // Batch helper cancels remaining read job cleanly.
    state
        .system_fs_runtime()
        .cancel_all_jobs_for_plugins(&["files-host".to_owned()]);
    assert!(read_lease.cancel_flag().load(Ordering::SeqCst));

    // Postcondition check rejects stale vault epoch.
    let current_epoch = state
        .core()
        .get_runtime_status()
        .expect("status")
        .vault_epoch;
    assert!(matches!(
        state.verify_system_fs_job_postcondition(
            "files-host",
            PluginPermission::SystemFsRead,
            current_epoch.saturating_add(1),
        ),
        Err(IpcError::Core(CoreError::StaleVaultEpoch))
    ));

    drop(read_lease);
    drop(write_lease);
    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn resolve_system_file_open_honors_file_handling_permissions_containment_and_revocation() {
    let root = unique_temp_vault("sys-file-open");
    let vault_dir = root.join("vault");
    let external_dir = root.join("external");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    fs::create_dir_all(plugin_dir.join("ui")).expect("create external plugin dir");
    fs::create_dir_all(vault_dir.join("photos")).expect("create vault photos dir");
    fs::create_dir_all(vault_dir.join("private")).expect("create excluded vault dir");
    fs::create_dir_all(&external_dir).expect("create external dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsOp01 2026-12-27T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read os:launch\n}\n",
    )
    .expect("write plugin.nom");

    let webp_bytes =
        b"RIFF\x18\x00\x00\x00WEBPVP8L\x0c\x00\x00\x00\x2f\x00\x00\x00\x00\x00\x00\x00";
    let outside_webp = external_dir.join("photo.webp");
    fs::write(&outside_webp, webp_bytes).expect("write outside webp");
    let vault_webp = vault_dir.join("photos").join("inside.webp");
    fs::write(&vault_webp, webp_bytes).expect("write inside webp");
    let excluded_webp = vault_dir.join("private").join("secret.webp");
    fs::write(&excluded_webp, webp_bytes).expect("write excluded webp");

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = state
        .core()
        .configure_core_plugins_dir_verified(
            &core_plugins_dir,
            &build_core_plugin_whitelist().expect("core plugin whitelist"),
            &[],
        )
        .expect("load core plugins");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "vault_shared".into(),
            expected_vault_epoch: None,
            key: "excluded_paths".into(),
            scope: SettingsScopeDto {
                kind: "global".into(),
                name: "core".into(),
            },
            value: serde_json::json!(["private/**"]),
        })
        .expect("set excluded paths");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");

    let outside_str = outside_webp.to_str().expect("utf8 outside path");

    // Unapproved system_fs:read must fail closed before reading any file.
    let unapproved_err = state
        .plugin_resolve_system_file_open("files-host", outside_str, None, None)
        .expect_err("unapproved system_fs:read must be rejected");
    assert_eq!(unapproved_err.code(), "host_permission_approval_required");

    // Approve system_fs:read and verify path validation rejects unsafe inputs.
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
        .expect("approve system_fs:read");
    for bad_path in [
        "",
        "relative/photo.webp",
        "/tmp/../etc/passwd",
        "/tmp/bad\0.webp",
        "/tmp/bad\u{202E}.webp",
    ] {
        let err = state
            .plugin_resolve_system_file_open("files-host", bad_path, None, None)
            .expect_err("unsafe path must be rejected");
        assert_eq!(err.code(), "system_fs_invalid_path");
    }

    // In-vault regular file delegates to openVaultFile without minting a grant.
    let in_vault = state
        .plugin_resolve_system_file_open(
            "files-host",
            vault_webp.to_str().expect("utf8 vault webp"),
            None,
            None,
        )
        .expect("in-vault webp resolves");
    assert_eq!(
        in_vault,
        ResolvedSystemFileOpenDto::VaultFile {
            relative_path: "photos/inside.webp".to_owned(),
        }
    );
    assert_eq!(state.system_fs_runtime().active_grant_count(), 0);

    // Missing in-vault non-excluded paths report the same system_fs_not_found code as missing outside paths.
    let missing_in_vault = vault_dir.join("photos").join("missing.webp");
    let missing_in_vault_err = state
        .plugin_resolve_system_file_open(
            "files-host",
            missing_in_vault.to_str().expect("utf8 missing vault path"),
            None,
            None,
        )
        .expect_err("missing in-vault file must fail");
    assert_eq!(missing_in_vault_err.code(), "system_fs_not_found");

    // .stratomicon/ and core.excluded_paths return Unhandled without existence leakage.
    for hidden_or_excluded in [
        vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("files-host")
            .join("plugin.nom"),
        vault_dir.join(".stratomicon").join("does-not-exist.webp"),
        excluded_webp.clone(),
        vault_dir.join("private").join("missing.webp"),
    ] {
        let outcome = state
            .plugin_resolve_system_file_open(
                "files-host",
                hidden_or_excluded.to_str().expect("utf8 hidden path"),
                None,
                None,
            )
            .expect("internal/excluded must return Unhandled without oracle");
        assert_eq!(outcome, ResolvedSystemFileOpenDto::Unhandled);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let vault_symlink = vault_dir.join("photos").join("escape.webp");
        symlink(&outside_webp, &vault_symlink).expect("create vault symlink");
        let symlink_err = state
            .plugin_resolve_system_file_open(
                "files-host",
                vault_symlink.to_str().expect("utf8 symlink"),
                None,
                None,
            )
            .expect_err("in-vault symlink must fail");
        assert_eq!(symlink_err.code(), "system_fs_invalid_path");

        let outside_symlink = external_dir.join("link.webp");
        symlink(&outside_webp, &outside_symlink).expect("create outside symlink");
        let outside_symlink_err = state
            .plugin_resolve_system_file_open(
                "files-host",
                outside_symlink.to_str().expect("utf8 outside symlink"),
                None,
                None,
            )
            .expect_err("out-of-vault symlink must fail");
        assert_eq!(outside_symlink_err.code(), "system_fs_invalid_path");
    }

    // Default Settings -> File handling routes .webp to app-media:viewer with a single-file grant.
    let resolved = state
        .plugin_resolve_system_file_open("files-host", outside_str, None, None)
        .expect("out-of-vault webp resolves to app-media");
    let grant_token = match resolved {
        ResolvedSystemFileOpenDto::PluginHandled {
            display_path,
            file_name,
            grant_token,
            mime_type,
            plugin_id,
            sibling_count,
            sibling_index,
            size_bytes,
            window_slot,
        } => {
            assert_eq!(display_path, outside_str);
            assert_eq!(file_name, "photo.webp");
            assert_eq!(mime_type, "image/webp");
            assert_eq!(plugin_id, "app-media");
            assert_eq!(sibling_count, 1);
            assert_eq!(sibling_index, 0);
            assert_eq!(window_slot, "viewer");
            assert_eq!(size_bytes, u64::try_from(webp_bytes.len()).expect("len"));
            Some(grant_token)
        }
        _ => None,
    }
    .expect("expected PluginHandled for .webp");
    assert_eq!(state.system_fs_runtime().active_grant_count(), 1);

    // Bounded base64 reader serves exact file bytes using only the capability token.
    let binary = state
        .read_system_file_grant_base64(&grant_token)
        .expect("base64 read via grant must succeed");
    assert_eq!(binary.file_name, "photo.webp");
    assert_eq!(binary.mime_type, "image/webp");
    assert_eq!(
        stratomicon_library::decode_base64_strict(&binary.bytes_base64, 1024).expect("valid b64"),
        webp_bytes
    );

    // Bounded media prober inspects the granted image header using only the capability token.
    let probe = state
        .probe_system_file_grant_media(&grant_token)
        .expect("media probe via grant must succeed");
    assert_eq!(probe.container, "webp");
    assert_eq!(probe.media_kind, "image");
    assert_eq!(probe.declared_mime, "image/webp");
    assert!(!probe.extension_mismatch);

    // Explicit revoke invalidates the token immediately.
    assert!(state
        .revoke_system_file_grant(&grant_token)
        .expect("revoke token"));
    assert_eq!(
        state
            .read_system_file_grant_base64(&grant_token)
            .expect_err("revoked grant must fail")
            .code(),
        "system_fs_not_found"
    );
    assert_eq!(
        state
            .probe_system_file_grant_media(&grant_token)
            .expect_err("revoked grant must fail probe")
            .code(),
        "system_fs_not_found"
    );

    #[cfg(unix)]
    {
        // Replacing a granted file with a different inode invalidates and evicts the grant.
        let swap_path = external_dir.join("swap.webp");
        let replacement_path = external_dir.join("swap-new.webp");
        fs::write(&swap_path, webp_bytes).expect("write initial swap webp");
        let swap_str = swap_path.to_str().expect("utf8 swap path");
        let swap_token = match state
            .plugin_resolve_system_file_open("files-host", swap_str, None, None)
            .expect("mint grant for swap webp")
        {
            ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => Some(grant_token),
            _ => None,
        }
        .expect("expected PluginHandled for swap.webp");
        fs::write(&replacement_path, webp_bytes).expect("write replacement webp");
        fs::rename(&replacement_path, &swap_path).expect("atomically replace inode");
        assert_eq!(
            state
                .read_system_file_grant_base64(&swap_token)
                .expect_err("inode swap must reject live grant")
                .code(),
            "system_fs_invalid_path"
        );
        assert_eq!(
            state.system_fs_runtime().active_grant_count(),
            0,
            "failed inode check must evict the stale grant"
        );
    }

    // Settings -> File handling = "external" returns ExternalOpen without minting a grant.
    let _ = state
        .core()
        .set_file_handler(".webp", "external")
        .expect("set .webp external");
    assert_eq!(
        state
            .plugin_resolve_system_file_open("files-host", outside_str, None, None)
            .expect("external override resolves"),
        ResolvedSystemFileOpenDto::ExternalOpen {
            absolute_path: outside_str.to_owned(),
            file_name: "photo.webp".to_owned(),
            mime_type: "image/webp".to_owned(),
        }
    );
    assert_eq!(state.system_fs_runtime().active_grant_count(), 0);

    // Settings -> File handling = "none" returns Unhandled so caller can fall back.
    let _ = state
        .core()
        .set_file_handler(".webp", "none")
        .expect("set .webp none");
    assert_eq!(
        state
            .plugin_resolve_system_file_open("files-host", outside_str, None, None)
            .expect("none override resolves"),
        ResolvedSystemFileOpenDto::Unhandled
    );

    // Restore automatic handling, mint a grant, and verify revocation on caller permission revoke & target disable & vault close.
    let _ = state
        .core()
        .set_file_handler(".webp", "auto")
        .expect("restore .webp auto");
    let token_for_perm_revoke = match state
        .plugin_resolve_system_file_open("files-host", outside_str, None, None)
        .expect("mint grant 1")
    {
        ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => Some(grant_token),
        _ => None,
    }
    .expect("expected PluginHandled for perm revoke test");
    let _ = state
        .set_plugin_host_permissions("files-host", &[])
        .expect("revoke system_fs:read");
    assert_eq!(state.system_fs_runtime().active_grant_count(), 0);
    assert!(state
        .read_system_file_grant_base64(&token_for_perm_revoke)
        .is_err());

    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
        .expect("re-approve system_fs:read");
    let token_for_target_disable = match state
        .plugin_resolve_system_file_open("files-host", outside_str, None, None)
        .expect("mint grant 2")
    {
        ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => Some(grant_token),
        _ => None,
    }
    .expect("expected PluginHandled for target disable test");
    let _ = state
        .set_plugin_enabled("app-media", false)
        .expect("disable app-media");
    assert_eq!(state.system_fs_runtime().active_grant_count(), 0);
    assert!(state
        .read_system_file_grant_base64(&token_for_target_disable)
        .is_err());

    let _ = state
        .set_plugin_enabled("app-media", true)
        .expect("re-enable app-media");
    let token_for_vault_close = match state
        .plugin_resolve_system_file_open("files-host", outside_str, None, None)
        .expect("mint grant 3")
    {
        ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => Some(grant_token),
        _ => None,
    }
    .expect("expected PluginHandled for vault close test");
    let _ = state.close_vault().expect("close vault");
    assert_eq!(state.system_fs_runtime().active_grant_count(), 0);
    assert!(state
        .read_system_file_grant_base64(&token_for_vault_close)
        .is_err());

    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn system_file_grant_supports_same_folder_and_explicit_sibling_navigation_with_security_guards() {
    let root = unique_temp_vault("sys-file-siblings");
    let vault_dir = root.join("vault");
    let external_dir = root.join("pictures");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    fs::create_dir_all(plugin_dir.join("ui")).expect("create external plugin dir");
    fs::create_dir_all(&external_dir).expect("create pictures dir");
    fs::create_dir_all(external_dir.join("nested.png")).expect("create dir named like image");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsSb01 2026-12-29T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
    )
    .expect("write plugin.nom");

    let webp_bytes =
        b"RIFF\x18\x00\x00\x00WEBPVP8L\x0c\x00\x00\x00\x2f\x00\x00\x00\x00\x00\x00\x00";
    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde";
    let first_img = external_dir.join("01-alpha.png");
    let second_img = external_dir.join("02-Beta.webp");
    let third_img = external_dir.join("03-gamma.png");
    let hidden_img = external_dir.join(".hidden.png");
    let text_note = external_dir.join("notes.txt");
    let svg_img = external_dir.join("04-vector.svg");
    fs::write(&first_img, png_bytes).expect("write first image");
    fs::write(&second_img, webp_bytes).expect("write second image");
    fs::write(&third_img, png_bytes).expect("write third image");
    fs::write(&hidden_img, png_bytes).expect("write hidden image");
    fs::write(&text_note, b"not an image").expect("write text note");
    fs::write(
        &svg_img,
        b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1\" height=\"1\"/>",
    )
    .expect("write svg image");

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&first_img, external_dir.join("02-link.png")).expect("create image symlink");
    }

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = state
        .core()
        .configure_core_plugins_dir_verified(
            &core_plugins_dir,
            &build_core_plugin_whitelist().expect("core plugin whitelist"),
            &[],
        )
        .expect("load core plugins");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
        .expect("approve system_fs:read");

    // Override .svg to external so it is excluded from app-media:viewer sibling discovery.
    let _ = state
        .core()
        .set_file_handler(".svg", "external")
        .expect("set .svg external");

    // 1. Opening middle image automatically discovers sorted regular non-hidden matching siblings.
    let second_str = second_img.to_str().expect("utf8 second");
    let opened_second = state
        .plugin_resolve_system_file_open("files-host", second_str, None, None)
        .expect("open middle image");
    let token_second = match opened_second {
        ResolvedSystemFileOpenDto::PluginHandled {
            file_name,
            grant_token,
            sibling_count,
            sibling_index,
            ..
        } => {
            assert_eq!(file_name, "02-Beta.webp");
            assert_eq!(
                sibling_count, 3,
                "hidden, symlink, dir, txt, and external .svg excluded"
            );
            assert_eq!(sibling_index, 1);
            Some(grant_token)
        }
        _ => None,
    }
    .expect("expected PluginHandled for second image");

    // 2. Invalid offsets (0, 2, -2) fail closed.
    for bad_offset in [0, 2, -2] {
        let err = state
            .step_system_file_grant_sibling(&token_second, bad_offset)
            .expect_err("invalid sibling offset must fail");
        assert_eq!(err.code(), "system_fs_invalid_path");
    }

    // 3. Stepping backward reaches first image and stops cleanly at start boundary.
    let stepped_first = state
        .step_system_file_grant_sibling(&token_second, -1)
        .expect("step to previous image");
    let token_first = match stepped_first {
        ResolvedSystemFileOpenDto::PluginHandled {
            file_name,
            grant_token,
            sibling_count,
            sibling_index,
            ..
        } => {
            assert_eq!(file_name, "01-alpha.png");
            assert_eq!(sibling_count, 3);
            assert_eq!(sibling_index, 0);
            Some(grant_token)
        }
        _ => None,
    }
    .expect("expected PluginHandled for first image");
    assert_eq!(
        state
            .step_system_file_grant_sibling(&token_first, -1)
            .expect("boundary step before first must return Unhandled"),
        ResolvedSystemFileOpenDto::Unhandled
    );

    // 4. Deleting the middle image externally lets Next from first skip straight to third.
    fs::remove_file(&second_img).expect("remove middle image");
    let stepped_third = state
        .step_system_file_grant_sibling(&token_first, 1)
        .expect("step forward after middle deleted");
    let token_third = match stepped_third {
        ResolvedSystemFileOpenDto::PluginHandled {
            file_name,
            grant_token,
            sibling_count,
            sibling_index,
            ..
        } => {
            assert_eq!(file_name, "03-gamma.png");
            assert_eq!(sibling_count, 2);
            assert_eq!(sibling_index, 1);
            Some(grant_token)
        }
        _ => None,
    }
    .expect("expected PluginHandled for third image");
    assert_eq!(
        state
            .step_system_file_grant_sibling(&token_third, 1)
            .expect("boundary step past last must return Unhandled"),
        ResolvedSystemFileOpenDto::Unhandled
    );

    // 5. Explicit caller sibling order overrides alphabetical folder order cleanly.
    let explicit_order = vec![
        third_img.to_str().expect("utf8 third").to_owned(),
        first_img.to_str().expect("utf8 first").to_owned(),
    ];
    let opened_explicit = state
        .plugin_resolve_system_file_open(
            "files-host",
            third_img.to_str().expect("utf8 third"),
            None,
            Some(&explicit_order),
        )
        .expect("open with explicit sibling list");
    let token_explicit = match opened_explicit {
        ResolvedSystemFileOpenDto::PluginHandled {
            file_name,
            grant_token,
            sibling_count,
            sibling_index,
            ..
        } => {
            assert_eq!(file_name, "03-gamma.png");
            assert_eq!(sibling_count, 2);
            assert_eq!(sibling_index, 0);
            Some(grant_token)
        }
        _ => None,
    }
    .expect("expected PluginHandled with explicit siblings");
    let stepped_explicit_next = state
        .step_system_file_grant_sibling(&token_explicit, 1)
        .expect("step forward in explicit order");
    assert!(matches!(
        stepped_explicit_next,
        ResolvedSystemFileOpenDto::PluginHandled {
            ref file_name,
            sibling_count: 2,
            sibling_index: 1,
            ..
        } if file_name == "01-alpha.png"
    ));

    // 6. Revoking system_fs:read rejects further sibling steps immediately.
    let _ = state
        .set_plugin_host_permissions("files-host", &[])
        .expect("revoke system_fs:read");
    assert!(state
        .step_system_file_grant_sibling(&token_explicit, 1)
        .is_err());

    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn plugins_changed_reconciles_grants_and_transitive_disable_revokes_dependents() {
    use stratomicon_core::{OsThumbnailBackend, OsThumbnailOutcome, OsThumbnailRequest};
    use stratomicon_library::crc32_ieee;

    struct FakePngOsBackend(Vec<u8>);

    impl OsThumbnailBackend for FakePngOsBackend {
        fn backend_name(&self) -> &'static str {
            "os:test:ipc-grants"
        }

        fn generate_thumbnail(
            &self,
            request: &OsThumbnailRequest,
        ) -> Result<OsThumbnailOutcome, CoreError> {
            fs::write(&request.output_path, &self.0)?;
            Ok(OsThumbnailOutcome::Generated {
                provider_id: "os:test:ipc-grants".to_owned(),
                source_height: Some(1),
                source_width: Some(1),
            })
        }
    }

    fn minimal_png_1x1() -> Vec<u8> {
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

    let root = unique_temp_vault("plugins-changed-and-transitive-disable");
    let vault_dir = root.join("vault");
    let external_dir = root.join("external");
    let base_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("base-dep");
    let dep_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("dep-files");
    fs::create_dir_all(&base_plugin_dir).expect("create base plugin dir");
    fs::create_dir_all(&dep_plugin_dir).expect("create dep plugin dir");
    fs::create_dir_all(&external_dir).expect("create external dir");
    fs::write(
        base_plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7bAsEdEp01 2026-12-30T00:00:00Z {\n    plugin_spec 0.5.0\n    id base-dep\n    name \"Base Dep\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("write base plugin.nom");
    fs::write(
        dep_plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7dEpFiLe01 2026-12-30T00:00:00Z {\n    plugin_spec 0.5.0\n    id dep-files\n    name \"Dep Files\"\n    version 0.1.0\n    origin external\n    requires base-dep\n    permissions system_fs:read system_fs:write\n}\n",
    )
    .expect("write dep plugin.nom");

    let webp_bytes =
        b"RIFF\x18\x00\x00\x00WEBPVP8L\x0c\x00\x00\x00\x2f\x00\x00\x00\x00\x00\x00\x00";
    let outside_webp = external_dir.join("sample.webp");
    fs::write(&outside_webp, webp_bytes).expect("write outside webp");
    let outside_str = outside_webp.to_str().expect("utf8 outside webp");

    let state = AppState::new(RuntimeMode::LocalVault);
    {
        let mut core = state.core().lock_core().expect("lock core");
        core.configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("settings path");
        core.set_thumbnail_cache_dir(root.join("thumb-cache"));
        core.set_os_thumbnail_backend(Arc::new(FakePngOsBackend(minimal_png_1x1())));
        core.configure_core_plugins_dir_verified(
            &repo_core_plugins_dir(),
            &build_core_plugin_whitelist().expect("core plugin whitelist"),
            &[],
        )
        .expect("load core plugins");
        core.open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
    }
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = state
        .set_plugin_host_permissions(
            "dep-files",
            &["system_fs:read".to_owned(), "system_fs:write".to_owned()],
        )
        .expect("approve dep-files permissions");

    // Part A: Direct CoreBridge mutation emits CoreEvent::PluginsChanged -> reconciles BOTH
    // system_fs file grants and thumbnail grants asynchronously.
    let _ = state
        .plugin_resolve_system_file_open("dep-files", outside_str, None, None)
        .expect("mint system file grant");
    let _ = state
        .plugin_resolve_system_thumbnail_token("dep-files", outside_str, "md", false)
        .expect("mint thumbnail grant");
    assert_eq!(state.system_fs_runtime().active_grant_count(), 1);
    assert_eq!(state.active_thumbnail_grant_count(), 1);

    let _ = state
        .core()
        .set_plugin_host_permissions("dep-files", &[])
        .expect("revoke directly on core");
    let mut reconciled = false;
    for _ in 0..100_usize {
        if state.system_fs_runtime().active_grant_count() == 0
            && state.active_thumbnail_grant_count() == 0
        {
            reconciled = true;
            break;
        }
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(
        reconciled,
        "CoreEvent::PluginsChanged must revoke both system_fs file grants and thumbnail grants"
    );

    // Part B: Disabling base-dep via AppState::set_plugin_enabled transitively disables dep-files
    // (DisabledByDependency) and must immediately revoke dep-files watches, jobs, and both grants.
    let _ = state
        .set_plugin_host_permissions(
            "dep-files",
            &["system_fs:read".to_owned(), "system_fs:write".to_owned()],
        )
        .expect("re-approve dep-files permissions");
    let watch_id = state
        .plugin_system_fs_watch_directory("dep-files", external_dir.to_str().expect("utf8 dir"))
        .expect("watch external dir");
    let job_lease = state
        .register_verified_system_fs_job(
            "dep-files",
            PluginPermission::SystemFsWrite,
            SystemFsJobOperation::Copy,
            Some("dep-write-job"),
        )
        .expect("register dep-files job");
    let _ = state
        .plugin_resolve_system_file_open("dep-files", outside_str, None, None)
        .expect("mint dep-files file grant");
    let _ = state
        .plugin_resolve_system_thumbnail_token("dep-files", outside_str, "md", false)
        .expect("mint dep-files thumb grant");

    assert!(state.system_fs_runtime().has_active_watch(&watch_id));
    assert!(!job_lease.cancel_flag().load(Ordering::SeqCst));
    assert_eq!(state.system_fs_runtime().active_grant_count(), 1);
    assert_eq!(state.active_thumbnail_grant_count(), 1);

    let disabled_base = state
        .set_plugin_enabled("base-dep", false)
        .expect("disable base-dep");
    assert!(!disabled_base.active);

    assert!(
        !state.system_fs_runtime().has_active_watch(&watch_id),
        "transitive DisabledByDependency must synchronously unwatch dependent plugin dirs"
    );
    assert!(
        job_lease.cancel_flag().load(Ordering::SeqCst),
        "transitive DisabledByDependency must synchronously cancel dependent plugin jobs"
    );
    assert_eq!(
        state.system_fs_runtime().active_grant_count(),
        0,
        "transitive DisabledByDependency must synchronously revoke dependent file grants"
    );
    assert_eq!(
        state.active_thumbnail_grant_count(),
        0,
        "transitive DisabledByDependency must synchronously revoke dependent thumbnail grants"
    );

    drop(job_lease);
    state.shutdown_for_exit();
    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn shutdown_for_exit_stops_embedded_server_jobs_watches_grants_and_vault_watcher() {
    use std::net::TcpListener;

    use stratomicon_core::{OsThumbnailBackend, OsThumbnailOutcome, OsThumbnailRequest};
    use stratomicon_library::crc32_ieee;

    struct FakePngOsBackend(Vec<u8>);

    impl OsThumbnailBackend for FakePngOsBackend {
        fn backend_name(&self) -> &'static str {
            "os:test:shutdown"
        }

        fn generate_thumbnail(
            &self,
            request: &OsThumbnailRequest,
        ) -> Result<OsThumbnailOutcome, CoreError> {
            fs::write(&request.output_path, &self.0)?;
            Ok(OsThumbnailOutcome::Generated {
                provider_id: "os:test:shutdown".to_owned(),
                source_height: Some(1),
                source_width: Some(1),
            })
        }
    }

    fn minimal_png_1x1() -> Vec<u8> {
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

    let root = unique_temp_vault("shutdown-for-exit");
    let vault_dir = root.join("vault");
    let external_dir = root.join("external");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("exit-files");
    fs::create_dir_all(&plugin_dir).expect("create plugin dir");
    fs::create_dir_all(&external_dir).expect("create external dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7eXiTfIl01 2026-12-30T00:00:00Z {\n    plugin_spec 0.5.0\n    id exit-files\n    name \"Exit Files\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read system_fs:write\n}\n",
    )
    .expect("write plugin.nom");

    let webp_bytes =
        b"RIFF\x18\x00\x00\x00WEBPVP8L\x0c\x00\x00\x00\x2f\x00\x00\x00\x00\x00\x00\x00";
    let outside_webp = external_dir.join("exit.webp");
    fs::write(&outside_webp, webp_bytes).expect("write outside webp");
    let outside_str = outside_webp.to_str().expect("utf8 outside webp");

    let state = AppState::new(RuntimeMode::LocalVault);
    {
        let mut core = state.core().lock_core().expect("lock core");
        core.configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("settings path");
        core.set_thumbnail_cache_dir(root.join("thumb-cache"));
        core.set_os_thumbnail_backend(Arc::new(FakePngOsBackend(minimal_png_1x1())));
        core.configure_core_plugins_dir_verified(
            &repo_core_plugins_dir(),
            &build_core_plugin_whitelist().expect("core plugin whitelist"),
            &[],
        )
        .expect("load core plugins");
        core.open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
    }

    let ephemeral_port = TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .expect("local addr")
        .port();
    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "device".into(),
            expected_vault_epoch: None,
            key: "bind_address".into(),
            scope: SettingsScopeDto {
                kind: "global".into(),
                name: "server".into(),
            },
            value: serde_json::json!(format!("127.0.0.1:{ephemeral_port}")),
        })
        .expect("set bind_address");
    let started = state.start_server().expect("start embedded server");
    assert_eq!(started.state, "running");

    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = state
        .set_plugin_host_permissions(
            "exit-files",
            &["system_fs:read".to_owned(), "system_fs:write".to_owned()],
        )
        .expect("approve exit-files permissions");

    let watch_id = state
        .plugin_system_fs_watch_directory("exit-files", external_dir.to_str().expect("utf8 dir"))
        .expect("watch external dir");
    let job_lease = state
        .register_verified_system_fs_job(
            "exit-files",
            PluginPermission::SystemFsWrite,
            SystemFsJobOperation::Copy,
            Some("exit-job"),
        )
        .expect("register job");
    let _ = state
        .plugin_resolve_system_file_open("exit-files", outside_str, None, None)
        .expect("mint file grant");
    let _ = state
        .plugin_resolve_system_thumbnail_token("exit-files", outside_str, "md", false)
        .expect("mint thumbnail grant");

    // Wait briefly so the live vault watcher attaches before shutdown_for_exit tears it down.
    for _ in 0..100_usize {
        if state.is_vault_watcher_active() {
            break;
        }
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(state.is_vault_watcher_active());

    state.shutdown_for_exit();

    assert_eq!(
        state.get_server_status().expect("server status").state,
        "stopped",
        "shutdown_for_exit must stop the embedded server"
    );
    assert!(
        job_lease.cancel_flag().load(Ordering::SeqCst),
        "shutdown_for_exit must cancel active system_fs jobs"
    );
    assert!(
        !state.system_fs_runtime().has_active_watch(&watch_id),
        "shutdown_for_exit must unwatch active system_fs directories"
    );
    assert_eq!(
        state.system_fs_runtime().active_grant_count(),
        0,
        "shutdown_for_exit must revoke all system_fs file grants"
    );
    assert_eq!(
        state.active_thumbnail_grant_count(),
        0,
        "shutdown_for_exit must revoke all thumbnail grants"
    );
    assert!(
        !state.is_vault_watcher_active(),
        "shutdown_for_exit must detach and shut down the live vault watcher"
    );

    drop(job_lease);
    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn app_state_job_progress_emitter_tags_owner_and_stays_silent_on_unauthorized_or_unarmed_jobs() {
    use crate::system_fs::dto::{SystemFsJobPhase, SystemFsJobProgressDto};

    let root = unique_temp_vault("app-job-progress-emitter");
    let vault_dir = root.join("vault");
    let plugins_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-p");
    fs::create_dir_all(plugins_dir.join("ui")).expect("create plugin dir");
    fs::write(
        plugins_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7jObPrOg01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-p\n    name \"Files Progress\"\n    version 0.1.0\n    origin external\n    permissions system_fs:write\n}\n",
    )
    .expect("write plugin.nom");

    let state = AppState::new(RuntimeMode::LocalVault);
    let captured: Arc<Mutex<Vec<SystemFsJobProgressDto>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&captured);
    state.set_system_fs_job_progress_emitter(Arc::new(move |event| {
        sink.lock().expect("lock sink").push(event);
    }));

    state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings path");
    state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external plugins");

    // Unapproved plugin registration fails without emitting progress.
    let denied = state.register_verified_system_fs_job(
        "files-p",
        PluginPermission::SystemFsWrite,
        SystemFsJobOperation::Copy,
        Some("denied-job"),
    );
    assert!(denied.is_err());
    assert!(captured.lock().expect("lock").is_empty());

    // Approved plugin armed job streams owner-tagged progress cleanly.
    let _ = state
        .set_plugin_host_permissions("files-p", &["system_fs:write".to_owned()])
        .expect("approve system_fs:write");
    let mut lease = state
        .register_verified_system_fs_job(
            "files-p",
            PluginPermission::SystemFsWrite,
            SystemFsJobOperation::Copy,
            Some("tracked-job-1"),
        )
        .expect("register verified job");
    lease.begin();
    {
        let (_, progress) = lease.execution_handles();
        progress.begin_running(Some(1), Some(42));
        progress.advance_items_and_bytes(1, 42, None);
    }
    lease.finish(&Ok::<(), IpcError>(()));
    drop(lease);

    let events = captured.lock().expect("lock").clone();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].plugin_id, "files-p");
    assert_eq!(events[0].job_id, "tracked-job-1");
    assert_eq!(events[0].operation, SystemFsJobOperation::Copy);
    assert_eq!(events[0].phase, SystemFsJobPhase::Running);
    assert_eq!(events[1].phase, SystemFsJobPhase::Completed);
    assert_eq!(events[1].items_done, 1);
    assert_eq!(events[1].bytes_done, 42);

    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn app_state_logs_host_permission_denials_server_lifecycle_and_shutdown() {
    use std::net::TcpListener;

    let root = unique_temp_vault("ipc-lifecycle-logs");
    let vault_dir = root.join("vault");
    let external_dir = root.join("external");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("log-perm-check");
    fs::create_dir_all(&plugin_dir).expect("create plugin dir");
    fs::create_dir_all(&external_dir).expect("create external dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7lOgPeRm01 2026-12-30T00:00:00Z {\n    plugin_spec 0.5.0\n    id log-perm-check\n    name \"Log Perm Check\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
    )
    .expect("write plugin.nom");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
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
            scope: logging_scope,
            value: Value::String("info".to_owned()),
        })
        .expect("set info level");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");

    // 1. Denied host permission logs Warn system_fs.permission_denied.
    let denied = state.plugin_system_fs_watch_directory(
        "log-perm-check",
        external_dir.to_str().expect("utf8 external"),
    );
    assert!(denied.is_err());

    // 2. Embedded server start/stop and shutdown_for_exit emit lifecycle Info events.
    let ephemeral_port = TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .expect("local addr")
        .port();
    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "bind_address".to_owned(),
            scope: SettingsScopeDto {
                kind: "global".to_owned(),
                name: "server".to_owned(),
            },
            value: Value::String(format!("127.0.0.1:{ephemeral_port}")),
        })
        .expect("set bind_address");
    let started = state.start_server().expect("start embedded server");
    assert_eq!(started.state, "running");
    let stopped = state.stop_server().expect("stop embedded server");
    assert_eq!(stopped.state, "stopped");
    state.shutdown_for_exit();

    let logs = state.core().get_logs().expect("read logs");
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("system_fs.permission_denied")
                && line.level == Some("warn")
                && line.fields.get("plugin_id").map(String::as_str) == Some("log-perm-check")
                && line.fields.get("permission").map(String::as_str) == Some("system_fs:read")
        }),
        "expected system_fs.permission_denied warn log: {:?}",
        logs.lines
    );
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("server.started") && line.level == Some("info")
        }),
        "expected server.started info log: {:?}",
        logs.lines
    );
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("server.stopped") && line.level == Some("info")
        }),
        "expected server.stopped info log: {:?}",
        logs.lines
    );
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("app.shutdown") && line.level == Some("info")
        }),
        "expected app.shutdown info log: {:?}",
        logs.lines
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(target_os = "linux")]
#[test]
fn linux_media_stream_streams_over_32mib_video_with_200_206_304_416_head_and_security_guards() {
    use std::fs::File;
    use std::io::{Read, Seek, SeekFrom, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    use serde_json::Value as JsonValue;
    use stratomicon_core::MAX_VAULT_BINARY_BYTES;

    let root = unique_temp_vault("linux-media-stream-e2e");
    let vault_dir = root.join("vault");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    fs::create_dir_all(&plugin_dir).expect("create files-host plugin dir");
    fs::create_dir_all(vault_dir.join("private")).expect("create excluded vault subdir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsMs01 2026-12-31T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
    )
    .expect("write files-host manifest");

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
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
            value: JsonValue::Bool(true),
        })
        .expect("enable logging");
    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "level".to_owned(),
            scope: logging_scope,
            value: JsonValue::String("debug".to_owned()),
        })
        .expect("set debug log level");
    let _ = state
        .core()
        .configure_core_plugins_dir_verified(
            &core_plugins_dir,
            &build_core_plugin_whitelist().expect("core plugin whitelist"),
            &[],
        )
        .expect("load verified core plugins");
    state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("open test vault");
    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "vault_shared".to_owned(),
            expected_vault_epoch: None,
            key: "excluded_paths".to_owned(),
            scope: SettingsScopeDto {
                kind: "global".to_owned(),
                name: "core".to_owned(),
            },
            value: serde_json::json!(["private/**"]),
        })
        .expect("set excluded_paths");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external plugins");
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
        .expect("approve system_fs:read");

    let send_raw_http = |addr: SocketAddr, request: &str| -> (u16, String, Vec<u8>) {
        let mut stream = TcpStream::connect(addr).expect("connect to media stream server");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("set read timeout");
        stream
            .write_all(request.as_bytes())
            .expect("write raw HTTP request");
        let mut response_bytes = Vec::new();
        stream
            .read_to_end(&mut response_bytes)
            .expect("read full HTTP response");
        let header_end = response_bytes
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("CRLFCRLF terminator");
        let header_text =
            String::from_utf8(response_bytes[..header_end].to_vec()).expect("UTF-8 headers");
        let body = response_bytes[header_end + 4..].to_vec();
        let status_code = header_text
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|token| token.parse::<u16>().ok())
            .expect("HTTP status code");
        (status_code, header_text, body)
    };

    // 1. >32 MiB sparse system MKV + vault MP4 + forbidden non-media files (.nom, .png).
    let large_size: u64 = u64::try_from(MAX_VAULT_BINARY_BYTES).expect("fits") + 256 * 1024;
    let system_mkv = root.join("sample-large.mkv");
    {
        let mut file = File::create(&system_mkv).expect("create large sparse mkv");
        file.write_all(b"\x1A\x45\xDF\xA3MKV-HEAD-MARKER")
            .expect("write mkv head");
        file.seek(SeekFrom::Start(large_size - 16))
            .expect("seek mkv tail");
        file.write_all(b"MKV-TAIL-MARKER!").expect("write mkv tail");
    }
    let vault_mp4 = vault_dir.join("clip.mp4");
    fs::write(&vault_mp4, b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ").expect("write vault mp4");
    fs::write(vault_dir.join("private").join("secret.mp4"), b"EXCLUDED")
        .expect("write excluded mp4");
    fs::write(vault_dir.join("secret.nom"), b"NOM 1.0.0\n").expect("write vault nom");
    let system_png = root.join("photo.png");
    fs::write(&system_png, b"\x89PNG\r\n\x1a\n").expect("write system png");

    let mkv_token = match state
        .plugin_resolve_system_file_open(
            "files-host",
            system_mkv.to_str().expect("utf8 path"),
            None,
            None,
        )
        .expect("resolve system mkv")
    {
        ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => grant_token,
        other => {
            assert_eq!(format!("{other:?}"), "PluginHandled");
            return;
        }
    };
    let png_token = match state
        .plugin_resolve_system_file_open(
            "files-host",
            system_png.to_str().expect("utf8 path"),
            None,
            None,
        )
        .expect("resolve system png")
    {
        ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => grant_token,
        other => {
            assert_eq!(format!("{other:?}"), "PluginHandled");
            return;
        }
    };

    let origin = state
        .get_media_stream_origin()
        .expect("start lazy linux media stream")
        .expect("linux returns stream origin");
    assert!(origin.starts_with("http://127.0.0.1:"));
    assert_eq!(
        state
            .get_media_stream_origin()
            .expect("cached origin")
            .as_deref(),
        Some(origin.as_str())
    );

    let after_scheme = origin.strip_prefix("http://").expect("http prefix");
    let (host_port, base_path) = after_scheme.split_once('/').expect("host and path");
    let addr: SocketAddr = host_port.parse().expect("parse SocketAddr");
    let session_token = base_path.strip_prefix("media/").expect("media/ prefix");

    // 2. HEAD on >32 MiB system MKV returns 200 OK with full Content-Length and security headers.
    let (head_status, head_headers, head_body) = send_raw_http(
        addr,
        &format!("HEAD /{base_path}/system-file/{mkv_token} HTTP/1.1\r\nHost: {host_port}\r\n\r\n"),
    );
    assert_eq!(head_status, 200);
    assert_eq!(head_body, b"");
    assert!(head_headers.contains(&format!("Content-Length: {large_size}")));
    assert!(head_headers.contains("Content-Type: video/x-matroska"));
    assert!(head_headers.contains("Accept-Ranges: bytes"));
    assert!(head_headers.contains("Cache-Control: no-store"));
    assert!(head_headers.contains("X-Content-Type-Options: nosniff"));
    assert!(head_headers.contains("Content-Security-Policy: sandbox; default-src 'none'"));

    // 3. Tail byte-range 206 Partial Content on >32 MiB system MKV returns exact bytes.
    let tail_start = large_size - 16;
    let (range_status, range_headers, range_body) = send_raw_http(
        addr,
        &format!(
            "GET /{base_path}/system-file/{mkv_token} HTTP/1.1\r\nHost: {host_port}\r\nRange: bytes={tail_start}-\r\n\r\n"
        ),
    );
    assert_eq!(range_status, 206);
    assert_eq!(range_body, b"MKV-TAIL-MARKER!");
    assert!(range_headers.contains(&format!(
        "Content-Range: bytes {tail_start}-{}/{large_size}",
        large_size - 1
    )));

    // 4. Unranged GET on >32 MiB MKV streams 200 OK cleanly and exits on early seek disconnect.
    {
        let mut probe = TcpStream::connect(addr).expect("connect probe");
        probe
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("read timeout");
        probe
            .write_all(
                format!(
                    "GET /{base_path}/system-file/{mkv_token} HTTP/1.1\r\nHost: {host_port}\r\n\r\n"
                )
                .as_bytes(),
            )
            .expect("write probe");
        let mut initial = [0_u8; 512];
        let count = probe.read(&mut initial).expect("read initial chunk");
        let preview = String::from_utf8_lossy(&initial[..count]);
        assert!(preview.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(preview.contains(&format!("Content-Length: {large_size}")));
    }

    // 5. Vault MP4 supports 200, CORS for tauri://localhost, 304 If-None-Match, and 416.
    let (vault_status, vault_headers, vault_body) = send_raw_http(
        addr,
        &format!(
            "GET /{base_path}/vault/clip.mp4?v=42 HTTP/1.1\r\nHost: {host_port}\r\nOrigin: tauri://localhost\r\n\r\n"
        ),
    );
    assert_eq!(vault_status, 200);
    assert_eq!(vault_body, b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    assert!(vault_headers.contains("Access-Control-Allow-Origin: tauri://localhost"));
    let etag = vault_headers
        .lines()
        .find_map(|line| line.strip_prefix("ETag: "))
        .expect("ETag header")
        .to_owned();

    let (not_mod_status, _, not_mod_body) = send_raw_http(
        addr,
        &format!(
            "GET /{base_path}/vault/clip.mp4 HTTP/1.1\r\nHost: {host_port}\r\nIf-None-Match: {etag}\r\n\r\n"
        ),
    );
    assert_eq!(not_mod_status, 304);
    assert_eq!(not_mod_body, b"");

    let (unsat_status, unsat_headers, _) = send_raw_http(
        addr,
        &format!(
            "GET /{base_path}/vault/clip.mp4 HTTP/1.1\r\nHost: {host_port}\r\nRange: bytes=9999-\r\n\r\n"
        ),
    );
    assert_eq!(unsat_status, 416);
    assert!(unsat_headers.contains("Content-Range: bytes */36"));

    // Stale If-Range suppresses Range and streams full 200 OK per RFC 9110 Section 13.1.5.
    let (stale_if_range_status, _, stale_if_range_body) = send_raw_http(
        addr,
        &format!(
            "GET /{base_path}/vault/clip.mp4 HTTP/1.1\r\nHost: {host_port}\r\nIf-Range: Thu, 01 Jan 1970 00:00:00 GMT\r\nRange: bytes=0-3\r\n\r\n"
        ),
    );
    assert_eq!(stale_if_range_status, 200);
    assert_eq!(stale_if_range_body, b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");

    // 6. Security rejections: bad Host, bad Origin, POST, wrong secret, .nom, .png, traversal, revoked grant.
    assert_eq!(
        send_raw_http(
            addr,
            &format!("GET /{base_path}/vault/clip.mp4 HTTP/1.1\r\nHost: evil.example\r\n\r\n")
        )
        .0,
        403
    );
    assert_eq!(
        send_raw_http(
            addr,
            &format!(
                "GET /{base_path}/vault/clip.mp4 HTTP/1.1\r\nHost: {host_port}\r\nOrigin: https://evil.example\r\n\r\n"
            )
        )
        .0,
        403
    );
    let (post_status, post_headers, _) = send_raw_http(
        addr,
        &format!("POST /{base_path}/vault/clip.mp4 HTTP/1.1\r\nHost: {host_port}\r\n\r\n"),
    );
    assert_eq!(post_status, 405);
    assert!(post_headers.contains("Allow: GET, HEAD"));
    assert_eq!(
        send_raw_http(
            addr,
            &format!(
                "GET /media/{}/vault/clip.mp4 HTTP/1.1\r\nHost: {host_port}\r\n\r\n",
                "A".repeat(44)
            )
        )
        .0,
        404
    );
    assert_eq!(
        send_raw_http(
            addr,
            &format!(
                "GET /{base_path}/vault/private/secret.mp4 HTTP/1.1\r\nHost: {host_port}\r\n\r\n"
            )
        )
        .0,
        403
    );
    assert_eq!(
        send_raw_http(
            addr,
            &format!("GET /{base_path}/vault/secret.nom HTTP/1.1\r\nHost: {host_port}\r\n\r\n")
        )
        .0,
        403
    );
    assert_eq!(
        send_raw_http(
            addr,
            &format!(
                "GET /{base_path}/system-file/{png_token} HTTP/1.1\r\nHost: {host_port}\r\n\r\n"
            )
        )
        .0,
        403
    );
    assert_eq!(
        send_raw_http(
            addr,
            &format!("GET /{base_path}/vault/../secret.nom HTTP/1.1\r\nHost: {host_port}\r\n\r\n")
        )
        .0,
        400
    );

    state
        .revoke_system_file_grant(&mkv_token)
        .expect("revoke mkv grant");
    assert_eq!(
        send_raw_http(
            addr,
            &format!(
                "GET /{base_path}/system-file/{mkv_token} HTTP/1.1\r\nHost: {host_port}\r\n\r\n"
            )
        )
        .0,
        404
    );

    // 7. Logs record lifecycle + failures without ever leaking session secret, grant token, or filename.
    let logs = state.core().get_logs().expect("read logs");
    assert!(logs
        .lines
        .iter()
        .any(|line| line.event.as_deref() == Some("media_stream.started")));
    assert!(logs
        .lines
        .iter()
        .any(|line| line.event.as_deref() == Some("media_stream.request_failed")));
    for line in &logs.lines {
        assert!(!line.text.contains(session_token));
        assert!(!line.text.contains(&mkv_token));
        assert!(!line.text.contains("sample-large.mkv"));
    }

    state.shutdown_for_exit();
    let _ = fs::remove_dir_all(&root);
}

#[cfg(not(target_os = "android"))]
#[test]
fn read_system_file_grant_companion_subtitle_enforces_matching_bounds_and_revocation() {
    let root = unique_temp_vault("system-grant-srt-ipc");
    let vault_dir = root.join("vault");
    let outside_dir = root.join("outside");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    fs::create_dir_all(&plugin_dir).expect("create files-host plugin dir");
    fs::create_dir_all(&outside_dir).expect("create outside dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsSr01 2026-12-31T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
    )
    .expect("write files-host manifest");

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = state
        .core()
        .configure_core_plugins_dir_verified(
            &core_plugins_dir,
            &build_core_plugin_whitelist().expect("core plugin whitelist"),
            &[],
        )
        .expect("load core plugins");
    state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("open test vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external plugins");
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
        .expect("approve system_fs:read");

    let movie_path = outside_dir.join("Lecture 01.mp4");
    let movie_srt = outside_dir.join("Lecture 01.srt");
    let movie_lang_srt = outside_dir.join("Lecture 01.de.srt");
    let photo_path = outside_dir.join("Lecture 01.png");
    let srt_content = "1\n00:00:00,500 --> 00:00:03,000\nGrüße aus dem Systemordner\n";
    fs::write(&movie_path, b"\x00\x00\x00\x18ftypmp42").expect("write movie");
    fs::write(
        &movie_lang_srt,
        "1\n00:00:00,000 --> 00:00:01,000\nIgnored\n",
    )
    .expect("write lang srt");
    fs::write(&photo_path, b"\x89PNG\r\n\x1a\n").expect("write photo");

    let movie_token = match state
        .plugin_resolve_system_file_open(
            "files-host",
            movie_path.to_str().expect("utf8 movie path"),
            None,
            None,
        )
        .expect("resolve movie")
    {
        ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => grant_token,
        other => {
            assert_eq!(format!("{other:?}"), "PluginHandled");
            return;
        }
    };
    let photo_token = match state
        .plugin_resolve_system_file_open(
            "files-host",
            photo_path.to_str().expect("utf8 photo path"),
            None,
            None,
        )
        .expect("resolve photo")
    {
        ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => grant_token,
        other => {
            assert_eq!(format!("{other:?}"), "PluginHandled");
            return;
        }
    };

    // Only `.de.srt` exists -> returns None.
    assert!(
        state
            .read_system_file_grant_companion_subtitle(&movie_token)
            .expect("missing exact srt returns None")
            .is_none(),
        "language-suffixed .srt must not load for desktop video grant"
    );

    // Exact `<stem>.srt` next to movie loads cleanly.
    fs::write(&movie_srt, srt_content).expect("write exact srt");
    let loaded = state
        .read_system_file_grant_companion_subtitle(&movie_token)
        .expect("read companion srt")
        .expect("companion srt present");
    assert_eq!(loaded.file_name, "Lecture 01.srt");
    assert_eq!(loaded.mime_type, "application/x-subrip; charset=utf-8");
    assert_eq!(
        loaded.bytes_base64,
        stratomicon_library::encode_base64(srt_content.as_bytes())
    );

    // Image grant sharing the same stem returns None.
    assert!(
        state
            .read_system_file_grant_companion_subtitle(&photo_token)
            .expect("image grant returns None")
            .is_none(),
        "image grant must not read sibling .srt"
    );

    // Revoking grant blocks companion subtitle reads.
    assert!(state
        .revoke_system_file_grant(&movie_token)
        .expect("revoke movie grant"));
    assert!(matches!(
        state.read_system_file_grant_companion_subtitle(&movie_token),
        Err(IpcError::SystemFsNotFound)
    ));

    state.shutdown_for_exit();
    let _ = fs::remove_dir_all(&root);
}
