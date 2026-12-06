// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind MCP resource (`stratomicon://`), resource template, and prompt handlers.

use serde_json::{json, Value as JsonValue};
use stratomicon_protocol::{EntityFilterDto, OpenedVaultFileDto};

use crate::error::{ServerError, JSONRPC_INVALID_PARAMS, MCP_RESOURCE_NOT_FOUND};
use crate::security::percent_decode_relative_path;
use crate::state::ServerState;

/// Maximum number of indexed `.nom` entities enumerated in a single `resources/list` response.
const MAX_LISTED_ENTITY_RESOURCES: usize = 200;

/// URI scheme prefix for all Stratomicon MCP resources.
const RESOURCE_URI_PREFIX: &str = "stratomicon://";

/// Resolves one named MCP prompt with optional arguments.
pub(crate) fn get_prompt(
    state: &ServerState,
    prompt_name: &str,
    arguments: Option<&JsonValue>,
) -> Result<JsonValue, (i64, String)> {
    match prompt_name {
        "draft_nom_entity" => resolve_draft_nom_prompt(state, arguments),
        "summarize_entity" => resolve_summarize_entity_prompt(state, arguments),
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
            "name": "summarize_entity",
            "description": "Load a .nom entity and its link context to produce a concise factual summary.",
            "arguments": [
                {
                    "name": "entity_id",
                    "description": "Stable path-independent 10-character Base62 .nom entity identifier.",
                    "required": true
                }
            ]
        }),
        json!({
            "name": "draft_nom_entity",
            "description": "Generate canonical NOM Base 1.0.0 syntax for a new entity matching the active plugin schema.",
            "arguments": [
                {
                    "name": "title",
                    "description": "Entity filename stem (stored as the .nom filename without .nom; never as a title directive inside the file).",
                    "required": true
                },
                {
                    "name": "directive",
                    "description": "Root entity directive declared by an active plugin ruleset (inspect stratomicon://schema).",
                    "required": false
                },
                {
                    "name": "reference_entity_id",
                    "description": "Optional existing .nom entity ID to use as a structural reference.",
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
            "uriTemplate": "stratomicon://entities/{entity_id}",
            "name": "Canonical .nom entity source",
            "description": "Exact plain-text NOM Base 1.0.0 file content addressed by path-independent entity ID.",
            "mimeType": "text/plain"
        }),
        json!({
            "uriTemplate": "stratomicon://entities/{entity_id}/detail",
            "name": "Resolved .nom entity JSON",
            "description": "Structured NOM Base 1.0.0 AST, outgoing links, incoming backlinks, and Layer 2 validation report.",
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

/// Lists concrete MCP resources including schema, runtime status, plugins, and open vault entities.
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
            "uri": "stratomicon://schema",
            "name": "Active ruleset schema",
            "description": "Compiled read-only STRAT-RULESET 0.5.0 schema across all active plugins.",
            "mimeType": "application/json"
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
            "description": "Loaded core and external plugin descriptors with risk levels, rulesets, handlers, and commands.",
            "mimeType": "application/json"
        }),
    ];

    let filter = EntityFilterDto {
        limit: Some(MAX_LISTED_ENTITY_RESOURCES),
        ..EntityFilterDto::default()
    };
    if let Ok(entities) = state.core().list_entities(filter) {
        for entity in entities {
            resources.push(json!({
                "uri": format!("stratomicon://entities/{}", entity.id),
                "name": entity.title_plain,
                "description": format!("{} ({})", entity.relative_path, entity.directive),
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
        let config = state.core().get_config().map_err(|error| {
            (
                MCP_RESOURCE_NOT_FOUND,
                ServerError::from(error).sanitized_message(),
            )
        })?;
        return Ok(vec![json!({
            "uri": uri,
            "mimeType": "text/plain",
            "text": config.raw_nom
        })]);
    }

    if remainder == "schema" {
        let schema = state.core().get_active_schema().map_err(|error| {
            (
                MCP_RESOURCE_NOT_FOUND,
                ServerError::from(error).sanitized_message(),
            )
        })?;
        return ok_json_resource(uri, &schema);
    }

    if remainder == "runtime/status" {
        let status = state
            .get_runtime_status()
            .map_err(|error| (MCP_RESOURCE_NOT_FOUND, error.sanitized_message()))?;
        return ok_json_resource(uri, &status);
    }

    if remainder == "plugins" {
        let plugins = state.core().list_plugins().map_err(|error| {
            (
                MCP_RESOURCE_NOT_FOUND,
                ServerError::from(error).sanitized_message(),
            )
        })?;
        return ok_json_resource(uri, &plugins);
    }

    if let Some(entity_part) = remainder.strip_prefix("entities/") {
        return read_entity_resource(state, uri, entity_part);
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

/// Reads either `stratomicon://entities/<id>` (`.nom` text) or `stratomicon://entities/<id>/detail` (JSON).
fn read_entity_resource(
    state: &ServerState,
    uri: &str,
    entity_part: &str,
) -> Result<Vec<JsonValue>, (i64, String)> {
    let (raw_id, as_detail) = if let Some(prefix) = entity_part.strip_suffix("/detail") {
        (prefix, true)
    } else {
        (entity_part, false)
    };
    let entity_id = percent_decode_relative_path(raw_id)
        .map_err(|error| (JSONRPC_INVALID_PARAMS, error.sanitized_message()))?;
    let detail = state.core().get_entity(&entity_id).map_err(|error| {
        (
            MCP_RESOURCE_NOT_FOUND,
            ServerError::from(error).sanitized_message(),
        )
    })?;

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
        .core()
        .open_vault_file(&relative_path, None)
        .map_err(|error| {
            (
                MCP_RESOURCE_NOT_FOUND,
                ServerError::from(error).sanitized_message(),
            )
        })?;

    match opened {
        OpenedVaultFileDto::NomEntity { detail, .. } => Ok(vec![json!({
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

/// Resolves the `draft_nom_entity` MCP prompt with `NOM Base 1.0.0` and active ruleset guidance.
fn resolve_draft_nom_prompt(
    state: &ServerState,
    arguments: Option<&JsonValue>,
) -> Result<JsonValue, (i64, String)> {
    let Some(title) = get_string_arg(arguments, "title") else {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Prompt draft_nom_entity requires a non-empty title argument.".to_owned(),
        ));
    };

    let active_schema = state.core().get_active_schema().ok();
    let directive = get_string_arg(arguments, "directive")
        .map(str::to_owned)
        .or_else(|| {
            active_schema
                .as_ref()
                .and_then(|schema| schema.entity_rules.first())
                .map(|rule| rule.directive.clone())
        })
        .unwrap_or_else(|| "entity".to_owned());

    let reference_section = if let Some(ref_id) = get_string_arg(arguments, "reference_entity_id") {
        let ref_detail = state.core().get_entity(ref_id).map_err(|error| {
            (
                MCP_RESOURCE_NOT_FOUND,
                ServerError::from(error).sanitized_message(),
            )
        })?;
        format!(
            "\nReference entity `{ref_id}`:\n```nom\n{}\n```",
            ref_detail.raw_nom
        )
    } else {
        String::new()
    };

    let prompt_text = format!(
        "Draft a valid NOM Base 1.0.0 `{directive}` entity for file \"{title}.nom\".\n\
         Rules: start with `NOM 1.0.0`, declare `<entity_directive> <10-char-base62-id> <YYYY-MM-DDTHH:MM:SSZ> {{ ... }}`, \
         put all direct Entity fields before Top-Level Blocks (`<block_directive> <block_id> <timestamp> {{ ... }}`), \
         newline-terminated directives with no semicolons, filename stem is the display title (omit any `title` directive), \
         use canonical `[[<entity_id>[:<block_id>]*[|<label>]]]` interlinks, and follow active rules in `stratomicon://schema`.{reference_section}"
    );

    Ok(json!({
        "description": format!("Draft a canonical NOM Base 1.0.0 `{directive}` entity."),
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

/// Resolves the `summarize_entity` MCP prompt by loading the entity and link graph metadata.
fn resolve_summarize_entity_prompt(
    state: &ServerState,
    arguments: Option<&JsonValue>,
) -> Result<JsonValue, (i64, String)> {
    let Some(entity_id) = get_string_arg(arguments, "entity_id") else {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Prompt summarize_entity requires a non-empty entity_id argument.".to_owned(),
        ));
    };
    let detail = state.core().get_entity(entity_id).map_err(|error| {
        (
            MCP_RESOURCE_NOT_FOUND,
            ServerError::from(error).sanitized_message(),
        )
    })?;

    let prompt_text = format!(
        "Summarize Stratomicon `{}` entity `{}` ({}) concisely.\n\
         Outgoing links: {}\n\
         Incoming backlinks: {}\n\n\
         Canonical .nom source:\n```nom\n{}\n```",
        detail.file.entity.directive,
        detail.file.entity.id,
        detail.relative_path,
        detail.outgoing_links.len(),
        detail.backlinks.len(),
        detail.raw_nom
    );

    Ok(json!({
        "description": format!("Summarize entity {}", detail.file.entity.id),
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
