// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Parallel read-only query service ([`CoreReadHandle`] and [`CoreReadSession`]) executing
//! decoupled vault reads over `SQLite` WAL read-only connections and immutable snapshots without
//! contending on the single-writer [`crate::CoreApi`] mutex.

use std::cell::Cell;
use std::collections::HashMap;
use std::io::ErrorKind;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::thread;
use std::time::{Duration, Instant};

use stratomicon_library::is_valid_entity_id;
use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_ruleset::{validate, CompiledRegistry};

use crate::error::CoreError;
use crate::index_health::{IndexHealthSnapshot, IndexHealthStatus};
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem};
use crate::mutation::{
    assemble_entity_detail_degraded, collect_ruleset_authoring_errors,
    has_live_duplicate_nom_on_disk,
};
use crate::nom::{
    build_nom_base_diagnostic, build_nom_diagnostic, find_entity_id_span, EntityDetail,
    EntitySummary, IndexStats, NomDiagnostic, RawNomValidation,
};
use crate::query_engine::{QueryResult, VaultQuery};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::file_tags::{
    inspect_vault_image_tags_on_disk, VaultFileTagDetail, VaultFileTagFilter, VaultFileTagsListing,
};
use crate::storage::files::{
    extract_file_name, FileStore, OpenedVaultFile, VaultFileEntry, VaultFileFilter, VaultFilePage,
};
use crate::storage::index::{
    EntityFilter, EntityPage, IndexReadPool, LinkGraph, LinkGraphRequest, ReadOnlyVaultIndex,
    VaultReadCheckout,
};
use crate::storage::vault::VaultSnapshot;

use super::document::ResolvedVaultFileHandle;
use super::query::{
    attach_entity_metadata_to_files, attach_sorted_entity_path_metadata_to_files,
    paginate_vault_files_page, validate_vault_file_page_query,
};

/// Shared lock-free-on-I/O handle enabling parallel vault reads alongside the single-writer
/// [`crate::CoreApi`].
///
/// Internally holds two short-lived `RwLock` pointer slots (`active_vault` and `rulesets`) that
/// are NEVER held across disk or `SQLite` I/O: readers clone the inner [`Arc`] in nanoseconds
/// and release the slot immediately before executing queries over `IndexReadPool` and `FileStore`.
#[derive(Clone)]
pub struct CoreReadHandle {
    state: Arc<CoreReadState>,
}

impl CoreReadHandle {
    /// Creates a new detached [`CoreReadHandle`] with no open vault and an empty ruleset registry.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            state: Arc::new(CoreReadState {
                active_vault: RwLock::new(None),
                rulesets: RwLock::new(Arc::new(CompiledRegistry::empty())),
                vault_epoch: AtomicU64::new(0),
            }),
        }
    }

    /// Starts a stack-local [`CoreReadSession`] measuring synchronization wait time across snapshot
    /// cloning and read-pool checkout for lock telemetry reporting.
    #[must_use]
    pub fn begin_read(&self) -> CoreReadSession {
        CoreReadSession {
            handle: self.clone(),
            sync_wait_ns: Cell::new(0),
        }
    }

    /// Returns the latest monotonic vault lifecycle epoch atomically without acquiring any lock.
    #[must_use]
    pub fn current_vault_epoch(&self) -> u64 {
        self.state.vault_epoch.load(Ordering::Acquire)
    }

    /// Loads one `.nom` entity together with live backlinks, outgoing links, Layer 2 validation,
    /// and canonical `sha256:` revision without acquiring the single-writer lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the ID is invalid/missing, the index is
    /// degraded, or disk/index I/O fails.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetail, CoreError> {
        self.begin_read().get_entity(entity_id)
    }

    /// Returns the active vault's latest observable [`IndexHealthSnapshot`] without disk or `SQLite` I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is currently open.
    pub fn get_index_health(&self) -> Result<IndexHealthSnapshot, CoreError> {
        self.begin_read().get_index_health()
    }

    /// Queries the entity-blind global or local `N`-hop link graph over a WAL read-only connection,
    /// rejecting [`IndexHealthStatus::Degraded`] and [`IndexHealthStatus::Rebuilding`] with
    /// [`CoreError::IndexDegraded`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the index is degraded or rebuilding, parameters
    /// are invalid, the center entity does not exist, or the `SQLite` query fails.
    pub fn get_link_graph(&self, request: &LinkGraphRequest) -> Result<LinkGraph, CoreError> {
        self.begin_read().get_link_graph(request)
    }

    /// Builds a complete untruncated [`VaultSnapshot`] over a WAL read-only connection without
    /// acquiring the writer lock, degrading gracefully to disk files and folders when the index is
    /// `Degraded`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] when non-degraded
    /// index queries or vault traversal fail.
    pub fn get_vault_snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        self.begin_read().get_vault_snapshot()
    }

    /// Lists or searches indexed `.nom` entities matching `filter` over a WAL read-only connection.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the cursor is malformed, the index is degraded,
    /// or the `SQLite` query fails.
    pub fn list_entities(&self, filter: &EntityFilter) -> Result<Vec<EntitySummary>, CoreError> {
        self.begin_read().list_entities(filter)
    }

    /// Lists or searches indexed `.nom` entities matching `filter` with pagination metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the cursor is malformed, the index is degraded,
    /// or the `SQLite` query fails.
    pub fn list_entities_page(&self, filter: &EntityFilter) -> Result<EntityPage, CoreError> {
        self.begin_read().list_entities_page(filter)
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or folder traversal fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        self.begin_read().list_folders()
    }

    /// Lists all non-hidden regular files in the open vault enriched with indexed `.nom` metadata
    /// (degrading gracefully to disk-only listings when the index is `Degraded`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or traversal fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        self.begin_read().list_vault_files()
    }

    /// Reads hierarchical XMP tags for one vault image over a WAL read-only connection, falling
    /// back directly to bounded disk XMP extraction when the index is `Degraded` or uncached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe/excluded/non-image/missing,
    /// or disk/index I/O fails.
    pub fn get_vault_file_tags(
        &self,
        relative_path: &str,
    ) -> Result<VaultFileTagDetail, CoreError> {
        self.begin_read().get_vault_file_tags(relative_path)
    }

    /// Lists indexed image tag summaries and rolled-up hierarchical counts over a WAL read-only
    /// connection without contending on the single-writer mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the filter is invalid, the index is degraded,
    /// or the `SQLite` query fails.
    pub fn list_vault_file_tags(
        &self,
        filter: &VaultFileTagFilter,
    ) -> Result<VaultFileTagsListing, CoreError> {
        self.begin_read().list_vault_file_tags(filter)
    }

    /// Lists a paginated, optionally folder-scoped slice of non-hidden regular vault files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, filter/cursor validation fails, or I/O fails.
    pub fn list_vault_files_page(
        &self,
        filter: &VaultFileFilter,
    ) -> Result<VaultFilePage, CoreError> {
        self.begin_read().list_vault_files_page(filter)
    }

    /// Opens a native `.nom` vault file (valid, invalid, or degraded) without acquiring the writer lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe/missing, or disk/index I/O fails.
    pub fn open_native_nom_file(&self, relative_path: &str) -> Result<OpenedVaultFile, CoreError> {
        self.begin_read().open_native_nom_file(relative_path)
    }

    /// Executes a structured, schema-aware [`VaultQuery`] over a WAL read-only connection,
    /// rejecting [`IndexHealthStatus::Degraded`] and [`IndexHealthStatus::Rebuilding`] with
    /// [`CoreError::IndexDegraded`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the index is degraded or rebuilding, the query
    /// is invalid or exceeds limits, or the `SQLite` query fails.
    pub fn query_vault(&self, query: &VaultQuery) -> Result<QueryResult, CoreError> {
        self.begin_read().query_vault(query)
    }

    /// Resolves and verifies a self-contained handle to an existing regular vault file for off-lock I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_handle(
        &self,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreError> {
        self.begin_read().resolve_vault_file_handle(relative_path)
    }

    /// Returns an immutable snapshot of the currently active compiled `STRAT-RULESET 0.5.0` registry.
    #[must_use]
    pub fn ruleset_registry(&self) -> Arc<CompiledRegistry> {
        self.begin_read().ruleset_registry()
    }

    /// Returns the active vault lifecycle epoch captured in the current read snapshot, or `None`
    /// when no vault is open.
    #[must_use]
    pub fn vault_epoch(&self) -> Option<u64> {
        self.begin_read().vault_epoch()
    }

    /// Validates raw `.nom` text against Layer 1 grammar, vault ID uniqueness, active Layer 2
    /// rulesets, and isolated `ruleset` authoring checks without acquiring the writer lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `relative_path` is invalid, or index lookup fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<RawNomValidation, CoreError> {
        self.begin_read()
            .validate_raw_nom(relative_path, raw_source)
    }

    /// Detaches the active vault snapshot immediately before vault teardown closes handles.
    pub(crate) fn clear_active_vault(&self) {
        let mut guard = write_unpoisoned(&self.state.active_vault);
        *guard = None;
    }

    /// Publishes an immutable [`VaultReadSnapshot`] for the newly opened vault epoch.
    pub(crate) fn publish_active_vault(
        &self,
        vault_epoch: u64,
        files: Arc<FileStore>,
        read_pool: Arc<IndexReadPool>,
        log_queue: Option<DeferredLogQueue>,
    ) {
        let snapshot = Arc::new(VaultReadSnapshot {
            files,
            log_queue,
            read_pool,
            vault_epoch,
        });
        let mut guard = write_unpoisoned(&self.state.active_vault);
        *guard = Some(snapshot);
        drop(guard);
        self.state.vault_epoch.store(vault_epoch, Ordering::Release);
    }

    /// Atomically swaps the active compiled `STRAT-RULESET 0.5.0` registry pointer for readers.
    pub(crate) fn publish_rulesets(&self, rulesets: Arc<CompiledRegistry>) {
        let mut guard = write_unpoisoned(&self.state.rulesets);
        *guard = rulesets;
    }

    /// Atomically publishes the latest monotonic vault lifecycle epoch for lock-free readers.
    pub(crate) fn publish_vault_epoch(&self, vault_epoch: u64) {
        self.state.vault_epoch.store(vault_epoch, Ordering::Release);
    }
}

/// Scoped read execution session tracking total synchronization wait time (`RwLock` snapshot clone
/// plus any `IndexReadPool` swap-drain wait) in nanoseconds without heap allocations or atomics.
pub struct CoreReadSession {
    handle: CoreReadHandle,
    sync_wait_ns: Cell<u64>,
}

impl CoreReadSession {
    /// Loads one `.nom` entity together with live backlinks, outgoing links, Layer 2 validation,
    /// and canonical `sha256:` revision.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the ID is invalid/missing, the index is
    /// degraded, or disk/index I/O fails.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetail, CoreError> {
        if !is_valid_entity_id(entity_id) {
            return Err(CoreError::InvalidIdentifier);
        }
        let snapshot = self.active_vault_snapshot()?;
        let rulesets = self.ruleset_registry();
        let (connection, wait) = snapshot.read_pool.acquire()?;
        self.record_wait(wait);
        let index = connection.index()?;

        let mut relative_path = index
            .find_relative_path(entity_id)?
            .ok_or(CoreError::EntityNotFound)?;
        let mut raw_nom = match read_nom_for_entity(&snapshot.files, &relative_path) {
            Ok(content) => content,
            Err(error) if is_not_found_error(&error) => {
                // Concurrent move or delete between index lookup and disk read: re-check once.
                let Some(refreshed_path) = index.find_relative_path(entity_id)? else {
                    return Err(CoreError::EntityNotFound);
                };
                if refreshed_path == relative_path {
                    return Err(CoreError::EntityNotFound);
                }
                relative_path = refreshed_path;
                match read_nom_for_entity(&snapshot.files, &relative_path) {
                    Ok(content) => content,
                    Err(retry_error) if is_not_found_error(&retry_error) => {
                        return Err(CoreError::EntityNotFound);
                    }
                    Err(retry_error) => return Err(retry_error),
                }
            }
            Err(error) => return Err(error),
        };

        let mut file = parse_nom_base_str(&raw_nom)?;
        if file.entity.id != entity_id {
            // Concurrent move + create at the old path: re-query index once before failing closed.
            let Some(refreshed_path) = index.find_relative_path(entity_id)? else {
                return Err(CoreError::EntityNotFound);
            };
            if refreshed_path == relative_path {
                return Err(CoreError::EntityIdMismatch);
            }
            relative_path = refreshed_path;
            raw_nom = match read_nom_for_entity(&snapshot.files, &relative_path) {
                Ok(content) => content,
                Err(retry_error) if is_not_found_error(&retry_error) => {
                    return Err(CoreError::EntityNotFound);
                }
                Err(retry_error) => return Err(retry_error),
            };
            file = parse_nom_base_str(&raw_nom)?;
            if file.entity.id != entity_id {
                return Err(CoreError::EntityIdMismatch);
            }
        }
        assemble_entity_detail_read_only(
            index,
            connection.health_status(),
            &relative_path,
            raw_nom,
            file,
            &rulesets,
        )
    }

    /// Returns the active vault's latest observable [`IndexHealthSnapshot`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is currently open.
    pub fn get_index_health(&self) -> Result<IndexHealthSnapshot, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let (health, wait) = snapshot.read_pool.health_snapshot()?;
        self.record_wait(wait);
        Ok(health)
    }

    /// Queries the entity-blind global or local `N`-hop link graph over a WAL read-only connection,
    /// rejecting [`IndexHealthStatus::Degraded`] and [`IndexHealthStatus::Rebuilding`] with
    /// [`CoreError::IndexDegraded`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the index is degraded or rebuilding, parameters
    /// are invalid, the center entity does not exist, or the `SQLite` query fails.
    pub fn get_link_graph(&self, request: &LinkGraphRequest) -> Result<LinkGraph, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let trace_span = snapshot
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let (connection, wait) = snapshot.read_pool.acquire()?;
        self.record_wait(wait);
        let health_status = connection.health_status();
        if matches!(
            health_status,
            IndexHealthStatus::Degraded | IndexHealthStatus::Rebuilding
        ) {
            return Err(CoreError::IndexDegraded);
        }
        let graph = connection.index()?.get_link_graph(request, health_status)?;
        if let (Some(queue), Some(span)) = (snapshot.log_queue.as_ref(), trace_span) {
            let node_count = graph.nodes.len();
            let edge_count = graph.edges.len();
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "read.link_graph",
                    None,
                    |fields| {
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("edges".to_owned(), edge_count.to_string());
                        fields.insert("nodes".to_owned(), node_count.to_string());
                    },
                );
            });
        }
        Ok(graph)
    }

    /// Builds a complete untruncated [`VaultSnapshot`] over a WAL read-only connection without
    /// acquiring the writer lock, degrading gracefully to disk files and folders when the index is
    /// `Degraded`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] when non-degraded
    /// index queries or vault traversal fail.
    pub fn get_vault_snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let trace_span = snapshot
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let (checkout, wait) = snapshot.read_pool.acquire_for_vault_snapshot()?;
        self.record_wait(wait);
        let (entities, mut stats, index_health, mut files, folders) = match checkout {
            VaultReadCheckout::Degraded(index_health) => {
                return build_degraded_vault_snapshot(&snapshot.files, index_health);
            }
            VaultReadCheckout::Healthy(connection, index_health) => {
                let empty_meta: HashMap<&str, (&str, &str)> = HashMap::new();
                let (index_result, fs_result) = thread::scope(|scope| {
                    let files_store = snapshot.files.as_ref();
                    let empty_meta_ref = &empty_meta;
                    let fs_handle =
                        scope.spawn(move || files_store.discover_files_and_folders(empty_meta_ref));
                    let index_res = connection
                        .index()
                        .and_then(ReadOnlyVaultIndex::list_all_entities_with_stats);
                    // Return the pooled WAL read connection immediately before waiting on disk I/O.
                    drop(connection);
                    let fs_res = match fs_handle.join() {
                        Ok(result) => result,
                        Err(_) => files_store.discover_files_and_folders(empty_meta_ref),
                    };
                    (index_res, fs_res)
                });
                let (entities, stats) = index_result?;
                let (files, folders) = fs_result?;
                (entities, stats, index_health, files, folders)
            }
        };
        stats.index_status = index_health.status;
        attach_entity_metadata_to_files(&mut files, &entities);
        if let (Some(queue), Some(span)) = (snapshot.log_queue.as_ref(), trace_span) {
            let entity_count = entities.len();
            let file_count = files.len();
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "read.vault_snapshot",
                    None,
                    |fields| {
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("entities".to_owned(), entity_count.to_string());
                        fields.insert("files".to_owned(), file_count.to_string());
                    },
                );
            });
        }
        Ok(VaultSnapshot {
            entities,
            files,
            folders,
            index_health,
            stats,
            vault_path: snapshot.files.vault_path().as_str().to_owned(),
        })
    }

    /// Lists or searches indexed `.nom` entities matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the cursor is malformed, the index is degraded,
    /// or the `SQLite` query fails.
    pub fn list_entities(&self, filter: &EntityFilter) -> Result<Vec<EntitySummary>, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let (connection, wait) = snapshot.read_pool.acquire()?;
        self.record_wait(wait);
        connection.index()?.list_entities(filter)
    }

    /// Lists or searches indexed `.nom` entities matching `filter` with pagination metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the cursor is malformed, the index is degraded,
    /// or the `SQLite` query fails.
    pub fn list_entities_page(&self, filter: &EntityFilter) -> Result<EntityPage, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let trace_span = snapshot
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let (connection, wait) = snapshot.read_pool.acquire()?;
        self.record_wait(wait);
        let page = connection.index()?.list_entities_page(filter)?;
        if let (Some(queue), Some(span)) = (snapshot.log_queue.as_ref(), trace_span) {
            let item_count = page.items.len();
            let total_count = page.total_count;
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "read.list_entities_page",
                    None,
                    |fields| {
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("items".to_owned(), item_count.to_string());
                        fields.insert("total_count".to_owned(), total_count.to_string());
                    },
                );
            });
        }
        Ok(page)
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or folder traversal fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        snapshot.files.discover_folders()
    }

    /// Lists all non-hidden regular files in the open vault enriched with indexed `.nom` metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or directory traversal fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let empty_meta: HashMap<&str, (&str, &str)> = HashMap::new();
        let (metadata_result, files_result) = thread::scope(|scope| {
            let files_store = snapshot.files.as_ref();
            let empty_meta_ref = &empty_meta;
            let fs_handle = scope.spawn(move || files_store.discover_files(empty_meta_ref));
            let meta_res = match snapshot.read_pool.acquire() {
                Ok((connection, wait)) => {
                    self.record_wait(wait);
                    let queried = connection
                        .index()
                        .and_then(ReadOnlyVaultIndex::list_entity_path_metadata);
                    drop(connection);
                    match queried {
                        Ok(entries) => Ok(entries),
                        Err(CoreError::IndexDegraded) => Ok(Vec::new()),
                        Err(error) => Err(error),
                    }
                }
                Err(CoreError::IndexDegraded) => Ok(Vec::new()),
                Err(error) => Err(error),
            };
            let fs_res = match fs_handle.join() {
                Ok(result) => result,
                Err(_) => files_store.discover_files(empty_meta_ref),
            };
            (meta_res, fs_res)
        });
        let metadata = metadata_result?;
        let mut files = files_result?;
        attach_sorted_entity_path_metadata_to_files(&mut files, metadata);
        Ok(files)
    }

    /// Lists a paginated, optionally folder-scoped slice of non-hidden regular vault files,
    /// discovering disk entries first and querying `SQLite` only for `.nom` files on the page.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, cursor/folder validation fails, or I/O fails.
    pub fn list_vault_files_page(
        &self,
        filter: &VaultFileFilter,
    ) -> Result<VaultFilePage, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let trace_span = snapshot
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let query = validate_vault_file_page_query(&snapshot.files, filter)?;
        let page = paginate_vault_files_page(&snapshot.files, &query, |nom_paths| match snapshot
            .read_pool
            .acquire()
        {
            Ok((connection, wait)) => {
                self.record_wait(wait);
                let index = connection.index()?;
                match index.list_entity_path_metadata_for_paths(nom_paths) {
                    Ok(entries) => Ok(entries),
                    Err(CoreError::IndexDegraded) => Ok(Vec::new()),
                    Err(error) => Err(error),
                }
            }
            Err(CoreError::IndexDegraded) => Ok(Vec::new()),
            Err(error) => Err(error),
        })?;
        if let (Some(queue), Some(span)) = (snapshot.log_queue.as_ref(), trace_span) {
            let item_count = page.items.len();
            let total_count = page.total_count;
            let recursive = query.recursive;
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "read.list_vault_files_page",
                    None,
                    |fields| {
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("items".to_owned(), item_count.to_string());
                        fields.insert("recursive".to_owned(), recursive.to_string());
                        fields.insert("total_count".to_owned(), total_count.to_string());
                    },
                );
            });
        }
        Ok(page)
    }

    /// Reads hierarchical XMP tags for one vault image over a WAL read-only connection, falling
    /// back directly to bounded disk XMP extraction when the index is `Degraded` or uncached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe/excluded/non-image/missing,
    /// or disk/index I/O fails.
    pub fn get_vault_file_tags(
        &self,
        relative_path: &str,
    ) -> Result<VaultFileTagDetail, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        snapshot
            .files
            .ensure_file_not_excluded(validated.as_str())?;
        if !stratomicon_library::is_taggable_media_path(validated.as_str()) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        let image_abs = snapshot.files.resolve_contained_file(&validated)?;
        let canonical_rel = snapshot
            .files
            .canonical_relative_path(&image_abs)
            .unwrap_or_else(|| validated.as_str().to_owned());

        match snapshot.read_pool.acquire() {
            Ok((connection, wait)) => {
                self.record_wait(wait);
                if let Some(detail) = connection.index()?.get_vault_file_tags(&canonical_rel)? {
                    return Ok(detail);
                }
            }
            Err(CoreError::IndexDegraded) => {}
            Err(error) => return Err(error),
        }

        inspect_vault_image_tags_on_disk(&snapshot.files, &canonical_rel)
            .map(|prepared| prepared.to_detail())
    }

    /// Lists indexed image tag summaries and rolled-up hierarchical counts over a WAL read-only
    /// connection without contending on the single-writer mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the filter is invalid, the index is degraded,
    /// or the `SQLite` query fails.
    pub fn list_vault_file_tags(
        &self,
        filter: &VaultFileTagFilter,
    ) -> Result<VaultFileTagsListing, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let (connection, wait) = snapshot.read_pool.acquire()?;
        self.record_wait(wait);
        connection
            .index()?
            .list_vault_file_tags(filter, connection.health_status())
    }

    /// Loads any native `.nom` file (valid, invalid, or degraded) without acquiring the writer lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe/missing, or disk/index I/O fails.
    pub fn open_native_nom_file(&self, relative_path: &str) -> Result<OpenedVaultFile, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let rulesets = self.ruleset_registry();
        let validated_vault_path = RelativeVaultPath::parse(relative_path)?;
        let absolute_path = snapshot
            .files
            .resolve_contained_file(&validated_vault_path)?;
        let validated_input = RelativeNomPath::parse(validated_vault_path.as_str())?;
        let validated = snapshot
            .files
            .canonical_relative_path(&absolute_path)
            .and_then(|canonical| RelativeNomPath::parse(&canonical).ok())
            .unwrap_or(validated_input);
        let raw_nom = FileStore::read_bounded_nom_at(&absolute_path)?;
        let size_bytes = u64::try_from(raw_nom.len()).unwrap_or(u64::MAX);

        let file = match parse_nom_base_str(&raw_nom) {
            Ok(parsed) => parsed,
            Err(nom_error) => {
                let diagnostic = build_nom_base_diagnostic(&raw_nom, &nom_error);
                return Ok(build_invalid_nom_response(
                    &validated, raw_nom, size_bytes, diagnostic,
                ));
            }
        };

        match snapshot.read_pool.acquire() {
            Ok((connection, wait)) => {
                self.record_wait(wait);
                let index = connection.index()?;
                if let Some(diagnostic) = check_duplicate_entity_id_read_only(
                    &snapshot.files,
                    index,
                    Some(&validated),
                    &raw_nom,
                    &file,
                )? {
                    return Ok(build_invalid_nom_response(
                        &validated, raw_nom, size_bytes, diagnostic,
                    ));
                }
                let detail = assemble_entity_detail_read_only(
                    index,
                    connection.health_status(),
                    &validated,
                    raw_nom,
                    file,
                    &rulesets,
                )?;
                Ok(OpenedVaultFile::NomEntity {
                    detail: Box::new(detail),
                    relative_path: validated.as_str().to_owned(),
                })
            }
            Err(CoreError::IndexDegraded) => {
                let (health, wait) = snapshot.read_pool.health_snapshot()?;
                self.record_wait(wait);
                let validation = validate(&file, &rulesets);
                let detail = assemble_entity_detail_degraded(
                    &validated,
                    raw_nom,
                    file,
                    validation,
                    health.status,
                );
                Ok(OpenedVaultFile::NomEntity {
                    detail: Box::new(detail),
                    relative_path: validated.as_str().to_owned(),
                })
            }
            Err(error) => Err(error),
        }
    }

    /// Executes a structured, schema-aware [`VaultQuery`] over a WAL read-only connection,
    /// rejecting [`IndexHealthStatus::Degraded`] and [`IndexHealthStatus::Rebuilding`] with
    /// [`CoreError::IndexDegraded`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the index is degraded or rebuilding, the query
    /// is invalid or exceeds limits, or the `SQLite` query fails.
    pub fn query_vault(&self, query: &VaultQuery) -> Result<QueryResult, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let trace_span = snapshot
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let rulesets = self.ruleset_registry();
        let (connection, wait) = snapshot.read_pool.acquire()?;
        self.record_wait(wait);
        let health_status = connection.health_status();
        if matches!(
            health_status,
            IndexHealthStatus::Degraded | IndexHealthStatus::Rebuilding
        ) {
            return Err(CoreError::IndexDegraded);
        }
        let result = connection
            .index()?
            .execute_vault_query(query, &rulesets, health_status)?;
        if let (Some(queue), Some(span)) = (snapshot.log_queue.as_ref(), trace_span) {
            let item_count = result.items.len();
            let total_count = result.total_count;
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "read.query_vault",
                    None,
                    |fields| {
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("items".to_owned(), item_count.to_string());
                        fields.insert("total_count".to_owned(), total_count.to_string());
                    },
                );
            });
        }
        Ok(result)
    }

    /// Resolves and verifies a self-contained handle to an existing regular vault file for off-lock I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_handle(
        &self,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        ResolvedVaultFileHandle::resolve_from_files(&snapshot.files, relative_path)
    }

    /// Returns an immutable snapshot of the currently active compiled `STRAT-RULESET 0.5.0` registry.
    #[must_use]
    pub fn ruleset_registry(&self) -> Arc<CompiledRegistry> {
        let wait_started = Instant::now();
        let guard = read_unpoisoned(&self.handle.state.rulesets);
        self.record_wait(wait_started.elapsed());
        Arc::clone(&guard)
    }

    /// Returns the cumulative synchronization wait time (in nanoseconds) recorded during this session.
    #[must_use]
    pub fn sync_wait_ns(&self) -> u64 {
        self.sync_wait_ns.get()
    }

    /// Returns the active vault lifecycle epoch captured in the current read snapshot, or `None`
    /// when no vault is open.
    #[must_use]
    pub fn vault_epoch(&self) -> Option<u64> {
        self.active_vault_snapshot()
            .ok()
            .map(|snapshot| snapshot.vault_epoch)
    }

    /// Validates raw `.nom` text against Layer 1 grammar, vault ID uniqueness, active Layer 2
    /// rulesets, and isolated `ruleset` authoring checks without disk writes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `relative_path` is invalid, or index lookup fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<RawNomValidation, CoreError> {
        let snapshot = self.active_vault_snapshot()?;
        let rulesets = self.ruleset_registry();
        let validated_path = match relative_path {
            Some(raw_path) => {
                let parsed = RelativeNomPath::parse(raw_path)?;
                snapshot.files.ensure_file_not_excluded(parsed.as_str())?;
                Some(parsed)
            }
            None => None,
        };
        let file = match parse_nom_base_str(raw_source) {
            Ok(parsed) => parsed,
            Err(nom_error) => {
                return Ok(RawNomValidation {
                    diagnostic: Some(build_nom_base_diagnostic(raw_source, &nom_error)),
                    ruleset_errors: Vec::new(),
                    valid: false,
                    validation: None,
                });
            }
        };

        match snapshot.read_pool.acquire() {
            Ok((connection, wait)) => {
                self.record_wait(wait);
                let index = connection.index()?;
                if let Some(diagnostic) = check_duplicate_entity_id_read_only(
                    &snapshot.files,
                    index,
                    validated_path.as_ref(),
                    raw_source,
                    &file,
                )? {
                    return Ok(RawNomValidation {
                        diagnostic: Some(diagnostic),
                        ruleset_errors: Vec::new(),
                        valid: false,
                        validation: None,
                    });
                }
            }
            Err(CoreError::IndexDegraded) => {}
            Err(error) => return Err(error),
        }

        let validation = validate(&file, &rulesets);
        let ruleset_errors = collect_ruleset_authoring_errors(&file);
        Ok(RawNomValidation {
            diagnostic: None,
            ruleset_errors,
            valid: true,
            validation: Some(validation),
        })
    }

    /// Clones the currently active [`VaultReadSnapshot`] in nanoseconds without holding the slot
    /// across any I/O.
    fn active_vault_snapshot(&self) -> Result<Arc<VaultReadSnapshot>, CoreError> {
        let wait_started = Instant::now();
        let guard = read_unpoisoned(&self.handle.state.active_vault);
        self.record_wait(wait_started.elapsed());
        let snapshot = guard.as_ref().map(Arc::clone);
        drop(guard);
        snapshot.ok_or(CoreError::VaultNotOpen)
    }

    /// Accumulates one synchronization wait duration into `sync_wait_ns`.
    fn record_wait(&self, duration: Duration) {
        let nanos = u64::try_from(duration.as_nanos()).unwrap_or(u64::MAX);
        self.sync_wait_ns
            .set(self.sync_wait_ns.get().saturating_add(nanos));
    }
}

/// Internal shared pointer slots behind [`CoreReadHandle`].
struct CoreReadState {
    active_vault: RwLock<Option<Arc<VaultReadSnapshot>>>,
    rulesets: RwLock<Arc<CompiledRegistry>>,
    vault_epoch: AtomicU64,
}

/// Immutable per-open-vault read snapshot cloned by parallel readers without acquiring `CoreApi`.
struct VaultReadSnapshot {
    files: Arc<FileStore>,
    log_queue: Option<DeferredLogQueue>,
    read_pool: Arc<IndexReadPool>,
    vault_epoch: u64,
}

/// Assembles a complete [`EntityDetail`] from a read-only WAL index connection and parsed AST.
fn assemble_entity_detail_read_only(
    index: &ReadOnlyVaultIndex,
    index_status: IndexHealthStatus,
    relative_path: &RelativeNomPath,
    raw_nom: String,
    file: FileNode,
    registry: &CompiledRegistry,
) -> Result<EntityDetail, CoreError> {
    let validation = validate(&file, registry);
    let (backlinks, outgoing_links, mut stats) = index.with_read_snapshot(|snapshot_index| {
        let backlinks = snapshot_index.get_backlinks(&file.entity.id)?;
        let outgoing_links = snapshot_index.get_outgoing_links(&file.entity.id)?;
        let stats = snapshot_index.get_stats()?;
        Ok((backlinks, outgoing_links, stats))
    })?;
    stats.index_status = index_status;
    let ruleset_errors = collect_ruleset_authoring_errors(&file);
    let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
    Ok(EntityDetail {
        backlinks,
        file,
        index_status,
        outgoing_links,
        raw_nom,
        relative_path: relative_path.as_str().to_owned(),
        revision,
        ruleset_errors,
        stats,
        title: relative_path.title().to_owned(),
        validation,
    })
}

/// Builds a degraded [`VaultSnapshot`] containing live disk files and folders alongside empty
/// indexed entities so `.nom` files remain directly accessible without crashing the vault view.
fn build_degraded_vault_snapshot(
    files_store: &FileStore,
    index_health: IndexHealthSnapshot,
) -> Result<VaultSnapshot, CoreError> {
    let empty_meta = HashMap::new();
    let (files, folders) = files_store.discover_files_and_folders(&empty_meta)?;
    let stats = IndexStats {
        index_status: IndexHealthStatus::Degraded,
        ..IndexStats::default()
    };
    Ok(VaultSnapshot {
        entities: Vec::new(),
        files,
        folders,
        index_health,
        stats,
        vault_path: files_store.vault_path().as_str().to_owned(),
    })
}

/// Constructs an [`OpenedVaultFile::InvalidNom`] response with canonical `sha256:` content revision.
fn build_invalid_nom_response(
    relative_path: &RelativeNomPath,
    raw_nom: String,
    size_bytes: u64,
    diagnostic: NomDiagnostic,
) -> OpenedVaultFile {
    let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
    OpenedVaultFile::InvalidNom {
        diagnostic,
        file_name: extract_file_name(relative_path.as_str()),
        raw_nom,
        relative_path: relative_path.as_str().to_owned(),
        revision,
        size_bytes,
        title: relative_path.title().to_owned(),
    }
}

/// Checks whether `file.entity.id` collides with another distinct live `.nom` file on disk.
fn check_duplicate_entity_id_read_only(
    files: &FileStore,
    index: &ReadOnlyVaultIndex,
    relative_path: Option<&RelativeNomPath>,
    raw_source: &str,
    file: &FileNode,
) -> Result<Option<NomDiagnostic>, CoreError> {
    match index.find_relative_path(&file.entity.id) {
        Ok(Some(existing_path)) => {
            let same_file = relative_path.is_some_and(|current| current == &existing_path);
            if same_file
                || !has_live_duplicate_nom_on_disk(
                    files,
                    &existing_path,
                    relative_path,
                    &file.entity.id,
                )
            {
                return Ok(None);
            }
            let id_span =
                find_entity_id_span(raw_source, file.entity.location().line, &file.entity.id);
            Ok(Some(build_nom_diagnostic(
                raw_source,
                &CoreError::DuplicateEntityId,
                id_span,
            )))
        }
        Ok(None) | Err(CoreError::IndexDegraded) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Returns true when `error` represents a missing file on disk (for example after concurrent delete/move).
fn is_not_found_error(error: &CoreError) -> bool {
    match error {
        CoreError::FileNotFound => true,
        CoreError::Io(io_error) => io_error.kind() == ErrorKind::NotFound,
        _ => false,
    }
}

/// Resolves and reads a bounded `.nom` file from `files` at `relative_path`.
fn read_nom_for_entity(
    files: &FileStore,
    relative_path: &RelativeNomPath,
) -> Result<String, CoreError> {
    let absolute_path = files.resolve_contained_nom_file(relative_path)?;
    FileStore::read_bounded_nom_at(&absolute_path)
}

/// Acquires an `RwLock` read guard, recovering the inner guard if poisoned.
fn read_unpoisoned<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    match lock.read() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Acquires an `RwLock` write guard, recovering the inner guard if poisoned.
fn write_unpoisoned<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    match lock.write() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detached_read_handle_returns_vault_not_open_and_empty_rulesets() {
        let handle = CoreReadHandle::new();
        assert!(handle.ruleset_registry().is_empty());
        assert!(matches!(
            handle.get_index_health(),
            Err(CoreError::VaultNotOpen)
        ));
        assert!(matches!(
            handle.list_entities(&EntityFilter::default()),
            Err(CoreError::VaultNotOpen)
        ));
        assert!(matches!(
            handle.query_vault(&VaultQuery::default()),
            Err(CoreError::VaultNotOpen)
        ));
        assert!(matches!(
            handle.list_folders(),
            Err(CoreError::VaultNotOpen)
        ));
        assert!(matches!(
            handle.list_vault_files(),
            Err(CoreError::VaultNotOpen)
        ));
        assert!(matches!(
            handle.get_entity("4aLpHa0001"),
            Err(CoreError::VaultNotOpen)
        ));
        assert!(matches!(
            handle.get_entity("bad-id"),
            Err(CoreError::InvalidIdentifier)
        ));
        assert_eq!(handle.current_vault_epoch(), 0);
        assert_eq!(handle.vault_epoch(), None);

        handle.publish_vault_epoch(3);
        assert_eq!(handle.current_vault_epoch(), 3);
        handle.clear_active_vault();
        assert_eq!(
            handle.current_vault_epoch(),
            3,
            "clear_active_vault must preserve monotonic vault_epoch"
        );
    }
}
