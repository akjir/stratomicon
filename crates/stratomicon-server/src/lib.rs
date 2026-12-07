// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! HTTP API and Model Context Protocol (MCP) server wrapping `stratomicon-core`'s [`stratomicon_core::CoreApi`].

#![forbid(unsafe_code)]

pub mod config;
pub mod error;
mod events;
mod http;
mod mcp;
pub mod security;
mod state;
mod stdio;

pub use stratomicon_protocol::{CoreEventDto, CoreEventEnvelopeDto};

pub use crate::config::{
    CliParseOutcome, ServerConfig, TransportMode, DEFAULT_BIND_ADDRESS, MAX_AUTH_TOKEN_BYTES,
};
pub use crate::error::ServerError;
pub use crate::http::{
    build_router, run_http_server, spawn_http_server, RunningServerHandle, MAX_HTTP_BODY_BYTES,
};
pub use crate::mcp::{
    handle_mcp_raw_message, handle_mcp_value, McpOutcome, MAX_MCP_BATCH_SIZE,
    MAX_MCP_MESSAGE_BYTES, MCP_PROTOCOL_VERSION,
};
pub use crate::state::{ServerHostMode, ServerState, MAX_MCP_SESSIONS, MAX_SSE_CONNECTIONS};
pub use crate::stdio::{run_stdio_loop, run_stdio_server};
