// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded in-memory change group lifecycle service ([`ChangeGroupService`]) supporting batch
//! mutation tracking, dry-run preview aggregation, cooperative cancellation, and consolidated
//! `LogStore` audit records.
//!
//! # Guarantee Boundary
//!
//! Change groups do **not** implement atomic multi-file ACID transactions. Individual file writes
//! already committed to disk before cancellation or partial failure remain on disk; recorded
//! before/after content revisions provide the hook for future local version history recovery.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use stratomicon_library::nom_base::model::is_forbidden_nom_scalar;
use stratomicon_library::{
    generate_base62_id, is_forbidden_control_or_bidi, is_valid_entity_id,
    sanitize_single_line_label, NomUtcTimestamp, NOM_ENTITY_ID_LEN,
};

use crate::change_group::{
    BeginChangeGroupRequest, ChangeGroupEntry, ChangeGroupStatus, ChangeGroupStepOutcome,
    ChangeGroupSummary, MAX_CHANGE_GROUP_CANCEL_REASON_BYTES, MAX_CHANGE_GROUP_DESCRIPTION_BYTES,
    MAX_CHANGE_GROUP_ORIGIN_BYTES, MAX_CHANGE_GROUP_TITLE_BYTES, MAX_ENTRIES_PER_CHANGE_GROUP,
    MAX_RETAINED_CHANGE_GROUPS,
};
use crate::error::CoreError;
use crate::events::{CoreEvent, MutationSource};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::runtime::MAX_RELATIVE_PATH_BYTES;

use super::telemetry::EventLogSink;

/// Maximum UTF-8 byte length retained for identifier tokens (`entity_id`, `block_id`, `field_name`,
/// `operation`, `error_code`) inside a [`ChangeGroupEntry`].
pub(crate) const MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES: usize = 64;

/// Maximum UTF-8 byte length retained for sanitized error messages inside a [`ChangeGroupEntry`].
pub(crate) const MAX_CHANGE_GROUP_ENTRY_MESSAGE_BYTES: usize = 512;

/// Prefix distinguishing change group IDs from 10-character Base62 entity IDs.
const CHANGE_GROUP_ID_PREFIX: &str = "cg-";

/// Maximum UTF-8 byte length retained for revision tokens inside a [`ChangeGroupEntry`].
const MAX_CHANGE_GROUP_ENTRY_REVISION_BYTES: usize = 128;

/// Maximum retry attempts when generating a unique change group ID.
const MAX_ID_ATTEMPTS: usize = 64;

/// Input payload describing one completed, previewed, or failed step recorded into a change group.
pub(crate) struct RecordedChangeGroupStep {
    pub(crate) after_revision: Option<String>,
    pub(crate) before_revision: Option<String>,
    pub(crate) block_id: Option<String>,
    pub(crate) conflict_current_revision: Option<String>,
    pub(crate) entity_id: String,
    pub(crate) error_code: Option<String>,
    pub(crate) error_message: Option<String>,
    pub(crate) field_name: Option<String>,
    pub(crate) operation: String,
    pub(crate) outcome: ChangeGroupStepOutcome,
    pub(crate) relative_path: Option<String>,
    pub(crate) track_affected_entity: bool,
}

/// Bounded in-memory registry of active and recently finished change groups for the open vault.
pub(crate) struct ChangeGroupService {
    groups: BTreeMap<String, ChangeGroupRecord>,
    insertion_order: VecDeque<String>,
}

impl ChangeGroupService {
    /// Creates an empty change group registry.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            groups: BTreeMap::new(),
            insertion_order: VecDeque::with_capacity(MAX_RETAINED_CHANGE_GROUPS),
        }
    }

    /// Starts a new [`ChangeGroupSummary`] bound to `vault_epoch` and logs its creation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ChangeGroupInvalidInput`] on invalid or oversized metadata, or
    /// [`CoreError::ChangeGroupLimitExceeded`] when `MAX_RETAINED_CHANGE_GROUPS` active groups
    /// are already open.
    pub(crate) fn begin(
        &mut self,
        request: &BeginChangeGroupRequest,
        vault_epoch: u64,
        source: MutationSource,
        sink: &mut EventLogSink<'_>,
    ) -> Result<ChangeGroupSummary, CoreError> {
        let title = validate_single_line_text(&request.title, MAX_CHANGE_GROUP_TITLE_BYTES, false)?;
        let description = match request.description.as_deref() {
            Some(raw) if !raw.trim().is_empty() => Some(validate_multiline_text(
                raw,
                MAX_CHANGE_GROUP_DESCRIPTION_BYTES,
            )?),
            _ => None,
        };
        let origin = match request.origin.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                validate_origin_label(raw, MAX_CHANGE_GROUP_ORIGIN_BYTES)?
            }
            _ => source.as_str().to_owned(),
        };
        if let Some(planned) = request.planned_count {
            if planned > MAX_ENTRIES_PER_CHANGE_GROUP {
                return Err(CoreError::ChangeGroupInvalidInput);
            }
        }

        self.ensure_capacity()?;
        let change_group_id = self.allocate_unique_id()?;
        let record = ChangeGroupRecord {
            affected_entity_ids: BTreeSet::new(),
            cancel_reason: None,
            change_group_id: change_group_id.clone(),
            created_at: NomUtcTimestamp::now(),
            description,
            dry_run: request.dry_run,
            entries: Vec::new(),
            failed_count: 0,
            finished_at: None,
            mutation_source: source.as_str().to_owned(),
            origin,
            planned_count: request.planned_count,
            previewed_count: 0,
            status: ChangeGroupStatus::Active,
            succeeded_count: 0,
            title,
            vault_epoch,
        };
        let summary = record.to_summary();
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "change_group.begin",
            None,
            |fields| {
                fields.insert("id".to_owned(), summary.change_group_id.clone());
                fields.insert("origin".to_owned(), summary.origin.clone());
                fields.insert("source".to_owned(), summary.mutation_source.clone());
                fields.insert("dry_run".to_owned(), summary.dry_run.to_string());
                if let Some(planned) = summary.planned_count {
                    fields.insert("planned".to_owned(), planned.to_string());
                }
            },
        );
        emit_change_group_updated(sink, &record);
        self.groups.insert(change_group_id.clone(), record);
        self.insertion_order.push_back(change_group_id);
        Ok(summary)
    }

    /// Cancels an active change group cooperatively so subsequent mutations are rejected before Stage 3.
    ///
    /// Already-committed steps remain persisted on disk (no global multi-file ACID rollback).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ChangeGroupNotFound`], [`CoreError::ChangeGroupAlreadyFinished`], or
    /// [`CoreError::ChangeGroupInvalidInput`].
    pub(crate) fn cancel(
        &mut self,
        change_group_id: &str,
        reason: Option<&str>,
        source: MutationSource,
        sink: &mut EventLogSink<'_>,
    ) -> Result<ChangeGroupSummary, CoreError> {
        let sanitized_reason = match reason {
            Some(raw) if !raw.trim().is_empty() => Some(validate_single_line_text(
                raw,
                MAX_CHANGE_GROUP_CANCEL_REASON_BYTES,
                true,
            )?),
            _ => None,
        };
        let record = self
            .groups
            .get_mut(change_group_id)
            .ok_or(CoreError::ChangeGroupNotFound)?;
        match record.status {
            ChangeGroupStatus::Completed | ChangeGroupStatus::PartiallyFailed => {
                return Err(CoreError::ChangeGroupAlreadyFinished);
            }
            ChangeGroupStatus::Cancelled => {
                return Ok(record.to_summary());
            }
            ChangeGroupStatus::Active => {
                record.status = ChangeGroupStatus::Cancelled;
                record.finished_at = Some(NomUtcTimestamp::now());
                record.cancel_reason = sanitized_reason;
            }
        }
        let summary = record.to_summary();
        log_terminal_change_group(
            sink,
            "change_group.cancel",
            LogLevel::Warn,
            source,
            &summary,
        );
        emit_change_group_updated(sink, record);
        Ok(summary)
    }

    /// Clears all in-memory change groups during vault teardown so groups never cross vault epochs.
    pub(crate) fn clear_for_vault_close(&mut self) {
        self.groups.clear();
        self.insertion_order.clear();
    }

    /// Finishes an active change group (`Completed` when `failed_count == 0`, else `PartiallyFailed`)
    /// and writes a consolidated audit log entry to `LogStore`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ChangeGroupNotFound`] or [`CoreError::ChangeGroupCancelled`].
    pub(crate) fn finish(
        &mut self,
        change_group_id: &str,
        source: MutationSource,
        sink: &mut EventLogSink<'_>,
    ) -> Result<ChangeGroupSummary, CoreError> {
        let record = self
            .groups
            .get_mut(change_group_id)
            .ok_or(CoreError::ChangeGroupNotFound)?;
        match record.status {
            ChangeGroupStatus::Cancelled => return Err(CoreError::ChangeGroupCancelled),
            ChangeGroupStatus::Completed | ChangeGroupStatus::PartiallyFailed => {
                return Ok(record.to_summary());
            }
            ChangeGroupStatus::Active => {
                record.status = if record.failed_count > 0 {
                    ChangeGroupStatus::PartiallyFailed
                } else {
                    ChangeGroupStatus::Completed
                };
                record.finished_at = Some(NomUtcTimestamp::now());
            }
        }
        let summary = record.to_summary();
        let level = if summary.status == ChangeGroupStatus::PartiallyFailed {
            LogLevel::Warn
        } else {
            LogLevel::Info
        };
        log_terminal_change_group(sink, "change_group.finish", level, source, &summary);
        emit_change_group_updated(sink, record);
        Ok(summary)
    }

    /// Returns a point-in-time progress and audit summary for `change_group_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ChangeGroupNotFound`] when the group does not exist or was evicted.
    pub(crate) fn get(&self, change_group_id: &str) -> Result<ChangeGroupSummary, CoreError> {
        self.groups
            .get(change_group_id)
            .map(ChangeGroupRecord::to_summary)
            .ok_or(CoreError::ChangeGroupNotFound)
    }

    /// Pre-validates that `change_group_id` exists, matches `vault_epoch`, is still `Active`,
    /// and has remaining entry capacity, returning the group's `dry_run` mode flag.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ChangeGroupNotFound`], [`CoreError::StaleVaultEpoch`],
    /// [`CoreError::ChangeGroupCancelled`], [`CoreError::ChangeGroupAlreadyFinished`], or
    /// [`CoreError::ChangeGroupLimitExceeded`].
    pub(crate) fn prepare_step(
        &self,
        change_group_id: &str,
        vault_epoch: u64,
    ) -> Result<bool, CoreError> {
        let record = self
            .groups
            .get(change_group_id)
            .ok_or(CoreError::ChangeGroupNotFound)?;
        if record.vault_epoch != vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        match record.status {
            ChangeGroupStatus::Active => {}
            ChangeGroupStatus::Cancelled => return Err(CoreError::ChangeGroupCancelled),
            ChangeGroupStatus::Completed | ChangeGroupStatus::PartiallyFailed => {
                return Err(CoreError::ChangeGroupAlreadyFinished);
            }
        }
        if record.entries.len() >= MAX_ENTRIES_PER_CHANGE_GROUP {
            return Err(CoreError::ChangeGroupLimitExceeded {
                max_limit: MAX_ENTRIES_PER_CHANGE_GROUP,
            });
        }
        Ok(record.dry_run)
    }

    /// Appends one completed, previewed, or failed step to `change_group_id` and emits
    /// [`CoreEvent::ChangeGroupUpdated`] in `O(1)` without cloning prior entries.
    pub(crate) fn record_step(
        &mut self,
        change_group_id: &str,
        step: RecordedChangeGroupStep,
        sink: &mut EventLogSink<'_>,
    ) {
        let Some(record) = self.groups.get_mut(change_group_id) else {
            return;
        };
        if record.status != ChangeGroupStatus::Active
            || record.entries.len() >= MAX_ENTRIES_PER_CHANGE_GROUP
        {
            return;
        }
        let step_index = record.entries.len() + 1;
        if step.track_affected_entity && is_valid_entity_id(&step.entity_id) {
            record.affected_entity_ids.insert(step.entity_id.clone());
        }
        match step.outcome {
            ChangeGroupStepOutcome::Committed => {
                record.succeeded_count = record.succeeded_count.saturating_add(1);
            }
            ChangeGroupStepOutcome::Failed => {
                record.failed_count = record.failed_count.saturating_add(1);
            }
            ChangeGroupStepOutcome::Previewed => {
                record.previewed_count = record.previewed_count.saturating_add(1);
            }
        }
        let entry = ChangeGroupEntry {
            after_revision: sanitize_and_bound_optional_text(
                step.after_revision,
                MAX_CHANGE_GROUP_ENTRY_REVISION_BYTES,
            ),
            before_revision: sanitize_and_bound_optional_text(
                step.before_revision,
                MAX_CHANGE_GROUP_ENTRY_REVISION_BYTES,
            ),
            block_id: sanitize_and_bound_optional_text(
                step.block_id,
                MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES,
            ),
            conflict_current_revision: sanitize_and_bound_optional_text(
                step.conflict_current_revision,
                MAX_CHANGE_GROUP_ENTRY_REVISION_BYTES,
            ),
            entity_id: sanitize_and_bound_text(
                step.entity_id,
                MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES,
            ),
            error_code: sanitize_and_bound_optional_text(
                step.error_code,
                MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES,
            ),
            error_message: sanitize_and_bound_optional_text(
                step.error_message,
                MAX_CHANGE_GROUP_ENTRY_MESSAGE_BYTES,
            ),
            field_name: sanitize_and_bound_optional_text(
                step.field_name,
                MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES,
            ),
            operation: sanitize_and_bound_text(
                step.operation,
                MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES,
            ),
            outcome: step.outcome,
            relative_path: sanitize_and_bound_optional_text(
                step.relative_path,
                MAX_RELATIVE_PATH_BYTES,
            ),
            step_index,
            timestamp: NomUtcTimestamp::now(),
        };
        if entry.outcome == ChangeGroupStepOutcome::Failed {
            sink.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "change_group.step_failed",
                entry.error_message.as_deref(),
                |fields| {
                    fields.insert("id".to_owned(), record.change_group_id.clone());
                    fields.insert("step".to_owned(), step_index.to_string());
                    fields.insert("operation".to_owned(), entry.operation.clone());
                    fields.insert("entity_id".to_owned(), entry.entity_id.clone());
                    if let Some(ref path) = entry.relative_path {
                        fields.insert("path".to_owned(), path.clone());
                    }
                    if let Some(ref error_code) = entry.error_code {
                        fields.insert("error_code".to_owned(), error_code.clone());
                    }
                },
            );
        }
        record.entries.push(entry);
        emit_change_group_updated(sink, record);
    }

    /// Allocates a unique `cg-<10-base62>` identifier not currently stored in `self.groups`.
    fn allocate_unique_id(&self) -> Result<String, CoreError> {
        for _ in 0..MAX_ID_ATTEMPTS {
            let candidate = format!(
                "{CHANGE_GROUP_ID_PREFIX}{}",
                generate_base62_id(NOM_ENTITY_ID_LEN)
            );
            if !self.groups.contains_key(&candidate) {
                return Ok(candidate);
            }
        }
        Err(CoreError::ChangeGroupLimitExceeded {
            max_limit: MAX_RETAINED_CHANGE_GROUPS,
        })
    }

    /// Evicts the oldest non-`Active` group when at capacity, or fails if all retained groups are `Active`.
    fn ensure_capacity(&mut self) -> Result<(), CoreError> {
        if self.groups.len() < MAX_RETAINED_CHANGE_GROUPS {
            return Ok(());
        }
        let evict_index = self.insertion_order.iter().position(|id| {
            self.groups
                .get(id)
                .is_none_or(|record| record.status != ChangeGroupStatus::Active)
        });
        let Some(index) = evict_index else {
            return Err(CoreError::ChangeGroupLimitExceeded {
                max_limit: MAX_RETAINED_CHANGE_GROUPS,
            });
        };
        if let Some(evicted_id) = self.insertion_order.remove(index) {
            self.groups.remove(&evicted_id);
        }
        Ok(())
    }
}

/// Internal mutable storage record for one tracked change group.
struct ChangeGroupRecord {
    affected_entity_ids: BTreeSet<String>,
    cancel_reason: Option<String>,
    change_group_id: String,
    created_at: NomUtcTimestamp,
    description: Option<String>,
    dry_run: bool,
    entries: Vec<ChangeGroupEntry>,
    failed_count: usize,
    finished_at: Option<NomUtcTimestamp>,
    mutation_source: String,
    origin: String,
    planned_count: Option<usize>,
    previewed_count: usize,
    status: ChangeGroupStatus,
    succeeded_count: usize,
    title: String,
    vault_epoch: u64,
}

impl ChangeGroupRecord {
    /// Projects this internal record into a public [`ChangeGroupSummary`].
    fn to_summary(&self) -> ChangeGroupSummary {
        ChangeGroupSummary {
            affected_entity_ids: self.affected_entity_ids.iter().cloned().collect(),
            cancel_reason: self.cancel_reason.clone(),
            change_group_id: self.change_group_id.clone(),
            created_at: self.created_at,
            description: self.description.clone(),
            dry_run: self.dry_run,
            entries: self.entries.clone(),
            failed_count: self.failed_count,
            finished_at: self.finished_at,
            mutation_source: self.mutation_source.clone(),
            origin: self.origin.clone(),
            planned_count: self.planned_count,
            previewed_count: self.previewed_count,
            status: self.status,
            succeeded_count: self.succeeded_count,
            title: self.title.clone(),
            vault_epoch: self.vault_epoch,
        }
    }
}

/// Emits a [`CoreEvent::ChangeGroupUpdated`] notification directly from `record` header/counter fields.
fn emit_change_group_updated(sink: &mut EventLogSink<'_>, record: &ChangeGroupRecord) {
    sink.emit(CoreEvent::ChangeGroupUpdated {
        change_group_id: record.change_group_id.clone(),
        dry_run: record.dry_run,
        failed_count: record.failed_count,
        planned_count: record.planned_count,
        previewed_count: record.previewed_count,
        status: record.status,
        succeeded_count: record.succeeded_count,
        title: record.title.clone(),
    });
}

/// Records a consolidated audit entry into `LogStore` when a change group finishes or cancels.
fn log_terminal_change_group(
    sink: &mut EventLogSink<'_>,
    event_name: &str,
    level: LogLevel,
    source: MutationSource,
    summary: &ChangeGroupSummary,
) {
    sink.record_log_lazy(
        level,
        &LogSource::CoreSubsystem(LogSubsystem::Core),
        event_name,
        Some(summary.title.as_str()),
        |fields| {
            fields.insert("id".to_owned(), summary.change_group_id.clone());
            fields.insert("status".to_owned(), summary.status.as_str().to_owned());
            fields.insert("origin".to_owned(), summary.origin.clone());
            fields.insert("source".to_owned(), source.as_str().to_owned());
            fields.insert("dry_run".to_owned(), summary.dry_run.to_string());
            fields.insert("succeeded".to_owned(), summary.succeeded_count.to_string());
            fields.insert("previewed".to_owned(), summary.previewed_count.to_string());
            fields.insert("failed".to_owned(), summary.failed_count.to_string());
            fields.insert(
                "entities".to_owned(),
                summary.affected_entity_ids.len().to_string(),
            );
            if let Some(reason) = &summary.cancel_reason {
                fields.insert("reason".to_owned(), reason.clone());
            }
        },
    );
}

/// Sanitizes control/`BiDi`/line-break scalars and clamps an optional string to `max_bytes`.
fn sanitize_and_bound_optional_text(value: Option<String>, max_bytes: usize) -> Option<String> {
    value.map(|text| sanitize_and_bound_text(text, max_bytes))
}

/// Sanitizes control/`BiDi`/line-break scalars and clamps `text` on a valid UTF-8 boundary to at
/// most `max_bytes`, avoiding reallocation when `text` is already clean and within bounds.
fn sanitize_and_bound_text(text: String, max_bytes: usize) -> String {
    let needs_sanitization = text.len() > max_bytes
        || text.trim() != text
        || text.chars().any(|character| {
            matches!(character, '\n' | '\r' | '\t') || is_forbidden_control_or_bidi(character)
        });
    if needs_sanitization {
        sanitize_single_line_label(&text, max_bytes)
    } else {
        text
    }
}

/// Validates a bounded optional multi-line description string rejecting NUL and forbidden control/BiDi scalars.
fn validate_multiline_text(raw: &str, max_bytes: usize) -> Result<String, CoreError> {
    let trimmed = raw.trim();
    if trimmed.len() > max_bytes {
        return Err(CoreError::ChangeGroupInvalidInput);
    }
    if trimmed.chars().any(|scalar| {
        is_forbidden_nom_scalar(scalar)
            || (is_forbidden_control_or_bidi(scalar) && !matches!(scalar, '\n' | '\r' | '\t'))
    }) {
        return Err(CoreError::ChangeGroupInvalidInput);
    }
    Ok(trimmed.to_owned())
}

/// Validates a bounded safe-ASCII origin label (`[A-Za-z0-9_.:/-]`).
fn validate_origin_label(raw: &str, max_bytes: usize) -> Result<String, CoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max_bytes {
        return Err(CoreError::ChangeGroupInvalidInput);
    }
    let valid = trimmed.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':' | b'/')
    });
    if !valid {
        return Err(CoreError::ChangeGroupInvalidInput);
    }
    Ok(trimmed.to_owned())
}

/// Validates a bounded single-line text value rejecting newlines, tabs, Unicode line separators,
/// NUL, and forbidden control/BiDi scalars.
fn validate_single_line_text(
    raw: &str,
    max_bytes: usize,
    allow_empty: bool,
) -> Result<String, CoreError> {
    let trimmed = raw.trim();
    if (!allow_empty && trimmed.is_empty()) || trimmed.len() > max_bytes {
        return Err(CoreError::ChangeGroupInvalidInput);
    }
    if trimmed.chars().any(|scalar| {
        matches!(scalar, '\n' | '\r' | '\t' | '\u{2028}' | '\u{2029}')
            || is_forbidden_control_or_bidi(scalar)
            || is_forbidden_nom_scalar(scalar)
    }) {
        return Err(CoreError::ChangeGroupInvalidInput);
    }
    Ok(trimmed.to_owned())
}

#[cfg(test)]
mod tests {
    use crate::events::EventBus;
    use crate::logging::LogStore;

    use super::*;

    #[test]
    fn record_step_ignores_non_active_groups_and_bounds_caller_fields() {
        let mut service = ChangeGroupService::new();
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let mut sink = EventLogSink::new(&mut events, &mut logger, 1, MutationSource::Api);

        let started = service
            .begin(
                &BeginChangeGroupRequest {
                    title: "Guard test".to_owned(),
                    ..BeginChangeGroupRequest::default()
                },
                1,
                MutationSource::Api,
                &mut sink,
            )
            .expect("begin group");

        service.record_step(
            &started.change_group_id,
            RecordedChangeGroupStep {
                after_revision: None,
                before_revision: None,
                block_id: Some("é".repeat(100)),
                conflict_current_revision: None,
                entity_id: "not-valid-entity-id-".repeat(20),
                error_code: Some("e".repeat(120)),
                error_message: Some("m".repeat(2_048)),
                field_name: Some("f".repeat(120)),
                operation: "op".repeat(100),
                outcome: ChangeGroupStepOutcome::Failed,
                relative_path: Some("p".repeat(2_048)),
                track_affected_entity: true,
            },
            &mut sink,
        );

        let active_summary = service
            .get(&started.change_group_id)
            .expect("active summary");
        assert_eq!(active_summary.entries.len(), 1);
        assert_eq!(active_summary.affected_entity_ids, Vec::<String>::new());
        let entry = &active_summary.entries[0];
        assert!(entry.entity_id.len() <= 64);
        assert!(entry.block_id.as_deref().map_or(0, str::len) <= 64);
        assert!(entry.field_name.as_deref().map_or(0, str::len) <= 64);
        assert!(entry.error_code.as_deref().map_or(0, str::len) <= 64);
        assert!(entry.operation.len() <= 64);
        assert!(entry.error_message.as_deref().map_or(0, str::len) <= 512);
        assert!(entry.relative_path.as_deref().map_or(0, str::len) <= 1_024);

        let _ = service
            .finish(&started.change_group_id, MutationSource::Api, &mut sink)
            .expect("finish group");
        service.record_step(
            &started.change_group_id,
            RecordedChangeGroupStep {
                after_revision: None,
                before_revision: None,
                block_id: None,
                conflict_current_revision: None,
                entity_id: "4vAlIdId01".to_owned(),
                error_code: None,
                error_message: None,
                field_name: None,
                operation: "save_entity".to_owned(),
                outcome: ChangeGroupStepOutcome::Committed,
                relative_path: Some("Alpha.nom".to_owned()),
                track_affected_entity: true,
            },
            &mut sink,
        );
        let finished_summary = service
            .get(&started.change_group_id)
            .expect("finished summary");
        assert_eq!(
            finished_summary.entries.len(),
            1,
            "record_step must ignore steps targeting non-Active change groups"
        );
        assert_eq!(finished_summary.succeeded_count, 0);
    }

    #[test]
    fn change_group_metadata_rejects_bidi_marks_tabs_and_unicode_line_separators() {
        let mut service = ChangeGroupService::new();
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let mut sink = EventLogSink::new(&mut events, &mut logger, 1, MutationSource::Api);

        for invalid_title in [
            "Spoof \u{200F}title",
            "Spoof \u{200E}title",
            "Spoof \u{061C}title",
            "Line1\u{2028}Line2",
            "Line1\u{2029}Line2",
            "Col1\tCol2",
        ] {
            let result = service.begin(
                &BeginChangeGroupRequest {
                    title: invalid_title.to_owned(),
                    ..BeginChangeGroupRequest::default()
                },
                1,
                MutationSource::Api,
                &mut sink,
            );
            assert!(
                matches!(result, Err(CoreError::ChangeGroupInvalidInput)),
                "begin must reject invalid title `{invalid_title:?}`, got {result:?}"
            );
        }

        for invalid_description in [
            "Desc \u{200F}spoof",
            "Desc \u{200E}spoof",
            "Desc \u{061C}spoof",
        ] {
            let result = service.begin(
                &BeginChangeGroupRequest {
                    description: Some(invalid_description.to_owned()),
                    title: "Clean title".to_owned(),
                    ..BeginChangeGroupRequest::default()
                },
                1,
                MutationSource::Api,
                &mut sink,
            );
            assert!(
                matches!(result, Err(CoreError::ChangeGroupInvalidInput)),
                "begin must reject BiDi description `{invalid_description:?}`, got {result:?}"
            );
        }

        let valid_group = service
            .begin(
                &BeginChangeGroupRequest {
                    description: Some("Line one\n\tLine two".to_owned()),
                    title: "Clean title".to_owned(),
                    ..BeginChangeGroupRequest::default()
                },
                1,
                MutationSource::Api,
                &mut sink,
            )
            .expect("begin with clean multiline description");

        for invalid_reason in [
            "Reason \u{200F}spoof",
            "Reason \u{061C}spoof",
            "Reason\u{2029}break",
            "Reason\ttab",
        ] {
            let cancel_result = service.cancel(
                &valid_group.change_group_id,
                Some(invalid_reason),
                MutationSource::Api,
                &mut sink,
            );
            assert!(
                matches!(cancel_result, Err(CoreError::ChangeGroupInvalidInput)),
                "cancel must reject invalid reason `{invalid_reason:?}`, got {cancel_result:?}"
            );
        }
    }
}
