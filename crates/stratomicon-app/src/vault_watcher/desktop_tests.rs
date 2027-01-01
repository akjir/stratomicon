// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Live desktop filesystem watcher tests verifying `notify` integration, self-write echo
//! suppression, exclusion/hidden-dir isolation, bulk burst escalation, sync deferral, config
//! toggling, and synchronous teardown.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use stratomicon_core::{
    ConfigureWebDavSyncRequest, CoreError, CoreEvent, CoreEventEnvelope, MutationSource,
    RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
    WebDavSyncMode, LOCAL_SETTINGS_FILE_NAME, MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS,
    VAULT_SHARED_SETTINGS_FILE_NAME,
};
use stratomicon_protocol::{CoreBridge, CreateEntityRequestDto};

use super::VaultWatcherRuntime;

static WATCHER_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

const BURST_TEST_DEBOUNCE: Duration = Duration::from_millis(300);
const POLL_INTERVAL: Duration = Duration::from_millis(5);
const TEST_DEBOUNCE: Duration = Duration::from_millis(15);
const WAIT_TIMEOUT: Duration = Duration::from_secs(5);

struct WatcherTestHarness {
    bridge: CoreBridge,
    recorded: Arc<Mutex<Vec<CoreEventEnvelope>>>,
    vault_dir: PathBuf,
    watcher: Arc<VaultWatcherRuntime>,
    workspace: PathBuf,
}

fn unique_temp_dir(tag: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let sequence = WATCHER_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let directory = std::env::temp_dir().join(format!(
        "stratomicon-vault-watch-{tag}-{}-{nanos}-{sequence}",
        std::process::id()
    ));
    fs::create_dir_all(&directory)?;
    Ok(directory)
}

fn wait_until(timeout: Duration, mut predicate: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if predicate() {
            return true;
        }
        thread::sleep(POLL_INTERVAL);
    }
    predicate()
}

fn assert_condition_holds(duration: Duration, mut predicate: impl FnMut() -> bool, message: &str) {
    let deadline = Instant::now() + duration;
    while Instant::now() < deadline {
        assert!(predicate(), "{message}");
        thread::sleep(POLL_INTERVAL);
    }
    assert!(predicate(), "{message}");
}

fn assert_no_file_watcher_events_for(
    recorded: &Arc<Mutex<Vec<CoreEventEnvelope>>>,
    start_index: usize,
    duration: Duration,
    message: &str,
) {
    let deadline = Instant::now() + duration;
    loop {
        let lock_result = recorded.lock();
        assert!(lock_result.is_ok(), "recorded event mutex poisoned");
        if let Ok(events) = lock_result {
            let leaked: Vec<CoreEventEnvelope> = events
                .iter()
                .skip(start_index)
                .filter(|env| env.source == MutationSource::FileWatcher)
                .cloned()
                .collect();
            assert!(leaked.is_empty(), "{message}: {leaked:?}");
        }
        if Instant::now() >= deadline {
            break;
        }
        thread::sleep(POLL_INTERVAL);
    }
}

fn open_test_vault_with_watcher(
    tag: &str,
) -> Result<WatcherTestHarness, Box<dyn std::error::Error>> {
    open_test_vault_with_debounce(tag, TEST_DEBOUNCE)
}

fn open_test_vault_with_debounce(
    tag: &str,
    debounce: Duration,
) -> Result<WatcherTestHarness, Box<dyn std::error::Error>> {
    let workspace = unique_temp_dir(tag)?;
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir)?;

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let _ = bridge.configure_settings_path(&settings_path)?;
    let watcher = VaultWatcherRuntime::new_with_debounce(&bridge, debounce);
    let recorded = Arc::new(Mutex::new(Vec::<CoreEventEnvelope>::new()));
    let recorded_clone = Arc::clone(&recorded);
    let _ = bridge.subscribe_events(Arc::new(move |envelope| {
        if let Ok(mut list) = recorded_clone.lock() {
            list.push(envelope.clone());
        }
    }))?;

    let vault_path_str = vault_dir
        .to_str()
        .ok_or_else(|| std::io::Error::other("non-utf8 temp vault path"))?;
    let _ = bridge.open_vault(vault_path_str, false)?;
    assert!(
        wait_until(WAIT_TIMEOUT, || watcher.is_watching()),
        "vault watcher must attach immediately after open_vault"
    );
    Ok(WatcherTestHarness {
        bridge,
        recorded,
        vault_dir,
        watcher,
        workspace,
    })
}

#[test]
fn live_watcher_reconciles_external_create_modify_move_delete_and_folders() {
    let WatcherTestHarness {
        bridge,
        recorded,
        vault_dir,
        watcher,
        workspace,
    } = open_test_vault_with_watcher("crud-move-folders").expect("open watcher harness");

    // 1. External .nom create in root.
    let alpha_path = vault_dir.join("Alpha.nom");
    fs::write(
        &alpha_path,
        "NOM 1.0.0\n\ndocument 8wAtCh0001 2026-12-29T11:00:00Z {\n}\n",
    )
    .expect("write Alpha.nom");
    assert!(
        wait_until(WAIT_TIMEOUT, || { bridge.get_entity("8wAtCh0001").is_ok() }),
        "watcher must automatically index externally created .nom file"
    );

    // 2. External atomic temp-file rename modifying Alpha.nom.
    let temp_file = vault_dir.join(".Alpha.nom.tmp");
    fs::write(
        &temp_file,
        "NOM 1.0.0\n\ndocument 8wAtCh0001 2026-12-29T11:01:00Z {\n    tags \"live\"\n}\n",
    )
    .expect("write temp file");
    fs::rename(&temp_file, &alpha_path).expect("atomic replace Alpha.nom");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge
                .get_entity("8wAtCh0001")
                .is_ok_and(|detail| detail.raw_nom.contains("tags \"live\""))
        }),
        "watcher must reconcile atomic temp-file replacement"
    );

    // 3. External rename Alpha.nom -> Beta.nom must resolve to EntityMoved (not EntityDeleted).
    let event_count_before_move = recorded.lock().expect("lock").len();
    let beta_path = vault_dir.join("Beta.nom");
    fs::rename(&alpha_path, &beta_path).expect("rename Alpha -> Beta");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge
                .get_entity("8wAtCh0001")
                .is_ok_and(|detail| detail.relative_path == "Beta.nom")
        }),
        "watcher must track externally renamed .nom entity path"
    );
    // CoreBridge::get_entity reads lock-free via SQLite WAL; acquire CoreApi briefly so Stage 5
    // event dispatch has finished before inspecting `recorded`.
    drop(bridge.lock_core().expect("lock core after move"));
    let move_events: Vec<CoreEventEnvelope> = recorded
        .lock()
        .expect("lock")
        .iter()
        .skip(event_count_before_move)
        .cloned()
        .collect();
    assert!(
        move_events.iter().any(|env| {
            env.source == MutationSource::FileWatcher
                && matches!(
                    &env.event,
                    CoreEvent::EntityMoved {
                        entity_id,
                        old_relative_path,
                        new_relative_path,
                        ..
                    } if entity_id == "8wAtCh0001"
                        && old_relative_path == "Alpha.nom"
                        && new_relative_path == "Beta.nom"
                )
        }),
        "external rename must emit FileWatcher EntityMoved: {move_events:?}"
    );
    assert!(
        !move_events
            .iter()
            .any(|env| matches!(env.event, CoreEvent::EntityDeleted { .. })),
        "external rename must not emit EntityDeleted: {move_events:?}"
    );

    // 4. External nested folder + file creation, followed by recursive folder deletion.
    let nested_dir = vault_dir.join("Notes").join("Sub");
    fs::create_dir_all(&nested_dir).expect("create nested dir");
    fs::write(
        nested_dir.join("Nested.nom"),
        "NOM 1.0.0\n\ndocument 8wAtCh0002 2026-12-29T11:02:00Z {\n}\n",
    )
    .expect("write Nested.nom");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge
                .get_entity("8wAtCh0002")
                .is_ok_and(|detail| detail.relative_path == "Notes/Sub/Nested.nom")
        }),
        "watcher must attach newly created nested directory and index its .nom file"
    );

    fs::remove_dir_all(vault_dir.join("Notes")).expect("remove Notes subtree");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.get_entity("8wAtCh0002").is_err()
        }),
        "watcher must evict indexed entities when their parent folder is deleted externally"
    );

    // 5. External .nom deletion.
    fs::remove_file(&beta_path).expect("remove Beta.nom");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.get_entity("8wAtCh0001").is_err()
        }),
        "watcher must remove deleted .nom entity from SQLite"
    );

    watcher.shutdown();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn live_watcher_suppresses_self_writes_hidden_dirs_and_excluded_paths() {
    let workspace = unique_temp_dir("self-echo-exclusions").expect("create temp dir");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(vault_dir.join(".git").join("objects")).expect("create .git");
    fs::create_dir_all(vault_dir.join("IgnoredDir").join("Deep")).expect("create excluded dir");
    fs::create_dir_all(vault_dir.join("VisibleDir")).expect("create visible dir");

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let _ = bridge
        .configure_settings_path(&settings_path)
        .expect("configure settings");
    {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .settings_set(
                &SettingsScope::global("core").expect("core scope"),
                "excluded_paths",
                SettingsValue::StringList(vec!["IgnoredDir/".to_owned()]),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("configure exclusions");
    }

    let watcher = VaultWatcherRuntime::new_with_debounce(&bridge, TEST_DEBOUNCE);
    let recorded = Arc::new(Mutex::new(Vec::<CoreEventEnvelope>::new()));
    let recorded_clone = Arc::clone(&recorded);
    let _ = bridge
        .subscribe_events(Arc::new(move |envelope| {
            if let Ok(mut list) = recorded_clone.lock() {
                list.push(envelope.clone());
            }
        }))
        .expect("subscribe recorder");

    let _ = bridge
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    assert!(wait_until(WAIT_TIMEOUT, || watcher.is_watching()));

    // On Linux selective mode, only vault root + VisibleDir are watched (never .git, .stratomicon, IgnoredDir).
    #[cfg(not(windows))]
    assert_eq!(
        watcher.watched_dir_count(),
        2,
        "Linux selective watcher must skip .git, .stratomicon, and excluded_paths"
    );
    #[cfg(windows)]
    assert_eq!(
        watcher.watched_dir_count(),
        1,
        "Windows recursive watcher must attach one root handle"
    );

    // Self-writes via CoreBridge must produce zero FileWatcher echo events.
    let _ = bridge
        .create_entity(CreateEntityRequestDto {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: Vec::new(),
            relative_path: Some("VisibleDir/OwnNote.nom".to_owned()),
            title: "OwnNote".to_owned(),
        })
        .expect("create entity via UI");
    let _ = bridge
        .create_raw_text_file("VisibleDir/own.txt", "hello from ui")
        .expect("create raw text via UI");

    // External writes inside .git and IgnoredDir must stay silent.
    fs::write(vault_dir.join(".git").join("objects").join("pack"), b"git")
        .expect("write inside .git");
    fs::write(
        vault_dir.join("IgnoredDir").join("Deep").join("Secret.nom"),
        "NOM 1.0.0\n\ndocument 8sEcReT001 2026-12-29T11:05:00Z {\n}\n",
    )
    .expect("write inside IgnoredDir");

    assert_condition_holds(
        TEST_DEBOUNCE * 3,
        || {
            !recorded
                .lock()
                .expect("lock")
                .iter()
                .any(|env| env.source == MutationSource::FileWatcher)
        },
        "self-writes, .git, and excluded_paths must emit zero FileWatcher events",
    );
    assert!(bridge.get_entity("8sEcReT001").is_err());

    watcher.shutdown();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn live_watcher_escalates_bulk_burst_defers_during_sync_and_catches_up_on_reenable() {
    let WatcherTestHarness {
        bridge,
        recorded,
        vault_dir,
        watcher,
        workspace,
    } = open_test_vault_with_debounce("burst-sync-toggle", BURST_TEST_DEBOUNCE)
        .expect("open watcher harness");

    // 1. Pause while WebDAV sync is in progress, then flush automatically after sync ends.
    let prepared_sync = {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8080/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure webdav");
        core.prepare_sync_run("manual").expect("begin sync")
    };

    fs::write(
        vault_dir.join("DuringSync.nom"),
        "NOM 1.0.0\n\ndocument 8sYnCdEf01 2026-12-29T11:10:00Z {\n}\n",
    )
    .expect("write DuringSync.nom");
    assert_condition_holds(
        BURST_TEST_DEBOUNCE + Duration::from_millis(100),
        || bridge.get_entity("8sYnCdEf01").is_err(),
        "watcher must defer reconciliation while WebDAV sync is in progress",
    );

    {
        let mut core = bridge.lock_core().expect("lock core");
        core.commit_sync_run_failure(
            &prepared_sync,
            &CoreError::SyncRemoteUnavailable {
                detail: "simulated end".to_owned(),
            },
        );
    }
    assert!(
        wait_until(WAIT_TIMEOUT, || { bridge.get_entity("8sYnCdEf01").is_ok() }),
        "buffered watcher edits must reconcile automatically once sync completes"
    );
    drop(bridge.lock_core().expect("lock core after sync catchup"));

    // 2. Bulk burst exceeding MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS escalates to IndexRebuilt.
    let count_before_burst = recorded.lock().expect("lock").len();
    let burst_total = MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS + 10;
    for index in 0..burst_total {
        let entity_id = format!("9bUrSt{index:04}");
        let raw = format!("NOM 1.0.0\n\ndocument {entity_id} 2026-12-29T11:12:00Z {{\n}}\n");
        fs::write(vault_dir.join(format!("Burst_{index:03}.nom")), raw).expect("write burst nom");
    }
    let last_id = format!("9bUrSt{:04}", burst_total - 1);
    assert!(
        wait_until(WAIT_TIMEOUT, || bridge.get_entity(&last_id).is_ok()),
        "bulk burst must index all files via rescan escalation"
    );
    // CoreBridge::get_entity reads lock-free via SQLite WAL; acquire CoreApi briefly so Stage 5
    // IndexRebuilt emission completes before inspecting `recorded`.
    drop(bridge.lock_core().expect("lock core after burst"));
    let _ = wait_until(WAIT_TIMEOUT, || {
        recorded
            .lock()
            .expect("lock")
            .iter()
            .skip(count_before_burst)
            .any(|env| env.source == MutationSource::FileWatcher)
    });
    let burst_events: Vec<CoreEventEnvelope> = recorded
        .lock()
        .expect("lock")
        .iter()
        .skip(count_before_burst)
        .filter(|env| env.source == MutationSource::FileWatcher)
        .cloned()
        .collect();
    assert!(
        burst_events
            .iter()
            .any(|env| matches!(env.event, CoreEvent::IndexRebuilt { .. })),
        "bulk burst must emit IndexRebuilt rescan: {burst_events:?}"
    );

    // 3. Disabling app.vault_watch_enabled detaches OS handles; re-enabling catches up edits.
    {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .settings_set(
                &SettingsScope::global("app").expect("app scope"),
                "vault_watch_enabled",
                SettingsValue::Bool(false),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("disable vault watcher");
    }
    assert!(
        wait_until(WAIT_TIMEOUT, || !watcher.is_watching()),
        "disabling app.vault_watch_enabled must detach OS watcher"
    );

    fs::write(
        vault_dir.join("WhilePaused.nom"),
        "NOM 1.0.0\n\ndocument 8pAuSeD001 2026-12-29T11:15:00Z {\n}\n",
    )
    .expect("write WhilePaused.nom");
    assert_condition_holds(
        BURST_TEST_DEBOUNCE + Duration::from_millis(100),
        || bridge.get_entity("8pAuSeD001").is_err(),
        "disabled watcher must not reconcile external edits",
    );

    {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .settings_set(
                &SettingsScope::global("app").expect("app scope"),
                "vault_watch_enabled",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("re-enable vault watcher");
    }
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            watcher.is_watching() && bridge.get_entity("8pAuSeD001").is_ok()
        }),
        "re-enabling app.vault_watch_enabled must rebind and catch up offline edits"
    );

    // 4. close_vault synchronously releases OS watch handles before returning.
    let _ = bridge.close_vault().expect("close vault");
    assert!(
        !watcher.is_watching(),
        "close_vault must release OS watcher handles synchronously"
    );
    let moved_vault = workspace.join("vault-renamed-after-close");
    fs::rename(&vault_dir, &moved_vault).expect("vault dir rename after close must succeed");

    watcher.shutdown();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn live_watcher_tracks_non_nom_files_dynamic_exclusions_and_focus_catchup() {
    let WatcherTestHarness {
        bridge,
        recorded,
        vault_dir,
        watcher,
        workspace,
    } = open_test_vault_with_watcher("non-nom-exclusions-focus").expect("open watcher harness");

    // 1. External non-.nom asset drop and deletion emit FileWatcher VaultFileChanged events.
    let asset_path = vault_dir.join("diagram.txt");
    fs::write(&asset_path, "external text payload").expect("write diagram.txt");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            recorded.lock().expect("lock").iter().any(|env| {
                env.source == MutationSource::FileWatcher
                    && matches!(
                        &env.event,
                        CoreEvent::VaultFileChanged { relative_path, .. }
                            if relative_path == "diagram.txt"
                    )
            })
        }),
        "watcher must announce externally added non-.nom vault files"
    );

    // 2. Dynamic core.excluded_paths update detaches Linux watch on newly excluded folder.
    let secret_dir = vault_dir.join("Private");
    fs::create_dir_all(&secret_dir).expect("create Private dir");
    #[cfg(not(windows))]
    assert!(
        wait_until(WAIT_TIMEOUT, || watcher.watched_dir_count() >= 2),
        "new non-excluded directory must attach watch on Linux"
    );
    {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .settings_set(
                &SettingsScope::global("core").expect("core scope"),
                "excluded_paths",
                SettingsValue::StringList(vec!["Private/".to_owned()]),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("exclude Private/");
    }
    #[cfg(not(windows))]
    assert!(
        wait_until(WAIT_TIMEOUT, || watcher.watched_dir_count() == 1),
        "newly excluded directory must be unwatched dynamically on Linux"
    );

    // 3. notify_window_focused stays silent when healthy and unchanged.
    let count_before_focus = recorded.lock().expect("lock").len();
    watcher.notify_window_focused();
    assert_condition_holds(
        TEST_DEBOUNCE * 2,
        || {
            !recorded
                .lock()
                .expect("lock")
                .iter()
                .skip(count_before_focus)
                .any(|env| env.source == MutationSource::FileWatcher)
        },
        "healthy unchanged vault must emit zero events on window focus",
    );

    watcher.shutdown();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn in_app_folder_rename_copy_and_delete_preserve_watch_counts_with_zero_watcher_events() {
    let WatcherTestHarness {
        bridge,
        recorded,
        vault_dir,
        watcher,
        workspace,
    } = open_test_vault_with_watcher("in-app-folder-ops").expect("open watcher harness");

    let _ = bridge
        .create_folder("Alpha/Nested")
        .expect("create nested folder via CoreBridge");
    let _ = bridge
        .create_entity(CreateEntityRequestDto {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: Vec::new(),
            relative_path: Some("Alpha/Nested/Note.nom".to_owned()),
            title: "Note".to_owned(),
        })
        .expect("create nested entity via CoreBridge");
    let _ = bridge
        .create_raw_text_file("Alpha/Nested/extra.txt", "nested text")
        .expect("create nested text file via CoreBridge");

    #[cfg(not(windows))]
    assert!(
        wait_until(WAIT_TIMEOUT, || watcher.watched_dir_count() == 3),
        "Linux watcher must attach root + Alpha + Alpha/Nested watches, got {}",
        watcher.watched_dir_count()
    );
    thread::sleep(TEST_DEBOUNCE * 2);

    // 1. In-app rename_folder("Alpha", "Beta") must emit zero FileWatcher events and leak zero watches.
    let count_before_rename = recorded.lock().expect("lock").len();
    let _ = bridge
        .rename_folder("Alpha", "Beta")
        .expect("rename Alpha to Beta");
    #[cfg(not(windows))]
    assert!(
        wait_until(WAIT_TIMEOUT, || watcher.watched_dir_count() == 3),
        "Linux watcher must replace Alpha subtree watches with Beta subtree (count 3), got {}",
        watcher.watched_dir_count()
    );
    assert_condition_holds(
        TEST_DEBOUNCE * 3,
        || {
            !recorded
                .lock()
                .expect("lock")
                .iter()
                .skip(count_before_rename)
                .any(|env| env.source == MutationSource::FileWatcher)
        },
        "in-app rename_folder must emit zero FileWatcher events",
    );

    // 2. In-app copy_folder("Beta", "Gamma") must emit zero FileWatcher events and watch new subtree.
    let count_before_copy = recorded.lock().expect("lock").len();
    let _ = bridge
        .copy_folder("Beta", "Gamma")
        .expect("copy Beta to Gamma");
    #[cfg(not(windows))]
    assert!(
        wait_until(WAIT_TIMEOUT, || watcher.watched_dir_count() == 5),
        "Linux watcher must watch root + Beta/Nested + Gamma/Nested (count 5), got {}",
        watcher.watched_dir_count()
    );
    assert_no_file_watcher_events_for(
        &recorded,
        count_before_copy,
        TEST_DEBOUNCE * 3,
        "in-app copy_folder must emit zero FileWatcher events",
    );

    // Verify renamed nested folder is actively watched for subsequent external edits.
    fs::write(
        vault_dir.join("Beta").join("Nested").join("External.nom"),
        "NOM 1.0.0\n\ndocument 8rEnAmE001 2026-12-30T00:00:00Z {\n}\n",
    )
    .expect("write external file inside renamed nested dir");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge
                .get_entity("8rEnAmE001")
                .is_ok_and(|detail| detail.relative_path == "Beta/Nested/External.nom")
        }),
        "external file written inside renamed nested folder must be indexed live"
    );

    // 3. In-app recursive folder deletion must unwatch all Linux dirs and emit zero FileWatcher events.
    let count_before_delete = recorded.lock().expect("lock").len();
    let _ = bridge
        .delete_folder("Gamma", true)
        .expect("delete Gamma recursively");
    let _ = bridge
        .delete_folder("Beta", true)
        .expect("delete Beta recursively");
    #[cfg(not(windows))]
    assert!(
        wait_until(WAIT_TIMEOUT, || watcher.watched_dir_count() == 1),
        "Linux watcher must unwatch deleted subtrees back to vault root only (count 1), got {}",
        watcher.watched_dir_count()
    );
    assert_condition_holds(
        TEST_DEBOUNCE * 3,
        || {
            !recorded
                .lock()
                .expect("lock")
                .iter()
                .skip(count_before_delete)
                .any(|env| env.source == MutationSource::FileWatcher)
        },
        "in-app recursive delete_folder must emit zero FileWatcher events",
    );

    watcher.shutdown();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn watcher_closing_and_shutdown_reject_stale_off_lock_driver_installs() {
    let WatcherTestHarness {
        bridge,
        vault_dir,
        watcher,
        workspace,
        ..
    } = open_test_vault_with_watcher("close-attach-race").expect("open watcher harness");

    let generation_before_close = watcher.detach_generation();
    assert!(!watcher.is_degraded());
    let _ = bridge.close_vault().expect("close vault");
    assert!(
        !watcher.is_watching(),
        "close_vault must synchronously detach OS watcher"
    );
    assert!(
        watcher.detach_generation() > generation_before_close,
        "VaultClosing/VaultClosed must advance detach_generation"
    );
    assert!(
        !watcher.try_install_driver_for_generation(generation_before_close),
        "superseded off-lock attach must drop its driver instead of installing after close"
    );
    assert!(!watcher.is_watching());
    assert_eq!(watcher.watched_dir_count(), 0);

    // Rapid open + immediate close must never leave handles blocking directory rename.
    let vault_str = vault_dir.to_str().expect("utf8 vault path");
    for _ in 0..3_usize {
        let _ = bridge.open_vault(vault_str, false).expect("reopen vault");
        let _ = bridge.close_vault().expect("close immediately");
        assert!(!watcher.is_watching());
    }
    let renamed_vault = workspace.join("vault-moved-after-race");
    fs::rename(&vault_dir, &renamed_vault).expect("vault rename after rapid close must succeed");

    let generation_before_shutdown = watcher.detach_generation();
    watcher.shutdown();
    assert!(
        watcher.detach_generation() > generation_before_shutdown,
        "shutdown must advance detach_generation"
    );
    assert!(
        !watcher.try_install_driver_for_generation(generation_before_shutdown),
        "superseded driver install after shutdown must be rejected"
    );
    assert!(!watcher.is_watching());

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(target_os = "linux")]
#[test]
fn linux_unreadable_subdir_continues_watching_siblings_and_rebinds_degraded_watcher_on_focus() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePermissionsGuard {
        path: PathBuf,
    }

    impl Drop for RestorePermissionsGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o755));
        }
    }

    let workspace = unique_temp_dir("unreadable-subdir-focus").expect("create temp dir");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let locked_dir = vault_dir.join("A_Locked");
    let readable_dir = vault_dir.join("Z_Readable");
    fs::create_dir_all(&locked_dir).expect("create locked dir");
    fs::create_dir_all(&readable_dir).expect("create readable dir");
    let restore_guard = RestorePermissionsGuard {
        path: locked_dir.clone(),
    };

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let _ = bridge
        .configure_settings_path(&settings_path)
        .expect("configure settings");
    let _ = bridge
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    // Strip permissions after open_vault so VaultWatcherRuntime initial watch attachment hits
    // EACCES on A_Locked while still attaching vault root and Z_Readable.
    fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000))
        .expect("strip permissions from A_Locked");
    let permission_denied_enforced = fs::read_dir(&locked_dir).is_err();

    let watcher = VaultWatcherRuntime::new_with_debounce(&bridge, TEST_DEBOUNCE);
    assert!(wait_until(WAIT_TIMEOUT, || watcher.is_watching()));

    // Z_Readable sorts after A_Locked and must still be watched even if A_Locked fails with EACCES.
    fs::write(
        readable_dir.join("SiblingLive.nom"),
        "NOM 1.0.0\n\ndocument 8sIbLiNg01 2026-12-30T00:05:00Z {\n}\n",
    )
    .expect("write sibling file");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge
                .get_entity("8sIbLiNg01")
                .is_ok_and(|detail| detail.relative_path == "Z_Readable/SiblingLive.nom")
        }),
        "unreadable earlier directory must not stop remaining sibling directories from being watched"
    );

    if permission_denied_enforced {
        assert!(
            watcher.is_degraded(),
            "single-entry PermissionDenied must mark watcher degraded while continuing watch loop"
        );
        assert_eq!(
            watcher.watched_dir_count(),
            2,
            "vault root + Z_Readable must both be attached while A_Locked is unreadable"
        );

        // Restore A_Locked permissions and verify window focus rebinds and clears degraded state.
        fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755))
            .expect("restore A_Locked permissions");
        watcher.notify_window_focused();
        assert!(
            wait_until(WAIT_TIMEOUT, || {
                watcher.is_watching() && !watcher.is_degraded() && watcher.watched_dir_count() == 3
            }),
            "window focus must rebind degraded watcher and attach recovered A_Locked directory"
        );

        fs::write(
            locked_dir.join("Recovered.nom"),
            "NOM 1.0.0\n\ndocument 8rEcOvEr01 2026-12-30T00:06:00Z {\n}\n",
        )
        .expect("write recovered file");
        assert!(
            wait_until(WAIT_TIMEOUT, || {
                bridge
                    .get_entity("8rEcOvEr01")
                    .is_ok_and(|detail| detail.relative_path == "A_Locked/Recovered.nom")
            }),
            "rebound watcher must detect live external writes inside recovered directory"
        );
    }

    watcher.shutdown();
    drop(restore_guard);
    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(target_os = "linux")]
#[test]
fn hash_regular_file_if_bounded_does_not_block_on_unix_fifo_or_concurrent_fifo_swap() {
    use std::fs::OpenOptions;
    use std::process::Command;
    use std::sync::atomic::AtomicBool;

    use crate::fs_open_flags::apply_nonblock_open_flags;

    let workspace = unique_temp_dir("watcher-fifo-nonblock").expect("create temp dir");
    let vault = workspace.join("vault");
    fs::create_dir_all(&vault).expect("create vault dir");
    let canonical_vault = fs::canonicalize(&vault).expect("canonicalize vault");

    let direct_fifo = vault.join("direct.nom");
    assert!(
        Command::new("mkfifo")
            .arg(&direct_fifo)
            .status()
            .expect("mkfifo direct")
            .success(),
        "mkfifo must create direct FIFO"
    );
    assert!(
        super::platform::hash_regular_file_if_bounded(&canonical_vault, "direct.nom").is_none(),
        "FIFO entry must return None immediately without blocking"
    );

    let regular_template = workspace.join("regular.template");
    let fifo_anchor = workspace.join("fifo.anchor");
    let stage_swap = workspace.join(".stage-swap");
    let target = vault.join("swap.nom");
    fs::write(&regular_template, b"regular-content").expect("write regular template");
    assert!(
        Command::new("mkfifo")
            .arg(&fifo_anchor)
            .status()
            .expect("mkfifo anchor")
            .success(),
        "mkfifo must create anchor FIFO"
    );
    fs::hard_link(&regular_template, &target).expect("seed swap target");

    let stop = Arc::new(AtomicBool::new(false));
    let swaps = Arc::new(AtomicU64::new(0));
    let stop_swap = Arc::clone(&stop);
    let swaps_writer = Arc::clone(&swaps);
    let regular_swap = regular_template.clone();
    let fifo_swap = fifo_anchor.clone();
    let target_swap = target.clone();
    let swapper = thread::spawn(move || {
        let mut use_fifo = true;
        while !stop_swap.load(Ordering::Relaxed) {
            let _ = fs::remove_file(&stage_swap);
            let source = if use_fifo { &fifo_swap } else { &regular_swap };
            if fs::hard_link(source, &stage_swap).is_ok()
                && fs::rename(&stage_swap, &target_swap).is_ok()
            {
                swaps_writer.fetch_add(1, Ordering::Relaxed);
            }
            use_fifo = !use_fifo;
        }
    });

    let progress = Arc::new(AtomicU64::new(0));
    let finished = Arc::new(AtomicBool::new(false));
    let progress_reader = Arc::clone(&progress);
    let finished_reader = Arc::clone(&finished);
    let stop_reader = Arc::clone(&stop);
    let swaps_reader = Arc::clone(&swaps);
    let root_reader = canonical_vault.clone();
    let reader = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut saw_regular = false;
        let mut saw_rejected = false;
        for _ in 0..20_000_usize {
            if stop_reader.load(Ordering::Relaxed) || Instant::now() >= deadline {
                break;
            }
            match super::platform::hash_regular_file_if_bounded(&root_reader, "swap.nom") {
                Some(_) => saw_regular = true,
                None => saw_rejected = true,
            }
            let completed_reads = progress_reader.fetch_add(1, Ordering::Relaxed) + 1;
            if saw_regular
                && saw_rejected
                && completed_reads >= 500
                && swaps_reader.load(Ordering::Relaxed) >= 50
            {
                break;
            }
        }
        finished_reader.store(true, Ordering::Release);
    });

    let mut last_progress = progress.load(Ordering::Relaxed);
    let mut last_advance = Instant::now();
    let mut hung = false;
    while !finished.load(Ordering::Acquire) {
        thread::sleep(Duration::from_millis(5));
        let current = progress.load(Ordering::Relaxed);
        if current != last_progress {
            last_progress = current;
            last_advance = Instant::now();
        } else if last_advance.elapsed() >= Duration::from_millis(500) {
            hung = true;
            break;
        }
    }

    stop.store(true, Ordering::SeqCst);
    swapper.join().expect("join swapper thread");
    if hung {
        let mut wake_options = OpenOptions::new();
        wake_options.write(true);
        apply_nonblock_open_flags(&mut wake_options);
        let _ = wake_options.open(&fifo_anchor);
    }
    reader.join().expect("join reader thread");
    let _ = fs::remove_dir_all(&workspace);

    assert!(
        !hung,
        "hash_regular_file_if_bounded hung indefinitely on concurrent FIFO swap"
    );
}

#[test]
fn live_watcher_reloads_vault_shared_settings_externally_and_suppresses_self_writes() {
    let WatcherTestHarness {
        bridge,
        recorded,
        vault_dir,
        watcher,
        workspace,
    } = open_test_vault_with_watcher("vault-shared-reload").expect("open watcher harness");

    // 1. External creation of <vault>/.stratomicon/settings.nom reloads vault_shared settings live.
    let dot_dir = vault_dir.join(".stratomicon");
    fs::create_dir_all(&dot_dir).expect("create .stratomicon");
    let shared_path = dot_dir.join(VAULT_SHARED_SETTINGS_FILE_NAME);
    let initial_shared = concat!(
        "NOM 1.0.0\n\n",
        "settings VaultCfg01 2026-12-30T10:00:00Z {\n",
        "    settings_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    editor g-editor 2026-12-30T10:00:00Z {\n",
        "        tab_width 2\n",
        "    }\n",
        "}\n",
    );
    fs::write(&shared_path, initial_shared).expect("write external vault_shared settings.nom");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.lock_core().ok().and_then(|core| {
                core.settings_document()
                    .get_global_i64("editor", "tab_width")
            }) == Some(2)
        }),
        "watcher must reload externally created .stratomicon/settings.nom"
    );
    assert!(
        recorded.lock().expect("lock").iter().any(|env| {
            env.source == MutationSource::FileWatcher
                && matches!(
                    &env.event,
                    CoreEvent::SettingsChanged {
                        bucket: SettingsBucket::VaultShared,
                        scope: SettingsScope::Global(domain),
                        keys,
                    } if domain == "editor" && keys.iter().any(|key| key == "tab_width")
                )
        }),
        "external .stratomicon/settings.nom creation must emit FileWatcher SettingsChanged"
    );

    // 2. Unrelated files under .stratomicon/ must remain completely silent.
    let count_before_noise = recorded.lock().expect("lock").len();
    fs::write(dot_dir.join("other.nom"), "NOM 1.0.0\n").expect("write unrelated .stratomicon file");
    fs::write(dot_dir.join("index.sqlite3-wal"), b"wal-bytes").expect("write wal noise");
    assert_condition_holds(
        TEST_DEBOUNCE * 2,
        || {
            !recorded
                .lock()
                .expect("lock")
                .iter()
                .skip(count_before_noise)
                .any(|env| env.source == MutationSource::FileWatcher)
        },
        "unrelated .stratomicon/* files must emit zero FileWatcher events",
    );

    // 3. Self-write into vault_shared via CoreApi must not trigger a FileWatcher echo reload.
    let count_before_self_write = recorded.lock().expect("lock").len();
    {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .settings_set(
                &SettingsScope::global("editor").expect("editor scope"),
                "tab_width",
                SettingsValue::Int(6),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("self-write vault_shared tab_width");
    }
    assert_condition_holds(
        TEST_DEBOUNCE * 3,
        || {
            !recorded
                .lock()
                .expect("lock")
                .iter()
                .skip(count_before_self_write)
                .any(|env| env.source == MutationSource::FileWatcher)
        },
        "self-write to .stratomicon/settings.nom must emit zero FileWatcher echo events",
    );

    // 4. External modification of .stratomicon/settings.nom updates effective settings and exclusions.
    let updated_shared = concat!(
        "NOM 1.0.0\n\n",
        "settings VaultCfg01 2026-12-30T10:05:00Z {\n",
        "    settings_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    editor g-editor 2026-12-30T10:05:00Z {\n",
        "        tab_width 8\n",
        "    }\n",
        "}\n",
    );
    fs::write(&shared_path, updated_shared).expect("modify external vault_shared settings.nom");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.lock_core().ok().and_then(|core| {
                core.settings_document()
                    .get_global_i64("editor", "tab_width")
            }) == Some(8)
        }),
        "watcher must reload externally modified .stratomicon/settings.nom"
    );

    // 5. External creation, self-write suppression, modification, and deletion of a per-plugin file
    //    under .stratomicon/settings/plugins/app-docs.nom reloads live without echoing self-writes.
    let plugin_scope = SettingsScope::plugin("app-docs").expect("app-docs scope");
    let plugins_dir = dot_dir.join("settings").join("plugins");
    fs::create_dir_all(&plugins_dir).expect("create settings/plugins");
    let plugin_path = plugins_dir.join("app-docs.nom");
    let plugin_entity_id = stratomicon_core::deterministic_plugin_settings_entity_id("app-docs");
    let initial_plugin = format!(
        "NOM 1.0.0\n\nsettings {plugin_entity_id} 2026-12-30T10:06:00Z {{\n    settings_spec 1.0.0\n    tier vault_shared\n    plugin_id app-docs\n\n    app-docs::settings p-app-docs 2026-12-30T10:06:00Z {{\n        default_view \"outline\"\n    }}\n}}\n"
    );
    fs::write(&plugin_path, initial_plugin).expect("write external plugin settings");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.lock_core().ok().and_then(|core| {
                core.settings_document()
                    .get(&plugin_scope, "default_view")
                    .cloned()
            }) == Some(SettingsValue::String("outline".to_owned()))
        }),
        "watcher must reload externally created .stratomicon/settings/plugins/app-docs.nom"
    );
    assert!(
        recorded.lock().expect("lock").iter().any(|env| {
            env.source == MutationSource::FileWatcher
                && matches!(
                    &env.event,
                    CoreEvent::SettingsChanged {
                        bucket: SettingsBucket::VaultShared,
                        scope: SettingsScope::Plugin(plugin_id),
                        keys,
                    } if plugin_id == "app-docs" && keys.iter().any(|key| key == "default_view")
                )
        }),
        "external plugin settings creation must emit FileWatcher SettingsChanged"
    );

    let count_before_plugin_self_write = recorded.lock().expect("lock").len();
    {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .settings_set(
                &plugin_scope,
                "default_view",
                SettingsValue::String("list".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("self-write plugin settings");
    }
    assert_condition_holds(
        TEST_DEBOUNCE * 3,
        || {
            !recorded
                .lock()
                .expect("lock")
                .iter()
                .skip(count_before_plugin_self_write)
                .any(|env| env.source == MutationSource::FileWatcher)
        },
        "self-write to .stratomicon/settings/plugins/app-docs.nom must emit zero FileWatcher echo events",
    );

    fs::remove_file(&plugin_path).expect("delete external plugin settings");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge
                .lock_core()
                .ok()
                .and_then(|core| {
                    core.settings_document()
                        .get(&plugin_scope, "default_view")
                        .cloned()
                })
                .is_none()
        }),
        "watcher must reload after external deletion of .stratomicon/settings/plugins/app-docs.nom"
    );

    // 6. External deletion of .stratomicon/settings.nom reverts vault_shared values to default (4).
    fs::remove_file(&shared_path).expect("delete external vault_shared settings.nom");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.lock_core().ok().and_then(|core| {
                core.settings_document()
                    .get_global_i64("editor", "tab_width")
            }) == Some(4)
        }),
        "watcher must reload after external deletion of .stratomicon/settings.nom"
    );

    watcher.shutdown();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn live_watcher_isolates_bad_plugin_files_rewatches_recreated_dirs_and_defers_during_sync() {
    let WatcherTestHarness {
        bridge,
        vault_dir,
        watcher,
        workspace,
        ..
    } = open_test_vault_with_watcher("shared-fault-isolation").expect("open watcher harness");

    let dot_dir = vault_dir.join(".stratomicon");
    let plugins_dir = dot_dir.join("settings").join("plugins");
    fs::create_dir_all(&plugins_dir).expect("create settings/plugins");

    let shared_path = dot_dir.join(VAULT_SHARED_SETTINGS_FILE_NAME);
    let plugin_path = plugins_dir.join("app-docs.nom");
    let plugin_scope = SettingsScope::plugin("app-docs").expect("app-docs scope");
    let plugin_entity_id = stratomicon_core::deterministic_plugin_settings_entity_id("app-docs");

    let global_v1 = concat!(
        "NOM 1.0.0\n\n",
        "settings VaultCfg01 2026-12-31T10:00:00Z {\n",
        "    settings_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    editor g-editor 2026-12-31T10:00:00Z {\n",
        "        tab_width 2\n",
        "    }\n",
        "}\n",
    );
    let plugin_v1 = format!(
        "NOM 1.0.0\n\nsettings {plugin_entity_id} 2026-12-31T10:00:00Z {{\n    settings_spec 1.0.0\n    tier vault_shared\n    plugin_id app-docs\n\n    app-docs::settings p-app-docs 2026-12-31T10:00:00Z {{\n        default_view \"outline\"\n    }}\n}}\n"
    );
    fs::write(&shared_path, global_v1).expect("write initial settings.nom");
    fs::write(&plugin_path, &plugin_v1).expect("write initial app-docs.nom");

    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.lock_core().is_ok_and(|core| {
                core.settings_document()
                    .get_global_i64("editor", "tab_width")
                    == Some(2)
                    && core.settings_document().get(&plugin_scope, "default_view")
                        == Some(&SettingsValue::String("outline".to_owned()))
            })
        }),
        "initial global and plugin shared settings must reload live"
    );

    // 1. Replacing app-docs.nom with an oversized file (or symlink on Unix) must detach app-docs,
    //    surface vault_shared_warning, and NEVER blind subsequent external edits to settings.nom.
    let oversized = vec![b'x'; stratomicon_core::MAX_SYNCED_SETTINGS_FILE_BYTES + 1];
    fs::write(&plugin_path, &oversized).expect("write oversized app-docs.nom");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.lock_core().is_ok_and(|core| {
                core.settings_document()
                    .get(&plugin_scope, "default_view")
                    .is_none()
                    && core.settings_snapshot().vault_shared_warning.as_deref()
                        == Some("vault_shared_too_large")
            })
        }),
        "transition to oversized plugin file must trigger reload, detach overlay, and surface warning"
    );

    let global_v2 = concat!(
        "NOM 1.0.0\n\n",
        "settings VaultCfg01 2026-12-31T10:05:00Z {\n",
        "    settings_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    editor g-editor 2026-12-31T10:05:00Z {\n",
        "        tab_width 8\n",
        "    }\n",
        "}\n",
    );
    fs::write(&shared_path, global_v2).expect("update settings.nom while plugin is oversized");
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.lock_core().ok().and_then(|core| {
                core.settings_document()
                    .get_global_i64("editor", "tab_width")
            }) == Some(8)
        }),
        "oversized plugin file must not blind live reloads of healthy settings.nom"
    );

    #[cfg(unix)]
    {
        let outside_file = workspace.join("outside.nom");
        fs::write(&outside_file, &plugin_v1).expect("write outside target");
        fs::remove_file(&plugin_path).expect("remove oversized plugin");
        std::os::unix::fs::symlink(&outside_file, &plugin_path).expect("symlink app-docs.nom");
        assert!(
            wait_until(WAIT_TIMEOUT, || {
                bridge.lock_core().is_ok_and(|core| {
                    core.settings_snapshot().vault_shared_warning.as_deref()
                        == Some("vault_shared_read_failed")
                })
            }),
            "transition to symlinked plugin file must trigger reload and surface vault_shared_read_failed"
        );
        let global_v3 = concat!(
            "NOM 1.0.0\n\n",
            "settings VaultCfg01 2026-12-31T10:06:00Z {\n",
            "    settings_spec 1.0.0\n",
            "    tier vault_shared\n\n",
            "    editor g-editor 2026-12-31T10:06:00Z {\n",
            "        tab_width 3\n",
            "    }\n",
            "}\n",
        );
        fs::write(&shared_path, global_v3).expect("update settings.nom while plugin is symlinked");
        assert!(
            wait_until(WAIT_TIMEOUT, || {
                bridge.lock_core().ok().and_then(|core| {
                    core.settings_document()
                        .get_global_i64("editor", "tab_width")
                }) == Some(3)
            }),
            "symlinked plugin file must not blind live reloads of healthy settings.nom"
        );
    }

    // 2. Deleting and immediately recreating .stratomicon/settings/plugins on Linux (new inode at
    //    same path) must re-attach inotify and reload subsequent writes live.
    #[cfg(target_os = "linux")]
    {
        fs::remove_dir_all(dot_dir.join("settings")).expect("delete settings subtree");
        assert!(
            wait_until(WAIT_TIMEOUT, || {
                bridge
                    .lock_core()
                    .is_ok_and(|core| core.settings_snapshot().vault_shared_warning.is_none())
            }),
            "deleting bad plugin directory must clear warning"
        );
        fs::create_dir_all(&plugins_dir).expect("recreate settings/plugins at same path");
        let plugin_v2 = format!(
            "NOM 1.0.0\n\nsettings {plugin_entity_id} 2026-12-31T10:10:00Z {{\n    settings_spec 1.0.0\n    tier vault_shared\n    plugin_id app-docs\n\n    app-docs::settings p-app-docs 2026-12-31T10:10:00Z {{\n        default_view \"cards\"\n    }}\n}}\n"
        );
        fs::write(&plugin_path, plugin_v2).expect("write app-docs.nom inside recreated dir");
        assert!(
            wait_until(WAIT_TIMEOUT, || {
                bridge.lock_core().ok().and_then(|core| {
                    core.settings_document()
                        .get(&plugin_scope, "default_view")
                        .cloned()
                }) == Some(SettingsValue::String("cards".to_owned()))
            }),
            "recreated .stratomicon/settings/plugins inode must re-attach inotify and reload live"
        );
    }

    // 3. External settings.nom edit arriving during SyncInProgress must be deferred and reload
    //    automatically once sync finishes.
    let prepared_sync = {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8080/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure webdav");
        core.prepare_sync_run("manual").expect("start sync run")
    };
    let global_during_sync = concat!(
        "NOM 1.0.0\n\n",
        "settings VaultCfg01 2026-12-31T10:15:00Z {\n",
        "    settings_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    editor g-editor 2026-12-31T10:15:00Z {\n",
        "        tab_width 6\n",
        "    }\n",
        "}\n",
    );
    fs::write(&shared_path, global_during_sync).expect("write settings.nom during sync");
    assert_condition_holds(
        TEST_DEBOUNCE * 3,
        || {
            bridge.lock_core().ok().and_then(|core| {
                core.settings_document()
                    .get_global_i64("editor", "tab_width")
            }) != Some(6)
        },
        "watcher must defer settings.nom reload while WebDAV sync is in progress",
    );
    {
        let mut core = bridge.lock_core().expect("lock core");
        core.commit_sync_run_failure(
            &prepared_sync,
            &CoreError::SyncRemoteUnavailable {
                detail: "simulated end".to_owned(),
            },
        );
    }
    assert!(
        wait_until(WAIT_TIMEOUT, || {
            bridge.lock_core().ok().and_then(|core| {
                core.settings_document()
                    .get_global_i64("editor", "tab_width")
            }) == Some(6)
        }),
        "deferred vault_shared settings.nom reload must flush automatically once sync finishes"
    );

    watcher.shutdown();
    let _ = fs::remove_dir_all(&workspace);
}
