// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unified integration test binary for `stratomicon-server`.

#![forbid(unsafe_code)]

mod api_contract_parity;
mod concurrency_conflicts;
mod history_transport;
mod http_api;
mod image_tags_transport;
mod mcp_block_ops_and_change_groups;
mod mcp_conformance_2026_07_28;
mod mcp_efficiency_and_hardening;
mod mcp_protocol;
mod pagination_telemetry;
mod query_transport;
mod reactive_events;
mod sync_conflict_transport;
mod thumbnails_transport;
mod vault_exclusions;
