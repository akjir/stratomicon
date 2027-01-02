// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Format-agnostic synchronization orchestration engine ([`SyncEngine`]).
//!
//! Coordinates remote discovery (`SyncRemote::list_objects`), three-layer rollback protection
//! (`sync_generation`, prior-`ETag` ring, monotonic `.nom` revision timestamps), path-independent
//! `.nom` entity move/rename reconciliation, byte-based [`crate::sync::handler::SyncHandler`]
//! dispatch (`.nom`, binary, custom extension, and external plugin `delegate_plugin` hooks),
//! bounded CAS publish retry loops (`If-Match` / `If-None-Match` up to [`MAX_PUBLISH_RETRIES`]),
//! durable local baseline and conflict persistence under `<vault_root>/.stratomicon/sync/`, and
//! exclusive local vault writes through `MutationCoordinator` (`MutationOrigin::Sync`) with OCC.

mod cache_and_io;
mod local_moves;
mod move_planner;
mod path_sync;
mod remote_moves;
mod rollback;
mod shared_settings;
mod types;

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::{format_duration_ms, LogLevel, PerfTraceSpan};
use crate::sync::conflict::ConflictKind;
use crate::sync::error::SyncError;
use crate::sync::remote::{
    is_allowed_shared_settings_remote_path, RemoteError, RemoteObjectMeta, SyncRemote,
};

use self::cache_and_io::{
    build_next_conflicts_map, emit_cycle_conflict_notifications, persist_partial_cycle_state,
    scan_local_vault_handles, PartialCyclePersistContext,
};
use self::rollback::record_rollback_detected_log;
use self::shared_settings::{sync_shared_vault_settings_phase0, Phase0Context, Phase0Outcome};
use self::types::{index_local_entity_paths, SyncCycleRunner};

pub use self::types::{
    SyncCoreAccess, SyncCycleSummary, SyncEngine, SyncEngineConfig, MAX_PUBLISH_RETRIES,
    SYNC_ENGINE_HANDLER_ID,
};

impl SyncEngine {
    /// Executes one full deterministic synchronization cycle against `remote` for the vault
    /// currently open in `core`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open, remote transport fails (offline, timeout,
    /// interrupted write, or exhausted CAS retries), or durable local store I/O fails.
    pub fn sync_once(
        &self,
        core: &mut CoreApi,
        remote: &dyn SyncRemote,
    ) -> Result<SyncCycleSummary, SyncError> {
        self.sync_once_with_access(core, remote)
    }

    /// Executes one full deterministic synchronization cycle against `remote` using short-lived
    /// [`SyncCoreAccess`] lock scopes so all remote network I/O, retry sleeps, and lazy local file
    /// reads execute completely off any outer `Mutex<CoreApi>`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open, the vault epoch changes mid-cycle, remote
    /// transport fails, or durable local store I/O fails (failing closed on corrupt `conflicts.json`).
    pub fn sync_once_with_access<A: SyncCoreAccess>(
        &self,
        core_access: &mut A,
        remote: &dyn SyncRemote,
    ) -> Result<SyncCycleSummary, SyncError> {
        // Phase 0 pre-load: clone lightweight SyncLocalStore path handle + filter gate under a
        // tiny lock, then load baseline.json and conflicts.json ONCE off-lock.
        let (sync_store, initial_retention_days, log_filter_gate) =
            core_access.with_core(|core| {
                let store = core.sync_store()?.clone();
                let retention = core.effective_tombstone_retention_days();
                let gate = core.log_filter_gate();
                Ok((store, retention, gate))
            })?;

        let total_trace = PerfTraceSpan::start(&log_filter_gate);
        let trace_enabled = total_trace.is_active();

        let mut baseline_state = sync_store.load_baseline_state()?;
        let initial_conflicts = sync_store.load_conflict_map()?;
        let shared_unresolved_rollback_paths: BTreeSet<String> = initial_conflicts
            .values()
            .filter(|report| {
                report.kind == ConflictKind::SyncGenerationRollback
                    && is_allowed_shared_settings_remote_path(&report.relative_path)
            })
            .map(|report| report.relative_path.clone())
            .collect();

        let observed_generation = remote.sync_generation()?;
        let effective_generation =
            observed_generation.unwrap_or(baseline_state.last_sync_generation);
        let generation_rollback_detected = observed_generation
            .is_some_and(|generation| generation < baseline_state.last_sync_generation);
        if generation_rollback_detected {
            record_rollback_detected_log(
                core_access,
                "sync_generation",
                None,
                None,
                Some(baseline_state.last_sync_generation),
                observed_generation,
            )?;
        }

        // Phase 0: Reconcile synced `.stratomicon/settings.nom` and
        // `.stratomicon/settings/plugins/<plugin_id>.nom` BEFORE Phase 1 vault sync so freshly
        // synced `core.excluded_paths` and `sync.tombstone_retention_days` take effect immediately.
        let phase0_span = PerfTraceSpan::start_if(trace_enabled);
        let mut phase0 = Phase0Outcome::default();
        let phase0_result = {
            let mut phase0_ctx = Phase0Context {
                baseline_state: &mut baseline_state,
                core_access,
                effective_generation,
                engine: self,
                remote,
                retention_days: initial_retention_days,
                sync_store: &sync_store,
                unresolved_rollback_paths: &shared_unresolved_rollback_paths,
                vault_rollback_detected: generation_rollback_detected,
            };
            sync_shared_vault_settings_phase0(&mut phase0_ctx, &mut phase0)
        };
        let phase0_us = phase0_span.elapsed_us().unwrap_or(0);

        let mut initial_summary = SyncCycleSummary::default();
        initial_summary.pushed.extend(phase0.pushed);
        initial_summary.pulled.extend(phase0.pulled);
        initial_summary.merged.extend(phase0.merged);
        initial_summary.deleted_remote.extend(phase0.deleted_remote);
        initial_summary.unchanged.extend(phase0.unchanged);
        initial_summary
            .deferred_local_occ
            .extend(phase0.deferred_occ);
        initial_summary.conflicts.extend(phase0.conflicts);
        let initial_cleanly_synced = phase0.cleanly_synced;
        let mut handled_paths = phase0.handled_paths;

        if let Err(phase0_error) = phase0_result {
            persist_partial_cycle_state(
                core_access,
                &phase0_error,
                &PartialCyclePersistContext {
                    baseline_dirty: phase0.baseline_dirty,
                    baseline_state: &baseline_state,
                    cleanly_synced: &initial_cleanly_synced,
                    initial_conflicts: &initial_conflicts,
                    summary: &initial_summary,
                    sync_store: &sync_store,
                },
            );
            return Err(phase0_error);
        }

        // Prevent overflowed shared-settings baseline entries beyond Phase 0's per-cycle cap from
        // ever leaking into Phase 1 move planning or deletion sweeps.
        for path in baseline_state.entries.keys() {
            if is_allowed_shared_settings_remote_path(path) {
                handled_paths.insert(path.clone());
            }
        }

        // Phase 1 snapshot: re-read exclusions, retention days, and visible vault files AFTER Phase 0.
        let (exclusions, local_handles, retention_days) = match core_access.with_core(|core| {
            let exclusions = core.vault_exclusions_arc();
            let listed = core.list_vault_files()?;
            let mut handles = Vec::with_capacity(listed.len());
            for entry in listed {
                if self.is_path_ignored_by_core(core, &entry.relative_path) {
                    continue;
                }
                match core.resolve_vault_file_handle(&entry.relative_path) {
                    Ok(handle) => handles.push(handle),
                    Err(CoreError::FileNotFound | CoreError::PathExcluded) => {}
                    Err(error) => return Err(SyncError::Core(error)),
                }
            }
            let retention = core.effective_tombstone_retention_days();
            Ok((exclusions, handles, retention))
        }) {
            Ok(snapshot) => snapshot,
            Err(phase1_error) => {
                persist_partial_cycle_state(
                    core_access,
                    &phase1_error,
                    &PartialCyclePersistContext {
                        baseline_dirty: phase0.baseline_dirty,
                        baseline_state: &baseline_state,
                        cleanly_synced: &initial_cleanly_synced,
                        initial_conflicts: &initial_conflicts,
                        summary: &initial_summary,
                        sync_store: &sync_store,
                    },
                );
                return Err(phase1_error);
            }
        };
        let unresolved_rollback_paths: BTreeSet<String> = initial_conflicts
            .values()
            .filter(|report| {
                report.kind == ConflictKind::SyncGenerationRollback
                    && !is_allowed_shared_settings_remote_path(&report.relative_path)
                    && !report.matches_exclusions(&exclusions)
            })
            .map(|report| report.relative_path.clone())
            .collect();

        // Off-lock remote listing: treat missing non-root base_path as empty ONLY when the local
        // baseline has no tracked Phase 1 vault files (initial sync on a fresh subfolder).
        let remote_list_span = PerfTraceSpan::start_if(trace_enabled);
        let has_tracked_content_baseline = baseline_state
            .entries
            .keys()
            .any(|key| !is_allowed_shared_settings_remote_path(key));
        let remote_list = match remote.list_objects() {
            Ok(list) => list,
            Err(RemoteError::NotFound { path }) if path != "/" && !has_tracked_content_baseline => {
                Vec::new()
            }
            Err(error) => {
                let sync_error = SyncError::Remote(error);
                persist_partial_cycle_state(
                    core_access,
                    &sync_error,
                    &PartialCyclePersistContext {
                        baseline_dirty: phase0.baseline_dirty,
                        baseline_state: &baseline_state,
                        cleanly_synced: &initial_cleanly_synced,
                        initial_conflicts: &initial_conflicts,
                        summary: &initial_summary,
                        sync_store: &sync_store,
                    },
                );
                return Err(sync_error);
            }
        };
        let remote_list_us = remote_list_span.elapsed_us().unwrap_or(0);

        let remote_metas: BTreeMap<String, RemoteObjectMeta> = remote_list
            .into_iter()
            .filter(|meta| {
                !is_allowed_shared_settings_remote_path(&meta.path)
                    && !exclusions.is_file_excluded(&meta.path)
            })
            .map(|meta| (meta.path.clone(), meta))
            .collect();

        let local_scan_span = PerfTraceSpan::start_if(trace_enabled);
        let local_files = match scan_local_vault_handles(local_handles) {
            Ok(files) => files,
            Err(scan_error) => {
                persist_partial_cycle_state(
                    core_access,
                    &scan_error,
                    &PartialCyclePersistContext {
                        baseline_dirty: phase0.baseline_dirty,
                        baseline_state: &baseline_state,
                        cleanly_synced: &initial_cleanly_synced,
                        initial_conflicts: &initial_conflicts,
                        summary: &initial_summary,
                        sync_store: &sync_store,
                    },
                );
                return Err(scan_error);
            }
        };
        let local_scan_us = local_scan_span.elapsed_us().unwrap_or(0);
        let local_entity_index = index_local_entity_paths(&local_files);

        // Layer A (vault-wide sync_generation) + Layer B (per-file prior ETag ring) rollback check.
        let mut rollback_detected = generation_rollback_detected || phase0.rollback_detected;
        if !rollback_detected {
            let mut prior_etag_trigger: Option<(String, Option<String>)> = None;
            for (path, entry) in &baseline_state.entries {
                if is_allowed_shared_settings_remote_path(path) {
                    continue;
                }
                let remote_path = entry.effective_remote_path(path);
                if exclusions.is_file_excluded(path) || exclusions.is_file_excluded(remote_path) {
                    continue;
                }
                if let Some(meta) = remote_metas.get(remote_path) {
                    if entry.has_prior_etag(&meta.etag) {
                        rollback_detected = true;
                        prior_etag_trigger =
                            Some((remote_path.to_owned(), entry.entity_id.clone()));
                        break;
                    }
                }
            }
            if let Some((trigger_path, trigger_entity_id)) = prior_etag_trigger {
                if let Err(log_error) = record_rollback_detected_log(
                    core_access,
                    "prior_etag",
                    Some(&trigger_path),
                    trigger_entity_id.as_deref(),
                    None,
                    None,
                ) {
                    persist_partial_cycle_state(
                        core_access,
                        &log_error,
                        &PartialCyclePersistContext {
                            baseline_dirty: phase0.baseline_dirty,
                            baseline_state: &baseline_state,
                            cleanly_synced: &initial_cleanly_synced,
                            initial_conflicts: &initial_conflicts,
                            summary: &initial_summary,
                            sync_store: &sync_store,
                        },
                    );
                    return Err(log_error);
                }
            }
        }
        let vault_rollback_detected = rollback_detected;
        let baseline_entity_ids = rollback_detected.then(|| {
            baseline_state
                .entries
                .values()
                .filter_map(|entry| entry.entity_id.clone())
                .collect()
        });

        let mut cycle = SyncCycleRunner {
            baseline_dirty: phase0.baseline_dirty,
            baseline_entity_ids,
            baseline_state: &mut baseline_state,
            bytes_downloaded: phase0.bytes_downloaded,
            bytes_uploaded: phase0.bytes_uploaded,
            cleanly_synced_paths: initial_cleanly_synced,
            conflict_limit_warned: phase0.conflict_limit_warned,
            core_access,
            duplicate_local_entity_ids: local_entity_index.duplicate_ids,
            effective_generation,
            engine: self,
            exclusions,
            handled_paths,
            local_entity_paths: local_entity_index.unique_paths,
            local_files,
            remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas,
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days,
            rollback_detected,
            summary: initial_summary,
            sync_store: sync_store.clone(),
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths,
            vault_rollback_detected,
        };

        let cycle_outcome = cycle.run_cycle_steps_timed(trace_enabled);
        let SyncCycleRunner {
            baseline_dirty,
            bytes_downloaded,
            bytes_uploaded,
            cleanly_synced_paths: cleanly_synced,
            rollback_detected: finished_rollback,
            summary,
            ..
        } = cycle;

        let (moves_us, paths_us) = match cycle_outcome {
            Ok(timings) => timings,
            Err(cycle_error) => {
                persist_partial_cycle_state(
                    core_access,
                    &cycle_error,
                    &PartialCyclePersistContext {
                        baseline_dirty,
                        baseline_state: &baseline_state,
                        cleanly_synced: &cleanly_synced,
                        initial_conflicts: &initial_conflicts,
                        summary: &summary,
                        sync_store: &sync_store,
                    },
                );
                return Err(cycle_error);
            }
        };

        let post_generation = if finished_rollback {
            None
        } else {
            match remote.sync_generation() {
                Ok(generation) => generation,
                Err(remote_error) => {
                    let sync_error = SyncError::Remote(remote_error);
                    persist_partial_cycle_state(
                        core_access,
                        &sync_error,
                        &PartialCyclePersistContext {
                            baseline_dirty,
                            baseline_state: &baseline_state,
                            cleanly_synced: &cleanly_synced,
                            initial_conflicts: &initial_conflicts,
                            summary: &summary,
                            sync_store: &sync_store,
                        },
                    );
                    return Err(sync_error);
                }
            }
        };

        let persist_span = PerfTraceSpan::start_if(trace_enabled);
        let (next_conflicts, conflicts_changed) =
            build_next_conflicts_map(&initial_conflicts, &cleanly_synced, &summary);
        core_access.with_core(|core| {
            let now_utc = core.now_utc();
            baseline_state.last_synced_at = Some(now_utc);
            if let Some(generation) = post_generation {
                baseline_state.record_sync_generation(generation);
            }
            if conflicts_changed {
                sync_store.save_conflict_map_without_gc(&next_conflicts)?;
            }
            sync_store.save_baseline_state_without_gc(&baseline_state)?;
            if baseline_dirty || conflicts_changed {
                sync_store.gc_unreferenced_blobs(&baseline_state, &next_conflicts)?;
            }
            let persist_us = persist_span.elapsed_us().unwrap_or(0);
            emit_cycle_conflict_notifications(core, &next_conflicts, conflicts_changed, &summary);
            for deferred_path in summary.deferred_local_occ.iter().take(16) {
                core.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.local_occ_deferred",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), deferred_path.clone());
                    },
                );
            }
            total_trace.finish_with(|duration_us, duration_ms| {
                core.record_sync_log_lazy(LogLevel::Trace, "sync.cycle.phases", None, |fields| {
                    fields.insert("duration_ms".to_owned(), duration_ms);
                    fields.insert("duration_us".to_owned(), duration_us.to_string());
                    fields.insert("phase0_ms".to_owned(), format_duration_ms(phase0_us));
                    fields.insert(
                        "remote_list_ms".to_owned(),
                        format_duration_ms(remote_list_us),
                    );
                    fields.insert(
                        "local_scan_ms".to_owned(),
                        format_duration_ms(local_scan_us),
                    );
                    fields.insert("moves_ms".to_owned(), format_duration_ms(moves_us));
                    fields.insert("paths_ms".to_owned(), format_duration_ms(paths_us));
                    fields.insert("persist_ms".to_owned(), format_duration_ms(persist_us));
                    fields.insert("bytes_uploaded".to_owned(), bytes_uploaded.to_string());
                    fields.insert("bytes_downloaded".to_owned(), bytes_downloaded.to_string());
                });
            });
            Ok(())
        })?;

        Ok(summary)
    }
}

impl<A: SyncCoreAccess> SyncCycleRunner<'_, A> {
    /// Executes Layer C rollback pre-scan, duplicate local ID screening, entity-move reconciliation,
    /// and per-path sync across all candidate paths, releasing each path's cached remote payload
    /// immediately after finishing.
    #[cfg(test)]
    fn run_cycle_steps(&mut self) -> Result<(), SyncError> {
        let _ = self.run_cycle_steps_timed(false)?;
        Ok(())
    }

    /// Timed internal implementation of [`Self::run_cycle_steps`], returning `(moves_us, paths_us)`
    /// when `trace_enabled` is `true` and `(0, 0)` otherwise.
    fn run_cycle_steps_timed(&mut self, trace_enabled: bool) -> Result<(u64, u64), SyncError> {
        let moves_span = PerfTraceSpan::start_if(trace_enabled);
        self.prescan_remote_nom_rollbacks()?;
        self.record_duplicate_local_entity_conflicts()?;
        self.reconcile_entity_moves()?;
        let moves_us = moves_span.elapsed_us().unwrap_or(0);

        let paths_span = PerfTraceSpan::start_if(trace_enabled);
        let candidate_paths: Vec<String> = if self.rollback_detected {
            let mut ordered: Vec<String> = self
                .baseline_state
                .entries
                .keys()
                .filter(|path| {
                    !is_allowed_shared_settings_remote_path(path)
                        && !self.handled_paths.contains(path.as_str())
                })
                .cloned()
                .collect();
            let extras: BTreeSet<String> = self
                .local_files
                .keys()
                .chain(self.remote_metas.keys())
                .filter(|path| {
                    !is_allowed_shared_settings_remote_path(path)
                        && !self.baseline_state.entries.contains_key(path.as_str())
                        && !self.handled_paths.contains(path.as_str())
                })
                .cloned()
                .collect();
            ordered.extend(extras);
            ordered
        } else {
            self.local_files
                .keys()
                .chain(self.remote_metas.keys())
                .chain(self.baseline_state.entries.keys())
                .filter(|path| {
                    !is_allowed_shared_settings_remote_path(path)
                        && !self.handled_paths.contains(path.as_str())
                })
                .cloned()
                .collect::<BTreeSet<String>>()
                .into_iter()
                .collect()
        };

        for path in candidate_paths {
            if self.handled_paths.contains(path.as_str()) {
                continue;
            }
            if self.is_path_or_baseline_excluded(&path) || self.should_ignore_path(&path)? {
                continue;
            }
            let outcome = self.sync_single_path(&path);
            self.remove_remote_cache_entry(path.as_str());
            outcome?;
        }
        let paths_us = paths_span.elapsed_us().unwrap_or(0);
        Ok((moves_us, paths_us))
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_library::{sha256_hex, NomUtcTimestamp, PathExclusionSet};

    use crate::clock::{SimulatedClock, SyncClock};
    use crate::revision::Revision;
    use crate::runtime::RuntimeMode;
    use crate::settings::{SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions};
    use crate::sync::handler::ExtraLocalFileWrite;
    use crate::sync::remote::{PutCondition, RemoteEtag};
    use crate::sync::simulated_remote::SimulatedRemote;
    use crate::sync::store::{
        extract_nom_baseline_metadata, PersistentBaselineEntry, PersistentBaselineState,
    };

    use super::rollback::is_nom_timestamp_rollback_with_baseline_bytes;
    use super::types::{
        is_case_only_same_file_move_alias, LocalTrackedMeta, MAX_REMOTE_CACHE_BYTES,
    };
    use super::*;

    static ENGINE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid utc")
    }

    fn sample_baseline_entry(
        entity_id: &str,
        entity_modified: NomUtcTimestamp,
        max_block_modified: NomUtcTimestamp,
    ) -> PersistentBaselineEntry {
        PersistentBaselineEntry {
            byte_size: 100,
            entity_id: Some(entity_id.to_owned()),
            entity_modified: Some(entity_modified),
            max_block_modified: Some(max_block_modified),
            previous_remote_etags: Vec::new(),
            relative_path: "doc.nom".to_owned(),
            remote_etag: RemoteEtag::new("\"e1\"").expect("etag"),
            resolved_remote_path: None,
            source_digest: Revision::from_bytes(b"base"),
            sync_generation: 1,
            synced_at: entity_modified,
        }
    }

    #[test]
    fn nom_timestamp_rollback_ignores_pruned_tombstones_but_catches_entity_and_live_block_regression(
    ) {
        let base_nom = "\
NOM 1.0.0

document 1234567890 2026-01-02T00:00:00Z {
    doc_spec 0.1.0

    text b1 2026-01-01T00:00:00Z {
        body \"Keep\"
    }
}

deleted {
    block b2 2026-01-02T00:00:01Z
}
";
        let pruned_nom = "\
NOM 1.0.0

document 1234567890 2026-01-02T00:00:00Z {
    doc_spec 0.1.0

    text b1 2026-01-01T00:00:00Z {
        body \"Keep\"
    }
}
";
        let regressed_block_nom = "\
NOM 1.0.0

document 1234567890 2026-01-02T00:00:00Z {
    doc_spec 0.1.0

    text b1 2025-12-31T23:59:59Z {
        body \"Older b1\"
    }
}
";
        let regressed_entity_nom = "\
NOM 1.0.0

document 1234567890 2026-01-01T00:00:00Z {
    doc_spec 0.1.0

    text b1 2026-01-01T00:00:00Z {
        body \"Keep\"
    }
}
";
        // Even with a legacy baseline entry whose max_block_modified recorded tombstone deleted_at,
        // pruning the expired tombstone MUST NOT trigger rollback.
        let legacy_entry = sample_baseline_entry(
            "1234567890",
            utc("2026-01-02T00:00:00Z"),
            utc("2026-01-02T00:00:01Z"),
        );
        let pruned_ast = parse_nom_base_str(pruned_nom).expect("parse pruned");
        assert!(
            !is_nom_timestamp_rollback_with_baseline_bytes(
                &legacy_entry,
                Some(base_nom.as_bytes()),
                Some(&pruned_ast),
            ),
            "pruning expired tombstone must not trigger false rollback"
        );

        let regressed_block_ast =
            parse_nom_base_str(regressed_block_nom).expect("parse regressed block");
        assert!(
            is_nom_timestamp_rollback_with_baseline_bytes(
                &legacy_entry,
                Some(base_nom.as_bytes()),
                Some(&regressed_block_ast),
            ),
            "surviving live block timestamp regression must trigger rollback"
        );

        let regressed_entity_ast =
            parse_nom_base_str(regressed_entity_nom).expect("parse regressed entity");
        assert!(
            is_nom_timestamp_rollback_with_baseline_bytes(
                &legacy_entry,
                Some(base_nom.as_bytes()),
                Some(&regressed_entity_ast),
            ),
            "entity.modified regression must trigger rollback"
        );

        // Freshly extracted metadata excludes deleted tombstones too.
        let (_, _, extracted_max) = extract_nom_baseline_metadata("doc.nom", base_nom.as_bytes());
        assert_eq!(extracted_max, Some(utc("2026-01-02T00:00:00Z")));
    }

    #[test]
    fn both_side_folder_rename_keeps_remote_cache_bounded_during_reconcile_entity_moves() {
        let seq = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-cache-bound-{}-{seq}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault");
        fs::create_dir_all(&app_dir).expect("create app");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&app_dir.join("settings.json"))
            .expect("settings");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let remote = SimulatedRemote::with_default_clock();
        let file_count = 100usize;
        let mut baseline_state = PersistentBaselineState::default();
        let mut local_files = BTreeMap::new();
        let mut remote_metas = BTreeMap::new();

        fs::create_dir_all(vault_dir.join("b")).expect("create b/");
        for index in 0..file_count {
            let entity_id = format!("id{index:08}");
            let old_path = format!("a/file_{index:04}.nom");
            let new_path = format!("b/file_{index:04}.nom");
            let content = format!(
                "NOM 1.0.0\n\ndocument {entity_id} 2026-06-01T10:00:00Z {{\n    text blk1 2026-06-01T10:00:00Z {{\n        body \"Payload {index}\"\n    }}\n}}\n"
            );
            let abs_new = vault_dir.join(&new_path);
            fs::write(&abs_new, content.as_bytes()).expect("write local moved");
            let handle = core
                .resolve_vault_file_handle(&new_path)
                .expect("resolve handle");
            local_files.insert(
                new_path.clone(),
                LocalTrackedMeta {
                    entity_directive: Some("document".to_owned()),
                    entity_id: Some(entity_id.clone()),
                    handle,
                    revision: Revision::from_bytes(content.as_bytes()),
                },
            );
            let etag = remote
                .put_object(&new_path, content.as_bytes(), PutCondition::IfNoneMatch)
                .expect("put remote moved");
            remote_metas.insert(
                new_path.clone(),
                RemoteObjectMeta {
                    etag: etag.clone(),
                    modified_utc: None,
                    path: new_path,
                    size_bytes: u64::try_from(content.len()).unwrap_or(u64::MAX),
                },
            );
            baseline_state.entries.insert(
                old_path.clone(),
                PersistentBaselineEntry {
                    byte_size: u64::try_from(content.len()).unwrap_or(u64::MAX),
                    entity_id: Some(entity_id),
                    entity_modified: Some(utc("2026-06-01T10:00:00Z")),
                    max_block_modified: Some(utc("2026-06-01T10:00:00Z")),
                    previous_remote_etags: Vec::new(),
                    relative_path: old_path,
                    remote_etag: RemoteEtag::new(format!("\"old-{index}\"")).expect("old etag"),
                    resolved_remote_path: None,
                    source_digest: Revision::from_bytes(content.as_bytes()),
                    sync_generation: 1,
                    synced_at: utc("2026-06-01T10:00:00Z"),
                },
            );
        }

        let engine = SyncEngine::new();
        let sync_store = core.sync_store().expect("sync store").clone();
        let local_entity_index = index_local_entity_paths(&local_files);
        let mut runner = SyncCycleRunner {
            baseline_dirty: false,
            baseline_entity_ids: None,
            baseline_state: &mut baseline_state,
            bytes_downloaded: 0,
            bytes_uploaded: 0,
            cleanly_synced_paths: BTreeSet::new(),
            conflict_limit_warned: false,
            core_access: &mut core,
            duplicate_local_entity_ids: local_entity_index.duplicate_ids,
            effective_generation: 1,
            engine: &engine,
            exclusions: Arc::new(PathExclusionSet::empty()),
            handled_paths: BTreeSet::new(),
            local_entity_paths: local_entity_index.unique_paths,
            local_files,
            remote: &remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas,
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days: 30,
            rollback_detected: false,
            summary: SyncCycleSummary::default(),
            sync_store,
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths: BTreeSet::new(),
            vault_rollback_detected: false,
        };

        runner
            .reconcile_entity_moves()
            .expect("reconcile_entity_moves");
        assert_eq!(
            runner.remote_cache.len(),
            0,
            "both-side folder rename must evict payloads instead of pinning {file_count} files in remote_cache"
        );
        assert_eq!(runner.remote_cache_bytes, 0);
        assert_eq!(runner.baseline_state.entries.len(), file_count);
        assert!(runner
            .baseline_state
            .entries
            .keys()
            .all(|path| path.starts_with("b/")));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn extra_conflict_copy_helpers_reject_primary_path_and_fail_when_unpersistable() {
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-extra-guard-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let clock = SimulatedClock::new(utc("2026-06-01T10:00:00Z"));
        let mut core = CoreApi::with_clock(RuntimeMode::LocalVault, Arc::new(clock.clone()));
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");
        let remote = SimulatedRemote::new(Arc::new(clock));
        let engine = SyncEngine::new();
        let mut baseline_state = PersistentBaselineState::default();

        let secondary_bytes = b"%PDF-1.5 secondary".to_vec();
        let digest = sha256_hex(&secondary_bytes);
        let short_hash = &digest[..8];
        let deep_parent = format!("{}/0123456789", vec!["abcdefghij"; 90].join("/"));
        let deep_path = format!("{deep_parent}/a.conflict-{short_hash}.pdf");
        assert_eq!(deep_path.len(), 1024);

        let extra = ExtraLocalFileWrite {
            bytes: secondary_bytes,
            relative_path: deep_path.clone(),
        };

        // Remote holds different bytes at deep_path so IfNoneMatch collides on attempt 1 and -2 does not fit.
        let _ = remote
            .put_object(&deep_path, b"remote-other", PutCondition::IfNoneMatch)
            .expect("seed remote");

        let sync_store = core.sync_store().expect("sync store").clone();
        let mut runner = SyncCycleRunner {
            baseline_dirty: false,
            baseline_entity_ids: None,
            baseline_state: &mut baseline_state,
            bytes_downloaded: 0,
            bytes_uploaded: 0,
            cleanly_synced_paths: BTreeSet::new(),
            conflict_limit_warned: false,
            core_access: &mut core,
            duplicate_local_entity_ids: BTreeMap::new(),
            effective_generation: 1,
            engine: &engine,
            exclusions: Arc::new(PathExclusionSet::empty()),
            handled_paths: BTreeSet::new(),
            local_entity_paths: BTreeMap::new(),
            local_files: BTreeMap::new(),
            remote: &remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas: BTreeMap::new(),
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days: 30,
            rollback_detected: false,
            summary: SyncCycleSummary::default(),
            sync_store,
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths: BTreeSet::new(),
            vault_rollback_detected: false,
        };

        let resolved = runner
            .resolve_collision_free_extra_path(&deep_path, &extra)
            .expect("resolve extra path");
        assert_eq!(
            resolved, None,
            "resolve_collision_free_extra_path must reject candidate equal to primary_path"
        );

        let persist_result = runner.persist_and_publish_extra_file(&deep_path, &extra, &deep_path);
        assert!(
            persist_result.is_err(),
            "persist_and_publish_extra_file must return Err when no conflict copy can be persisted"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rollback_across_many_files_does_not_pin_unbounded_payloads_in_memory() {
        let seq = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-rollback-mem-{}-{seq}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault");
        fs::create_dir_all(&app_dir).expect("create app");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&app_dir.join("settings.json"))
            .expect("settings");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let remote = SimulatedRemote::with_default_clock();
        let file_count = 20usize;
        let payload_len = 256 * 1024;
        let mut baseline_state = PersistentBaselineState {
            entries: BTreeMap::new(),
            last_sync_generation: 5,
            last_synced_at: Some(utc("2026-06-01T10:00:00Z")),
        };
        let mut local_files = BTreeMap::new();
        let mut remote_metas = BTreeMap::new();

        for index in 0..file_count {
            let path = format!("media_{index:03}.bin");
            let base_bytes = vec![u8::try_from(index % 251).unwrap_or(0); payload_len];
            let local_bytes = vec![u8::try_from((index + 1) % 251).unwrap_or(1); payload_len];
            let remote_bytes = vec![u8::try_from((index + 2) % 251).unwrap_or(2); payload_len];

            let base_digest = core
                .sync_store()
                .expect("sync store")
                .write_baseline_blob(&base_bytes)
                .expect("write baseline blob");
            fs::write(vault_dir.join(&path), &local_bytes).expect("write local media");
            let handle = core
                .resolve_vault_file_handle(&path)
                .expect("resolve handle");
            local_files.insert(
                path.clone(),
                LocalTrackedMeta {
                    entity_directive: None,
                    entity_id: None,
                    handle,
                    revision: Revision::from_bytes(&local_bytes),
                },
            );
            let remote_etag = remote
                .put_object(&path, &remote_bytes, PutCondition::IfNoneMatch)
                .expect("put remote media");
            remote_metas.insert(
                path.clone(),
                RemoteObjectMeta {
                    etag: remote_etag,
                    modified_utc: None,
                    path: path.clone(),
                    size_bytes: u64::try_from(remote_bytes.len()).unwrap_or(u64::MAX),
                },
            );
            baseline_state.entries.insert(
                path.clone(),
                PersistentBaselineEntry {
                    byte_size: u64::try_from(base_bytes.len()).unwrap_or(u64::MAX),
                    entity_id: None,
                    entity_modified: None,
                    max_block_modified: None,
                    previous_remote_etags: Vec::new(),
                    relative_path: path,
                    remote_etag: RemoteEtag::new(format!("\"synced-{index}\"")).expect("etag"),
                    resolved_remote_path: None,
                    source_digest: base_digest,
                    sync_generation: 5,
                    synced_at: utc("2026-06-01T10:00:00Z"),
                },
            );
        }

        let engine = SyncEngine::new();
        let sync_store = core.sync_store().expect("sync store").clone();
        let mut runner = SyncCycleRunner {
            baseline_dirty: false,
            baseline_entity_ids: None,
            baseline_state: &mut baseline_state,
            bytes_downloaded: 0,
            bytes_uploaded: 0,
            cleanly_synced_paths: BTreeSet::new(),
            conflict_limit_warned: false,
            core_access: &mut core,
            duplicate_local_entity_ids: BTreeMap::new(),
            effective_generation: 1,
            engine: &engine,
            exclusions: Arc::new(PathExclusionSet::empty()),
            handled_paths: BTreeSet::new(),
            local_entity_paths: BTreeMap::new(),
            local_files,
            remote: &remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas,
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days: 30,
            rollback_detected: true,
            summary: SyncCycleSummary::default(),
            sync_store,
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths: BTreeSet::new(),
            vault_rollback_detected: true,
        };

        runner
            .run_cycle_steps()
            .expect("run rollback cycle across 32 files");
        assert_eq!(runner.summary.conflicts.len(), file_count);
        assert!(
            runner.remote_cache_bytes <= MAX_REMOTE_CACHE_BYTES,
            "remote_cache_bytes {} must remain bounded at <= {MAX_REMOTE_CACHE_BYTES}",
            runner.remote_cache_bytes
        );

        // Every conflict's base/local/remote blobs must already be streamed directly to
        // content-addressed storage on disk rather than pinned in SyncCycleRunner RAM.
        let summary_reports = runner.summary.conflicts.clone();
        drop(runner);
        let store = core.sync_store().expect("sync store");
        for report in &summary_reports {
            for revision in [
                report.base_revision.as_deref(),
                report.local_revision.as_deref(),
                report.remote_revision.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                let stored = store
                    .read_blob_by_revision(revision)
                    .expect("read streamed blob");
                assert!(
                    stored
                        .as_ref()
                        .is_some_and(|bytes| bytes.len() == payload_len),
                    "conflict blob {revision} must already be streamed to disk during run_cycle_steps"
                );
            }
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn is_case_only_same_file_move_alias_allows_same_physical_file_and_rejects_distinct_files() {
        let sequence = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-case-alias-{}-{sequence}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let notes_dir = root.join("notes");
        let other_dir = root.join("other");
        fs::create_dir_all(&notes_dir).expect("create notes dir");
        fs::create_dir_all(&other_dir).expect("create other dir");

        let plan_file = notes_dir.join("plan.nom");
        let distinct_file = notes_dir.join("different.nom");
        let unicode_file = notes_dir.join("café.nom");
        let other_parent_file = other_dir.join("Plan.nom");
        fs::write(&plan_file, b"plan").expect("write plan.nom");
        fs::write(&distinct_file, b"distinct").expect("write different.nom");
        fs::write(&unicode_file, b"cafe").expect("write cafe.nom");
        fs::write(&other_parent_file, b"other").expect("write other/Plan.nom");

        let canonical_plan = fs::canonicalize(&plan_file).expect("canonical plan");
        let canonical_distinct = fs::canonicalize(&distinct_file).expect("canonical distinct");
        let canonical_unicode = fs::canonicalize(&unicode_file).expect("canonical unicode");

        // Same physical canonical path (NTFS / Android FUSE case-insensitive resolution) is allowed.
        assert!(
            is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "notes/Plan.nom",
                &canonical_plan,
                &canonical_plan,
            ),
            "ASCII case-only rename of the same physical file must be recognized as self-alias"
        );
        assert!(
            is_case_only_same_file_move_alias(
                "notes/café.nom",
                "notes/CAFÉ.nom",
                &canonical_unicode,
                &canonical_unicode,
            ),
            "Unicode case-only rename of the same physical file must be recognized as self-alias"
        );

        // Distinct physical files, different parents, identical casing, and different names must be rejected.
        assert!(
            !is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "notes/Plan.nom",
                &canonical_plan,
                &canonical_distinct,
            ),
            "distinct file occupying destination must remain occupied"
        );
        assert!(
            !is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "other/Plan.nom",
                &canonical_plan,
                &canonical_plan,
            ),
            "cross-folder move must never be treated as a same-file leaf case-only alias"
        );
        assert!(
            !is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "notes/plan.nom",
                &canonical_plan,
                &canonical_plan,
            ),
            "identical path must not match case-only rename"
        );
        assert!(
            !is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "notes/other.nom",
                &canonical_plan,
                &canonical_plan,
            ),
            "unrelated filename must not match case-only rename"
        );

        #[cfg(unix)]
        {
            let distinct_case_sibling = notes_dir.join("Plan.nom");
            fs::write(&distinct_case_sibling, b"distinct-upper").expect("write Plan.nom");
            let canonical_upper =
                fs::canonicalize(&distinct_case_sibling).expect("canonical upper");
            assert!(
                !is_case_only_same_file_move_alias(
                    "notes/plan.nom",
                    "notes/Plan.nom",
                    &canonical_plan,
                    &canonical_upper,
                ),
                "distinct case-differing sibling on Unix must remain occupied"
            );

            let hard_link_source = notes_dir.join("alpha.nom");
            let hard_link_dest = notes_dir.join("Alpha.nom");
            fs::write(&hard_link_source, b"alpha").expect("write alpha.nom");
            fs::hard_link(&hard_link_source, &hard_link_dest).expect("hard link Alpha.nom");
            let canonical_source = fs::canonicalize(&hard_link_source).expect("canonical source");
            let canonical_dest = fs::canonicalize(&hard_link_dest).expect("canonical dest");
            assert!(
                !is_case_only_same_file_move_alias(
                    "notes/alpha.nom",
                    "notes/Alpha.nom",
                    &canonical_source,
                    &canonical_dest,
                ),
                "coexisting hard link on case-sensitive Unix must remain occupied"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    fn enable_sync_warn_logging(core: &mut CoreApi) {
        let logging_scope = SettingsScope::global("logging").expect("logging scope");
        let opts = SettingsWriteOptions::new(SettingsBucket::Device);
        let _ = core
            .settings_set(&logging_scope, "enabled", SettingsValue::Bool(true), opts)
            .expect("enable logging");
        let _ = core
            .settings_set(
                &logging_scope,
                "level",
                SettingsValue::String("warn".to_owned()),
                opts,
            )
            .expect("set warn log level");
    }

    #[test]
    fn sync_engine_logs_rollback_layers_corrupt_nom_and_conflict_summary_without_raw_content() {
        let sequence = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-warn-logs-{}-{sequence}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(&app_dir).expect("create app dir");

        let clock = Arc::new(SimulatedClock::new(utc("2026-06-10T10:00:00Z")));
        let sync_clock: Arc<dyn SyncClock> = clock;
        let mut core = CoreApi::with_clock(RuntimeMode::LocalVault, Arc::clone(&sync_clock));
        let _ = core
            .configure_settings_path(&app_dir.join("settings.json"))
            .expect("configure settings");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        enable_sync_warn_logging(&mut core);

        let remote = SimulatedRemote::new(Arc::clone(&sync_clock));
        let engine = SyncEngine::new();
        let private_body_sentinel = "SUPER_PRIVATE_BODY_DO_NOT_LOG_987654";

        // 1. Sync a valid doc v1 -> capture backup snapshot -> sync v2 -> restore snapshot
        //    to trigger Layer A (`sync_generation`) rollback + conflict summary.
        let doc_v1 = format!(
            "NOM 1.0.0\n\ndocument a1b2c3d4e5 2026-06-10T10:00:00Z {{\n    text blk1 2026-06-10T10:00:00Z {{\n        body \"{private_body_sentinel} v1\"\n    }}\n}}\n"
        );
        fs::write(vault_dir.join("Note.nom"), doc_v1.as_bytes()).expect("write Note.nom v1");
        let _ = engine.sync_once(&mut core, &remote).expect("sync v1");
        let backup_snapshot = remote.capture_remote_snapshot().expect("capture backup");

        let doc_v2 = format!(
            "NOM 1.0.0\n\ndocument a1b2c3d4e5 2026-06-10T10:05:00Z {{\n    text blk1 2026-06-10T10:05:00Z {{\n        body \"{private_body_sentinel} v2\"\n    }}\n}}\n"
        );
        fs::write(vault_dir.join("Note.nom"), doc_v2.as_bytes()).expect("write Note.nom v2");
        let _ = engine.sync_once(&mut core, &remote).expect("sync v2");

        // Corrupt remote .nom quarantine (`sync.remote.corrupt_nom`) + `sync.conflict.summary`.
        let _ = core.clear_logs().expect("clear logs");
        let corrupt_payload = format!("NOT VALID NOM {private_body_sentinel}");
        let corrupt_etag = remote
            .put_object(
                "Corrupt.nom",
                corrupt_payload.as_bytes(),
                PutCondition::IfNoneMatch,
            )
            .expect("seed corrupt remote nom");
        let corrupt_summary = engine.sync_once(&mut core, &remote).expect("sync corrupt");
        assert_eq!(corrupt_summary.conflicts.len(), 1);
        let corrupt_logs = core.get_log_snapshot();
        assert!(
            corrupt_logs.lines.iter().any(|line| {
                line.text.contains("sync.remote.corrupt_nom")
                    && line.text.contains("path=Corrupt.nom")
            }),
            "expected sync.remote.corrupt_nom warning: {:?}",
            corrupt_logs.lines
        );
        assert!(
            corrupt_logs.lines.iter().any(|line| {
                line.text.contains("sync.conflict.summary")
                    && line.text.contains("kind_corrupt_remote_file=1")
                    && line.text.contains("cycle_count=1")
            }),
            "expected sync.conflict.summary breakdown: {:?}",
            corrupt_logs.lines
        );
        assert!(
            corrupt_logs
                .lines
                .iter()
                .all(|line| !line.text.contains(private_body_sentinel)),
            "logs must never expose raw .nom body content"
        );
        remote
            .delete_object("Corrupt.nom", &corrupt_etag)
            .expect("clean up corrupt remote object");
        let _ = core
            .clear_sync_conflict(&corrupt_summary.conflicts[0].conflict_id)
            .expect("clear corrupt conflict");

        // 2. Layer A (`sync_generation`) rollback via snapshot restore (after advancing generation).
        let _ = core.clear_logs().expect("clear logs before layer A");
        let mut baseline = core
            .sync_store()
            .expect("sync store")
            .load_baseline_state()
            .expect("load baseline");
        baseline.last_sync_generation = 99;
        core.sync_store()
            .expect("sync store")
            .save_baseline_state_without_gc(&baseline)
            .expect("save inflated generation");
        remote
            .restore_remote_snapshot(&backup_snapshot)
            .expect("restore backup");
        let gen_summary = engine.sync_once(&mut core, &remote).expect("sync layer A");
        assert_eq!(gen_summary.conflicts.len(), 1);
        let gen_logs = core.get_log_snapshot();
        assert!(
            gen_logs.lines.iter().any(|line| {
                line.text.contains("sync.rollback.detected")
                    && line.text.contains("layer=sync_generation")
            }),
            "expected layer=sync_generation warning: {:?}",
            gen_logs.lines
        );
        assert!(
            gen_logs.lines.iter().any(|line| {
                line.text.contains("sync.conflict.summary")
                    && line.text.contains("kind_sync_generation_rollback=1")
            }),
            "expected sync.conflict.summary for rollback: {:?}",
            gen_logs.lines
        );

        // 3. Layer B (`prior_etag`) rollback when generation is equal but remote ETag regresses.
        for conflict in &gen_summary.conflicts {
            let _ = core
                .clear_sync_conflict(&conflict.conflict_id)
                .expect("clear gen conflict");
        }
        let mut baseline = core
            .sync_store()
            .expect("sync store")
            .load_baseline_state()
            .expect("load baseline for layer B");
        baseline.last_sync_generation = 0;
        core.sync_store()
            .expect("sync store")
            .save_baseline_state_without_gc(&baseline)
            .expect("reset generation to 0");
        let _ = core.clear_logs().expect("clear logs before layer B");
        let etag_summary = engine.sync_once(&mut core, &remote).expect("sync layer B");
        assert_eq!(etag_summary.conflicts.len(), 1);
        let etag_logs = core.get_log_snapshot();
        assert!(
            etag_logs.lines.iter().any(|line| {
                line.text.contains("sync.rollback.detected")
                    && line.text.contains("layer=prior_etag")
            }),
            "expected layer=prior_etag warning: {:?}",
            etag_logs.lines
        );

        // 4. Layer C (`nom_timestamp`) rollback with a fresh unseen ETag and older .nom timestamp.
        for conflict in &etag_summary.conflicts {
            let _ = core
                .clear_sync_conflict(&conflict.conflict_id)
                .expect("clear etag conflict");
        }
        let fresh_remote = SimulatedRemote::new(Arc::clone(&sync_clock));
        let older_nom = format!(
            "NOM 1.0.0\n\ndocument a1b2c3d4e5 2026-06-10T09:00:00Z {{\n    text blk1 2026-06-10T09:00:00Z {{\n        body \"{private_body_sentinel} old\"\n    }}\n}}\n"
        );
        let _ = fresh_remote
            .put_object("Note.nom", older_nom.as_bytes(), PutCondition::IfNoneMatch)
            .expect("seed older nom with fresh etag");
        let _ = core.clear_logs().expect("clear logs before layer C");
        let ts_summary = engine
            .sync_once(&mut core, &fresh_remote)
            .expect("sync layer C");
        assert_eq!(ts_summary.conflicts.len(), 1);
        let ts_logs = core.get_log_snapshot();
        assert!(
            ts_logs.lines.iter().any(|line| {
                line.text.contains("sync.rollback.detected")
                    && line.text.contains("layer=nom_timestamp")
            }),
            "expected layer=nom_timestamp warning: {:?}",
            ts_logs.lines
        );
        assert!(
            ts_logs
                .lines
                .iter()
                .all(|line| !line.text.contains(private_body_sentinel)),
            "rollback logs must never expose raw .nom body content"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn nom_identity_extractor_rejects_body_corrupt_files_and_skips_oversized_remote_cache_entries()
    {
        use super::types::extract_nom_identity;

        assert_eq!(
            extract_nom_identity(
                "Doc.nom",
                b"NOM 1.0.0\n\ndocument a1b2c3d4e5 2026-06-10T10:00:00Z {\n    text b1 2026-06-10T10:00:00Z {\n        body \"Hello\"\n    }\n}\n"
            ),
            (Some("a1b2c3d4e5".to_owned()), Some("document".to_owned()))
        );
        // Body-corrupt / truncated .nom files with intact 2-line headers MUST return (None, None).
        assert_eq!(
            extract_nom_identity(
                "Truncated.nom",
                b"NOM 1.0.0\n\ndocument a1b2c3d4e5 2026-06-10T10:00:00Z {\n    text b1 2026-06-10T10:00:00Z {\n"
            ),
            (None, None)
        );
        assert_eq!(
            extract_nom_identity(
                "Plain.txt",
                b"NOM 1.0.0\n\ndocument a1b2c3d4e5 2026-06-10T10:00:00Z {\n}\n"
            ),
            (None, None)
        );

        // Verify payloads larger than MAX_REMOTE_CACHE_BYTES are returned via Arc without pinning
        // in remote_cache, and verify clean no-op sync cycles skip blob GC.
        let seq = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-noop-cache-{}-{seq}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault");
        fs::create_dir_all(&app_dir).expect("create app");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&app_dir.join("settings.json"))
            .expect("settings");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");
        let remote = SimulatedRemote::with_default_clock();

        let oversized_len = MAX_REMOTE_CACHE_BYTES + 1024;
        let oversized_payload = vec![b'Z'; oversized_len];
        let _ = remote
            .put_object("Large.bin", &oversized_payload, PutCondition::IfNoneMatch)
            .expect("seed large remote");

        let engine = SyncEngine::new();
        let mut baseline_state = PersistentBaselineState::default();
        let sync_store = core.sync_store().expect("sync store").clone();
        let mut runner = SyncCycleRunner {
            baseline_dirty: false,
            baseline_entity_ids: None,
            baseline_state: &mut baseline_state,
            bytes_downloaded: 0,
            bytes_uploaded: 0,
            cleanly_synced_paths: BTreeSet::new(),
            conflict_limit_warned: false,
            core_access: &mut core,
            duplicate_local_entity_ids: BTreeMap::new(),
            effective_generation: 1,
            engine: &engine,
            exclusions: Arc::new(PathExclusionSet::empty()),
            handled_paths: BTreeSet::new(),
            local_entity_paths: BTreeMap::new(),
            local_files: BTreeMap::new(),
            remote: &remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas: BTreeMap::new(),
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days: 30,
            rollback_detected: false,
            summary: SyncCycleSummary::default(),
            sync_store: sync_store.clone(),
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths: BTreeSet::new(),
            vault_rollback_detected: false,
        };
        let fetched = runner
            .fetch_remote("Large.bin", false)
            .expect("fetch oversized")
            .expect("present");
        assert_eq!(fetched.object.bytes.len(), oversized_len);
        assert!(
            runner.remote_cache.is_empty(),
            "payload > MAX_REMOTE_CACHE_BYTES must not be pinned in remote_cache"
        );
        assert_eq!(runner.remote_cache_bytes, 0);
        drop(runner);

        // No-op cycle fast path: seed an unreferenced blob and confirm a clean no-op cycle skips GC,
        // while a dirty cycle collects the unreferenced blob.
        let doc_v1 = "NOM 1.0.0\n\ndocument a1b2c3d4e5 2026-06-10T10:00:00Z {\n}\n";
        fs::write(vault_dir.join("Keep.nom"), doc_v1.as_bytes()).expect("write Keep.nom");
        let sync_remote = SimulatedRemote::with_default_clock();
        let _ = engine.sync_once(&mut core, &sync_remote).expect("sync v1");

        let orphan_rev = sync_store
            .write_baseline_blob(b"unreferenced-orphan-blob")
            .expect("write orphan blob");
        let noop_summary = engine
            .sync_once(&mut core, &sync_remote)
            .expect("clean no-op sync");
        assert_eq!(noop_summary.unchanged, vec!["Keep.nom".to_owned()]);
        assert!(
            sync_store
                .read_blob_by_revision(orphan_rev.as_str())
                .expect("check orphan after noop")
                .is_some(),
            "clean no-op cycle must skip gc_unreferenced_blobs"
        );

        let doc_v2 = "NOM 1.0.0\n\ndocument a1b2c3d4e5 2026-06-10T10:05:00Z {\n}\n";
        fs::write(vault_dir.join("Keep.nom"), doc_v2.as_bytes()).expect("write Keep.nom v2");
        let dirty_summary = engine
            .sync_once(&mut core, &sync_remote)
            .expect("dirty sync");
        assert_eq!(dirty_summary.pushed, vec!["Keep.nom".to_owned()]);
        assert!(
            sync_store
                .read_blob_by_revision(orphan_rev.as_str())
                .expect("check orphan after dirty sync")
                .is_none(),
            "dirty sync cycle must run gc_unreferenced_blobs"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
