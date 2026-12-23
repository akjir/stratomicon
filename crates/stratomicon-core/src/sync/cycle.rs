// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Per-device CAS synchronization cycle execution, local vault scanning, and single-device
//! integrity verification used by [`crate::SyncSimulator`].

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;
use crate::revision::Revision;
use crate::storage::index::EntityFilter;
use crate::sync::contract::{
    classify_nom_divergence, IntegrityViolation, Step18HandoffContract, SyncBaselineEntry,
    SyncConflictKind, SyncCycleSummary, VaultIntegrityReport, MILESTONE_FUTURE_VAULT_SYNC_SPEC,
    MILESTONE_STEP_18_MERGE_ENGINE,
};
use crate::sync::device::{SimulatedDevice, SimulatorError};
use crate::sync::remote::{PutCondition, RemoteObject, RemoteObjectMeta, SyncRemote};
use crate::sync::simulated_remote::SimulatedRemote;

/// Local snapshot of one tracked vault file inspected during a sync cycle or convergence check.
pub(crate) struct LocalTrackedFile {
    pub(crate) bytes: Vec<u8>,
    pub(crate) entity_id: Option<String>,
    pub(crate) parsed_nom: Option<FileNode>,
    pub(crate) revision: Revision,
}

/// Cached remote object download alongside optional parsed `NOM Base 1.0.0` AST.
struct CachedRemoteDownload {
    object: RemoteObject,
    parsed_nom: Result<Option<FileNode>, String>,
}

/// Stateful per-cycle execution context coordinating move detection, CAS push/pull/delete, and
/// Step 18 divergence screening without deep argument lists.
struct SyncCycleContext<'a> {
    device: &'a mut SimulatedDevice,
    handled_paths: BTreeSet<String>,
    local_entity_paths: BTreeMap<String, String>,
    local_files: BTreeMap<String, LocalTrackedFile>,
    remote_cache: BTreeMap<String, CachedRemoteDownload>,
    remote_metas: BTreeMap<String, RemoteObjectMeta>,
    rollback_by_watermark: bool,
    summary: SyncCycleSummary,
}

impl SyncCycleContext<'_> {
    /// Downloads and caches `path` from remote at most once per sync cycle, parsing `.nom` payloads.
    fn fetch_remote_cached(
        &mut self,
        path: &str,
    ) -> Result<Option<&CachedRemoteDownload>, SimulatorError> {
        if !self.remote_cache.contains_key(path) {
            let Some(object) = self.device.remote_client().get_object(path)? else {
                return Ok(None);
            };
            let parsed_nom = parse_optional_nom_bytes(path, &object.bytes);
            self.remote_cache
                .insert(path.to_owned(), CachedRemoteDownload { object, parsed_nom });
        }
        Ok(self.remote_cache.get(path))
    }

    /// Finds a newly-appearing remote path carrying `entity_id` that is not yet in baseline.
    fn find_remote_moved_path(
        &mut self,
        entity_id: &str,
    ) -> Result<Option<String>, SimulatorError> {
        let candidate_paths: Vec<String> = self
            .remote_metas
            .keys()
            .filter(|path| {
                has_nom_extension(path)
                    && !self.device.baseline().entries().contains_key(path.as_str())
                    && !self.handled_paths.contains(path.as_str())
            })
            .cloned()
            .collect();
        for candidate_path in candidate_paths {
            let matches_entity = self
                .fetch_remote_cached(&candidate_path)?
                .and_then(|download| download.parsed_nom.as_ref().ok())
                .and_then(Option::as_ref)
                .is_some_and(|node| node.entity.id == entity_id);
            if matches_entity {
                return Ok(Some(candidate_path));
            }
        }
        Ok(None)
    }

    /// Pulls a validated remote file into local disk and reconciles it through `CoreApi`.
    fn pull_remote_path(
        &mut self,
        path: &str,
        check_duplicate_id: bool,
    ) -> Result<(), SimulatorError> {
        let Some(downloaded) = self.fetch_remote_cached(path)? else {
            return Ok(());
        };
        let remote_etag = downloaded.object.meta.etag.clone();
        let remote_bytes = downloaded.object.bytes.clone();
        let remote_parsed = downloaded.parsed_nom.clone();
        let remote_entity_id = match remote_parsed {
            Ok(Some(file)) => Some(file.entity.id),
            Ok(None) => None,
            Err(parse_error) => {
                self.summary.record_handoff(Step18HandoffContract {
                    conflict: SyncConflictKind::CorruptRemoteFile {
                        detail: parse_error,
                        relative_path: path.to_owned(),
                    },
                    owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                    spec_reference: "NOM-SYNC-010 / NOM-BASE",
                    summary: "Corrupt or truncated remote .nom payload must be rejected before touching local disk or SQLite.".to_owned(),
                });
                return Ok(());
            }
        };

        if check_duplicate_id {
            if let Some(ref entity_id) = remote_entity_id {
                if let Some(existing_local_path) = self.local_entity_paths.get(entity_id) {
                    if existing_local_path != path {
                        self.summary.record_handoff(Step18HandoffContract {
                            conflict: SyncConflictKind::DuplicateEntityId {
                                entity_id: entity_id.clone(),
                                local_path: existing_local_path.clone(),
                                remote_path: path.to_owned(),
                            },
                            owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                            spec_reference: "vault-sync-open-boundary",
                            summary: "Two distinct files claiming the same entity_id without a baseline move must not overwrite each other or corrupt SQLite.".to_owned(),
                        });
                        return Ok(());
                    }
                }
            }
        }

        if let Some(local_existing) = self.local_files.get(path) {
            if local_existing.bytes == remote_bytes {
                let revision = local_existing.revision.clone();
                let now_utc = self.device.clock().now_utc();
                self.device.baseline_mut().insert(SyncBaselineEntry {
                    content_bytes: remote_bytes,
                    entity_id: remote_entity_id,
                    local_revision: revision,
                    relative_path: path.to_owned(),
                    remote_etag,
                    synced_at: now_utc,
                });
                self.summary.unchanged.push(path.to_owned());
                return Ok(());
            }
        }

        let _ = self
            .device
            .write_raw_vault_file_and_reconcile(path, &remote_bytes)?;
        let revision = Revision::from_bytes(&remote_bytes);
        if let Some(ref entity_id) = remote_entity_id {
            self.local_entity_paths
                .insert(entity_id.clone(), path.to_owned());
        }
        let now_utc = self.device.clock().now_utc();
        self.device.baseline_mut().insert(SyncBaselineEntry {
            content_bytes: remote_bytes,
            entity_id: remote_entity_id,
            local_revision: revision,
            relative_path: path.to_owned(),
            remote_etag,
            synced_at: now_utc,
        });
        self.summary.pulled.push(path.to_owned());
        Ok(())
    }

    /// Detects single-sided and concurrent moves/renames of baseline-tracked `.nom` entities.
    fn reconcile_entity_moves(&mut self) -> Result<(), SimulatorError> {
        if self.rollback_by_watermark {
            return Ok(());
        }
        let tracked_entities: Vec<(String, String, SyncBaselineEntry)> = self
            .device
            .baseline()
            .entries()
            .iter()
            .filter_map(|(path, entry)| {
                entry
                    .entity_id
                    .as_ref()
                    .map(|entity_id| (path.clone(), entity_id.clone(), entry.clone()))
            })
            .collect();

        for (base_path, entity_id, base_entry) in tracked_entities {
            if self.handled_paths.contains(&base_path) {
                continue;
            }
            let local_missing = !self.local_files.contains_key(&base_path);
            let remote_missing = !self.remote_metas.contains_key(&base_path);
            if !local_missing && !remote_missing {
                continue;
            }

            let local_moved_to = if local_missing {
                self.local_entity_paths
                    .get(&entity_id)
                    .filter(|dest| !self.device.baseline().entries().contains_key(dest.as_str()))
                    .cloned()
            } else {
                None
            };
            let remote_moved_to = if remote_missing {
                self.find_remote_moved_path(&entity_id)?
            } else {
                None
            };

            match (local_moved_to, remote_moved_to) {
                (Some(local_dest), Some(remote_dest)) if local_dest != remote_dest => {
                    self.summary.record_handoff(Step18HandoffContract {
                        conflict: SyncConflictKind::EntityPathDivergence {
                            entity_id,
                            local_path: local_dest.clone(),
                            remote_path: remote_dest.clone(),
                        },
                        owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                        spec_reference: "vault-sync-open-boundary",
                        summary: "Concurrent move/rename of the same entity_id to distinct paths requires deterministic path-conflict arbitration.".to_owned(),
                    });
                    self.handled_paths.insert(base_path);
                    self.handled_paths.insert(local_dest);
                    self.handled_paths.insert(remote_dest);
                }
                (Some(local_dest), Some(remote_dest)) if local_dest == remote_dest => {
                    self.device.baseline_mut().remove(&base_path);
                    self.handled_paths.insert(base_path);
                }
                (Some(local_dest), None) => {
                    self.push_single_sided_move(&base_path, &entity_id, &base_entry, &local_dest)?;
                }
                (None, Some(remote_dest)) => {
                    self.pull_single_sided_move(&base_path, &entity_id, &base_entry, &remote_dest)?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Propagates a single-sided local entity move/rename to remote via CAS push + delete.
    fn push_single_sided_move(
        &mut self,
        base_path: &str,
        entity_id: &str,
        base_entry: &SyncBaselineEntry,
        local_dest: &str,
    ) -> Result<(), SimulatorError> {
        let remote_unchanged = self
            .remote_metas
            .get(base_path)
            .is_some_and(|meta| meta.etag == base_entry.remote_etag);
        if !remote_unchanged {
            return Ok(());
        }
        let Some(moved_local) = self.local_files.get(local_dest) else {
            return Ok(());
        };
        let new_etag = self.device.remote_client().put_object(
            local_dest,
            &moved_local.bytes,
            PutCondition::IfNoneMatch,
        )?;
        self.device
            .remote_client()
            .delete_object(base_path, &base_entry.remote_etag)?;
        let now_utc = self.device.clock().now_utc();
        self.device.baseline_mut().remove(base_path);
        self.device.baseline_mut().insert(SyncBaselineEntry {
            content_bytes: moved_local.bytes.clone(),
            entity_id: Some(entity_id.to_owned()),
            local_revision: moved_local.revision.clone(),
            relative_path: local_dest.to_owned(),
            remote_etag: new_etag,
            synced_at: now_utc,
        });
        self.summary.pushed.push(local_dest.to_owned());
        self.summary.deleted_remote.push(base_path.to_owned());
        self.handled_paths.insert(base_path.to_owned());
        self.handled_paths.insert(local_dest.to_owned());
        Ok(())
    }

    /// Applies a single-sided remote entity move/rename locally through `CoreApi::move_entity`.
    fn pull_single_sided_move(
        &mut self,
        base_path: &str,
        entity_id: &str,
        base_entry: &SyncBaselineEntry,
        remote_dest: &str,
    ) -> Result<(), SimulatorError> {
        let local_unchanged = self
            .local_files
            .get(base_path)
            .is_some_and(|local| local.revision == base_entry.local_revision);
        if !local_unchanged {
            return Ok(());
        }
        let Some(remote_download) = self.fetch_remote_cached(remote_dest)? else {
            return Ok(());
        };
        let remote_bytes = remote_download.object.bytes.clone();
        let remote_etag = remote_download.object.meta.etag.clone();
        if let Err(parse_error) = remote_download.parsed_nom.clone() {
            self.summary.record_handoff(Step18HandoffContract {
                conflict: SyncConflictKind::CorruptRemoteFile {
                    detail: parse_error,
                    relative_path: remote_dest.to_owned(),
                },
                owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                spec_reference: "NOM-SYNC-010 / NOM-BASE",
                summary: "Corrupt remote moved file must not overwrite or move local entity."
                    .to_owned(),
            });
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(remote_dest.to_owned());
            return Ok(());
        }

        let moved_detail = self.device.core_mut().move_entity(
            entity_id,
            remote_dest,
            Some(base_entry.local_revision.as_str()),
        )?;
        let resulting_revision = if moved_detail.raw_nom.as_bytes() == remote_bytes.as_slice() {
            Revision::from_bytes(moved_detail.raw_nom.as_bytes())
        } else {
            let _ = self
                .device
                .write_raw_vault_file_and_reconcile(remote_dest, &remote_bytes)?;
            Revision::from_bytes(&remote_bytes)
        };
        self.local_entity_paths
            .insert(entity_id.to_owned(), remote_dest.to_owned());
        let now_utc = self.device.clock().now_utc();
        self.device.baseline_mut().remove(base_path);
        self.device.baseline_mut().insert(SyncBaselineEntry {
            content_bytes: remote_bytes,
            entity_id: Some(entity_id.to_owned()),
            local_revision: resulting_revision,
            relative_path: remote_dest.to_owned(),
            remote_etag,
            synced_at: now_utc,
        });
        self.summary.pulled.push(remote_dest.to_owned());
        self.handled_paths.insert(base_path.to_owned());
        self.handled_paths.insert(remote_dest.to_owned());
        Ok(())
    }

    /// Reconciles one vault-relative `path` across local state, remote metadata, and baseline.
    fn sync_single_path(&mut self, path: &str) -> Result<(), SimulatorError> {
        let baseline = self.device.baseline().get(path).cloned();
        let remote_meta = self.remote_metas.get(path).cloned();
        let has_local = self.local_files.contains_key(path);

        if self.rollback_by_watermark {
            if let Some(ref base) = baseline {
                let observed_etag = remote_meta.as_ref().map(|meta| meta.etag.clone());
                if observed_etag.as_ref() != Some(&base.remote_etag) {
                    self.summary.record_handoff(Step18HandoffContract {
                        conflict: SyncConflictKind::RemoteRollbackSuspected {
                            baseline_etag: base.remote_etag.clone(),
                            observed_etag,
                            relative_path: path.to_owned(),
                        },
                        owner_milestone: MILESTONE_FUTURE_VAULT_SYNC_SPEC,
                        spec_reference: "vault-sync-open-boundary",
                        summary: "Remote backup rollback must never silently overwrite or delete newer local state.".to_owned(),
                    });
                    return Ok(());
                }
            }
        }

        match (has_local, remote_meta, baseline) {
            (true, None, None) => {
                let Some(local) = self.local_files.get(path) else {
                    return Ok(());
                };
                let new_etag = self.device.remote_client().put_object(
                    path,
                    &local.bytes,
                    PutCondition::IfNoneMatch,
                )?;
                let now_utc = self.device.clock().now_utc();
                self.device.baseline_mut().insert(SyncBaselineEntry {
                    content_bytes: local.bytes.clone(),
                    entity_id: local.entity_id.clone(),
                    local_revision: local.revision.clone(),
                    relative_path: path.to_owned(),
                    remote_etag: new_etag,
                    synced_at: now_utc,
                });
                self.summary.pushed.push(path.to_owned());
            }
            (true, None, Some(base)) => {
                let local_unchanged = self
                    .local_files
                    .get(path)
                    .is_some_and(|local| local.revision == base.local_revision);
                if local_unchanged {
                    let _ = self
                        .device
                        .core_mut()
                        .delete_vault_file(path, Some(base.local_revision.as_str()))?;
                    self.device.baseline_mut().remove(path);
                    self.summary.deleted_local.push(path.to_owned());
                } else {
                    self.summary.record_handoff(Step18HandoffContract {
                        conflict: SyncConflictKind::FileEditDeleteConflict {
                            deleted_locally: false,
                            relative_path: path.to_owned(),
                        },
                        owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                        spec_reference: "vault-sync-open-boundary",
                        summary: "Remote file deletion colliding with local file edits must withhold deletion until resolved.".to_owned(),
                    });
                }
            }
            (false, Some(_), None) => {
                self.pull_remote_path(path, true)?;
            }
            (false, Some(meta), Some(base)) => {
                if meta.etag == base.remote_etag {
                    self.device
                        .remote_client()
                        .delete_object(path, &base.remote_etag)?;
                    self.device.baseline_mut().remove(path);
                    self.summary.deleted_remote.push(path.to_owned());
                } else {
                    self.summary.record_handoff(Step18HandoffContract {
                        conflict: SyncConflictKind::FileEditDeleteConflict {
                            deleted_locally: true,
                            relative_path: path.to_owned(),
                        },
                        owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                        spec_reference: "vault-sync-open-boundary",
                        summary: "Local file deletion colliding with remote modifications must not delete newer remote edits.".to_owned(),
                    });
                }
            }
            (true, Some(meta), base) => {
                self.sync_both_present_path(path, &meta, base.as_ref())?;
            }
            (false, None, Some(_)) => {
                self.device.baseline_mut().remove(path);
            }
            (false, None, None) => {}
        }
        Ok(())
    }

    /// Reconciles a path present on both local disk and remote storage.
    fn sync_both_present_path(
        &mut self,
        path: &str,
        remote_meta: &RemoteObjectMeta,
        baseline: Option<&SyncBaselineEntry>,
    ) -> Result<(), SimulatorError> {
        let Some(local_revision) = self
            .local_files
            .get(path)
            .map(|local| local.revision.clone())
        else {
            return Ok(());
        };
        let local_changed = baseline.is_none_or(|base| base.local_revision != local_revision);
        let remote_changed = baseline.is_none_or(|base| base.remote_etag != remote_meta.etag);

        if !local_changed && !remote_changed {
            self.summary.unchanged.push(path.to_owned());
            return Ok(());
        }

        if local_changed && !remote_changed {
            if let Some(base) = baseline {
                let Some(local) = self.local_files.get(path) else {
                    return Ok(());
                };
                let new_etag = self.device.remote_client().put_object(
                    path,
                    &local.bytes,
                    PutCondition::IfMatch(base.remote_etag.clone()),
                )?;
                let now_utc = self.device.clock().now_utc();
                self.device.baseline_mut().insert(SyncBaselineEntry {
                    content_bytes: local.bytes.clone(),
                    entity_id: local.entity_id.clone(),
                    local_revision: local.revision.clone(),
                    relative_path: path.to_owned(),
                    remote_etag: new_etag,
                    synced_at: now_utc,
                });
                self.summary.pushed.push(path.to_owned());
                return Ok(());
            }
        }

        if !local_changed && remote_changed {
            return self.pull_remote_path(path, false);
        }

        let Some(downloaded) = self.fetch_remote_cached(path)? else {
            return Ok(());
        };
        let remote_bytes = downloaded.object.bytes.clone();
        let remote_etag = downloaded.object.meta.etag.clone();
        let remote_parsed = downloaded.parsed_nom.clone();

        let Some(local) = self.local_files.get(path) else {
            return Ok(());
        };
        if local.bytes == remote_bytes {
            let entity_id = local.entity_id.clone();
            let revision = local.revision.clone();
            let now_utc = self.device.clock().now_utc();
            self.device.baseline_mut().insert(SyncBaselineEntry {
                content_bytes: remote_bytes,
                entity_id,
                local_revision: revision,
                relative_path: path.to_owned(),
                remote_etag,
                synced_at: now_utc,
            });
            self.summary.unchanged.push(path.to_owned());
            return Ok(());
        }

        if !has_nom_extension(path) {
            self.summary.record_handoff(Step18HandoffContract {
                conflict: SyncConflictKind::ConcurrentEntityMetadataEdit {
                    entity_id: String::new(),
                    relative_path: path.to_owned(),
                },
                owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                spec_reference: "STRAT-PLUGIN-017",
                summary: "Divergent non-.nom vault file must be delegated to SyncRuleSpec / SyncHandler in Step 18.".to_owned(),
            });
            return Ok(());
        }

        let remote_nom = match remote_parsed {
            Ok(Some(file)) => file,
            Ok(None) => return Ok(()),
            Err(parse_error) => {
                self.summary.record_handoff(Step18HandoffContract {
                    conflict: SyncConflictKind::CorruptRemoteFile {
                        detail: parse_error,
                        relative_path: path.to_owned(),
                    },
                    owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                    spec_reference: "NOM-SYNC-010 / NOM-BASE",
                    summary: "Corrupt or truncated remote .nom payload must never overwrite local intact data.".to_owned(),
                });
                return Ok(());
            }
        };

        let Some(local_nom) = local.parsed_nom.as_ref() else {
            return Ok(());
        };
        let baseline_nom = baseline.and_then(|base| {
            std::str::from_utf8(&base.content_bytes)
                .ok()
                .and_then(|source| parse_nom_base_str(source).ok())
        });
        let retention_days = self.device.tombstone_retention_days();
        let handoffs = classify_nom_divergence(
            baseline_nom.as_ref(),
            local_nom,
            &remote_nom,
            path,
            self.device.clock().now_utc(),
            retention_days,
        );
        for handoff in handoffs {
            self.summary.record_handoff(handoff);
        }
        Ok(())
    }
}

/// Executes one full CAS-protected sync cycle for `device` against `remote`.
pub(crate) fn execute_device_sync_cycle(
    device: &mut SimulatedDevice,
    remote: &SimulatedRemote,
) -> Result<SyncCycleSummary, SimulatorError> {
    let remote_list = device.remote_client().list_objects()?;
    let observed_write_sequence = remote.write_sequence()?;
    let rollback_by_watermark =
        observed_write_sequence < device.baseline().max_observed_remote_write_sequence();

    let remote_metas: BTreeMap<String, RemoteObjectMeta> = remote_list
        .into_iter()
        .map(|meta| (meta.path.clone(), meta))
        .collect();
    let local_files = scan_local_tracked_files(device)?;
    let local_entity_paths = index_local_entity_paths(&local_files);

    let mut context = SyncCycleContext {
        device,
        handled_paths: BTreeSet::new(),
        local_entity_paths,
        local_files,
        remote_cache: BTreeMap::new(),
        remote_metas,
        rollback_by_watermark,
        summary: SyncCycleSummary::default(),
    };

    context.reconcile_entity_moves()?;

    let candidate_paths: Vec<String> = context
        .local_files
        .keys()
        .chain(context.remote_metas.keys())
        .chain(context.device.baseline().entries().keys())
        .filter(|path| !context.handled_paths.contains(path.as_str()))
        .cloned()
        .collect::<BTreeSet<String>>()
        .into_iter()
        .collect();

    for path in candidate_paths {
        context.sync_single_path(&path)?;
    }

    if !context.rollback_by_watermark {
        let updated_sequence = remote.write_sequence()?;
        context
            .device
            .baseline_mut()
            .record_remote_write_sequence(updated_sequence);
    }

    Ok(context.summary)
}

/// Verifies all local `.nom`, duplicate-ID, and `SQLite` index consistency invariants on `device`.
pub(crate) fn inspect_device_integrity(
    device: &SimulatedDevice,
) -> Result<VaultIntegrityReport, Vec<IntegrityViolation>> {
    let mut violations = Vec::new();
    match device.core().get_index_health() {
        Ok(health) => {
            if health.status != IndexHealthStatus::Current
                || !health.dirty_paths.is_empty()
                || !health.dirty_prefixes.is_empty()
                || health.recovery_required
                || health.last_error.is_some()
            {
                violations.push(IntegrityViolation::IndexNotCurrent {
                    detail: format!(
                        "status={}, dirty_paths={}, dirty_prefixes={}, recovery_required={}, last_error={:?}",
                        health.status,
                        health.dirty_paths.len(),
                        health.dirty_prefixes.len(),
                        health.recovery_required,
                        health.last_error
                    ),
                });
            }
        }
        Err(error) => {
            violations.push(IntegrityViolation::InspectionFailed {
                detail: error.to_string(),
            });
            return Err(violations);
        }
    }

    let listed_files = match device.core().list_vault_files() {
        Ok(files) => files,
        Err(error) => {
            violations.push(IntegrityViolation::InspectionFailed {
                detail: error.to_string(),
            });
            return Err(violations);
        }
    };

    let mut entity_paths: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut valid_nom_count: usize = 0;

    for entry in &listed_files {
        if !has_nom_extension(&entry.relative_path) {
            continue;
        }
        let bytes = match device.read_vault_file_bytes(&entry.relative_path) {
            Ok(raw) => raw,
            Err(error) => {
                violations.push(IntegrityViolation::InvalidNomFile {
                    detail: error.to_string(),
                    relative_path: entry.relative_path.clone(),
                });
                continue;
            }
        };
        let Ok(source) = std::str::from_utf8(&bytes) else {
            violations.push(IntegrityViolation::InvalidNomFile {
                detail: "file is not valid UTF-8".to_owned(),
                relative_path: entry.relative_path.clone(),
            });
            continue;
        };
        let parsed = match parse_nom_base_str(source) {
            Ok(node) => node,
            Err(error) => {
                violations.push(IntegrityViolation::InvalidNomFile {
                    detail: error.to_string(),
                    relative_path: entry.relative_path.clone(),
                });
                continue;
            }
        };
        valid_nom_count = valid_nom_count.saturating_add(1);
        let disk_revision = Revision::from_bytes(&bytes);
        entity_paths
            .entry(parsed.entity.id.clone())
            .or_default()
            .push(entry.relative_path.clone());

        match device.core().get_entity(&parsed.entity.id) {
            Ok(indexed) => {
                if indexed.relative_path != entry.relative_path {
                    violations.push(IntegrityViolation::IndexOutOfSync {
                        detail: format!(
                            "indexed path '{}' != disk path '{}'",
                            indexed.relative_path, entry.relative_path
                        ),
                        target: parsed.entity.id.clone(),
                    });
                }
                if indexed.revision != disk_revision.as_str() {
                    violations.push(IntegrityViolation::IndexOutOfSync {
                        detail: format!(
                            "indexed revision '{}' != disk revision '{}'",
                            indexed.revision,
                            disk_revision.as_str()
                        ),
                        target: parsed.entity.id.clone(),
                    });
                }
            }
            Err(error) => {
                violations.push(IntegrityViolation::IndexOutOfSync {
                    detail: error.to_string(),
                    target: parsed.entity.id.clone(),
                });
            }
        }
    }

    for (entity_id, mut paths) in entity_paths {
        if paths.len() > 1 {
            paths.sort();
            violations.push(IntegrityViolation::DuplicateEntityId { entity_id, paths });
        }
    }

    match device.core().list_entities(&EntityFilter::default()) {
        Ok(indexed_entities) => {
            if indexed_entities.len() != valid_nom_count {
                violations.push(IntegrityViolation::IndexOutOfSync {
                    detail: format!(
                        "SQLite lists {} entities while disk holds {valid_nom_count} valid .nom files",
                        indexed_entities.len()
                    ),
                    target: device.device_id().to_owned(),
                });
            }
        }
        Err(error) => {
            violations.push(IntegrityViolation::InspectionFailed {
                detail: error.to_string(),
            });
        }
    }

    if violations.is_empty() {
        Ok(VaultIntegrityReport {
            device_id: device.device_id().to_owned(),
            indexed_entity_count: valid_nom_count,
            tracked_file_count: listed_files.len(),
        })
    } else {
        Err(violations)
    }
}

/// Scans all non-hidden tracked files in `device`'s vault through `CoreApi`.
pub(crate) fn scan_local_tracked_files(
    device: &SimulatedDevice,
) -> Result<BTreeMap<String, LocalTrackedFile>, CoreError> {
    let listed = device.core().list_vault_files()?;
    let mut files = BTreeMap::new();
    for entry in listed {
        let bytes = device.read_vault_file_bytes(&entry.relative_path)?;
        let revision = Revision::from_bytes(&bytes);
        let parsed_nom = if has_nom_extension(&entry.relative_path) {
            std::str::from_utf8(&bytes)
                .ok()
                .and_then(|source| parse_nom_base_str(source).ok())
        } else {
            None
        };
        let entity_id = parsed_nom.as_ref().map(|file| file.entity.id.clone());
        files.insert(
            entry.relative_path,
            LocalTrackedFile {
                bytes,
                entity_id,
                parsed_nom,
                revision,
            },
        );
    }
    Ok(files)
}

/// Builds a map from `<entity_id>` to its normalized vault-relative path for all local valid `.nom` files.
fn index_local_entity_paths(
    local_files: &BTreeMap<String, LocalTrackedFile>,
) -> BTreeMap<String, String> {
    let mut indexed = BTreeMap::new();
    for (path, file) in local_files {
        if let Some(ref entity_id) = file.entity_id {
            indexed.insert(entity_id.clone(), path.clone());
        }
    }
    indexed
}

/// Parses `.nom` bytes strictly under `NOM Base 1.0.0`, returning `Ok(None)` for non-`.nom` files.
fn parse_optional_nom_bytes(path: &str, bytes: &[u8]) -> Result<Option<FileNode>, String> {
    if !has_nom_extension(path) {
        return Ok(None);
    }
    let source = std::str::from_utf8(bytes)
        .map_err(|error| format!("remote .nom payload is not valid UTF-8: {error}"))?;
    let parsed = parse_nom_base_str(source)
        .map_err(|error| format!("remote .nom payload failed NOM Base 1.0.0 parsing: {error}"))?;
    Ok(Some(parsed))
}
