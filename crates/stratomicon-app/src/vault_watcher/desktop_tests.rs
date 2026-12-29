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
    ConfigScope, ConfigValue, ConfigureWebDavSyncRequest, CoreError, CoreEvent, CoreEventEnvelope,
    MutationSource, RuntimeMode, WebDavSyncMode, MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS,
};
use stratomicon_protocol::{CoreBridge, CreateEntityRequestDto};

use super::VaultWatcherRuntime;

static WATCHER_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

const POLL_INTERVAL: Duration = Duration::from_millis(20);
const TEST_DEBOUNCE: Duration = Duration::from_millis(60);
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

fn open_test_vault_with_watcher(
    tag: &str,
) -> Result<WatcherTestHarness, Box<dyn std::error::Error>> {
    let workspace = unique_temp_dir(tag)?;
    let config_path = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir)?;

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let _ = bridge.configure_config_path(&config_path)?;
    let watcher = VaultWatcherRuntime::new_with_debounce(&bridge, TEST_DEBOUNCE);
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
    let config_path = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(vault_dir.join(".git").join("objects")).expect("create .git");
    fs::create_dir_all(vault_dir.join("IgnoredDir").join("Deep")).expect("create excluded dir");
    fs::create_dir_all(vault_dir.join("VisibleDir")).expect("create visible dir");

    let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
    let _ = bridge
        .configure_config_path(&config_path)
        .expect("configure config");
    {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .set_config_option(
                ConfigScope::module("core").expect("core scope"),
                "excluded_paths",
                ConfigValue::StringList(vec!["IgnoredDir/".to_owned()]),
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

    thread::sleep(TEST_DEBOUNCE * 4);

    let watcher_events: Vec<CoreEventEnvelope> = recorded
        .lock()
        .expect("lock")
        .iter()
        .filter(|env| env.source == MutationSource::FileWatcher)
        .cloned()
        .collect();
    assert!(
        watcher_events.is_empty(),
        "self-writes, .git, and excluded_paths must emit zero FileWatcher events: {watcher_events:?}"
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
    } = open_test_vault_with_watcher("burst-sync-toggle").expect("open watcher harness");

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
    thread::sleep(TEST_DEBOUNCE * 3);
    assert!(
        bridge.get_entity("8sYnCdEf01").is_err(),
        "watcher must defer reconciliation while WebDAV sync is in progress"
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
            .set_config_option(
                ConfigScope::module("app").expect("app scope"),
                "vault_watch_enabled",
                ConfigValue::Bool(false),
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
    thread::sleep(TEST_DEBOUNCE * 3);
    assert!(
        bridge.get_entity("8pAuSeD001").is_err(),
        "disabled watcher must not reconcile external edits"
    );

    {
        let mut core = bridge.lock_core().expect("lock core");
        let _ = core
            .set_config_option(
                ConfigScope::module("app").expect("app scope"),
                "vault_watch_enabled",
                ConfigValue::Bool(true),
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
            .set_config_option(
                ConfigScope::module("core").expect("core scope"),
                "excluded_paths",
                ConfigValue::StringList(vec!["Private/".to_owned()]),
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
    thread::sleep(TEST_DEBOUNCE * 2);
    let focus_events: Vec<CoreEventEnvelope> = recorded
        .lock()
        .expect("lock")
        .iter()
        .skip(count_before_focus)
        .filter(|env| env.source == MutationSource::FileWatcher)
        .cloned()
        .collect();
    assert!(
        focus_events.is_empty(),
        "healthy unchanged vault must emit zero events on window focus: {focus_events:?}"
    );

    watcher.shutdown();
    let _ = fs::remove_dir_all(&workspace);
}
