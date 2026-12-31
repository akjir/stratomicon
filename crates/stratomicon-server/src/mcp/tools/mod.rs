// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind MCP `2026-07-28` tool schema catalog and tool execution dispatch over [`ServerState`].
//!
//! Privileged user trust mutations (`set_global_wasm_enabled`, `set_plugin_wasm_approval`,
//! `set_plugin_host_permissions`, plugin enablement, external plugin policy, and settings writes)
//! are intentionally excluded from the MCP tool surface so AI agents cannot weaken host trust boundaries.

mod executors;
mod schemas;
mod validation;

use std::time::Instant;

use serde_json::Value as JsonValue;
use stratomicon_core::{LogLevel, LogSubsystem};

use crate::error::{McpRpcError, JSONRPC_INVALID_PARAMS};
use crate::state::ServerState;

pub(crate) use self::schemas::list_tool_definitions;

/// Executes one named MCP tool against [`ServerState`] and returns a `CallToolResult` JSON value.
///
/// Unknown tool names return `Err(McpRpcError { code: JSONRPC_INVALID_PARAMS, .. })`. Domain
/// and argument validation failures for known tools return `Ok(CallToolResult { isError: true, ... })`.
pub(crate) fn call_tool(
    state: &ServerState,
    tool_name: &str,
    arguments: JsonValue,
) -> Result<JsonValue, McpRpcError> {
    let started_at = Instant::now();
    let mcp_state = state.as_mcp();
    let outcome = match tool_name {
        "append_block" => executors::execute_append_block(&mcp_state, arguments),
        "begin_change_group" => executors::execute_begin_change_group(&mcp_state, arguments),
        "cancel_change_group" => executors::execute_cancel_change_group(&mcp_state, arguments),
        "create_entity" => executors::execute_create_entity(&mcp_state, arguments),
        "create_folder" => executors::execute_create_folder(&mcp_state, arguments),
        "delete_block" => executors::execute_delete_block(&mcp_state, arguments),
        "delete_entity" => executors::execute_delete_entity(&mcp_state, arguments),
        "finish_change_group" => executors::execute_finish_change_group(&mcp_state, arguments),
        "get_active_schema" => executors::execute_get_active_schema(&mcp_state, &arguments),
        "get_change_group" => executors::execute_get_change_group(&mcp_state, arguments),
        "get_entity" => executors::execute_get_entity(&mcp_state, arguments),
        "get_file_preview" => executors::execute_get_file_preview(&mcp_state, arguments),
        "get_history_snapshot" => executors::execute_get_history_snapshot(&mcp_state, arguments),
        "get_index_health" => executors::execute_get_index_health(&mcp_state, &arguments),
        "get_link_graph" => executors::execute_get_link_graph(&mcp_state, arguments),
        "get_runtime_status" => executors::execute_get_runtime_status(&mcp_state, &arguments),
        "get_settings" => executors::execute_get_settings(&mcp_state, &arguments),
        "get_sync_conflict" => executors::execute_get_sync_conflict(&mcp_state, arguments),
        "get_sync_rules_for" => executors::execute_get_sync_rules_for(&mcp_state, arguments),
        "get_sync_status" => executors::execute_get_sync_status(&mcp_state, &arguments),
        "get_vault_file_tags" => executors::execute_get_vault_file_tags(&mcp_state, arguments),
        "insert_block_after" => executors::execute_insert_block_after(&mcp_state, arguments),
        "invoke_plugin_command" => executors::execute_invoke_plugin_command(&mcp_state, arguments),
        "list_document_history" => executors::execute_list_document_history(&mcp_state, arguments),
        "list_entities" => executors::execute_list_entities(&mcp_state, arguments),
        "list_folders" => executors::execute_list_folders(&mcp_state, &arguments),
        "list_plugins" => executors::execute_list_plugins(&mcp_state, &arguments),
        "list_sync_conflicts" => executors::execute_list_sync_conflicts(&mcp_state, &arguments),
        "list_vault_file_tags" => executors::execute_list_vault_file_tags(&mcp_state, arguments),
        "list_vault_files" => executors::execute_list_vault_files(&mcp_state, arguments),
        "move_block" => executors::execute_move_block(&mcp_state, arguments),
        "move_entity" => executors::execute_move_entity(&mcp_state, arguments),
        "move_vault_file" => executors::execute_move_vault_file(&mcp_state, arguments),
        "open_vault" => executors::execute_open_vault(&mcp_state, arguments),
        "open_vault_file" => executors::execute_open_vault_file(&mcp_state, arguments),
        "query_vault" => executors::execute_query_vault(&mcp_state, arguments),
        "rebuild_index" => executors::execute_rebuild_index(&mcp_state, &arguments),
        "remove_entity_field" => executors::execute_remove_entity_field(&mcp_state, arguments),
        "rename_folder" => executors::execute_rename_folder(&mcp_state, arguments),
        "repair_index" => executors::execute_repair_index(&mcp_state, arguments),
        "restore_document_version" => executors::execute_restore_version(&mcp_state, arguments),
        "save_entity" => executors::execute_save_entity(&mcp_state, arguments),
        "save_raw_nom" => executors::execute_save_raw_nom(&mcp_state, arguments),
        "save_raw_text_file" => executors::execute_save_raw_text_file(&mcp_state, arguments),
        "set_entity_field" => executors::execute_set_entity_field(&mcp_state, arguments),
        "set_vault_file_tags" => executors::execute_set_vault_file_tags(&mcp_state, arguments),
        "update_block" => executors::execute_update_block(&mcp_state, arguments),
        _ => {
            let _ = state.core().log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Mcp,
                "mcp.tool.not_found",
                None,
                |fields| {
                    fields.insert("tool".to_owned(), tool_name.to_owned());
                },
            );
            return Err(McpRpcError::new(
                JSONRPC_INVALID_PARAMS,
                "Requested MCP tool was not found.",
            ));
        }
    };

    let duration_ms = u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
    Ok(match outcome {
        Ok(structured) => {
            let _ = state.core().log_event_lazy(
                LogLevel::Debug,
                LogSubsystem::Mcp,
                "mcp.tool.called",
                None,
                |fields| {
                    fields.insert("duration_ms".to_owned(), duration_ms.to_string());
                    fields.insert("tool".to_owned(), tool_name.to_owned());
                },
            );
            executors::tool_success(tool_name, structured)
        }
        Err(error) => {
            let error_code = error.code();
            let _ = state.core().log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Mcp,
                "mcp.tool.failed",
                None,
                |fields| {
                    fields.insert("duration_ms".to_owned(), duration_ms.to_string());
                    fields.insert("error_code".to_owned(), error_code.to_owned());
                    fields.insert("tool".to_owned(), tool_name.to_owned());
                },
            );
            executors::tool_error(&error)
        }
    })
}
