// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Wire DTO contract and [`CoreBridge`] round-trip tests for `stratomicon-protocol`.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

use serde_json::json;
use stratomicon_core::{
    CoreApi, CoreError, CoreEvent, CoreEventEnvelope, MutationSource, RuntimeMode,
};
use stratomicon_protocol::{
    ActiveSchemaDto, ConfigScopeDto, CoreBridge, CoreBridgeError, CoreEventEnvelopeDto,
    ErrorEnvelopeDto, LogSnapshotDto, RuntimeStatusDto,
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

    let err = bridge
        .set_plugin_host_permissions("missing-plugin", &["not:a:permission".to_owned()])
        .expect_err("unknown host permission must error");
    assert!(matches!(err, CoreBridgeError::Core(CoreError::Plugin(_))));
}
