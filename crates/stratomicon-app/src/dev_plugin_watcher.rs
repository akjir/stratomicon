// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop `notify`-backed live filesystem watcher for explicit `--dev-plugin` checkouts
//! (`Windows` and `Linux`; compiled out on `Android`).
//!
//! - **Lock ordering:** Never acquires `CoreApi` or `driver_slot` inside the `notify` callback;
//!   events send a lightweight signal over `std::sync::mpsc` to the single
//!   `stratomicon-dev-plugin-watcher` worker thread, which calls
//!   [`CoreBridge::reload_external_plugins`] after a `300 ms` trailing-edge debounce.
//! - **Noise filtering:** Ignores read/access events and paths under `.git/`, hidden dot-entries,
//!   `tests/`, `docs/`, `scripts/`, `types/`, `dist/`, `node_modules/`, and `target/`.
//! - **Clean teardown:** [`DevPluginWatcher::shutdown`] drops the active OS watcher handle first,
//!   signals shutdown, and joins the worker thread cleanly on app exit.

#[cfg(not(windows))]
use std::collections::BTreeSet;
#[cfg(any(test, not(windows)))]
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use stratomicon_core::{verify_dev_plugin_root, LogLevel, LogSubsystem};
use stratomicon_protocol::CoreBridge;

#[cfg(not(windows))]
use crate::fs_open_flags::is_symlink_or_reparse_point;
use crate::vault_watcher::normalize_vault_relative_path;

/// Default trailing-edge debounce window coalescing multi-file saves in dev checkouts (`300 ms`).
const DEV_PLUGIN_WATCH_DEBOUNCE: Duration = Duration::from_millis(300);

/// Top-level non-runtime checkout directories ignored by the dev plugin watcher.
const IGNORED_DEV_TOP_DIRS: &[&str] = &[
    "dist",
    "docs",
    "node_modules",
    "scripts",
    "target",
    "tests",
    "types",
];

/// Hard ceiling on per-directory `inotify` watches registered across dev plugin roots on Linux.
#[cfg(not(windows))]
const MAX_DEV_WATCH_DIRS: usize = 256;

/// Control signals delivered from OS `notify` callbacks and shutdown callers to the worker thread.
enum DevWatcherSignal {
    Changed,
    Shutdown,
}

/// Live desktop filesystem watcher reloading configured `--dev-plugin` checkouts on edit.
pub(crate) struct DevPluginWatcher {
    driver_slot: Arc<Mutex<Option<RecommendedWatcher>>>,
    sender: Option<SyncSender<DevWatcherSignal>>,
    shutdown: Arc<AtomicBool>,
    worker_handle: Option<JoinHandle<()>>,
}

impl DevPluginWatcher {
    /// Starts a live desktop watcher for `dirs` using the default `300 ms` trailing-edge debounce.
    ///
    /// Returns `None` when no valid non-symlink directories are supplied or watcher creation fails.
    #[must_use]
    pub(crate) fn start(bridge: CoreBridge, dirs: &[PathBuf]) -> Option<Self> {
        Self::start_with_debounce(bridge, dirs, DEV_PLUGIN_WATCH_DEBOUNCE)
    }

    /// Starts a live desktop watcher for `dirs` with an explicit trailing-edge `debounce`.
    #[must_use]
    pub(crate) fn start_with_debounce(
        bridge: CoreBridge,
        dirs: &[PathBuf],
        debounce: Duration,
    ) -> Option<Self> {
        let canonical_roots = collect_verified_canonical_roots(dirs);
        if canonical_roots.is_empty() {
            return None;
        }
        let shared_roots: Arc<[PathBuf]> = Arc::from(canonical_roots);
        let shutdown = Arc::new(AtomicBool::new(false));
        let (sender, receiver) = mpsc::sync_channel::<DevWatcherSignal>(1);
        let callback_sender = sender.clone();
        let callback_roots = Arc::clone(&shared_roots);

        let Ok(mut driver) = notify::recommended_watcher(move |result: notify::Result<Event>| {
            if should_trigger_dev_reload(&callback_roots, result) {
                // Bounded 1-slot channel coalesces event storms without unbounded queue growth.
                let _ = callback_sender.try_send(DevWatcherSignal::Changed);
            }
        }) else {
            return None;
        };

        #[cfg(windows)]
        let attached_any = attach_windows_dev_watches(&mut driver, &shared_roots);
        #[cfg(not(windows))]
        let mut watched_dirs = BTreeSet::new();
        #[cfg(not(windows))]
        let attached_any = attach_linux_dev_watches(&mut driver, &shared_roots, &mut watched_dirs);

        if !attached_any {
            drop(driver);
            return None;
        }

        let driver_slot = Arc::new(Mutex::new(Some(driver)));
        let worker_shutdown = Arc::clone(&shutdown);
        #[cfg(not(windows))]
        let worker_driver_slot = Arc::clone(&driver_slot);
        #[cfg(not(windows))]
        let worker_roots = Arc::clone(&shared_roots);
        let Ok(worker_handle) = thread::Builder::new()
            .name("stratomicon-dev-plugin-watcher".to_owned())
            .spawn(move || {
                #[cfg(not(windows))]
                run_dev_watcher_loop(
                    &bridge,
                    &receiver,
                    debounce,
                    &worker_shutdown,
                    &worker_driver_slot,
                    &worker_roots,
                    &mut watched_dirs,
                );
                #[cfg(windows)]
                run_dev_watcher_loop(&bridge, &receiver, debounce, &worker_shutdown);
            })
        else {
            if let Ok(mut slot) = driver_slot.lock() {
                drop(slot.take());
            }
            return None;
        };

        Some(Self {
            driver_slot,
            sender: Some(sender),
            shutdown,
            worker_handle: Some(worker_handle),
        })
    }

    /// Drops the OS filesystem watcher handle immediately, signals the worker thread, and joins it.
    pub(crate) fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        let dropped = self
            .driver_slot
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        drop(dropped);
        if let Some(sender) = self.sender.take() {
            let _ = sender.try_send(DevWatcherSignal::Shutdown);
        }
        if let Some(handle) = self.worker_handle.take() {
            if handle.thread().id() != thread::current().id() {
                let _ = handle.join();
            }
        }
    }
}

impl Drop for DevPluginWatcher {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Attaches bounded non-recursive `inotify` watches to every non-ignored, non-symlink directory
/// beneath `roots` on Linux, skipping `.git/`, hidden directories, and `IGNORED_DEV_TOP_DIRS`.
#[cfg(not(windows))]
fn attach_linux_dev_watches(
    driver: &mut RecommendedWatcher,
    roots: &[PathBuf],
    watched_dirs: &mut BTreeSet<PathBuf>,
) -> bool {
    let mut desired = BTreeSet::new();
    for root in roots {
        collect_linux_watch_subdirs(root, &mut desired);
        if desired.len() >= MAX_DEV_WATCH_DIRS {
            break;
        }
    }

    let stale: Vec<PathBuf> = watched_dirs
        .iter()
        .filter(|path| !desired.contains(*path))
        .cloned()
        .collect();
    for old_path in stale {
        let _ = driver.unwatch(&old_path);
        watched_dirs.remove(&old_path);
    }

    for directory in desired {
        if watched_dirs.contains(&directory) {
            continue;
        }
        if driver
            .watch(&directory, RecursiveMode::NonRecursive)
            .is_ok()
        {
            watched_dirs.insert(directory);
        }
    }
    !watched_dirs.is_empty()
}

/// Attaches recursive OS directory watches on Windows (`1` OS handle per dev checkout root).
#[cfg(windows)]
fn attach_windows_dev_watches(driver: &mut RecommendedWatcher, roots: &[PathBuf]) -> bool {
    let mut attached_any = false;
    for root in roots {
        if driver.watch(root, RecursiveMode::Recursive).is_ok() {
            attached_any = true;
        }
    }
    attached_any
}

/// Walks one dev plugin root on Linux collecting non-hidden, non-ignored, non-symlink directories
/// up to [`MAX_DEV_WATCH_DIRS`].
#[cfg(not(windows))]
fn collect_linux_watch_subdirs(root: &Path, output: &mut BTreeSet<PathBuf>) {
    if output.len() >= MAX_DEV_WATCH_DIRS {
        return;
    }
    output.insert(root.to_path_buf());
    let mut pending = vec![(true, root.to_path_buf())];
    while let Some((is_top_level, current)) = pending.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry_result in entries {
            if output.len() >= MAX_DEV_WATCH_DIRS {
                return;
            }
            let Ok(entry) = entry_result else {
                continue;
            };
            let entry_path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                continue;
            }
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if name.starts_with('.') || (is_top_level && is_ignored_dev_top_dir(name)) {
                continue;
            }
            if output.insert(entry_path.clone()) {
                pending.push((false, entry_path));
            }
        }
    }
}

/// Collects verified non-symlink canonical dev plugin directories while deduplicating entries.
fn collect_verified_canonical_roots(dirs: &[PathBuf]) -> Vec<PathBuf> {
    let mut roots = Vec::with_capacity(dirs.len());
    for dir in dirs {
        let Ok(canonical) = verify_dev_plugin_root(dir) else {
            continue;
        };
        if !roots.contains(&canonical) {
            roots.push(canonical);
        }
    }
    roots
}

/// Returns true when a top-level checkout directory belongs to ignored non-runtime dev tooling.
fn is_ignored_dev_top_dir(segment: &str) -> bool {
    segment.starts_with('.')
        || IGNORED_DEV_TOP_DIRS
            .iter()
            .any(|ignored| segment.eq_ignore_ascii_case(ignored))
}

/// Returns true when `event_path` falls inside one of `roots` outside hidden and ignored dev trees.
fn is_relevant_dev_plugin_path(roots: &[PathBuf], event_path: &Path) -> bool {
    for root in roots {
        if let Some(relative) = normalize_vault_relative_path(event_path, root, cfg!(windows)) {
            let top_segment = relative.split('/').next().unwrap_or("");
            if !top_segment.is_empty() && !is_ignored_dev_top_dir(top_segment) {
                return true;
            }
        }
    }
    false
}

/// Reloads external and dev plugins through `bridge`, logging malformed edits as warnings without panicking.
fn perform_dev_plugin_reload(bridge: &CoreBridge) {
    match bridge.reload_external_plugins() {
        Ok(descriptors) => {
            let dev_count = descriptors.iter().filter(|entry| entry.dev_mode).count();
            let _ = bridge.log_event_lazy(
                LogLevel::Debug,
                LogSubsystem::Plugin,
                "dev_plugin_watcher.reloaded",
                None,
                |fields| {
                    fields.insert("dev_count".to_owned(), dev_count.to_string());
                },
            );
        }
        Err(error) => {
            let message = error.public_message();
            let code = error.code();
            let _ = bridge.log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Plugin,
                "dev_plugin_watcher.reload_failed",
                Some(message),
                |fields| {
                    fields.insert("error_code".to_owned(), code.to_owned());
                },
            );
            eprintln!("[warn][plugin] Dev plugin live reload failed ({code}): {message}");
        }
    }
}

/// Worker loop coalescing change signals with a trailing-edge debounce before calling
/// [`CoreBridge::reload_external_plugins`] off all local locks.
#[cfg(not(windows))]
fn run_dev_watcher_loop(
    bridge: &CoreBridge,
    receiver: &mpsc::Receiver<DevWatcherSignal>,
    debounce: Duration,
    shutdown: &AtomicBool,
    driver_slot: &Arc<Mutex<Option<RecommendedWatcher>>>,
    roots: &[PathBuf],
    watched_dirs: &mut BTreeSet<PathBuf>,
) {
    while let Ok(signal) = receiver.recv() {
        if shutdown.load(Ordering::Acquire) {
            return;
        }
        match signal {
            DevWatcherSignal::Shutdown => return,
            DevWatcherSignal::Changed => {
                if !wait_for_trailing_debounce(receiver, debounce, shutdown) {
                    return;
                }
                if let Ok(mut slot) = driver_slot.lock() {
                    if let Some(driver) = slot.as_mut() {
                        let _ = attach_linux_dev_watches(driver, roots, watched_dirs);
                    }
                }
                perform_dev_plugin_reload(bridge);
            }
        }
    }
}

/// Worker loop coalescing change signals with a trailing-edge debounce before calling
/// [`CoreBridge::reload_external_plugins`] off all local locks.
#[cfg(windows)]
fn run_dev_watcher_loop(
    bridge: &CoreBridge,
    receiver: &mpsc::Receiver<DevWatcherSignal>,
    debounce: Duration,
    shutdown: &AtomicBool,
) {
    while let Ok(signal) = receiver.recv() {
        if shutdown.load(Ordering::Acquire) {
            return;
        }
        match signal {
            DevWatcherSignal::Shutdown => return,
            DevWatcherSignal::Changed => {
                if !wait_for_trailing_debounce(receiver, debounce, shutdown) {
                    return;
                }
                perform_dev_plugin_reload(bridge);
            }
        }
    }
}

/// Evaluates whether a raw `notify` event should wake the dev plugin reload worker.
fn should_trigger_dev_reload(roots: &[PathBuf], result: notify::Result<Event>) -> bool {
    let Ok(event) = result else {
        return true;
    };
    if matches!(event.kind, EventKind::Access(_)) {
        return false;
    }
    if event.need_rescan() {
        return true;
    }
    event
        .paths
        .iter()
        .any(|path| is_relevant_dev_plugin_path(roots, path))
}

/// Waits until `debounce` elapses without further `Changed` signals; returns `false` on shutdown.
fn wait_for_trailing_debounce(
    receiver: &mpsc::Receiver<DevWatcherSignal>,
    debounce: Duration,
    shutdown: &AtomicBool,
) -> bool {
    let mut deadline = Instant::now() + debounce;
    loop {
        if shutdown.load(Ordering::Acquire) {
            return false;
        }
        let now = Instant::now();
        let Some(remaining) = deadline.checked_duration_since(now) else {
            return !shutdown.load(Ordering::Acquire);
        };
        match receiver.recv_timeout(remaining) {
            Ok(DevWatcherSignal::Changed) => {
                deadline = Instant::now() + debounce;
            }
            Ok(DevWatcherSignal::Shutdown) | Err(RecvTimeoutError::Disconnected) => {
                return false;
            }
            Err(RecvTimeoutError::Timeout) => return !shutdown.load(Ordering::Acquire),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use stratomicon_core::{MutationSource, RuntimeMode};

    use super::*;

    static WATCHER_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_dev_test_dir(label: &str) -> PathBuf {
        let sequence = WATCHER_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-dev-watcher-{label}-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn relevant_dev_plugin_path_skips_ignored_dev_trees_and_accepts_runtime_files() {
        let root = PathBuf::from("/tmp/sample-dev-plugin");
        let roots = [root];

        for ignored in [
            "/tmp/sample-dev-plugin/.git/HEAD",
            "/tmp/sample-dev-plugin/.github/workflows/ci.yml",
            "/tmp/sample-dev-plugin/tests/unit.test.js",
            "/tmp/sample-dev-plugin/docs/README.md",
            "/tmp/sample-dev-plugin/scripts/build.sh",
            "/tmp/sample-dev-plugin/types/index.d.ts",
            "/tmp/sample-dev-plugin/dist/sample.nomp",
            "/tmp/sample-dev-plugin/node_modules/pkg/index.js",
            "/tmp/sample-dev-plugin/target/debug/lib.rlib",
            "/tmp/other-plugin/ui/entry.js",
        ] {
            assert!(
                !is_relevant_dev_plugin_path(&roots, Path::new(ignored)),
                "expected ignored path `{ignored}` to be skipped"
            );
        }

        for relevant in [
            "/tmp/sample-dev-plugin/plugin.nom",
            "/tmp/sample-dev-plugin/ui/entry.js",
            "/tmp/sample-dev-plugin/assets/icon.svg",
            "/tmp/sample-dev-plugin/rulesets/schema.nom",
            "/tmp/sample-dev-plugin/views/board.nom",
            "/tmp/sample-dev-plugin/tool.wasm",
        ] {
            assert!(
                is_relevant_dev_plugin_path(&roots, Path::new(relevant)),
                "expected runtime path `{relevant}` to trigger reload"
            );
        }
    }

    #[test]
    fn dev_plugin_watcher_reloads_on_edit_and_survives_malformed_manifest() {
        let root = unique_dev_test_dir("live-reload");
        fs::create_dir_all(root.join("ui")).expect("create ui dir");
        fs::write(
            root.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7dEvWaTc01 2026-12-30T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id live-dev-watch\n",
                "    name \"Live Dev Watch\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    ui ui-main 2026-12-30T00:00:00Z {\n",
                "        entry \"ui/entry.js\"\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write plugin.nom");
        fs::write(root.join("ui/entry.js"), "export const rev = 1;\n").expect("write entry.js v1");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let initial = bridge
            .configure_dev_plugin_dirs(std::slice::from_ref(&root), false)
            .expect("configure dev plugin");
        let initial_sha = initial
            .iter()
            .find(|entry| entry.id == "live-dev-watch")
            .and_then(|entry| entry.package_sha256.clone())
            .expect("initial dev sha");

        let mut watcher = DevPluginWatcher::start_with_debounce(
            bridge.clone(),
            std::slice::from_ref(&root),
            Duration::from_millis(60),
        )
        .expect("start dev plugin watcher");

        fs::write(root.join("ui/entry.js"), "export const rev = 2;\n").expect("write entry.js v2");

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut updated_sha = initial_sha.clone();
        while Instant::now() < deadline {
            if let Ok(plugins) = bridge.list_plugins() {
                if let Some(current) = plugins
                    .iter()
                    .find(|entry| entry.id == "live-dev-watch")
                    .and_then(|entry| entry.package_sha256.clone())
                {
                    if current != initial_sha {
                        updated_sha = current;
                        break;
                    }
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert_ne!(
            updated_sha, initial_sha,
            "editing ui/entry.js must trigger a debounced live reload"
        );

        // Corrupting plugin.nom must log a warning without crashing or dropping prior plugin state.
        fs::write(root.join("plugin.nom"), "NOM 1.0.0\nbroken {").expect("write broken manifest");
        thread::sleep(Duration::from_millis(220));
        let preserved = bridge
            .list_plugins()
            .expect("list plugins after broken edit");
        let preserved_entry = preserved
            .iter()
            .find(|entry| entry.id == "live-dev-watch")
            .expect("previous dev plugin state must remain intact after broken manifest edit");
        assert_eq!(
            preserved_entry.package_sha256.as_deref(),
            Some(updated_sha.as_str())
        );

        watcher.shutdown();
        let _ = fs::remove_dir_all(&root);
    }
}
