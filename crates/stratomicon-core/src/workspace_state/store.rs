// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Fault-tolerant atomic on-disk persistence store for per-vault `workspace_state.json`.

use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde_json::Value as JsonValue;
use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;
use crate::fs_util::{
    ensure_vault_state_dir_safe, is_symlink_or_reparse_point, read_regular_file_bounded_bytes,
    write_utf8_atomically,
};

use super::types::{
    parse_and_sanitize_envelope, validate_state_payload, StoredWorkspaceStateFile,
    WorkspaceStateEntry, WorkspaceStatePayload, WorkspaceStateSnapshot, MAX_SHELL_STATE_BYTES,
    MAX_WORKSPACE_STATE_FILE_BYTES, MAX_WORKSPACE_STATE_PLUGINS, WORKSPACE_STATE_FILE_NAME,
};

/// Diagnostic outcome produced when attaching a vault's `workspace_state.json` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum WorkspaceStateLoadOutcome {
    /// No state file existed on disk or restoration was disabled.
    Empty,
    /// State file loaded cleanly (possibly dropping malformed individual entries).
    Loaded {
        /// Number of surviving plugin entries loaded.
        plugin_count: usize,
        /// Sanitized list of dropped malformed section tags, if any.
        dropped_entries: Vec<String>,
    },
    /// Outer state file was unreadable, symlinked, oversized, or corrupt and was ignored.
    Corrupt {
        /// Static machine-readable diagnostic reason code.
        reason: &'static str,
    },
}

/// Manages device-local disposable workspace state for the currently active vault.
pub(crate) struct WorkspaceStateStore {
    active_vault_id: Option<String>,
    file_path: Option<PathBuf>,
    stored: Option<StoredWorkspaceStateFile>,
}

impl WorkspaceStateStore {
    /// Creates an empty detached [`WorkspaceStateStore`].
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            active_vault_id: None,
            file_path: None,
            stored: None,
        }
    }

    /// Returns the attached vault identifier when workspace state storage is attached to a registered vault.
    #[must_use]
    pub(crate) fn active_vault_id(&self) -> Option<&str> {
        self.active_vault_id.as_deref()
    }

    /// Attaches an active vault and optionally loads its persisted `workspace_state.json` fault-tolerantly.
    pub(crate) fn attach_vault(
        &mut self,
        vault_id: &str,
        file_path: Option<PathBuf>,
        load_enabled: bool,
        plugin_quota: &dyn Fn(&str) -> usize,
    ) -> WorkspaceStateLoadOutcome {
        self.active_vault_id = Some(vault_id.to_owned());
        self.file_path = file_path;
        self.stored = None;

        if !load_enabled {
            return WorkspaceStateLoadOutcome::Empty;
        }
        let Some(path) = self.file_path.as_deref() else {
            return WorkspaceStateLoadOutcome::Empty;
        };
        if ensure_workspace_state_parent_dirs_safe(path, false).is_err() {
            return WorkspaceStateLoadOutcome::Corrupt {
                reason: "io_or_symlink_error",
            };
        }

        let bytes = match read_regular_file_bounded_bytes(
            path,
            MAX_WORKSPACE_STATE_FILE_BYTES,
            |length, max_length| CoreError::WorkspaceStateTooLarge { length, max_length },
        ) {
            Ok(data) => data,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                return WorkspaceStateLoadOutcome::Empty;
            }
            Err(CoreError::WorkspaceStateTooLarge { .. }) => {
                return WorkspaceStateLoadOutcome::Corrupt {
                    reason: "file_too_large",
                };
            }
            Err(_) => {
                return WorkspaceStateLoadOutcome::Corrupt {
                    reason: "io_or_symlink_error",
                };
            }
        };

        match parse_and_sanitize_envelope(&bytes, vault_id, plugin_quota) {
            Ok((envelope, dropped_entries)) => {
                let plugin_count = envelope.plugins.len();
                self.stored = Some(envelope);
                WorkspaceStateLoadOutcome::Loaded {
                    dropped_entries,
                    plugin_count,
                }
            }
            Err(reason) => WorkspaceStateLoadOutcome::Corrupt { reason },
        }
    }

    /// Deletes the active vault's `workspace_state.json` on disk first and clears in-memory state
    /// only after disk deletion succeeds.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when disk deletion fails for an existing file or non-regular path.
    pub(crate) fn clear_active(&mut self) -> Result<bool, CoreError> {
        let deleted_disk = if let Some(path) = self.file_path.as_deref() {
            delete_workspace_state_file(path)?
        } else {
            false
        };
        let had_memory = self.stored.take().is_some();
        Ok(had_memory || deleted_disk)
    }

    /// Removes only `plugin_id`'s state entry and persists atomically (deleting empty files).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or atomic persistence fails.
    pub(crate) fn clear_plugin(&mut self, plugin_id: &str) -> Result<bool, CoreError> {
        let Some(existing) = self.stored.as_ref() else {
            return Ok(false);
        };
        if !existing.plugins.contains_key(plugin_id) {
            return Ok(false);
        }
        let mut candidate = existing.clone();
        candidate.plugins.remove(plugin_id);
        candidate.updated_utc = NomUtcTimestamp::now().to_string();
        self.commit_candidate(candidate)?;
        Ok(true)
    }

    /// Detaches the active vault from memory without modifying any file on disk.
    pub(crate) fn detach_vault(&mut self) {
        self.active_vault_id = None;
        self.file_path = None;
        self.stored = None;
    }

    /// Returns true when this store is currently attached to a registered open vault.
    #[must_use]
    pub(crate) const fn is_attached(&self) -> bool {
        self.active_vault_id.is_some()
    }

    /// Returns a cloned plugin state entry for `plugin_id` when present.
    #[must_use]
    pub(crate) fn plugin_entry(&self, plugin_id: &str) -> Option<WorkspaceStateEntry> {
        self.stored
            .as_ref()
            .and_then(|envelope| envelope.plugins.get(plugin_id))
            .cloned()
    }

    /// Applies Shell and per-plugin state updates in a single atomic disk write.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, bounds fail, or disk persistence fails.
    pub(crate) fn save_batch(
        &mut self,
        shell: Option<&WorkspaceStatePayload>,
        plugins: &BTreeMap<String, Option<(&WorkspaceStatePayload, usize)>>,
    ) -> Result<usize, CoreError> {
        let Some(vault_id) = self.active_vault_id.clone() else {
            return Err(CoreError::VaultNotOpen);
        };
        let now = NomUtcTimestamp::now();
        let now_str = now.to_string();
        let mut candidate = self
            .stored
            .clone()
            .unwrap_or_else(|| StoredWorkspaceStateFile::new(vault_id, now));

        if let Some(shell_payload) = shell {
            validate_state_payload(
                shell_payload.version,
                &shell_payload.data,
                MAX_SHELL_STATE_BYTES,
            )?;
            candidate.shell = Some(WorkspaceStateEntry {
                data: shell_payload.data.clone(),
                updated_utc: Some(now_str.clone()),
                version: shell_payload.version,
            });
        }

        apply_plugin_batch_updates(&mut candidate, plugins, &now_str)?;
        candidate.updated_utc = now_str;
        self.commit_candidate(candidate)
    }

    /// Updates only `plugin_id`'s state entry under `max_bytes` and persists atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, validation/quota fails, or persistence fails.
    pub(crate) fn save_plugin(
        &mut self,
        plugin_id: &str,
        version: u32,
        data: JsonValue,
        max_bytes: usize,
    ) -> Result<usize, CoreError> {
        let Some(vault_id) = self.active_vault_id.clone() else {
            return Err(CoreError::VaultNotOpen);
        };
        validate_state_payload(version, &data, max_bytes)?;
        let now = NomUtcTimestamp::now();
        let now_str = now.to_string();
        let mut candidate = self
            .stored
            .clone()
            .unwrap_or_else(|| StoredWorkspaceStateFile::new(vault_id, now));
        if !candidate.plugins.contains_key(plugin_id)
            && candidate.plugins.len() >= MAX_WORKSPACE_STATE_PLUGINS
        {
            return Err(CoreError::WorkspaceStateTooLarge {
                length: candidate.plugins.len() + 1,
                max_length: MAX_WORKSPACE_STATE_PLUGINS,
            });
        }
        candidate.plugins.insert(
            plugin_id.to_owned(),
            WorkspaceStateEntry {
                data,
                updated_utc: Some(now_str.clone()),
                version,
            },
        );
        candidate.updated_utc = now_str;
        self.commit_candidate(candidate)
    }

    /// Updates only the Shell-owned state entry and persists atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, validation fails, or persistence fails.
    pub(crate) fn save_shell(&mut self, version: u32, data: JsonValue) -> Result<usize, CoreError> {
        let Some(vault_id) = self.active_vault_id.clone() else {
            return Err(CoreError::VaultNotOpen);
        };
        validate_state_payload(version, &data, MAX_SHELL_STATE_BYTES)?;
        let now = NomUtcTimestamp::now();
        let now_str = now.to_string();
        let mut candidate = self
            .stored
            .clone()
            .unwrap_or_else(|| StoredWorkspaceStateFile::new(vault_id, now));
        candidate.shell = Some(WorkspaceStateEntry {
            data,
            updated_utc: Some(now_str.clone()),
            version,
        });
        candidate.updated_utc = now_str;
        self.commit_candidate(candidate)
    }

    /// Builds a read-only [`WorkspaceStateSnapshot`] reflecting `enabled` and `vault_epoch`.
    #[must_use]
    pub(crate) fn snapshot(&self, enabled: bool, vault_epoch: u64) -> WorkspaceStateSnapshot {
        if !enabled {
            return WorkspaceStateSnapshot {
                enabled: false,
                plugins: BTreeMap::new(),
                shell: None,
                vault_epoch,
                vault_id: self.active_vault_id.clone(),
            };
        }
        let (shell, plugins) = self
            .stored
            .as_ref()
            .map_or((None, BTreeMap::new()), |envelope| {
                (envelope.shell.clone(), envelope.plugins.clone())
            });
        WorkspaceStateSnapshot {
            enabled: true,
            plugins,
            shell,
            vault_epoch,
            vault_id: self.active_vault_id.clone(),
        }
    }

    /// Persists `candidate` atomically (or deletes the file when empty) and commits in memory.
    fn commit_candidate(
        &mut self,
        candidate: StoredWorkspaceStateFile,
    ) -> Result<usize, CoreError> {
        if candidate.is_empty() {
            let _ = self.clear_active()?;
            return Ok(0);
        }
        let serialized = candidate.to_bounded_json()?;
        let byte_len = serialized.len();
        if let Some(path) = self.file_path.as_deref() {
            ensure_workspace_state_parent_dirs_safe(path, true)?;
            write_utf8_atomically(
                path,
                WORKSPACE_STATE_FILE_NAME,
                ".tmp",
                &serialized,
                true,
                CoreError::InvalidVaultPathSegment,
            )?;
        }
        self.stored = Some(candidate);
        Ok(byte_len)
    }
}

impl Default for WorkspaceStateStore {
    fn default() -> Self {
        Self::new()
    }
}

/// Safely deletes a single non-symlink regular `workspace_state.json` file if present.
///
/// # Errors
///
/// Returns [`CoreError`] when removing an existing regular file fails.
pub(crate) fn delete_workspace_state_file(path: &Path) -> Result<bool, CoreError> {
    ensure_workspace_state_parent_dirs_safe(path, false)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    match fs::remove_file(path) {
        Ok(()) => {
            if let Some(parent) = path.parent() {
                if parent.file_name().and_then(|name| name.to_str()) == Some("state") {
                    let _ = fs::remove_dir(parent);
                }
            }
            Ok(true)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Applies validated plugin removals before insertions onto `candidate` so simultaneous
/// replacement at [`MAX_WORKSPACE_STATE_PLUGINS`] capacity succeeds cleanly.
fn apply_plugin_batch_updates(
    candidate: &mut StoredWorkspaceStateFile,
    plugins: &BTreeMap<String, Option<(&WorkspaceStatePayload, usize)>>,
    now_str: &str,
) -> Result<(), CoreError> {
    for (plugin_id, update) in plugins {
        if update.is_none() {
            candidate.plugins.remove(plugin_id);
        }
    }
    for (plugin_id, update) in plugins {
        let Some((payload, max_bytes)) = update else {
            continue;
        };
        validate_state_payload(payload.version, &payload.data, *max_bytes)?;
        if !candidate.plugins.contains_key(plugin_id)
            && candidate.plugins.len() >= MAX_WORKSPACE_STATE_PLUGINS
        {
            return Err(CoreError::WorkspaceStateTooLarge {
                length: candidate.plugins.len() + 1,
                max_length: MAX_WORKSPACE_STATE_PLUGINS,
            });
        }
        candidate.plugins.insert(
            plugin_id.clone(),
            WorkspaceStateEntry {
                data: payload.data.clone(),
                updated_utc: Some(now_str.to_owned()),
                version: payload.version,
            },
        );
    }
    Ok(())
}

/// Verifies (and optionally creates) the enclosing `<vault_id>/state` parent directory chain of
/// a per-vault `workspace.json` path without following symlinks or escaping containment.
fn ensure_workspace_state_parent_dirs_safe(
    path: &Path,
    allow_create: bool,
) -> Result<(), CoreError> {
    let Some(state_dir) = path.parent() else {
        return Ok(());
    };
    match ensure_vault_state_dir_safe(
        state_dir,
        allow_create,
        "Vault workspace-state directory must be a non-symlink directory.",
    ) {
        Ok(()) => Ok(()),
        Err(CoreError::Io(error)) if error.kind() == ErrorKind::InvalidInput => {
            Err(CoreError::InvalidVaultPathSegment)
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::json;

    use crate::workspace_state::MAX_EXTERNAL_PLUGIN_STATE_BYTES;

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn workspace_state_store_round_trips_and_recovers_from_corrupt_disk_file() {
        let dir = unique_temp_dir("workspace-state-store");
        let file_path = dir.join(WORKSPACE_STATE_FILE_NAME);
        let vault_id = "8pQr2mK4nV";

        let mut store = WorkspaceStateStore::new();
        assert_eq!(
            store.attach_vault(vault_id, Some(file_path.clone()), true, &|_| {
                MAX_EXTERNAL_PLUGIN_STATE_BYTES
            }),
            WorkspaceStateLoadOutcome::Empty
        );
        let _ = store
            .save_shell(1, json!({ "activeViewportId": "nom-workspace" }))
            .expect("save shell state");
        let _ = store
            .save_plugin(
                "app-docs",
                1,
                json!({ "split": true }),
                MAX_EXTERNAL_PLUGIN_STATE_BYTES,
            )
            .expect("save plugin state");

        let mut reloaded = WorkspaceStateStore::new();
        assert_eq!(
            reloaded.attach_vault(vault_id, Some(file_path.clone()), true, &|_| {
                MAX_EXTERNAL_PLUGIN_STATE_BYTES
            }),
            WorkspaceStateLoadOutcome::Loaded {
                dropped_entries: Vec::new(),
                plugin_count: 1,
            }
        );
        let snapshot = reloaded.snapshot(true, 1);
        assert_eq!(
            snapshot.shell.as_ref().map(|entry| &entry.data),
            Some(&json!({ "activeViewportId": "nom-workspace" }))
        );
        assert_eq!(
            snapshot.plugins.get("app-docs").map(|entry| &entry.data),
            Some(&json!({ "split": true }))
        );

        fs::write(&file_path, "{corrupt json").expect("write corrupt state");
        let mut corrupt_reload = WorkspaceStateStore::new();
        assert_eq!(
            corrupt_reload.attach_vault(vault_id, Some(file_path.clone()), true, &|_| {
                MAX_EXTERNAL_PLUGIN_STATE_BYTES
            }),
            WorkspaceStateLoadOutcome::Corrupt {
                reason: "invalid_json",
            }
        );
        assert!(corrupt_reload.snapshot(true, 2).shell.is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_batch_applies_removals_before_insertions_at_max_plugin_capacity() {
        let mut store = WorkspaceStateStore::new();
        assert_eq!(
            store.attach_vault("8pQr2mK4nV", None, true, &|_| {
                MAX_EXTERNAL_PLUGIN_STATE_BYTES
            }),
            WorkspaceStateLoadOutcome::Empty
        );

        for index in 0..MAX_WORKSPACE_STATE_PLUGINS {
            let plugin_id = format!("plug-{index:03}");
            let _ = store
                .save_plugin(
                    &plugin_id,
                    1,
                    json!({ "idx": index }),
                    MAX_EXTERNAL_PLUGIN_STATE_BYTES,
                )
                .expect("seed up to MAX_WORKSPACE_STATE_PLUGINS");
        }

        // Insert a key sorting before the removed key ("aaa-new" < "plug-127").
        let new_payload = WorkspaceStatePayload {
            data: json!({ "fresh": true }),
            version: 1,
        };
        let mut batch: BTreeMap<String, Option<(&WorkspaceStatePayload, usize)>> = BTreeMap::new();
        batch.insert(
            "aaa-new".to_owned(),
            Some((&new_payload, MAX_EXTERNAL_PLUGIN_STATE_BYTES)),
        );
        batch.insert("plug-127".to_owned(), None);
        let _ = store
            .save_batch(None, &batch)
            .expect("simultaneous removal and insertion at 128 cap must succeed");

        let snapshot = store.snapshot(true, 1);
        assert_eq!(snapshot.plugins.len(), MAX_WORKSPACE_STATE_PLUGINS);
        assert!(snapshot.plugins.contains_key("aaa-new"));
        assert!(!snapshot.plugins.contains_key("plug-127"));
    }

    #[test]
    fn failed_clear_when_state_path_is_non_regular_preserves_in_memory_state() {
        let directory = unique_temp_dir("ws-clear-non-regular");
        fs::create_dir_all(&directory).expect("create dir");
        let file_path = directory.join(WORKSPACE_STATE_FILE_NAME);

        let mut store = WorkspaceStateStore::new();
        let _ = store.attach_vault("8pQr2mK4nV", Some(file_path.clone()), true, &|_| {
            MAX_EXTERNAL_PLUGIN_STATE_BYTES
        });
        let _ = store
            .save_plugin(
                "app-docs",
                1,
                json!({ "tab": "one" }),
                MAX_EXTERNAL_PLUGIN_STATE_BYTES,
            )
            .expect("save plugin");
        assert!(file_path.is_file());

        // Replace workspace_state.json with a directory so delete_workspace_state_file fails on every OS.
        fs::remove_file(&file_path).expect("remove regular state file");
        fs::create_dir(&file_path).expect("replace state file with directory");

        let error = store.clear_plugin("app-docs");
        assert!(
            matches!(error, Err(CoreError::InvalidVaultPathSegment)),
            "clearing against non-regular state path must fail"
        );
        assert!(
            store.plugin_entry("app-docs").is_some(),
            "in-memory state must stay intact after failed clear_plugin"
        );

        // Also test save_batch clearing the last plugin preserves memory on failure.
        let mut clear_batch: BTreeMap<String, Option<(&WorkspaceStatePayload, usize)>> =
            BTreeMap::new();
        clear_batch.insert("app-docs".to_owned(), None);
        let batch_error = store.save_batch(None, &clear_batch);
        assert!(matches!(
            batch_error,
            Err(CoreError::InvalidVaultPathSegment)
        ));
        assert!(
            store.plugin_entry("app-docs").is_some(),
            "in-memory state must stay intact after failed save_batch clear"
        );

        // Also test direct clear_active preserves memory on failure.
        let active_error = store.clear_active();
        assert!(matches!(
            active_error,
            Err(CoreError::InvalidVaultPathSegment)
        ));
        assert!(
            store.plugin_entry("app-docs").is_some(),
            "in-memory state must stay intact after failed clear_active"
        );

        // Restore a regular file and verify retry succeeds and removes it.
        fs::remove_dir(&file_path).expect("remove blocking directory");
        fs::write(&file_path, "{}").expect("restore regular file");
        assert!(
            store
                .clear_plugin("app-docs")
                .expect("retry clear_plugin must succeed"),
            "retry clear_plugin must delete the on-disk file"
        );
        assert!(!file_path.exists());
        assert!(store.plugin_entry("app-docs").is_none());

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn failed_clear_plugin_must_preserve_in_memory_state_consistent_with_disk() {
        use std::os::unix::fs::PermissionsExt;

        let directory = unique_temp_dir("ws-clear-atomicity");
        fs::create_dir_all(&directory).expect("create dir");
        let file_path = directory.join(WORKSPACE_STATE_FILE_NAME);

        let mut store = WorkspaceStateStore::new();
        let _ = store.attach_vault("8pQr2mK4nV", Some(file_path.clone()), true, &|_| {
            MAX_EXTERNAL_PLUGIN_STATE_BYTES
        });
        let _ = store
            .save_plugin(
                "app-docs",
                1,
                json!({ "tab": "one" }),
                MAX_EXTERNAL_PLUGIN_STATE_BYTES,
            )
            .expect("save plugin");
        assert!(file_path.is_file());

        // Simulate transient unlink failure via read-only parent directory.
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o555)).expect("chmod 555");
        let error = store.clear_plugin("app-docs");
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).expect("restore perms");

        assert!(error.is_err(), "unlink in read-only dir must fail");
        assert!(
            file_path.is_file(),
            "disk file still exists after failed unlink"
        );
        assert!(
            store.plugin_entry("app-docs").is_some(),
            "in-memory state must remain consistent with disk after failed clear"
        );
        assert!(
            store
                .clear_plugin("app-docs")
                .expect("retry clear must succeed"),
            "retry clear_plugin must delete the on-disk file"
        );
        assert!(!file_path.exists());
        assert!(store.plugin_entry("app-docs").is_none());

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn attach_vault_rejects_symlinked_vault_local_and_vaults_parent_directories() {
        use std::os::unix::fs::symlink;

        let root = unique_temp_dir("ws-attach-parent-symlink");
        let state_root = root.join("state");
        let vaults_dir = state_root.join("vaults");
        let outside_dir = root.join("outside");
        fs::create_dir_all(&vaults_dir).expect("create vaults dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");

        let vault_id = "8pQr2mK4nV";
        let outside_payload = json!({
            "schemaVersion": 1,
            "vaultId": vault_id,
            "updatedUtc": "2026-12-26T12:00:00Z",
            "plugins": {
                "app-docs": { "version": 1, "data": { "leaked": true } }
            }
        });
        let encoded_payload = serde_json::to_string(&outside_payload).expect("encode payload");
        fs::write(
            outside_dir.join(WORKSPACE_STATE_FILE_NAME),
            &encoded_payload,
        )
        .expect("write outside workspace state");

        let linked_vault_dir = vaults_dir.join(vault_id);
        symlink(&outside_dir, &linked_vault_dir).expect("symlink vault local dir");

        let mut store = WorkspaceStateStore::new();
        let outcome = store.attach_vault(
            vault_id,
            Some(linked_vault_dir.join(WORKSPACE_STATE_FILE_NAME)),
            true,
            &|_| MAX_EXTERNAL_PLUGIN_STATE_BYTES,
        );
        assert_eq!(
            outcome,
            WorkspaceStateLoadOutcome::Corrupt {
                reason: "io_or_symlink_error",
            },
            "attach_vault must reject symlinked <vault_id> parent directory"
        );
        assert!(store.snapshot(true, 1).plugins.is_empty());

        // Also verify a symlinked enclosing `vaults/` directory is rejected.
        let outside_vaults_root = root.join("outside-vaults");
        let outside_vault_dir = outside_vaults_root.join(vault_id);
        fs::create_dir_all(&outside_vault_dir).expect("create outside vaults target");
        fs::write(
            outside_vault_dir.join(WORKSPACE_STATE_FILE_NAME),
            &encoded_payload,
        )
        .expect("write outside vaults workspace state");
        let second_state_root = root.join("state-linked-vaults");
        fs::create_dir_all(&second_state_root).expect("create second state root");
        let symlinked_parent_root = second_state_root.join("vaults");
        symlink(&outside_vaults_root, &symlinked_parent_root).expect("symlink vaults dir");

        let mut second_store = WorkspaceStateStore::new();
        let second_outcome = second_store.attach_vault(
            vault_id,
            Some(
                symlinked_parent_root
                    .join(vault_id)
                    .join(WORKSPACE_STATE_FILE_NAME),
            ),
            true,
            &|_| MAX_EXTERNAL_PLUGIN_STATE_BYTES,
        );
        assert_eq!(
            second_outcome,
            WorkspaceStateLoadOutcome::Corrupt {
                reason: "io_or_symlink_error",
            },
            "attach_vault must reject symlinked vaults/ parent directory"
        );
        assert!(second_store.snapshot(true, 1).plugins.is_empty());

        let _ = fs::remove_dir_all(&root);
    }
}
