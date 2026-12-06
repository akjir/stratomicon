// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Reactive domain event subscriptions, replay, and external file reconciliation on [`CoreApi`].

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{
    CoreEvent, EventCallback, EventReplay, EventSubscriptionId, ExternalFileReconcileOutcome,
    MutationSource, VaultFileChangeKind,
};
use crate::runtime::{RelativeNomPath, RelativeVaultPath, NOM_EXTENSION};
use crate::storage::vault::ExternalNomReconcile;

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
        self.with_mutation_source(source, |api| {
            api.reconcile_external_file_change_inner(relative_path)
        })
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
        self.events.subscribe(callback)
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
        let outcome = operation(self);
        self.active_source = previous;
        outcome
    }

    /// Emits the matching core event for a reconciled external `.nom` file change.
    fn emit_reconciled_nom_outcome(
        &mut self,
        reconciled: ExternalNomReconcile,
    ) -> ExternalFileReconcileOutcome {
        match reconciled {
            ExternalNomReconcile::Created {
                entity_directive,
                entity_id,
                relative_path,
            } => {
                self.emit_event(CoreEvent::EntityCreated {
                    entity_directive: entity_directive.clone(),
                    entity_id: entity_id.clone(),
                    relative_path: relative_path.clone(),
                });
                ExternalFileReconcileOutcome::EntityCreated {
                    entity_directive,
                    entity_id,
                    relative_path,
                }
            }
            ExternalNomReconcile::Deleted {
                entity_id,
                relative_path,
            } => {
                self.emit_event(CoreEvent::EntityDeleted {
                    entity_id: entity_id.clone(),
                    relative_path: relative_path.clone(),
                });
                ExternalFileReconcileOutcome::EntityDeleted {
                    entity_id,
                    relative_path,
                }
            }
            ExternalNomReconcile::Invalidated { relative_path } => {
                self.emit_event(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Modified,
                    relative_path: relative_path.clone(),
                });
                ExternalFileReconcileOutcome::FileChanged {
                    change_kind: VaultFileChangeKind::Modified,
                    relative_path,
                }
            }
            ExternalNomReconcile::Moved {
                entity_id,
                new_relative_path,
                old_relative_path,
            } => {
                self.emit_event(CoreEvent::EntityMoved {
                    entity_id: entity_id.clone(),
                    new_relative_path: new_relative_path.clone(),
                    old_relative_path: old_relative_path.clone(),
                });
                ExternalFileReconcileOutcome::EntityMoved {
                    entity_id,
                    new_relative_path,
                    old_relative_path,
                }
            }
            ExternalNomReconcile::Unchanged => ExternalFileReconcileOutcome::Unchanged,
            ExternalNomReconcile::Updated {
                entity_id,
                relative_path,
            } => {
                self.emit_event(CoreEvent::EntityUpdated {
                    entity_id: entity_id.clone(),
                    relative_path: relative_path.clone(),
                });
                ExternalFileReconcileOutcome::EntityUpdated {
                    entity_id,
                    relative_path,
                }
            }
        }
    }

    /// Reconciles one externally changed relative path against the active vault and emits events.
    fn reconcile_external_file_change_inner(
        &mut self,
        relative_path: &str,
    ) -> Result<ExternalFileReconcileOutcome, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        if validated.as_str().ends_with(NOM_EXTENSION) {
            let nom_path = RelativeNomPath::parse(validated.as_str())?;
            let reconciled = {
                let vault = self.vault.as_mut().ok_or(CoreError::VaultNotOpen)?;
                vault.reconcile_external_nom_file(&nom_path, &self.rulesets)?
            };
            return Ok(self.emit_reconciled_nom_outcome(reconciled));
        }

        let exists_on_disk = self
            .vault()?
            .root_directory()
            .join(validated.as_str())
            .is_file();
        let change_kind = if exists_on_disk {
            VaultFileChangeKind::Modified
        } else {
            VaultFileChangeKind::Deleted
        };
        let normalized = validated.as_str().to_owned();
        self.emit_event(CoreEvent::VaultFileChanged {
            change_kind,
            relative_path: normalized.clone(),
        });
        Ok(ExternalFileReconcileOutcome::FileChanged {
            change_kind,
            relative_path: normalized,
        })
    }
}
