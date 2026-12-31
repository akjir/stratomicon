// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unified integration test binary for `stratomicon-core`.

#![forbid(unsafe_code)]

mod api_cache;
mod api_config_logs;
mod api_entities;
mod api_files;
mod api_graph;
mod api_pagination;
mod api_plugins;
mod api_vault;
mod api_workspace_state;
mod block_patches_and_change_groups;
mod common;
mod concurrency_conflicts;
mod crash_recovery;
mod declarative_views;
mod entity_conformance;
mod image_tags;
mod index_consistency;
mod mutation_pipeline;
mod occ_revisions;
mod parallel_reads;
mod plugin_secrets;
mod query_engine;
mod ruleset_conformance;
mod settings_store;
mod settings_sync;
mod state_events;
mod sync_conflict_resolution;
mod sync_simulator;
mod thumbnails;
mod vault_exclusions;
mod version_history;
#[cfg(test)]
mod webdav_server;
mod webdav_sync;
