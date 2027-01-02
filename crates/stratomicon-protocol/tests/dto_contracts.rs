// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Wire DTO contract and [`CoreBridge`] round-trip tests for `stratomicon-protocol`.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs;
use std::net::{SocketAddr, TcpListener};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::json;
use stratomicon_core::{
    ConflictKind, CoreApi, CoreError, CoreEvent, CoreEventEnvelope, CorePluginWhitelist,
    DeletionResolution, IndexStats, LogLevel, LogSubsystem, MutationSource, NomBaseErrorCode,
    NomUtcTimestamp, PluginError, RuntimeMode, SettingsBucket, SettingsScope, SyncConflictBuilder,
    SyncConflictReport, SyncCycleSummary, SyncStatusSnapshot, VaultFileChangeKind,
};
use stratomicon_protocol::{
    build_server_status, ActiveSchemaDto, ConditionalThumbnailResponse, ConflictKindDto,
    CoreBridge, CoreBridgeError, CoreEventDto, CoreEventEnvelopeDto, CreateEntityRequestDto,
    DeletionResolutionDto, ErrorEnvelopeDto, LogSnapshotDto, RuntimeStatusDto, SettingsScopeDto,
    SettingsSetRequestDto, SyncConflictReportDto, SyncCycleSummaryDto, SyncStatusDto,
    TestWebDavConnectionRequestDto, ThumbnailResolutionDto, WorkspaceStateBatchUpdateDto,
    WorkspaceStatePayloadDto,
};

#[test]
fn error_envelope_and_runtime_status_serialize_camel_case_contracts() {
    let envelope = ErrorEnvelopeDto::new(
        "state_unavailable",
        "Application state is unavailable.".to_owned(),
    );
    let encoded = serde_json::to_value(&envelope).expect("serialize error envelope");
    assert_eq!(
        encoded,
        json!({
            "code": "state_unavailable",
            "message": "Application state is unavailable."
        })
    );

    let conflict_modified = ErrorEnvelopeDto::from_core_error(&CoreError::RevisionConflict {
        current_revision: Some(
            "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
        ),
        expected_revision:
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
        target: "notes/demo.nom".to_owned(),
    });
    let encoded_conflict =
        serde_json::to_value(&conflict_modified).expect("serialize conflict error envelope");
    assert_eq!(encoded_conflict["code"], "revision_conflict");
    assert_eq!(
        encoded_conflict["expectedRevision"],
        "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    );
    assert_eq!(
        encoded_conflict["currentRevision"],
        "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    );

    let conflict_deleted = ErrorEnvelopeDto::from_core_error(&CoreError::RevisionConflict {
        current_revision: None,
        expected_revision:
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
        target: "notes/demo.nom".to_owned(),
    });
    let encoded_deleted =
        serde_json::to_value(&conflict_deleted).expect("serialize deleted conflict envelope");
    assert_eq!(encoded_deleted["code"], "revision_conflict");
    assert!(encoded_deleted.get("currentRevision").is_some());
    assert!(encoded_deleted["currentRevision"].is_null());

    let api = CoreApi::new(RuntimeMode::LocalVault);
    let status = RuntimeStatusDto::from(api.get_runtime_status());
    let status_json = serde_json::to_value(&status).expect("serialize runtime status");
    assert_eq!(status_json["applicationName"], "Stratomicon");
    assert_eq!(status_json["vaultState"], "closed");
    assert_eq!(status_json["eventSeq"], 0);
    assert_eq!(status_json["externalPluginErrors"], serde_json::json!([]));
}

#[test]
fn core_event_log_snapshot_and_active_schema_dtos_serialize_consistently() {
    let api = CoreApi::new(RuntimeMode::LocalVault);
    let schema_dto = ActiveSchemaDto::from(api.ruleset_registry());
    let schema_json = serde_json::to_value(&schema_dto).expect("serialize active schema");
    assert!(schema_json["entityRules"].is_array());
    assert!(schema_json["blockRules"].is_array());
    assert!(schema_json["subBlockRules"].is_array());
    assert!(schema_json["rulesets"].is_array());

    let log_dto = LogSnapshotDto::from(api.get_log_snapshot());
    let log_json = serde_json::to_value(&log_dto).expect("serialize log snapshot");
    assert!(log_json["lines"].is_array());
    assert!(log_json["metadata"].is_object());

    let event_envelope = CoreEventEnvelope {
        event: CoreEvent::PluginsChanged,
        seq: 7,
        source: MutationSource::Ui,
        vault_epoch: 2,
    };
    let event_dto = CoreEventEnvelopeDto::from(event_envelope);
    let event_json = serde_json::to_value(&event_dto).expect("serialize event envelope");
    assert_eq!(event_json["seq"], 7);
    assert_eq!(event_json["vaultEpoch"], 2);
    assert_eq!(event_json["source"], "ui");
    assert_eq!(event_json["event"]["type"], "plugins_changed");
}

#[test]
fn core_bridge_handles_settings_logging_and_invalid_host_permissions() {
    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Api);

    let updated = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "tab_width".to_owned(),
            scope: SettingsScopeDto {
                kind: "global".to_owned(),
                name: "editor".to_owned(),
            },
            value: json!(2),
        })
        .expect("set editor.tab_width");
    assert_eq!(updated.bucket, "device");
    assert_eq!(updated.bucket_entries["tab_width"], json!(2));
    assert_eq!(updated.effective_entries["tab_width"], json!(2));

    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "enabled".to_owned(),
            scope: SettingsScopeDto {
                kind: "global".to_owned(),
                name: "logging".to_owned(),
            },
            value: json!(true),
        })
        .expect("enable logging");
    let log_result = bridge
        .log_event(
            "info",
            "transport",
            "bridge.test",
            &BTreeMap::new(),
            Some("ok"),
        )
        .expect("record log");
    assert!(log_result.recorded);
    let logs = bridge.get_logs().expect("get logs");
    assert_ne!(logs.lines, Vec::new());

    let error = bridge
        .set_plugin_host_permissions("missing-plugin", &["not:a:permission".to_owned()])
        .expect_err("unknown host permission must error");
    assert!(matches!(error, CoreBridgeError::Core(CoreError::Plugin(_))));
}

#[test]
fn build_server_status_from_core_reads_settings_document_across_modes() {
    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let server_scope = SettingsScopeDto {
        kind: "global".to_owned(),
        name: "server".to_owned(),
    };
    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "bind_address".to_owned(),
            scope: server_scope.clone(),
            value: json!("127.0.0.1:4199"),
        })
        .expect("set server.bind_address");
    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "auto_start".to_owned(),
            scope: server_scope.clone(),
            value: json!(true),
        })
        .expect("set server.auto_start");
    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "allow_remote_vault_switch".to_owned(),
            scope: server_scope.clone(),
            value: json!(true),
        })
        .expect("set server.allow_remote_vault_switch");
    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "mcp_enabled".to_owned(),
            scope: server_scope.clone(),
            value: json!(false),
        })
        .expect("set server.mcp_enabled false");

    let bound: SocketAddr = "127.0.0.1:4199".parse().expect("valid loopback address");
    let unavailable = bridge
        .build_server_status_from_core(None, "embedded", false)
        .expect("unavailable status");
    assert_eq!(unavailable.mode, "unavailable");
    assert_eq!(unavailable.state, "unavailable");
    assert_eq!(unavailable.bind_address, "127.0.0.1:4199");
    assert!(!unavailable.auto_start);
    assert!(!unavailable.allow_remote_vault_switch);
    assert!(!unavailable.mcp_enabled);
    assert!(unavailable.mcp_url.is_none());

    let running_no_mcp = bridge
        .build_server_status_from_core(Some(bound), "standalone", true)
        .expect("running status without mcp");
    assert_eq!(running_no_mcp.mode, "standalone");
    assert_eq!(running_no_mcp.state, "running");
    assert!(running_no_mcp.auto_start);
    assert!(running_no_mcp.allow_remote_vault_switch);
    assert!(!running_no_mcp.mcp_enabled);
    assert!(running_no_mcp.mcp_url.is_none());
    assert_eq!(
        running_no_mcp.listen_address.as_deref(),
        Some("127.0.0.1:4199")
    );

    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "mcp_enabled".to_owned(),
            scope: server_scope,
            value: json!(true),
        })
        .expect("re-enable mcp");
    let running_with_mcp = bridge
        .build_server_status_from_core(Some(bound), "embedded", true)
        .expect("running status with mcp");
    let expected = {
        let core = bridge.lock_core().expect("lock core");
        build_server_status(core.settings_document(), Some(bound), "embedded", true)
    };
    assert_eq!(running_with_mcp, expected);
    assert_eq!(
        running_with_mcp.mcp_url.as_deref(),
        Some("http://127.0.0.1:4199/mcp")
    );
}

#[test]
fn set_plugin_host_permissions_enforces_exact_request_bound_before_locking() {
    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);

    let exact_limit = vec!["system_fs:read".to_owned(); 32];
    let exact_error = bridge
        .set_plugin_host_permissions("missing-plugin", &exact_limit)
        .expect_err("exact bound should reach core and report missing plugin");
    assert!(matches!(
        exact_error,
        CoreBridgeError::Core(CoreError::Plugin(PluginError::PluginNotFound))
    ));

    let oversized = vec!["system_fs:read".to_owned(); 33];
    let oversized_error = bridge
        .set_plugin_host_permissions("missing-plugin", &oversized)
        .expect_err("oversized permission list must be rejected before core lookup");
    assert!(matches!(
        oversized_error,
        CoreBridgeError::Core(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "limit_exceeded"
        }))
    ));
}

#[test]
fn plugin_descriptor_dto_serializes_execution_isolation_auditability_and_trust_fields() {
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    let serial = SERIAL.fetch_add(1, Ordering::Relaxed);
    let root = std::env::temp_dir().join(format!(
        "stratomicon-protocol-trust-dto-{}-{serial}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&root);
    let vault_dir = root.join("vault");
    let ext_plugins = vault_dir.join(".stratomicon").join("plugins");

    let decl_dir = ext_plugins.join("decl-only");
    fs::create_dir_all(&decl_dir).expect("create decl dir");
    fs::write(
        decl_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8dEcLdTo01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id decl-only\n    name \"Declarative\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("write decl manifest");

    let ui_dir = ext_plugins.join("ext-ui");
    fs::create_dir_all(ui_dir.join("ui")).expect("create ui dir");
    fs::write(
        ui_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8eXtUiDt01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-ui\n    name \"External UI\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/entry.js\"\n    }\n}\n",
    )
    .expect("write ui manifest");
    fs::write(
        ui_dir.join("ui").join("entry.js"),
        "export function activate() {}\n",
    )
    .expect("write ui script");

    let wasm_dir = ext_plugins.join("ext-wasm");
    fs::create_dir_all(&wasm_dir).expect("create wasm dir");
    fs::write(
        wasm_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8eXtWaSm01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-wasm\n    name \"External WASM\"\n    version 0.1.0\n    origin external\n    permissions wasm:execute\n    wasm wasm-main 2026-12-06T00:00:00Z {\n        path \"mod.wasm\"\n        mode optional\n    }\n}\n",
    )
    .expect("write wasm manifest");
    fs::write(wasm_dir.join("mod.wasm"), b"\0asm\x01\0\0\0").expect("write wasm bytes");

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Api);
    let _ = bridge
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let dtos = bridge.list_plugins().expect("list plugins");
    let find_json = |id: &str| {
        let dto = dtos
            .iter()
            .find(|entry| entry.id == id)
            .expect("missing plugin dto");
        serde_json::to_value(dto).expect("serialize PluginDescriptorDto")
    };

    let decl_json = find_json("decl-only");
    assert_eq!(decl_json["executionModel"], "declarative_only");
    assert_eq!(decl_json["isolationLevel"], "data_model_only");
    assert_eq!(decl_json["codeAuditability"], "declarative_data");
    assert_eq!(decl_json["trustRequirement"], "minimal_data_only");
    assert_eq!(decl_json["riskLevel"], "low");

    let ui_json = find_json("ext-ui");
    assert_eq!(ui_json["executionModel"], "isolated_iframe_context");
    assert_eq!(ui_json["isolationLevel"], "iframe_sandbox");
    assert_eq!(ui_json["codeAuditability"], "inspectable_script");
    assert_eq!(ui_json["trustRequirement"], "explicit_user_trust");
    assert_eq!(ui_json["riskLevel"], "medium");
    assert_eq!(ui_json["riskLabel"], "Medium (Sandboxed UI)");

    let wasm_json = find_json("ext-wasm");
    assert_eq!(wasm_json["executionModel"], "wasm_sandbox");
    assert_eq!(wasm_json["isolationLevel"], "wasm_sandbox");
    assert_eq!(wasm_json["codeAuditability"], "opaque_binary");
    assert_eq!(wasm_json["trustRequirement"], "explicit_wasm_opt_in");
    assert_eq!(wasm_json["riskLevel"], "high");
    assert_eq!(wasm_json["riskLabel"], "High (WASM)");
    assert_eq!(wasm_json["requires"], serde_json::json!([]));
    assert_eq!(wasm_json["missingDependencies"], serde_json::json!([]));

    let dep_dir = ext_plugins.join("ext-dependent");
    fs::create_dir_all(&dep_dir).expect("create dependent dir");
    fs::write(
        dep_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8eXtDpDt01 2026-12-27T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-dependent\n    name \"Dependent\"\n    version 0.1.0\n    origin external\n    requires missing-base\n}\n",
    )
    .expect("write dependent manifest");
    let settings_path = root.join("settings.json");
    let _ = bridge
        .configure_settings_path(&settings_path)
        .expect("configure settings path");
    let _ = bridge
        .set_allow_external_plugins(true)
        .expect("enable external plugins");
    let dep_dtos = bridge.list_plugins().expect("list plugins with dependent");
    let dep_dto = dep_dtos
        .iter()
        .find(|entry| entry.id == "ext-dependent")
        .expect("ext-dependent dto");
    let dep_json = serde_json::to_value(dep_dto).expect("serialize dependent dto");
    assert_eq!(dep_json["active"], false);
    assert_eq!(dep_json["status"], "disabled_by_dependency");
    assert_eq!(dep_json["globalReadDomains"], serde_json::json!([]));
    assert_eq!(dep_json["globalWriteDomains"], serde_json::json!([]));
    assert_eq!(dep_json["requires"], serde_json::json!(["missing-base"]));
    assert_eq!(
        dep_json["missingDependencies"],
        serde_json::json!(["missing-base"])
    );

    let _ = fs::remove_dir_all(&root);
}

fn sample_entity_and_log_events(stats: IndexStats) -> Vec<CoreEvent> {
    vec![
        CoreEvent::SettingsChanged {
            bucket: SettingsBucket::Device,
            keys: vec!["theme".to_owned()],
            scope: SettingsScope::Global("global".to_owned()),
        },
        CoreEvent::EntityCreated {
            block_count: Some(2),
            entity_directive: "document".to_owned(),
            entity_id: "4wElC0mE1a".to_owned(),
            modified: Some("2026-12-23T00:00:00Z".to_owned()),
            relative_path: "Notes/Alpha.nom".to_owned(),
            revision: Some(
                "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                    .to_owned(),
            ),
            title: "Alpha".to_owned(),
        },
        CoreEvent::EntityDeleted {
            entity_id: "4wElC0mE1a".to_owned(),
            relative_path: "Notes/Alpha.nom".to_owned(),
        },
        CoreEvent::EntityMoved {
            entity_id: "4wElC0mE1a".to_owned(),
            new_relative_path: "Archive/Alpha.nom".to_owned(),
            old_relative_path: "Notes/Alpha.nom".to_owned(),
            title: "Alpha".to_owned(),
        },
        CoreEvent::EntityUpdated {
            block_count: Some(3),
            entity_directive: "document".to_owned(),
            entity_id: "4wElC0mE1a".to_owned(),
            modified: Some("2026-12-23T00:01:00Z".to_owned()),
            relative_path: "Archive/Alpha.nom".to_owned(),
            revision: Some(
                "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                    .to_owned(),
            ),
            title: "Alpha".to_owned(),
        },
        CoreEvent::FolderCreated {
            relative_path: "Archive".to_owned(),
        },
        CoreEvent::FolderDeleted {
            relative_path: "Archive".to_owned(),
        },
        CoreEvent::FolderRenamed {
            new_relative_path: "Projects".to_owned(),
            old_relative_path: "Archive".to_owned(),
        },
        CoreEvent::IndexHealthChanged {
            health: stratomicon_core::IndexHealthSnapshot::current(),
        },
        CoreEvent::IndexRebuilt { stats },
        CoreEvent::LogsCleared,
        CoreEvent::LogsUpdated {
            crash_count: 1,
            error_count: 1,
            revision: 9,
            total_entries: 12,
            warning_count: 3,
        },
    ]
}

fn sample_runtime_and_vault_events(stats: IndexStats) -> Vec<CoreEvent> {
    vec![
        CoreEvent::PluginsChanged,
        CoreEvent::ResyncRequired {
            reason: "event_buffer_lagged".to_owned(),
        },
        CoreEvent::SystemDevicesChanged {
            bus_type: "usb".to_owned(),
            change_kind: "added".to_owned(),
            device_id: "dev-usb-7".to_owned(),
            fs_type: Some("exfat".to_owned()),
            is_mounted: true,
            is_removable: true,
            label: "USB Drive".to_owned(),
            mount_path: Some("/run/media/user/USB".to_owned()),
            owner_plugin_id: Some("files-host".to_owned()),
            watch_id: "dev-watch-7".to_owned(),
        },
        CoreEvent::SystemFsChanged {
            change_kind: "modified".to_owned(),
            owner_plugin_id: Some("files-host".to_owned()),
            path: "/tmp/external".to_owned(),
            watch_id: "watch-7".to_owned(),
        },
        CoreEvent::VaultClosed {
            previous_vault_path: "/tmp/vault".to_owned(),
        },
        CoreEvent::VaultClosing {
            vault_path: "/tmp/vault".to_owned(),
        },
        CoreEvent::VaultFileChanged {
            change_kind: VaultFileChangeKind::Modified,
            relative_path: "notes.txt".to_owned(),
            revision: Some(
                "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
                    .to_owned(),
            ),
        },
        CoreEvent::VaultFileMoved {
            new_relative_path: "docs/notes.txt".to_owned(),
            old_relative_path: "notes.txt".to_owned(),
        },
        CoreEvent::VaultFileTagsUpdated {
            relative_path: "assets/photo.jpg".to_owned(),
            sidecar_path: Some("assets/photo.jpg.xmp".to_owned()),
            source: stratomicon_core::FileTagSource::Sidecar,
            tags: vec!["Travel/Italy".to_owned()],
        },
        CoreEvent::VaultOpened {
            stats,
            vault_id: Some("4vAuLt0001".to_owned()),
            vault_path: "/tmp/vault".to_owned(),
        },
        CoreEvent::VaultRegistryChanged,
    ]
}

#[test]
fn core_event_dto_exhaustively_maps_every_core_event_without_fallback() {
    let mut entity_counts_by_directive = BTreeMap::new();
    entity_counts_by_directive.insert("document".to_owned(), 2);
    let stats = IndexStats {
        block_count: 5,
        broken_link_count: 1,
        entity_count: 2,
        entity_counts_by_directive,
        index_status: stratomicon_core::IndexHealthStatus::Current,
        link_count: 3,
    };

    let mut events = sample_entity_and_log_events(stats.clone());
    events.extend(sample_runtime_and_vault_events(stats));
    assert_eq!(
        events.len(),
        23,
        "all 23 CoreEvent variants must be covered"
    );

    for (index, event) in events.into_iter().enumerate() {
        let expected_type = event.event_type();
        let dto = CoreEventDto::from(event);
        assert!(
            !matches!(
                dto,
                CoreEventDto::ResyncRequired { ref reason } if reason == "unmapped_core_event"
            ),
            "variant {expected_type} must never map to an unmapped fallback"
        );
        let envelope = CoreEventEnvelopeDto {
            event: dto,
            seq: (index + 1) as u64,
            source: "core",
            vault_epoch: 1,
        };
        let encoded = serde_json::to_value(&envelope).expect("serialize core event envelope");
        assert_eq!(
            encoded["event"]["type"], expected_type,
            "wire discriminator mismatch for {expected_type}"
        );
        if expected_type == "entity_created" || expected_type == "entity_updated" {
            assert_eq!(encoded["event"]["entityId"], "4wElC0mE1a");
            assert_eq!(encoded["event"]["entityDirective"], "document");
            assert_eq!(encoded["event"]["title"], "Alpha");
            assert!(encoded["event"]["blockCount"].is_u64());
            assert!(encoded["event"]["modified"].is_string());
            assert!(encoded["event"]["revision"].is_string());
        } else if expected_type == "entity_moved" {
            assert_eq!(encoded["event"]["entityId"], "4wElC0mE1a");
            assert_eq!(encoded["event"]["oldRelativePath"], "Notes/Alpha.nom");
            assert_eq!(encoded["event"]["newRelativePath"], "Archive/Alpha.nom");
            assert_eq!(encoded["event"]["title"], "Alpha");
        } else if expected_type == "settings_changed" {
            assert_eq!(encoded["event"]["bucket"], "device");
            assert_eq!(encoded["event"]["keys"], json!(["theme"]));
            assert_eq!(
                encoded["event"]["scope"],
                json!({ "kind": "global", "name": "global" })
            );
        }
    }
}

fn unique_test_dir(prefix: &str) -> std::io::Result<PathBuf> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let serial = COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "stratomicon-protocol-{prefix}-{}-{serial}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&path);
    fs::create_dir_all(&path)?;
    Ok(path)
}

fn write_test_core_plugin(root_dir: &std::path::Path) -> std::io::Result<()> {
    let bundle_dir = root_dir.join("test-core");
    fs::create_dir_all(bundle_dir.join("ui"))?;
    fs::write(
        bundle_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7tEsTpLg01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id test-core\n",
            "    name \"Test core\"\n",
            "    version 0.1.0\n",
            "    description \"Minimal core plugin fixture.\"\n",
            "    origin core\n",
            "    required true\n",
            "}\n",
        ),
    )?;
    fs::write(bundle_dir.join("ui/index.js"), "export const ok = true;\n")
}

fn subscribe_mutation_sources(bridge: &CoreBridge) -> Arc<Mutex<Vec<MutationSource>>> {
    let recorded_sources: Arc<Mutex<Vec<MutationSource>>> = Arc::new(Mutex::new(Vec::new()));
    let observer_sink = Arc::clone(&recorded_sources);
    let _sub = bridge.subscribe_events(Arc::new(move |envelope| {
        if let Ok(mut guard) = observer_sink.lock() {
            guard.push(envelope.source);
        }
    }));
    recorded_sources
}

fn take_recorded_sources(sink: &Arc<Mutex<Vec<MutationSource>>>) -> Vec<MutationSource> {
    sink.lock()
        .map_or_default(|mut guard| std::mem::take(&mut *guard))
}

#[test]
fn core_bridge_stamps_mutation_source_for_settings_plugins_logging_and_trim() {
    let temp_root = unique_test_dir("mutation-source-core").expect("create temp root");
    let plugins_dir = temp_root.join("plugins");
    let settings_path = temp_root.join("settings.json");
    write_test_core_plugin(&plugins_dir).expect("write core plugin fixture");

    // Pre-seed settings.json with allow_external = true so configure_settings_path emits PluginsChanged.
    let seeder = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Core);
    let _ = seeder
        .configure_settings_path(&settings_path)
        .expect("attach seeder settings");
    let _ = seeder
        .set_allow_external_plugins(true)
        .expect("persist allow_external = true");

    let ui_bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let api_bridge = ui_bridge.with_source(MutationSource::Api);
    let sink = subscribe_mutation_sources(&ui_bridge);

    // 1. configure_settings_path (Ui)
    let _ = ui_bridge
        .configure_settings_path(&settings_path)
        .expect("configure_settings_path");
    let settings_sources = take_recorded_sources(&sink);
    assert!(
        !settings_sources.is_empty()
            && settings_sources
                .iter()
                .all(|&source| source == MutationSource::Ui),
        "configure_settings_path must stamp MutationSource::Ui, got {settings_sources:?}"
    );

    // 2. configure_core_plugins_dir_excluding (Api)
    let loaded = api_bridge
        .configure_core_plugins_dir_excluding(&plugins_dir, &[])
        .expect("configure_core_plugins_dir_excluding");
    assert_eq!(loaded, 1);
    let core_dir_sources = take_recorded_sources(&sink);
    assert!(
        !core_dir_sources.is_empty()
            && core_dir_sources
                .iter()
                .all(|&source| source == MutationSource::Api),
        "configure_core_plugins_dir_excluding must stamp MutationSource::Api, got {core_dir_sources:?}"
    );

    // 3. configure_core_plugins_dir_verified (Ui)
    let whitelist = CorePluginWhitelist::new();
    let _ = ui_bridge
        .configure_core_plugins_dir_verified(&plugins_dir, &whitelist, &[])
        .expect("configure_core_plugins_dir_verified");
    let verified_sources = take_recorded_sources(&sink);
    assert!(
        !verified_sources.is_empty()
            && verified_sources
                .iter()
                .all(|&source| source == MutationSource::Ui),
        "configure_core_plugins_dir_verified must stamp MutationSource::Ui, got {verified_sources:?}"
    );

    // Reload core plugin and enable debug logging for log_event, log_event_lazy, plugin_log_event, and trim_memory.
    let _ = ui_bridge
        .configure_core_plugins_dir(&plugins_dir)
        .expect("reload core plugin");
    let logging_scope = SettingsScopeDto {
        kind: "global".to_owned(),
        name: "logging".to_owned(),
    };
    let _ = ui_bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "enabled".to_owned(),
            scope: logging_scope.clone(),
            value: json!(true),
        })
        .expect("enable logging");
    let _ = ui_bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "level".to_owned(),
            scope: logging_scope,
            value: json!("debug"),
        })
        .expect("set debug level");
    let _ = take_recorded_sources(&sink);

    // 4-7. log_event, log_event_lazy, plugin_log_event, trim_memory
    let _ = ui_bridge
        .log_event("info", "ui", "source.ui", &BTreeMap::new(), Some("ok"))
        .expect("ui log_event");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Ui]);

    let _ = api_bridge
        .log_event("info", "transport", "source.api", &BTreeMap::new(), None)
        .expect("api log_event");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Api]);

    let recorded = api_bridge
        .log_event_lazy(
            LogLevel::Info,
            LogSubsystem::Transport,
            "source.lazy",
            None,
            |_| {},
        )
        .expect("api log_event_lazy");
    assert!(recorded);
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Api]);

    let _ = ui_bridge
        .plugin_log_event("test-core", "info", "plugin.test", &BTreeMap::new(), None)
        .expect("ui plugin_log_event");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Ui]);

    let _ = api_bridge.trim_memory().expect("api trim_memory");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Api]);

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn core_bridge_stamps_mutation_source_for_workspace_state_mutations() {
    let temp_root = unique_test_dir("mutation-source-ws").expect("create temp root");
    let plugins_dir = temp_root.join("plugins");
    let vault_dir = temp_root.join("vault");
    write_test_core_plugin(&plugins_dir).expect("write core plugin fixture");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let ui_bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let api_bridge = ui_bridge.with_source(MutationSource::Api);
    let sink = subscribe_mutation_sources(&ui_bridge);

    let _ = ui_bridge
        .configure_core_plugins_dir(&plugins_dir)
        .expect("load core plugin");
    let _ = ui_bridge
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let logging_scope = SettingsScopeDto {
        kind: "global".to_owned(),
        name: "logging".to_owned(),
    };
    let _ = ui_bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "enabled".to_owned(),
            scope: logging_scope.clone(),
            value: json!(true),
        })
        .expect("enable logging");
    let _ = ui_bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "level".to_owned(),
            scope: logging_scope,
            value: json!("debug"),
        })
        .expect("set debug level");
    let _ = take_recorded_sources(&sink);

    let _ = ui_bridge
        .save_shell_workspace_state(1, json!({"panel": "open"}), None)
        .expect("save_shell_workspace_state");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Ui]);

    let _ = api_bridge
        .plugin_save_workspace_state("test-core", 1, json!({"tab": 2}), None)
        .expect("plugin_save_workspace_state");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Api]);

    let mut batch_plugins = BTreeMap::new();
    batch_plugins.insert(
        "test-core".to_owned(),
        Some(WorkspaceStatePayloadDto {
            data: json!({"tab": 3}),
            version: 1,
        }),
    );
    let _ = ui_bridge
        .save_workspace_state_batch(WorkspaceStateBatchUpdateDto {
            expected_vault_epoch: None,
            plugins: batch_plugins,
            shell: Some(WorkspaceStatePayloadDto {
                data: json!({"panel": "closed"}),
                version: 1,
            }),
        })
        .expect("save_workspace_state_batch");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Ui]);

    let _ = api_bridge
        .plugin_clear_workspace_state("test-core", None)
        .expect("plugin_clear_workspace_state");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Api]);

    let _ = ui_bridge
        .clear_workspace_state()
        .expect("clear_workspace_state");
    assert_eq!(take_recorded_sources(&sink), vec![MutationSource::Ui]);

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn sync_conflict_report_status_summary_and_event_dtos_serialize_camel_case_contracts() {
    let detected_at = NomUtcTimestamp::parse_strict("2026-06-01T12:30:00Z").expect("valid utc");
    let report = SyncConflictReport::build(SyncConflictBuilder {
        base_bytes: Some(b"base content"),
        block_ids: vec!["blk2".to_owned(), "blk1".to_owned()],
        conflict_copy_path: None,
        detected_at,
        detail: "Block was edited locally and deleted remotely.",
        entity_id: Some("1aBcDeFgHi".to_owned()),
        handler_id: "nom-sync-1.0.0",
        kind: ConflictKind::DeletionConflict,
        local_bytes: Some(b"local content"),
        local_path: Some("Notes/Plan.nom".to_owned()),
        relative_path: "Notes/Plan.nom",
        remote_bytes: Some(b"remote content"),
        remote_etag: Some("etag-42".to_owned()),
        remote_path: Some("Notes/Plan.nom".to_owned()),
    });

    let report_dto = SyncConflictReportDto::from(report.clone());
    let report_json = serde_json::to_value(&report_dto).expect("serialize conflict report dto");
    assert_eq!(report_json["conflictId"], report.conflict_id);
    assert_eq!(report_json["kind"], "deletion_conflict");
    assert_eq!(report_json["relativePath"], "Notes/Plan.nom");
    assert_eq!(report_json["entityId"], "1aBcDeFgHi");
    assert_eq!(report_json["blockIds"], json!(["blk1", "blk2"]));
    assert_eq!(report_json["detectedAt"], "2026-06-01T12:30:00Z");
    assert_eq!(report_json["handlerId"], "nom-sync-1.0.0");
    assert_eq!(report_json["remoteEtag"], "etag-42");
    assert_eq!(report_json["localExcerpt"], "local content");
    assert_eq!(report_json["remoteExcerpt"], "remote content");
    assert_eq!(report_json["baseExcerpt"], "base content");
    assert!(report_json["localRevision"]
        .as_str()
        .is_some_and(|rev| rev.starts_with("sha256:")));

    let roundtripped: SyncConflictReportDto =
        serde_json::from_value(report_json).expect("deserialize conflict report dto");
    assert_eq!(roundtripped, report_dto);

    // Exhaustive ConflictKind roundtrip.
    for kind in [
        ConflictKind::BinaryConflict,
        ConflictKind::BlockContentConflict,
        ConflictKind::CorruptRemoteFile,
        ConflictKind::DeletionConflict,
        ConflictKind::DuplicateEntityId,
        ConflictKind::EntityMismatch,
        ConflictKind::ExpiredTombstone,
        ConflictKind::FileEditDeleteConflict,
        ConflictKind::PathConflict,
        ConflictKind::PluginConflict,
        ConflictKind::SyncGenerationRollback,
    ] {
        let dto = ConflictKindDto::from(kind);
        assert_eq!(ConflictKind::from(dto), kind);
        assert_eq!(serde_json::to_value(dto).expect("kind json"), kind.as_str());
    }

    assert_eq!(
        serde_json::to_value(DeletionResolutionDto::from(DeletionResolution::Keep))
            .expect("keep json"),
        "keep"
    );
    assert_eq!(
        DeletionResolution::from(DeletionResolutionDto::Delete),
        DeletionResolution::Delete
    );

    let status_dto = SyncStatusDto::from(SyncStatusSnapshot {
        baseline_entry_count: 12,
        configured: true,
        credential_storage: stratomicon_core::CredentialStorageStatus::os_keyring(),
        enabled: true,
        has_credentials: true,
        last_error: None,
        last_sync_generation: 7,
        last_synced_at: Some(detected_at),
        sync_in_progress: false,
        sync_interval_seconds: 300,
        sync_mode: stratomicon_core::WebDavSyncMode::Manual,
        unresolved_conflict_count: 1,
    });
    let status_json = serde_json::to_value(&status_dto).expect("serialize sync status dto");
    assert_eq!(
        status_json,
        json!({
            "baselineEntryCount": 12,
            "configured": true,
            "credentialStorage": {
                "backend": "os_keyring",
                "fallbackActive": false,
                "fallbackReason": null,
                "persistent": true
            },
            "enabled": true,
            "hasCredentials": true,
            "lastError": null,
            "lastSyncGeneration": 7,
            "lastSyncedAt": "2026-06-01T12:30:00Z",
            "syncInProgress": false,
            "syncIntervalSeconds": 300,
            "syncMode": "manual",
            "unresolvedConflictCount": 1
        })
    );

    let fallback_dto = stratomicon_protocol::CredentialStorageStatusDto::from(
        stratomicon_core::CredentialStorageStatus::session_fallback("Keyring locked"),
    );
    assert_eq!(
        serde_json::to_value(&fallback_dto).expect("serialize fallback credential storage"),
        json!({
            "backend": "session_memory",
            "fallbackActive": true,
            "fallbackReason": "Keyring locked",
            "persistent": false
        })
    );

    let summary_dto = SyncCycleSummaryDto::from(SyncCycleSummary {
        conflicts: vec![report.clone()],
        deferred_local_occ: vec!["Busy.nom".to_owned()],
        deleted_local: Vec::new(),
        deleted_remote: Vec::new(),
        merged: vec!["Merged.nom".to_owned()],
        moved_local: Vec::new(),
        moved_remote: Vec::new(),
        pulled: vec!["Pulled.nom".to_owned()],
        pushed: vec!["Pushed.nom".to_owned()],
        unchanged: vec!["Same.nom".to_owned()],
    });
    let summary_json = serde_json::to_value(&summary_dto).expect("serialize sync summary dto");
    assert_eq!(summary_json["deferredLocalOcc"], json!(["Busy.nom"]));
    assert_eq!(summary_json["merged"], json!(["Merged.nom"]));
    assert_eq!(summary_json["conflicts"].as_array().map(Vec::len), Some(1));

    let event_envelope = CoreEventEnvelopeDto::from(CoreEventEnvelope {
        event: CoreEvent::SyncConflictsChanged {
            conflict_ids: vec![report.conflict_id.clone()],
            unresolved_count: 1,
        },
        seq: 19,
        source: MutationSource::Sync,
        vault_epoch: 3,
    });
    let event_json = serde_json::to_value(&event_envelope).expect("serialize sync conflict event");
    assert_eq!(event_json["source"], "sync");
    assert_eq!(event_json["event"]["type"], "sync_conflicts_changed");
    assert_eq!(
        event_json["event"]["conflictIds"],
        json!([report.conflict_id])
    );
    assert_eq!(event_json["event"]["unresolvedCount"], 1);
}

#[test]
fn save_entity_rejects_unsupported_nom_version_without_overwriting_file() {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let serial = COUNTER.fetch_add(1, Ordering::Relaxed);
    let vault_directory = std::env::temp_dir().join(format!(
        "stratomicon-protocol-nom-version-{}-{serial}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&vault_directory);
    fs::create_dir_all(&vault_directory).expect("create temp vault dir");

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Api);
    bridge
        .open_vault(vault_directory.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let created = bridge
        .create_entity(CreateEntityRequestDto {
            attributes: BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: Vec::new(),
            relative_path: Some("Versioned.nom".to_owned()),
            title: String::new(),
        })
        .expect("create entity");

    let original_disk_bytes =
        fs::read(vault_directory.join("Versioned.nom")).expect("read initial .nom");
    let mut future_file = created.file;
    future_file.nom_version = "2.0.0".to_owned();

    let outcome = bridge.save_entity(future_file, &created.revision);
    assert!(
        matches!(
            outcome,
            Err(CoreBridgeError::Core(CoreError::NomBase(ref error)))
                if error.code == NomBaseErrorCode::UnsupportedVersion
        ),
        "save_entity must reject unsupported NOM version, got {outcome:?}"
    );
    let after_disk_bytes =
        fs::read(vault_directory.join("Versioned.nom")).expect("read unchanged .nom");
    assert_eq!(after_disk_bytes, original_disk_bytes);

    let _ = bridge.close_vault();
    let _ = fs::remove_dir_all(&vault_directory);
}

#[test]
fn core_bridge_logs_plugin_command_failures_thumbnail_operations_and_webdav_probe() {
    let temp_root = unique_test_dir("bridge-workstream2-logs").expect("create temp root");
    let vault_dir = temp_root.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let logging_scope = SettingsScopeDto {
        kind: "global".to_owned(),
        name: "logging".to_owned(),
    };
    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "enabled".to_owned(),
            scope: logging_scope.clone(),
            value: json!(true),
        })
        .expect("enable logging");
    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "level".to_owned(),
            scope: logging_scope,
            value: json!("debug"),
        })
        .expect("set debug level");
    let _ = bridge
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    // 1. invoke_plugin_command failure logs WARN plugin.command.failed
    let cmd_err = bridge.invoke_plugin_command("missing-plugin", "noop", &json!({}));
    assert!(cmd_err.is_err());

    // 2. clear_thumbnail_cache logs INFO thumbnail.cache.cleared
    let _ = bridge
        .clear_thumbnail_cache()
        .expect("clear thumbnail cache");

    // 3. get_vault_thumbnail failure logs WARN thumbnail.failed
    let thumb_err = bridge.get_vault_thumbnail("missing.png", "small");
    assert!(thumb_err.is_err());

    // 4. test_webdav_connection logs sync.webdav.connection_test
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    let closed_port = listener.local_addr().expect("local addr").port();
    drop(listener);
    let probe = bridge
        .test_webdav_connection(TestWebDavConnectionRequestDto {
            allow_insecure_local_http: Some(true),
            base_path: Some("vault".to_owned()),
            bearer_token: None,
            password: None,
            url: Some(format!("http://127.0.0.1:{closed_port}/dav")),
            username: None,
        })
        .expect("probe returns structured failure result");
    assert!(!probe.ok);

    let logs = bridge.get_logs().expect("read bridge logs");
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("plugin.command.failed")
                && line.level == Some("warn")
                && line.fields.get("plugin_id").map(String::as_str) == Some("missing-plugin")
                && line.fields.get("command").map(String::as_str) == Some("noop")
                && line.fields.contains_key("error_code")
                && line.fields.contains_key("duration_ms")
        }),
        "invoke_plugin_command failure must log WARN plugin.command.failed"
    );
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("thumbnail.cache.cleared")
                && line.level == Some("info")
                && line.fields.contains_key("deleted_files")
                && line.fields.contains_key("reclaimed_bytes")
                && line.fields.get("scope").map(String::as_str) == Some("all")
        }),
        "clear_thumbnail_cache must log INFO thumbnail.cache.cleared"
    );
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("thumbnail.failed")
                && line.level == Some("warn")
                && line.fields.get("domain").map(String::as_str) == Some("vault")
                && line.fields.get("bucket").map(String::as_str) == Some("small")
                && line.fields.contains_key("error_code")
                && line.fields.contains_key("duration_ms")
        }),
        "get_vault_thumbnail failure must log WARN thumbnail.failed"
    );
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("sync.webdav.connection_test")
                && line.level == Some("warn")
                && line.fields.get("ok").map(String::as_str) == Some("false")
                && line.fields.contains_key("duration_ms")
                && line.fields.contains_key("error_code")
        }),
        "test_webdav_connection must log sync.webdav.connection_test"
    );

    let _ = bridge.close_vault();
    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn plugin_descriptor_dto_serializes_dev_mode_and_dev_trust_active_and_reloads() {
    let temp_root = unique_test_dir("dev-dto-contract").expect("create temp dir");
    let dev_dir = temp_root.join("dev-dto");
    fs::create_dir_all(dev_dir.join("ui")).expect("create ui dir");
    fs::write(
        dev_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9dEvDtO001 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id dev-dto\n",
            "    name \"Dev DTO\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions clipboard:read\n",
            "    ui ui-main 2026-12-30T00:00:00Z {\n",
            "        entry \"ui/entry.js\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write plugin.nom");
    fs::write(
        dev_dir.join("ui").join("entry.js"),
        b"export const v = 1;\n",
    )
    .expect("write entry v1");

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let initial = bridge
        .configure_dev_plugin_dirs(std::slice::from_ref(&dev_dir), false)
        .expect("configure dev plugin");
    let initial_dto = initial
        .iter()
        .find(|entry| entry.id == "dev-dto")
        .expect("dev-dto listed");
    let initial_json = serde_json::to_value(initial_dto).expect("serialize dev dto");
    assert_eq!(initial_json["devMode"], json!(true));
    assert_eq!(initial_json["devTrustActive"], json!(false));
    let initial_sha = initial_dto.package_sha256.clone().expect("initial sha");

    let trusted = bridge
        .set_plugin_host_permissions("dev-dto", &["clipboard:read".to_owned()])
        .expect("grant dev host permission");
    let trusted_json = serde_json::to_value(&trusted).expect("serialize trusted dev dto");
    assert_eq!(trusted_json["devMode"], json!(true));
    assert_eq!(trusted_json["devTrustActive"], json!(true));

    fs::write(
        dev_dir.join("ui").join("entry.js"),
        b"export const v = 2;\n",
    )
    .expect("write entry v2");
    let reloaded = bridge
        .reload_external_plugins()
        .expect("reload dev plugins");
    let reloaded_dto = reloaded
        .iter()
        .find(|entry| entry.id == "dev-dto")
        .expect("dev-dto after reload");
    let reloaded_json = serde_json::to_value(reloaded_dto).expect("serialize reloaded dev dto");
    assert_eq!(reloaded_json["devMode"], json!(true));
    assert_eq!(reloaded_json["devTrustActive"], json!(true));
    assert_ne!(
        reloaded_dto.package_sha256.as_deref(),
        Some(initial_sha.as_str())
    );

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn svg_and_nom_thumbnails_return_clean_unsupported_without_logging_failure() {
    let temp_root = unique_test_dir("svg-thumb-unsupported").expect("create temp dir");
    let vault_dir = temp_root.join("vault");
    fs::create_dir_all(vault_dir.join("diagrams")).expect("create diagrams dir");
    fs::write(
        vault_dir.join("diagrams").join("arch.svg"),
        b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"32\" height=\"24\"></svg>",
    )
    .expect("write svg fixture");
    fs::write(
        vault_dir.join("notes.nom"),
        b"NOM 1.0.0\n\ndocument 1aBcDeFg01 2026-12-30T00:00:00Z {\n}\n",
    )
    .expect("write nom fixture");

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let logging_scope = SettingsScopeDto {
        kind: "global".to_owned(),
        name: "logging".to_owned(),
    };
    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "enabled".to_owned(),
            scope: logging_scope.clone(),
            value: json!(true),
        })
        .expect("enable logging");
    let _ = bridge
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "level".to_owned(),
            scope: logging_scope,
            value: json!("debug"),
        })
        .expect("set debug level");
    let _ = bridge
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("open temp vault for svg thumbnail test");

    let svg_rpc = bridge
        .get_vault_thumbnail("diagrams/arch.svg", "md")
        .expect("svg rpc thumbnail returns clean unsupported status");
    assert!(
        matches!(
            svg_rpc,
            ThumbnailResolutionDto::Unsupported {
                animated: false,
                ref mime_type,
            } if mime_type == "image/svg+xml"
        ),
        "expected clean Unsupported(image/svg+xml) from get_vault_thumbnail"
    );

    let svg_get = bridge
        .resolve_vault_thumbnail_conditional("diagrams/arch.svg", "md", None)
        .expect("svg conditional GET returns clean unsupported status");
    assert!(
        matches!(
            svg_get,
            ConditionalThumbnailResponse::Unsupported {
                animated: false,
                ref mime_type,
            } if mime_type == "image/svg+xml"
        ),
        "expected clean ConditionalThumbnailResponse::Unsupported for svg GET"
    );

    let svg_head = bridge
        .head_vault_thumbnail_conditional("diagrams/arch.svg", "md", None)
        .expect("svg conditional HEAD returns clean unsupported status");
    assert!(
        matches!(
            svg_head,
            ConditionalThumbnailResponse::Unsupported {
                animated: false,
                ref mime_type,
            } if mime_type == "image/svg+xml"
        ),
        "expected clean ConditionalThumbnailResponse::Unsupported for svg HEAD"
    );

    let nom_rpc = bridge
        .get_vault_thumbnail("notes.nom", "md")
        .expect("nom rpc thumbnail returns clean unsupported status");
    assert!(
        matches!(
            nom_rpc,
            ThumbnailResolutionDto::Unsupported {
                animated: false,
                ..
            }
        ),
        "expected clean Unsupported for .nom thumbnail"
    );

    let logs_before_error = bridge.get_logs().expect("read logs before real error");
    assert!(
        !logs_before_error
            .lines
            .iter()
            .any(|line| line.event.as_deref() == Some("thumbnail.failed")),
        "clean unsupported SVG/.nom thumbnails must not log WARN thumbnail.failed"
    );

    let missing_err = bridge.get_vault_thumbnail("missing.png", "md");
    assert!(
        missing_err.is_err(),
        "missing file must still fail strictly"
    );
    let logs_after_error = bridge.get_logs().expect("read logs after real error");
    assert!(
        logs_after_error
            .lines
            .iter()
            .any(|line| line.event.as_deref() == Some("thumbnail.failed")
                && line.level == Some("warn")),
        "operational thumbnail failures must still log WARN thumbnail.failed"
    );

    let _ = bridge.close_vault();
    let _ = fs::remove_dir_all(&temp_root);
}
