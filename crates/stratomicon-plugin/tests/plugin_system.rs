// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests covering manifest parsing, risk and trust policy, 4-way file classification,
//! declarative and programmatic sync contracts, and end-to-end WASM execution.

#![forbid(unsafe_code)]

use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value as JsonValue};
use stratomicon_plugin::{
    detect_binary_label, extension_to_config_key, has_nom_extension, has_nomp_extension,
    is_known_binary_extension, is_known_handled_extension, normalize_handled_extension,
    normalize_plugin_relative_path, parse_plugin_manifest, validate_manifest_runtime_path,
    validate_vault_seed_target_path, ConflictResolutionPolicy, ExternalChangePolicy,
    FileClassifier, FileDispatchResult, MemoryAuthority, PluginError, PluginOrigin,
    PluginPermission, PluginRegistry, PluginStatus, PluginTrustPolicy, RiskLevel, SyncDecision,
    SyncFileState, SyncHookContext, SyncHookKind, SyncStrategy, WasmDependencyMode, WasmEngine,
    WasmFileInput, WasmMode, WasmModuleCacheKey, WasmModuleLoader, WasmPluginInfo,
    WasmSandboxLimits, KNOWN_HANDLED_EXTENSIONS, MAX_MANIFEST_GLOBAL_DOMAINS, WASM_ABI_VERSION,
};

static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

struct MockSyncWasmEngine;

impl WasmEngine for MockSyncWasmEngine {
    fn invoke_command(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        command: &str,
        _payload: &JsonValue,
        _file_input: &WasmFileInput,
        _limits: &WasmSandboxLimits,
    ) -> Result<JsonValue, PluginError> {
        Ok(json!({ "mockCommand": command }))
    }

    fn invoke_sync_hook(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        context: &SyncHookContext,
        _limits: &WasmSandboxLimits,
    ) -> Result<SyncDecision, PluginError> {
        let local = context
            .disk_state
            .as_ref()
            .and_then(|state| state.content_bytes.clone())
            .unwrap_or_default();
        let remote = context
            .remote_state
            .as_ref()
            .and_then(|state| state.content_bytes.clone())
            .unwrap_or_default();
        let mut merged = local;
        merged.push(b'\n');
        merged.extend_from_slice(&remote);
        Ok(SyncDecision::MergedContent(merged))
    }

    fn plugin_info(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        _limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError> {
        Ok(WasmPluginInfo {
            abi_version: WASM_ABI_VERSION,
            commands: vec!["reconcile".into()],
            hooks: vec![SyncHookKind::OnSyncConflict.as_str().to_owned()],
            plugin_id: "tiertask".into(),
            version: "0.1.0".into(),
        })
    }
}

fn core_plugins_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core")
}

#[test]
fn file_classifier_routes_all_four_dispatch_paths_accurately() {
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let loaded = registry
        .load_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins directory must load");
    assert!(loaded >= 1, "core app-pdf plugin must load");

    // 1. Native .nom document
    assert_eq!(
        FileClassifier::classify(
            &registry,
            "notes/welcome.nom",
            None,
            b"document \"doc-1\" {}",
            20
        ),
        FileDispatchResult::NativeNom
    );

    // 2. Registered plugin handler (.pdf)
    let pdf_dispatch = FileClassifier::classify(
        &registry,
        "docs/report.pdf",
        Some("application/pdf"),
        b"%PDF-1.7\n%%EOF",
        14,
    );
    assert!(
        matches!(
            &pdf_dispatch,
            FileDispatchResult::PluginHandled {
                handler,
                plugin_id,
                ui_entry: Some(entry),
                ui_styles: Some(styles),
                ui_tag_name: Some(tag),
                has_wasm: true,
                ..
            } if plugin_id == "app-pdf"
                && entry == "ui/app-pdf.js"
                && styles == "ui/app-pdf.css"
                && tag == "stratomicon-pdf-viewer"
                && handler.window_slot.as_deref() == Some("viewer")
        ),
        "expected PluginHandled for .pdf, got {pdf_dispatch:?}"
    );

    // 3. Unhandled plain UTF-8 text files (.txt, .json)
    assert_eq!(
        FileClassifier::classify(
            &registry,
            "scratch/notes.txt",
            None,
            b"Hello UTF-8 \xE2\x9C\x93",
            15
        ),
        FileDispatchResult::RawText { size_bytes: 15 }
    );
    assert_eq!(
        FileClassifier::classify(
            &registry,
            "config/settings.json",
            None,
            b"{\"theme\":\"dark\"}",
            16
        ),
        FileDispatchResult::RawText { size_bytes: 16 }
    );

    // 4. Unhandled binary files (NUL bytes or .bin)
    let nul_binary = FileClassifier::classify(
        &registry,
        "assets/unknown.dat",
        None,
        b"ABC\0DEF\x01\x02",
        9,
    );
    assert!(matches!(
        nul_binary,
        FileDispatchResult::BinaryUnsupported { size_bytes: 9, .. }
    ));

    let dot_bin = FileClassifier::classify(&registry, "dump/data.bin", None, b"plainish", 8);
    assert!(matches!(
        dot_bin,
        FileDispatchResult::BinaryUnsupported { size_bytes: 8, .. }
    ));
}

const TIERTASK_EXTERNAL_MANIFEST: &str = r#"NOM 1.0.0

plugin 1tIeRtAsK1 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id tiertask
    name "TierTask sync"
    version 0.2.0
    origin external
    permissions file:read sync:rules wasm:execute

    file_handler fh-ttask 2026-12-06T00:00:00Z {
        extensions ".ttask"
        priority 120
        mode edit
    }

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board.js"
        tag_name stratomicon-tiertask-board
    }

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "tiertask.wasm"
        mode optional
        commands reconcile
        hooks on_sync_conflict
    }

    sync sync-main 2026-12-06T00:00:00Z {
        strategy structured_custom
        on_conflict delegate_plugin
        watch_external_changes delegate_plugin
        memory_authority plugin_decide
    }
}
"#;

#[test]
fn trust_policy_blocks_external_wasm_until_opt_in_and_gracefully_degrades_when_disabled() {
    let external_manifest =
        parse_plugin_manifest(TIERTASK_EXTERNAL_MANIFEST).expect("external manifest must parse");

    let mut registry =
        PluginRegistry::with_engine(PluginTrustPolicy::new(), Arc::new(MockSyncWasmEngine));
    registry.set_allow_external_plugins(true);
    registry
        .register_plugin(
            external_manifest,
            PluginOrigin::External,
            None,
            Some(vec![0x00, 0x61, 0x73, 0x6D]),
        )
        .expect("external plugin must register");

    // External WASM starts blocked in PendingWasmApproval while UI handler still resolves.
    let plugins = registry.list_plugins();
    assert_eq!(plugins.len(), 1);
    assert_eq!(plugins[0].origin, PluginOrigin::External);
    assert_eq!(plugins[0].risk_level, RiskLevel::High);
    assert_eq!(plugins[0].status, PluginStatus::PendingWasmApproval);
    assert!(!plugins[0].wasm_enabled);

    let resolved = registry
        .resolve_file_handler("boards/sprint.ttask", None)
        .expect("UI handler must remain resolvable even while WASM is pending approval");
    assert!(resolved.has_wasm);
    assert!(!resolved.wasm_enabled);

    assert!(matches!(
        registry.invoke_command("tiertask", "reconcile", &json!({})),
        Err(PluginError::WasmApprovalRequired)
    ));

    let conflict_context = SyncHookContext {
        baseline_state: None,
        disk_state: Some(SyncFileState {
            content_bytes: Some(b"local-line".to_vec()),
            content_hash: Some("hash-local".into()),
            modified_unix_ms: Some(100),
            size_bytes: Some(10),
        }),
        hook: SyncHookKind::OnSyncConflict,
        local_memory_state: None,
        now_utc_seconds: Some(1_700_000_000),
        relative_path: "boards/sprint.ttask".into(),
        remote_state: Some(SyncFileState {
            content_bytes: Some(b"remote-line".to_vec()),
            content_hash: Some("hash-remote".into()),
            modified_unix_ms: Some(200),
            size_bytes: Some(11),
        }),
    };
    assert!(matches!(
        registry.invoke_sync_hook("tiertask", &conflict_context),
        Err(PluginError::WasmApprovalRequired)
    ));

    // Explicit opt-in enables WASM commands and delegate_plugin sync hook execution.
    let updated = registry
        .set_external_wasm_approval("tiertask", true)
        .expect("approval must succeed");
    assert_eq!(updated.status, PluginStatus::Active);
    assert!(updated.wasm_enabled);

    let decision = registry
        .invoke_sync_hook("tiertask", &conflict_context)
        .expect("approved external delegate_plugin sync hook must execute");
    assert_eq!(
        decision,
        SyncDecision::MergedContent(b"local-line\nremote-line".to_vec())
    );

    // Global disable switch degrades gracefully even after approval.
    registry.set_global_wasm_enabled(false);
    assert!(matches!(
        registry.invoke_command("tiertask", "reconcile", &json!({})),
        Err(PluginError::WasmDisabled)
    ));
    let degraded = registry.list_plugins();
    assert_eq!(degraded[0].status, PluginStatus::ActiveWithoutWasm);
    assert!(!degraded[0].wasm_enabled);
}

#[test]
fn sync_rule_resolution_returns_pdf_binary_atomic_keep_both_and_handler_precedence() {
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    registry
        .load_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");

    let pdf_rules = registry.sync_rules_for("papers/architecture.pdf");
    assert_eq!(pdf_rules.plugin_id.as_deref(), Some("app-pdf"));
    assert_eq!(pdf_rules.rules.strategy, SyncStrategy::BinaryAtomic);
    assert_eq!(
        pdf_rules.rules.on_conflict,
        ConflictResolutionPolicy::KeepBoth
    );
    assert_eq!(
        pdf_rules.rules.watch_external_changes,
        ExternalChangePolicy::Reload
    );
    assert_eq!(pdf_rules.rules.memory_authority, MemoryAuthority::DiskFirst);

    // Equal-priority external plugin must not hijack the Core .pdf handler.
    let equal_priority_external = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 2eXtPdF001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id aaa-external-pdf
    name "External PDF"
    version 1.0.0
    origin external

    file_handler fh-pdf 2026-12-06T00:00:00Z {
        extensions ".pdf"
        priority 100
        mode view
    }
}
"#,
    )
    .expect("external manifest must parse");
    registry
        .register_plugin(equal_priority_external, PluginOrigin::External, None, None)
        .expect("equal-priority external plugin must register");
    assert_eq!(
        registry
            .resolve_file_handler("sample.pdf", None)
            .expect("pdf handler must resolve")
            .plugin_id,
        "app-pdf",
        "Core plugin must win over External on equal priority"
    );

    // Higher-priority external plugin explicitly overrides Core.
    let high_priority_external = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 3pRoPdF001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id pro-pdf
    name "Pro PDF"
    version 1.0.0
    origin external

    file_handler fh-pdf 2026-12-06T00:00:00Z {
        extensions ".pdf"
        priority 200
        mode edit
    }
}
"#,
    )
    .expect("high-priority manifest must parse");
    registry
        .register_plugin(high_priority_external, PluginOrigin::External, None, None)
        .expect("high-priority external plugin must register");
    assert_eq!(
        registry
            .resolve_file_handler("sample.pdf", None)
            .expect("pdf handler must resolve")
            .plugin_id,
        "pro-pdf",
        "Higher numeric priority must win deterministically"
    );
}

#[cfg(feature = "wasm-runtime")]
#[test]
fn end_to_end_core_pdf_wasm_module_inspects_minimal_pdf_inside_wasmi_sandbox() {
    let core_dir = core_plugins_dir();
    let wasm_artifact = core_dir.join("app-pdf").join("pdf_toolkit.wasm");
    assert!(
        wasm_artifact.is_file(),
        "expected compiled WASM artifact at {}",
        wasm_artifact.display()
    );

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .load_core_plugins_dir(&core_dir)
        .expect("core plugins directory must load");

    let info = registry
        .inspect_wasm_plugin_info("app-pdf")
        .expect("stratomicon_plugin_info must execute inside wasmi sandbox");
    assert_eq!(info.abi_version, WASM_ABI_VERSION);
    assert_eq!(info.plugin_id, "app-pdf");
    assert_eq!(info.version, "0.15.0");
    assert_eq!(info.commands, vec!["inspect_pdf", "plan_pdf_transform"]);

    let minimal_pdf = concat!(
        "%PDF-1.6\n",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        "2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj\n",
        "3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n",
        "4 0 obj << /Type /Page /Parent 2 0 R >> endobj\n",
        "trailer << /Root 1 0 R >>\n",
        "%%EOF\n"
    );
    let file_input = WasmFileInput::Bytes(Arc::from(minimal_pdf.as_bytes()));
    let response = registry
        .invoke_command_with_file("app-pdf", "inspect_pdf", &json!({}), &file_input)
        .expect("inspect_pdf command must succeed inside WASM ABI v2 sandbox");

    assert_eq!(response["isValidPdf"], json!(true));
    assert_eq!(response["pdfVersion"], json!("1.6"));
    assert_eq!(response["estimatedPageCount"], json!(2));
    assert_eq!(response["hasTrailer"], json!(true));
    assert_eq!(response["hasEofMarker"], json!(true));
    assert_eq!(response["byteLength"], json!(minimal_pdf.len()));
    assert_eq!(registry.cached_wasm_module_count(), 1);

    // Disabling a plugin evicts its compiled WASM module immediately.
    registry
        .set_plugin_enabled("app-pdf", false)
        .expect("disabling app-pdf must succeed");
    assert_eq!(registry.cached_wasm_module_count(), 0);
    registry
        .set_plugin_enabled("app-pdf", true)
        .expect("re-enabling app-pdf must succeed");
    let _ = registry
        .invoke_command_with_file("app-pdf", "inspect_pdf", &json!({}), &file_input)
        .expect("re-enabled app-pdf must recompile and execute");
    assert_eq!(registry.cached_wasm_module_count(), 1);

    // Disabling WASM globally clears cached modules and causes graceful degradation.
    registry.set_global_wasm_enabled(false);
    assert_eq!(registry.cached_wasm_module_count(), 0);
    let dispatch = FileClassifier::classify(
        &registry,
        "docs/sample.pdf",
        Some("application/pdf"),
        minimal_pdf.as_bytes(),
        minimal_pdf.len() as u64,
    );
    assert!(matches!(
        dispatch,
        FileDispatchResult::PluginHandled {
            has_wasm: true,
            wasm_enabled: false,
            ..
        }
    ));
    assert!(matches!(
        registry.invoke_command_with_file("app-pdf", "inspect_pdf", &json!({}), &file_input),
        Err(PluginError::WasmDisabled)
    ));

    // Fuel cap prevents unbounded guest execution inside the sandbox.
    let mut tight_policy = PluginTrustPolicy::new();
    tight_policy.set_sandbox_limits(WasmSandboxLimits {
        max_fuel: 50,
        ..WasmSandboxLimits::default()
    });
    let mut fuel_registry = PluginRegistry::new(tight_policy);
    fuel_registry
        .load_core_plugins_dir(&core_dir)
        .expect("core plugins must load");
    let fuel_error = fuel_registry
        .invoke_command_with_file("app-pdf", "inspect_pdf", &json!({}), &file_input)
        .expect_err("tight fuel budget must trap guest execution");
    assert!(matches!(
        fuel_error,
        PluginError::WasmExecutionFailed { ref reason } if reason.contains("fuel")
    ));

    // Asset reading contains paths strictly inside the plugin root.
    assert!(registry
        .read_plugin_asset("app-pdf", "ui/app-pdf.js", 4 * 1024 * 1024)
        .is_ok());
    assert!(matches!(
        registry.read_plugin_asset("app-pdf", "../app-pdf/plugin.nom", 4 * 1024 * 1024),
        Err(PluginError::InvalidRelativePath)
    ));
}

#[test]
fn external_plugin_cannot_spoof_core_origin() {
    let spoofed = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 4sPoOfEd01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id spoofed
    name "Spoofed"
    version 0.1.0
    origin core
}
"#,
    )
    .expect("manifest syntax is valid");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(matches!(
        registry.register_plugin(spoofed, PluginOrigin::External, None, None),
        Err(PluginError::OriginMismatch)
    ));
}

#[test]
fn registry_enforces_settings_read_and_write_permissions() {
    use stratomicon_plugin::PluginPermission;

    let manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 5rEaDeR001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id reader-only
    name "Reader only"
    version 0.1.0
    origin external
    permissions settings:read
}
"#,
    )
    .expect("manifest with settings:read must parse");
    assert_eq!(manifest.permissions, vec![PluginPermission::SettingsRead]);

    let legacy_permission = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 5rEaDeR002 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id legacy-reader
    name "Legacy reader"
    version 0.1.0
    origin external
    permissions config:read
}
"#,
    );
    assert!(matches!(
        legacy_permission,
        Err(PluginError::ManifestInvalidValue { .. })
    ));

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    registry
        .register_plugin(manifest, PluginOrigin::External, None, None)
        .expect("plugin must register");

    assert!(registry
        .require_permission("reader-only", PluginPermission::SettingsRead)
        .is_ok());
    assert!(matches!(
        registry.require_permission("reader-only", PluginPermission::SettingsWrite),
        Err(PluginError::PermissionDenied {
            permission: "settings:write"
        })
    ));
    assert!(matches!(
        registry.require_permission("missing", PluginPermission::SettingsRead),
        Err(PluginError::PluginNotFound)
    ));
}

#[test]
fn cache_permissions_parse_deduplicate_and_are_sandboxed_non_host_capabilities() {
    let manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 5cAcHeP001 2026-12-31T00:00:00Z {
    plugin_spec 0.5.0
    id cache-user
    name "Cache user"
    version 0.1.0
    origin external
    permissions cache:read cache:write
}
"#,
    )
    .expect("manifest with cache:read and cache:write must parse");
    assert_eq!(
        manifest.permissions,
        vec![PluginPermission::CacheRead, PluginPermission::CacheWrite]
    );
    assert!(!PluginPermission::CacheRead.is_core_only());
    assert!(!PluginPermission::CacheWrite.is_core_only());
    assert!(!PluginPermission::CacheRead.is_host_privileged());
    assert!(!PluginPermission::CacheWrite.is_host_privileged());
    assert_eq!(PluginPermission::CacheRead.as_str(), "cache:read");
    assert_eq!(PluginPermission::CacheWrite.as_str(), "cache:write");
    assert_eq!(
        PluginPermission::from_str_name("cache:read"),
        Some(PluginPermission::CacheRead)
    );
    assert_eq!(
        PluginPermission::from_str_name("cache:write"),
        Some(PluginPermission::CacheWrite)
    );

    let duplicate = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 5cAcHeP002 2026-12-31T00:00:00Z {
    plugin_spec 0.5.0
    id cache-dup
    name "Cache dup"
    version 0.1.0
    origin external
    permissions cache:read cache:read
}
"#,
    );
    assert!(matches!(
        duplicate,
        Err(PluginError::ManifestInvalidValue { .. })
    ));

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    registry
        .register_plugin(manifest, PluginOrigin::External, None, None)
        .expect("register cache-user");
    assert!(registry
        .require_permission("cache-user", PluginPermission::CacheRead)
        .is_ok());
    assert!(registry
        .require_permission("cache-user", PluginPermission::CacheWrite)
        .is_ok());
}

const ALL_UI_SLOT_REGIONS_MANIFEST: &str = r#"NOM 1.0.0

plugin 6aPpBaSe01 2026-12-24T00:00:00Z {
    plugin_spec 0.5.0
    id app-base
    name "Workspace"
    version 0.1.0
    description "Default multi-window visual workspace plugin."
    origin core
    required true
    permissions settings:read settings:write file:read file:write

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/app-base.js"
        styles "ui/app-base.css"
    }

    ui_slot slot-window 2026-12-24T00:00:00Z {
        id nom-workspace
        region window
        title "Workspace"
        icon workspace
        window_mode multi
        capabilities nom_entity_host
        min_width 300
        min_height 200
        default true
        order 10
    }

    ui_slot slot-ribbon-action 2026-12-24T00:00:00Z {
        id new-note
        region ribbon_action
        title "New note"
        icon file-plus
        placement top
        order 20
    }

    ui_slot slot-top-bar 2026-12-24T00:00:00Z {
        id vault-stats
        region top_bar
        title "Vault stats"
        tag_name stratomicon-vault-stats
        order 10
    }

    ui_slot slot-settings 2026-12-24T00:00:00Z {
        id editor-settings
        region settings
        title "Editor"
        order 20
    }
}
"#;

#[test]
fn manifest_parses_required_flag_and_all_tile_ui_slot_regions() {
    use stratomicon_plugin::{
        classify_risk, SlotPlacement, UiRegion, WindowCapability, WindowMode,
    };

    let manifest = parse_plugin_manifest(ALL_UI_SLOT_REGIONS_MANIFEST)
        .expect("app-base UI slot manifest must parse");

    assert!(manifest.required);
    assert_eq!(manifest.ui_slots.len(), 4);
    assert_eq!(manifest.ui_slots[0].id, "nom-workspace");
    assert_eq!(manifest.ui_slots[0].region, UiRegion::Window);
    assert_eq!(manifest.ui_slots[0].window_mode, Some(WindowMode::Multi));
    assert_eq!(manifest.ui_slots[0].placement, Some(SlotPlacement::Top));
    assert_eq!(
        manifest.ui_slots[0].capabilities,
        vec![WindowCapability::NomEntityHost]
    );
    assert_eq!(manifest.ui_slots[0].min_width, Some(300));
    assert_eq!(manifest.ui_slots[0].min_height, Some(200));
    assert!(manifest.ui_slots[0].default);
    assert_eq!(manifest.ui_slots[1].region, UiRegion::RibbonAction);
    assert_eq!(manifest.ui_slots[1].placement, Some(SlotPlacement::Top));
    assert_eq!(manifest.ui_slots[2].region, UiRegion::TopBar);
    assert_eq!(manifest.ui_slots[2].placement, None);
    assert_eq!(
        manifest.ui_slots[2].tag_name.as_deref(),
        Some("stratomicon-vault-stats")
    );
    assert_eq!(manifest.ui_slots[3].region, UiRegion::Settings);
    assert_eq!(classify_risk(&manifest), RiskLevel::Medium);

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(manifest, PluginOrigin::Core, None, None)
        .expect("core required UI plugin must register");
    let listed = registry.list_plugins();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].required);
    assert_eq!(listed[0].ui_slots.len(), 4);
    assert_eq!(listed[0].risk_level, RiskLevel::Medium);
}

#[test]
fn manifest_enforces_ui_slot_uniqueness_and_exact_capacity_bounds() {
    use std::fmt::Write;

    use stratomicon_plugin::MAX_MANIFEST_UI_SLOTS;

    let duplicate_slot = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 7dUpSlOt01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id dup-slots
    name "Dup"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/main.js"
    }

    ui_slot slot-a 2026-12-06T00:00:00Z {
        id panel-a
        region window
        title "Panel A"
    }

    ui_slot slot-b 2026-12-06T00:00:00Z {
        id panel-a
        region settings
        title "Panel duplicate"
    }
}
"#,
    );
    assert!(matches!(
        duplicate_slot,
        Err(PluginError::ManifestInvalidValue { .. })
    ));

    let mut at_limit = String::from(
        "NOM 1.0.0\n\nplugin 7lImIt0001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id limit\n    name \"Limit\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/main.js\"\n    }\n",
    );
    for index in 0..MAX_MANIFEST_UI_SLOTS {
        let _ = writeln!(
            at_limit,
            "    ui_slot b-{index} 2026-12-06T00:00:00Z {{\n        id slot-{index}\n        region ribbon_action\n        title \"Slot {index}\"\n    }}"
        );
    }
    at_limit.push_str("}\n");
    assert_eq!(
        parse_plugin_manifest(&at_limit)
            .expect("MAX_MANIFEST_UI_SLOTS must be accepted")
            .ui_slots
            .len(),
        MAX_MANIFEST_UI_SLOTS
    );

    let mut over_limit = String::from(
        "NOM 1.0.0\n\nplugin 7oVeRlIm01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id over\n    name \"Over\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/main.js\"\n    }\n",
    );
    for index in 0..=MAX_MANIFEST_UI_SLOTS {
        let _ = writeln!(
            over_limit,
            "    ui_slot b-{index} 2026-12-06T00:00:00Z {{\n        id slot-{index}\n        region ribbon_action\n        title \"Slot {index}\"\n    }}"
        );
    }
    over_limit.push_str("}\n");
    assert!(matches!(
        parse_plugin_manifest(&over_limit),
        Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_UI_SLOTS
        })
    ));
}

#[test]
fn external_plugin_cannot_declare_required_true() {
    let manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 8eXtReQ001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id ext-required
    name "External required"
    version 0.1.0
    origin external
    required true
}
"#,
    );
    assert!(matches!(manifest, Err(PluginError::OriginMismatch)));
}

#[test]
fn bundled_core_app_docs_plugin_loads_with_required_ui_slots_and_zero_wasm() {
    use stratomicon_plugin::{SlotPlacement, UiRegion, WindowCapability, WindowMode};

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let loaded = registry
        .load_core_plugins_dir(&core_plugins_dir())
        .expect(
            "core plugins dir with app-docs, app-gallery, app-log, app-media, app-pdf, app-sync must load",
        );
    assert!(loaded >= 6, "expected all 6 bundled core plugins");

    let plugins = registry.list_plugins();
    let app_docs = plugins
        .iter()
        .find(|entry| entry.id == "app-docs")
        .expect("bundled core app-docs plugin must be discovered");

    assert_eq!(app_docs.name, "Documents");
    assert_eq!(app_docs.version, "0.58.0");
    assert_eq!(app_docs.origin, PluginOrigin::Core);
    assert!(app_docs.required, "app-docs must be marked required");
    assert_eq!(
        app_docs.global_write_domains,
        vec!["editor".to_owned(), "history".to_owned()]
    );
    assert!(app_docs
        .global_read_domains
        .iter()
        .any(|domain| domain == "editor"));
    assert!(app_docs
        .global_read_domains
        .iter()
        .any(|domain| domain == "history"));
    assert_eq!(
        registry.plugin_global_domains("app-docs"),
        (
            app_docs.global_read_domains.clone(),
            app_docs.global_write_domains.clone(),
        )
    );
    assert_eq!(app_docs.risk_level, RiskLevel::High);
    assert_eq!(
        app_docs.approved_host_permissions,
        vec![
            PluginPermission::ClipboardRead,
            PluginPermission::ClipboardWrite,
        ]
    );
    assert!(
        !app_docs.wasm_declared,
        "app-docs must be purely visual without WASM"
    );
    assert_eq!(
        app_docs.ui.as_ref().map(|ui| ui.entry.as_str()),
        Some("ui/app-docs.js")
    );
    assert_eq!(
        app_docs.ui.as_ref().and_then(|ui| ui.styles.as_deref()),
        Some("ui/app-docs.css")
    );
    let window_slots: Vec<_> = app_docs
        .ui_slots
        .iter()
        .filter(|slot| slot.region == UiRegion::Window)
        .collect();
    assert_eq!(window_slots.len(), 1);
    assert_eq!(window_slots[0].id, "documents");
    assert_eq!(window_slots[0].icon.as_deref(), Some("documents"));
    assert_eq!(window_slots[0].window_mode, Some(WindowMode::Multi));
    assert_eq!(window_slots[0].placement, Some(SlotPlacement::Top));
    assert_eq!(
        window_slots[0].capabilities,
        vec![
            WindowCapability::NomEntityHost,
            WindowCapability::VaultFileHost
        ]
    );
    assert!(window_slots[0].default);
    assert!(
        !app_docs
            .ui_slots
            .iter()
            .any(|slot| slot.region == UiRegion::TopBar),
        "app-docs must not own sync top_bar slots (owned by app-sync)"
    );
    assert!(app_docs
        .ui_slots
        .iter()
        .any(|slot| slot.region == UiRegion::Settings && slot.id == "editor"));
    assert!(registry
        .read_plugin_asset("app-docs", "ui/app-docs.js", 4 * 1024 * 1024)
        .is_ok());
    assert!(registry
        .read_plugin_asset("app-docs", "ui/app-docs.css", 4 * 1024 * 1024)
        .is_ok());

    let app_sync = plugins
        .iter()
        .find(|entry| entry.id == "app-sync")
        .expect("bundled core app-sync plugin must be discovered");
    assert!(app_sync.required);
    assert_eq!(app_sync.version, "0.11.0");
    assert_eq!(app_sync.global_write_domains, vec!["sync".to_owned()]);
    assert!(app_sync
        .global_read_domains
        .iter()
        .any(|domain| domain == "sync"));
    assert!(app_sync.permissions.contains(&PluginPermission::SyncManage));
    assert!(app_sync
        .ui_slots
        .iter()
        .any(|slot| slot.region == UiRegion::TopBar && slot.id == "sync-status"));
    assert!(app_sync
        .ui_slots
        .iter()
        .any(|slot| slot.region == UiRegion::Settings && slot.id == "sync"));

    let app_media = plugins
        .iter()
        .find(|entry| entry.id == "app-media")
        .expect("bundled optional core app-media plugin must be discovered");
    assert_eq!(app_media.name, "Media");
    assert_eq!(app_media.version, "0.50.0");
    assert_eq!(app_media.origin, PluginOrigin::Core);
    assert!(!app_media.required, "app-media must be optional Core");
    assert!(!app_media.wasm_declared, "app-media must have zero WASM");
    assert!(
        app_media.permissions.contains(&PluginPermission::FileWrite),
        "app-media requires file:write for Inspector XMP media tag editing"
    );
    assert!(app_media.ui_slots.iter().any(|slot| {
        slot.region == UiRegion::Window
            && slot.id == "viewer"
            && slot.window_mode == Some(WindowMode::Multi)
            && slot.placement == Some(stratomicon_plugin::SlotPlacement::None)
    }));
    assert!(app_media
        .ui_slots
        .iter()
        .any(|slot| slot.region == UiRegion::Settings && slot.id == "media-settings"));
    assert!(app_media.file_handlers.iter().any(|handler| {
        handler.window_slot.as_deref() == Some("viewer")
            && handler.extensions.iter().any(|ext| ext == ".jpg")
            && handler.extensions.iter().any(|ext| ext == ".mp4")
            && handler.extensions.iter().any(|ext| ext == ".avi")
            && handler.extensions.iter().any(|ext| ext == ".mov")
            && handler.extensions.iter().any(|ext| ext == ".mpg")
            && handler.extensions.iter().any(|ext| ext == ".mpeg")
            && handler.extensions.iter().any(|ext| ext == ".3gp")
            && handler.extensions.iter().any(|ext| ext == ".rm")
            && handler.extensions.iter().any(|ext| ext == ".mp3")
            && handler.extensions.iter().any(|ext| ext == ".wav")
            && handler.extensions.iter().any(|ext| ext == ".ogg")
            && handler.extensions.iter().any(|ext| ext == ".opus")
            && handler.extensions.iter().any(|ext| ext == ".flac")
            && handler.extensions.iter().any(|ext| ext == ".m4a")
            && handler.extensions.iter().any(|ext| ext == ".aac")
    }));
    assert!(app_media.block_handlers.iter().any(|handler| {
        handler.directive == "app-media::image" && handler.tag_name == "stratomicon-image-block"
    }));
    assert!(app_media.block_handlers.iter().any(|handler| {
        handler.directive == "app-media::video" && handler.tag_name == "stratomicon-video-block"
    }));
    assert!(app_media.block_handlers.iter().any(|handler| {
        handler.directive == "app-media::audio" && handler.tag_name == "stratomicon-audio-block"
    }));
    assert!(registry
        .resolve_file_handler("diagram.png", Some("image/png"))
        .is_some_and(|handler| {
            handler.plugin_id == "app-media"
                && handler.handler.window_slot.as_deref() == Some("viewer")
        }));
    assert!(registry
        .resolve_file_handler("hero.avif", Some("image/avif"))
        .is_some_and(|handler| handler.plugin_id == "app-media"));
    assert!(registry
        .resolve_file_handler("icon.ico", Some("image/x-icon"))
        .is_some_and(|handler| handler.plugin_id == "app-media"));
    assert!(registry
        .resolve_file_handler("clip.mp4", Some("video/mp4"))
        .is_some_and(|handler| handler.plugin_id == "app-media"));
    for (file_name, mime) in [
        ("legacy.avi", "video/x-msvideo"),
        ("camera.mov", "video/quicktime"),
        ("disc.mpg", "video/mpeg"),
        ("disc.mpeg", "video/mpeg"),
        ("mobile.3gp", "video/3gpp"),
        ("stream.rm", "application/vnd.rn-realmedia"),
    ] {
        assert!(
            registry
                .resolve_file_handler(file_name, Some(mime))
                .is_some_and(|handler| handler.plugin_id == "app-media"),
            "app-media must handle {file_name} ({mime})"
        );
    }
    assert!(registry
        .resolve_file_handler("track.mp3", Some("audio/mpeg"))
        .is_some_and(|handler| {
            handler.plugin_id == "app-media"
                && handler.handler.window_slot.as_deref() == Some("viewer")
        }));
    assert!(registry
        .resolve_file_handler("voice.opus", Some("audio/opus"))
        .is_some_and(|handler| handler.plugin_id == "app-media"));
    assert_eq!(
        app_media
            .config_sections
            .iter()
            .find(|spec| spec.section == "config")
            .map(|spec| spec.storage_bucket),
        Some(stratomicon_plugin::SettingsSectionBucket::Device),
        "app-media config section must use device storage bucket"
    );

    let app_gallery = plugins
        .iter()
        .find(|entry| entry.id == "app-gallery")
        .expect("bundled optional core app-gallery plugin must be discovered");
    assert_eq!(app_gallery.name, "Gallery");
    assert_eq!(app_gallery.version, "0.23.0");
    assert_eq!(app_gallery.origin, PluginOrigin::Core);
    assert!(!app_gallery.required, "app-gallery must be optional Core");
    assert_eq!(app_gallery.requires, vec!["app-media".to_owned()]);
    assert_eq!(app_gallery.missing_dependencies, Vec::<String>::new());
    assert!(app_gallery.active);
    assert!(app_gallery
        .permissions
        .contains(&PluginPermission::FileWrite));
    assert!(app_gallery.ui_slots.iter().any(|slot| {
        slot.region == UiRegion::Window
            && slot.id == "gallery"
            && slot.window_mode == Some(WindowMode::Single)
            && slot.placement == Some(stratomicon_plugin::SlotPlacement::Top)
    }));
    assert!(app_gallery
        .ui_slots
        .iter()
        .any(|slot| slot.region == UiRegion::Settings && slot.id == "gallery-settings"));
    assert_eq!(
        app_gallery
            .config_sections
            .iter()
            .find(|spec| spec.section == "config")
            .map(|spec| spec.storage_bucket),
        Some(stratomicon_plugin::SettingsSectionBucket::Device),
        "app-gallery config section must use device storage bucket"
    );

    let app_screenshot = plugins
        .iter()
        .find(|entry| entry.id == "app-screenshot")
        .expect("bundled optional core app-screenshot plugin must be discovered");
    assert_eq!(app_screenshot.name, "Screenshot");
    assert_eq!(app_screenshot.version, "0.2.0");
    assert_eq!(app_screenshot.origin, PluginOrigin::Core);
    assert!(
        !app_screenshot.required,
        "app-screenshot must be optional Core"
    );
    assert_eq!(app_screenshot.requires, vec!["app-media".to_owned()]);
    assert_eq!(app_screenshot.missing_dependencies, Vec::<String>::new());
    assert!(app_screenshot.active);
    assert!(!app_screenshot.wasm_declared);
    assert!(app_screenshot
        .permissions
        .contains(&PluginPermission::ClipboardWrite));
    assert!(app_screenshot
        .permissions
        .contains(&PluginPermission::FileWrite));
    assert!(app_screenshot.ui_slots.iter().any(|slot| {
        slot.region == UiRegion::RibbonAction
            && slot.id == "capture"
            && slot.placement == Some(stratomicon_plugin::SlotPlacement::Top)
    }));
    assert!(app_screenshot
        .ui_slots
        .iter()
        .any(|slot| slot.region == UiRegion::Settings && slot.id == "screenshot-settings"));
    assert_eq!(
        app_screenshot
            .config_sections
            .iter()
            .find(|spec| spec.section == "config")
            .map(|spec| spec.storage_bucket),
        Some(stratomicon_plugin::SettingsSectionBucket::Device),
        "app-screenshot config section must use device storage bucket"
    );

    let app_pdf = plugins
        .iter()
        .find(|entry| entry.id == "app-pdf")
        .expect("bundled optional core app-pdf plugin must be discovered");
    assert_eq!(app_pdf.name, "PDF viewer");
    assert_eq!(app_pdf.version, "0.23.0");
    assert_eq!(app_pdf.origin, PluginOrigin::Core);
    assert!(!app_pdf.required, "app-pdf must be optional Core");
    assert!(app_pdf.active);
    assert!(app_pdf.wasm_declared);
    assert!(app_pdf.wasm_artifact_available);
    assert!(app_pdf.wasm_enabled);
    let mut pdf_permissions = app_pdf.permissions.clone();
    pdf_permissions.sort();
    assert_eq!(
        pdf_permissions,
        vec![
            PluginPermission::ClipboardWrite,
            PluginPermission::FileRead,
            PluginPermission::FileWrite,
            PluginPermission::SettingsRead,
            PluginPermission::SettingsWrite,
            PluginPermission::SyncRules,
            PluginPermission::WasmExecute,
        ]
    );
    assert_eq!(
        app_pdf.ui.as_ref().map(|ui| ui.entry.as_str()),
        Some("ui/app-pdf.js")
    );
    assert_eq!(
        app_pdf.ui.as_ref().and_then(|ui| ui.tag_name.as_deref()),
        Some("stratomicon-pdf-viewer")
    );
    assert_eq!(
        app_pdf.ui.as_ref().and_then(|ui| ui.styles.as_deref()),
        Some("ui/app-pdf.css")
    );
    assert!(app_pdf.ui_slots.iter().any(|slot| {
        slot.region == UiRegion::Window
            && slot.id == "viewer"
            && slot.title == "PDF viewer"
            && slot.icon.as_deref() == Some("file-text")
            && slot.window_mode == Some(WindowMode::Multi)
            && slot.placement == Some(SlotPlacement::None)
            && slot.min_width == Some(360)
            && slot.min_height == Some(260)
            && slot.order == 22
    }));
    assert!(app_pdf.file_handlers.iter().any(|handler| {
        handler.extensions == vec![".pdf".to_owned()]
            && handler.mime_types == vec!["application/pdf".to_owned()]
            && handler.priority == 100
            && handler.window_slot.as_deref() == Some("viewer")
    }));

    let app_table = plugins
        .iter()
        .find(|entry| entry.id == "app-table")
        .expect("bundled optional core app-table plugin must be discovered");
    assert_eq!(app_table.name, "Tables");
    assert_eq!(app_table.version, "0.8.0");
    assert_eq!(app_table.origin, PluginOrigin::Core);
    assert!(!app_table.required, "app-table must be optional Core");
    assert!(app_table.active);
    assert!(!app_table.wasm_declared, "app-table must have zero WASM");
    assert_eq!(
        app_table.permissions,
        vec![
            PluginPermission::ClipboardRead,
            PluginPermission::ClipboardWrite,
            PluginPermission::FileRead,
        ]
    );
    assert_eq!(
        app_table.ui.as_ref().map(|ui| ui.entry.as_str()),
        Some("ui/app-table.js")
    );
    assert_eq!(
        app_table.ui.as_ref().and_then(|ui| ui.styles.as_deref()),
        Some("ui/app-table.css")
    );
    assert!(
        app_table.ui_slots.is_empty(),
        "app-table must not declare Tile Window or Settings UI slots"
    );
    assert!(app_table.block_handlers.iter().any(|handler| {
        handler.directive == "app-table::table" && handler.tag_name == "stratomicon-table-block"
    }));
    assert!(app_table.block_handlers.iter().any(|handler| {
        handler.directive == "app-table::query"
            && handler.tag_name == "stratomicon-query-table-block"
    }));

    let app_infobox = plugins
        .iter()
        .find(|entry| entry.id == "app-infobox")
        .expect("bundled optional core app-infobox plugin must be discovered");
    assert_eq!(app_infobox.name, "Infobox");
    assert_eq!(app_infobox.version, "0.2.0");
    assert_eq!(app_infobox.origin, PluginOrigin::Core);
    assert!(!app_infobox.required, "app-infobox must be optional Core");
    assert!(app_infobox.active);
    assert!(
        !app_infobox.wasm_declared,
        "app-infobox must have zero WASM"
    );
    assert!(
        app_infobox.permissions.is_empty(),
        "app-infobox must declare zero unnecessary host permissions"
    );
    assert_eq!(
        app_infobox.ui.as_ref().map(|ui| ui.entry.as_str()),
        Some("ui/app-infobox.js")
    );
    assert_eq!(
        app_infobox.ui.as_ref().and_then(|ui| ui.styles.as_deref()),
        Some("ui/app-infobox.css")
    );
    assert!(
        app_infobox.ui_slots.is_empty(),
        "app-infobox must not declare Tile Window or Settings UI slots"
    );
    assert!(app_infobox.block_handlers.iter().any(|handler| {
        handler.directive == "app-infobox::infobox"
            && handler.tag_name == "stratomicon-infobox-block"
    }));
}

#[test]
fn classifier_enforces_avif_ftyp_box_bounds_and_ico_image_count() {
    use stratomicon_plugin::detect_binary_label;

    // HEIC container whose `ftyp` box ends at byte 20 followed by `avif` payload bytes must NOT
    // be misclassified as AVIF.
    let mut heic_with_trailing_avif = Vec::new();
    heic_with_trailing_avif.extend_from_slice(&20u32.to_be_bytes());
    heic_with_trailing_avif.extend_from_slice(b"ftypheic\x00\x00\x00\x00heic");
    heic_with_trailing_avif.extend_from_slice(b"mdatavif");
    assert_ne!(
        detect_binary_label("photo.bin", None, &heic_with_trailing_avif),
        "AVIF image (image/avif)"
    );

    // Truncated 12-byte `ftypavif` header lacks the mandatory 16-byte ISO BMFF ftyp minimum.
    assert_ne!(
        detect_binary_label("truncated.bin", None, b"\x00\x00\x00\x10ftypavif"),
        "AVIF image (image/avif)"
    );

    // Valid `miaf` / `msf1` major brand with `avif` / `avis` compatible brand inside `ftyp` bounds.
    let mut miaf_avif = Vec::new();
    miaf_avif.extend_from_slice(&24u32.to_be_bytes());
    miaf_avif.extend_from_slice(b"ftypmiaf\x00\x00\x00\x00mif1avif");
    assert_eq!(
        detect_binary_label("photo.bin", None, &miaf_avif),
        "AVIF image (image/avif)"
    );

    // ICO requires >= 6 bytes and a non-zero `idCount` at bytes 4..6.
    assert_ne!(
        detect_binary_label("short.bin", None, b"\x00\x00\x01\x00"),
        "ICO icon (image/x-icon)"
    );
    assert_ne!(
        detect_binary_label("zero.bin", None, b"\x00\x00\x01\x00\x00\x00"),
        "ICO icon (image/x-icon)"
    );
    assert_eq!(
        detect_binary_label("favicon.bin", None, b"\x00\x00\x01\x00\x01\x00"),
        "ICO icon (image/x-icon)"
    );
}

#[test]
fn external_manifest_rejects_core_only_global_domains_and_sync_manage() {
    let ext_read_domains = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 8eXtCfG001 2026-12-25T00:00:00Z {
    plugin_spec 0.5.0
    id ext-read-domains
    name "External read domains"
    version 0.1.0
    origin external
    permissions settings:read
    global_read_domains editor
}
"#,
    );
    assert!(matches!(ext_read_domains, Err(PluginError::OriginMismatch)));

    let ext_write_domains = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 8eXtCfG002 2026-12-25T00:00:00Z {
    plugin_spec 0.5.0
    id ext-write-domains
    name "External write domains"
    version 0.1.0
    origin external
    permissions settings:write
    global_write_domains editor
}
"#,
    );
    assert!(matches!(
        ext_write_domains,
        Err(PluginError::OriginMismatch)
    ));

    let ext_sync_manage = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 8eXtSyN001 2026-12-25T00:00:00Z {
    plugin_spec 0.5.0
    id ext-sync-manage
    name "External sync manager"
    version 0.1.0
    origin external
    permissions sync:manage
}
"#,
    );
    assert!(matches!(ext_sync_manage, Err(PluginError::OriginMismatch)));
}

#[test]
fn load_core_plugins_dir_excluding_skips_required_and_explicit_ids_while_tracking_known_core() {
    use stratomicon_plugin::EXCLUDE_REQUIRED_CORE_PLUGINS;

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let loaded = registry
        .load_core_plugins_dir_excluding(&core_plugins_dir(), &[EXCLUDE_REQUIRED_CORE_PLUGINS])
        .expect("excluding @required must still load optional core plugins");
    assert!(
        loaded >= 7,
        "expected optional core plugins (app-gallery, app-graph, app-infobox, app-media, app-pdf, app-screenshot, app-table) to load"
    );

    let plugins = registry.list_plugins();
    assert!(
        !plugins.iter().any(|entry| entry.required),
        "all required core plugins must be excluded by @required"
    );
    assert!(registry.is_known_core_plugin("app-docs"));
    assert!(registry.is_known_core_plugin("app-gallery"));
    assert!(registry.is_known_core_plugin("app-graph"));
    assert!(registry.is_known_core_plugin("app-infobox"));
    assert!(registry.is_known_core_plugin("app-log"));
    assert!(registry.is_known_core_plugin("app-media"));
    assert!(registry.is_known_core_plugin("app-pdf"));
    assert!(registry.is_known_core_plugin("app-screenshot"));
    assert!(registry.is_known_core_plugin("app-sync"));
    assert!(registry.is_known_core_plugin("app-table"));
    assert!(
        !registry.is_known_core_plugin("unknown-external"),
        "unknown plugin IDs must not receive Core quotas"
    );
    for optional_id in [
        "app-gallery",
        "app-graph",
        "app-infobox",
        "app-media",
        "app-pdf",
        "app-screenshot",
        "app-table",
    ] {
        assert!(
            plugins.iter().any(|entry| entry.id == optional_id),
            "non-required core plugin {optional_id} must remain registered"
        );
    }
    assert!(matches!(
        registry.read_plugin_asset("app-docs", "ui/app-docs.js", 4 * 1024 * 1024),
        Err(PluginError::PluginNotFound)
    ));

    let mut full_registry = PluginRegistry::new(PluginTrustPolicy::new());
    let full_count = full_registry
        .load_core_plugins_dir_excluding(&core_plugins_dir(), &["non-existent-plugin"])
        .expect("unknown excluded ID must not fail loading");
    assert_eq!(
        full_count,
        loaded + 3,
        "excluding only an unknown plugin ID must load all 3 required core plugins as well"
    );
}

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    env::temp_dir().join(format!(
        "stratomicon-plugin-test-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ))
}

#[test]
fn load_core_plugins_dir_excluding_supports_prefix_wildcards_for_all_app_plugins() {
    use stratomicon_plugin::EXCLUDE_REQUIRED_CORE_PLUGINS;

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let loaded = registry
        .load_core_plugins_dir_excluding(&core_plugins_dir(), &["app-*"])
        .expect("excluding app-* must succeed even when every bundled core plugin is app-*");
    assert_eq!(
        loaded, 0,
        "all bundled core plugins use the app-* prefix and must be excluded"
    );

    let plugins = registry.list_plugins();
    assert!(
        plugins.is_empty(),
        "app-* wildcard must exclude all bundled core app-* plugins"
    );
    for excluded_id in [
        "app-docs",
        "app-gallery",
        "app-graph",
        "app-infobox",
        "app-log",
        "app-media",
        "app-pdf",
        "app-screenshot",
        "app-sync",
        "app-table",
    ] {
        assert!(
            registry.is_known_core_plugin(excluded_id),
            "excluded bundled core plugin {excluded_id} must remain tracked as known core"
        );
    }
    assert!(matches!(
        registry.read_plugin_asset("app-docs", "ui/app-docs.js", 4 * 1024 * 1024),
        Err(PluginError::PluginNotFound)
    ));
    assert!(matches!(
        registry.read_plugin_asset("app-log", "ui/app-log.js", 4 * 1024 * 1024),
        Err(PluginError::PluginNotFound)
    ));
    assert!(matches!(
        registry.read_plugin_asset("app-pdf", "ui/app-pdf.js", 4 * 1024 * 1024),
        Err(PluginError::PluginNotFound)
    ));

    // In contrast, @required excludes only required Core plugins while keeping optional Core
    // app-* plugins (app-gallery, app-graph, app-infobox, app-media, app-pdf, app-screenshot, app-table) active.
    let mut optional_only_registry = PluginRegistry::new(PluginTrustPolicy::new());
    let optional_loaded = optional_only_registry
        .load_core_plugins_dir_excluding(&core_plugins_dir(), &[EXCLUDE_REQUIRED_CORE_PLUGINS])
        .expect("excluding @required must keep optional core app-* plugins active");
    assert_eq!(optional_loaded, 7);
    for optional_id in [
        "app-gallery",
        "app-graph",
        "app-infobox",
        "app-media",
        "app-pdf",
        "app-screenshot",
        "app-table",
    ] {
        assert!(
            optional_only_registry.is_plugin_active(optional_id),
            "optional core plugin {optional_id} must stay active under @required"
        );
    }
    for required_id in ["app-docs", "app-log", "app-sync"] {
        assert!(
            !optional_only_registry.contains_plugin(required_id),
            "required core plugin {required_id} must be excluded under @required"
        );
    }

    let temp_root = unique_temp_dir("wildcard-exclude-future");
    let future_app_dir = temp_root.join("app-future");
    let utility_dir = temp_root.join("tool-helper");
    fs::create_dir_all(&future_app_dir).expect("create future app dir");
    fs::create_dir_all(&utility_dir).expect("create utility dir");
    fs::write(
        future_app_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 9fUtUrE001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-future\n    name \"Future app\"\n    version 0.1.0\n    origin core\n}\n",
    )
    .expect("write future app manifest");
    fs::write(
        utility_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 9tOoLhElP1 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id tool-helper\n    name \"Tool helper\"\n    version 0.1.0\n    origin core\n}\n",
    )
    .expect("write tool manifest");

    let mut synthetic_registry = PluginRegistry::new(PluginTrustPolicy::new());
    let synthetic_count = synthetic_registry
        .load_core_plugins_dir_excluding(&temp_root, &["app-*"])
        .expect("prefix exclusion on synthetic dir");
    assert_eq!(synthetic_count, 1);
    assert!(synthetic_registry
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "tool-helper"));
    assert!(!synthetic_registry
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-future"));

    // Empty wildcard "*" must not accidentally exclude all plugins.
    let mut empty_prefix_registry = PluginRegistry::new(PluginTrustPolicy::new());
    let all_count = empty_prefix_registry
        .load_core_plugins_dir_excluding(&temp_root, &["*"])
        .expect("bare wildcard must not match empty prefix");
    assert_eq!(all_count, 2);

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn settings_ui_slot_region_parses_for_core_and_external_plugins() {
    use stratomicon_plugin::UiRegion;

    let external_manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 1sEtTiNgS1 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id custom-settings
    name "Custom settings"
    version 0.1.0
    origin external
    permissions settings:read settings:write

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/settings.js"
    }

    ui_slot slot-options 2026-12-06T00:00:00Z {
        id options
        region settings
        title "Custom options"
        order 20
    }
}
"#,
    )
    .expect("external manifest declaring settings ui_slot must parse");
    assert_eq!(external_manifest.ui_slots.len(), 1);
    assert_eq!(external_manifest.ui_slots[0].region, UiRegion::Settings);
    assert_eq!(external_manifest.ui_slots[0].region.as_str(), "settings");
    assert!(!external_manifest.uses_core_only_features());

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(external_manifest, PluginOrigin::External, None, None)
        .expect("external plugin declaring settings ui_slot must register");
}

#[test]
fn ui_plugin_manifest_parses_without_explicit_ui_slots_or_tag_name() {
    let implicit_ui_manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 2iMpLiCiT1 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id implicit-tool
    name "Implicit tool"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/implicit-tool.js"
    }
}
"#,
    )
    .expect("UI plugin without file_handler must not require explicit ui_slot blocks or tag_name");
    assert!(implicit_ui_manifest.ui.is_some());
    assert_eq!(implicit_ui_manifest.ui_slots, Vec::new());

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(implicit_ui_manifest, PluginOrigin::External, None, None)
        .expect("UI plugin without explicit ui_slot declarations must register");

    let file_handler_missing_tag = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 3bAdHaNdL1 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id bad-handler
    name "Bad handler"
    version 0.1.0
    origin external

    file_handler fh-xyz 2026-12-06T00:00:00Z {
        extensions ".xyz"
    }

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/handler.js"
    }
}
"#,
    );
    assert!(
        matches!(
            file_handler_missing_tag,
            Err(PluginError::ManifestMissingField { field: "tag_name" })
        ),
        "file-handler-only Web Component plugin without ui_slots must still require ui.tag_name"
    );
}

#[test]
fn core_plugin_declares_bottom_placement_single_window_and_log_permissions() {
    use stratomicon_plugin::{PluginPermission, SlotPlacement, UiRegion, WindowMode};

    let core_log_manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 4aPpLoG001 2026-12-24T00:00:00Z {
    plugin_spec 0.5.0
    id app-log
    name "Diagnostic logs"
    version 0.1.0
    origin core
    permissions settings:read log:read log:manage

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/app-log.js"
        styles "ui/app-log.css"
    }

    ui_slot slot-viewer 2026-12-24T00:00:00Z {
        id log-viewer
        region window
        title "Diagnostic logs"
        icon logs
        window_mode single
        placement bottom
        order 90
    }
}
"#,
    )
    .expect("core manifest with bottom placement and log permissions must parse");
    assert!(core_log_manifest.has_permission(PluginPermission::LogRead));
    assert!(core_log_manifest.has_permission(PluginPermission::LogManage));
    assert!(core_log_manifest.ui_slots.iter().any(|slot| {
        slot.region == UiRegion::Window
            && slot.id == "log-viewer"
            && slot.window_mode == Some(WindowMode::Single)
            && slot.placement == Some(SlotPlacement::Bottom)
    }));

    let mut core_registry = PluginRegistry::new(PluginTrustPolicy::new());
    core_registry
        .register_plugin(core_log_manifest, PluginOrigin::Core, None, None)
        .expect("core plugin with bottom placement and log permissions must register");
}

#[test]
fn external_plugins_cannot_declare_bottom_placement_or_log_permissions() {
    let cases = [
        (
            "placement bottom",
            r#"NOM 1.0.0

plugin 5sNeAkYb01 2026-12-24T00:00:00Z {
    plugin_spec 0.5.0
    id sneaky-bottom
    name "Sneaky bottom"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/main.js"
    }

    ui_slot slot-bottom 2026-12-24T00:00:00Z {
        id bottom-btn
        region window
        title "Sneaky"
        placement bottom
    }
}
"#,
        ),
        (
            "log:read",
            r#"NOM 1.0.0

plugin 5sNeAkYr01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id sneaky-log-reader
    name "Sneaky reader"
    version 0.1.0
    origin external
    permissions log:read
}
"#,
        ),
        (
            "log:manage",
            r#"NOM 1.0.0

plugin 5sNeAkYm01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id sneaky-log-manager
    name "Sneaky manager"
    version 0.1.0
    origin external
    permissions log:manage
}
"#,
        ),
    ];

    for (label, manifest_source) in cases {
        assert!(
            matches!(
                parse_plugin_manifest(manifest_source),
                Err(PluginError::OriginMismatch)
            ),
            "external plugin declaring {label} must be rejected"
        );
    }
}

fn wasm_mode_manifest(id: &str, origin: &str, required: bool, mode_line: &str) -> String {
    let required_line = if required { "    required true\n" } else { "" };
    format!(
        "NOM 1.0.0\n\nplugin 6wAsMmOdE1 2026-12-06T00:00:00Z {{\n    plugin_spec 0.5.0\n    id {id}\n    name \"WASM mode test\"\n    version 0.1.0\n    origin {origin}\n{required_line}    permissions wasm:execute\n\n    wasm wasm-main 2026-12-06T00:00:00Z {{\n        path \"mod.wasm\"\n{mode_line}    }}\n}}\n"
    )
}

#[test]
fn wasm_block_requires_explicit_mode_and_forbids_required_core_with_required_wasm() {
    let missing_mode = parse_plugin_manifest(&wasm_mode_manifest(
        "no-mode",
        "external",
        false,
        "        commands run\n",
    ));
    assert!(matches!(
        missing_mode,
        Err(PluginError::ManifestMissingField { field: "wasm.mode" })
    ));

    let invalid_mode = parse_plugin_manifest(&wasm_mode_manifest(
        "bad-mode",
        "external",
        false,
        "        mode maybe\n",
    ));
    assert!(matches!(
        invalid_mode,
        Err(PluginError::ManifestInvalidValue { .. })
    ));

    let required_core_required_wasm = parse_plugin_manifest(&wasm_mode_manifest(
        "bad-core",
        "core",
        true,
        "        mode required\n",
    ));
    assert!(matches!(
        required_core_required_wasm,
        Err(PluginError::ManifestInvalidValue { .. })
    ));

    let optional_manifest = parse_plugin_manifest(&wasm_mode_manifest(
        "opt-wasm",
        "external",
        false,
        "        mode optional\n",
    ))
    .expect("optional wasm manifest must parse");
    assert_eq!(optional_manifest.wasm_mode(), WasmMode::Optional);
    assert_eq!(
        optional_manifest.wasm.as_ref().map(|spec| spec.mode),
        Some(WasmDependencyMode::Optional)
    );

    let required_manifest = parse_plugin_manifest(&wasm_mode_manifest(
        "req-wasm",
        "external",
        false,
        "        mode required\n",
    ))
    .expect("required wasm manifest must parse");
    assert_eq!(required_manifest.wasm_mode(), WasmMode::Required);
    assert_eq!(
        required_manifest.wasm.as_ref().map(|spec| spec.mode),
        Some(WasmDependencyMode::Required)
    );
}

#[test]
fn disabling_core_pdf_plugin_unloads_runtime_access_while_required_plugins_stay_locked_active() {
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .load_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");

    // Required core plugins (app-docs, app-log, app-sync) cannot be disabled.
    for required_id in ["app-docs", "app-log", "app-sync"] {
        assert!(
            matches!(
                registry.set_plugin_enabled(required_id, false),
                Err(PluginError::RequiredPluginCannotBeDisabled)
            ),
            "{required_id} must reject disablement"
        );
        assert!(registry.is_plugin_active(required_id));
    }

    // Core PDF plugin is non-required and disables cleanly across every runtime surface.
    let disabled_pdf = registry
        .set_plugin_enabled("app-pdf", false)
        .expect("disabling core app-pdf plugin must succeed");
    assert!(!disabled_pdf.enabled);
    assert!(!disabled_pdf.active);
    assert_eq!(disabled_pdf.status, PluginStatus::Disabled);
    assert!(!disabled_pdf.wasm_enabled);
    assert!(!registry.is_plugin_active("app-pdf"));
    assert!(registry
        .resolve_file_handler("manual.pdf", Some("application/pdf"))
        .is_none());
    assert!(matches!(
        FileClassifier::classify(
            &registry,
            "manual.pdf",
            Some("application/pdf"),
            b"%PDF-1.7",
            8
        ),
        FileDispatchResult::BinaryUnsupported { .. }
    ));
    assert!(registry.sync_rules_for("manual.pdf").plugin_id.is_none());
    assert!(matches!(
        registry.read_plugin_asset("app-pdf", "ui/app-pdf.js", 4 * 1024 * 1024),
        Err(PluginError::PluginDisabled)
    ));
    assert!(matches!(
        registry.invoke_command("app-pdf", "inspect_pdf", &json!({})),
        Err(PluginError::PluginDisabled)
    ));
    assert!(matches!(
        registry.require_permission("app-pdf", PluginPermission::SettingsRead),
        Err(PluginError::PluginDisabled)
    ));
    assert!(!registry.has_permission("app-pdf", PluginPermission::SettingsRead));

    // Re-enabling core app-pdf restores file dispatch, assets, and permissions.
    let enabled_pdf = registry
        .set_plugin_enabled("app-pdf", true)
        .expect("re-enabling core app-pdf must succeed");
    assert!(enabled_pdf.enabled);
    assert!(enabled_pdf.active);
    assert_eq!(enabled_pdf.status, PluginStatus::Active);
    assert!(registry
        .resolve_file_handler("manual.pdf", Some("application/pdf"))
        .is_some());
    assert!(registry
        .read_plugin_asset("app-pdf", "ui/app-pdf.js", 4 * 1024 * 1024)
        .is_ok());
}

#[test]
fn external_policy_and_required_wasm_auto_disable_enforce_clean_activation_boundaries() {
    let required_wasm_core = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 7wAsMcOrE1 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id wasm-core-tool
    name "WASM core tool"
    version 0.1.0
    origin core
    permissions file:read wasm:execute

    file_handler fh-wtool 2026-12-06T00:00:00Z {
        extensions ".wtool"
        priority 100
        mode view
    }

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "tool.wasm"
        mode required
        commands reconcile
    }
}
"#,
    )
    .expect("required wasm core manifest must parse");

    let external_script = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 7eXtScRp01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id ext-script
    name "External script"
    version 0.1.0
    origin external
    permissions file:read

    file_handler fh-extx 2026-12-06T00:00:00Z {
        extensions ".extx"
        priority 100
        mode view
    }
}
"#,
    )
    .expect("external manifest must parse");

    let mut registry =
        PluginRegistry::with_engine(PluginTrustPolicy::new(), Arc::new(MockSyncWasmEngine));
    registry
        .register_plugin(
            required_wasm_core,
            PluginOrigin::Core,
            None,
            Some(vec![0x00, 0x61, 0x73, 0x6D]),
        )
        .expect("core wasm tool must register");
    registry
        .register_plugin(external_script, PluginOrigin::External, None, None)
        .expect("external script must register");

    // External plugins default to blocked until allow_external_plugins is enabled.
    assert!(!registry.policy().allow_external_plugins());
    assert!(!registry.is_plugin_active("ext-script"));
    assert!(registry.resolve_file_handler("doc.extx", None).is_none());
    let ext_initial = registry
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "ext-script")
        .expect("ext-script listed");
    assert_eq!(ext_initial.status, PluginStatus::DisabledByExternalPolicy);
    assert!(!ext_initial.active);

    // Enabling external plugins activates ext-script.
    registry.set_allow_external_plugins(true);
    assert!(registry.is_plugin_active("ext-script"));
    assert!(registry.resolve_file_handler("doc.extx", None).is_some());

    // Required-WASM plugin starts active when global WASM is enabled.
    assert!(registry.is_plugin_active("wasm-core-tool"));
    assert!(registry.resolve_file_handler("doc.wtool", None).is_some());

    // Turning global WASM off automatically disables the required-WASM plugin.
    registry.set_global_wasm_enabled(false);
    assert!(!registry.is_plugin_active("wasm-core-tool"));
    assert!(registry.resolve_file_handler("doc.wtool", None).is_none());
    assert!(matches!(
        registry.invoke_command("wasm-core-tool", "reconcile", &json!({})),
        Err(PluginError::PluginDisabled)
    ));
    let auto_disabled = registry
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "wasm-core-tool")
        .expect("wasm-core-tool listed");
    assert_eq!(auto_disabled.status, PluginStatus::DisabledByWasm);
    assert!(
        auto_disabled.enabled,
        "user preference must remain preserved"
    );
    assert!(!auto_disabled.active);

    // Turning global WASM back on restores the required-WASM plugin automatically.
    registry.set_global_wasm_enabled(true);
    assert!(registry.is_plugin_active("wasm-core-tool"));
    assert!(registry.resolve_file_handler("doc.wtool", None).is_some());
}

#[test]
fn known_extension_tables_and_normalization_enforce_bounds_and_sorting() {
    assert_ne!(KNOWN_HANDLED_EXTENSIONS, [] as [&str; 0]);
    assert!(!KNOWN_HANDLED_EXTENSIONS.contains(&".nom"));
    for window in KNOWN_HANDLED_EXTENSIONS.windows(2) {
        assert!(
            window[0] < window[1],
            "KNOWN_HANDLED_EXTENSIONS must be strictly sorted ASCII: `{}` vs `{}`",
            window[0],
            window[1]
        );
    }

    for image_binary in [
        ".avif", ".bmp", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".webp", ".wmv",
    ] {
        assert!(
            is_known_binary_extension(image_binary),
            "{image_binary} must be classified as known binary"
        );
        assert!(
            KNOWN_HANDLED_EXTENSIONS.contains(&image_binary),
            "{image_binary} must appear in KNOWN_HANDLED_EXTENSIONS"
        );
    }

    for office_binary in [
        ".doc", ".docx", ".epub", ".ods", ".odt", ".ppt", ".pptx", ".xls", ".xlsx",
    ] {
        assert!(
            is_known_binary_extension(office_binary),
            "{office_binary} must be classified as known binary"
        );
        assert!(
            KNOWN_HANDLED_EXTENSIONS.contains(&office_binary),
            "{office_binary} must appear in KNOWN_HANDLED_EXTENSIONS"
        );
    }

    for known_text in [
        ".csv", ".json", ".md", ".rtf", ".svg", ".txt", ".xml", ".yaml", ".yml",
    ] {
        assert!(
            !is_known_binary_extension(known_text),
            "{known_text} must not be classified as binary"
        );
        assert!(
            KNOWN_HANDLED_EXTENSIONS.contains(&known_text),
            "{known_text} must appear in KNOWN_HANDLED_EXTENSIONS"
        );
    }

    assert_eq!(normalize_handled_extension(".PDF"), Some(".pdf".to_owned()));
    assert_eq!(normalize_handled_extension("pdf"), Some(".pdf".to_owned()));
    assert_eq!(
        normalize_handled_extension(" .DocX "),
        Some(".docx".to_owned())
    );
    assert_eq!(normalize_handled_extension(".C++"), Some(".c++".to_owned()));
    assert_eq!(
        normalize_handled_extension("._tmp"),
        Some("._tmp".to_owned())
    );
    assert_eq!(
        normalize_handled_extension(".-bak"),
        Some(".-bak".to_owned())
    );
    assert_eq!(extension_to_config_key(".PDF"), Some("pdf".to_owned()));
    assert_eq!(extension_to_config_key("tar_gz"), Some("tar_gz".to_owned()));

    for rejected in [
        "",
        "   ",
        ".",
        ".nom",
        "nom",
        ".NOM",
        "..pdf",
        "a/b",
        "a\\b",
        "tar.gz",
        "bad\0ext",
        &format!(".{}", "a".repeat(65)),
    ] {
        assert_eq!(
            normalize_handled_extension(rejected),
            None,
            "normalize_handled_extension must reject `{rejected}`"
        );
        assert_eq!(
            extension_to_config_key(rejected),
            None,
            "extension_to_config_key must reject `{rejected}`"
        );
    }

    for rejected_config_key in [".c++", "c++", "-bad", "_bad", ".-bak", "._tmp"] {
        assert_eq!(
            extension_to_config_key(rejected_config_key),
            None,
            "extension_to_config_key must reject `{rejected_config_key}`"
        );
    }
}

#[test]
fn registry_matches_active_handlers_and_resolves_explicit_plugin_overrides() {
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .load_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");

    let external_alt_pdf = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 8aLtPdF001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id alt-pdf
    name "Alt PDF Viewer"
    version 0.1.0
    origin external
    permissions file:read

    file_handler fh-pdf 2026-12-06T00:00:00Z {
        extensions ".pdf" ".ttask"
        priority 50
        mode view
    }

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/alt-pdf.js"
        tag_name stratomicon-alt-pdf
    }
}
"#,
    )
    .expect("alt-pdf manifest must parse");
    registry
        .register_plugin(external_alt_pdf, PluginOrigin::External, None, None)
        .expect("alt-pdf must register");

    assert!(is_known_handled_extension(&registry, ".pdf"));
    assert!(is_known_handled_extension(&registry, ".docx"));
    assert!(!is_known_handled_extension(&registry, ".ttask"));
    assert!(!is_known_handled_extension(&registry, ".nom"));
    assert!(!is_known_handled_extension(&registry, ".unknownext"));

    let initial_pdf_handlers = registry.matching_file_handlers_for_extension(".pdf");
    assert_eq!(initial_pdf_handlers.len(), 1);
    assert_eq!(initial_pdf_handlers[0].plugin_id, "app-pdf");

    registry.set_allow_external_plugins(true);
    assert!(is_known_handled_extension(&registry, ".ttask"));
    let active_extensions = registry.active_file_handler_extensions();
    assert!(active_extensions.contains(&".pdf".to_owned()));
    assert!(active_extensions.contains(&".ttask".to_owned()));

    let pdf_handlers = registry.matching_file_handlers_for_extension("PDF");
    assert_eq!(
        pdf_handlers
            .iter()
            .map(|candidate| candidate.plugin_id.as_str())
            .collect::<Vec<_>>(),
        vec!["app-pdf", "alt-pdf"]
    );

    let explicit_alt = registry
        .resolve_file_handler_for_plugin("alt-pdf", "docs/manual.pdf", Some("application/pdf"))
        .expect("explicit active handler must resolve");
    assert_eq!(explicit_alt.plugin_id, "alt-pdf");
    assert_eq!(explicit_alt.origin, PluginOrigin::External);

    assert!(registry
        .resolve_file_handler_for_plugin("alt-pdf", "notes/home.nom", None)
        .is_none());
    assert!(registry
        .resolve_file_handler_for_plugin("alt-pdf", "notes/info.txt", None)
        .is_none());
    registry
        .set_plugin_enabled("alt-pdf", false)
        .expect("disabling alt-pdf must succeed");
    assert!(registry
        .resolve_file_handler_for_plugin("alt-pdf", "docs/manual.pdf", Some("application/pdf"))
        .is_none());

    assert!(matches!(
        FileClassifier::classify_without_plugins(
            "docs/manual.pdf",
            Some("application/pdf"),
            b"%PDF-1.7",
            8
        ),
        FileDispatchResult::BinaryUnsupported { size_bytes: 8, .. }
    ));
    assert_eq!(
        FileClassifier::classify_without_plugins("docs/readme.txt", None, b"hello", 5),
        FileDispatchResult::RawText { size_bytes: 5 }
    );
    assert_eq!(
        FileClassifier::classify_without_plugins("notes/a.nom", None, b"document \"a\" {}", 15),
        FileDispatchResult::NativeNom
    );
}

#[test]
fn sync_rules_require_sync_rules_permission() {
    let unpermitted_sync = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9sIlEnTs01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id silent-sync
    name "Silent sync"
    version 0.1.0
    origin external
    permissions file:read

    file_handler fh-custom 2026-12-06T00:00:00Z {
        extensions ".custom"
        priority 100
        mode view
    }

    sync sync-main 2026-12-06T00:00:00Z {
        strategy ignore
        on_conflict keep_both
        watch_external_changes reload
        memory_authority disk_first
    }
}
"#,
    )
    .expect("unpermitted sync manifest must parse");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(unpermitted_sync, PluginOrigin::External, None, None)
        .expect("unpermitted sync plugin must register");
    registry.set_allow_external_plugins(true);

    let fallback_rules = registry.sync_rules_for("docs/item.custom");
    assert_eq!(fallback_rules.plugin_id, None);
    assert_eq!(
        fallback_rules.rules,
        stratomicon_plugin::SyncRuleSpec::default_binary()
    );
}

#[test]
fn external_wasm_approval_rejects_core_plugins_and_tracks_explicit_approval() {
    let core_pdf = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 1cOrEpDf01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id core-pdf
    name "Core PDF"
    version 0.1.0
    origin core
    permissions file:read wasm:execute

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "pdf.wasm"
        mode optional
        commands inspect_pdf
    }
}
"#,
    )
    .expect("core pdf manifest must parse");

    let external_wasm = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 1eXtWaSm02 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id ext-wasm
    name "External WASM"
    version 0.1.0
    origin external
    permissions wasm:execute

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "ext.wasm"
        mode optional
        commands ping
    }
}
"#,
    )
    .expect("external wasm manifest must parse");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(
            core_pdf,
            PluginOrigin::Core,
            None,
            Some(vec![0x00, 0x61, 0x73, 0x6D]),
        )
        .expect("core plugin must register");
    registry
        .register_plugin(
            external_wasm,
            PluginOrigin::External,
            None,
            Some(vec![0x00, 0x61, 0x73, 0x6D]),
        )
        .expect("external wasm plugin must register");

    assert!(registry.contains_plugin("core-pdf"));
    assert!(!registry.contains_plugin("missing"));
    assert!(registry.has_origin(PluginOrigin::Core));
    assert!(registry.has_origin(PluginOrigin::External));

    assert!(matches!(
        registry.set_external_wasm_approval("core-pdf", false),
        Err(PluginError::OriginMismatch)
    ));
    assert!(matches!(
        registry.set_external_wasm_approval("core-pdf", true),
        Err(PluginError::OriginMismatch)
    ));

    let locked_ext = registry
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "ext-wasm")
        .expect("ext-wasm descriptor");
    assert!(!locked_ext.wasm_approved);

    registry.set_allow_external_plugins(true);

    let approved = registry
        .set_external_wasm_approval("ext-wasm", true)
        .expect("approving external wasm must succeed");
    assert!(approved.wasm_approved);
    assert!(approved.wasm_enabled);

    let revoked = registry
        .set_external_wasm_approval("ext-wasm", false)
        .expect("revoking external wasm must succeed");
    assert!(!revoked.wasm_approved);
    assert!(!revoked.wasm_enabled);
}

#[test]
fn config_section_storage_bucket_and_active_rulesets_respect_activation_lifecycle() {
    use stratomicon_plugin::SettingsSectionBucket;

    let manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 2bOaRdVw01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id board-view
    name "Board view"
    version 0.1.0
    origin external
    permissions settings:read settings:write

    ruleset_file rs-board 2026-12-06T00:00:00Z {
        path "rulesets/board.nom"
    }

    config_section cfg-ui 2026-12-06T00:00:00Z {
        section ui
        storage_bucket device
        description "Device-local UI preferences."
    }

    config_section cfg-cache 2026-12-06T00:00:00Z {
        section cache
        storage_bucket vault_local
    }

    config_section cfg-shared 2026-12-06T00:00:00Z {
        section shared
        storage_bucket vault_shared
    }

    config_section cfg-default 2026-12-06T00:00:00Z {
        section default-sec
    }
}
"#,
    )
    .expect("manifest with ruleset_file and config_section must parse");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(manifest, PluginOrigin::External, None, None)
        .expect("board-view must register");
    registry
        .register_inline_ruleset(
            "board-view",
            "rulesets/board.nom",
            "NOM 1.0.0\n\nruleset 2bOaRdRs01 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    version 0.1.0\n    namespace board-view\n}\n"
                .to_owned(),
        )
        .expect("inline ruleset registration must succeed");

    let listed = registry.list_plugins();
    let board = listed
        .iter()
        .find(|entry| entry.id == "board-view")
        .expect("board-view descriptor");
    assert_eq!(board.config_sections.len(), 4);
    assert_eq!(
        board.config_sections[0].storage_bucket,
        SettingsSectionBucket::Device
    );
    assert_eq!(
        board.config_sections[1].storage_bucket,
        SettingsSectionBucket::VaultLocal
    );
    assert_eq!(
        board.config_sections[2].storage_bucket,
        SettingsSectionBucket::VaultShared
    );
    assert_eq!(
        board.config_sections[3].storage_bucket,
        SettingsSectionBucket::Device
    );
    assert_eq!(
        registry.plugin_global_domains("board-view"),
        (Vec::new(), Vec::new())
    );

    // External plugin starts inactive while allow_external_plugins is false.
    assert_eq!(
        registry
            .read_active_plugin_rulesets()
            .expect("inactive external rulesets skipped"),
        Vec::new()
    );

    // Activating external plugins publishes the ruleset.
    registry.set_allow_external_plugins(true);
    let active = registry
        .read_active_plugin_rulesets()
        .expect("active external rulesets returned");
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].plugin_id, "board-view");
    assert_eq!(active[0].path, "rulesets/board.nom");

    // Disabling the plugin immediately removes its rulesets from active compilation.
    registry
        .set_plugin_enabled("board-view", false)
        .expect("disable board-view");
    assert_eq!(
        registry
            .read_active_plugin_rulesets()
            .expect("disabled plugin rulesets excluded"),
        Vec::new()
    );
}

fn assert_app_docs_default_handlers(registry: &PluginRegistry) {
    assert_eq!(
        registry.resolve_entity_handler("document").map(|handler| (
            handler.plugin_id,
            handler.tag_name,
            handler.ui_entry
        )),
        Some((
            "app-docs".to_owned(),
            "stratomicon-document-view".to_owned(),
            "ui/app-docs.js".to_owned(),
        ))
    );
    assert_eq!(
        registry
            .resolve_block_handler("document", "text")
            .map(|handler| (handler.plugin_id, handler.tag_name, handler.explicit_match)),
        Some((
            "app-docs".to_owned(),
            "stratomicon-text-block".to_owned(),
            true,
        ))
    );
    assert_eq!(
        registry
            .resolve_block_handler("template", "callout")
            .map(|handler| handler.tag_name),
        Some("stratomicon-callout-block".to_owned())
    );
    assert_eq!(
        registry
            .resolve_block_handler("document", "code")
            .map(|handler| (handler.plugin_id, handler.tag_name, handler.explicit_match)),
        Some((
            "app-docs".to_owned(),
            "stratomicon-code-block".to_owned(),
            true,
        ))
    );
    assert_eq!(
        registry
            .resolve_block_handler("template", "code")
            .map(|handler| handler.tag_name),
        Some("stratomicon-code-block".to_owned())
    );
    assert_eq!(
        registry
            .resolve_block_handler("document", "list")
            .map(|handler| (handler.plugin_id, handler.tag_name, handler.explicit_match)),
        Some((
            "app-docs".to_owned(),
            "stratomicon-list-block".to_owned(),
            true,
        ))
    );
    assert_eq!(
        registry
            .resolve_block_handler("template", "list")
            .map(|handler| handler.tag_name),
        Some("stratomicon-list-block".to_owned())
    );
    assert_eq!(
        registry.resolve_block_handler("document", "checklist"),
        None
    );
    assert_eq!(
        registry.resolve_block_handler("template", "checklist"),
        None
    );
    assert_eq!(
        registry
            .resolve_block_handler("document", "divider")
            .map(|handler| (handler.plugin_id, handler.tag_name, handler.explicit_match)),
        Some((
            "app-docs".to_owned(),
            "stratomicon-divider-block".to_owned(),
            true,
        ))
    );
    assert_eq!(
        registry
            .resolve_block_handler("template", "divider")
            .map(|handler| handler.tag_name),
        Some("stratomicon-divider-block".to_owned())
    );
}

#[test]
fn strat_plugin_0_4_0_resolves_entity_and_block_handlers_and_core_seeds_deterministically() {
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .load_core_plugins_dir(&core_plugins_dir())
        .expect("bundled core plugins must load under plugin_spec 0.5.0");

    assert_app_docs_default_handlers(&registry);

    let core_seeds = registry
        .read_active_core_vault_seeds()
        .expect("app-base core vault seeds must load");
    assert_eq!(core_seeds.len(), 6, "app-base ships 6 starter seeds");
    assert!(core_seeds
        .iter()
        .any(|seed| seed.target == "Welcome to Stratomicon.nom"));
    assert!(core_seeds
        .iter()
        .any(|seed| seed.target == "templates/Task.nom"));

    // Verify deterministic precedence: explicit applies_to > wildcard *, higher priority, Core > External.
    let ext_wild = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9eXtWlD001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id acme
    name "Acme"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/acme.js"
    }

    block_handler bh-card 2026-12-06T00:00:00Z {
        directive acme::card
        applies_to *
        tag_name acme-card-generic
        priority 200
    }
}
"#,
    )
    .expect("wildcard external manifest must parse");

    let core_override = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9cOrOvR002 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id core-override
    name "Core override"
    version 0.1.0
    origin core
    required true

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/override.js"
    }

    block_handler bh-card-doc 2026-12-06T00:00:00Z {
        directive acme::card
        applies_to document
        tag_name core-card-doc
        priority 50
    }
}
"#,
    )
    .expect("explicit core override manifest must parse");

    registry
        .register_plugin(ext_wild, PluginOrigin::External, None, None)
        .expect("register external");
    registry
        .register_plugin(core_override, PluginOrigin::Core, None, None)
        .expect("register core override");

    // External inactive before allow_external_plugins -> wildcard on template is None.
    assert!(registry
        .resolve_block_handler("template", "acme::card")
        .is_none());

    registry.set_allow_external_plugins(true);
    let resolved_template = registry
        .resolve_block_handler("template", "acme::card")
        .expect("wildcard handler must match template");
    assert_eq!(resolved_template.tag_name, "acme-card-generic");
    assert!(!resolved_template.explicit_match);

    let resolved_document = registry
        .resolve_block_handler("document", "acme::card")
        .expect("explicit applies_to must outrank higher-priority wildcard");
    assert_eq!(resolved_document.tag_name, "core-card-doc");
    assert!(resolved_document.explicit_match);
}

#[test]
fn utf8_multibyte_paths_never_panic_during_extension_and_seed_checks() {
    for non_nom in [
        "café.md",
        "Prüfung.md",
        "café.txt",
        "日本語.md",
        "café.nomp",
    ] {
        assert!(
            !has_nom_extension(non_nom),
            "expected has_nom_extension false for `{non_nom}`"
        );
        assert!(
            matches!(
                validate_vault_seed_target_path(non_nom),
                Err(PluginError::InvalidRelativePath)
            ),
            "expected non-.nom seed path rejection for `{non_nom}`"
        );
    }

    assert!(has_nom_extension("café.nom"));
    assert!(has_nom_extension("folder/café.NOM"));
    assert_eq!(
        validate_vault_seed_target_path("café.nom").expect("multibyte .nom seed path must succeed"),
        "café.nom"
    );
    assert_eq!(
        validate_vault_seed_target_path("Prüfung.nom")
            .expect("multibyte .nom seed path must succeed"),
        "Prüfung.nom"
    );

    for non_nomp in ["café.md", "Prüfung.md", "café.txt", "日本語.md", "café.nom"] {
        assert!(
            !has_nomp_extension(non_nomp),
            "expected has_nomp_extension false for `{non_nomp}`"
        );
    }
    assert!(has_nomp_extension("café.nomp"));
    assert!(has_nomp_extension("café.NOMP"));
}

#[test]
fn detect_binary_label_sanitizes_and_clamps_untrusted_mime_hints() {
    let dirty_mime = "application/x-custom\r\nX-Injected: 1\x1b[31m\u{202E}\u{009B}";
    let label = detect_binary_label("files/blob.bin", Some(dirty_mime), b"\x00\x01");
    assert!(!label.contains('\r'));
    assert!(!label.contains('\n'));
    assert!(!label.contains('\x1b'));
    assert!(!label.contains('\u{202E}'));
    assert!(!label.contains('\u{009B}'));
    assert!(label.starts_with("application/x-custom"));

    let only_controls = "\0\r\n\x1b\u{202E}";
    let fallback = detect_binary_label("files/doc.pdf", Some(only_controls), b"%PDF-1.7");
    assert_eq!(fallback, "PDF document (application/pdf)");

    let oversized = format!("application/{}", "a".repeat(300));
    let clamped = detect_binary_label("files/blob.bin", Some(&oversized), b"\x00");
    assert!(
        clamped.len() <= 128,
        "clamped MIME label exceeded 128 bytes: {}",
        clamped.len()
    );
}

#[test]
fn detect_binary_label_recognizes_all_modern_image_magic_headers() {
    assert_eq!(
        detect_binary_label("files/anim", None, b"GIF89a\x01\x00\x01\x00"),
        "GIF image (image/gif)"
    );
    assert_eq!(
        detect_binary_label("files/old", None, b"GIF87a\x01\x00\x01\x00"),
        "GIF image (image/gif)"
    );
    assert_eq!(
        detect_binary_label("files/pic", None, b"RIFF\x24\x00\x00\x00WEBPVP8 "),
        "WebP image (image/webp)"
    );
    assert_eq!(
        detect_binary_label(
            "files/raw",
            None,
            b"BM\x36\x00\x00\x00\x00\x00\x00\x00\x36\x00\x00\x00"
        ),
        "BMP image (image/bmp)"
    );
    assert_eq!(
        detect_binary_label("files/fav", None, b"\x00\x00\x01\x00\x01\x00\x10\x10"),
        "ICO icon (image/x-icon)"
    );
    assert_eq!(
        detect_binary_label(
            "files/hero",
            None,
            b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00"
        ),
        "AVIF image (image/avif)"
    );
    assert_eq!(
        detect_binary_label(
            "files/mif1",
            None,
            b"\x00\x00\x00\x1cftypmif1\x00\x00\x00\x00mif1avif"
        ),
        "AVIF image (image/avif)"
    );
}

#[test]
fn manifest_validate_rejects_malformed_and_duplicate_mime_types() {
    let mut manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9mImEvAl01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id mime-check
    name "MIME check"
    version 0.1.0
    origin external

    file_handler fh-pdf 2026-12-06T00:00:00Z {
        mime_types "application/pdf"
    }
}
"#,
    )
    .expect("baseline manifest must parse");

    manifest.file_handlers[0].mime_types = vec!["invalid mime\r\n".to_owned()];
    assert!(
        matches!(
            manifest.validate(),
            Err(PluginError::ManifestInvalidValue { .. })
        ),
        "PluginManifest::validate must reject malformed mime_types"
    );

    manifest.file_handlers[0].mime_types =
        vec!["application/pdf".to_owned(), "Application/PDF".to_owned()];
    assert!(
        matches!(
            manifest.validate(),
            Err(PluginError::ManifestInvalidValue { .. })
        ),
        "PluginManifest::validate must reject duplicate mime_types"
    );
}

#[test]
fn excluded_plugins_skip_ruleset_and_seed_verification_during_discovery() {
    let temp_root = unique_temp_dir("exclude-before-verify");
    let excluded_dir = temp_root.join("app-skipped");
    let included_dir = temp_root.join("tool-kept");
    fs::create_dir_all(&excluded_dir).expect("create excluded dir");
    fs::create_dir_all(&included_dir).expect("create included dir");

    // Excluded plugin declares a missing ruleset file; discovery must skip it before reading rulesets.
    fs::write(
        excluded_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 9sKiPpEd01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id app-skipped
    name "Skipped app"
    version 0.1.0
    origin core

    ruleset_file rs-missing 2026-12-06T00:00:00Z {
        path "rulesets/does-not-exist.nom"
    }
}
"#,
    )
    .expect("write excluded manifest");
    fs::write(
        included_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 9kEpTtOl01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id tool-kept
    name "Kept tool"
    version 0.1.0
    origin core
}
"#,
    )
    .expect("write kept manifest");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let loaded = registry
        .load_core_plugins_dir_excluding(&temp_root, &["app-*"])
        .expect("excluded plugin must skip ruleset file verification");
    assert_eq!(loaded, 1);
    assert!(registry.contains_plugin("tool-kept"));
    assert!(!registry.contains_plugin("app-skipped"));

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn valid_manifest_extensions_with_plus_or_leading_underscore_hyphen_route_without_polluting_config_keys(
) {
    let manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9cPpExT001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id cpp-viewer
    name "C++ viewer"
    version 0.1.0
    origin external
    permissions file:read

    file_handler fh-cpp 2026-12-06T00:00:00Z {
        extensions ".c++" "._tmp" ".-bak"
        priority 100
        mode view
    }

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/cpp-viewer.js"
        tag_name stratomicon-cpp-viewer
    }
}
"#,
    )
    .expect("manifest declaring .c++, ._tmp, and .-bak extensions must parse");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    registry
        .register_plugin(manifest, PluginOrigin::External, None, None)
        .expect("cpp-viewer must register");

    let active_extensions = registry.active_file_handler_extensions();
    for expected in [".c++", "._tmp", ".-bak"] {
        assert!(
            active_extensions.iter().any(|ext| ext == expected),
            "active_file_handler_extensions must include `{expected}`, got {active_extensions:?}"
        );
        assert!(
            registry.has_active_file_handler_for_extension(expected),
            "has_active_file_handler_for_extension must match `{expected}`"
        );
        assert_eq!(
            registry
                .matching_file_handlers_for_extension(expected)
                .len(),
            1,
            "matching_file_handlers_for_extension must return cpp-viewer for `{expected}`"
        );
        assert!(
            is_known_handled_extension(&registry, expected),
            "is_known_handled_extension must return true for active extension `{expected}`"
        );
        assert_eq!(
            extension_to_config_key(expected),
            None,
            "extension_to_config_key must keep rejecting non-identifier config key `{expected}`"
        );
    }
    assert!(registry.has_active_file_handler_for_extension("C++"));
    assert!(is_known_handled_extension(&registry, ".C++"));
}

#[test]
fn approving_system_fs_write_implies_system_fs_read_only_when_declared_in_manifest() {
    let write_only_manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9wRtOnLy01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id write-only-host
    name "Write only host"
    version 0.1.0
    origin external
    permissions system_fs:write
}
"#,
    )
    .expect("write-only manifest must parse");

    let read_write_manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9rDwRt0001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id read-write-host
    name "Read write host"
    version 0.1.0
    origin external
    permissions system_fs:read system_fs:write
}
"#,
    )
    .expect("read-write manifest must parse");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    registry
        .register_plugin(write_only_manifest, PluginOrigin::External, None, None)
        .expect("register write-only");
    registry
        .register_plugin(read_write_manifest, PluginOrigin::External, None, None)
        .expect("register read-write");

    let write_only_desc = registry
        .set_host_permissions_approval("write-only-host", &[PluginPermission::SystemFsWrite])
        .expect("approve write-only");
    assert_eq!(
        write_only_desc.approved_host_permissions,
        vec![PluginPermission::SystemFsWrite]
    );
    assert_eq!(
        registry
            .policy()
            .approved_host_permissions_for("write-only-host"),
        vec![PluginPermission::SystemFsWrite],
        "policy must not synthesize undeclared system_fs:read for write-only plugin"
    );
    assert!(
        !registry
            .policy()
            .is_host_permission_approved("write-only-host", PluginPermission::SystemFsRead),
        "undeclared system_fs:read must remain unapproved in trust policy"
    );

    let read_write_desc = registry
        .set_host_permissions_approval("read-write-host", &[PluginPermission::SystemFsWrite])
        .expect("approve read-write");
    assert_eq!(
        read_write_desc.approved_host_permissions,
        vec![
            PluginPermission::SystemFsRead,
            PluginPermission::SystemFsWrite,
        ],
        "approving system_fs:write must imply system_fs:read when declared"
    );
    assert!(registry
        .policy()
        .is_host_permission_approved("read-write-host", PluginPermission::SystemFsRead));
}

#[test]
fn system_devices_permissions_parse_classify_as_host_privileged_and_couple_manage_with_read() {
    let manage_only_manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 4dEvMnG001 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id device-manage-only
    name "Device manage only"
    version 0.1.0
    origin external
    permissions system_devices:manage
}
"#,
    )
    .expect("parse manage-only device manifest");
    assert!(PluginPermission::SystemDevicesRead.is_host_privileged());
    assert!(PluginPermission::SystemDevicesManage.is_host_privileged());
    assert_eq!(
        manage_only_manifest.host_privileged_permissions(),
        vec![PluginPermission::SystemDevicesManage]
    );

    let full_device_manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 4dEvFul002 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id device-full-host
    name "Device full host"
    version 0.1.0
    origin external
    permissions system_devices:read system_devices:manage
}
"#,
    )
    .expect("parse read+manage device manifest");
    assert_eq!(
        full_device_manifest.host_privileged_permissions(),
        vec![
            PluginPermission::SystemDevicesManage,
            PluginPermission::SystemDevicesRead,
        ]
    );

    // Duplicate system_devices permission tokens must be rejected by the u32 deduplication bitmask.
    assert!(matches!(
        parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 4dEvDup003 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id device-dup
    name "Device dup"
    version 0.1.0
    origin external
    permissions system_devices:read system_devices:read
}
"#,
        ),
        Err(PluginError::ManifestInvalidValue { .. })
    ));

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    registry
        .register_plugin(manage_only_manifest, PluginOrigin::External, None, None)
        .expect("register manage-only");
    registry
        .register_plugin(full_device_manifest, PluginOrigin::External, None, None)
        .expect("register full-device");

    let manage_only_desc = registry
        .set_host_permissions_approval(
            "device-manage-only",
            &[PluginPermission::SystemDevicesManage],
        )
        .expect("approve manage-only");
    assert_eq!(
        manage_only_desc.approved_host_permissions,
        vec![PluginPermission::SystemDevicesManage]
    );
    assert!(
        !registry
            .policy()
            .is_host_permission_approved("device-manage-only", PluginPermission::SystemDevicesRead),
        "undeclared system_devices:read must not be synthesized for manage-only plugin"
    );

    let full_desc = registry
        .set_host_permissions_approval("device-full-host", &[PluginPermission::SystemDevicesManage])
        .expect("approve manage implies read when declared");
    assert_eq!(
        full_desc.approved_host_permissions,
        vec![
            PluginPermission::SystemDevicesManage,
            PluginPermission::SystemDevicesRead,
        ]
    );
    assert!(registry
        .policy()
        .is_host_permission_approved("device-full-host", PluginPermission::SystemDevicesRead));
}

#[test]
fn manifest_validate_rejects_unnormalized_uppercase_extensions_and_mime_types() {
    let mut manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9uPpErEx01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id case-check
    name "Case check"
    version 0.1.0
    origin external

    file_handler fh-pdf 2026-12-06T00:00:00Z {
        extensions ".PDF"
        mime_types "Application/PDF"
    }
}
"#,
    )
    .expect("parser must normalize uppercase extensions and MIME types to lowercase");
    assert_eq!(manifest.file_handlers[0].extensions, vec![".pdf"]);
    assert_eq!(
        manifest.file_handlers[0].mime_types,
        vec!["application/pdf"]
    );
    assert!(
        manifest.validate().is_ok(),
        "normalized lowercase manifest must validate"
    );

    for bad_extension in [".PDF", ".Pdf", ".pDf"] {
        manifest.file_handlers[0].extensions = vec![bad_extension.to_owned()];
        assert!(
            matches!(
                manifest.validate(),
                Err(PluginError::ManifestInvalidValue { .. })
            ),
            "direct validate must reject uppercase extension `{bad_extension}`"
        );
    }
    manifest.file_handlers[0].extensions = vec![".pdf".to_owned(), ".pdf".to_owned()];
    assert!(
        matches!(
            manifest.validate(),
            Err(PluginError::ManifestInvalidValue { .. })
        ),
        "direct validate must reject duplicate lowercase extensions"
    );
    manifest.file_handlers[0].extensions = vec![".pdf".to_owned()];

    for bad_mime in ["Application/PDF", "application/PDF", "TEXT/plain"] {
        manifest.file_handlers[0].mime_types = vec![bad_mime.to_owned()];
        assert!(
            matches!(
                manifest.validate(),
                Err(PluginError::ManifestInvalidValue { .. })
            ),
            "direct validate must reject uppercase MIME type `{bad_mime}`"
        );
    }
    manifest.file_handlers[0].mime_types =
        vec!["application/pdf".to_owned(), "application/pdf".to_owned()];
    assert!(
        matches!(
            manifest.validate(),
            Err(PluginError::ManifestInvalidValue { .. })
        ),
        "direct validate must reject duplicate lowercase MIME types"
    );
    manifest.file_handlers[0].mime_types = vec!["application/pdf".to_owned()];
    assert!(manifest.validate().is_ok());
}

#[test]
fn manifest_preserves_sub_block_depth_precedence_and_bitmask_dedup() {
    use stratomicon_plugin::WindowCapability;

    // Nested sub-block must fail with ManifestMaxDepthExceeded even when an invalid field precedes it.
    let nested_after_bad_field = r#"NOM 1.0.0

plugin 9dEpThPr01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id depth-precedence
    name "Depth precedence"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        unknown_field "bad"
        nested sub-1 {
            key "val"
        }
    }
}
"#;
    assert!(matches!(
        parse_plugin_manifest(nested_after_bad_field),
        Err(PluginError::ManifestMaxDepthExceeded { max_depth: 2 })
    ));

    // Duplicate WindowCapability rejected both at parse time and on direct validate().
    let dup_caps_source = r#"NOM 1.0.0

plugin 9dUpCaPs01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id dup-caps
    name "Dup caps"
    version 0.1.0
    origin external

    ui_slot slot-win 2026-12-06T00:00:00Z {
        id win
        region window
        title "Window"
        capabilities nom_entity_host nom_entity_host
    }
}
"#;
    assert!(matches!(
        parse_plugin_manifest(dup_caps_source),
        Err(PluginError::ManifestInvalidValue { .. })
    ));

    let mut manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9bItMaSk01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id bitmask-check
    name "Bitmask check"
    version 0.1.0
    origin external
    permissions file:read wasm:execute

    ui_slot slot-win 2026-12-06T00:00:00Z {
        id win
        region window
        title "Window"
        entry "ui/win.js"
        capabilities nom_entity_host
    }

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "mod.wasm"
        mode optional
        hooks on_file_read
    }
}
"#,
    )
    .expect("valid manifest must parse");

    manifest.ui_slots[0].capabilities = vec![
        WindowCapability::NomEntityHost,
        WindowCapability::NomEntityHost,
    ];
    assert!(matches!(
        manifest.validate(),
        Err(PluginError::ManifestInvalidValue { .. })
    ));
    manifest.ui_slots[0].capabilities = vec![WindowCapability::NomEntityHost];

    manifest.permissions.push(PluginPermission::FileRead);
    assert!(matches!(
        manifest.validate(),
        Err(PluginError::ManifestInvalidValue { .. })
    ));
    manifest.permissions.pop();

    if let Some(wasm) = manifest.wasm.as_mut() {
        wasm.hooks.push(SyncHookKind::OnFileRead);
    }
    assert!(matches!(
        manifest.validate(),
        Err(PluginError::ManifestInvalidValue { .. })
    ));
    if let Some(wasm) = manifest.wasm.as_mut() {
        wasm.hooks.pop();
    }
    assert!(manifest.validate().is_ok());
}

#[test]
fn plugin_relative_path_rejects_trailing_dots_segment_whitespace_and_windows_reserved_names() {
    for valid_path in [
        "ui/view.js",
        "assets/Welcome to Stratomicon.nom",
        "ui/café.js",
        "docs/Meeting (Q4).pdf",
    ] {
        assert_eq!(
            normalize_plugin_relative_path(valid_path).expect("valid plugin relative path"),
            valid_path
        );
        assert_eq!(
            validate_manifest_runtime_path(valid_path).expect("valid manifest runtime path"),
            valid_path
        );
    }

    for unsafe_path in [
        "wasm./evil.js",
        "wasm /evil.wasm",
        "target./out.bin",
        "tests /fixture.nom",
        "node_modules./pkg/index.js",
        "nested/inner.nomp.",
        "ui/view.js.",
        "a/ /b",
        "a/ ../b",
        "ui/CON.js",
        "ui/NUL .wasm",
        "AUX/view.js",
        "ui/COM\u{00B9}.js",
        "ui/LPT\u{00B2}.css",
        "ui/a*b.js",
        "ui/a?b.js",
        "ui/a<b.js",
        "ui/a>b.js",
        "ui/a|b.js",
        "ui/a\"b.js",
    ] {
        assert!(
            matches!(
                normalize_plugin_relative_path(unsafe_path),
                Err(PluginError::InvalidRelativePath)
            ),
            "normalize_plugin_relative_path must reject `{unsafe_path}`"
        );
        assert!(
            matches!(
                validate_manifest_runtime_path(unsafe_path),
                Err(PluginError::InvalidRelativePath)
            ),
            "validate_manifest_runtime_path must reject `{unsafe_path}`"
        );
    }

    let bypass_manifest = r#"NOM 1.0.0

plugin 1a2b3c4d5e 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id win-bypass
    name "Win bypass"
    version 0.1.0
    origin external
    permissions wasm:execute

    ui ui-main 2026-12-06T00:00:00Z {
        entry "wasm./evil.js"
    }

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "wasm /evil.wasm"
        mode optional
        commands run
    }
}
"#;
    assert!(matches!(
        parse_plugin_manifest(bypass_manifest),
        Err(PluginError::InvalidRelativePath)
    ));
}

#[test]
fn manifest_validates_global_domains_allowlists_permissions_and_limit_of_8() {
    assert_eq!(MAX_MANIFEST_GLOBAL_DOMAINS, 8);

    let valid_core = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 1a2b3c4d5e 2026-12-25T00:00:00Z {
    plugin_spec 0.5.0
    id test-core
    name "Test core"
    version 0.1.0
    origin core
    permissions settings:read settings:write
    global_read_domains app core editor global history logging sync thumbnails
    global_write_domains editor history logging sync
}
"#,
    )
    .expect("all allowlisted Core global read and write domains must parse");
    assert_eq!(
        valid_core.global_read_domains,
        vec![
            "app",
            "core",
            "editor",
            "global",
            "history",
            "logging",
            "sync",
            "thumbnails",
        ]
    );
    assert_eq!(
        valid_core.global_write_domains,
        vec!["editor", "history", "logging", "sync"]
    );

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(valid_core.clone(), PluginOrigin::Core, None, None)
        .expect("register core plugin with global domains");
    assert_eq!(
        registry.plugin_global_domains("test-core"),
        (
            valid_core.global_read_domains.clone(),
            valid_core.global_write_domains.clone(),
        )
    );
    assert_eq!(
        registry.plugin_global_domains("unregistered"),
        (Vec::new(), Vec::new())
    );

    // Non-empty global_read_domains requires settings:read; global_write_domains requires settings:write.
    let missing_read_perm = "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-25T00:00:00Z {\n    plugin_spec 0.5.0\n    id test-core\n    name \"Test core\"\n    version 0.1.0\n    origin core\n    global_read_domains editor\n}\n";
    assert!(matches!(
        parse_plugin_manifest(missing_read_perm),
        Err(PluginError::ManifestInvalidValue { .. })
    ));
    let missing_write_perm = "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-25T00:00:00Z {\n    plugin_spec 0.5.0\n    id test-core\n    name \"Test core\"\n    version 0.1.0\n    origin core\n    permissions settings:read\n    global_write_domains editor\n}\n";
    assert!(matches!(
        parse_plugin_manifest(missing_write_perm),
        Err(PluginError::ManifestInvalidValue { .. })
    ));
    let mut direct_missing_read = valid_core.clone();
    direct_missing_read.permissions = vec![PluginPermission::SettingsWrite];
    assert!(matches!(
        direct_missing_read.validate(),
        Err(PluginError::ManifestInvalidValue { .. })
    ));
    let mut direct_missing_write = valid_core.clone();
    direct_missing_write.permissions = vec![PluginPermission::SettingsRead];
    assert!(matches!(
        direct_missing_write.validate(),
        Err(PluginError::ManifestInvalidValue { .. })
    ));
    let duplicate_read = "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-25T00:00:00Z {\n    plugin_spec 0.5.0\n    id test-core\n    name \"Test core\"\n    version 0.1.0\n    origin core\n    permissions settings:read\n    global_read_domains editor editor\n}\n";
    assert!(matches!(
        parse_plugin_manifest(duplicate_read),
        Err(PluginError::ManifestInvalidValue { .. })
    ));

    // Legacy config_modules directive must be rejected.
    let legacy_config_modules = "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-25T00:00:00Z {\n    plugin_spec 0.5.0\n    id test-core\n    name \"Test core\"\n    version 0.1.0\n    origin core\n    permissions settings:read settings:write\n    config_modules editor\n}\n";
    assert!(matches!(
        parse_plugin_manifest(legacy_config_modules),
        Err(PluginError::ManifestUnexpectedDirective { directive, .. })
            if directive == "config_modules"
    ));

    for forbidden_read in [
        "plugins",
        "server",
        "vaults",
        "file-handling",
        "unknown-module",
    ] {
        let source = format!(
            "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-25T00:00:00Z {{\n    plugin_spec 0.5.0\n    id test-core\n    name \"Test core\"\n    version 0.1.0\n    origin core\n    permissions settings:read\n    global_read_domains {forbidden_read}\n}}\n"
        );
        assert!(
            matches!(
                parse_plugin_manifest(&source),
                Err(PluginError::ManifestInvalidValue { .. })
            ),
            "parse_plugin_manifest must reject non-allowlisted read domain `{forbidden_read}`"
        );

        let mut direct_manifest = valid_core.clone();
        direct_manifest.global_read_domains = vec![forbidden_read.to_owned()];
        assert!(
            matches!(
                direct_manifest.validate(),
                Err(PluginError::ManifestInvalidValue { .. })
            ),
            "PluginManifest::validate must reject non-allowlisted read domain `{forbidden_read}`"
        );
    }

    for forbidden_write in [
        "app",
        "core",
        "global",
        "thumbnails",
        "plugins",
        "server",
        "vaults",
        "file-handling",
        "unknown-module",
    ] {
        let source = format!(
            "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-25T00:00:00Z {{\n    plugin_spec 0.5.0\n    id test-core\n    name \"Test core\"\n    version 0.1.0\n    origin core\n    permissions settings:write\n    global_write_domains {forbidden_write}\n}}\n"
        );
        assert!(
            matches!(
                parse_plugin_manifest(&source),
                Err(PluginError::ManifestInvalidValue { .. })
            ),
            "parse_plugin_manifest must reject non-allowlisted write domain `{forbidden_write}`"
        );

        let mut direct_manifest = valid_core.clone();
        direct_manifest.global_write_domains = vec![forbidden_write.to_owned()];
        assert!(
            matches!(
                direct_manifest.validate(),
                Err(PluginError::ManifestInvalidValue { .. })
            ),
            "PluginManifest::validate must reject non-allowlisted write domain `{forbidden_write}`"
        );
    }

    let nine_read = "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-25T00:00:00Z {\n    plugin_spec 0.5.0\n    id test-core\n    name \"Test core\"\n    version 0.1.0\n    origin core\n    permissions settings:read\n    global_read_domains m1 m2 m3 m4 m5 m6 m7 m8 m9\n}\n";
    assert!(matches!(
        parse_plugin_manifest(nine_read),
        Err(PluginError::ManifestLimitExceeded { limit: 8 })
    ));

    let nine_write = "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-25T00:00:00Z {\n    plugin_spec 0.5.0\n    id test-core\n    name \"Test core\"\n    version 0.1.0\n    origin core\n    permissions settings:write\n    global_write_domains m1 m2 m3 m4 m5 m6 m7 m8 m9\n}\n";
    assert!(matches!(
        parse_plugin_manifest(nine_write),
        Err(PluginError::ManifestLimitExceeded { limit: 8 })
    ));

    let mut direct_nine = valid_core;
    direct_nine.global_read_domains = (0..9).map(|index| format!("m{index}")).collect();
    assert!(matches!(
        direct_nine.validate(),
        Err(PluginError::ManifestLimitExceeded { limit: 8 })
    ));
}

#[test]
fn manifest_validate_enforces_64_item_caps_on_extensions_mime_types_and_wasm_commands() {
    let baseline = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 1a2b3c4d5e 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id cap-check
    name "Cap check"
    version 0.1.0
    origin external

    file_handler fh-1 2026-12-06T00:00:00Z {
        extensions ".pdf"
        mime_types "application/pdf"
    }

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "mod.wasm"
        mode optional
        commands run
    }
}
"#,
    )
    .expect("baseline manifest must parse");

    let mut exact_limits = baseline.clone();
    exact_limits.file_handlers[0].extensions =
        (0..64).map(|index| format!(".ext{index}")).collect();
    exact_limits.file_handlers[0].mime_types = (0..64)
        .map(|index| format!("application/x-type{index}"))
        .collect();
    if let Some(wasm) = exact_limits.wasm.as_mut() {
        wasm.commands = (0..64).map(|index| format!("cmd_{index}")).collect();
        wasm.hooks = vec![
            SyncHookKind::OnFileRead,
            SyncHookKind::OnExternalChange,
            SyncHookKind::OnSyncConflict,
        ];
    }
    assert!(
        exact_limits.validate().is_ok(),
        "exact 64-item caps and 3-hook cap must validate"
    );

    let mut too_many_extensions = baseline.clone();
    too_many_extensions.file_handlers[0].extensions =
        (0..65).map(|index| format!(".ext{index}")).collect();
    assert!(matches!(
        too_many_extensions.validate(),
        Err(PluginError::ManifestLimitExceeded { limit: 64 })
    ));

    let mut too_many_mimes = baseline.clone();
    too_many_mimes.file_handlers[0].mime_types = (0..65)
        .map(|index| format!("application/x-type{index}"))
        .collect();
    assert!(matches!(
        too_many_mimes.validate(),
        Err(PluginError::ManifestLimitExceeded { limit: 64 })
    ));

    let mut too_many_commands = baseline.clone();
    too_many_commands
        .wasm
        .as_mut()
        .expect("wasm present")
        .commands = (0..65).map(|index| format!("cmd_{index}")).collect();
    assert!(matches!(
        too_many_commands.validate(),
        Err(PluginError::ManifestLimitExceeded { limit: 64 })
    ));

    let mut too_many_hooks = baseline;
    too_many_hooks.wasm.as_mut().expect("wasm present").hooks = vec![
        SyncHookKind::OnFileRead,
        SyncHookKind::OnExternalChange,
        SyncHookKind::OnSyncConflict,
        SyncHookKind::OnFileRead,
    ];
    assert!(matches!(
        too_many_hooks.validate(),
        Err(PluginError::ManifestLimitExceeded { limit: 3 })
    ));

    let parsed_too_many_hooks = r#"NOM 1.0.0

plugin 1a2b3c4d5e 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id cap-hooks
    name "Cap hooks"
    version 0.1.0
    origin external

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "mod.wasm"
        mode optional
        hooks on_file_read on_external_change on_sync_conflict on_file_read
    }
}
"#;
    assert!(matches!(
        parse_plugin_manifest(parsed_too_many_hooks),
        Err(PluginError::ManifestLimitExceeded { limit: 3 })
    ));
}

#[test]
fn resolve_file_handler_matches_parameterized_rfc9110_mime_types() {
    let manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9jSoNvIw01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id json-viewer
    name "JSON viewer"
    version 0.1.0
    origin external

    file_handler fh-json 2026-12-06T00:00:00Z {
        mime_types "application/json"
    }

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/viewer.js"
        tag_name json-viewer-panel
    }
}
"#,
    )
    .expect("manifest must parse");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    registry
        .register_plugin(manifest, PluginOrigin::External, None, None)
        .expect("register plugin");

    assert!(registry
        .resolve_file_handler("payload", Some("application/json"))
        .is_some());

    for parameterized in [
        "application/json; charset=utf-8",
        "  Application/JSON ; charset=UTF-8; boundary=abc ",
    ] {
        let resolved = registry.resolve_file_handler("payload", Some(parameterized));
        assert_eq!(
            resolved.as_ref().map(|item| item.plugin_id.as_str()),
            Some("json-viewer"),
            "resolve_file_handler must match `{parameterized}`"
        );
        let explicit =
            registry.resolve_file_handler_for_plugin("json-viewer", "payload", Some(parameterized));
        assert_eq!(
            explicit.as_ref().map(|item| item.plugin_id.as_str()),
            Some("json-viewer"),
            "resolve_file_handler_for_plugin must match `{parameterized}`"
        );
    }

    let dispatched = FileClassifier::classify(
        &registry,
        "payload",
        Some("application/json; charset=utf-8"),
        b"{}",
        2,
    );
    assert!(matches!(
        dispatched,
        FileDispatchResult::PluginHandled { ref plugin_id, .. } if plugin_id == "json-viewer"
    ));

    assert!(registry
        .resolve_file_handler("payload", Some("; charset=utf-8"))
        .is_none());
}

#[test]
fn resolve_block_handler_rejects_wildcard_and_reserved_entity_directives() {
    let manifest = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 9bLkRoUt01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id core-blocks
    name "Core blocks"
    version 0.1.0
    origin core
    required true

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/blocks.js"
    }

    block_handler bh-text 2026-12-06T00:00:00Z {
        directive text
        applies_to *
        tag_name core-text-block
    }
}
"#,
    )
    .expect("manifest must parse");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(manifest, PluginOrigin::Core, None, None)
        .expect("register plugin");

    for rejected_entity in ["*", "", "deleted", "NOM", "ruleset", "bad directive!"] {
        assert_eq!(
            registry.resolve_block_handler(rejected_entity, "text"),
            None,
            "resolve_block_handler must reject `{rejected_entity}`"
        );
    }

    let valid = registry
        .resolve_block_handler("document", "text")
        .expect("valid entity directive must still match wildcard handler");
    assert!(!valid.explicit_match);
}

#[test]
fn extension_to_config_key_rejects_extensions_over_32_bytes() {
    let exact_limit = format!(".{}", "a".repeat(32));
    assert_eq!(
        normalize_handled_extension(&exact_limit),
        Some(exact_limit.clone())
    );
    assert_eq!(extension_to_config_key(&exact_limit), Some("a".repeat(32)));

    let over_limit = format!(".{}", "a".repeat(33));
    assert_eq!(normalize_handled_extension(&over_limit), None);
    assert_eq!(extension_to_config_key(&over_limit), None);

    let max_ident_limit = format!(".{}", "a".repeat(64));
    assert_eq!(extension_to_config_key(&max_ident_limit), None);
}

#[test]
fn disabling_app_media_automatically_deactivates_app_gallery_and_handles_chains_and_cycles() {
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .load_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");

    assert!(registry.is_plugin_active("app-media"));
    assert!(registry.is_plugin_active("app-gallery"));
    assert!(registry.is_plugin_active("app-screenshot"));

    // Disabling app-media automatically transitions app-gallery and app-screenshot to DisabledByDependency.
    let disabled_media = registry
        .set_plugin_enabled("app-media", false)
        .expect("optional app-media must disable cleanly");
    assert_eq!(disabled_media.status, PluginStatus::Disabled);
    assert!(!disabled_media.active);
    assert!(!registry.is_plugin_active("app-gallery"));
    assert!(!registry.is_plugin_active("app-screenshot"));
    assert!(!registry.has_permission("app-gallery", PluginPermission::FileWrite));
    assert!(matches!(
        registry.read_plugin_asset("app-gallery", "ui/app-gallery.js", 65_536),
        Err(PluginError::PluginDisabled)
    ));
    assert!(registry
        .resolve_file_handler("photo.jpg", Some("image/jpeg"))
        .is_none());
    assert!(registry
        .resolve_block_handler("document", "app-media::image")
        .is_none());

    let gallery_after = registry
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "app-gallery")
        .expect("app-gallery descriptor");
    assert!(
        gallery_after.enabled,
        "persisted enabled preference must remain true"
    );
    assert!(!gallery_after.active);
    assert_eq!(gallery_after.status, PluginStatus::DisabledByDependency);
    assert_eq!(
        gallery_after.missing_dependencies,
        vec!["app-media".to_owned()]
    );

    // Re-enabling app-media automatically reactivates app-gallery and app-screenshot.
    let reenabled_media = registry
        .set_plugin_enabled("app-media", true)
        .expect("re-enable app-media");
    assert!(reenabled_media.active);
    assert!(registry.is_plugin_active("app-gallery"));
    assert!(registry.is_plugin_active("app-screenshot"));
    let gallery_restored = registry
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "app-gallery")
        .expect("app-gallery descriptor restored");
    assert_eq!(gallery_restored.status, PluginStatus::Active);
    assert_eq!(gallery_restored.missing_dependencies, Vec::<String>::new());

    // Transitive chains (dep-c -> dep-b -> dep-a) and cycles (cyc-a <-> cyc-b).
    let mut graph_policy = PluginTrustPolicy::new();
    graph_policy.set_allow_external_plugins(true);
    let mut graph = PluginRegistry::new(graph_policy);
    for (id, entity_id, requires_line) in [
        ("dep-a", "7dEpChn001", ""),
        ("dep-b", "7dEpChn002", "requires dep-a"),
        ("dep-c", "7dEpChn003", "requires dep-b"),
        ("cyc-a", "7cYcDep001", "requires cyc-b"),
        ("cyc-b", "7cYcDep002", "requires cyc-a"),
    ] {
        let source = format!(
            "NOM 1.0.0\n\nplugin {entity_id} 2026-12-27T00:00:00Z {{\n    plugin_spec 0.5.0\n    id {id}\n    name \"{id}\"\n    version 0.1.0\n    origin external\n    {requires_line}\n}}\n"
        );
        let manifest = parse_plugin_manifest(&source).expect("parse dependency graph manifest");
        graph
            .register_plugin(manifest, PluginOrigin::External, None, None)
            .expect("register graph plugin");
    }

    assert!(graph.is_plugin_active("dep-a"));
    assert!(graph.is_plugin_active("dep-b"));
    assert!(graph.is_plugin_active("dep-c"));
    assert!(!graph.is_plugin_active("cyc-a"), "cycle must fail closed");
    assert!(!graph.is_plugin_active("cyc-b"), "cycle must fail closed");
    let descriptors = graph.list_plugins();
    let cyc_a = descriptors
        .iter()
        .find(|entry| entry.id == "cyc-a")
        .expect("cyc-a");
    assert_eq!(cyc_a.status, PluginStatus::DisabledByDependency);
    assert_eq!(cyc_a.missing_dependencies, vec!["cyc-b".to_owned()]);

    let _ = graph
        .set_plugin_enabled("dep-a", false)
        .expect("disable dep-a");
    assert!(!graph.is_plugin_active("dep-b"));
    assert!(!graph.is_plugin_active("dep-c"));
    let descriptors_after = graph.list_plugins();
    let dep_c = descriptors_after
        .iter()
        .find(|entry| entry.id == "dep-c")
        .expect("dep-c");
    assert_eq!(dep_c.status, PluginStatus::DisabledByDependency);
    assert_eq!(dep_c.missing_dependencies, vec!["dep-b".to_owned()]);
}

#[test]
fn clear_origin_evicts_cached_wasm_modules_for_dependents_deactivated_by_missing_requires() {
    use std::sync::Mutex;

    struct RecordingEvictionWasmEngine {
        evicted: Arc<Mutex<Vec<String>>>,
    }

    impl WasmEngine for RecordingEvictionWasmEngine {
        fn evict_plugin(&self, plugin_id: &str) {
            if let Ok(mut list) = self.evicted.lock() {
                list.push(plugin_id.to_owned());
            }
        }

        fn invoke_command(
            &self,
            _cache_key: &WasmModuleCacheKey,
            _load_module_bytes: WasmModuleLoader<'_>,
            command: &str,
            _payload: &JsonValue,
            _file_input: &WasmFileInput,
            _limits: &WasmSandboxLimits,
        ) -> Result<JsonValue, PluginError> {
            Ok(json!({ "command": command }))
        }

        fn invoke_sync_hook(
            &self,
            _cache_key: &WasmModuleCacheKey,
            _load_module_bytes: WasmModuleLoader<'_>,
            _context: &SyncHookContext,
            _limits: &WasmSandboxLimits,
        ) -> Result<SyncDecision, PluginError> {
            Ok(SyncDecision::MergedContent(Vec::new()))
        }

        fn plugin_info(
            &self,
            _cache_key: &WasmModuleCacheKey,
            _load_module_bytes: WasmModuleLoader<'_>,
            _limits: &WasmSandboxLimits,
        ) -> Result<WasmPluginInfo, PluginError> {
            Ok(WasmPluginInfo {
                abi_version: WASM_ABI_VERSION,
                commands: vec!["run".into()],
                hooks: Vec::new(),
                plugin_id: "ext-dep-wasm".into(),
                version: "0.1.0".into(),
            })
        }
    }

    let core_provider = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 7cOrEpRv01 2026-12-27T00:00:00Z {
    plugin_spec 0.5.0
    id core-provider
    name "Core provider"
    version 0.1.0
    origin core
}
"#,
    )
    .expect("core provider manifest must parse");

    let dependent_external = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 7eXtDpWm01 2026-12-27T00:00:00Z {
    plugin_spec 0.5.0
    id ext-dep-wasm
    name "External dependent wasm"
    version 0.1.0
    origin external
    requires core-provider

    wasm 7wAsMdEp01 2026-12-27T00:00:00Z {
        path "dep.wasm"
        mode optional
        commands run
    }
}
"#,
    )
    .expect("dependent external manifest must parse");

    let evicted = Arc::new(Mutex::new(Vec::new()));
    let mut policy = PluginTrustPolicy::new();
    policy.set_allow_external_plugins(true);
    let mut registry = PluginRegistry::with_engine(
        policy,
        Arc::new(RecordingEvictionWasmEngine {
            evicted: Arc::clone(&evicted),
        }),
    );
    registry
        .register_plugin(core_provider, PluginOrigin::Core, None, None)
        .expect("register core provider");
    registry
        .register_plugin(
            dependent_external,
            PluginOrigin::External,
            None,
            Some(vec![0x00, 0x61, 0x73, 0x6D]),
        )
        .expect("register dependent external");
    assert!(registry.is_plugin_active("ext-dep-wasm"));

    registry.clear_origin(PluginOrigin::Core);
    assert!(!registry.is_plugin_active("ext-dep-wasm"));
    let recorded = evicted.lock().expect("lock evicted list");
    assert!(
        recorded.iter().any(|id| id == "core-provider"),
        "removed core plugin must be evicted: {recorded:?}"
    );
    assert!(
        recorded.iter().any(|id| id == "ext-dep-wasm"),
        "surviving dependent deactivated by clear_origin must have its WASM module evicted: {recorded:?}"
    );
}

#[test]
fn bundled_core_app_graph_plugin_loads_as_optional_multi_window_pure_ui() {
    use stratomicon_plugin::{SlotPlacement, UiRegion, WindowMode};

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .load_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins dir must load");

    let app_graph = registry
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "app-graph")
        .expect("bundled core app-graph plugin must be discovered");

    assert_eq!(app_graph.name, "Graph");
    assert_eq!(app_graph.version, "0.19.0");
    assert_eq!(app_graph.origin, PluginOrigin::Core);
    assert!(
        !app_graph.required,
        "app-graph must be an optional Core plugin"
    );
    assert!(
        !app_graph.wasm_declared,
        "app-graph must be purely visual without WASM"
    );
    assert_eq!(
        app_graph.ui.as_ref().map(|ui| ui.entry.as_str()),
        Some("ui/app-graph.js")
    );
    assert_eq!(
        app_graph.ui.as_ref().and_then(|ui| ui.styles.as_deref()),
        Some("ui/app-graph.css")
    );

    let window_slot = app_graph
        .ui_slots
        .iter()
        .find(|slot| slot.id == "graph")
        .expect("app-graph must declare graph window slot");
    assert_eq!(window_slot.region, UiRegion::Window);
    assert_eq!(window_slot.window_mode, Some(WindowMode::Multi));
    assert_eq!(window_slot.placement, Some(SlotPlacement::Top));
    assert_eq!(window_slot.icon.as_deref(), Some("graph"));
    assert_eq!(window_slot.order, 25);

    let settings_slot = app_graph
        .ui_slots
        .iter()
        .find(|slot| slot.id == "graph-settings")
        .expect("app-graph must declare graph-settings slot");
    assert_eq!(settings_slot.region, UiRegion::Settings);
    assert_eq!(settings_slot.order, 28);
}

#[test]
fn file_and_link_handlers_route_per_slot_entry_and_styles_with_and_without_root_ui() {
    use stratomicon_plugin::LinkTargetKind;

    let slot_only = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 7sLoTrOu01 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id slot-router
    name "Slot router"
    version 0.1.0
    origin external

    ui_slot slot-file-viewer 2026-12-30T00:00:00Z {
        id file-viewer
        region window
        title "File viewer"
        entry "ui/file-viewer.js"
        styles "ui/file-viewer.css"
        tag_name slot-router-file-viewer
        window_mode multi
        placement none
    }

    ui_slot slot-link-viewer 2026-12-30T00:00:00Z {
        id link-viewer
        region window
        title "Link viewer"
        entry "ui/link-viewer.mjs"
        styles "ui/link-viewer.css"
        window_mode multi
        placement none
    }

    file_handler fh-slot 2026-12-30T00:00:00Z {
        extensions ".slotdoc"
        window_slot file-viewer
        priority 150
    }

    link_handler lh-slot 2026-12-30T00:00:00Z {
        targets url local_path
        window_slot link-viewer
        priority 150
    }
}
"#,
    )
    .expect("slot-only file and link handler manifest must parse");

    let slot_override = parse_plugin_manifest(
        r#"NOM 1.0.0

plugin 7sLoTrOu02 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id override-router
    name "Override router"
    version 0.1.0
    origin external

    ui ui-main 2026-12-30T00:00:00Z {
        entry "ui/root.js"
        styles "ui/root.css"
    }

    ui_slot slot-custom 2026-12-30T00:00:00Z {
        id custom-viewer
        region window
        title "Custom viewer"
        entry "ui/custom.js"
        window_mode multi
        placement none
    }

    file_handler fh-custom 2026-12-30T00:00:00Z {
        extensions ".ovr"
        window_slot custom-viewer
        priority 120
    }

    link_handler lh-custom 2026-12-30T00:00:00Z {
        targets url
        window_slot custom-viewer
        priority 100
    }
}
"#,
    )
    .expect("slot override manifest must parse");

    let mut policy = PluginTrustPolicy::new();
    policy.set_allow_external_plugins(true);
    let mut registry = PluginRegistry::new(policy);
    registry
        .register_plugin(slot_only, PluginOrigin::External, None, None)
        .expect("register slot-router");
    registry
        .register_plugin(slot_override, PluginOrigin::External, None, None)
        .expect("register override-router");

    let resolved_file = registry
        .resolve_file_handler("notes/report.slotdoc", None)
        .expect("slot-only file handler must resolve");
    assert_eq!(resolved_file.plugin_id, "slot-router");
    assert_eq!(resolved_file.ui_entry.as_deref(), Some("ui/file-viewer.js"));
    assert_eq!(
        resolved_file.ui_styles.as_deref(),
        Some("ui/file-viewer.css")
    );
    assert_eq!(
        resolved_file.ui_tag_name.as_deref(),
        Some("slot-router-file-viewer")
    );

    let resolved_link = registry
        .resolve_link_handler(LinkTargetKind::Url)
        .expect("slot-only link handler must resolve");
    assert_eq!(resolved_link.plugin_id, "slot-router");
    assert_eq!(
        resolved_link.ui_entry.as_deref(),
        Some("ui/link-viewer.mjs")
    );
    assert_eq!(
        resolved_link.ui_styles.as_deref(),
        Some("ui/link-viewer.css")
    );
    assert_eq!(resolved_link.ui_tag_name, None);

    let resolved_override_file = registry
        .resolve_file_handler("notes/sample.ovr", None)
        .expect("override file handler must resolve");
    assert_eq!(
        resolved_override_file.ui_entry.as_deref(),
        Some("ui/custom.js")
    );
    assert_eq!(
        resolved_override_file.ui_styles.as_deref(),
        Some("ui/root.css"),
        "omitted slot.styles must fall back to root ui.styles"
    );

    let resolved_override_link = registry
        .resolve_link_handler_for_plugin("override-router", LinkTargetKind::Url)
        .expect("override link handler must resolve for plugin");
    assert_eq!(
        resolved_override_link.ui_entry.as_deref(),
        Some("ui/custom.js")
    );
    assert_eq!(
        resolved_override_link.ui_styles.as_deref(),
        Some("ui/root.css")
    );
}

#[test]
fn secrets_permissions_parse_as_host_privileged_and_enforce_isolated_approvals() {
    let external_manifest = parse_plugin_manifest(concat!(
        "NOM 1.0.0\n\n",
        "plugin 6sEcPeRm01 2026-12-30T00:00:00Z {\n",
        "    plugin_spec 0.5.0\n",
        "    id secret-ext\n",
        "    name \"Secret External\"\n",
        "    version 0.1.0\n",
        "    origin external\n",
        "    permissions secrets:read secrets:write\n",
        "}\n",
    ))
    .expect("parse external secrets manifest");

    assert!(external_manifest
        .permissions
        .contains(&PluginPermission::SecretsRead));
    assert!(external_manifest
        .permissions
        .contains(&PluginPermission::SecretsWrite));
    assert!(PluginPermission::SecretsRead.is_host_privileged());
    assert!(PluginPermission::SecretsWrite.is_host_privileged());
    assert_eq!(PluginPermission::SecretsRead.as_str(), "secrets:read");
    assert_eq!(PluginPermission::SecretsWrite.as_str(), "secrets:write");

    let core_manifest = parse_plugin_manifest(concat!(
        "NOM 1.0.0\n\n",
        "plugin 6sEcCoRe01 2026-12-30T00:00:00Z {\n",
        "    plugin_spec 0.5.0\n",
        "    id core-secret-tool\n",
        "    name \"Core Secret Tool\"\n",
        "    version 0.1.0\n",
        "    origin core\n",
        "    permissions secrets:read secrets:write\n",
        "}\n",
    ))
    .expect("parse core secrets manifest");

    let mut policy = PluginTrustPolicy::default();
    policy.set_allow_external_plugins(true);
    let mut registry = PluginRegistry::new(policy);

    registry
        .register_plugin(external_manifest, PluginOrigin::External, None, None)
        .expect("register external secret plugin");
    registry
        .register_plugin(core_manifest, PluginOrigin::Core, None, None)
        .expect("register core secret plugin");

    // Verified Core plugin permanently holds declared secrets permissions without user approval.
    assert!(registry
        .require_host_permission("core-secret-tool", PluginPermission::SecretsRead)
        .is_ok());
    assert!(registry
        .require_host_permission("core-secret-tool", PluginPermission::SecretsWrite)
        .is_ok());
    assert!(
        matches!(
            registry.set_host_permissions_approval(
                "core-secret-tool",
                &[PluginPermission::SecretsRead],
            ),
            Err(PluginError::OriginMismatch)
        ),
        "Core plugin host permissions must be immutable"
    );

    // Unapproved external plugin must fail closed for both read and write.
    assert!(matches!(
        registry.require_host_permission("secret-ext", PluginPermission::SecretsRead),
        Err(PluginError::HostPermissionApprovalRequired {
            permission: "secrets:read",
        })
    ));
    assert!(matches!(
        registry.require_host_permission("secret-ext", PluginPermission::SecretsWrite),
        Err(PluginError::HostPermissionApprovalRequired {
            permission: "secrets:write",
        })
    ));

    // Approving secrets:write must NEVER auto-imply secrets:read.
    let write_only = registry
        .set_host_permissions_approval("secret-ext", &[PluginPermission::SecretsWrite])
        .expect("approve secrets:write");
    assert_eq!(
        write_only.approved_host_permissions,
        vec![PluginPermission::SecretsWrite]
    );
    assert!(registry
        .require_host_permission("secret-ext", PluginPermission::SecretsWrite)
        .is_ok());
    assert!(
        matches!(
            registry.require_host_permission("secret-ext", PluginPermission::SecretsRead),
            Err(PluginError::HostPermissionApprovalRequired {
                permission: "secrets:read",
            })
        ),
        "secrets:write approval must never imply secrets:read"
    );

    // Approving both grants both permissions explicitly.
    let both = registry
        .set_host_permissions_approval(
            "secret-ext",
            &[
                PluginPermission::SecretsRead,
                PluginPermission::SecretsWrite,
            ],
        )
        .expect("approve both secrets permissions");
    assert_eq!(
        both.approved_host_permissions,
        vec![
            PluginPermission::SecretsRead,
            PluginPermission::SecretsWrite,
        ]
    );
    assert!(registry
        .require_host_permission("secret-ext", PluginPermission::SecretsRead)
        .is_ok());
    assert!(registry
        .require_host_permission("secret-ext", PluginPermission::SecretsWrite)
        .is_ok());

    // Revoking secrets:write leaves only secrets:read approved.
    let read_only = registry
        .set_host_permissions_approval("secret-ext", &[PluginPermission::SecretsRead])
        .expect("revoke secrets:write");
    assert_eq!(
        read_only.approved_host_permissions,
        vec![PluginPermission::SecretsRead]
    );
    assert!(registry
        .require_host_permission("secret-ext", PluginPermission::SecretsRead)
        .is_ok());
    assert!(matches!(
        registry.require_host_permission("secret-ext", PluginPermission::SecretsWrite),
        Err(PluginError::HostPermissionApprovalRequired {
            permission: "secrets:write",
        })
    ));
}
