// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating event subscriptions, replay, and external file
//! reconciliation through [`crate::events::EventBus`] and [`DocumentService`] (`MutationCoordinator`).

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{
    CoreEvent, EventCallback, EventReplay, EventSubscriptionId, ExternalFileReconcileOutcome,
    MutationSource, MAX_EVENT_SUBSCRIBERS,
};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::mutation::MutationOrigin;
use crate::services::{DocumentService, EventLogSink};

/// Stack-local RAII guard restoring [`CoreApi::active_source`] on normal return or panic unwind.
struct ActiveSourceGuard<'a> {
    api: &'a mut CoreApi,
    previous: MutationSource,
}

impl Drop for ActiveSourceGuard<'_> {
    fn drop(&mut self) {
        self.api.active_source = self.previous;
    }
}

impl CoreApi {
    /// Returns the sequence number of the latest committed domain event (`0` if none emitted yet).
    #[must_use]
    pub const fn current_event_seq(&self) -> u64 {
        self.events.current_seq()
    }

    /// Emits a desktop filesystem watch change notification onto the core event bus.
    pub fn emit_system_fs_changed(&mut self, watch_id: String, path: String, change_kind: String) {
        self.with_mutation_source(MutationSource::FileWatcher, |api| {
            api.emit_event(CoreEvent::SystemFsChanged {
                change_kind,
                path,
                watch_id,
            });
        });
    }

    /// Replays retained domain events strictly newer than `last_seq` or signals resynchronization.
    #[must_use]
    pub fn events_since(&self, last_seq: u64) -> EventReplay {
        self.events.events_since(last_seq)
    }

    /// Reconciles an externally created, modified, or deleted vault file (from `WebDAV` sync or a
    /// local filesystem watcher) against disk and `SQLite`, emitting matching core domain events.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or `.nom` parsing/indexing fails.
    pub fn reconcile_external_file_change(
        &mut self,
        relative_path: &str,
        source: MutationSource,
    ) -> Result<ExternalFileReconcileOutcome, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.open_vault_mut()?;
        DocumentService::reconcile_external_file_change(
            open_vault,
            self.plugins.ruleset_registry(),
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            MutationOrigin::external_reconciliation(source),
            relative_path,
        )
    }

    /// Registers a non-blocking observer callback invoked on every committed domain event.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::EventSubscriberLimitExceeded`] when the subscriber limit is reached.
    pub fn subscribe_events(
        &mut self,
        callback: EventCallback,
    ) -> Result<EventSubscriptionId, CoreError> {
        match self.events.subscribe(callback) {
            Ok(id) => Ok(id),
            Err(error) => {
                let vault_epoch = self.vault_session.vault_epoch();
                let mut sink = EventLogSink::new(
                    &mut self.events,
                    self.logging.store_mut(),
                    vault_epoch,
                    self.active_source,
                );
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "events.subscriber_limit_reached",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                        fields.insert(
                            "max_subscribers".to_owned(),
                            MAX_EVENT_SUBSCRIBERS.to_string(),
                        );
                    },
                );
                Err(error)
            }
        }
    }

    /// Removes a previously registered event subscriber, returning `true` if found.
    pub fn unsubscribe_events(&mut self, subscription_id: EventSubscriptionId) -> bool {
        self.events.unsubscribe(subscription_id)
    }

    /// Executes `operation` while tagging emitted domain events with `source`, restoring the
    /// previous mutation source before returning.
    pub fn with_mutation_source<T>(
        &mut self,
        source: MutationSource,
        operation: impl FnOnce(&mut Self) -> T,
    ) -> T {
        let previous = self.active_source;
        self.active_source = source;
        let guard = ActiveSourceGuard {
            api: self,
            previous,
        };
        operation(guard.api)
    }
}
