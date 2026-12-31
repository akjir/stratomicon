// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal, entity-blind disposable `SQLite` index layer (`INDEX_SCHEMA_VERSION = 9`),
//! encapsulated behind [`IndexService`] with separated read and write paths and off-lock
//! staging rebuild handles.

mod extract;
mod file_tags_index;
mod fingerprint;
mod graph;
mod ledger;
mod query;
mod query_engine_exec;
mod read_pool;
mod rebuild;
mod schema;
mod service;
mod store;
mod sync;

pub use self::graph::{
    LinkGraph, LinkGraphDirection, LinkGraphEdge, LinkGraphNode, LinkGraphRequest,
    LinkGraphUnresolvedLink, DEFAULT_GRAPH_LOCAL_HOPS, DEFAULT_GRAPH_MAX_NODES, MAX_GRAPH_EDGES,
    MAX_GRAPH_HOPS, MAX_GRAPH_NODES, MAX_GRAPH_SELECT_FIELDS, MAX_GRAPH_UNRESOLVED_LINKS,
};
pub use self::rebuild::{BuiltIndexRebuild, PreparedIndexRebuild};
pub use self::schema::{
    EntityFilter, EntityPage, MAX_INDEXED_BLOCK_FIELDS_PER_FILE, MAX_INDEXED_ENTITY_FIELDS,
    MAX_INDEXED_LINKS_PER_FILE, MAX_INDEXED_VALUE_BYTES, MAX_SEARCH_RESULTS, MAX_VAULT_FILES,
};
pub use self::service::IndexRepairReport;

pub(crate) use self::extract::prepare_entity_rows;
pub(crate) use self::ledger::{sanitize_index_error, IndexHealthTracker, PendingCommitToken};
pub(crate) use self::read_pool::{IndexReadPool, VaultReadCheckout};
pub(crate) use self::rebuild::cleanup_index_runtime_files;
pub(crate) use self::schema::{
    encode_offset_cursor, resolve_pagination_offset, EntityPathMetadata, PreparedEntityRows,
};
pub(crate) use self::service::{IndexService, StartupRecoveryOutcome};
pub(crate) use self::store::{is_structural_sqlite_error, ReadOnlyVaultIndex};
