// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying that consumers interact strictly through [`CoreApi`].

#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, ConfigScope, ConfigValue, ConflictResolutionPolicy,
    CoreApi, CoreError, CreateEntityRequest, EntityFilter, EntityNode,
    ExternalFileReconcileOutcome, FieldNode, FileDispatchResult, FileNode, MutationSource,
    NomUtcTimestamp, OpenedVaultFile, PluginError, PluginOrigin, PluginStatus, RawNomSaveResult,
    RiskLevel, RuntimeHealth, RuntimeMode, RuntimeStatus, SyncStrategy, VaultFileChangeKind,
};

fn repo_core_plugins_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core")
}

fn core_with_app_plugins() -> CoreApi {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let configured = core.configure_core_plugins_dir(&repo_core_plugins_dir());
    assert!(
        configured.is_ok(),
        "bundled core plugins must load: {configured:?}"
    );
    core
}

fn unique_temp_vault(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    std::env::temp_dir().join(format!("stratomicon-core-api-{label}-{nanos}"))
}

#[test]
fn core_api_rejects_vault_operations_until_vault_is_open() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);

    let status = core.get_runtime_status();
    assert_eq!(
        status,
        RuntimeStatus {
            application_name: "Stratomicon",
            core_version: env!("CARGO_PKG_VERSION"),
            event_seq: 0,
            external_plugins_path: None,
            health: RuntimeHealth::Ready,
            mode: RuntimeMode::LocalVault,
            vault_epoch: 0,
            vault_path: None,
            vault_state: stratomicon_core::CoreVaultPhase::Closed,
        }
    );

    assert!(matches!(
        core.list_entities(&EntityFilter::default()),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.get_entity("4wElC0mE1a"),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.create_entity(&CreateEntityRequest {
            blocks: Vec::new(),
            directive: "document".into(),
            fields: Vec::new(),
            relative_path: None,
            title: "Blocked".into(),
        }),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.save_entity(&FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                id: "4wElC0mE1a".into(),
                modified: NomUtcTimestamp::now(),
                span: None,
            },
            nom_version: "1.0.0".into(),
        }),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.save_raw_nom(
            "4wElC0mE1a",
            "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n}\n"
        ),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.move_entity("4wElC0mE1a", "notes/moved.nom"),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.delete_entity("4wElC0mE1a"),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.create_folder("inbox"),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(core.list_folders(), Err(CoreError::VaultNotOpen)));
    assert!(matches!(core.rebuild_index(), Err(CoreError::VaultNotOpen)));
}

#[test]
fn core_api_keeps_session_and_open_vault_synchronized_on_path_changes_and_errors() {
    let vault_one = unique_temp_vault("sync-one");
    let vault_two = unique_temp_vault("sync-two");
    let vault_one_str = vault_one.to_str().expect("utf8 path");
    let vault_two_str = vault_two.to_str().expect("utf8 path");
    let mut core = core_with_app_plugins();

    assert!(matches!(
        core.set_vault_path("   "),
        Err(CoreError::EmptyVaultPath)
    ));
    assert!(matches!(
        core.set_vault_path("/tmp/../escape"),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert!(core.get_runtime_status().vault_path.is_none());

    let snapshot = core
        .open_vault(vault_one_str, true)
        .expect("opening first vault must succeed");
    assert_eq!(
        core.get_runtime_status().vault_path.as_deref(),
        Some(snapshot.vault_path.as_str())
    );

    // Invalid open_vault must not disturb the currently active vault or session path.
    assert!(matches!(
        core.open_vault("/tmp/../escape", true),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert_eq!(
        core.get_runtime_status().vault_path.as_deref(),
        Some(snapshot.vault_path.as_str())
    );
    assert!(
        core.get_entity("4wElC0mE1a").is_ok(),
        "active vault must remain open after failed open_vault"
    );

    // Setting the same normalized path preserves the active open vault.
    let same_path_with_slash = format!("{vault_one_str}/");
    let unchanged_status = core
        .set_vault_path(&same_path_with_slash)
        .expect("setting same normalized path must succeed");
    assert_eq!(
        unchanged_status.vault_path.as_deref(),
        Some(snapshot.vault_path.as_str())
    );
    assert!(
        core.get_entity("4wElC0mE1a").is_ok(),
        "active vault must stay open when configured path matches"
    );

    // Setting a different path detaches the old vault so calls cannot silently hit stale files.
    let switched_status = core
        .set_vault_path(vault_two_str)
        .expect("setting second vault path must succeed");
    assert_eq!(
        switched_status.vault_path.as_deref(),
        Some(vault_two_str.trim_end_matches('/'))
    );
    assert!(matches!(
        core.list_entities(&EntityFilter::default()),
        Err(CoreError::VaultNotOpen)
    ));

    let _ = fs::remove_dir_all(&vault_one);
    let _ = fs::remove_dir_all(&vault_two);
}

#[test]
fn core_api_executes_full_entity_move_and_rebuild_lifecycle() {
    let temp_vault = unique_temp_vault("lifecycle");
    let mut core = core_with_app_plugins();

    let snapshot = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("open_vault must seed starter entities from app-base");
    assert_eq!(snapshot.stats.entity_count, 6);
    assert!(snapshot.folders.contains(&"projects".to_owned()));

    let folders = core
        .create_folder("notes/empty-folder")
        .expect("create_folder must succeed via CoreApi");
    assert!(folders.contains(&"notes/empty-folder".to_owned()));
    assert_eq!(
        core.list_folders().expect("list_folders must succeed"),
        folders
    );

    let created = core
        .create_entity(&CreateEntityRequest {
            blocks: Vec::new(),
            directive: "document".into(),
            fields: vec![
                FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.1.0".into())],
                    name: "doc_spec".into(),
                    span: None,
                },
                FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("8tPlT4sK1b".into())],
                    name: "template".into(),
                    span: None,
                },
            ],
            relative_path: Some("notes/API lifecycle.nom".into()),
            title: String::new(),
        })
        .expect("create_entity must succeed");
    assert_eq!(created.relative_path, "notes/API lifecycle.nom");
    assert_eq!(created.title, "API lifecycle");

    let mut edited = created.file.clone();
    edited.entity.blocks.push(BlockNode {
        children: vec![BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(
                "Updated API **body** linking [[4wElC0mE1a]]".into(),
            )],
            name: "body".into(),
            span: None,
        })],
        directive: "text".into(),
        id: "bApILk".into(),
        modified: None,
        span: None,
    });
    let saved = core.save_entity(&edited).expect("save_entity must succeed");
    assert!(saved.raw_nom.contains("Updated API **body**"));
    assert!(!saved.raw_nom.contains("\n    title "));

    let moved = core
        .move_entity(&saved.file.entity.id, "archive/Renamed API lifecycle.nom")
        .expect("move_entity must preserve stable Base62 ID");
    assert_eq!(moved.file.entity.id, saved.file.entity.id);
    assert_eq!(moved.relative_path, "archive/Renamed API lifecycle.nom");
    assert_eq!(moved.title, "Renamed API lifecycle");

    let welcome = core
        .get_entity("4wElC0mE1a")
        .expect("welcome entity must resolve updated backlink path");
    assert!(welcome.backlinks.iter().any(|entry| {
        entry.source_entity_id == moved.file.entity.id
            && entry.source_relative_path == "archive/Renamed API lifecycle.nom"
            && entry.source_title_plain == "Renamed API lifecycle"
    }));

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

fn seed_sample_non_nom_files(vault_root: &std::path::Path) -> std::io::Result<()> {
    let docs_dir = vault_root.join("docs");
    fs::create_dir_all(&docs_dir)?;
    let sample_pdf = concat!(
        "%PDF-1.7\n",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        "3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n",
        "trailer << /Root 1 0 R >>\n",
        "%%EOF\n"
    );
    fs::write(docs_dir.join("manual.pdf"), sample_pdf)?;
    fs::write(vault_root.join("notes.txt"), "Initial raw text\n")?;
    fs::write(vault_root.join("blob.bin"), b"\x00\x01\x02BIN")?;
    Ok(())
}

#[test]
fn core_api_dispatches_all_file_types_saves_raw_text_and_executes_core_pdf_wasm() {
    let temp_vault = unique_temp_vault("plugins-dispatch");
    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let loaded = core
        .configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins directory must load");
    assert!(loaded >= 1);

    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open");
    seed_sample_non_nom_files(&temp_vault).expect("sample non-.nom files must seed");

    let snapshot = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), false)
        .expect("vault reopen must list non-.nom files");
    assert!(snapshot
        .files
        .iter()
        .any(|entry| entry.relative_path == "docs/manual.pdf" && !entry.is_nom));
    assert!(snapshot
        .files
        .iter()
        .any(|entry| entry.relative_path == "notes.txt" && !entry.is_nom));

    // 1. Native .nom dispatch
    assert!(matches!(
        core.open_vault_file("Welcome to Stratomicon.nom", None)
            .expect("opening .nom must succeed"),
        OpenedVaultFile::NomEntity { .. }
    ));

    // 2. PluginHandled (.pdf) + end-to-end host-fed WASM command execution
    assert!(matches!(
        core.open_vault_file("docs/manual.pdf", Some("application/pdf"))
            .expect("opening .pdf must succeed"),
        OpenedVaultFile::PluginHandled {
            dispatch: FileDispatchResult::PluginHandled { ref plugin_id, wasm_enabled: true, .. },
            ..
        } if plugin_id == "pdf"
    ));

    let pdf_sync = core
        .get_sync_rules_for("docs/manual.pdf")
        .expect("sync rules lookup must succeed");
    assert_eq!(pdf_sync.rules.strategy, SyncStrategy::BinaryAtomic);
    assert_eq!(
        pdf_sync.rules.on_conflict,
        ConflictResolutionPolicy::KeepBoth
    );

    let metadata = core
        .invoke_plugin_command(
            "pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "docs/manual.pdf" }),
        )
        .expect("host-fed WASM PDF inspection must succeed through CoreApi");
    assert_eq!(metadata["isValidPdf"], serde_json::json!(true));
    assert_eq!(metadata["pdfVersion"], serde_json::json!("1.7"));
    assert_eq!(metadata["estimatedPageCount"], serde_json::json!(1));

    // 3. RawText dispatch and as-is persistence
    assert!(matches!(
        core.open_vault_file("notes.txt", None)
            .expect("opening .txt must succeed"),
        OpenedVaultFile::RawText { ref content, .. } if content == "Initial raw text\n"
    ));
    let saved_txt = core
        .save_raw_text_file("notes.txt", "Updated raw text\nLine 2")
        .expect("saving raw text must succeed");
    assert_eq!(saved_txt.content, "Updated raw text\nLine 2");
    assert!(matches!(
        core.save_raw_text_file("Welcome to Stratomicon.nom", "overwrite"),
        Err(CoreError::InvalidRawTextPath)
    ));

    // 4. BinaryUnsupported dispatch
    assert!(matches!(
        core.open_vault_file("blob.bin", None)
            .expect("opening .bin must succeed"),
        OpenedVaultFile::BinaryUnsupported { size_bytes: 6, .. }
    ));

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn core_api_loads_external_vault_plugins_and_enforces_wasm_trust_policy() {
    let temp_vault = unique_temp_vault("external-plugins");
    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");

    let external_dir = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("custom-wasm");
    fs::create_dir_all(&external_dir).expect("external plugin dir must create");
    fs::write(
        external_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 1cUsTwSm01 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id custom-wasm
    name "Custom WASM"
    version 0.1.0
    origin external
    permissions wasm:execute

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "custom.wasm"
        mode optional
        commands ping
    }
}
"#,
    )
    .expect("external manifest must write");
    fs::write(external_dir.join("custom.wasm"), b"\0asm\x01\0\0\0").expect("dummy wasm must write");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins must load");
    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open and scan external plugins");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allowing external plugins must succeed");

    let plugins = core.list_plugins();
    let pdf_plugin = plugins
        .iter()
        .find(|entry| entry.id == "pdf")
        .expect("core pdf plugin must be listed");
    assert_eq!(pdf_plugin.origin, PluginOrigin::Core);
    assert_eq!(pdf_plugin.risk_level, RiskLevel::High);
    assert_eq!(pdf_plugin.status, PluginStatus::Active);
    assert!(pdf_plugin.wasm_enabled);

    let external_plugin = plugins
        .iter()
        .find(|entry| entry.id == "custom-wasm")
        .expect("external plugin must be listed");
    assert_eq!(external_plugin.origin, PluginOrigin::External);
    assert_eq!(external_plugin.risk_level, RiskLevel::High);
    assert_eq!(external_plugin.status, PluginStatus::PendingWasmApproval);
    assert!(!external_plugin.wasm_enabled);

    let approved = core
        .set_plugin_wasm_approval("custom-wasm", true)
        .expect("external WASM approval must succeed");
    assert_eq!(approved.status, PluginStatus::Active);
    assert!(approved.wasm_enabled);

    let degraded = core
        .set_global_wasm_enabled(false)
        .expect("disabling global WASM must succeed");
    let pdf_degraded = degraded
        .iter()
        .find(|entry| entry.id == "pdf")
        .expect("pdf plugin must remain listed");
    assert_eq!(pdf_degraded.status, PluginStatus::ActiveWithoutWasm);
    assert!(!pdf_degraded.wasm_enabled);

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn core_api_persists_config_nom_and_enforces_plugin_config_permissions_and_scope_isolation() {
    let temp_vault = unique_temp_vault("config-nom-plugins");
    let config_file = temp_vault.join(".stratomicon").join("config.nom");
    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");

    let external_no_config = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("silent-plugin");
    fs::create_dir_all(&external_no_config).expect("external plugin dir must create");
    fs::write(
        external_no_config.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 2sIlEnTp01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id silent-plugin\n    name \"Silent\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("manifest must write");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins must load");
    let initial = core
        .configure_config_path(&config_file)
        .expect("config.nom must initialize on disk");
    assert!(config_file.is_file());
    assert_eq!(
        initial
            .document
            .get_bool(&ConfigScope::module("server").expect("scope"), "auto_start"),
        Some(false)
    );

    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allowing external plugins must succeed");

    let server_scope = ConfigScope::module("server").expect("server scope");
    let pdf_scope = ConfigScope::plugin("pdf").expect("pdf scope");
    let other_plugin_scope = ConfigScope::plugin("silent-plugin").expect("other plugin scope");

    let updated = core
        .set_config_option(server_scope.clone(), "auto_start", ConfigValue::Bool(true))
        .expect("host config update must succeed");
    assert!(
        updated.raw_nom.starts_with("NOM 1.0.0\n\nconfig ")
            && updated.raw_nom.contains("auto_start true\n")
    );

    // Core pdf plugin holds config:read and config:write: can read server/global and write own scope
    let read_server_auto = core
        .plugin_get_config_option("pdf", &server_scope, "auto_start")
        .expect("pdf plugin with config:read must read module options");
    assert_eq!(read_server_auto, Some(ConfigValue::Bool(true)));

    let pdf_section = core
        .plugin_set_config_option("pdf", &pdf_scope, "default_zoom", ConfigValue::Integer(150))
        .expect("pdf plugin with config:write must write its own scope");
    assert_eq!(
        pdf_section.get("default_zoom"),
        Some(&ConfigValue::Integer(150))
    );

    // Plugin CANNOT write to module scopes (server/core/global) or another plugin's scope!
    assert!(matches!(
        core.plugin_set_config_option("pdf", &server_scope, "auto_start", ConfigValue::Bool(false)),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "pdf",
            &other_plugin_scope,
            "hijack",
            ConfigValue::Bool(true)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    // Plugin without config:read / config:write is denied by capability policy
    assert!(matches!(
        core.plugin_get_config_option("silent-plugin", &server_scope, "auto_start"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "config:read"
        }))
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "silent-plugin",
            &other_plugin_scope,
            "flag",
            ConfigValue::Bool(true)
        ),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "config:write"
        }))
    ));

    // Reloading config.nom into a fresh CoreApi reproduces exact persisted state
    let mut reloaded_core = CoreApi::new(RuntimeMode::LocalVault);
    let reloaded = reloaded_core
        .configure_config_path(&config_file)
        .expect("reloading persisted config.nom must succeed");
    assert_eq!(
        reloaded.document.get_bool(&server_scope, "auto_start"),
        Some(true)
    );
    assert_eq!(
        reloaded.document.get(&pdf_scope, "default_zoom"),
        Some(&ConfigValue::Integer(150))
    );

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn external_plugin_config_enforces_least_privilege_read_and_sha256_wasm_pinning() {
    let workspace = unique_temp_vault("config-least-priv-sha256");
    let config_file = workspace.join("app").join("config.nom");
    let vault_dir = workspace.join("vault");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("sample-ext");
    fs::create_dir_all(&plugin_dir).expect("external plugin dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 3sAmPlEx01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.3.0\n",
            "    id sample-ext\n",
            "    name \"Sample external\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions config:read config:write wasm:execute\n",
            "    wasm wasm-main 2026-12-06T00:00:00Z {\n",
            "        path \"mod.wasm\"\n",
            "        mode required\n",
            "        commands ping\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("manifest");
    fs::write(plugin_dir.join("mod.wasm"), b"\0asm\x01\0\0\0").expect("initial wasm");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("config init");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("vault open");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external");
    let approved = core
        .set_plugin_wasm_approval("sample-ext", true)
        .expect("approve wasm");
    assert!(approved.active && approved.wasm_approved);

    let saved_raw = core.get_config().raw_nom;
    assert!(saved_raw.contains("        plugin sample-ext {\n"));
    assert!(saved_raw.contains("            wasm_approved true\n"));
    assert!(saved_raw.contains("            wasm_sha256 \""));

    let global_scope = ConfigScope::module("global").expect("global");
    let editor_scope = ConfigScope::module("editor").expect("editor");
    let server_scope = ConfigScope::module("server").expect("server");
    let vaults_scope = ConfigScope::module("vaults").expect("vaults");
    let own_scope = ConfigScope::plugin("sample-ext").expect("own");
    assert!(core
        .plugin_get_config_option("sample-ext", &global_scope, "theme")
        .is_ok());
    assert!(core
        .plugin_get_config_option("sample-ext", &editor_scope, "tab_width")
        .is_ok());
    assert!(core
        .plugin_set_config_option(
            "sample-ext",
            &own_scope,
            "mode",
            ConfigValue::String("compact".into())
        )
        .is_ok());
    assert!(matches!(
        core.plugin_get_config_option("sample-ext", &server_scope, "bind_address"),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_get_config_section("sample-ext", &vaults_scope),
        Err(CoreError::ConfigScopeForbidden)
    ));

    fs::write(plugin_dir.join("mod.wasm"), b"\0asm\x01\0\0\0tampered").expect("tamper wasm");
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_config_path(&config_file)
        .expect("reload config");
    let _ = reloaded
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("reopen vault");
    let after_tamper = reloaded
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "sample-ext")
        .expect("sample-ext listed");
    assert!(!after_tamper.wasm_approved);
    assert_eq!(after_tamper.status, PluginStatus::PendingWasmApproval);

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_api_excludes_app_base_while_keeping_other_core_and_external_plugins() {
    let temp_vault = unique_temp_vault("exclude-app-base");
    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let external_dir = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("custom-note-tool");
    fs::create_dir_all(&external_dir).expect("external plugin dir must create");
    fs::write(
        external_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 4cUsTnOt01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id custom-note-tool\n    name \"Custom note tool\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("external manifest must write");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let core_count = core
        .configure_core_plugins_dir_excluding(&core_plugins_dir, &["app-*"])
        .expect("excluding app-* through CoreApi must succeed");
    assert!(core_count >= 1, "expected pdf core plugin to load");

    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open without app-* core plugins");

    let plugins = core.list_plugins();
    assert!(
        !plugins.iter().any(|entry| entry.id.starts_with("app-")),
        "app-base and app-log must be absent from CoreApi plugin list"
    );
    assert!(
        plugins.iter().any(|entry| entry.id == "pdf"),
        "pdf core plugin must remain available"
    );
    assert!(
        plugins.iter().any(|entry| entry.id == "custom-note-tool"),
        "external vault plugins must still load when app-* core plugins are excluded"
    );
    assert!(matches!(
        core.read_plugin_asset("app-base", "ui/app-base.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-log", "ui/app-log.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));

    let restored_count = core
        .configure_core_plugins_dir(&core_plugins_dir)
        .expect("reloading core plugins without exclusions must restore app-* plugins");
    assert_eq!(restored_count, core_count + 2);
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-base"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-log"));

    let _ = fs::remove_dir_all(&temp_vault);
}

fn seed_synthetic_logging_plugins(
    core_dir: &std::path::Path,
    temp_vault: &std::path::Path,
) -> Result<String, Box<dyn std::error::Error>> {
    let app_log_dir = core_dir.join("app-log");
    fs::create_dir_all(app_log_dir.join("ui"))?;
    fs::write(
        app_log_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 5aPpLoGs01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.3.0\n",
            "    id app-log\n",
            "    name \"Diagnostic logs\"\n",
            "    version 0.1.0\n",
            "    origin core\n",
            "    permissions config:read log:read log:manage\n",
            "    ui ui-main 2026-12-06T00:00:00Z {\n",
            "        entry \"ui/app-log.js\"\n",
            "    }\n",
            "    ui_slot slot-ribbon 2026-12-06T00:00:00Z {\n",
            "        id log-ribbon\n",
            "        region ribbon_bottom\n",
            "        title \"Logs\"\n",
            "        icon logs\n",
            "    }\n",
            "}\n",
        ),
    )?;
    fs::write(
        app_log_dir.join("ui").join("app-log.js"),
        "export function activate() {}\n",
    )?;
    let app_log_hash = stratomicon_plugin::compute_directory_package_sha256(&app_log_dir)?;

    let external_dir = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("ext-notes");
    fs::create_dir_all(&external_dir)?;
    fs::write(
        external_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 5eXtNoTe01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id ext-notes\n    name \"External notes\"\n    version 0.1.0\n    origin external\n}\n",
    )?;
    Ok(app_log_hash)
}

#[test]
fn core_api_logging_respects_config_plugin_attribution_and_core_read_clear_gates() {
    use std::collections::BTreeMap;
    use stratomicon_core::{CorePluginWhitelist, LogLevel, LogSubsystem};

    let temp_vault = unique_temp_vault("logging-plugins");
    let synthetic_core_dir = unique_temp_vault("logging-core-plugins");
    let config_file = temp_vault.join(".stratomicon").join("config.nom");
    let app_log_hash =
        seed_synthetic_logging_plugins(&synthetic_core_dir, &temp_vault).expect("seed plugins");
    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("app-log", &app_log_hash)]).expect("whitelist");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let config_snap = core
        .configure_config_path(&config_file)
        .expect("config.nom must load");
    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    assert_eq!(
        config_snap.document.get_bool(&logging_scope, "enabled"),
        Some(false)
    );
    let report = core
        .configure_core_plugins_dir_verified(&synthetic_core_dir, &whitelist, &[])
        .expect("verified core load must succeed");
    assert_eq!(report.loaded_ids, vec!["app-log".to_owned()]);
    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");

    let _ = core
        .set_config_option(logging_scope.clone(), "enabled", ConfigValue::Bool(true))
        .expect("enable logging");
    let _ = core
        .set_config_option(
            logging_scope,
            "level",
            ConfigValue::String("debug".to_owned()),
        )
        .expect("set debug level");

    let mut core_fields = BTreeMap::new();
    core_fields.insert("token".to_owned(), "secret-token-xyz".to_owned());
    assert!(core.log_event(
        LogLevel::Info,
        LogSubsystem::Transport,
        "ipc.test",
        &core_fields,
        Some("Bearer secret-token-xyz")
    ));
    assert!(core
        .plugin_log_event(
            "ext-notes",
            LogLevel::Warn,
            "sync.retry",
            &BTreeMap::new(),
            Some("retrying")
        )
        .expect("external plugin must emit own logs"));
    assert!(matches!(
        core.plugin_log_event("ghost", LogLevel::Info, "ping", &BTreeMap::new(), None),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.plugin_get_logs("ext-notes"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "log:read"
        }))
    ));
    assert!(matches!(
        core.plugin_clear_logs("ext-notes"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "log:manage"
        }))
    ));

    let snapshot = core
        .plugin_get_logs("app-log")
        .expect("verified core app-log must read diagnostic snapshot");
    assert!(snapshot.enabled);
    assert_eq!(snapshot.plugin_sources, vec!["ext-notes".to_owned()]);
    assert!(snapshot
        .lines
        .iter()
        .any(|line| line.text.contains("[PLUGIN:ext-notes] sync.retry")));
    assert!(snapshot
        .lines
        .iter()
        .all(|line| !line.text.contains("secret-token-xyz")));

    let cleared = core
        .plugin_clear_logs("app-log")
        .expect("verified core app-log must clear diagnostic logs");
    assert_eq!(cleared.total_entries, 0);
    let _ = fs::remove_dir_all(&temp_vault);
    let _ = fs::remove_dir_all(&synthetic_core_dir);
}

#[test]
fn core_api_verified_core_load_logs_unwhitelisted_rejections() {
    use stratomicon_core::CorePluginWhitelist;
    use stratomicon_plugin::compute_directory_package_sha256;

    let temp_vault = unique_temp_vault("logging-whitelist");
    let config_file = temp_vault.join(".stratomicon").join("config.nom");
    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let pdf_hash =
        compute_directory_package_sha256(&core_plugins_dir.join("pdf")).expect("hash pdf");
    let whitelist = CorePluginWhitelist::from_static_pairs(&[("pdf", &pdf_hash)]).expect("list");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("config.nom must load");
    let _ = core
        .set_config_option(
            ConfigScope::module("logging").expect("scope"),
            "enabled",
            ConfigValue::Bool(true),
        )
        .expect("enable logging");
    let report = core
        .configure_core_plugins_dir_verified(&core_plugins_dir, &whitelist, &[])
        .expect("verified load must succeed");
    assert_eq!(report.loaded_ids, vec!["pdf".to_owned()]);
    assert!(!report.rejected.is_empty());

    let snapshot = core.get_log_snapshot();
    assert!(snapshot
        .lines
        .iter()
        .any(|line| line.text.contains("plugins.core.rejected")));
    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn core_api_manages_known_vaults_create_open_rename_move_remove_and_persistence() {
    let workspace = unique_temp_vault("vault-registry");
    let config_file = workspace.join("app-data").join("config.nom");
    let collections_dir = workspace.join("collections");
    let archive_dir = workspace.join("archive");
    let existing_dir = collections_dir.join("ExistingFolder");
    fs::create_dir_all(&existing_dir).expect("existing folder must create");
    fs::create_dir_all(&archive_dir).expect("archive folder must create");
    fs::write(existing_dir.join("notes.txt"), "Existing content").expect("seed raw text");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let initial_config = core
        .configure_config_path(&config_file)
        .expect("config.nom must initialize");
    assert_eq!(
        initial_config
            .document
            .get_str(&ConfigScope::module("global").expect("scope"), "language"),
        Some("en")
    );
    assert!(core.preferred_startup_vault_path().is_none());

    // 1. Open existing folder as vault without seeding starter .nom files.
    let opened_existing = core
        .open_existing_vault(existing_dir.to_str().expect("utf8 path"))
        .expect("opening existing directory must succeed");
    assert_eq!(opened_existing.stats.entity_count, 0);
    assert!(existing_dir.join("notes.txt").is_file());
    assert!(matches!(
        core.open_existing_vault(
            collections_dir
                .join("DoesNotExist")
                .to_str()
                .expect("utf8 path")
        ),
        Err(CoreError::VaultNotFound)
    ));

    let registry_after_open = core.list_vaults();
    assert_eq!(registry_after_open.vaults.len(), 1);
    let existing_entry = registry_after_open.vaults[0].clone();
    assert_eq!(existing_entry.name, "ExistingFolder");
    assert_eq!(existing_entry.id.len(), 10);
    assert!(existing_entry.id.bytes().all(|b| b.is_ascii_alphanumeric()));
    assert_eq!(
        registry_after_open.active_vault_id.as_deref(),
        Some(existing_entry.id.as_str())
    );

    // 2. Create a new vault under collections_dir.
    let created = core
        .create_vault(collections_dir.to_str().expect("utf8 path"), "Enki", false)
        .expect("create_vault must succeed");
    assert!(created.active_vault_changed);
    assert_eq!(created.vault.name, "Enki");
    assert!(collections_dir.join("Enki").is_dir());
    assert_eq!(created.registry.vaults.len(), 2);
    let enki_id = created.vault.id.clone();

    // Duplicate create and invalid vault names must fail cleanly.
    assert!(matches!(
        core.create_vault(collections_dir.to_str().expect("utf8 path"), "Enki", false),
        Err(CoreError::TargetPathExists)
    ));
    for bad_name in ["", "   ", ".", "..", ".hidden", "a/b", "a\\b", "bad:name"] {
        assert!(
            matches!(
                core.create_vault(
                    collections_dir.to_str().expect("utf8 path"),
                    bad_name,
                    false
                ),
                Err(CoreError::InvalidVaultName)
            ),
            "expected InvalidVaultName for `{bad_name}`"
        );
    }

    // 3. Rename and move active vault preserving stable vault ID.
    let moved =
        verify_rename_and_move_active_vault(&mut core, &enki_id, &collections_dir, &archive_dir)
            .expect("rename and move verification must succeed");

    // 5. Persistence across fresh CoreApi instance restores known vaults and startup path.
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_config_path(&config_file)
        .expect("reloading config.nom must succeed");
    let reloaded_registry = reloaded.list_vaults();
    assert_eq!(reloaded_registry.vaults.len(), 2);
    assert_eq!(
        reloaded_registry.active_vault_id.as_deref(),
        Some(enki_id.as_str())
    );
    assert_eq!(
        reloaded.preferred_startup_vault_path().as_deref(),
        Some(moved.vault.path.as_str())
    );

    // 6. Remove from list deletes only the registry entry and never deletes disk files.
    let after_remove = core
        .remove_vault_from_list(&existing_entry.id)
        .expect("removing vault from list must succeed");
    assert_eq!(after_remove.vaults.len(), 1);
    assert!(
        existing_dir.is_dir(),
        "removing from list must not delete files"
    );
    assert!(matches!(
        core.remove_vault_from_list("vlt-doesnotexist"),
        Err(CoreError::VaultNotFound)
    ));

    let _ = fs::remove_dir_all(&workspace);
}

fn seed_plugin_persistence_fixture(
    vault_dir: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all(vault_dir)?;
    fs::write(
        vault_dir.join("manual.pdf"),
        "%PDF-1.5\n1 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
    )?;

    let ext_req_wasm = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("req-wasm-ext");
    fs::create_dir_all(&ext_req_wasm)?;
    fs::write(
        ext_req_wasm.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 6rEqWaSm01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.3.0\n",
            "    id req-wasm-ext\n",
            "    name \"Required WASM tool\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions file:read wasm:execute\n",
            "    file_handler fh-reqw 2026-12-06T00:00:00Z {\n",
            "        extensions \".reqw\"\n",
            "        priority 100\n",
            "        mode view\n",
            "    }\n",
            "    wasm wasm-main 2026-12-06T00:00:00Z {\n",
            "        path \"tool.wasm\"\n",
            "        mode required\n",
            "        commands run\n",
            "    }\n",
            "}\n",
        ),
    )?;
    fs::write(ext_req_wasm.join("tool.wasm"), b"\0asm\x01\0\0\0")?;
    fs::write(vault_dir.join("sample.reqw"), b"payload")?;
    Ok(())
}

fn verify_reloaded_plugin_persistence(
    config_file: &std::path::Path,
    core_plugins_dir: &std::path::Path,
    vault_dir: &std::path::Path,
    plugins_scope: ConfigScope,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded.configure_config_path(config_file)?;
    reloaded.configure_core_plugins_dir(core_plugins_dir)?;
    let vault_path_str = vault_dir.to_str().ok_or("utf8 vault path")?;
    let _ = reloaded.open_vault(vault_path_str, false)?;

    let reloaded_plugins = reloaded.list_plugins();
    let reloaded_pdf = reloaded_plugins
        .iter()
        .find(|entry| entry.id == "pdf")
        .ok_or("reloaded pdf missing")?;
    assert!(!reloaded_pdf.enabled);
    assert!(!reloaded_pdf.active);
    assert_eq!(reloaded_pdf.status, PluginStatus::Disabled);

    let reloaded_ext = reloaded_plugins
        .iter()
        .find(|entry| entry.id == "req-wasm-ext")
        .ok_or("reloaded external plugin missing")?;
    assert_eq!(reloaded_ext.status, PluginStatus::DisabledByWasm);
    assert!(!reloaded_ext.active);

    let _ = reloaded.set_config_option(plugins_scope, "wasm_enabled", ConfigValue::Bool(true))?;
    let restored_ext = reloaded
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "req-wasm-ext")
        .ok_or("restored external plugin missing")?;
    assert!(restored_ext.active);
    assert_eq!(restored_ext.status, PluginStatus::Active);
    Ok(())
}

#[test]
fn core_api_persists_plugin_enablement_external_policy_and_wasm_mode_in_config_nom() {
    use std::collections::BTreeMap;
    use stratomicon_core::{LogLevel, WasmMode};

    let workspace = unique_temp_vault("plugin-persistence");
    let config_file = workspace.join("app").join("config.nom");
    let vault_dir = workspace.join("vault");
    seed_plugin_persistence_fixture(&vault_dir).expect("seed plugin persistence fixture");

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let plugins_scope = ConfigScope::module("plugins").expect("plugins scope");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let initial_config = core
        .configure_config_path(&config_file)
        .expect("config.nom must initialize");
    assert_eq!(
        initial_config
            .document
            .get_bool(&plugins_scope, "allow_external"),
        Some(false)
    );
    assert_eq!(
        initial_config
            .document
            .get_bool(&plugins_scope, "wasm_enabled"),
        Some(true)
    );
    assert_eq!(
        initial_config
            .document
            .get_string_list(&plugins_scope, "disabled"),
        Some(&[][..])
    );

    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("vault must open");

    for required_id in ["app-base", "app-log"] {
        assert!(matches!(
            core.set_plugin_enabled(required_id, false),
            Err(CoreError::Plugin(
                PluginError::RequiredPluginCannotBeDisabled
            ))
        ));
    }

    let disabled_pdf = core
        .set_plugin_enabled("pdf", false)
        .expect("disabling core pdf must succeed");
    assert!(!disabled_pdf.enabled && !disabled_pdf.active);
    assert_eq!(disabled_pdf.status, PluginStatus::Disabled);
    assert_eq!(disabled_pdf.wasm_mode, WasmMode::Optional);
    assert!(matches!(
        core.open_vault_file("manual.pdf", None)
            .expect("pdf opens as binary fallback"),
        OpenedVaultFile::BinaryUnsupported { .. }
    ));
    assert!(matches!(
        core.read_plugin_asset("pdf", "ui/pdf-viewer.js"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));
    assert!(matches!(
        core.plugin_get_config_option("pdf", &plugins_scope, "wasm_enabled"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));
    assert!(matches!(
        core.plugin_log_event("pdf", LogLevel::Info, "pdf.test", &BTreeMap::new(), None),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let after_allow = core
        .set_allow_external_plugins(true)
        .expect("allowing external plugins must persist");
    let ext_pending = after_allow
        .iter()
        .find(|entry| entry.id == "req-wasm-ext")
        .expect("external plugin listed");
    assert_eq!(ext_pending.status, PluginStatus::PendingWasmApproval);
    assert_eq!(ext_pending.wasm_mode, WasmMode::Required);
    assert!(!ext_pending.active);

    let ext_approved = core
        .set_plugin_wasm_approval("req-wasm-ext", true)
        .expect("approving external wasm must persist");
    assert!(ext_approved.active);

    let after_wasm_off = core
        .set_global_wasm_enabled(false)
        .expect("disabling global wasm must persist");
    let ext_disabled_by_wasm = after_wasm_off
        .iter()
        .find(|entry| entry.id == "req-wasm-ext")
        .expect("external plugin still listed");
    assert_eq!(ext_disabled_by_wasm.status, PluginStatus::DisabledByWasm);
    assert!(!ext_disabled_by_wasm.active && ext_disabled_by_wasm.enabled);

    verify_reloaded_plugin_persistence(&config_file, &core_plugins_dir, &vault_dir, plugins_scope)
        .expect("verify reloaded plugin persistence");
    let _ = fs::remove_dir_all(&workspace);
}

fn verify_rename_and_move_active_vault(
    core: &mut CoreApi,
    vault_id: &str,
    collections_dir: &std::path::Path,
    archive_dir: &std::path::Path,
) -> Result<stratomicon_core::VaultMutationResult, Box<dyn std::error::Error>> {
    let renamed = core.rename_vault(vault_id, "EnkiRenamed")?;
    assert!(renamed.active_vault_changed);
    assert_eq!(renamed.vault.id, vault_id);
    assert_eq!(renamed.vault.name, "EnkiRenamed");
    assert!(!collections_dir.join("Enki").exists());
    assert!(collections_dir.join("EnkiRenamed").is_dir());
    assert_eq!(
        core.resolve_vault_directory_path(vault_id)?,
        collections_dir.join("EnkiRenamed")
    );

    let renamed_path_str = collections_dir
        .join("EnkiRenamed")
        .to_string_lossy()
        .into_owned();
    assert!(matches!(
        core.move_vault(vault_id, &renamed_path_str),
        Err(CoreError::VaultMoveIntoSelf)
    ));
    let archive_path_str = archive_dir.to_string_lossy().into_owned();
    let moved = core.move_vault(vault_id, &archive_path_str)?;
    assert!(moved.active_vault_changed);
    assert_eq!(moved.vault.id, vault_id);
    assert_eq!(moved.vault.name, "EnkiRenamed");
    assert!(!collections_dir.join("EnkiRenamed").exists());
    assert!(archive_dir.join("EnkiRenamed").is_dir());
    Ok(moved)
}

#[test]
fn file_handling_preferences_route_plugins_external_none_auto_and_persist_across_reload() {
    use std::sync::{Arc, Mutex};
    use stratomicon_core::{CoreEvent, FileHandlerPreferenceEntry};

    let workspace = unique_temp_vault("file-handling");
    let config_file = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    let nested_dir = vault_dir.join("notes").join("daily").join("friday");
    fs::create_dir_all(&nested_dir).expect("nested vault directory must create");
    fs::write(nested_dir.join("spec.pdf"), b"%PDF-1.7\n%%EOF").expect("write pdf");
    fs::write(nested_dir.join("archive.bin"), b"\0BINDATA").expect("write bin");
    fs::write(nested_dir.join("mystery.unknownext"), b"\0MYSTERY").expect("write unknown");
    fs::write(nested_dir.join("noext"), b"\0NOEXT").expect("write noext");
    fs::write(vault_dir.join("root.zip"), b"PK\x03\x04ZIP").expect("write root zip");

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_config_path(&config_file)
        .expect("config.nom must initialize");
    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("vault must open");

    let observed_events = Arc::new(Mutex::new(Vec::new()));
    let capture = Arc::clone(&observed_events);
    let _ = core
        .subscribe_events(Arc::new(move |envelope| {
            capture
                .lock()
                .expect("event lock")
                .push(envelope.event.clone());
        }))
        .expect("subscribe events");

    let initial_handlers = core.list_file_handlers();
    let pdf_entry: &FileHandlerPreferenceEntry = initial_handlers
        .iter()
        .find(|entry| entry.extension == ".pdf")
        .expect(".pdf must appear in file handlers");
    assert!(pdf_entry.is_binary);
    assert_eq!(pdf_entry.configured_handler, None);
    assert_eq!(pdf_entry.default_plugin_id.as_deref(), Some("pdf"));
    assert_eq!(pdf_entry.effective_handler, "plugin:pdf");
    assert_eq!(pdf_entry.available_plugins.len(), 1);
    assert_eq!(pdf_entry.available_plugins[0].handler_id, "plugin:pdf");

    verify_binary_folder_and_extension_metadata(&core).expect("verify binary metadata");

    // Override .pdf -> external, none, and auto transitions.
    verify_pdf_override_transitions(&mut core).expect("verify pdf overrides");
    assert!(observed_events
        .lock()
        .expect("events")
        .iter()
        .any(|event| matches!(
            event,
            CoreEvent::ConfigChanged { scope, keys }
                if scope == &ConfigScope::Module("file-handling".to_owned())
                    && keys.iter().any(|key| key == "pdf")
        )));

    // Persist .zip -> external and verify reload from config.nom.
    let _ = core
        .set_file_handler(".zip", "external")
        .expect("setting .zip to external must succeed");
    verify_file_handling_reload_and_plugin_disable(&config_file, &core_plugins_dir, &vault_dir)
        .expect("verify file handling reload");

    let _ = fs::remove_dir_all(&workspace);
}

fn verify_pdf_override_transitions(core: &mut CoreApi) -> Result<(), Box<dyn std::error::Error>> {
    let after_external = core.set_file_handler(".pdf", "external")?;
    let pdf_external = after_external
        .iter()
        .find(|entry| entry.extension == ".pdf")
        .ok_or_else(|| std::io::Error::other("missing .pdf entry"))?;
    assert_eq!(pdf_external.configured_handler.as_deref(), Some("external"));
    assert_eq!(pdf_external.effective_handler, "external");
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/spec.pdf", None)?,
        OpenedVaultFile::ExternalOpen {
            extension: Some(ref extension),
            ref file_name,
            ref folder_path,
            ref sync_rules,
            ..
        } if extension == ".pdf"
            && file_name == "spec.pdf"
            && folder_path == "notes/daily/friday"
            && sync_rules.plugin_id.as_deref() == Some("pdf")
    ));

    let _ = core.set_file_handler(".pdf", "none")?;
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/spec.pdf", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: Some(ref extension),
            ref folder_path,
            is_known_extension: true,
            ..
        } if extension == ".pdf" && folder_path == "notes/daily/friday"
    ));

    let after_auto = core.set_file_handler(".pdf", "auto")?;
    let pdf_auto = after_auto
        .iter()
        .find(|entry| entry.extension == ".pdf")
        .ok_or_else(|| std::io::Error::other("missing .pdf entry"))?;
    assert_eq!(pdf_auto.configured_handler, None);
    assert_eq!(pdf_auto.effective_handler, "plugin:pdf");
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/spec.pdf", None)?,
        OpenedVaultFile::PluginHandled { .. }
    ));
    Ok(())
}

fn verify_binary_folder_and_extension_metadata(
    core: &CoreApi,
) -> Result<(), Box<dyn std::error::Error>> {
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/archive.bin", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: Some(ref ext),
            ref folder_path,
            is_known_extension: true,
            ..
        } if ext == ".bin" && folder_path == "notes/daily/friday"
    ));
    assert!(matches!(
        core.open_vault_file("root.zip", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: Some(ref ext),
            ref folder_path,
            is_known_extension: true,
            ..
        } if ext == ".zip" && folder_path.is_empty()
    ));
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/mystery.unknownext", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: Some(ref ext),
            ref folder_path,
            is_known_extension: false,
            ..
        } if ext == ".unknownext" && folder_path == "notes/daily/friday"
    ));
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/noext", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: None,
            ref folder_path,
            is_known_extension: false,
            ..
        } if folder_path == "notes/daily/friday"
    ));
    Ok(())
}

fn verify_file_handling_reload_and_plugin_disable(
    config_file: &std::path::Path,
    core_plugins_dir: &std::path::Path,
    vault_dir: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded.configure_config_path(config_file)?;
    let _ = reloaded.configure_core_plugins_dir(core_plugins_dir)?;
    let vault_str = vault_dir
        .to_str()
        .ok_or_else(|| std::io::Error::other("non-utf8 path"))?;
    let _ = reloaded.open_vault(vault_str, false)?;

    let reloaded_zip = reloaded
        .list_file_handlers()
        .into_iter()
        .find(|entry| entry.extension == ".zip")
        .ok_or_else(|| std::io::Error::other("missing .zip entry"))?;
    assert_eq!(reloaded_zip.configured_handler.as_deref(), Some("external"));
    assert_eq!(reloaded_zip.effective_handler, "external");
    assert!(matches!(
        reloaded.open_vault_file("root.zip", None)?,
        OpenedVaultFile::ExternalOpen {
            ref folder_path,
            ..
        } if folder_path.is_empty()
    ));

    let _ = reloaded.set_plugin_enabled("pdf", false)?;
    let pdf_after_disable = reloaded
        .list_file_handlers()
        .into_iter()
        .find(|entry| entry.extension == ".pdf")
        .ok_or_else(|| std::io::Error::other("missing .pdf entry"))?;
    assert!(pdf_after_disable.available_plugins.is_empty());
    assert_eq!(pdf_after_disable.default_plugin_id, None);
    assert_eq!(pdf_after_disable.effective_handler, "none");
    Ok(())
}

#[test]
fn file_handling_rejects_nom_unknown_extensions_and_invalid_handlers_and_preserves_nom_routing() {
    let workspace = unique_temp_vault("file-handling-guards");
    let config_file = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("vault dir");
    fs::write(vault_dir.join("mystery.unknownext"), b"\0MYSTERY").expect("write unknown");

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_config_path(&config_file)
        .expect("config.nom init");
    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins load");
    let snapshot = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("vault open");

    for bad_extension in [".nom", "nom", ".NOM", ".unknownext", "", "a/b"] {
        assert!(
            matches!(
                core.set_file_handler(bad_extension, "external"),
                Err(CoreError::UnsupportedFileHandlerExtension)
            ),
            "expected UnsupportedFileHandlerExtension for `{bad_extension}`"
        );
    }

    for bad_handler in ["bogus", "plugin:", "plugin:missing", "plugin:app-base"] {
        assert!(
            matches!(
                core.set_file_handler(".pdf", bad_handler),
                Err(CoreError::InvalidFileHandlerSelection)
            ),
            "expected InvalidFileHandlerSelection for `{bad_handler}`"
        );
    }

    // Even if config.nom is hand-edited with section "file_handling" overrides for nom or unknownext,
    // open_vault_file must still open .nom natively and ignore unknown extensions.
    let scope = ConfigScope::module("file_handling").expect("file_handling scope");
    let _ = core
        .set_config_option(scope.clone(), "nom", ConfigValue::String("external".into()))
        .expect("hand-edited nom option");
    let _ = core
        .set_config_option(scope, "unknownext", ConfigValue::String("external".into()))
        .expect("hand-edited unknownext option");

    let first_nom_path = &snapshot.entities[0].relative_path;
    assert!(matches!(
        core.open_vault_file(first_nom_path, None)
            .expect(".nom must always open natively"),
        OpenedVaultFile::NomEntity { .. }
    ));
    assert!(matches!(
        core.open_vault_file("mystery.unknownext", None)
            .expect("unknown extension must ignore config override"),
        OpenedVaultFile::BinaryUnsupported {
            is_known_extension: false,
            ..
        }
    ));

    let _ = fs::remove_dir_all(&workspace);
}

fn copy_directory_tree(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> std::io::Result<()> {
    fs::create_dir_all(destination)?;
    for entry_result in fs::read_dir(source)? {
        let entry = entry_result?;
        let source_path = entry.path();
        let target_path = destination.join(entry.file_name());
        if source_path.is_dir() {
            copy_directory_tree(&source_path, &target_path)?;
        } else if source_path.is_file() {
            fs::copy(&source_path, &target_path)?;
        }
    }
    Ok(())
}

fn verify_mock_external_config_rollback_and_whitelist(
    core: &mut CoreApi,
    workspace: &std::path::Path,
    vault_plugins_dir: &std::path::Path,
    mock_source: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let own_scope = ConfigScope::plugin("mock-external")?;
    let saved_own = core.plugin_set_config_option(
        "mock-external",
        &own_scope,
        "ping_count",
        ConfigValue::Integer(1),
    )?;
    assert_eq!(saved_own.get("ping_count"), Some(&ConfigValue::Integer(1)));
    assert!(matches!(
        core.plugin_set_config_option(
            "mock-external",
            &ConfigScope::module("plugins")?,
            "allow_external",
            ConfigValue::Bool(false),
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let disabled_plugins = core.set_allow_external_plugins(false)?;
    let mock_relocked = disabled_plugins
        .iter()
        .find(|descriptor| descriptor.id == "mock-external")
        .ok_or("mock-external missing when disabled by policy")?;
    assert_eq!(mock_relocked.status, PluginStatus::DisabledByExternalPolicy);
    assert!(!mock_relocked.active);
    assert!(matches!(
        core.read_plugin_asset("mock-external", "ui/mock-external.js"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let broken_dir = vault_plugins_dir.join("broken-external");
    fs::create_dir_all(&broken_dir)?;
    fs::write(broken_dir.join("plugin.nom"), "not_a_plugin { invalid")?;
    assert!(core.set_allow_external_plugins(true).is_err());
    let after_failed_enable = core.list_plugins();
    let mock_after_rollback = after_failed_enable
        .iter()
        .find(|descriptor| descriptor.id == "mock-external")
        .ok_or("rollback missing previously discovered external plugin")?;
    assert_eq!(
        mock_after_rollback.status,
        PluginStatus::DisabledByExternalPolicy
    );
    assert!(!mock_after_rollback.active);
    let _ = fs::remove_dir_all(&broken_dir);

    assert!(core.close_vault());
    assert_eq!(core.get_runtime_status().external_plugins_path, None);

    let spoofed_core_dir = workspace.join("spoofed-core");
    copy_directory_tree(mock_source, &spoofed_core_dir.join("mock-external"))?;
    let whitelist = stratomicon_core::CorePluginWhitelist::new();
    let report = core.configure_core_plugins_dir_verified(&spoofed_core_dir, &whitelist, &[])?;
    assert!(report.loaded_ids.is_empty());
    assert!(report.rejected.iter().any(|entry| {
        entry.plugin_id == "mock-external" && entry.reason_code == "core_plugin_not_whitelisted"
    }));
    Ok(())
}

#[test]
fn core_api_discovers_mock_external_plugin_exposes_path_rescans_and_enforces_isolation() {
    let workspace = unique_temp_vault("mock-external-lifecycle");
    let config_file = workspace.join("config.nom");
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
    let vault_plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    copy_directory_tree(&mock_source, &vault_plugins_dir.join("mock-external"))
        .expect("copy mock-external");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_config_path(&config_file)
        .expect("config.nom must initialize");
    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins must load");

    assert_eq!(core.get_runtime_status().external_plugins_path, None);
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let configured = core
        .set_vault_path(vault_str)
        .expect("configuring vault path must succeed");
    assert_eq!(configured.external_plugins_path, None);

    let snapshot = core
        .open_vault(vault_str, false)
        .expect("opening vault with mock-external must succeed");
    let expected_external_path = format!("{}/.stratomicon/plugins", snapshot.vault_path);
    assert_eq!(
        core.get_runtime_status().external_plugins_path.as_deref(),
        Some(expected_external_path.as_str())
    );

    let initial_plugins = core.list_plugins();
    let mock_initial = initial_plugins
        .iter()
        .find(|descriptor| descriptor.id == "mock-external")
        .expect("mock-external must be listed on startup even when allow_external is false");
    assert_eq!(mock_initial.origin, PluginOrigin::External);
    assert_eq!(mock_initial.status, PluginStatus::DisabledByExternalPolicy);
    assert!(!mock_initial.active);
    assert!(mock_initial.ui_slots.iter().any(|slot| {
        slot.id == "mock-external-settings" && slot.region == stratomicon_core::UiRegion::Settings
    }));
    assert!(matches!(
        core.read_plugin_asset("mock-external", "ui/mock-external.js"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let late_dir = vault_plugins_dir.join("late-external");
    fs::create_dir_all(&late_dir).expect("create late-external dir");
    fs::write(
        late_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7lAtEeXt01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id late-external\n    name \"Late External\"\n    version 0.1.0\n    origin external\n    description \"Added after startup.\"\n}\n",
    )
    .expect("write late-external manifest");

    let enabled_plugins = core
        .set_allow_external_plugins(true)
        .expect("enabling external plugins must rescan and activate");
    assert!(enabled_plugins
        .iter()
        .any(|descriptor| descriptor.id == "mock-external" && descriptor.active));
    assert!(enabled_plugins
        .iter()
        .any(|descriptor| descriptor.id == "late-external" && descriptor.active));

    let (asset_bytes, mime_type) = core
        .read_plugin_asset("mock-external", "ui/mock-external.js")
        .expect("active mock-external must serve ui/mock-external.js");
    assert_eq!(mime_type, "text/javascript; charset=utf-8");
    let asset_text = String::from_utf8(asset_bytes).expect("valid utf8 script");
    assert!(asset_text.contains("Mock external plugin is active."));

    verify_mock_external_config_rollback_and_whitelist(
        &mut core,
        &workspace,
        &vault_plugins_dir,
        &mock_source,
    )
    .expect("config, rollback, and core whitelist verification must succeed");

    let _ = fs::remove_dir_all(&workspace);
}

fn seed_move_permission_workspace(
    label: &str,
) -> Result<(PathBuf, PathBuf, CoreApi), Box<dyn std::error::Error>> {
    let workspace = unique_temp_vault(label);
    let config_file = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    let vault_plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    fs::create_dir_all(vault_dir.join("notes"))?;
    fs::create_dir_all(vault_dir.join("archive"))?;
    fs::create_dir_all(&vault_plugins_dir)?;
    fs::write(
        vault_dir.join("notes").join("report.pdf"),
        b"%PDF-1.7\nbody",
    )?;
    fs::write(vault_dir.join("notes").join("scratch.txt"), "hello world")?;

    let writer_ext = vault_plugins_dir.join("ext-writer");
    let reader_ext = vault_plugins_dir.join("ext-reader");
    fs::create_dir_all(&writer_ext)?;
    fs::create_dir_all(&reader_ext)?;
    fs::write(
        writer_ext.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8eXtWrIt01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id ext-writer\n    name \"Ext Writer\"\n    version 0.1.0\n    origin external\n    permissions file:write\n}\n",
    )?;
    fs::write(
        reader_ext.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8eXtReAd01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id ext-reader\n    name \"Ext Reader\"\n    version 0.1.0\n    origin external\n    permissions file:read\n}\n",
    )?;

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_config_path(&config_file)?;
    core.configure_core_plugins_dir(&core_plugins_dir)?;
    let vault_str = vault_dir.to_str().ok_or("vault path must be valid utf8")?;
    let _ = core.open_vault(vault_str, true)?;

    Ok((workspace, vault_dir, core))
}

fn assert_move_permission_boundaries(core: &mut CoreApi) -> Result<(), Box<dyn std::error::Error>> {
    for denied_plugin in ["pdf", "app-log"] {
        assert!(
            matches!(
                core.plugin_move_vault_file(
                    denied_plugin,
                    "notes/scratch.txt",
                    "archive/scratch.txt"
                ),
                Err(CoreError::Plugin(PluginError::PermissionDenied {
                    permission: "file:write"
                }))
            ),
            "plugin `{denied_plugin}` without file:write must be denied"
        );
    }

    assert!(matches!(
        core.plugin_move_vault_file("missing-plugin", "notes/scratch.txt", "archive/scratch.txt"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.plugin_move_vault_file("ext-writer", "notes/scratch.txt", "archive/scratch.txt"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let _ = core.set_allow_external_plugins(true)?;
    assert!(matches!(
        core.plugin_move_vault_file("ext-reader", "notes/scratch.txt", "archive/scratch.txt"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    let moved_by_ext =
        core.plugin_move_vault_file("ext-writer", "notes/scratch.txt", "scratch.txt")?;
    assert_eq!(moved_by_ext.new_relative_path, "scratch.txt");
    Ok(())
}

fn assert_invalid_move_targets_rejected(core: &mut CoreApi) {
    assert!(matches!(
        core.move_vault_file("archive/Welcome Renamed.nom", "archive/Welcome Renamed.txt"),
        Err(CoreError::InvalidRelativeNomPath)
    ));
    assert!(matches!(
        core.move_vault_file("scratch.txt", "scratch.nom"),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("scratch.txt", "archive/summary.pdf"),
        Err(CoreError::TargetPathExists)
    ));
    assert!(matches!(
        core.move_vault_file("scratch.txt", "../escape.txt"),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("scratch.txt", ".stratomicon/secret.txt"),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("missing.txt", "archive/missing.txt"),
        Err(CoreError::FileNotFound)
    ));
}

#[test]
fn move_vault_file_moves_nom_and_non_nom_files_safely_and_enforces_file_write_permission() {
    let (workspace, vault_dir, mut core) =
        seed_move_permission_workspace("move-vault-file-perms").expect("seed workspace");

    let moved_nom = core
        .plugin_move_vault_file(
            "app-base",
            "Welcome to Stratomicon.nom",
            "archive/Welcome Renamed.nom",
        )
        .expect("app-base must be allowed to move .nom file");
    assert!(moved_nom.is_nom);
    assert_eq!(moved_nom.entity_id.as_deref(), Some("4wElC0mE1a"));
    assert_eq!(moved_nom.old_relative_path, "Welcome to Stratomicon.nom");
    assert_eq!(moved_nom.new_relative_path, "archive/Welcome Renamed.nom");
    assert_eq!(moved_nom.file_name, "Welcome Renamed.nom");
    assert_eq!(
        moved_nom
            .entity
            .as_ref()
            .expect("nom move must return detail")
            .title,
        "Welcome Renamed"
    );
    assert!(vault_dir.join("archive/Welcome Renamed.nom").is_file());
    assert!(!vault_dir.join("Welcome to Stratomicon.nom").exists());

    let moved_pdf = core
        .plugin_move_vault_file("app-base", "notes/report.pdf", "archive/summary.pdf")
        .expect("app-base must be allowed to move non-.nom file");
    assert!(!moved_pdf.is_nom);
    assert_eq!(moved_pdf.entity_id, None);
    assert!(moved_pdf.entity.is_none());
    assert_eq!(moved_pdf.old_relative_path, "notes/report.pdf");
    assert_eq!(moved_pdf.new_relative_path, "archive/summary.pdf");
    assert_eq!(moved_pdf.file_name, "summary.pdf");
    assert!(vault_dir.join("archive/summary.pdf").is_file());
    assert!(!vault_dir.join("notes/report.pdf").exists());

    let noop_pdf = core
        .move_vault_file("archive/summary.pdf", "archive/summary.pdf")
        .expect("no-op move must succeed");
    assert_eq!(noop_pdf.new_relative_path, "archive/summary.pdf");

    assert_move_permission_boundaries(&mut core).expect("permission boundaries");
    assert_invalid_move_targets_rejected(&mut core);

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn move_vault_file_rejects_symlinks_for_source_and_target_directories() {
    use std::os::unix::fs::symlink;

    let workspace = unique_temp_vault("move-vault-file-symlink");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    fs::create_dir_all(&vault_dir).expect("vault dir");
    fs::create_dir_all(&outside_dir).expect("outside dir");
    let outside_file = outside_dir.join("secret.txt");
    fs::write(&outside_file, "outside secret").expect("outside file");
    fs::write(vault_dir.join("inside.txt"), "inside body").expect("inside file");

    symlink(&outside_file, vault_dir.join("linked.txt")).expect("create file symlink");
    symlink(&outside_dir, vault_dir.join("linked_dir")).expect("create dir symlink");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("open vault");

    assert!(matches!(
        core.move_vault_file("linked.txt", "renamed.txt"),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("inside.txt", "linked_dir/escaped.txt"),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(vault_dir.join("inside.txt").is_file());
    assert!(!outside_dir.join("escaped.txt").exists());

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn rename_folder_enforces_vault_state_plugin_file_write_permission_and_collisions() {
    let mut closed_core = CoreApi::new(RuntimeMode::LocalVault);
    assert!(matches!(
        closed_core.rename_folder("notes", "renamed"),
        Err(CoreError::VaultNotOpen)
    ));

    let (workspace, vault_dir, mut core) =
        seed_move_permission_workspace("rename-folder-perms").expect("seed workspace");
    fs::write(vault_dir.join("README"), "root readme").expect("seed README file");

    let renamed_by_app_base = core
        .plugin_rename_folder("app-base", "notes", "journal")
        .expect("app-base with file:write must rename folder");
    assert_eq!(renamed_by_app_base.old_relative_path, "notes");
    assert_eq!(renamed_by_app_base.new_relative_path, "journal");
    assert!(renamed_by_app_base.folders.contains(&"journal".to_owned()));
    assert!(vault_dir.join("journal/scratch.txt").is_file());
    assert!(!vault_dir.join("notes").exists());

    for denied_plugin in ["pdf", "app-log"] {
        assert!(
            matches!(
                core.plugin_rename_folder(denied_plugin, "journal", "notes"),
                Err(CoreError::Plugin(PluginError::PermissionDenied {
                    permission: "file:write"
                }))
            ),
            "plugin `{denied_plugin}` without file:write must be denied"
        );
    }
    assert!(matches!(
        core.plugin_rename_folder("missing-plugin", "journal", "notes"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.plugin_rename_folder("ext-writer", "journal", "notes"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");
    assert!(matches!(
        core.plugin_rename_folder("ext-reader", "journal", "notes"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));

    assert!(matches!(
        core.plugin_rename_folder("app-base", "journal", "archive"),
        Err(CoreError::FolderAlreadyExists)
    ));
    assert!(matches!(
        core.plugin_rename_folder("app-base", "journal", "README"),
        Err(CoreError::TargetPathIsFile)
    ));

    let renamed_by_ext = core
        .plugin_rename_folder("ext-writer", "journal", "entries")
        .expect("enabled ext-writer with file:write must rename folder");
    assert_eq!(renamed_by_ext.new_relative_path, "entries");
    assert!(vault_dir.join("entries/scratch.txt").is_file());

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn invalid_nom_save_open_validate_and_rebuild_parity() {
    let vault_dir = unique_temp_vault("invalid-nom-lifecycle");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = core_with_app_plugins();
    let initial = core
        .open_vault(vault_str, true)
        .expect("starter vault must open");
    let initial_count = initial.stats.entity_count;

    let broken_source =
        "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    broken_no_arg\n}\n";
    let pre_validation = core
        .validate_raw_nom(Some("Welcome to Stratomicon.nom"), broken_source)
        .expect("validate_raw_nom must succeed");
    assert!(!pre_validation.valid);
    let pre_diag = pre_validation
        .diagnostic
        .expect("Layer 1 syntax error must produce diagnostic");
    assert_eq!(pre_diag.code, "nom_missing_directive_argument");
    assert_eq!(pre_diag.start_line, 4);
    assert_eq!(pre_diag.end_line, 4);

    let invalid_save = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", broken_source)
        .expect("faulty .nom save must succeed");
    assert!(matches!(
        invalid_save,
        RawNomSaveResult::Invalid {
            ref diagnostic,
            ref raw_nom,
            ref relative_path,
            ref stats,
            ref title,
        } if relative_path == "Welcome to Stratomicon.nom"
            && title == "Welcome to Stratomicon"
            && raw_nom == broken_source
            && diagnostic.code == "nom_missing_directive_argument"
            && diagnostic.start_line == 4
            && stats.entity_count == initial_count - 1
    ));
    assert_eq!(
        fs::read_to_string(vault_dir.join("Welcome to Stratomicon.nom")).expect("read disk file"),
        broken_source,
        "faulty .nom bytes must be persisted unmodified on disk"
    );

    let listed = core.list_vault_files().expect("list_vault_files must work");
    let broken_entry = listed
        .iter()
        .find(|entry| entry.relative_path == "Welcome to Stratomicon.nom")
        .expect("invalid .nom file must appear in vault files");
    assert!(broken_entry.is_nom);
    assert!(broken_entry.entity_id.is_none());

    let opened_invalid = core
        .open_vault_file("Welcome to Stratomicon.nom", None)
        .expect("opening invalid .nom must return InvalidNom");
    assert!(matches!(
        opened_invalid,
        OpenedVaultFile::InvalidNom { ref diagnostic, ref raw_nom, .. }
            if diagnostic.code == "nom_missing_directive_argument" && raw_nom == broken_source
    ));

    let rebuilt_stats = core
        .rebuild_index()
        .expect("rebuild_index must skip invalid .nom");
    assert_eq!(rebuilt_stats.entity_count, initial_count - 1);
    let reopened = core
        .open_vault(vault_str, false)
        .expect("vault with invalid .nom must reopen cleanly");
    assert_eq!(reopened.stats, rebuilt_stats);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn invalid_nom_move_duplicate_id_fix_and_external_corruption_reconcile() {
    let vault_dir = unique_temp_vault("invalid-nom-repair");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = core_with_app_plugins();
    let initial = core
        .open_vault(vault_str, true)
        .expect("starter vault must open");
    let initial_count = initial.stats.entity_count;

    let _ = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", "BROKEN_SYNTAX\n")
        .expect("faulty .nom save must succeed");
    let moved_invalid = core
        .move_vault_file("Welcome to Stratomicon.nom", "Broken Welcome.nom")
        .expect("invalid .nom file must move cleanly");
    assert!(moved_invalid.is_nom);
    assert!(moved_invalid.entity_id.is_none());
    assert!(vault_dir.join("Broken Welcome.nom").is_file());

    let remaining_entities = core
        .list_entities(&EntityFilter::default())
        .expect("list valid entities");
    let other_entity_id = remaining_entities
        .first()
        .expect("at least one valid entity remains")
        .id
        .clone();
    let dup_source = format!(
        "NOM 1.0.0\n\ndocument {other_entity_id} 2026-12-06T12:00:00Z {{\n    doc_spec 0.1.0\n}}\n"
    );
    let dup_save = core
        .save_raw_nom_file("Broken Welcome.nom", &dup_source)
        .expect("duplicate ID raw save must persist and return Invalid");
    assert!(matches!(
        dup_save,
        RawNomSaveResult::Invalid { ref diagnostic, .. }
            if diagnostic.code == "duplicate_entity_id" && diagnostic.start_line == 3
    ));

    let fixed_source = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    doc_spec 0.1.0\n\n    heading b1hEd1 2026-12-06T12:00:00Z {\n        level 2\n        text \"Fixed\"\n    }\n}\n";
    let fixed_validation = core
        .validate_raw_nom(Some("Broken Welcome.nom"), fixed_source)
        .expect("validate fixed .nom");
    assert!(fixed_validation.valid, "valid .nom must pass Layer 1");
    assert!(fixed_validation.diagnostic.is_none());
    let valid_save = core
        .save_raw_nom_file("Broken Welcome.nom", fixed_source)
        .expect("fixed raw save must succeed");
    assert!(matches!(
        valid_save,
        RawNomSaveResult::Valid { ref detail }
            if detail.file.entity.id == "4wElC0mE1a" && detail.stats.entity_count == initial_count
    ));

    fs::write(vault_dir.join("Broken Welcome.nom"), "BROKEN_EXTERNAL")
        .expect("write external corruption");
    let reconcile = core
        .reconcile_external_file_change("Broken Welcome.nom", MutationSource::FileWatcher)
        .expect("reconcile corrupted .nom must not fail");
    assert!(matches!(
        reconcile,
        ExternalFileReconcileOutcome::FileChanged {
            change_kind: VaultFileChangeKind::Modified,
            ..
        }
    ));
    let reopened_after_external = core
        .open_vault_file("Broken Welcome.nom", None)
        .expect("corrupted file must open as InvalidNom");
    assert!(matches!(
        reopened_after_external,
        OpenedVaultFile::InvalidNom { .. }
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn editor_config_controls_raw_nom_auto_formatting_and_tab_width() {
    let vault_dir = unique_temp_vault("editor-format-options");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = core_with_app_plugins();
    let _ = core
        .open_vault(vault_str, true)
        .expect("starter vault must open");

    let editor_scope = ConfigScope::module("editor").expect("editor scope");
    let config_snapshot = core.get_config();
    assert_eq!(
        config_snapshot
            .document
            .get_bool(&editor_scope, "auto_format"),
        Some(true),
        "editor.auto_format must default to true"
    );
    assert_eq!(
        config_snapshot
            .document
            .get_bool(&editor_scope, "auto_indent"),
        Some(true),
        "editor.auto_indent must default to true"
    );
    assert_eq!(
        config_snapshot.document.get(&editor_scope, "tab_width"),
        Some(&ConfigValue::Integer(4)),
        "editor.tab_width must default to 4"
    );

    let messy_source = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0\ntext b1tXt1 2026-12-06T12:00:00Z {\nbody \"Hello {world} # not comment\"\n}\n}\n";
    let saved_default = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source)
        .expect("raw save with default auto_format must succeed");
    assert!(matches!(
        saved_default,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    doc_spec 0.1.0\n\n    text b1tXt1 2026-12-06T12:00:00Z {\n        body \"Hello {world} # not comment\"\n    }\n}\n"
    ));

    let _ = core
        .set_config_option(editor_scope.clone(), "tab_width", ConfigValue::Integer(2))
        .expect("setting editor.tab_width must succeed");
    let saved_two_spaces = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source)
        .expect("raw save with 2-space indent must succeed");
    assert!(matches!(
        saved_two_spaces,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n  doc_spec 0.1.0\n  text b1tXt1 2026-12-06T12:00:00Z {\n    body \"Hello {world} # not comment\"\n  }\n}\n"
    ));

    let commented_messy = "NOM 1.0.0\n\n# Header note\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0 # spec\n# Block note\ntext b1tXt1 2026-12-06T12:00:00Z {\nbody \"Keep comments\"\n}\n}\n";
    let saved_commented = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", commented_messy)
        .expect("commented raw save must succeed");
    assert!(matches!(
        saved_commented,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\n# Header note\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n  doc_spec 0.1.0 # spec\n  # Block note\n  text b1tXt1 2026-12-06T12:00:00Z {\n    body \"Keep comments\"\n  }\n}\n"
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn editor_config_disabling_auto_format_preserves_raw_source_and_clamps_tab_width() {
    let vault_dir = unique_temp_vault("editor-autoformat-off");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = core_with_app_plugins();
    let _ = core
        .open_vault(vault_str, true)
        .expect("starter vault must open");

    let editor_scope = ConfigScope::module("editor").expect("editor scope");
    let _ = core
        .set_config_option(
            editor_scope.clone(),
            "auto_format",
            ConfigValue::Bool(false),
        )
        .expect("disabling editor.auto_format must succeed");
    let custom_unformatted = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n  doc_spec   0.1.0\n\ttext b1tXt1 2026-12-06T12:00:00Z {\n\t\tbody \"Exact raw preserved\"\n\t}\n}\n";
    let saved_unformatted = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", custom_unformatted)
        .expect("raw save with auto_format disabled must succeed");
    assert!(matches!(
        saved_unformatted,
        RawNomSaveResult::Valid { ref detail } if detail.raw_nom == custom_unformatted
    ));
    assert_eq!(
        fs::read_to_string(vault_dir.join("Welcome to Stratomicon.nom")).expect("read disk file"),
        custom_unformatted
    );

    let _ = core
        .set_config_option(editor_scope.clone(), "auto_format", ConfigValue::Bool(true))
        .expect("re-enabling auto_format");
    let _ = core
        .set_config_option(editor_scope, "tab_width", ConfigValue::Integer(99))
        .expect("setting out-of-range tab_width");
    let messy_source =
        "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0\n}\n";
    let saved_clamped = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source)
        .expect("raw save with clamped tab_width must succeed");
    assert!(matches!(
        saved_clamped,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n        doc_spec 0.1.0\n}\n"
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

fn setup_plugin_permissions_vault(label: &str) -> Result<(PathBuf, CoreApi), String> {
    let vault_dir = unique_temp_vault(label);
    let config_file = vault_dir.join("config.nom");
    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let mock_external_src = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_config_path(&config_file)
        .map_err(|error| format!("config path: {error}"))?;
    core.configure_core_plugins_dir(&core_plugins)
        .map_err(|error| format!("core plugins: {error}"))?;
    let vault_path_str = vault_dir
        .to_str()
        .ok_or_else(|| String::from("non-utf8 vault path"))?;
    let _ = core
        .open_vault(vault_path_str, true)
        .map_err(|error| format!("open vault: {error}"))?;

    fs::write(vault_dir.join("notes.txt"), "hello world")
        .map_err(|error| format!("write notes.txt: {error}"))?;
    let vault_external_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("mock-external");
    copy_directory_tree(&mock_external_src, &vault_external_dir)
        .map_err(|error| format!("copy mock-external: {error}"))?;
    core.set_allow_external_plugins(true)
        .map_err(|error| format!("allow external plugins: {error}"))?;
    Ok((vault_dir, core))
}

#[test]
fn plugin_scoped_config_apis_enforce_core_module_ownership() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("plugin-scoped-config").expect("setup vault");
    let editor_scope = ConfigScope::module("editor").expect("editor scope");
    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    let plugins_scope = ConfigScope::module("plugins").expect("plugins scope");

    let editor_section = core
        .plugin_set_config_option(
            "app-base",
            &editor_scope,
            "tab_width",
            ConfigValue::Integer(2),
        )
        .expect("app-base must update editor section");
    assert_eq!(
        editor_section.get("tab_width"),
        Some(&ConfigValue::Integer(2))
    );
    assert!(matches!(
        core.plugin_set_config_option(
            "app-base",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(true)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "app-base",
            &plugins_scope,
            "allow_external",
            ConfigValue::Bool(false)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let logging_section = core
        .plugin_set_config_option(
            "app-log",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(true),
        )
        .expect("app-log must update logging section");
    assert_eq!(
        logging_section.get("enabled"),
        Some(&ConfigValue::Bool(true))
    );
    assert!(
        core.get_log_snapshot().enabled,
        "logging section update via app-log must immediately synchronize active logger"
    );
    assert!(matches!(
        core.plugin_set_config_option(
            "app-log",
            &editor_scope,
            "tab_width",
            ConfigValue::Integer(8)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    assert!(matches!(
        core.plugin_set_config_option("pdf", &editor_scope, "tab_width", ConfigValue::Integer(8)),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "mock-external",
            &editor_scope,
            "tab_width",
            ConfigValue::Integer(8)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "mock-external",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(false)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn plugin_scoped_file_and_sync_apis_enforce_manifest_permissions() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("plugin-scoped-files").expect("setup vault");

    assert!(core
        .plugin_read_vault_file_base64("pdf", "notes.txt")
        .is_ok());
    assert!(matches!(
        core.plugin_read_vault_file_base64("mock-external", "notes.txt"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:read"
        }))
    ));

    assert!(core
        .plugin_save_raw_text_file("app-base", "notes.txt", "updated")
        .is_ok());
    assert!(matches!(
        core.plugin_save_raw_text_file("pdf", "notes.txt", "blocked"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    assert!(matches!(
        core.plugin_save_raw_text_file("mock-external", "notes.txt", "blocked"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));

    assert!(core.plugin_get_sync_rules_for("pdf", "notes.txt").is_ok());
    assert!(matches!(
        core.plugin_get_sync_rules_for("app-base", "notes.txt"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "sync:rules"
        }))
    ));
    assert!(matches!(
        core.plugin_get_sync_rules_for("mock-external", "notes.txt"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "sync:rules"
        }))
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn active_plugin_rulesets_compile_strictly_while_active_and_remove_on_disable_or_close() {
    use stratomicon_core::ConfigTierPolicy;

    let workspace = unique_temp_vault("active-plugin-rulesets");
    let config_file = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");
    let vault_plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    copy_directory_tree(&mock_source, &vault_plugins_dir.join("mock-external"))
        .expect("copy mock-external");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("config init");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // External plugin starts inactive while allow_external is false -> ruleset must not compile.
    assert!(core.ruleset_registry().rulesets().is_empty());
    assert_eq!(
        core.plugin_config_tier_policy("mock-external", "config"),
        ConfigTierPolicy::Portable
    );

    // Enabling external plugins activates mock-external and compiles its rulesets/config.nom.
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");
    assert_eq!(core.ruleset_registry().rulesets().len(), 1);
    assert_eq!(
        core.ruleset_registry().rulesets()[0].namespace,
        "mock-external"
    );
    assert!(core
        .ruleset_registry()
        .all_block_rules()
        .iter()
        .any(|rule| rule.directive() == "mock-external_config"));

    // Disabling mock-external immediately recompiles without its ruleset.
    let _ = core
        .set_plugin_enabled("mock-external", false)
        .expect("disable mock-external");
    assert!(core.ruleset_registry().rulesets().is_empty());

    // Re-enabling restores the ruleset, and closing the vault removes it again.
    let _ = core
        .set_plugin_enabled("mock-external", true)
        .expect("re-enable mock-external");
    assert_eq!(core.ruleset_registry().rulesets().len(), 1);
    assert!(core.close_vault());
    assert!(core.ruleset_registry().rulesets().is_empty());

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_plugin_manifest_ruleset_from_spec_validates_all_repository_plugin_manifests() {
    use stratomicon_core::{EntityValidationStatus, RulesetOrigin};

    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..");
    let spec_text = fs::read_to_string(
        repo_root
            .join("docs")
            .join("specs")
            .join("strat-plugin-spec-0.3.0.md"),
    )
    .expect("read strat-plugin-spec-0.3.0.md");

    let section_marker = "### B.4 Core `plugin` Manifest Ruleset (`STRAT-RULESET 0.5.0`)";
    let section_start = spec_text
        .find(section_marker)
        .expect("Appendix B.4 heading must exist");
    let fence_start = spec_text[section_start..]
        .find("```text\n")
        .expect("Appendix B.4 fenced ruleset start must exist")
        + section_start
        + "```text\n".len();
    let fence_end = spec_text[fence_start..]
        .find("\n```")
        .expect("Appendix B.4 fenced ruleset end must exist")
        + fence_start;
    let manifest_ruleset_nom = &spec_text[fence_start..fence_end];

    let compiled =
        CoreApi::compile_ruleset_registry(&[(RulesetOrigin::Core, "core", manifest_ruleset_nom)])
            .expect("Appendix B.4 ruleset must parse as valid NOM Base 1.0.0")
            .expect("Appendix B.4 ruleset must compile cleanly under STRAT-RULESET 0.5.0");

    let manifest_paths = [
        repo_root.join("plugins/core/app-base/plugin.nom"),
        repo_root.join("plugins/core/app-log/plugin.nom"),
        repo_root.join("plugins/core/pdf/plugin.nom"),
        repo_root.join("plugins/examples/mock-external/plugin.nom"),
    ];
    for manifest_path in &manifest_paths {
        let raw_manifest = fs::read_to_string(manifest_path).expect("read repository plugin.nom");
        let report = CoreApi::validate_nom_with_registry(&raw_manifest, &compiled)
            .expect("repository plugin.nom must parse as valid NOM Base 1.0.0");
        assert!(
            matches!(report.entity_status, EntityValidationStatus::Matched { .. }),
            "manifest {} must match Core plugin entity_rule",
            manifest_path.display()
        );
        assert!(
            report.diagnostics.is_empty(),
            "manifest {} produced unexpected Layer 2 diagnostics: {:?}",
            manifest_path.display(),
            report.diagnostics
        );
    }
}

#[test]
fn create_vault_and_open_existing_vault_initialize_plugins_directory_without_empty_vault_config() {
    let workspace = unique_temp_vault("vault-scaffold-dirs");
    let config_file = workspace.join("device-config.nom");
    let parent_dir = workspace.join("vaults");
    fs::create_dir_all(&parent_dir).expect("create vaults parent directory");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("configure device config.nom");

    let created = core
        .create_vault(
            parent_dir.to_str().expect("utf8 parent path"),
            "FreshVault",
            false,
        )
        .expect("create new empty vault");
    let created_root = PathBuf::from(&created.vault.path);
    assert!(
        created_root.join(".stratomicon").is_dir(),
        "create_vault must initialize .stratomicon"
    );
    assert!(
        created_root.join(".stratomicon").join("plugins").is_dir(),
        "create_vault must initialize .stratomicon/plugins"
    );
    assert!(
        created_root
            .join(".stratomicon")
            .join("index.sqlite3")
            .is_file(),
        "create_vault must initialize disposable SQLite index"
    );
    assert!(
        !created_root
            .join(".stratomicon")
            .join("config.nom")
            .exists(),
        "create_vault must not fabricate an empty optional vault_shared config.nom"
    );

    let existing_folder = parent_dir.join("ExistingFolder");
    fs::create_dir_all(&existing_folder).expect("create existing folder");
    let opened = core
        .open_existing_vault(existing_folder.to_str().expect("utf8 existing folder"))
        .expect("open existing folder as vault");
    let opened_root = PathBuf::from(&opened.vault_path);
    assert!(
        opened_root.join(".stratomicon").join("plugins").is_dir(),
        "open_existing_vault must initialize .stratomicon/plugins"
    );
    assert!(
        !opened_root.join(".stratomicon").join("config.nom").exists(),
        "open_existing_vault must not fabricate an empty optional vault_shared config.nom"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn desktop_host_permissions_persist_hash_pinned_and_invalidate_on_package_change() {
    use stratomicon_core::PluginPermission;

    let workspace = unique_temp_vault("host-perm-pinning");
    let config_file = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsHo01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read system_fs:write os:launch\n\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/entry.js\"\n    }\n}\n",
    )
    .expect("write plugin.nom");
    fs::write(
        plugin_dir.join("ui").join("entry.js"),
        "export function activate() {}\n",
    )
    .expect("write plugin ui entry");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("configure config.nom");
    let vault_str = vault_dir.to_str().expect("utf8 vault path");
    let _ = core.open_vault(vault_str, false).expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    assert!(matches!(
        core.require_plugin_host_permission("files-host", PluginPermission::SystemFsRead),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired {
                permission: "system_fs:read"
            }
        ))
    ));
    assert!(matches!(
        core.set_plugin_host_permissions("files-host", &[PluginPermission::SystemFsTrash]),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "system_fs:trash"
        }))
    ));

    let approved = core
        .set_plugin_host_permissions(
            "files-host",
            &[PluginPermission::SystemFsWrite, PluginPermission::OsLaunch],
        )
        .expect("approving declared host permissions must succeed");
    assert_eq!(approved.risk_label, "High (Host access)");
    assert_eq!(
        approved.approved_host_permissions,
        vec![
            PluginPermission::OsLaunch,
            PluginPermission::SystemFsRead,
            PluginPermission::SystemFsWrite,
        ],
        "approving system_fs:write must imply system_fs:read"
    );
    assert!(core
        .require_plugin_host_permission("files-host", PluginPermission::SystemFsRead)
        .is_ok());
    assert!(core
        .require_plugin_host_permission("files-host", PluginPermission::SystemFsWrite)
        .is_ok());
    assert!(core
        .require_plugin_host_permission("files-host", PluginPermission::OsLaunch)
        .is_ok());

    let raw_config = fs::read_to_string(&config_file).expect("read config.nom");
    assert!(raw_config.contains("approved_permissions"));
    assert!(raw_config.contains("permissions_sha256"));

    // Reloading with identical package hash preserves approval.
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_config_path(&config_file)
        .expect("reload config");
    let _ = reloaded.open_vault(vault_str, false).expect("reopen vault");
    assert!(reloaded
        .require_plugin_host_permission("files-host", PluginPermission::SystemFsWrite)
        .is_ok());

    // Mutating plugin code invalidates pinned SHA-256 approval automatically on reload.
    fs::write(
        plugin_dir.join("ui").join("entry.js"),
        "export function activate() { /* modified */ }\n",
    )
    .expect("tamper plugin ui entry");
    let mut tampered = CoreApi::new(RuntimeMode::LocalVault);
    let _ = tampered
        .configure_config_path(&config_file)
        .expect("reload config after tamper");
    let _ = tampered
        .open_vault(vault_str, false)
        .expect("reopen vault after tamper");
    assert!(matches!(
        tampered.require_plugin_host_permission("files-host", PluginPermission::SystemFsRead),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired {
                permission: "system_fs:read"
            }
        ))
    ));

    let _ = fs::remove_dir_all(&workspace);
}

fn verify_vault_v1_folder_move_and_delete(
    core: &mut CoreApi,
    vault_dir: &std::path::Path,
    copied_entity_id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    assert!(matches!(
        core.plugin_move_folder("ext-writer", "notes", "notes/nested"),
        Err(CoreError::FolderMoveIntoSelf)
    ));
    let moved_folder = core.plugin_move_folder("ext-writer", "notes", "archive/moved-notes")?;
    assert_eq!(moved_folder.old_relative_path, "notes");
    assert_eq!(moved_folder.new_relative_path, "archive/moved-notes");
    assert_eq!(moved_folder.moved_entity_count, 1);
    assert_eq!(
        core.get_entity(copied_entity_id)?.relative_path,
        "archive/moved-notes/copied-doc.nom"
    );

    assert!(matches!(
        core.plugin_delete_folder("ext-writer", "archive/moved-notes", false),
        Err(CoreError::FolderNotEmpty)
    ));
    let deleted_folder = core.plugin_delete_folder("ext-writer", "archive/moved-notes", true)?;
    assert_eq!(deleted_folder.relative_path, "archive/moved-notes");
    assert_eq!(deleted_folder.deleted_entity_count, 1);
    assert!(!vault_dir.join("archive").join("moved-notes").exists());
    assert!(matches!(
        core.get_entity(copied_entity_id),
        Err(CoreError::EntityNotFound)
    ));

    let deleted_empty = core.plugin_delete_folder("ext-writer", "archive", false)?;
    assert_eq!(deleted_empty.deleted_entity_count, 0);
    assert!(!vault_dir.join("archive").exists());
    Ok(())
}

#[test]
fn vault_v1_metadata_and_plugin_copy_delete_move_mutations_enforce_file_write_and_index_sync() {
    let (workspace, vault_dir, mut core) =
        seed_move_permission_workspace("vault-v1-mutations").expect("seed workspace");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    let files = core.list_vault_files().expect("list vault files");
    let pdf_entry = files
        .iter()
        .find(|entry| entry.relative_path == "notes/report.pdf")
        .expect("report.pdf must be listed");
    assert_eq!(pdf_entry.mime_type, "application/pdf");
    assert!(!pdf_entry.is_hidden);
    assert!(pdf_entry.modified_at_ms.is_some());

    let first_nom = files
        .iter()
        .find(|entry| entry.is_nom && entry.entity_id.is_some())
        .expect("seeded .nom entity must be listed");
    let original_nom_path = first_nom.relative_path.clone();
    let original_entity_id = first_nom.entity_id.clone().expect("seeded .nom entity id");

    assert!(matches!(
        core.plugin_copy_vault_file("ext-reader", "notes/report.pdf", "archive/report-copy.pdf"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    assert!(matches!(
        core.plugin_delete_vault_file("ext-reader", "notes/scratch.txt"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    assert!(matches!(
        core.plugin_delete_folder("ext-reader", "archive", false),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    assert!(matches!(
        core.plugin_move_folder("ext-reader", "notes", "archive/notes"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));

    let copied_pdf = core
        .plugin_copy_vault_file("ext-writer", "notes/report.pdf", "archive/report-copy.pdf")
        .expect("file:write plugin must copy binary vault file");
    assert_eq!(copied_pdf.relative_path, "archive/report-copy.pdf");
    assert_eq!(copied_pdf.mime_type, "application/pdf");
    assert!(vault_dir.join("notes").join("report.pdf").is_file());
    assert!(vault_dir.join("archive").join("report-copy.pdf").is_file());

    let copied_nom = core
        .plugin_copy_vault_file("ext-writer", &original_nom_path, "notes/copied-doc.nom")
        .expect("file:write plugin must copy .nom file with fresh entity id");
    let copied_entity_id = copied_nom
        .entity_id
        .clone()
        .expect("copied .nom file must have an entity id");
    assert_ne!(copied_entity_id, original_entity_id);
    assert_eq!(
        core.get_entity(&copied_entity_id)
            .expect("copied entity must be indexed")
            .relative_path,
        "notes/copied-doc.nom"
    );
    assert!(matches!(
        core.plugin_copy_vault_file("ext-writer", "notes/report.pdf", "archive/report-copy.pdf"),
        Err(CoreError::TargetPathExists)
    ));

    let _ = core
        .plugin_delete_vault_file("ext-writer", "archive/report-copy.pdf")
        .expect("delete non-.nom file");
    assert!(!vault_dir.join("archive").join("report-copy.pdf").exists());

    verify_vault_v1_folder_move_and_delete(&mut core, &vault_dir, &copied_entity_id)
        .expect("folder move and delete verification must succeed");
    let _ = fs::remove_dir_all(&workspace);
}
