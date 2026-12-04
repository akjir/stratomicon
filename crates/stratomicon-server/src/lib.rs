// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! HTTP API and Model Context Protocol (MCP) server wrapping `stratomicon-core`'s [`CoreApi`].

#![forbid(unsafe_code)]

pub mod config;
pub mod dto;
pub mod error;
pub mod events;
pub mod http;
pub mod mcp;
mod mcp_resources;
mod mcp_tools;
pub mod security;
pub mod state;
pub mod stdio;

pub use crate::config::{ServerConfig, TransportMode, DEFAULT_BIND_ADDRESS, MAX_AUTH_TOKEN_BYTES};
pub use crate::error::ServerError;
pub use crate::events::{CoreEventDto, CoreEventEnvelopeDto};
pub use crate::http::{
    build_router, run_http_server, spawn_http_server, RunningServerHandle, MAX_HTTP_BODY_BYTES,
};
pub use crate::mcp::{
    handle_mcp_raw_message, handle_mcp_value, McpOutcome, MAX_MCP_BATCH_SIZE,
    MAX_MCP_MESSAGE_BYTES, MCP_PROTOCOL_VERSION,
};
pub use crate::state::{ServerHostMode, ServerState, MAX_MCP_SESSIONS};
pub use crate::stdio::{run_stdio_loop, run_stdio_server};
