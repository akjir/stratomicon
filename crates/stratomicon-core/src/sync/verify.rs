// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault integrity and cross-vault convergence verification reports and inspectors used by
//! [`crate::SyncSimulator`].

use std::collections::BTreeMap;
use std::fmt::{Display, Formatter, Result as FmtResult};

use stratomicon_library::nom_base::{parse_nom_base_str, EntityNode};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;
use crate::query_engine::{
    EntityQueryHit, QueryPagination, QueryResultItem, QueryTarget, VaultQuery, MAX_QUERY_LIMIT,
};
use crate::revision::Revision;
use crate::sync::device::SimulatedDevice;

/// Typed violation detected while comparing two simulated vaults for convergence.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConvergenceViolation {
    /// Both devices contain `relative_path`, but canonical bytes or revisions differ.
    ContentMismatch {
        /// Canonical revision observed on the left device.
        left_revision: Revision,
        /// Vault-relative path where content diverged.
        relative_path: String,
        /// Canonical revision observed on the right device.
        right_revision: Revision,
    },
    /// One of the compared vaults failed standalone integrity verification before comparison.
    IntegrityFailure {
        /// Identifier of the device that failed integrity verification.
        device_id: String,
        /// Underlying integrity violations reported for `device_id`.
        violations: Vec<IntegrityViolation>,
    },
    /// `relative_path` exists on one device but is absent on the other.
    MissingOnDevice {
        /// Identifier of the device missing `relative_path`.
        missing_device: String,
        /// Identifier of the device holding `relative_path`.
        present_device: String,
        /// Vault-relative path missing from `missing_device`.
        relative_path: String,
    },
}

impl Display for ConvergenceViolation {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::ContentMismatch {
                left_revision,
                relative_path,
                right_revision,
            } => write!(
                formatter,
                "content mismatch for '{relative_path}' (left={}, right={})",
                left_revision.as_str(),
                right_revision.as_str()
            ),
            Self::IntegrityFailure {
                device_id,
                violations,
            } => write!(
                formatter,
                "device '{device_id}' failed integrity check with {} violation(s)",
                violations.len()
            ),
            Self::MissingOnDevice {
                missing_device,
                present_device,
                relative_path,
            } => write!(
                formatter,
                "'{relative_path}' exists on '{present_device}' but is missing on '{missing_device}'"
            ),
        }
    }
}

/// Typed integrity violation detected inside a single simulated vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum IntegrityViolation {
    /// Two or more `.nom` files on disk declare the same `<entity_id>`.
    DuplicateEntityId {
        /// Colliding 10-character Base62 entity identifier.
        entity_id: String,
        /// Sorted vault-relative paths claiming `entity_id`.
        paths: Vec<String>,
    },
    /// `SQLite` index health is not [`IndexHealthStatus::Current`] or has dirty paths.
    IndexNotCurrent {
        /// Human-readable summary of the non-current index health snapshot.
        detail: String,
    },
    /// On-disk `.nom` entity metadata or revision disagreed with `CoreApi` / `SQLite` index state.
    IndexOutOfSync {
        /// Sanitized explanation of the disk-vs-index discrepancy.
        detail: String,
        /// Vault-relative path or entity ID affected.
        target: String,
    },
    /// Failed to inspect vault files or index health through `CoreApi`.
    InspectionFailed {
        /// Sanitized core error summary.
        detail: String,
    },
    /// A `.nom` file on disk failed `NOM Base 1.0.0` Layer 1 parsing or structural validation.
    InvalidNomFile {
        /// Sanitized parse error detail.
        detail: String,
        /// Vault-relative path of the invalid `.nom` file.
        relative_path: String,
    },
}

impl Display for IntegrityViolation {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::DuplicateEntityId { entity_id, paths } => write!(
                formatter,
                "duplicate entity ID '{entity_id}' across files: {}",
                paths.join(", ")
            ),
            Self::IndexNotCurrent { detail } => {
                write!(formatter, "index health is not current: {detail}")
            }
            Self::IndexOutOfSync { detail, target } => {
                write!(formatter, "index mismatch for '{target}': {detail}")
            }
            Self::InspectionFailed { detail } => {
                write!(formatter, "vault integrity inspection failed: {detail}")
            }
            Self::InvalidNomFile {
                detail,
                relative_path,
            } => write!(formatter, "invalid NOM file '{relative_path}': {detail}"),
        }
    }
}

/// Positive confirmation report produced by [`crate::SyncSimulator::verify_vaults_converged`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConvergenceReport {
    /// Number of tracked vault files verified as byte- and revision-identical across both vaults.
    pub converged_file_count: usize,
    /// Left device identifier.
    pub left_device_id: String,
    /// Right device identifier.
    pub right_device_id: String,
}

/// Positive confirmation report produced by [`crate::SyncSimulator::verify_device_integrity`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultIntegrityReport {
    /// Device identifier verified.
    pub device_id: String,
    /// Number of Layer-1-valid `.nom` entities verified on disk and in `SQLite`.
    pub indexed_entity_count: usize,
    /// Total tracked vault files scanned.
    pub tracked_file_count: usize,
}

/// Lightweight local file snapshot used by cross-vault convergence comparison.
pub(crate) struct TrackedFileBytes {
    pub(crate) bytes: Vec<u8>,
    pub(crate) revision: Revision,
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

    let indexed_entities = match collect_indexed_entities(device) {
        Ok(map) => Some(map),
        Err(error) => {
            violations.push(IntegrityViolation::InspectionFailed {
                detail: error.to_string(),
            });
            None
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

        if let Some(ref indexed_map) = indexed_entities {
            verify_disk_entity_against_index(
                &entry.relative_path,
                &parsed.entity,
                &disk_revision,
                indexed_map,
                &mut violations,
            );
        }
    }

    for (entity_id, mut paths) in entity_paths {
        if paths.len() > 1 {
            paths.sort();
            violations.push(IntegrityViolation::DuplicateEntityId { entity_id, paths });
        }
    }

    if let Some(ref indexed_map) = indexed_entities {
        if indexed_map.len() != valid_nom_count {
            violations.push(IntegrityViolation::IndexOutOfSync {
                detail: format!(
                    "SQLite lists {} entities while disk holds {valid_nom_count} valid .nom files",
                    indexed_map.len()
                ),
                target: device.device_id().to_owned(),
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
) -> Result<BTreeMap<String, TrackedFileBytes>, CoreError> {
    let listed = device.core().list_vault_files()?;
    let mut files = BTreeMap::new();
    for entry in listed {
        let bytes = device.read_vault_file_bytes(&entry.relative_path)?;
        let revision = Revision::from_bytes(&bytes);
        files.insert(entry.relative_path, TrackedFileBytes { bytes, revision });
    }
    Ok(files)
}

/// Collects every `SQLite`-indexed entity row (including stored `entities.revision`, `modified`,
/// and `block_count`) across all pages via [`crate::CoreApi::query_vault`].
fn collect_indexed_entities(
    device: &SimulatedDevice,
) -> Result<BTreeMap<String, EntityQueryHit>, CoreError> {
    let mut entities = BTreeMap::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = device.core().query_vault(&VaultQuery {
            filter: None,
            pagination: QueryPagination {
                cursor: cursor.clone(),
                limit: Some(MAX_QUERY_LIMIT),
                offset: None,
            },
            select_block_fields: None,
            select_fields: Some(Vec::new()),
            sort: Vec::new(),
            target: QueryTarget::Entities,
        })?;
        let page_item_count = page.items.len();
        for item in page.items {
            if let QueryResultItem::Entity(hit) = item {
                entities.insert(hit.id.clone(), hit);
            }
        }
        if !page.has_more || page_item_count == 0 {
            break;
        }
        let Some(next_cursor) = page.next_cursor else {
            break;
        };
        cursor = Some(next_cursor);
    }
    Ok(entities)
}

/// Compares one parsed on-disk `.nom` entity against its stored `SQLite` `entities` row.
fn verify_disk_entity_against_index(
    relative_path: &str,
    entity: &EntityNode,
    disk_revision: &Revision,
    indexed_map: &BTreeMap<String, EntityQueryHit>,
    violations: &mut Vec<IntegrityViolation>,
) {
    let Some(indexed) = indexed_map.get(&entity.id) else {
        violations.push(IntegrityViolation::IndexOutOfSync {
            detail: "entity is missing from SQLite index".to_owned(),
            target: entity.id.clone(),
        });
        return;
    };
    if indexed.relative_path != relative_path {
        violations.push(IntegrityViolation::IndexOutOfSync {
            detail: format!(
                "indexed path '{}' != disk path '{relative_path}'",
                indexed.relative_path
            ),
            target: entity.id.clone(),
        });
    }
    if indexed.revision != disk_revision.as_str() {
        violations.push(IntegrityViolation::IndexOutOfSync {
            detail: format!(
                "indexed revision '{}' != disk revision '{}'",
                indexed.revision,
                disk_revision.as_str()
            ),
            target: entity.id.clone(),
        });
    }
    if indexed.modified != entity.modified {
        violations.push(IntegrityViolation::IndexOutOfSync {
            detail: format!(
                "indexed modified '{}' != disk modified '{}'",
                indexed.modified, entity.modified
            ),
            target: entity.id.clone(),
        });
    }
    if indexed.block_count != entity.blocks.len() {
        violations.push(IntegrityViolation::IndexOutOfSync {
            detail: format!(
                "indexed block_count {} != disk block_count {}",
                indexed.block_count,
                entity.blocks.len()
            ),
            target: entity.id.clone(),
        });
    }
    if indexed.directive != entity.directive {
        violations.push(IntegrityViolation::IndexOutOfSync {
            detail: format!(
                "indexed directive '{}' != disk directive '{}'",
                indexed.directive, entity.directive
            ),
            target: entity.id.clone(),
        });
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::NomUtcTimestamp;

    use crate::nom::CreateEntityRequest;
    use crate::sync::device::DeviceConfig;
    use crate::sync::simulator::SyncSimulator;

    static VERIFY_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let sequence = VERIFY_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let directory = std::env::temp_dir().join(format!(
            "stratomicon-sync-verify-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).expect("create temp directory");
        directory
    }

    #[test]
    fn verify_device_integrity_supports_more_than_max_search_results_entities() {
        let temp_directory = unique_temp_dir("over-200");
        let now_utc = NomUtcTimestamp::parse_strict("2026-06-01T12:00:00Z").expect("valid utc");
        let mut simulator = SyncSimulator::new(&temp_directory, now_utc).expect("create simulator");
        let device = simulator
            .add_device(DeviceConfig::new("dev-a"))
            .expect("add device");
        for index in 0..201 {
            let _ = device
                .create_entity(&CreateEntityRequest {
                    attributes: std::collections::BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: "document".to_owned(),
                    fields: Vec::new(),
                    relative_path: Some(format!("Note-{index:03}.nom")),
                    title: String::new(),
                })
                .expect("create entity");
        }
        let report = simulator
            .verify_device_integrity("dev-a")
            .expect("healthy 201-entity vault must pass integrity verification");
        assert_eq!(report.indexed_entity_count, 201);

        let _ = fs::remove_dir_all(&temp_directory);
    }

    #[test]
    fn verify_device_integrity_detects_stale_sqlite_revision_when_nom_modified_on_disk() {
        let temp_directory = unique_temp_dir("stale-sqlite-revision");
        let now_utc = NomUtcTimestamp::parse_strict("2026-06-01T12:00:00Z").expect("valid utc");
        let mut simulator = SyncSimulator::new(&temp_directory, now_utc).expect("create simulator");
        let device = simulator
            .add_device(DeviceConfig::new("dev-a"))
            .expect("add device");
        let created = device
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: Vec::new(),
                relative_path: Some("Note.nom".to_owned()),
                title: String::new(),
            })
            .expect("create entity");

        // Mutate Note.nom on disk in-place (same entity_id and path) without re-indexing SQLite.
        let updated_nom = format!(
            "NOM 1.0.0\n\ndocument {} 2026-06-01T12:05:00Z {{\n    text blk001 2026-06-01T12:05:00Z {{\n        body \"Unindexed edit\"\n    }}\n}}\n",
            created.file.entity.id
        );
        fs::write(device.vault_dir().join("Note.nom"), updated_nom.as_bytes())
            .expect("overwrite Note.nom directly on disk");

        // SQLite entities.revision still holds the v1 digest, so integrity verification must report IndexOutOfSync.
        let result = simulator.verify_device_integrity("dev-a");
        assert!(
            matches!(
                result,
                Err(ref violations)
                    if violations.iter().any(|violation| matches!(
                        violation,
                        crate::sync::verify::IntegrityViolation::IndexOutOfSync { .. }
                    ))
            ),
            "verify_device_integrity must detect stale SQLite revision vs disk, got {result:?}"
        );

        let _ = fs::remove_dir_all(&temp_directory);
    }
}
