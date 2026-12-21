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
    api_token_from_env, parse_loopback_bind_address, validate_auth_token, CliParseOutcome,
    ServerConfig, TransportMode, DEFAULT_BIND_ADDRESS, MAX_AUTH_TOKEN_BYTES,
};
pub use crate::error::ServerError;
pub use crate::http::{
    build_router, run_http_server, spawn_http_server, RunningServerHandle, MAX_HTTP_BODY_BYTES,
};
pub use crate::mcp::{
    handle_mcp_http_message, handle_mcp_raw_message, handle_mcp_value, McpHttpHeaderContext,
    McpOutcome, MAX_MCP_HEADER_VALUE_BYTES, MAX_MCP_MESSAGE_BYTES, MAX_MCP_META_ENTRIES,
    MAX_MCP_META_KEY_BYTES, MCP_PROTOCOL_VERSION,
};
pub use crate::state::{ServerHostMode, ServerState, MAX_SSE_CONNECTIONS};
pub use crate::stdio::{run_stdio_loop, run_stdio_server};
