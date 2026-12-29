// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Closed-schema argument key, nested AST, query filter, and non-null validators for MCP tools.

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_core::MAX_QUERY_FILTER_DEPTH;

use crate::error::ServerError;

/// Maximum recursive block nesting depth traversed while validating closed AST object keys.
///
/// Exceeds `NOM-MODEL-001` depth `8` so valid-key payloads at depth `9` still surface core
/// `LimitExceeded` while pathologically deep payloads fail closed without deep recursion.
const MAX_AST_KEY_VALIDATION_DEPTH: usize = 32;

/// Maximum recursive filter nesting depth traversed while validating closed `query_vault` filter keys.
///
/// Exceeds [`MAX_QUERY_FILTER_DEPTH`] so valid-key filters at depth `9` still surface core
/// `invalid_query` while pathologically deep filters fail closed without deep recursion.
const MAX_QUERY_FILTER_KEY_VALIDATION_DEPTH: usize = MAX_QUERY_FILTER_DEPTH * 4;

/// Rejects any top-level JSON object key absent from `allowed_keys`.
pub(super) fn ensure_allowed_object_keys(
    arguments: &JsonValue,
    allowed_keys: &[&str],
) -> Result<(), ServerError> {
    let Some(object) = arguments.as_object() else {
        return Err(invalid_tool_arguments_error());
    };
    if object
        .keys()
        .any(|key| !allowed_keys.contains(&key.as_str()))
    {
        return Err(invalid_tool_arguments_error());
    }
    Ok(())
}

/// Validates closed object keys recursively across an optional array of `NomBlockDto` items.
pub(super) fn ensure_block_array_keys(
    parent: &JsonValue,
    array_key: &str,
) -> Result<(), ServerError> {
    let Some(blocks) = parent
        .as_object()
        .and_then(|object| object.get(array_key))
        .and_then(JsonValue::as_array)
    else {
        return Ok(());
    };
    for block in blocks {
        ensure_block_object_keys(
            block,
            &["attributes", "children", "directive", "id", "modified"],
            1,
        )?;
    }
    Ok(())
}

/// Validates closed object keys on one block object and recursively across its `children`.
pub(super) fn ensure_block_object_keys(
    block: &JsonValue,
    allowed_keys: &[&str],
    depth: usize,
) -> Result<(), ServerError> {
    if !block.is_object() {
        return Ok(());
    }
    ensure_allowed_object_keys(block, allowed_keys)?;
    ensure_block_children_keys(block, depth)
}

/// Enforces `additionalProperties: false` for zero-parameter tools.
pub(super) fn ensure_empty_arguments(arguments: &JsonValue) -> Result<(), ServerError> {
    if arguments.as_object().is_some_and(JsonMap::is_empty) {
        return Ok(());
    }
    Err(invalid_tool_arguments_error())
}

/// Validates closed object keys on every `NomFieldDto` and its `arguments[*]` inside `array_key`.
pub(super) fn ensure_field_array_keys(
    parent: &JsonValue,
    array_key: &str,
) -> Result<(), ServerError> {
    let Some(fields) = parent
        .as_object()
        .and_then(|object| object.get(array_key))
        .and_then(JsonValue::as_array)
    else {
        return Ok(());
    };
    for field in fields {
        ensure_field_object_keys(field)?;
    }
    Ok(())
}

/// Rejects explicit JSON `null` values on any non-nullable schema key present in `arguments`.
pub(super) fn ensure_no_null_object_keys(
    arguments: &JsonValue,
    non_nullable_keys: &[&str],
) -> Result<(), ServerError> {
    let Some(object) = arguments.as_object() else {
        return Err(invalid_tool_arguments_error());
    };
    if non_nullable_keys
        .iter()
        .any(|key| object.get(*key).is_some_and(JsonValue::is_null))
    {
        return Err(invalid_tool_arguments_error());
    }
    Ok(())
}

/// Validates keys of each object element inside an optional array property.
pub(super) fn ensure_optional_array_object_keys(
    arguments: &JsonValue,
    array_key: &str,
    allowed_keys: &[&str],
) -> Result<(), ServerError> {
    let Some(items) = arguments
        .as_object()
        .and_then(|object| object.get(array_key))
        .and_then(JsonValue::as_array)
    else {
        return Ok(());
    };
    for item in items {
        if item.is_object() {
            ensure_allowed_object_keys(item, allowed_keys)?;
        }
    }
    Ok(())
}

/// Validates keys of an optional nested JSON object property when present.
pub(super) fn ensure_optional_nested_keys(
    arguments: &JsonValue,
    nested_key: &str,
    allowed_keys: &[&str],
) -> Result<(), ServerError> {
    let Some(nested) = arguments
        .as_object()
        .and_then(|object| object.get(nested_key))
    else {
        return Ok(());
    };
    if nested.is_object() {
        ensure_allowed_object_keys(nested, allowed_keys)?;
    }
    Ok(())
}

/// Validates closed variant-specific object keys recursively inside a `query_vault` filter tree.
pub(super) fn ensure_query_filter_keys(
    filter: &JsonValue,
    depth: usize,
) -> Result<(), ServerError> {
    if depth > MAX_QUERY_FILTER_KEY_VALIDATION_DEPTH {
        return Err(invalid_tool_arguments_error());
    }
    let Some(object) = filter.as_object() else {
        return Err(invalid_tool_arguments_error());
    };
    let Some(kind) = object.get("kind").and_then(JsonValue::as_str) else {
        return Err(invalid_tool_arguments_error());
    };
    match kind {
        "and" | "or" => {
            ensure_allowed_object_keys(filter, &["filters", "kind"])?;
            if let Some(children) = object.get("filters").and_then(JsonValue::as_array) {
                for child in children {
                    ensure_query_filter_keys(child, depth.saturating_add(1))?;
                }
            }
            Ok(())
        }
        "not" => {
            ensure_allowed_object_keys(filter, &["filter", "kind"])?;
            if let Some(child) = object.get("filter") {
                ensure_query_filter_keys(child, depth.saturating_add(1))?;
            }
            Ok(())
        }
        "block_type" | "entity_type" => ensure_allowed_object_keys(filter, &["directive", "kind"]),
        "entity_id" => ensure_allowed_object_keys(filter, &["entityId", "kind"]),
        "field" => ensure_allowed_object_keys(
            filter,
            &[
                "argIndex",
                "blockDirective",
                "caseSensitive",
                "field",
                "kind",
                "op",
                "value",
                "values",
            ],
        ),
        "has_validation_errors" | "missing_required_fields" => {
            ensure_allowed_object_keys(filter, &["kind", "value"])
        }
        "incoming_link_count" | "outgoing_link_count" => {
            ensure_allowed_object_keys(filter, &["kind", "op", "value"])
        }
        "linked_from" => ensure_allowed_object_keys(filter, &["kind", "sourceEntityId"]),
        "links_to" => ensure_allowed_object_keys(filter, &["kind", "targetEntityId"]),
        "modified_before" | "modified_since" => {
            ensure_allowed_object_keys(filter, &["kind", "timestamp"])
        }
        "path_prefix" => ensure_allowed_object_keys(filter, &["kind", "prefix"]),
        _ => Err(invalid_tool_arguments_error()),
    }
}

/// Validates closed object keys recursively across `save_entity`'s `file` AST payload.
pub(super) fn ensure_save_entity_file_keys(arguments: &JsonValue) -> Result<(), ServerError> {
    let Some(file) = arguments
        .as_object()
        .and_then(|object| object.get("file"))
        .filter(|value| value.is_object())
    else {
        return Ok(());
    };
    ensure_allowed_object_keys(file, &["deleted", "entity", "nomVersion"])?;
    ensure_optional_array_object_keys(file, "deleted", &["blockId", "deletedAt"])?;
    let Some(entity) = file.get("entity").filter(|value| value.is_object()) else {
        return Ok(());
    };
    ensure_allowed_object_keys(
        entity,
        &[
            "attributes",
            "blocks",
            "directive",
            "fields",
            "id",
            "modified",
        ],
    )?;
    ensure_field_array_keys(entity, "fields")?;
    ensure_block_array_keys(entity, "blocks")
}

/// Validates closed object keys inside `update_block.changes`, `setFields[*]`, and `children[*]`.
pub(super) fn ensure_update_block_changes_keys(arguments: &JsonValue) -> Result<(), ServerError> {
    let Some(changes) = arguments
        .as_object()
        .and_then(|object| object.get("changes"))
        .filter(|value| value.is_object())
    else {
        return Ok(());
    };
    ensure_allowed_object_keys(
        changes,
        &[
            "attributes",
            "children",
            "directive",
            "removeAttributes",
            "removeFields",
            "setAttributes",
            "setFields",
        ],
    )?;
    ensure_field_array_keys(changes, "setFields")?;
    ensure_block_children_keys(changes, 1)
}

/// Constructs the canonical sanitized error for MCP tool argument schema violations.
pub(super) const fn invalid_tool_arguments_error() -> ServerError {
    ServerError::BadRequest {
        code: "invalid_tool_arguments",
        message: "Tool arguments do not match the declared input schema.",
    }
}

/// Validates closed object keys across an array of `NomArgTokenDto` objects.
fn ensure_arg_tokens_keys(arguments_value: &JsonValue) -> Result<(), ServerError> {
    let Some(items) = arguments_value.as_array() else {
        return Ok(());
    };
    for item in items {
        if item.is_object() {
            ensure_allowed_object_keys(item, &["kind", "value"])?;
        }
    }
    Ok(())
}

/// Validates closed object keys recursively across a block's `children` (`NomBlockMemberDto`) list.
fn ensure_block_children_keys(parent: &JsonValue, depth: usize) -> Result<(), ServerError> {
    if depth > MAX_AST_KEY_VALIDATION_DEPTH {
        return Err(invalid_tool_arguments_error());
    }
    let Some(members) = parent
        .as_object()
        .and_then(|object| object.get("children"))
        .and_then(JsonValue::as_array)
    else {
        return Ok(());
    };
    for member in members {
        let Some(object) = member.as_object() else {
            continue;
        };
        match object.get("kind").and_then(JsonValue::as_str) {
            Some("field") => {
                ensure_allowed_object_keys(member, &["arguments", "kind", "name"])?;
                if let Some(token_list) = object.get("arguments") {
                    ensure_arg_tokens_keys(token_list)?;
                }
            }
            Some("sub_block") => {
                ensure_allowed_object_keys(
                    member,
                    &["children", "directive", "id", "kind", "modified"],
                )?;
                ensure_block_children_keys(member, depth.saturating_add(1))?;
            }
            _ => return Err(invalid_tool_arguments_error()),
        }
    }
    Ok(())
}

/// Validates closed object keys on one `NomFieldDto` and its `arguments[*]` token objects.
fn ensure_field_object_keys(field: &JsonValue) -> Result<(), ServerError> {
    if !field.is_object() {
        return Ok(());
    }
    ensure_allowed_object_keys(field, &["arguments", "name"])?;
    if let Some(token_list) = field.get("arguments") {
        ensure_arg_tokens_keys(token_list)?;
    }
    Ok(())
}
