// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Lightweight durable recovery ledger (`<state_dir>/index-recovery.json`, under
//! `<app_local_data_dir>/vaults/<vault_id>/`) and in-memory [`IndexHealthTracker`] for the
//! `SQLite` consistency state machine.
//!
//! The ledger is persisted strictly outside `SQLite` and outside tracked vault content so pending
//! dirty paths and active rebuild markers survive crashes between Stage 3 (disk commit) and
//! Stage 4 (`SQLite` index update) even when `index.sqlite3` is locked or corrupt.

use std::collections::BTreeSet;
use std::fs;
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use stratomicon_library::{is_taggable_media_path, is_xmp_sidecar_path};

use crate::error::CoreError;
use crate::fs_util::{
    is_symlink_or_reparse_point, read_regular_file_bounded_utf8, remove_file_if_exists,
    write_utf8_atomically,
};
use crate::index_health::{
    DirtyLedgerScope, IndexHealthSnapshot, IndexHealthStatus, INDEX_RECOVERY_LEDGER_FILE_NAME,
    MAX_RECOVERY_LEDGER_BYTES, MAX_RECOVERY_LEDGER_ENTRIES,
};
use crate::runtime::{RelativeFolderPath, RelativeNomPath, RelativeVaultPath};

use super::schema::ensure_safe_internal_metadata_dir;

/// Schema version tag written to `index-recovery.json`.
const RECOVERY_LEDGER_SCHEMA_VERSION: u64 = 1;

/// Durable recovery state serialized to `<state_dir>/index-recovery.json`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct RecoveryLedgerState {
    /// Vault-relative `.nom` file paths pending targeted `SQLite` synchronization.
    pub(crate) dirty_paths: BTreeSet<String>,
    /// Vault-relative folder prefixes pending targeted subtree reconciliation.
    pub(crate) dirty_prefixes: BTreeSet<String>,
    /// True when targeted single-file repair is insufficient and a full rebuild is required.
    pub(crate) full_rebuild_required: bool,
    /// True while a full staging rebuild is actively in flight (crash marker).
    pub(crate) rebuilding: bool,
}

impl RecoveryLedgerState {
    /// Returns true when no dirty paths, folder prefixes, or rebuild markers remain.
    #[must_use]
    pub(crate) fn is_clean(&self) -> bool {
        self.dirty_paths.is_empty()
            && self.dirty_prefixes.is_empty()
            && !self.full_rebuild_required
            && !self.rebuilding
    }

    /// Loads `index-recovery.json` from `ledger_path`, classifying missing, valid, or corrupt state.
    #[must_use]
    pub(crate) fn load(ledger_path: &Path) -> RecoveryLedgerLoadOutcome {
        let Some(metadata_dir) = ledger_path.parent() else {
            return RecoveryLedgerLoadOutcome::Corrupt(
                "Recovery ledger path has no metadata directory.".to_owned(),
            );
        };
        if ensure_safe_internal_metadata_dir(metadata_dir, false).is_err() {
            return RecoveryLedgerLoadOutcome::Corrupt(
                "Vault metadata directory could not be verified safely.".to_owned(),
            );
        }

        let raw_text = match read_regular_file_bounded_utf8(
            ledger_path,
            MAX_RECOVERY_LEDGER_BYTES,
            |length, max_length| CoreError::WorkspaceStateTooLarge { length, max_length },
        ) {
            Ok(text) => text,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                return RecoveryLedgerLoadOutcome::Clean;
            }
            Err(_) => {
                return RecoveryLedgerLoadOutcome::Corrupt(
                    "Recovery ledger could not be read safely.".to_owned(),
                );
            }
        };

        let parsed: Value = match serde_json::from_str(&raw_text) {
            Ok(value) => value,
            Err(_) => {
                return RecoveryLedgerLoadOutcome::Corrupt(
                    "Recovery ledger contains invalid JSON.".to_owned(),
                );
            }
        };
        match Self::from_json_value(&parsed) {
            Some(state) if state.is_clean() => {
                let _ = remove_file_if_exists(ledger_path);
                RecoveryLedgerLoadOutcome::Clean
            }
            Some(state) => RecoveryLedgerLoadOutcome::Loaded(state),
            None => RecoveryLedgerLoadOutcome::Corrupt(
                "Recovery ledger schema or entry validation failed.".to_owned(),
            ),
        }
    }

    /// Persists the recovery ledger atomically to `ledger_path`, deleting the file when clean.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::WorkspaceStateTooLarge`] when the serialized ledger exceeds
    /// [`MAX_RECOVERY_LEDGER_BYTES`], or [`CoreError::Io`] when metadata validation, deleting, or
    /// atomically writing `ledger_path` fails.
    pub(crate) fn persist(&self, ledger_path: &Path) -> Result<(), CoreError> {
        let metadata_dir = ledger_path
            .parent()
            .ok_or(CoreError::InvalidRelativeVaultPath)?;
        if self.is_clean() {
            ensure_safe_internal_metadata_dir(metadata_dir, false)?;
            verify_ledger_target_regular_or_absent(ledger_path)?;
            return remove_file_if_exists(ledger_path);
        }
        ensure_safe_internal_metadata_dir(metadata_dir, true)?;
        verify_ledger_target_regular_or_absent(ledger_path)?;
        let encoded = self.to_json_string()?;
        if encoded.len() > MAX_RECOVERY_LEDGER_BYTES {
            return Err(CoreError::WorkspaceStateTooLarge {
                length: encoded.len(),
                max_length: MAX_RECOVERY_LEDGER_BYTES,
            });
        }
        write_utf8_atomically(
            ledger_path,
            "stratomicon-index-recovery",
            ".json.tmp",
            &encoded,
            false,
            CoreError::InvalidRelativeVaultPath,
        )
    }

    /// Returns true when serializing this ledger state (accounting for the 1-byte JSON growth
    /// when `rebuilding: true` later flips to `false`) would exceed [`MAX_RECOVERY_LEDGER_BYTES`].
    fn exceeds_max_encoded_bytes(&self) -> bool {
        let Ok(encoded) = self.to_json_string() else {
            return true;
        };
        let rebuilding_clear_growth = usize::from(self.rebuilding);
        encoded.len().saturating_add(rebuilding_clear_growth) > MAX_RECOVERY_LEDGER_BYTES
    }

    /// Parses and validates a JSON object into [`RecoveryLedgerState`].
    fn from_json_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let version = object.get("schema_version")?.as_u64()?;
        if version != RECOVERY_LEDGER_SCHEMA_VERSION {
            return None;
        }
        let dirty_paths = parse_safe_nom_path_set(object.get("dirty_paths")?)?;
        let dirty_prefixes = parse_safe_folder_prefix_set(object.get("dirty_prefixes")?)?;
        if dirty_paths.len().saturating_add(dirty_prefixes.len()) > MAX_RECOVERY_LEDGER_ENTRIES {
            return None;
        }
        let full_rebuild_required = object.get("full_rebuild_required")?.as_bool()?;
        let rebuilding = object.get("rebuilding")?.as_bool()?;
        Some(Self {
            dirty_paths,
            dirty_prefixes,
            full_rebuild_required,
            rebuilding,
        })
    }

    /// Serializes this recovery state into deterministic pretty-printed UTF-8 JSON with trailing LF.
    fn to_json_string(&self) -> Result<String, CoreError> {
        let mut root = Map::new();
        root.insert(
            "schema_version".to_owned(),
            Value::from(RECOVERY_LEDGER_SCHEMA_VERSION),
        );
        root.insert(
            "dirty_paths".to_owned(),
            Value::Array(
                self.dirty_paths
                    .iter()
                    .map(|path| Value::String(path.clone()))
                    .collect(),
            ),
        );
        root.insert(
            "dirty_prefixes".to_owned(),
            Value::Array(
                self.dirty_prefixes
                    .iter()
                    .map(|prefix| Value::String(prefix.clone()))
                    .collect(),
            ),
        );
        root.insert(
            "full_rebuild_required".to_owned(),
            Value::Bool(self.full_rebuild_required),
        );
        root.insert("rebuilding".to_owned(), Value::Bool(self.rebuilding));
        let mut encoded = serde_json::to_string_pretty(&Value::Object(root))
            .map_err(|error| CoreError::Io(std::io::Error::new(ErrorKind::InvalidData, error)))?;
        encoded.push('\n');
        Ok(encoded)
    }
}

/// Outcome of reading `<state_dir>/index-recovery.json` on vault startup.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum RecoveryLedgerLoadOutcome {
    /// No ledger file existed or it contained no pending work.
    Clean,
    /// Ledger file was unreadable, malformed, oversized, symlinked, or failed validation.
    Corrupt(String),
    /// Ledger file contained valid pending recovery entries or rebuild markers.
    Loaded(RecoveryLedgerState),
}

/// In-flight Stage 3 to Stage 4 bracket token tracking entries pre-marked in `index-recovery.json`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct PendingCommitToken {
    all_paths: Vec<String>,
    all_prefixes: Vec<String>,
    ledger_persist_failed: bool,
    newly_added_paths: Vec<String>,
    newly_added_prefixes: Vec<String>,
    set_full_rebuild_required: bool,
}

impl PendingCommitToken {
    /// Returns true when this token tracks no file paths or folder prefixes.
    #[must_use]
    pub(crate) fn is_empty(&self) -> bool {
        self.all_paths.is_empty() && self.all_prefixes.is_empty()
    }
}

/// Productive tracker owning the active vault's `SQLite` consistency state machine and durable
/// recovery ledger (`index-recovery.json`).
#[derive(Clone, Debug)]
pub(crate) struct IndexHealthTracker {
    ledger: RecoveryLedgerState,
    ledger_path: PathBuf,
    observable_dirty_paths: BTreeSet<String>,
    observable_dirty_prefixes: BTreeSet<String>,
    snapshot: IndexHealthSnapshot,
}

impl IndexHealthTracker {
    /// Creates a new clean tracker bound to `<state_dir>/index-recovery.json`.
    #[must_use]
    pub(crate) fn new(state_dir: &Path) -> Self {
        Self {
            ledger: RecoveryLedgerState::default(),
            ledger_path: recovery_ledger_path(state_dir),
            observable_dirty_paths: BTreeSet::new(),
            observable_dirty_prefixes: BTreeSet::new(),
            snapshot: IndexHealthSnapshot::current(),
        }
    }

    /// Creates a tracker initialized from a pre-existing [`RecoveryLedgerState`] loaded on startup.
    #[must_use]
    pub(crate) fn from_loaded_ledger(
        state_dir: &Path,
        ledger: RecoveryLedgerState,
        initial_status: IndexHealthStatus,
        last_error: Option<String>,
    ) -> Self {
        let mut tracker = Self::new(state_dir);
        tracker.observable_dirty_paths = ledger.dirty_paths.clone();
        tracker.observable_dirty_prefixes = ledger.dirty_prefixes.clone();
        tracker.ledger = ledger;
        tracker.apply_observable_state(initial_status, last_error);
        tracker
    }

    /// Marks the start of a full `SQLite` index rebuild, persisting `rebuilding = true` to the ledger.
    ///
    /// Returns `Some(snapshot)` when the observable health snapshot changed.
    pub(crate) fn begin_rebuilding(&mut self) -> Option<IndexHealthSnapshot> {
        self.ledger.rebuilding = true;
        let _ = self.ledger.persist(&self.ledger_path);
        let preserved_error = self.snapshot.last_error.clone();
        self.apply_observable_state(IndexHealthStatus::Rebuilding, preserved_error)
    }

    /// Returns true when `relative_path` is tracked as dirty directly, under a dirty folder
    /// prefix, or while a full rebuild is pending/active.
    #[must_use]
    pub(crate) fn has_dirty_path(&self, relative_path: &str) -> bool {
        if self.ledger.full_rebuild_required
            || self.ledger.rebuilding
            || self.ledger.dirty_paths.contains(relative_path)
            || self.observable_dirty_paths.contains(relative_path)
        {
            return true;
        }
        let matches_prefix = |prefix: &String| {
            relative_path
                .strip_prefix(prefix.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
        };
        self.ledger.dirty_prefixes.iter().any(matches_prefix)
            || self.observable_dirty_prefixes.iter().any(matches_prefix)
    }

    /// Removes one resolved path from the durable recovery ledger without clearing unrelated entries.
    pub(crate) fn clear_repaired_path(&mut self, relative_path: &str) {
        self.ledger.dirty_paths.remove(relative_path);
        self.observable_dirty_paths.remove(relative_path);
    }

    /// Removes one resolved folder prefix from the durable recovery ledger without clearing unrelated entries.
    pub(crate) fn clear_repaired_prefix(&mut self, relative_prefix: &str) {
        self.ledger.dirty_prefixes.remove(relative_prefix);
        self.observable_dirty_prefixes.remove(relative_prefix);
    }

    /// Removes all dirty file paths and dirty folder prefixes strictly beneath `folder_prefix`
    /// after targeted subtree reconciliation has synced the entire subtree against disk.
    pub(crate) fn clear_repaired_subtree_entries(&mut self, folder_prefix: &str) {
        let _ = self.remove_subtree_entries(folder_prefix);
    }

    /// Heals only entries in `scope` that are already present in the recovery ledger after a
    /// clean Stage 4 external reconciliation, performing zero ledger mutations or disk I/O when
    /// none of `scope`'s entries were dirty.
    pub(crate) fn clear_synced_scope(
        &mut self,
        scope: &DirtyLedgerScope,
    ) -> Option<IndexHealthSnapshot> {
        if scope.is_empty() {
            return None;
        }
        let (paths, prefixes) = scope_entries(scope);
        let mut removed_any = false;
        for path in &paths {
            if self.ledger.dirty_paths.remove(path) {
                removed_any = true;
            }
            if self.observable_dirty_paths.remove(path) {
                removed_any = true;
            }
        }
        for prefix in &prefixes {
            if self.ledger.dirty_prefixes.remove(prefix) {
                removed_any = true;
            }
            if self.observable_dirty_prefixes.remove(prefix) {
                removed_any = true;
            }
            if self.remove_subtree_entries(prefix) {
                removed_any = true;
            }
        }
        if !removed_any {
            return None;
        }
        self.persist_and_finalize_synced_state()
    }

    /// Completes a Stage 4 update that succeeded, clearing both newly marked and previously dirty
    /// paths for this scope (opportunistic self-healing).
    ///
    /// Returns `Some(snapshot)` when observable index health changed (for example `Dirty -> Current`).
    pub(crate) fn complete_commit_synced(
        &mut self,
        token: &PendingCommitToken,
    ) -> Option<IndexHealthSnapshot> {
        if token.is_empty() {
            return None;
        }
        for path in &token.all_paths {
            self.ledger.dirty_paths.remove(path);
            self.observable_dirty_paths.remove(path);
        }
        for prefix in &token.all_prefixes {
            self.ledger.dirty_prefixes.remove(prefix);
            self.observable_dirty_prefixes.remove(prefix);
            let _ = self.remove_subtree_entries(prefix);
        }
        if token.set_full_rebuild_required {
            self.ledger.full_rebuild_required = false;
        }
        self.persist_and_finalize_synced_state()
    }

    /// Clears the active `rebuilding` flag when an off-lock staging swap aborted cleanly and the
    /// previous live `SQLite` handle was restored intact, restoring `Degraded` when
    /// `full_rebuild_required` is set or ledger persistence fails, `Dirty` when pending entries
    /// remain, or `Current` otherwise.
    pub(crate) fn finish_aborted_rebuild_with_live_index(&mut self) -> Option<IndexHealthSnapshot> {
        self.ledger.rebuilding = false;
        if self.ledger.persist(&self.ledger_path).is_err() {
            self.escalate_full_rebuild_and_clear_dirty_sets();
            let _ = self.ledger.persist(&self.ledger_path);
            return self.apply_observable_state(
                IndexHealthStatus::Degraded,
                Some("Failed to persist index recovery ledger.".to_owned()),
            );
        }
        if self.ledger.full_rebuild_required {
            let error = self
                .snapshot
                .last_error
                .clone()
                .or_else(|| Some("SQLite index requires a full rebuild.".to_owned()));
            return self.apply_observable_state(IndexHealthStatus::Degraded, error);
        }
        if self.has_observable_pending_work() {
            self.apply_observable_state(IndexHealthStatus::Dirty, self.snapshot.last_error.clone())
        } else {
            self.apply_observable_state(IndexHealthStatus::Current, None)
        }
    }

    /// Returns true when any pre-existing observable dirty path, dirty prefix, or full-rebuild
    /// marker overlaps `folder_prefix` (equal, ancestor, or descendant).
    #[must_use]
    pub(crate) fn has_observable_dirty_overlap_for_folder(&self, folder_prefix: &str) -> bool {
        if self.ledger.full_rebuild_required {
            return true;
        }
        if self.observable_dirty_prefixes.iter().any(|existing| {
            existing == folder_prefix
                || is_descendant_of_folder(existing, folder_prefix)
                || is_descendant_of_folder(folder_prefix, existing)
        }) {
            return true;
        }
        self.observable_dirty_paths
            .iter()
            .any(|path| is_descendant_of_folder(path, folder_prefix))
    }

    /// Transitions the tracker to [`IndexHealthStatus::Current`], clears the ledger on disk,
    /// and returns `Some(snapshot)` if the observable health state changed.
    pub(crate) fn mark_current(&mut self) -> Option<IndexHealthSnapshot> {
        self.ledger = RecoveryLedgerState::default();
        self.observable_dirty_paths.clear();
        self.observable_dirty_prefixes.clear();
        if self.ledger.persist(&self.ledger_path).is_err() {
            self.ledger.full_rebuild_required = true;
            return self.apply_observable_state(
                IndexHealthStatus::Degraded,
                Some("Failed to clear index recovery ledger.".to_owned()),
            );
        }
        self.apply_observable_state(IndexHealthStatus::Current, None)
    }

    /// Transitions the tracker to [`IndexHealthStatus::Degraded`] with `full_rebuild_required = true`
    /// and a sanitized diagnostic error message.
    pub(crate) fn mark_degraded(&mut self, sanitized_error: String) -> Option<IndexHealthSnapshot> {
        self.ledger.rebuilding = false;
        self.escalate_full_rebuild_and_clear_dirty_sets();
        let _ = self.ledger.persist(&self.ledger_path);
        self.apply_observable_state(IndexHealthStatus::Degraded, Some(sanitized_error))
    }

    /// Marks `full_rebuild_required = true` in the durable recovery ledger while keeping an active
    /// [`IndexHealthStatus::Rebuilding`] session and its crash-recovery marker intact.
    pub(crate) fn mark_full_rebuild_required_during_rebuild(
        &mut self,
    ) -> Option<IndexHealthSnapshot> {
        self.ledger.rebuilding = true;
        self.escalate_full_rebuild_and_clear_dirty_sets();
        let _ = self.ledger.persist(&self.ledger_path);
        self.apply_observable_state(
            IndexHealthStatus::Rebuilding,
            self.snapshot.last_error.clone(),
        )
    }

    /// Pre-marks `scope` in the durable recovery ledger immediately before Stage 3 disk commit.
    ///
    /// Does not alter the observable [`IndexHealthSnapshot`] so clean mutations never emit noisy
    /// `IndexHealthChanged` events; entries become observable only if Stage 4 fails or on startup
    /// crash recovery.
    #[must_use]
    pub(crate) fn mark_pending_commit(&mut self, scope: &DirtyLedgerScope) -> PendingCommitToken {
        let mut token = PendingCommitToken::default();
        if scope.is_empty() {
            return token;
        }

        let (paths, prefixes) = scope_entries(scope);
        token.all_paths = paths;
        token.all_prefixes = prefixes;

        if self.ledger.full_rebuild_required {
            let compact = self.compact_full_rebuild_ledger();
            if compact.persist(&self.ledger_path).is_err() {
                token.ledger_persist_failed = true;
            }
            return token;
        }

        let mut new_paths = BTreeSet::new();
        for path in &token.all_paths {
            if !self.ledger.dirty_paths.contains(path) {
                new_paths.insert(path.clone());
            }
        }
        let mut new_prefixes = BTreeSet::new();
        for prefix in &token.all_prefixes {
            if !self.ledger.dirty_prefixes.contains(prefix) {
                new_prefixes.insert(prefix.clone());
            }
        }

        let projected_entries = self
            .ledger
            .dirty_paths
            .len()
            .saturating_add(self.ledger.dirty_prefixes.len())
            .saturating_add(new_paths.len())
            .saturating_add(new_prefixes.len());
        if projected_entries > MAX_RECOVERY_LEDGER_ENTRIES {
            self.ledger.full_rebuild_required = true;
            token.set_full_rebuild_required = true;
            let compact = self.compact_full_rebuild_ledger();
            if compact.persist(&self.ledger_path).is_err() {
                token.ledger_persist_failed = true;
            }
            return token;
        }

        for path in new_paths {
            self.ledger.dirty_paths.insert(path.clone());
            token.newly_added_paths.push(path);
        }
        for prefix in new_prefixes {
            self.ledger.dirty_prefixes.insert(prefix.clone());
            token.newly_added_prefixes.push(prefix);
        }

        if self.ledger.exceeds_max_encoded_bytes() {
            for path in token.newly_added_paths.drain(..) {
                self.ledger.dirty_paths.remove(&path);
            }
            for prefix in token.newly_added_prefixes.drain(..) {
                self.ledger.dirty_prefixes.remove(&prefix);
            }
            self.ledger.full_rebuild_required = true;
            token.set_full_rebuild_required = true;
            let compact = self.compact_full_rebuild_ledger();
            if compact.persist(&self.ledger_path).is_err() {
                token.ledger_persist_failed = true;
            }
            return token;
        }

        if self.ledger.persist(&self.ledger_path).is_err() {
            token.ledger_persist_failed = true;
        }
        token
    }

    /// Returns a cloned copy of the current durable [`RecoveryLedgerState`].
    #[must_use]
    pub(crate) fn ledger_state(&self) -> RecoveryLedgerState {
        self.ledger.clone()
    }

    /// Persists the current in-memory ledger state after partial or complete targeted repair.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when updating `index-recovery.json` fails.
    pub(crate) fn persist_ledger(&self) -> Result<(), CoreError> {
        self.ledger.persist(&self.ledger_path)
    }

    /// Records a Stage 4 `SQLite` update failure after Stage 3 committed on disk (or during
    /// external reconciliation), keeping affected entries in the recovery ledger and transitioning
    /// to [`IndexHealthStatus::Dirty`], [`IndexHealthStatus::Rebuilding`], or
    /// [`IndexHealthStatus::Degraded`].
    pub(crate) fn record_commit_index_failure(
        &mut self,
        token: PendingCommitToken,
        structural_failure: bool,
        sanitized_error: String,
    ) -> Option<IndexHealthSnapshot> {
        let mut is_degraded = structural_failure
            || token.ledger_persist_failed
            || self.snapshot.status == IndexHealthStatus::Degraded
            || self.ledger.full_rebuild_required;

        if token.is_empty() && !is_degraded {
            return None;
        }

        if !is_degraded {
            for path in token.all_paths {
                self.ledger.dirty_paths.insert(path.clone());
                self.observable_dirty_paths.insert(path);
            }
            for prefix in token.all_prefixes {
                self.ledger.dirty_prefixes.insert(prefix.clone());
                self.observable_dirty_prefixes.insert(prefix);
            }
            let total_entries = self
                .ledger
                .dirty_paths
                .len()
                .saturating_add(self.ledger.dirty_prefixes.len());
            let exceeds_bytes = total_entries > MAX_RECOVERY_LEDGER_ENTRIES
                || self.ledger.exceeds_max_encoded_bytes();
            if exceeds_bytes {
                is_degraded = true;
            }
        }

        if is_degraded {
            self.escalate_full_rebuild_and_clear_dirty_sets();
        }
        let persist_failed = self.ledger.persist(&self.ledger_path).is_err();
        if persist_failed {
            self.escalate_full_rebuild_and_clear_dirty_sets();
            let _ = self.ledger.persist(&self.ledger_path);
        }

        let next_status = if is_degraded || persist_failed {
            IndexHealthStatus::Degraded
        } else if self.ledger.rebuilding || self.snapshot.status == IndexHealthStatus::Rebuilding {
            IndexHealthStatus::Rebuilding
        } else {
            IndexHealthStatus::Dirty
        };
        self.apply_observable_state(next_status, Some(sanitized_error))
    }

    /// Rolls back only newly added pre-Stage-3 ledger entries (and any transient overflow flag)
    /// when Stage 3 aborted before disk commit, preserving any previously dirty entries untouched.
    pub(crate) fn rollback_pending_commit(&mut self, token: &PendingCommitToken) {
        if token.newly_added_paths.is_empty()
            && token.newly_added_prefixes.is_empty()
            && !token.set_full_rebuild_required
        {
            return;
        }
        for path in &token.newly_added_paths {
            self.ledger.dirty_paths.remove(path);
        }
        for prefix in &token.newly_added_prefixes {
            self.ledger.dirty_prefixes.remove(prefix);
        }
        if token.set_full_rebuild_required {
            self.ledger.full_rebuild_required = false;
        }
        let _ = self.ledger.persist(&self.ledger_path);
    }

    /// Returns a cloned snapshot of the current observable [`IndexHealthSnapshot`].
    #[must_use]
    pub(crate) fn snapshot(&self) -> IndexHealthSnapshot {
        self.snapshot.clone()
    }

    /// Returns the current observable [`IndexHealthStatus`].
    #[must_use]
    pub(crate) const fn status(&self) -> IndexHealthStatus {
        self.snapshot.status
    }

    /// Updates [`Self::snapshot`] and increments `revision` only when observable fields changed.
    fn apply_observable_state(
        &mut self,
        status: IndexHealthStatus,
        last_error: Option<String>,
    ) -> Option<IndexHealthSnapshot> {
        let dirty_paths: Vec<String> = self.observable_dirty_paths.iter().cloned().collect();
        let dirty_prefixes: Vec<String> = self.observable_dirty_prefixes.iter().cloned().collect();
        let full_rebuild_required = self.ledger.full_rebuild_required;
        let normalized_error = if status == IndexHealthStatus::Current {
            None
        } else {
            last_error
        };
        let recovery_required = status != IndexHealthStatus::Current
            || !dirty_paths.is_empty()
            || !dirty_prefixes.is_empty()
            || full_rebuild_required;

        let changed = self.snapshot.status != status
            || self.snapshot.dirty_paths != dirty_paths
            || self.snapshot.dirty_prefixes != dirty_prefixes
            || self.snapshot.full_rebuild_required != full_rebuild_required
            || self.snapshot.last_error != normalized_error
            || self.snapshot.recovery_required != recovery_required;
        if !changed {
            return None;
        }

        self.snapshot = IndexHealthSnapshot {
            dirty_paths,
            dirty_prefixes,
            full_rebuild_required,
            last_error: normalized_error,
            recovery_required,
            revision: self.snapshot.revision.saturating_add(1),
            status,
        };
        Some(self.snapshot.clone())
    }

    /// Builds a compact bounded [`RecoveryLedgerState`] signaling a full rebuild on crash.
    const fn compact_full_rebuild_ledger(&self) -> RecoveryLedgerState {
        RecoveryLedgerState {
            dirty_paths: BTreeSet::new(),
            dirty_prefixes: BTreeSet::new(),
            full_rebuild_required: true,
            rebuilding: self.ledger.rebuilding,
        }
    }

    /// Marks `full_rebuild_required = true` and drops per-path dirty sets to bound memory and disk.
    fn escalate_full_rebuild_and_clear_dirty_sets(&mut self) {
        self.ledger.full_rebuild_required = true;
        self.ledger.dirty_paths.clear();
        self.ledger.dirty_prefixes.clear();
        self.observable_dirty_paths.clear();
        self.observable_dirty_prefixes.clear();
    }

    /// Returns true when any observable dirty paths, prefixes, or rebuild flags remain pending.
    fn has_observable_pending_work(&self) -> bool {
        !self.observable_dirty_paths.is_empty()
            || !self.observable_dirty_prefixes.is_empty()
            || self.ledger.full_rebuild_required
            || self.ledger.rebuilding
    }

    /// Persists the updated ledger and computes the next observable health snapshot after a
    /// clean Stage 4 synchronization.
    fn persist_and_finalize_synced_state(&mut self) -> Option<IndexHealthSnapshot> {
        if self.ledger.persist(&self.ledger_path).is_err() {
            self.escalate_full_rebuild_and_clear_dirty_sets();
            let _ = self.ledger.persist(&self.ledger_path);
            return self.apply_observable_state(
                IndexHealthStatus::Degraded,
                Some("Failed to persist index recovery ledger.".to_owned()),
            );
        }

        if self.snapshot.status == IndexHealthStatus::Degraded {
            return self.apply_observable_state(
                IndexHealthStatus::Degraded,
                self.snapshot.last_error.clone(),
            );
        }
        if self.ledger.rebuilding || self.snapshot.status == IndexHealthStatus::Rebuilding {
            return self.apply_observable_state(
                IndexHealthStatus::Rebuilding,
                self.snapshot.last_error.clone(),
            );
        }
        if self.ledger.full_rebuild_required {
            let error = self
                .snapshot
                .last_error
                .clone()
                .or_else(|| Some("SQLite index requires a full rebuild.".to_owned()));
            return self.apply_observable_state(IndexHealthStatus::Degraded, error);
        }
        if self.has_observable_pending_work() {
            return self.apply_observable_state(
                IndexHealthStatus::Dirty,
                self.snapshot.last_error.clone(),
            );
        }
        self.apply_observable_state(IndexHealthStatus::Current, None)
    }

    /// Removes all dirty paths and prefixes strictly beneath `folder_prefix`, returning `true`
    /// when any ledger or observable entry was removed.
    fn remove_subtree_entries(&mut self, folder_prefix: &str) -> bool {
        let mut removed_any = false;
        if retain_non_descendants(&mut self.ledger.dirty_paths, folder_prefix) {
            removed_any = true;
        }
        if retain_non_descendants(&mut self.observable_dirty_paths, folder_prefix) {
            removed_any = true;
        }
        if retain_non_descendants(&mut self.ledger.dirty_prefixes, folder_prefix) {
            removed_any = true;
        }
        if retain_non_descendants(&mut self.observable_dirty_prefixes, folder_prefix) {
            removed_any = true;
        }
        removed_any
    }
}

/// Computes `<state_dir>/index-recovery.json`.
#[must_use]
pub(crate) fn recovery_ledger_path(state_dir: &Path) -> PathBuf {
    state_dir.join(INDEX_RECOVERY_LEDGER_FILE_NAME)
}

/// Produces a sanitized Sentence-case diagnostic message safe for wire snapshots and logs.
#[must_use]
pub(crate) fn sanitize_index_error(error: &CoreError) -> String {
    match error {
        CoreError::IndexFailure(source) => {
            if let Some(sqlite_error) = source.downcast_ref::<rusqlite::Error>() {
                if let Some(code) = sqlite_error.sqlite_error_code() {
                    return format!("SQLite index operation failed ({code:?}).");
                }
            }
            error.public_message().to_owned()
        }
        other => other.public_message().to_owned(),
    }
}

/// Returns true when `candidate` lies strictly beneath `folder_prefix` on a `/` segment boundary.
fn is_descendant_of_folder(candidate: &str, folder_prefix: &str) -> bool {
    candidate
        .strip_prefix(folder_prefix)
        .is_some_and(|remainder| remainder.starts_with('/'))
}

/// Validates a JSON array of exact canonical vault-relative folder prefixes.
fn parse_safe_folder_prefix_set(value: &Value) -> Option<BTreeSet<String>> {
    let array = value.as_array()?;
    let mut entries = BTreeSet::new();
    for item in array {
        let text = item.as_str()?;
        let parsed = RelativeFolderPath::parse(text).ok()?;
        if parsed.as_str() != text {
            return None;
        }
        entries.insert(text.to_owned());
    }
    Some(entries)
}

/// Validates a JSON array of exact canonical indexed vault paths (`.nom`, taggable media, or
/// companion `.xmp` sidecars).
fn parse_safe_nom_path_set(value: &Value) -> Option<BTreeSet<String>> {
    let array = value.as_array()?;
    let mut entries = BTreeSet::new();
    for item in array {
        let text = item.as_str()?;
        let valid_nom = RelativeNomPath::parse(text).is_ok_and(|parsed| parsed.as_str() == text);
        let valid_media_or_sidecar = !valid_nom
            && (is_taggable_media_path(text) || is_xmp_sidecar_path(text))
            && RelativeVaultPath::parse(text).is_ok_and(|parsed| parsed.as_str() == text);
        if !valid_nom && !valid_media_or_sidecar {
            return None;
        }
        entries.insert(text.to_owned());
    }
    Some(entries)
}

/// Retains only entries not strictly beneath `folder_prefix`, returning `true` when any were removed.
fn retain_non_descendants(entries: &mut BTreeSet<String>, folder_prefix: &str) -> bool {
    let initial_count = entries.len();
    entries.retain(|entry| !is_descendant_of_folder(entry, folder_prefix));
    entries.len() < initial_count
}

/// Expands a [`DirtyLedgerScope`] into concrete file-path and folder-prefix lists.
fn scope_entries(scope: &DirtyLedgerScope) -> (Vec<String>, Vec<String>) {
    match scope {
        DirtyLedgerScope::FolderPrefix(prefix) => (Vec::new(), vec![prefix.clone()]),
        DirtyLedgerScope::FolderPrefixes(first, second) => {
            (Vec::new(), vec![first.clone(), second.clone()])
        }
        DirtyLedgerScope::None => (Vec::new(), Vec::new()),
        DirtyLedgerScope::PairPaths(first, second) => {
            (vec![first.clone(), second.clone()], Vec::new())
        }
        DirtyLedgerScope::SinglePath(path) => (vec![path.clone()], Vec::new()),
    }
}

/// Verifies `ledger_path`, when present on disk, is a regular non-symlink, non-reparse file.
fn verify_ledger_target_regular_or_absent(ledger_path: &Path) -> Result<(), CoreError> {
    match fs::symlink_metadata(ledger_path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                return Err(CoreError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    "Recovery ledger target must be a regular non-symlink file.",
                )));
            }
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static LEDGER_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_vault_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = LEDGER_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-ledger-{tag}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp vault dir");
        dir
    }

    #[test]
    fn recovery_ledger_round_trips_deletes_when_clean_and_rejects_corruption() {
        let vault_root = unique_vault_dir("roundtrip");
        let path = recovery_ledger_path(&vault_root);
        assert_eq!(
            RecoveryLedgerState::load(&path),
            RecoveryLedgerLoadOutcome::Clean
        );

        let mut state = RecoveryLedgerState::default();
        state.dirty_paths.insert("notes/a.nom".to_owned());
        state.dirty_prefixes.insert("archive".to_owned());
        state.persist(&path).expect("persist ledger");
        assert!(path.exists());

        assert_eq!(
            RecoveryLedgerState::load(&path),
            RecoveryLedgerLoadOutcome::Loaded(state.clone())
        );

        let clean = RecoveryLedgerState::default();
        clean.persist(&path).expect("clear ledger");
        assert!(!path.exists());

        fs::create_dir_all(path.parent().expect("metadata parent")).expect("create metadata dir");
        fs::write(&path, "{broken json").expect("write corrupt ledger");
        assert!(matches!(
            RecoveryLedgerState::load(&path),
            RecoveryLedgerLoadOutcome::Corrupt(_)
        ));

        fs::write(
            &path,
            "{\"schema_version\":1,\"dirty_paths\":[\"../escape.nom\"],\"dirty_prefixes\":[],\"full_rebuild_required\":false,\"rebuilding\":false}\n",
        )
        .expect("write traversal ledger");
        assert!(matches!(
            RecoveryLedgerState::load(&path),
            RecoveryLedgerLoadOutcome::Corrupt(_)
        ));

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn tracker_preserves_existing_dirty_entries_on_stage3_abort_and_self_heals_on_sync() {
        let vault_root = unique_vault_dir("tracker");
        let ledger_file = recovery_ledger_path(&vault_root);
        let mut tracker = IndexHealthTracker::new(&vault_root);

        // Clean commit bracket does not emit observable health changes and removes ledger file.
        let clean_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("clean.nom".to_owned()));
        assert!(ledger_file.exists());
        assert_eq!(tracker.status(), IndexHealthStatus::Current);
        assert!(tracker.complete_commit_synced(&clean_token).is_none());
        assert!(!ledger_file.exists());

        // Stage 4 failure promotes path into observable Dirty state.
        let failed_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("doc.nom".to_owned()));
        let dirty_snapshot = tracker
            .record_commit_index_failure(failed_token, false, "SQLite busy.".to_owned())
            .expect("must emit Dirty transition");
        assert_eq!(dirty_snapshot.status, IndexHealthStatus::Dirty);
        assert_eq!(dirty_snapshot.dirty_paths, vec!["doc.nom".to_owned()]);
        assert!(dirty_snapshot.recovery_required);
        assert_eq!(dirty_snapshot.last_error.as_deref(), Some("SQLite busy."));

        // Aborted Stage 3 write on same dirty path must NOT remove the pre-existing dirty entry.
        let aborted_same =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("doc.nom".to_owned()));
        tracker.rollback_pending_commit(&aborted_same);
        assert!(tracker.ledger_state().dirty_paths.contains("doc.nom"));

        // Aborted Stage 3 write on a different path removes only the newly added path.
        let aborted_other =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("other.nom".to_owned()));
        tracker.rollback_pending_commit(&aborted_other);
        assert!(!tracker.ledger_state().dirty_paths.contains("other.nom"));
        assert!(tracker.ledger_state().dirty_paths.contains("doc.nom"));

        // Subsequent successful write to the same dirty path opportunistically heals Dirty -> Current.
        let healing_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("doc.nom".to_owned()));
        let healed_snapshot = tracker
            .complete_commit_synced(&healing_token)
            .expect("must emit Current transition");
        assert_eq!(healed_snapshot.status, IndexHealthStatus::Current);
        assert_eq!(healed_snapshot.dirty_paths, Vec::<String>::new());
        assert!(!healed_snapshot.recovery_required);
        assert!(healed_snapshot.last_error.is_none());
        assert!(!ledger_file.exists());

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn rebuilding_status_is_preserved_across_synced_commits_and_non_structural_failures() {
        let vault_root = unique_vault_dir("rebuilding-preserve");
        let mut tracker = IndexHealthTracker::new(&vault_root);
        let rebuild_snapshot = tracker
            .begin_rebuilding()
            .expect("must emit Rebuilding transition");
        assert_eq!(rebuild_snapshot.status, IndexHealthStatus::Rebuilding);

        let synced_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("Concurrent.nom".to_owned()));
        let after_sync = tracker.complete_commit_synced(&synced_token);
        assert!(
            after_sync.is_none(),
            "synced commit during Rebuilding must not clobber Rebuilding into Dirty"
        );
        assert_eq!(tracker.status(), IndexHealthStatus::Rebuilding);

        let busy_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("Busy.nom".to_owned()));
        let after_busy =
            tracker.record_commit_index_failure(busy_token, false, "SQLite busy.".to_owned());
        assert_eq!(
            tracker.status(),
            IndexHealthStatus::Rebuilding,
            "non-structural failure during Rebuilding must keep Rebuilding status"
        );
        assert!(
            after_busy.is_some(),
            "recording dirty path during Rebuilding should update observable dirty_paths"
        );
        assert_eq!(tracker.snapshot().dirty_paths, vec!["Busy.nom".to_owned()]);

        // Aborting the rebuild with live index intact must preserve the recorded dirty path as Dirty.
        let aborted = tracker
            .finish_aborted_rebuild_with_live_index()
            .expect("aborting rebuild with recorded dirty path must transition to Dirty");
        assert_eq!(aborted.status, IndexHealthStatus::Dirty);
        assert_eq!(aborted.dirty_paths, vec!["Busy.nom".to_owned()]);

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn finish_aborted_rebuild_preserves_degraded_when_full_rebuild_required_or_persist_fails() {
        let vault_root = unique_vault_dir("aborted-rebuild-degraded");
        let mut tracker = IndexHealthTracker::new(&vault_root);
        let _ = tracker.mark_degraded("Corrupt index.".to_owned());
        assert_eq!(tracker.status(), IndexHealthStatus::Degraded);
        assert!(tracker.ledger_state().full_rebuild_required);

        let _ = tracker.begin_rebuilding();
        assert_eq!(tracker.status(), IndexHealthStatus::Rebuilding);

        let restored = tracker.finish_aborted_rebuild_with_live_index();
        assert!(
            restored.is_some(),
            "aborting rebuild from full_rebuild_required must transition back to Degraded"
        );
        assert_eq!(
            tracker.status(),
            IndexHealthStatus::Degraded,
            "finish_aborted_rebuild_with_live_index must never downgrade full_rebuild_required to Dirty"
        );

        // Blocking index-recovery.json with a directory causes persist failure -> must enter Degraded.
        let clean_root = unique_vault_dir("aborted-rebuild-persist-fail");
        let mut clean_tracker = IndexHealthTracker::new(&clean_root);
        let _ = clean_tracker.begin_rebuilding();
        let ledger_file = recovery_ledger_path(&clean_root);
        let _ = fs::remove_file(&ledger_file);
        fs::create_dir_all(&ledger_file).expect("replace ledger file with directory");
        let persist_failed = clean_tracker.finish_aborted_rebuild_with_live_index();
        assert!(persist_failed.is_some());
        assert_eq!(
            clean_tracker.status(),
            IndexHealthStatus::Degraded,
            "ledger persist failure in finish_aborted_rebuild_with_live_index must escalate to Degraded"
        );
        assert!(clean_tracker.ledger_state().full_rebuild_required);

        let _ = fs::remove_dir_all(&vault_root);
        let _ = fs::remove_dir_all(&clean_root);
    }

    #[test]
    fn recovery_ledger_rejects_windows_drive_hidden_dos_and_control_entries() {
        let vault_root = unique_vault_dir("ledger-unsafe-entries");
        let ledger_path = recovery_ledger_path(&vault_root);
        fs::create_dir_all(ledger_path.parent().expect("metadata parent"))
            .expect("create metadata dir");

        for payload in [
            r#"{"schema_version":1,"dirty_paths":[],"dirty_prefixes":["C:/Windows/Temp"],"full_rebuild_required":false,"rebuilding":false}"#,
            r#"{"schema_version":1,"dirty_paths":[],"dirty_prefixes":[".stratomicon"],"full_rebuild_required":false,"rebuilding":false}"#,
            r#"{"schema_version":1,"dirty_paths":["notes/\u001b[31mred.nom"],"dirty_prefixes":[],"full_rebuild_required":false,"rebuilding":false}"#,
            r#"{"schema_version":1,"dirty_paths":["CON.nom"],"dirty_prefixes":[],"full_rebuild_required":false,"rebuilding":false}"#,
            r#"{"schema_version":1,"dirty_paths":[" alpha.nom"],"dirty_prefixes":[],"full_rebuild_required":false,"rebuilding":false}"#,
            r#"{"schema_version":1,"dirty_paths":["notes/plain.txt"],"dirty_prefixes":[],"full_rebuild_required":false,"rebuilding":false}"#,
            r#"{"schema_version":1,"dirty_paths":[],"dirty_prefixes":["notes//sub"],"full_rebuild_required":false,"rebuilding":false}"#,
        ] {
            fs::write(&ledger_path, payload).expect("write unsafe ledger payload");
            assert!(
                matches!(
                    RecoveryLedgerState::load(&ledger_path),
                    RecoveryLedgerLoadOutcome::Corrupt(_)
                ),
                "must reject unsafe ledger payload: {payload}"
            );
        }

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_metadata_dir_blocks_ledger_load_and_persist() {
        use std::os::unix::fs::symlink;

        let base = unique_vault_dir("ledger-symlink-meta");
        let vault_root = base.join("vault");
        let outside_dir = base.join("outside");
        fs::create_dir_all(&vault_root).expect("create vault dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        symlink(&outside_dir, vault_root.join(".stratomicon")).expect("symlink .stratomicon");

        let ledger_path = recovery_ledger_path(&vault_root.join(".stratomicon"));
        let mut state = RecoveryLedgerState::default();
        state.dirty_paths.insert("Alpha.nom".to_owned());
        assert!(
            state.persist(&ledger_path).is_err(),
            "persist must reject symlinked .stratomicon metadata directory"
        );
        assert!(
            !outside_dir.join(INDEX_RECOVERY_LEDGER_FILE_NAME).exists(),
            "persist must never write index-recovery.json outside vault_root"
        );

        let outside_ledger = outside_dir.join(INDEX_RECOVERY_LEDGER_FILE_NAME);
        fs::write(
            &outside_ledger,
            "{\"schema_version\":1,\"dirty_paths\":[],\"dirty_prefixes\":[],\"full_rebuild_required\":false,\"rebuilding\":false}\n",
        )
        .expect("write outside ledger");
        assert!(
            matches!(
                RecoveryLedgerState::load(&ledger_path),
                RecoveryLedgerLoadOutcome::Corrupt(_)
            ),
            "load must reject symlinked .stratomicon metadata directory"
        );
        assert!(
            outside_ledger.exists(),
            "load must never delete files outside vault_root through a symlinked .stratomicon"
        );

        let clean = RecoveryLedgerState::default();
        assert!(
            clean.persist(&ledger_path).is_err(),
            "clean persist must reject symlinked .stratomicon metadata directory"
        );
        assert!(
            outside_ledger.exists(),
            "clean persist must never delete files outside vault_root through a symlinked .stratomicon"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn stage3_abort_at_max_ledger_entries_keeps_ledger_loadable_and_avoids_poisoning_full_rebuild()
    {
        let vault_root = unique_vault_dir("ledger-max-entries");
        let ledger_path = recovery_ledger_path(&vault_root);

        let mut initial = RecoveryLedgerState::default();
        for index in 0..MAX_RECOVERY_LEDGER_ENTRIES {
            initial.dirty_paths.insert(format!("d/{index}.nom"));
        }
        initial
            .persist(&ledger_path)
            .expect("persist initial max entries");
        let mut tracker = IndexHealthTracker::from_loaded_ledger(
            &vault_root,
            initial,
            IndexHealthStatus::Dirty,
            Some("busy".to_owned()),
        );
        assert!(!tracker.ledger_state().full_rebuild_required);

        let token =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("d/overflow.nom".to_owned()));
        assert!(
            matches!(
                RecoveryLedgerState::load(&ledger_path),
                RecoveryLedgerLoadOutcome::Loaded(ref loaded) if loaded.full_rebuild_required
            ),
            "overflow pre-Stage-3 ledger must remain loadable with full_rebuild_required = true"
        );

        tracker.rollback_pending_commit(&token);
        assert!(
            !tracker.ledger_state().full_rebuild_required,
            "Stage 3 abort must restore full_rebuild_required back to false"
        );
        assert_eq!(
            tracker.ledger_state().dirty_paths.len(),
            MAX_RECOVERY_LEDGER_ENTRIES
        );
        assert!(matches!(
            RecoveryLedgerState::load(&ledger_path),
            RecoveryLedgerLoadOutcome::Loaded(ref loaded) if !loaded.full_rebuild_required
        ));

        // Confirmed Stage 4 failure past MAX_RECOVERY_LEDGER_ENTRIES must escalate to Degraded
        // with bounded, loadable ledger state.
        let fail_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("d/overflow.nom".to_owned()));
        let escalated =
            tracker.record_commit_index_failure(fail_token, false, "SQLite busy.".to_owned());
        assert!(escalated.is_some());
        assert_eq!(tracker.status(), IndexHealthStatus::Degraded);
        assert!(tracker.ledger_state().full_rebuild_required);
        assert!(tracker.ledger_state().dirty_paths.is_empty());
        assert!(matches!(
            RecoveryLedgerState::load(&ledger_path),
            RecoveryLedgerLoadOutcome::Loaded(ref loaded)
                if loaded.full_rebuild_required && loaded.dirty_paths.is_empty()
        ));

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn complete_commit_synced_for_folder_prefix_heals_descendant_dirty_paths_and_prefixes() {
        let vault_root = unique_vault_dir("folder-prefix-descendant-heal");
        let ledger_file = recovery_ledger_path(&vault_root);
        let mut tracker = IndexHealthTracker::new(&vault_root);

        let file_token = tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath(
            "notes/sub/Alpha.nom".to_owned(),
        ));
        let _ = tracker.record_commit_index_failure(file_token, false, "SQLite busy.".to_owned());
        let sub_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::FolderPrefix("notes/sub".to_owned()));
        let _ = tracker.record_commit_index_failure(sub_token, false, "SQLite busy.".to_owned());
        let sibling_token = tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath(
            "notes-extra/Keep.nom".to_owned(),
        ));
        let _ =
            tracker.record_commit_index_failure(sibling_token, false, "SQLite busy.".to_owned());
        assert_eq!(tracker.status(), IndexHealthStatus::Dirty);

        // Syncing parent folder "notes" must clear descendants under "notes/" without touching "notes-extra/".
        let delete_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::FolderPrefix("notes".to_owned()));
        let after_notes = tracker
            .complete_commit_synced(&delete_token)
            .expect("clearing descendants under notes must update observable snapshot");
        assert_eq!(after_notes.status, IndexHealthStatus::Dirty);
        assert_eq!(
            after_notes.dirty_paths,
            vec!["notes-extra/Keep.nom".to_owned()]
        );
        assert_eq!(after_notes.dirty_prefixes, Vec::<String>::new());

        // Syncing sibling folder "notes-extra" heals the remaining dirty descendant -> Current.
        let delete_sibling_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::FolderPrefix("notes-extra".to_owned()));
        let healed = tracker
            .complete_commit_synced(&delete_sibling_token)
            .expect("deleting folder must heal Dirty -> Current");
        assert_eq!(healed.status, IndexHealthStatus::Current);
        assert_eq!(healed.dirty_paths, Vec::<String>::new());
        assert_eq!(healed.dirty_prefixes, Vec::<String>::new());
        assert!(!ledger_file.exists());

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn clear_synced_scope_for_folder_prefix_heals_descendant_dirty_entries() {
        let vault_root = unique_vault_dir("clear-synced-scope-descendants");
        let ledger_file = recovery_ledger_path(&vault_root);
        let mut tracker = IndexHealthTracker::new(&vault_root);

        let file_token = tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath(
            "notes/sub/Alpha.nom".to_owned(),
        ));
        let _ = tracker.record_commit_index_failure(file_token, false, "SQLite busy.".to_owned());
        let sub_token =
            tracker.mark_pending_commit(&DirtyLedgerScope::FolderPrefix("notes/sub".to_owned()));
        let _ = tracker.record_commit_index_failure(sub_token, false, "SQLite busy.".to_owned());
        assert_eq!(tracker.status(), IndexHealthStatus::Dirty);

        let healed = tracker
            .clear_synced_scope(&DirtyLedgerScope::FolderPrefix("notes".to_owned()))
            .expect("clear_synced_scope on parent prefix must heal Dirty -> Current");
        assert_eq!(healed.status, IndexHealthStatus::Current);
        assert_eq!(healed.dirty_paths, Vec::<String>::new());
        assert_eq!(healed.dirty_prefixes, Vec::<String>::new());
        assert!(!ledger_file.exists());

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn recovery_ledger_persist_rejects_payloads_exceeding_max_bytes() {
        let vault_root = unique_vault_dir("ledger-persist-max-bytes");
        let ledger_path = recovery_ledger_path(&vault_root);
        let mut oversized = RecoveryLedgerState::default();
        for index in 0..300_usize {
            oversized
                .dirty_paths
                .insert(format!("d/{index:04}-{}.nom", "a".repeat(980)));
        }
        assert!(oversized.to_json_string().expect("serialize").len() > MAX_RECOVERY_LEDGER_BYTES);
        let error = oversized
            .persist(&ledger_path)
            .expect_err("persist must reject oversized recovery ledger payloads");
        assert!(matches!(
            error,
            CoreError::WorkspaceStateTooLarge {
                max_length: MAX_RECOVERY_LEDGER_BYTES,
                ..
            }
        ));
        assert!(
            !ledger_path.exists(),
            "rejected oversized persist must not create an unloadable ledger on disk"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn finish_aborted_rebuild_near_max_ledger_bytes_keeps_persisted_ledger_loadable() {
        // Case 1: filling dirty_paths during Rebuilding up to exact MAX_RECOVERY_LEDGER_BYTES
        // and then aborting the rebuild must never produce an unloadable MAX + 1 ledger file.
        let vault_root = unique_vault_dir("ledger-rebuilding-byte-boundary");
        let ledger_path = recovery_ledger_path(&vault_root);

        // Build the base state in memory up to <= 1,020 bytes below MAX_RECOVERY_LEDGER_BYTES
        // before running the real commit-failure and rebuild-abort transitions on disk.
        let mut seed_state = RecoveryLedgerState {
            rebuilding: true,
            ..RecoveryLedgerState::default()
        };
        let suffix = "a".repeat(980);
        let sample_len = seed_state.to_json_string().expect("serialize empty").len();
        let per_entry_bytes = 8 + format!("d/0000-{suffix}.nom").len();
        let target_entries =
            MAX_RECOVERY_LEDGER_BYTES.saturating_sub(sample_len + 1_020) / per_entry_bytes;
        for index in 0..target_entries {
            seed_state
                .dirty_paths
                .insert(format!("d/{index:04}-{suffix}.nom"));
        }
        let mut next_index = target_entries;
        loop {
            let current_len = seed_state.to_json_string().expect("serialize").len();
            if MAX_RECOVERY_LEDGER_BYTES.saturating_sub(current_len) <= 1_020 {
                break;
            }
            seed_state
                .dirty_paths
                .insert(format!("d/{next_index:04}-{suffix}.nom"));
            next_index = next_index.saturating_add(1);
        }
        seed_state
            .persist(&ledger_path)
            .expect("persist base recovery ledger near byte limit");
        let mut tracker = IndexHealthTracker::from_loaded_ledger(
            &vault_root,
            seed_state,
            IndexHealthStatus::Rebuilding,
            None,
        );
        assert!(tracker.ledger_state().rebuilding);

        // Compute the path length that would land on exact MAX_RECOVERY_LEDGER_BYTES while rebuilding == true.
        let base_state = tracker.ledger_state();
        let current_len = base_state.to_json_string().expect("serialize").len();
        let remaining = MAX_RECOVERY_LEDGER_BYTES.saturating_sub(current_len);
        // Each added entry in a non-empty pretty JSON array adds 8 bytes (`    "<path>",\n`) + path.len().
        let exact_max_path = format!("z/{}.nom", "b".repeat(remaining - 8 - 6));

        let token =
            tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath(exact_max_path.clone()));
        let _ = tracker.record_commit_index_failure(token, false, "SQLite busy.".to_owned());
        let _ = tracker.finish_aborted_rebuild_with_live_index();

        let loaded = RecoveryLedgerState::load(&ledger_path);
        assert!(
            matches!(loaded, RecoveryLedgerLoadOutcome::Loaded(_)),
            "persisted recovery ledger after aborted rebuild must remain loadable, got: {loaded:?}"
        );

        // Case 2: a pre-existing valid MAX_RECOVERY_LEDGER_BYTES ledger loaded with rebuilding == true
        // must escalate cleanly to a compact loadable full_rebuild_required ledger on abort.
        let loaded_root = unique_vault_dir("ledger-loaded-exact-max-abort");
        let loaded_ledger_path = recovery_ledger_path(&loaded_root);
        let mut exact_max_state = base_state;
        exact_max_state.dirty_paths.insert(exact_max_path);
        assert_eq!(
            exact_max_state.to_json_string().expect("serialize").len(),
            MAX_RECOVERY_LEDGER_BYTES
        );
        exact_max_state
            .persist(&loaded_ledger_path)
            .expect("exact MAX_RECOVERY_LEDGER_BYTES while rebuilding == true is valid on disk");

        let mut loaded_tracker = IndexHealthTracker::from_loaded_ledger(
            &loaded_root,
            exact_max_state,
            IndexHealthStatus::Rebuilding,
            None,
        );
        let _ = loaded_tracker.finish_aborted_rebuild_with_live_index();
        assert_eq!(loaded_tracker.status(), IndexHealthStatus::Degraded);
        let loaded_after_abort = RecoveryLedgerState::load(&loaded_ledger_path);
        assert!(
            matches!(
                loaded_after_abort,
                RecoveryLedgerLoadOutcome::Loaded(ref state)
                    if state.full_rebuild_required && state.dirty_paths.is_empty()
            ),
            "aborting exact-MAX rebuilding ledger must persist compact loadable Degraded ledger, got: {loaded_after_abort:?}"
        );

        let _ = fs::remove_dir_all(&vault_root);
        let _ = fs::remove_dir_all(&loaded_root);
    }
}
