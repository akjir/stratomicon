// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Wire DTO contract and [`CoreBridge`] round-trip tests for `stratomicon-protocol`.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::net::SocketAddr;

use serde_json::json;
use stratomicon_core::{
    ConfigScope, CoreApi, CoreError, CoreEvent, CoreEventEnvelope, IndexStats, MutationSource,
    PluginError, RuntimeMode, VaultFileChangeKind,
};
use stratomicon_protocol::{
    build_server_status, ActiveSchemaDto, ConfigScopeDto, CoreBridge, CoreBridgeError,
    CoreEventDto, CoreEventEnvelopeDto, ErrorEnvelopeDto, LogSnapshotDto, RuntimeStatusDto,
};

#[test]
fn error_envelope_and_runtime_status_serialize_camel_case_contracts() {
    let envelope = ErrorEnvelopeDto {
        code: "state_unavailable",
        message: "Application state is unavailable.".to_owned(),
    };
    let encoded = serde_json::to_value(&envelope).expect("serialize error envelope");
    assert_eq!(
        encoded,
        json!({
            "code": "state_unavailable",
            "message": "Application state is unavailable."
        })
    );

    let api = CoreApi::new(RuntimeMode::LocalVault);
    let status = RuntimeStatusDto::from(api.get_runtime_status());
    let status_json = serde_json::to_value(&status).expect("serialize runtime status");
    assert_eq!(status_json["applicationName"], "Stratomicon");
    assert_eq!(status_json["vaultState"], "closed");
    assert_eq!(status_json["eventSeq"], 0);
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
fn core_bridge_handles_config_logging_and_invalid_host_permissions() {
    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Api);

    let updated = bridge
        .set_config_option(
            ConfigScopeDto {
                kind: "module".to_owned(),
                name: "editor".to_owned(),
            },
            "tab_width",
            &json!(2),
        )
        .expect("set editor.tab_width");
    assert_eq!(updated.modules["editor"]["tab_width"], json!(2));

    let _ = bridge
        .set_config_option(
            ConfigScopeDto {
                kind: "module".to_owned(),
                name: "logging".to_owned(),
            },
            "enabled",
            &json!(true),
        )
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
    assert!(!logs.lines.is_empty());

    let error = bridge
        .set_plugin_host_permissions("missing-plugin", &["not:a:permission".to_owned()])
        .expect_err("unknown host permission must error");
    assert!(matches!(error, CoreBridgeError::Core(CoreError::Plugin(_))));
}

#[test]
fn build_server_status_from_core_reads_config_document_across_modes() {
    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let server_scope = ConfigScopeDto {
        kind: "module".to_owned(),
        name: "server".to_owned(),
    };
    let _ = bridge
        .set_config_option(
            server_scope.clone(),
            "bind_address",
            &json!("127.0.0.1:4199"),
        )
        .expect("set server.bind_address");
    let _ = bridge
        .set_config_option(server_scope.clone(), "auto_start", &json!(true))
        .expect("set server.auto_start");
    let _ = bridge
        .set_config_option(
            server_scope.clone(),
            "allow_remote_vault_switch",
            &json!(true),
        )
        .expect("set server.allow_remote_vault_switch");
    let _ = bridge
        .set_config_option(server_scope.clone(), "mcp_enabled", &json!(false))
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
        .set_config_option(server_scope, "mcp_enabled", &json!(true))
        .expect("re-enable mcp");
    let running_with_mcp = bridge
        .build_server_status_from_core(Some(bound), "embedded", true)
        .expect("running status with mcp");
    let expected = {
        let core = bridge.lock_core().expect("lock core");
        build_server_status(core.config_document(), Some(bound), "embedded", true)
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

fn sample_entity_and_log_events(stats: IndexStats) -> Vec<CoreEvent> {
    vec![
        CoreEvent::ConfigChanged {
            keys: vec!["theme".to_owned()],
            scope: ConfigScope::Module("global".to_owned()),
        },
        CoreEvent::EntityCreated {
            entity_directive: "document".to_owned(),
            entity_id: "4wElC0mE1a".to_owned(),
            relative_path: "Notes/Alpha.nom".to_owned(),
        },
        CoreEvent::EntityDeleted {
            entity_id: "4wElC0mE1a".to_owned(),
            relative_path: "Notes/Alpha.nom".to_owned(),
        },
        CoreEvent::EntityMoved {
            entity_id: "4wElC0mE1a".to_owned(),
            new_relative_path: "Archive/Alpha.nom".to_owned(),
            old_relative_path: "Notes/Alpha.nom".to_owned(),
        },
        CoreEvent::EntityUpdated {
            entity_id: "4wElC0mE1a".to_owned(),
            relative_path: "Archive/Alpha.nom".to_owned(),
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
        CoreEvent::IndexRebuilt { stats },
        CoreEvent::LogsCleared,
        CoreEvent::LogsUpdated {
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
        CoreEvent::SystemFsChanged {
            change_kind: "modified".to_owned(),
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
        },
        CoreEvent::VaultFileMoved {
            new_relative_path: "docs/notes.txt".to_owned(),
            old_relative_path: "notes.txt".to_owned(),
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
        link_count: 3,
    };

    let mut events = sample_entity_and_log_events(stats.clone());
    events.extend(sample_runtime_and_vault_events(stats));
    assert_eq!(
        events.len(),
        20,
        "all 20 CoreEvent variants must be covered"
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
    }
}
