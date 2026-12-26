// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Lightweight durable recovery ledger (`<vault_root>/.stratomicon/index-recovery.json`) and
//! in-memory [`IndexHealthTracker`] for the `SQLite` consistency state machine.
//!
//! The ledger is persisted strictly outside `SQLite` and outside tracked vault content so pending
//! dirty paths and active rebuild markers survive crashes between Stage 3 (disk commit) and
//! Stage 4 (`SQLite` index update) even when `index.sqlite3` is locked or corrupt.

use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::error::CoreError;
use crate::fs_util::{
    read_regular_file_bounded_utf8, remove_file_if_exists, write_utf8_atomically,
};
use crate::index_health::{
    DirtyLedgerScope, IndexHealthSnapshot, IndexHealthStatus, INDEX_RECOVERY_LEDGER_FILE_NAME,
    MAX_RECOVERY_LEDGER_BYTES, MAX_RECOVERY_LEDGER_ENTRIES,
};
use crate::runtime::INTERNAL_METADATA_DIRECTORY;

/// Schema version tag written to `index-recovery.json`.
const RECOVERY_LEDGER_SCHEMA_VERSION: u64 = 1;

/// Durable recovery state serialized to `<vault_root>/.stratomicon/index-recovery.json`.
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
    /// Returns [`CoreError::Io`] when deleting or atomically writing `ledger_path` fails.
    pub(crate) fn persist(&self, ledger_path: &Path) -> Result<(), CoreError> {
        if self.is_clean() {
            return remove_file_if_exists(ledger_path);
        }
        let encoded = self.to_json_string()?;
        write_utf8_atomically(
            ledger_path,
            "stratomicon-index-recovery",
            ".json.tmp",
            &encoded,
            true,
            CoreError::InvalidRelativeVaultPath,
        )
    }

    /// Parses and validates a JSON object into [`RecoveryLedgerState`].
    fn from_json_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let version = object.get("schema_version")?.as_u64()?;
        if version != RECOVERY_LEDGER_SCHEMA_VERSION {
            return None;
        }
        let dirty_paths = parse_safe_relative_set(object.get("dirty_paths")?)?;
        let dirty_prefixes = parse_safe_relative_set(object.get("dirty_prefixes")?)?;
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

/// Outcome of reading `<vault_root>/.stratomicon/index-recovery.json` on vault startup.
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
    /// Creates a new clean tracker bound to `<vault_root>/.stratomicon/index-recovery.json`.
    #[must_use]
    pub(crate) fn new(vault_root: &Path) -> Self {
        Self {
            ledger: RecoveryLedgerState::default(),
            ledger_path: recovery_ledger_path(vault_root),
            observable_dirty_paths: BTreeSet::new(),
            observable_dirty_prefixes: BTreeSet::new(),
            snapshot: IndexHealthSnapshot::current(),
        }
    }

    /// Creates a tracker initialized from a pre-existing [`RecoveryLedgerState`] loaded on startup.
    #[must_use]
    pub(crate) fn from_loaded_ledger(
        vault_root: &Path,
        ledger: RecoveryLedgerState,
        initial_status: IndexHealthStatus,
        last_error: Option<String>,
    ) -> Self {
        let mut tracker = Self::new(vault_root);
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
        }
        if self.ledger.persist(&self.ledger_path).is_err() {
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
        if self.has_observable_pending_work() {
            return self.apply_observable_state(
                IndexHealthStatus::Dirty,
                self.snapshot.last_error.clone(),
            );
        }
        self.apply_observable_state(IndexHealthStatus::Current, None)
    }

    /// Clears the active `rebuilding` flag when an off-lock staging swap aborted cleanly and the
    /// previous live `SQLite` handle was restored intact, returning to `Dirty` if pending entries
    /// remain or `Current` otherwise.
    pub(crate) fn finish_aborted_rebuild_with_live_index(&mut self) -> Option<IndexHealthSnapshot> {
        self.ledger.rebuilding = false;
        let _ = self.ledger.persist(&self.ledger_path);
        if self.has_observable_pending_work() {
            self.apply_observable_state(IndexHealthStatus::Dirty, self.snapshot.last_error.clone())
        } else {
            self.apply_observable_state(IndexHealthStatus::Current, None)
        }
    }

    /// Transitions the tracker to [`IndexHealthStatus::Current`], clears the ledger on disk,
    /// and returns `Some(snapshot)` if the observable health state changed.
    pub(crate) fn mark_current(&mut self) -> Option<IndexHealthSnapshot> {
        self.ledger = RecoveryLedgerState::default();
        self.observable_dirty_paths.clear();
        self.observable_dirty_prefixes.clear();
        if self.ledger.persist(&self.ledger_path).is_err() {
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
        self.ledger.full_rebuild_required = true;
        let _ = self.ledger.persist(&self.ledger_path);
        self.apply_observable_state(IndexHealthStatus::Degraded, Some(sanitized_error))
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
        for path in paths {
            if self.ledger.dirty_paths.insert(path.clone()) {
                token.newly_added_paths.push(path.clone());
            }
            token.all_paths.push(path);
        }
        for prefix in prefixes {
            if self.ledger.dirty_prefixes.insert(prefix.clone()) {
                token.newly_added_prefixes.push(prefix.clone());
            }
            token.all_prefixes.push(prefix);
        }

        if self
            .ledger
            .dirty_paths
            .len()
            .saturating_add(self.ledger.dirty_prefixes.len())
            > MAX_RECOVERY_LEDGER_ENTRIES
        {
            self.ledger.full_rebuild_required = true;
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
    /// to [`IndexHealthStatus::Dirty`] or [`IndexHealthStatus::Degraded`].
    pub(crate) fn record_commit_index_failure(
        &mut self,
        token: PendingCommitToken,
        structural_failure: bool,
        sanitized_error: String,
    ) -> Option<IndexHealthSnapshot> {
        for path in token.all_paths {
            self.ledger.dirty_paths.insert(path.clone());
            self.observable_dirty_paths.insert(path);
        }
        for prefix in token.all_prefixes {
            self.ledger.dirty_prefixes.insert(prefix.clone());
            self.observable_dirty_prefixes.insert(prefix);
        }

        let is_degraded = structural_failure
            || token.ledger_persist_failed
            || self.snapshot.status == IndexHealthStatus::Degraded;
        if is_degraded {
            self.ledger.full_rebuild_required = true;
        }
        let persist_failed = self.ledger.persist(&self.ledger_path).is_err();
        let next_status = if is_degraded || persist_failed {
            self.ledger.full_rebuild_required = true;
            IndexHealthStatus::Degraded
        } else {
            IndexHealthStatus::Dirty
        };
        self.apply_observable_state(next_status, Some(sanitized_error))
    }

    /// Rolls back only newly added pre-Stage-3 ledger entries when Stage 3 aborted before disk commit,
    /// preserving any previously dirty paths or prefixes untouched.
    pub(crate) fn rollback_pending_commit(&mut self, token: &PendingCommitToken) {
        if token.newly_added_paths.is_empty() && token.newly_added_prefixes.is_empty() {
            return;
        }
        for path in &token.newly_added_paths {
            self.ledger.dirty_paths.remove(path);
        }
        for prefix in &token.newly_added_prefixes {
            self.ledger.dirty_prefixes.remove(prefix);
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

    /// Returns true when any observable dirty paths, prefixes, or rebuild flags remain pending.
    fn has_observable_pending_work(&self) -> bool {
        !self.observable_dirty_paths.is_empty()
            || !self.observable_dirty_prefixes.is_empty()
            || self.ledger.full_rebuild_required
            || self.ledger.rebuilding
    }
}

/// Computes `<vault_root>/.stratomicon/index-recovery.json`.
#[must_use]
pub(crate) fn recovery_ledger_path(vault_root: &Path) -> PathBuf {
    vault_root
        .join(INTERNAL_METADATA_DIRECTORY)
        .join(INDEX_RECOVERY_LEDGER_FILE_NAME)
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

/// Validates a JSON array of safe vault-relative paths or folder prefixes.
fn parse_safe_relative_set(value: &Value) -> Option<BTreeSet<String>> {
    let array = value.as_array()?;
    let mut entries = BTreeSet::new();
    for item in array {
        let text = item.as_str()?;
        if !is_safe_ledger_relative_entry(text) {
            return None;
        }
        entries.insert(text.to_owned());
    }
    Some(entries)
}

/// Rejects empty, absolute, backslash, NUL, or traversal segments in persisted ledger paths.
fn is_safe_ledger_relative_entry(entry: &str) -> bool {
    if entry.is_empty()
        || entry.len() > 1024
        || entry.starts_with('/')
        || entry.ends_with('/')
        || entry.contains('\\')
        || entry.contains('\0')
    {
        return false;
    }
    for segment in entry.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return false;
        }
    }
    true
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
}
