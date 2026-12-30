// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests verifying `CoreApi`'s single-vault state machine, clean vault teardown,
//! bounded domain event bus, replay/resync semantics, and external change reconciliation.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_core::{
    ArgumentToken, CoreApi, CoreError, CoreEvent, CoreEventEnvelope, CoreVaultPhase,
    CreateEntityRequest, EntityFilter, EventReplay, ExternalFileReconcileOutcome, FieldNode,
    LogLevel, LogSubsystem, MutationSource, Revision, RuntimeMode, SettingsBucket, SettingsScope,
    SettingsValue, SettingsWriteOptions, VaultFileChangeKind, LOCAL_SETTINGS_FILE_NAME,
    MAX_EVENT_SUBSCRIBERS, MAX_RETAINED_EVENTS,
};

static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "stratomicon-core-events-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ))
}

fn write_external_ui_plugin(vault_dir: &Path, plugin_id: &str) -> std::io::Result<()> {
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join(plugin_id);
    let ui_dir = plugin_dir.join("ui");
    fs::create_dir_all(&ui_dir)?;
    fs::write(
        plugin_dir.join("plugin.nom"),
        format!(
            "NOM 1.0.0\n\n\
             plugin 1sTaTeEv01 2026-12-06T00:00:00Z {{\n\
             \tplugin_spec 0.5.0\n\
             \tid {plugin_id}\n\
             \tname \"External {plugin_id}\"\n\
             \tversion 1.0.0\n\
             \tdescription \"Test external plugin.\"\n\
             \torigin external\n\
             \tui ui-main 2026-12-06T00:00:00Z {{\n\
             \t\tentry \"ui/index.js\"\n\
             \t}}\n\
             }}\n"
        ),
    )?;
    fs::write(ui_dir.join("index.js"), "export function activate() {}\n")
}

fn assert_vault_switch_event_order(events: &[CoreEventEnvelope]) {
    let switch_types: Vec<&'static str> = events
        .iter()
        .map(|envelope| envelope.event.event_type())
        .collect();
    let closing_pos = switch_types
        .iter()
        .position(|kind| *kind == "vault_closing");
    let closed_pos = switch_types.iter().position(|kind| *kind == "vault_closed");
    let opened_pos = switch_types.iter().position(|kind| *kind == "vault_opened");
    assert!(
        matches!(
            (closing_pos, closed_pos, opened_pos),
            (Some(closing), Some(closed), Some(opened)) if closing < closed && closed < opened
        ),
        "teardown events must complete before vault_opened: {switch_types:?}"
    );
}

#[test]
fn single_vault_state_machine_enforces_clean_teardown_and_epoch_progression() {
    let workspace = unique_temp_dir("state-machine");
    let settings_file = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let vault_one = workspace.join("vault-one");
    let vault_two = workspace.join("vault-two");
    fs::create_dir_all(&vault_one).expect("vault one dir");
    fs::create_dir_all(&vault_two).expect("vault two dir");
    write_external_ui_plugin(&vault_one, "ext-alpha").expect("write alpha");
    write_external_ui_plugin(&vault_two, "ext-beta").expect("write beta");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let settings = core
        .configure_settings_path(&settings_file)
        .expect("settings.json must initialize");
    assert_eq!(
        settings
            .effective
            .get_global_bool("server", "allow_remote_vault_switch"),
        Some(false)
    );
    assert_eq!(
        core.get_runtime_status().vault_state,
        CoreVaultPhase::Closed
    );
    assert_eq!(core.get_runtime_status().vault_epoch, 0);

    let observed: Arc<Mutex<Vec<CoreEventEnvelope>>> = Arc::new(Mutex::new(Vec::new()));
    let observed_clone = Arc::clone(&observed);
    let sub_id = core
        .subscribe_events(Arc::new(move |envelope| {
            if let Ok(mut guard) = observed_clone.lock() {
                guard.push(envelope.clone());
            }
        }))
        .expect("event subscription must succeed");

    let path_status = core
        .set_vault_path(vault_one.to_str().expect("utf8"))
        .expect("set_vault_path must succeed");
    assert_eq!(path_status.vault_state, CoreVaultPhase::PathConfigured);
    assert_eq!(path_status.vault_epoch, 0);

    let _ = core
        .with_mutation_source(MutationSource::Ui, |api| {
            api.open_vault(vault_one.to_str().expect("utf8"), true)
        })
        .expect("open vault one must succeed");
    let status_one = core.get_runtime_status();
    assert_eq!(status_one.vault_state, CoreVaultPhase::Open);
    assert_eq!(status_one.vault_epoch, 1);
    assert!(core.list_plugins().iter().any(|p| p.id == "ext-alpha"));

    observed.lock().expect("lock").clear();
    let _ = core
        .with_mutation_source(MutationSource::Api, |api| {
            api.open_vault(vault_two.to_str().expect("utf8"), true)
        })
        .expect("open vault two must succeed");

    let status_two = core.get_runtime_status();
    assert_eq!(status_two.vault_state, CoreVaultPhase::Open);
    assert!(status_two.vault_epoch > status_one.vault_epoch);
    assert!(!core.list_plugins().iter().any(|p| p.id == "ext-alpha"));
    assert!(core.list_plugins().iter().any(|p| p.id == "ext-beta"));
    assert_vault_switch_event_order(&observed.lock().expect("lock"));

    observed.lock().expect("lock").clear();
    assert!(core.close_vault());
    assert!(!core.close_vault());
    let closed_status = core.get_runtime_status();
    assert_eq!(closed_status.vault_state, CoreVaultPhase::Closed);
    assert!(closed_status.vault_path.is_none());
    assert!(closed_status.vault_epoch > status_two.vault_epoch);
    assert!(!core.list_plugins().iter().any(|p| p.id == "ext-beta"));
    assert!(matches!(
        core.list_entities(&EntityFilter::default()),
        Err(CoreError::VaultNotOpen)
    ));
    let close_types: Vec<&'static str> = observed
        .lock()
        .expect("lock")
        .iter()
        .map(|envelope| envelope.event.event_type())
        .collect();
    assert!(close_types.contains(&"vault_closing"));
    assert!(close_types.contains(&"vault_closed"));
    assert!(close_types.contains(&"plugins_changed"));

    assert!(core.unsubscribe_events(sub_id));
    assert!(!core.unsubscribe_events(sub_id));
    let _ = fs::remove_dir_all(&workspace);
}

fn assert_mutation_events(events: &[CoreEventEnvelope], entity_id: &str) {
    assert!(events.iter().any(|env| {
        env.source == MutationSource::Api
            && matches!(
                &env.event,
                CoreEvent::EntityCreated {
                    block_count: Some(0),
                    entity_directive,
                    entity_id: id,
                    modified: Some(_),
                    relative_path,
                    revision: Some(_),
                    title,
                } if id == entity_id
                    && entity_directive == "record"
                    && relative_path == "notes/reactive.nom"
                    && title == "reactive"
            )
    }));
    assert!(events.iter().any(|env| {
        env.source == MutationSource::Mcp
            && matches!(
                &env.event,
                CoreEvent::EntityUpdated {
                    block_count: Some(_),
                    entity_directive,
                    entity_id: id,
                    modified: Some(_),
                    relative_path,
                    revision: Some(_),
                    title,
                } if id == entity_id
                    && entity_directive == "record"
                    && relative_path == "notes/reactive.nom"
                    && title == "reactive"
            )
    }));
    assert!(events.iter().any(|env| {
        matches!(
            &env.event,
            CoreEvent::EntityMoved {
                entity_id: id,
                old_relative_path,
                new_relative_path,
                title,
            } if id == entity_id
                && old_relative_path == "notes/reactive.nom"
                && new_relative_path == "archive/reactive.nom"
                && title == "reactive"
        )
    }));
    assert!(events.iter().any(|env| {
        matches!(
            &env.event,
            CoreEvent::EntityDeleted {
                entity_id: id,
                relative_path,
            } if id == entity_id && relative_path == "archive/reactive.nom"
        )
    }));
    assert!(events.iter().any(|env| {
        matches!(
            &env.event,
            CoreEvent::FolderCreated { relative_path } if relative_path == "inbox/daily"
        )
    }));
    assert!(events.iter().any(|env| {
        env.source == MutationSource::Ui
            && matches!(
                &env.event,
                CoreEvent::FolderRenamed {
                    new_relative_path,
                    old_relative_path,
                } if old_relative_path == "inbox/daily"
                    && new_relative_path == "inbox/journal"
            )
    }));
    assert_eq!(
        events
            .iter()
            .filter(|env| matches!(&env.event, CoreEvent::FolderRenamed { .. }))
            .count(),
        1,
        "no-op folder rename must not emit a duplicate FolderRenamed event"
    );
    assert!(events.iter().any(|env| {
        matches!(
            &env.event,
            CoreEvent::VaultFileChanged {
                change_kind: VaultFileChangeKind::Modified,
                relative_path,
                revision: Some(_),
            } if relative_path == "scratch.txt"
        )
    }));
    assert!(events.iter().any(|env| {
        env.source == MutationSource::Ui
            && matches!(
                &env.event,
                CoreEvent::VaultFileMoved {
                    new_relative_path,
                    old_relative_path,
                } if old_relative_path == "scratch.txt"
                    && new_relative_path == "inbox/journal/scratch-renamed.txt"
            )
    }));
    assert!(events
        .iter()
        .any(|env| matches!(&env.event, CoreEvent::IndexRebuilt { .. })));
    assert!(events
        .iter()
        .any(|env| matches!(&env.event, CoreEvent::SettingsChanged { .. })));
    assert!(events
        .iter()
        .any(|env| matches!(&env.event, CoreEvent::LogsUpdated { .. })));
    assert!(events
        .iter()
        .any(|env| matches!(&env.event, CoreEvent::LogsCleared)));
}

#[test]
fn mutations_emit_typed_events_with_source_attribution() {
    let vault_dir = unique_temp_dir("mutations");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), true)
        .expect("open vault");

    let recorded: Arc<Mutex<Vec<CoreEventEnvelope>>> = Arc::new(Mutex::new(Vec::new()));
    let recorded_clone = Arc::clone(&recorded);
    let _sub = core
        .subscribe_events(Arc::new(move |envelope| {
            if let Ok(mut guard) = recorded_clone.lock() {
                guard.push(envelope.clone());
            }
        }))
        .expect("subscribe");

    let created = core
        .with_mutation_source(MutationSource::Api, |api| {
            api.create_entity(&CreateEntityRequest {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "record".to_owned(),
                fields: Vec::new(),
                relative_path: Some("notes/reactive.nom".to_owned()),
                title: "Reactive Note".to_owned(),
            })
        })
        .expect("create entity");
    let saved = core
        .with_mutation_source(MutationSource::Mcp, |api| {
            let mut updated_file = created.file.clone();
            updated_file.entity.fields.push(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString("reactive".to_owned())],
                name: "tags".to_owned(),
                span: None,
            });
            api.save_entity(&updated_file, &created.revision)
        })
        .expect("save entity");
    let _ = core
        .with_mutation_source(MutationSource::Api, |api| {
            api.move_entity(
                &created.file.entity.id,
                "archive/reactive.nom",
                Some(&saved.revision),
            )
        })
        .expect("move entity");
    let _ = core
        .with_mutation_source(MutationSource::Ui, |api| api.create_folder("inbox/daily"))
        .expect("create folder");
    let _ = core
        .with_mutation_source(MutationSource::Ui, |api| {
            api.rename_folder("inbox/daily", "journal")
        })
        .expect("rename folder");
    let _ = core
        .with_mutation_source(MutationSource::Ui, |api| {
            api.rename_folder("inbox/journal", "journal")
        })
        .expect("no-op rename folder");
    fs::write(vault_dir.join("scratch.txt"), "hello").expect("seed raw text file");
    let scratch_rev = Revision::from_bytes(b"hello");
    let _ = core
        .with_mutation_source(MutationSource::Api, |api| {
            api.save_raw_text_file("scratch.txt", "hello world", scratch_rev.as_str())
        })
        .expect("update raw text");
    let _ = core
        .with_mutation_source(MutationSource::Ui, |api| {
            api.move_vault_file("scratch.txt", "inbox/journal/scratch-renamed.txt", None)
        })
        .expect("move raw text file");
    let _ = core
        .with_mutation_source(MutationSource::Api, |api| {
            api.delete_entity(&created.file.entity.id, None)
        })
        .expect("delete entity");
    let _ = core
        .with_mutation_source(MutationSource::Core, CoreApi::rebuild_index)
        .expect("rebuild index");
    let _ = core
        .settings_set(
            &SettingsScope::global("logging").expect("scope"),
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable logging");
    let _ = core.log_event(
        LogLevel::Info,
        LogSubsystem::Core,
        "test.reactive.log",
        &BTreeMap::new(),
        Some("Log entry"),
    );
    let _ = core.clear_logs().expect("clear logs");

    let events = recorded.lock().expect("lock").clone();
    assert_mutation_events(&events, &created.file.entity.id);
    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn external_file_reconciliation_indexes_and_emits_sync_and_watcher_events() {
    let vault_dir = unique_temp_dir("reconcile");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), true)
        .expect("open vault");

    let recorded: Arc<Mutex<Vec<CoreEventEnvelope>>> = Arc::new(Mutex::new(Vec::new()));
    let recorded_clone = Arc::clone(&recorded);
    let _sub = core
        .subscribe_events(Arc::new(move |envelope| {
            if let Ok(mut guard) = recorded_clone.lock() {
                guard.push(envelope.clone());
            }
        }))
        .expect("subscribe");

    let synced_path = vault_dir.join("Synced Note.nom");
    fs::write(
        &synced_path,
        "NOM 1.0.0\n\nrecord 9sYnCeD001 2026-12-06T12:00:00Z {\n    state active\n}\n",
    )
    .expect("write external nom");
    let create_outcome = core
        .reconcile_external_file_change("Synced Note.nom", MutationSource::Sync)
        .expect("reconcile external create");
    assert!(matches!(
        create_outcome,
        ExternalFileReconcileOutcome::EntityCreated { .. }
    ));
    let synced_entity = core
        .get_entity("9sYnCeD001")
        .expect("synced entity must load");
    assert_eq!(synced_entity.title, "Synced Note");

    fs::write(
        &synced_path,
        "NOM 1.0.0\n\nrecord 9sYnCeD001 2026-12-06T12:01:00Z {\n    state active\n    tags \"v2\"\n}\n",
    )
    .expect("modify external nom");
    let update_outcome = core
        .reconcile_external_file_change("Synced Note.nom", MutationSource::FileWatcher)
        .expect("reconcile external modify");
    assert!(matches!(
        update_outcome,
        ExternalFileReconcileOutcome::EntityUpdated { .. }
    ));

    fs::remove_file(&synced_path).expect("remove external nom");
    let delete_outcome = core
        .reconcile_external_file_change("Synced Note.nom", MutationSource::FileWatcher)
        .expect("reconcile external delete");
    assert!(matches!(
        delete_outcome,
        ExternalFileReconcileOutcome::EntityDeleted { .. }
    ));
    assert!(matches!(
        core.get_entity("9sYnCeD001"),
        Err(CoreError::EntityNotFound)
    ));

    let events = recorded.lock().expect("lock").clone();
    assert!(events.iter().any(|env| {
        env.source == MutationSource::Sync
            && matches!(
                &env.event,
                CoreEvent::EntityCreated { entity_id, .. } if entity_id == "9sYnCeD001"
            )
    }));
    assert!(events.iter().any(|env| {
        env.source == MutationSource::FileWatcher
            && matches!(
                &env.event,
                CoreEvent::EntityUpdated { entity_id, .. } if entity_id == "9sYnCeD001"
            )
    }));
    assert!(events.iter().any(|env| {
        env.source == MutationSource::FileWatcher
            && matches!(
                &env.event,
                CoreEvent::EntityDeleted { entity_id, .. } if entity_id == "9sYnCeD001"
            )
    }));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn event_bus_enforces_replay_bounds_and_subscriber_capacity() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);

    let mut subscription_ids = Vec::with_capacity(MAX_EVENT_SUBSCRIBERS);
    for _ in 0..MAX_EVENT_SUBSCRIBERS {
        let id = core
            .subscribe_events(Arc::new(|_| {}))
            .expect("subscriptions up to MAX_EVENT_SUBSCRIBERS must succeed");
        subscription_ids.push(id);
    }
    assert!(matches!(
        core.subscribe_events(Arc::new(|_| {})),
        Err(CoreError::EventSubscriberLimitExceeded {
            max_subscribers: MAX_EVENT_SUBSCRIBERS
        })
    ));
    for id in subscription_ids {
        assert!(core.unsubscribe_events(id));
    }

    let scope = SettingsScope::global("global").expect("scope");
    let total_events = MAX_RETAINED_EVENTS + 5;
    for index in 0..total_events {
        let theme = if index % 2 == 0 { "dark" } else { "light" };
        let _ = core
            .settings_set(
                &scope,
                "theme",
                SettingsValue::String(theme.to_owned()),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("settings update");
    }

    let current_seq = core.current_event_seq();
    assert_eq!(current_seq, total_events as u64);

    assert!(matches!(
        core.events_since(current_seq),
        EventReplay::Events(ref list) if list.is_empty()
    ));
    assert!(matches!(
        core.events_since(current_seq + 1),
        EventReplay::ResyncRequired { .. }
    ));

    let exact_boundary = current_seq - (MAX_RETAINED_EVENTS as u64);
    assert!(matches!(
        core.events_since(exact_boundary),
        EventReplay::Events(ref list)
            if list.len() == MAX_RETAINED_EVENTS
                && list[0].seq == exact_boundary + 1
                && list[list.len() - 1].seq == current_seq
    ));
    assert!(matches!(
        core.events_since(exact_boundary - 1),
        EventReplay::ResyncRequired { .. }
    ));
}

#[test]
fn logs_updated_event_reports_accurate_warning_and_error_counts() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let _ = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable diagnostic logging");

    let observed = Arc::new(Mutex::new(Vec::new()));
    let observed_handle = Arc::clone(&observed);
    let _subscription = core
        .subscribe_events(Arc::new(move |envelope| {
            if let Ok(mut guard) = observed_handle.lock() {
                guard.push(envelope.clone());
            }
        }))
        .expect("subscribe events");

    let empty_fields = std::collections::BTreeMap::new();
    assert!(core.log_event(
        LogLevel::Warn,
        LogSubsystem::Core,
        "test.warning",
        &empty_fields,
        Some("Sample warning"),
    ));
    assert!(core.log_event(
        LogLevel::Error,
        LogSubsystem::Index,
        "test.error",
        &empty_fields,
        Some("Sample error"),
    ));
    assert!(core.log_event(
        LogLevel::Crash,
        LogSubsystem::Core,
        "test.crash",
        &empty_fields,
        Some("Sample crash"),
    ));

    let events = observed.lock().expect("lock observed").clone();
    let log_events: Vec<_> = events
        .iter()
        .filter_map(|envelope| match envelope.event {
            CoreEvent::LogsUpdated {
                crash_count,
                error_count,
                revision,
                total_entries,
                warning_count,
            } => Some((
                crash_count,
                error_count,
                revision,
                total_entries,
                warning_count,
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        log_events.len(),
        3,
        "must emit one LogsUpdated per log entry"
    );
    assert!(
        log_events[0].4 >= 1 && log_events[0].0 == 0,
        "LogsUpdated after LogLevel::Warn must report warning_count >= 1 and crash_count == 0, got {:?}",
        log_events[0]
    );
    assert!(
        log_events[1].1 >= 1 && log_events[1].4 >= 1 && log_events[1].0 == 0,
        "LogsUpdated after LogLevel::Error must report error_count >= 1, warning_count >= 1, crash_count == 0, got {:?}",
        log_events[1]
    );
    assert!(
        log_events[2].0 >= 1 && log_events[2].1 >= 2,
        "LogsUpdated after LogLevel::Crash must report crash_count >= 1 and error_count >= 2, got {:?}",
        log_events[2]
    );
}

#[test]
fn with_mutation_source_restores_active_source_after_unwinding_panic() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let panic_outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        core.with_mutation_source(MutationSource::Mcp, |_api| {
            std::panic::resume_unwind(Box::new("simulated unwinding panic inside scoped mutation"));
        });
    }));
    assert!(panic_outcome.is_err(), "expected simulated panic");

    let vault_dir = unique_temp_dir("source-restore-after-panic");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("open vault after caught panic");
    let events = match core.events_since(0) {
        EventReplay::Events(list) => list,
        EventReplay::ResyncRequired { .. } => Vec::new(),
    };
    assert!(
        !events.is_empty(),
        "expected VaultOpened event after open_vault"
    );
    assert_eq!(
        events[0].source,
        MutationSource::Core,
        "active_source must be restored to MutationSource::Core after panic unwind"
    );

    // Also verify unwind triggered by a panicking event subscriber restores active_source.
    let sub_id = core
        .subscribe_events(Arc::new(|_envelope| {
            std::panic::resume_unwind(Box::new("simulated subscriber panic"));
        }))
        .expect("subscribe panicking callback");
    let seq_before = core.current_event_seq();
    let subscriber_panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        core.emit_system_fs_changed(
            "w1".to_owned(),
            "a.nom".to_owned(),
            "modified".to_owned(),
            Some("files-host".to_owned()),
        );
    }));
    assert!(subscriber_panic.is_err(), "expected subscriber panic");
    assert!(core.unsubscribe_events(sub_id));

    assert!(core.close_vault());
    let post_events = match core.events_since(seq_before) {
        EventReplay::Events(list) => list,
        EventReplay::ResyncRequired { .. } => Vec::new(),
    };
    let closed_event = post_events
        .iter()
        .find(|envelope| matches!(envelope.event, CoreEvent::VaultClosed { .. }))
        .expect("expected VaultClosed event");
    assert_eq!(
        closed_event.source,
        MutationSource::Core,
        "active_source must not remain stuck at FileWatcher after subscriber panic"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn external_reconcile_short_circuits_unchanged_nom_and_preserves_moves_folders_and_rescans() {
    use stratomicon_core::{ExternalVaultChangeBatch, MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS};

    let workspace = unique_temp_dir("external-reconcile-batch");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_path)
        .expect("configure settings");
    assert!(core.vault_watch_target().is_none());

    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let initial_target = core.vault_watch_target().expect("open vault watch target");
    assert!(initial_target.watch_enabled, "watch_enabled defaults true");
    assert!(!initial_target.sync_in_progress);

    // 1. Revision-gated idempotency: unchanged .nom bytes produce Unchanged and zero new events.
    let raw_v1 = "NOM 1.0.0\n\ndocument 3iDeMp0t01 2026-12-29T10:00:00Z {\n}\n";
    let alpha_path = vault_dir.join("Alpha.nom");
    fs::write(&alpha_path, raw_v1).expect("write Alpha.nom");
    let created = core
        .reconcile_external_file_change("Alpha.nom", MutationSource::FileWatcher)
        .expect("initial create");
    assert!(matches!(
        created,
        ExternalFileReconcileOutcome::EntityCreated { .. }
    ));

    let seq_after_create = core.current_event_seq();
    let repeated = core
        .reconcile_external_file_change("Alpha.nom", MutationSource::FileWatcher)
        .expect("idempotent repeat");
    assert_eq!(
        repeated,
        ExternalFileReconcileOutcome::Unchanged,
        "identical on-disk bytes must short-circuit without re-upserting SQLite"
    );
    assert_eq!(
        core.current_event_seq(),
        seq_after_create,
        "unchanged .nom reconcile must emit zero redundant CoreEvents"
    );

    // 2. Move-preserving batch ordering: existing file reconciled before deleted old path -> EntityMoved.
    let renamed_path = vault_dir.join("Beta.nom");
    fs::rename(&alpha_path, &renamed_path).expect("rename Alpha -> Beta");
    let seq_before_move = core.current_event_seq();
    let move_report = core
        .reconcile_external_changes(
            &ExternalVaultChangeBatch {
                created_folders: Vec::new(),
                deleted_folders: Vec::new(),
                file_paths: vec!["Alpha.nom".to_owned(), "Beta.nom".to_owned()],
                rescan_vault: false,
            },
            MutationSource::FileWatcher,
        )
        .expect("reconcile external move batch");
    assert_eq!(move_report.entities_moved, 1);
    assert_eq!(move_report.entities_deleted, 0);
    assert_eq!(move_report.unchanged, 1);
    let move_events = match core.events_since(seq_before_move) {
        EventReplay::Events(list) => list,
        EventReplay::ResyncRequired { .. } => Vec::new(),
    };
    assert_eq!(
        move_events.len(),
        1,
        "external rename must emit one EntityMoved without spurious EntityDeleted"
    );
    assert!(matches!(
        &move_events[0].event,
        CoreEvent::EntityMoved {
            entity_id,
            old_relative_path,
            new_relative_path,
            ..
        } if entity_id == "3iDeMp0t01"
            && old_relative_path == "Alpha.nom"
            && new_relative_path == "Beta.nom"
    ));

    // 3. External folder create and folder delete with indexed children cleanup.
    let nested_dir = vault_dir.join("Projects").join("Q4");
    fs::create_dir_all(&nested_dir).expect("create nested dir");
    let nested_note = nested_dir.join("Plan.nom");
    fs::write(
        &nested_note,
        "NOM 1.0.0\n\ndocument 4pLaN00001 2026-12-29T10:01:00Z {\n}\n",
    )
    .expect("write nested note");
    let create_folder_report = core
        .reconcile_external_changes(
            &ExternalVaultChangeBatch {
                created_folders: vec!["Projects/Q4".to_owned()],
                deleted_folders: Vec::new(),
                file_paths: vec!["Projects/Q4/Plan.nom".to_owned()],
                rescan_vault: false,
            },
            MutationSource::FileWatcher,
        )
        .expect("reconcile folder + file create");
    assert_eq!(create_folder_report.folders_created, 1);
    assert_eq!(create_folder_report.entities_created, 1);

    fs::remove_dir_all(vault_dir.join("Projects")).expect("remove Projects subtree");
    let seq_before_folder_del = core.current_event_seq();
    let delete_folder_report = core
        .reconcile_external_changes(
            &ExternalVaultChangeBatch {
                created_folders: Vec::new(),
                deleted_folders: vec!["Projects".to_owned()],
                file_paths: Vec::new(),
                rescan_vault: false,
            },
            MutationSource::FileWatcher,
        )
        .expect("reconcile deleted folder");
    assert_eq!(delete_folder_report.entities_deleted, 1);
    assert_eq!(delete_folder_report.folders_deleted, 1);
    assert!(matches!(
        core.get_entity("4pLaN00001"),
        Err(CoreError::EntityNotFound)
    ));
    let folder_del_events = match core.events_since(seq_before_folder_del) {
        EventReplay::Events(list) => list,
        EventReplay::ResyncRequired { .. } => Vec::new(),
    };
    assert!(folder_del_events.iter().any(|env| matches!(
        &env.event,
        CoreEvent::FolderDeleted { relative_path } if relative_path == "Projects"
    )));

    // 4. Speculative rescan (force_emit_event = false) emits zero events when unchanged, and
    // bulk burst exceeding MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS escalates to IndexRebuilt.
    let seq_before_noop_rescan = core.current_event_seq();
    let noop_rescan = core
        .reconcile_external_vault_rescan(MutationSource::FileWatcher, false)
        .expect("noop rescan");
    assert!(!noop_rescan.rescan_performed);
    assert_eq!(core.current_event_seq(), seq_before_noop_rescan);

    fs::write(
        vault_dir.join("BulkAdded.nom"),
        "NOM 1.0.0\n\ndocument 5bUlKaDd01 2026-12-29T10:02:00Z {\n}\n",
    )
    .expect("write BulkAdded.nom");
    let overflow_paths: Vec<String> = (0..=MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS)
        .map(|index| format!("bulk_{index}.nom"))
        .collect();
    let seq_before_bulk = core.current_event_seq();
    let bulk_report = core
        .reconcile_external_changes(
            &ExternalVaultChangeBatch {
                created_folders: Vec::new(),
                deleted_folders: Vec::new(),
                file_paths: overflow_paths,
                rescan_vault: false,
            },
            MutationSource::FileWatcher,
        )
        .expect("bulk rescan escalation");
    assert!(bulk_report.rescan_performed);
    assert!(
        core.get_entity("5bUlKaDd01").is_ok(),
        "bulk rescan must index newly discovered .nom files"
    );
    let bulk_events = match core.events_since(seq_before_bulk) {
        EventReplay::Events(list) => list,
        EventReplay::ResyncRequired { .. } => Vec::new(),
    };
    assert_eq!(bulk_events.len(), 1);
    assert!(matches!(
        bulk_events[0].event,
        CoreEvent::IndexRebuilt { .. }
    ));

    // 5. Nested external folder deletions deduplicate child entity reconciliation.
    fs::create_dir_all(vault_dir.join("parent").join("child")).expect("create nested dirs");
    fs::write(
        vault_dir.join("parent/child/Nested.nom"),
        "NOM 1.0.0\n\ndocument 6nEsTeD001 2026-12-29T10:15:00Z {\n}\n",
    )
    .expect("write Nested.nom");
    let _ = core
        .reconcile_external_file_change("parent/child/Nested.nom", MutationSource::FileWatcher)
        .expect("index Nested.nom");
    fs::remove_dir_all(vault_dir.join("parent")).expect("remove nested dirs");
    let nested_delete_report = core
        .reconcile_external_changes(
            &ExternalVaultChangeBatch {
                created_folders: Vec::new(),
                deleted_folders: vec!["parent".to_owned(), "parent/child".to_owned()],
                file_paths: Vec::new(),
                rescan_vault: false,
            },
            MutationSource::FileWatcher,
        )
        .expect("reconcile nested deleted folders");
    assert_eq!(
        nested_delete_report.entities_deleted, 1,
        "nested folder deletions must count and delete each child entity once"
    );
    assert!(core.get_entity("6nEsTeD001").is_err());

    // 6. Non-.nom symlinks pointing outside the vault emit zero events (fail closed as Unchanged).
    #[cfg(unix)]
    {
        let outside_file = workspace.join("outside-secret.txt");
        fs::write(&outside_file, "outside").expect("write outside file");
        std::os::unix::fs::symlink(&outside_file, vault_dir.join("escape.txt"))
            .expect("create non-nom symlink");
        let seq_before_symlink = core.current_event_seq();
        let outcome = core
            .reconcile_external_file_change("escape.txt", MutationSource::FileWatcher)
            .expect("symlink reconcile fails closed");
        assert_eq!(outcome, ExternalFileReconcileOutcome::Unchanged);
        assert_eq!(
            core.current_event_seq(),
            seq_before_symlink,
            "non-.nom symlink must never emit a fake VaultFileChanged event"
        );
    }

    // 7. Per-vault app.vault_watch_enabled override persists cleanly in vault_local.
    let _ = core
        .settings_set(
            &SettingsScope::global("app").expect("app scope"),
            "vault_watch_enabled",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        )
        .expect("disable vault_watch_enabled for active vault");
    assert!(
        !core
            .vault_watch_target()
            .expect("target after disable")
            .watch_enabled
    );

    let _ = fs::remove_dir_all(&workspace);
}
