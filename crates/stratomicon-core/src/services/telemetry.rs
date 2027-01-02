// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Scoped event-and-log publishing sink ([`EventLogSink`]) connecting internal core services and
//! `MutationCoordinator` to [`EventBus`] and [`LogStore`] without back-references to `CoreApi`.

use std::collections::BTreeMap;

use crate::events::{CoreEvent, EventBus, MutationSource};
use crate::logging::{LogLevel, LogSource, LogStore};

/// Short-lived mutable sink publishing domain events and structured diagnostic logs under a
/// specific vault lifecycle epoch and mutation source.
pub(crate) struct EventLogSink<'a> {
    active_source: MutationSource,
    events: &'a mut EventBus,
    logger: &'a mut LogStore,
    vault_epoch: u64,
}

impl<'a> EventLogSink<'a> {
    /// Creates a scoped sink over `events` and `logger` stamped with `vault_epoch` and `active_source`.
    #[must_use]
    pub(crate) fn new(
        events: &'a mut EventBus,
        logger: &'a mut LogStore,
        vault_epoch: u64,
        active_source: MutationSource,
    ) -> Self {
        Self {
            active_source,
            events,
            logger,
            vault_epoch,
        }
    }

    /// Commits one domain event onto [`EventBus`] tagged with this sink's epoch and source.
    pub(crate) fn emit(&mut self, event: CoreEvent) {
        self.events
            .emit_and_notify(self.vault_epoch, self.active_source, event);
    }

    /// Emits [`CoreEvent::LogsUpdated`] when `recorded` is true or deferred/read-only entries are
    /// pending notification, using `O(1)` cached counters.
    pub(crate) fn emit_log_update_if_recorded(&mut self, recorded: bool) {
        if !recorded && !self.logger.has_unnotified_entries() {
            return;
        }
        self.logger.clear_unnotified_entries();
        let counts = self.logger.summary_counts();
        self.emit(CoreEvent::LogsUpdated {
            crash_count: counts.crash_count,
            error_count: counts.error_count,
            revision: counts.revision,
            total_entries: counts.total_entries,
            warning_count: counts.warning_count,
        });
    }

    /// Borrows the underlying [`LogStore`] mutably for direct batched log recording.
    #[must_use]
    pub(crate) fn logger_mut(&mut self) -> &mut LogStore {
        self.logger
    }

    /// Records a structured diagnostic event lazily with zero allocations when filtered out,
    /// emitting [`CoreEvent::LogsUpdated`] when accepted.
    pub(crate) fn record_log_lazy(
        &mut self,
        level: LogLevel,
        source: &LogSource,
        event: &str,
        message: Option<&str>,
        build_fields: impl FnOnce(&mut BTreeMap<String, String>),
    ) -> bool {
        if !self.logger.should_record(level, source) {
            return false;
        }
        let mut fields = BTreeMap::new();
        build_fields(&mut fields);
        let recorded = self.logger.record(level, source, event, &fields, message);
        self.emit_log_update_if_recorded(recorded);
        recorded
    }
}

impl Drop for EventLogSink<'_> {
    fn drop(&mut self) {
        if self.logger.has_unnotified_entries() {
            self.emit_log_update_if_recorded(false);
        }
    }
}
