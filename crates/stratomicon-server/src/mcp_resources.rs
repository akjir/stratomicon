// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! MCP resource (`stratomicon://`), resource template, and prompt handlers.

use serde_json::{json, Value as JsonValue};

use crate::dto::{DocumentFilterDto, OpenedVaultFileDto};
use crate::error::{JSONRPC_INVALID_PARAMS, MCP_RESOURCE_NOT_FOUND};
use crate::security::percent_decode_relative_path;
use crate::state::ServerState;

/// Maximum number of indexed `.nom` documents enumerated in a single `resources/list` response.
const MAX_LISTED_DOCUMENT_RESOURCES: usize = 200;

/// URI scheme prefix for all Stratomicon MCP resources.
const RESOURCE_URI_PREFIX: &str = "stratomicon://";

/// Resolves one named MCP prompt with optional arguments.
pub(crate) fn get_prompt(
    state: &ServerState,
    prompt_name: &str,
    arguments: Option<&JsonValue>,
) -> Result<JsonValue, (i64, String)> {
    match prompt_name {
        "summarize_document" => resolve_summarize_document_prompt(state, arguments),
        "draft_nom_document" => resolve_draft_nom_prompt(state, arguments),
        _ => Err((
            JSONRPC_INVALID_PARAMS,
            "Requested MCP prompt was not found.".to_owned(),
        )),
    }
}

/// Returns the catalog of available MCP prompts.
#[must_use]
pub(crate) fn list_prompts() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "summarize_document",
            "description": "Load a .nom document and its interlink context to produce a concise factual summary.",
            "arguments": [
                {
                    "name": "document_id",
                    "description": "Stable path-independent .nom document identifier.",
                    "required": true
                }
            ]
        }),
        json!({
            "name": "draft_nom_document",
            "description": "Generate valid Draft v0.1 .nom syntax for a new note or template.",
            "arguments": [
                {
                    "name": "title",
                    "description": "Document filename stem (stored as the .nom filename without .nom; never as a title directive inside the file).",
                    "required": true
                },
                {
                    "name": "kind",
                    "description": "Document kind: note or template (defaults to note).",
                    "required": false
                },
                {
                    "name": "template_id",
                    "description": "Optional existing template document ID to reference.",
                    "required": false
                }
            ]
        }),
    ]
}

/// Returns static resource templates supported by `resources/read`.
#[must_use]
pub(crate) fn list_resource_templates() -> Vec<JsonValue> {
    vec![
        json!({
            "uriTemplate": "stratomicon://documents/{document_id}",
            "name": "Canonical .nom document source",
            "description": "Exact plain-text .nom file content addressed by path-independent document ID.",
            "mimeType": "text/plain"
        }),
        json!({
            "uriTemplate": "stratomicon://documents/{document_id}/detail",
            "name": "Resolved .nom document JSON",
            "description": "Structured blocks, outgoing interlinks, incoming backlinks, and live SQLite query results.",
            "mimeType": "application/json"
        }),
        json!({
            "uriTemplate": "stratomicon://files/{relative_path}",
            "name": "Vault file view",
            "description": "Classified vault file text content or metadata.",
            "mimeType": "text/plain"
        }),
    ]
}

/// Lists concrete MCP resources including runtime status, plugins, and open vault documents.
#[must_use]
pub(crate) fn list_resources(state: &ServerState) -> Vec<JsonValue> {
    let mut resources = vec![
        json!({
            "uri": "stratomicon://config",
            "name": "Configuration (config.nom)",
            "description": "Canonical plain-text config.nom with per-module and per-plugin options.",
            "mimeType": "text/plain"
        }),
        json!({
            "uri": "stratomicon://runtime/status",
            "name": "Runtime status",
            "description": "Active Stratomicon core metadata, health, and vault path.",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "stratomicon://plugins",
            "name": "Loaded plugins",
            "description": "Loaded core and external plugin descriptors with risk levels and commands.",
            "mimeType": "application/json"
        }),
    ];

    let filter = DocumentFilterDto {
        limit: Some(MAX_LISTED_DOCUMENT_RESOURCES),
        ..DocumentFilterDto::default()
    };
    if let Ok(documents) = state.list_documents(filter) {
        for document in documents {
            resources.push(json!({
                "uri": format!("stratomicon://documents/{}", document.id),
                "name": document.title_plain,
                "description": format!("{} ({})", document.relative_path, document.kind),
                "mimeType": "text/plain"
            }));
        }
    }

    resources
}

/// Reads a single `stratomicon://` resource URI and returns MCP resource contents.
pub(crate) fn read_resource(
    state: &ServerState,
    uri: &str,
) -> Result<Vec<JsonValue>, (i64, String)> {
    let Some(remainder) = uri.strip_prefix(RESOURCE_URI_PREFIX) else {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Resource URI must use the stratomicon:// scheme.".to_owned(),
        ));
    };

    if remainder == "config" {
        let config = state
            .get_config()
            .map_err(|error| (MCP_RESOURCE_NOT_FOUND, error.sanitized_message()))?;
        return Ok(vec![json!({
            "uri": uri,
            "mimeType": "text/plain",
            "text": config.raw_nom
        })]);
    }

    if remainder == "runtime/status" {
        let status = state
            .get_runtime_status()
            .map_err(|error| (MCP_RESOURCE_NOT_FOUND, error.sanitized_message()))?;
        return ok_json_resource(uri, &status);
    }

    if remainder == "plugins" {
        let plugins = state
            .list_plugins()
            .map_err(|error| (MCP_RESOURCE_NOT_FOUND, error.sanitized_message()))?;
        return ok_json_resource(uri, &plugins);
    }

    if let Some(doc_part) = remainder.strip_prefix("documents/") {
        return read_document_resource(state, uri, doc_part);
    }

    if let Some(raw_file_path) = remainder.strip_prefix("files/") {
        return read_file_resource(state, uri, raw_file_path);
    }

    Err((
        MCP_RESOURCE_NOT_FOUND,
        "Requested Stratomicon resource URI was not found.".to_owned(),
    ))
}

/// Extracts a string argument from an optional JSON arguments object.
fn get_string_arg<'a>(arguments: Option<&'a JsonValue>, key: &str) -> Option<&'a str> {
    arguments
        .and_then(JsonValue::as_object)
        .and_then(|object| object.get(key))
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Formats a serializable value as an `application/json` MCP resource entry.
fn ok_json_resource<T: serde::Serialize>(
    uri: &str,
    value: &T,
) -> Result<Vec<JsonValue>, (i64, String)> {
    let text = serde_json::to_string_pretty(value).map_err(|_| {
        (
            MCP_RESOURCE_NOT_FOUND,
            "Resource serialization failed.".to_owned(),
        )
    })?;
    Ok(vec![json!({
        "uri": uri,
        "mimeType": "application/json",
        "text": text
    })])
}

/// Reads either `stratomicon://documents/<id>` (`.nom` text) or `stratomicon://documents/<id>/detail` (JSON).
fn read_document_resource(
    state: &ServerState,
    uri: &str,
    doc_part: &str,
) -> Result<Vec<JsonValue>, (i64, String)> {
    let (raw_id, as_detail) = if let Some(prefix) = doc_part.strip_suffix("/detail") {
        (prefix, true)
    } else {
        (doc_part, false)
    };
    let document_id = percent_decode_relative_path(raw_id)
        .map_err(|error| (JSONRPC_INVALID_PARAMS, error.sanitized_message()))?;
    let detail = state
        .get_document(&document_id)
        .map_err(|error| (MCP_RESOURCE_NOT_FOUND, error.sanitized_message()))?;

    if as_detail {
        ok_json_resource(uri, &detail)
    } else {
        Ok(vec![json!({
            "uri": uri,
            "mimeType": "text/plain",
            "text": detail.raw_nom
        })])
    }
}

/// Reads a classified vault file resource at `stratomicon://files/<relative_path>`.
fn read_file_resource(
    state: &ServerState,
    uri: &str,
    raw_file_path: &str,
) -> Result<Vec<JsonValue>, (i64, String)> {
    let relative_path = percent_decode_relative_path(raw_file_path)
        .map_err(|error| (JSONRPC_INVALID_PARAMS, error.sanitized_message()))?;
    let opened = state
        .open_vault_file(&relative_path, None)
        .map_err(|error| (MCP_RESOURCE_NOT_FOUND, error.sanitized_message()))?;

    match opened {
        OpenedVaultFileDto::NativeNom { detail, .. } => Ok(vec![json!({
            "uri": uri,
            "mimeType": "text/plain",
            "text": detail.raw_nom
        })]),
        OpenedVaultFileDto::RawText { content, .. } => Ok(vec![json!({
            "uri": uri,
            "mimeType": "text/plain",
            "text": content
        })]),
        OpenedVaultFileDto::BinaryUnsupported { .. }
        | OpenedVaultFileDto::ExternalOpen { .. }
        | OpenedVaultFileDto::InvalidNom { .. }
        | OpenedVaultFileDto::PluginHandled { .. } => ok_json_resource(uri, &opened),
    }
}

/// Resolves the `draft_nom_document` MCP prompt with `.nom` syntax guidance.
fn resolve_draft_nom_prompt(
    state: &ServerState,
    arguments: Option<&JsonValue>,
) -> Result<JsonValue, (i64, String)> {
    let Some(title) = get_string_arg(arguments, "title") else {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Prompt draft_nom_document requires a non-empty title argument.".to_owned(),
        ));
    };
    let kind = get_string_arg(arguments, "kind").unwrap_or("note");
    if kind != "note" && kind != "template" {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Prompt argument kind must be note or template.".to_owned(),
        ));
    }

    let template_section = if let Some(template_id) = get_string_arg(arguments, "template_id") {
        let template_detail = state
            .get_document(template_id)
            .map_err(|error| (MCP_RESOURCE_NOT_FOUND, error.sanitized_message()))?;
        format!(
            "\nReference template `{template_id}`:\n```nom\n{}\n```",
            template_detail.raw_nom
        )
    } else {
        String::new()
    };

    let prompt_text = format!(
        "Draft a valid Stratomicon Draft v0.1 .nom {kind} for file \"{title}.nom\".\n\
         Rules: lowercase ASCII IDs [a-z0-9][a-z0-9_-]*, brace blocks with newline-terminated directives and no semicolons (`document \"id\" {{` / `kind \"{kind}\"` / `block \"blk-1\" text {{ body \"...\" }}` / `}}`), document title comes from the `.nom` filename stem (omit any `title` directive), minimal inline formatting (**bold**, *italic*, `code`, [[doc-id#block-id|label]]).{template_section}"
    );

    Ok(json!({
        "description": "Draft a canonical Stratomicon .nom document.",
        "messages": [
            {
                "role": "user",
                "content": {
                    "type": "text",
                    "text": prompt_text
                }
            }
        ]
    }))
}

/// Resolves the `summarize_document` MCP prompt by loading the document and graph metadata.
fn resolve_summarize_document_prompt(
    state: &ServerState,
    arguments: Option<&JsonValue>,
) -> Result<JsonValue, (i64, String)> {
    let Some(document_id) = get_string_arg(arguments, "document_id") else {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Prompt summarize_document requires a non-empty document_id argument.".to_owned(),
        ));
    };
    let detail = state
        .get_document(document_id)
        .map_err(|error| (MCP_RESOURCE_NOT_FOUND, error.sanitized_message()))?;

    let prompt_text = format!(
        "Summarize Stratomicon document `{}` ({}) concisely.\n\
         Outgoing links: {}\n\
         Incoming backlinks: {}\n\n\
         Canonical .nom source:\n```nom\n{}\n```",
        detail.document.id,
        detail.relative_path,
        detail.outgoing_links.len(),
        detail.backlinks.len(),
        detail.raw_nom
    );

    Ok(json!({
        "description": format!("Summarize document {}", detail.document.id),
        "messages": [
            {
                "role": "user",
                "content": {
                    "type": "text",
                    "text": prompt_text
                }
            }
        ]
    }))
}
