// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Static MCP `2026-07-28` tool schema definitions cached in canonical sorted order.

use std::sync::OnceLock;

use serde_json::{json, Value as JsonValue};

/// Cached lexicographically sorted catalog of static MCP tool schema definitions.
static TOOL_DEFINITIONS: OnceLock<Vec<JsonValue>> = OnceLock::new();

/// Returns the cached lexicographically sorted catalog of MCP tool definitions.
#[must_use]
pub(crate) fn list_tool_definitions() -> &'static [JsonValue] {
    TOOL_DEFINITIONS.get_or_init(build_tool_definitions)
}

/// Builds the complete static list of 24 MCP tool schema definitions sorted ascending by `name`.
fn build_tool_definitions() -> Vec<JsonValue> {
    let mut definitions = Vec::with_capacity(24);
    definitions.extend(entity_read_tool_definitions());
    definitions.extend(entity_write_tool_definitions());
    definitions.extend(entity_mutation_tool_definitions());
    definitions.extend(vault_and_folder_tool_definitions());
    definitions.extend(vault_file_tool_definitions());
    definitions.extend(plugin_and_sync_tool_definitions());
    definitions.sort_unstable_by(|left, right| {
        let left_name = left.get("name").and_then(JsonValue::as_str).unwrap_or("");
        let right_name = right.get("name").and_then(JsonValue::as_str).unwrap_or("");
        left_name.cmp(right_name)
    });
    definitions
}

/// Tool schema definitions covering `.nom` entity raw save, move, and deletion.
fn entity_mutation_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "save_raw_nom",
            "title": "Save raw NOM source",
            "description": "Parse and save raw NOM Base 1.0.0 plain text directly while enforcing matching entity ID, directive, and optimistic concurrency expectedRevision (sha256:<64-lowercase-hex>). Layer 2 diagnostics are returned non-blockingly.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId", "rawSource", "expectedRevision"],
                "properties": {
                    "entityId": { "type": "string" },
                    "expectedRevision": {
                        "type": "string",
                        "description": "Canonical sha256:<64-lowercase-hex> content revision from get_entity or open_vault_file required for optimistic concurrency control."
                    },
                    "rawSource": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "move_entity",
            "title": "Move entity",
            "description": "Move or rename a .nom file on disk, updating its filename-derived title and live link references while preserving its stable 10-character Base62 entity ID. Supports optional optimistic concurrency expectedRevision.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId", "newRelativePath"],
                "properties": {
                    "entityId": { "type": "string" },
                    "expectedRevision": {
                        "type": ["string", "null"],
                        "description": "Optional canonical sha256:<64-lowercase-hex> content revision checked before moving."
                    },
                    "newRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "delete_entity",
            "title": "Delete entity",
            "description": "Delete a .nom entity from disk and remove it from the disposable SQLite index. Supports optional optimistic concurrency expectedRevision.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId"],
                "properties": {
                    "entityId": { "type": "string" },
                    "expectedRevision": {
                        "type": ["string", "null"],
                        "description": "Optional canonical sha256:<64-lowercase-hex> content revision checked before deleting."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering active schema introspection, entity listing, retrieval, and index rebuild.
fn entity_read_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_active_schema",
            "title": "Get active schema",
            "description": "Return the read-only active STRAT-RULESET 0.5.0 schema (entity rules, block rules, sub-block rules, field types, defaults, and bounds) compiled from all active plugins.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_entities",
            "title": "List entities",
            "description": "Search and filter indexed .nom entities by directive, entity field, block directive, block field, or full-text search query with optional pagination (limit, offset, or opaque cursor).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "blockDirective": { "type": "string" },
                    "blockFieldName": { "type": "string" },
                    "blockFieldValue": { "type": "string" },
                    "cursor": { "type": "string" },
                    "directive": { "type": "string" },
                    "entityFieldName": { "type": "string" },
                    "entityFieldValue": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "offset": { "type": "integer", "minimum": 0 },
                    "searchQuery": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_entity",
            "title": "Get entity",
            "description": "Fetch a .nom entity by stable 10-character Base62 ID including its Layer 1 NOM Base 1.0.0 AST, raw .nom source, canonical sha256 revision, outgoing links, incoming backlinks, and Layer 2 validation report.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId"],
                "properties": {
                    "entityId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_index_health",
            "title": "Get index health",
            "description": "Return the observable SQLite index consistency status (current, dirty, rebuilding, or degraded), pending dirty paths/prefixes, recovery flags, and last sanitized error.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "rebuild_index",
            "title": "Rebuild SQLite index",
            "description": "Delete and rebuild the disposable SQLite index from canonical .nom files on disk.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "repair_index",
            "title": "Repair SQLite index",
            "description": "Synchronize pending dirty paths/prefixes into SQLite without rebuilding unaffected files, escalating automatically to a full atomic rebuild if required or when forceRebuild is true.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "forceRebuild": {
                        "type": "boolean",
                        "description": "When true, skip targeted single-file repair and execute a full atomic staging rebuild."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering `.nom` entity creation and structured saving.
fn entity_write_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "create_entity",
            "title": "Create entity",
            "description": "Create a new Layer-1-valid .nom entity in the open vault. Query get_active_schema first to inspect active entity directives, required fields, and block rules. The .nom filename stem is the display title.",
            "inputSchema": {
                "type": "object",
                "required": ["directive", "title"],
                "properties": {
                    "blocks": {
                        "type": "array",
                        "description": "Optional ordered Top-Level NomBlockDto objects."
                    },
                    "directive": {
                        "type": "string",
                        "description": "Root entity directive name (for example from get_active_schema)."
                    },
                    "fields": {
                        "type": "array",
                        "description": "Optional direct Entity NomFieldDto statements."
                    },
                    "relativePath": {
                        "type": "string",
                        "description": "Optional explicit relative .nom path whose filename stem becomes the display title."
                    },
                    "title": {
                        "type": "string",
                        "description": "Desired filename stem when relativePath is omitted."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "save_entity",
            "title": "Save entity",
            "description": "Validate, reconcile NOM Sync timestamps/tombstones, verify optimistic concurrency expectedRevision (sha256:<64-lowercase-hex>), serialize, and persist a structured NOM Base 1.0.0 NomFileDto AST to disk and update the SQLite index. Use move_entity to rename an entity.",
            "inputSchema": {
                "type": "object",
                "required": ["file", "expectedRevision"],
                "properties": {
                    "expectedRevision": {
                        "type": "string",
                        "description": "Canonical sha256:<64-lowercase-hex> content revision from get_entity or previous save_entity required for optimistic concurrency control."
                    },
                    "file": {
                        "type": "object",
                        "required": ["entity"],
                        "properties": {
                            "deleted": { "type": "array" },
                            "entity": {
                                "type": "object",
                                "required": ["id", "directive"],
                                "properties": {
                                    "blocks": { "type": "array" },
                                    "directive": { "type": "string" },
                                    "fields": { "type": "array" },
                                    "id": { "type": "string" },
                                    "modified": { "type": ["string", "null"] }
                                }
                            },
                            "nomVersion": { "type": "string" }
                        }
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering plugin inspection, plugin commands, and sync rules.
fn plugin_and_sync_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "list_plugins",
            "title": "List plugins",
            "description": "List all loaded core and external plugins with origin, risk classification, permissions, rulesets, handlers, and commands.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "invoke_plugin_command",
            "title": "Invoke plugin command",
            "description": "Execute a declared sandboxed WASM plugin command under active trust policy and sandbox limits.",
            "inputSchema": {
                "type": "object",
                "required": ["pluginId", "command"],
                "properties": {
                    "command": { "type": "string" },
                    "payload": { "type": "object" },
                    "pluginId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "get_sync_rules_for",
            "title": "Get sync rules",
            "description": "Resolve effective declarative sync rules for a vault-relative file path.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering runtime, vault lifecycle, and folders.
fn vault_and_folder_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_config",
            "title": "Get configuration",
            "description": "Read the active scoped config.nom configuration across module and plugin sections.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_runtime_status",
            "title": "Get runtime status",
            "description": "Return Stratomicon core runtime metadata, version, health, mode, and active vault path.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "open_vault",
            "title": "Open vault",
            "description": "Open a local vault directory, optionally seeding Core plugin starter .nom files when empty.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rawPath": { "type": ["string", "null"] },
                    "seedIfEmpty": { "type": "boolean" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "list_folders",
            "title": "List folders",
            "description": "List all non-hidden relative folder paths in the open vault.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "create_folder",
            "title": "Create folder",
            "description": "Create a safe relative folder path inside the open vault.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "rename_folder",
            "title": "Rename folder",
            "description": "Rename an existing folder in place inside the open vault, updating nested .nom index paths while preserving stable entity IDs and rejecting collisions with existing folders or files.",
            "inputSchema": {
                "type": "object",
                "required": ["oldRelativePath", "newName"],
                "properties": {
                    "newName": { "type": "string" },
                    "oldRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering vault file listing, moving, opening, and raw text saves.
fn vault_file_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "list_vault_files",
            "title": "List vault files",
            "description": "List non-hidden regular files (.nom and non-.nom) in the open vault with optional folder scoping and pagination (limit, offset, cursor, folderPrefix, recursive). Omitting all arguments returns all files for compatibility.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cursor": { "type": "string" },
                    "folderPrefix": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000 },
                    "offset": { "type": "integer", "minimum": 0 },
                    "recursive": { "type": "boolean" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "move_vault_file",
            "title": "Move vault file",
            "description": "Move or rename any vault file (.nom or non-.nom) safely inside the open vault while preserving .nom entity IDs and live interlinks. Supports optional optimistic concurrency expectedRevision.",
            "inputSchema": {
                "type": "object",
                "required": ["oldRelativePath", "newRelativePath"],
                "properties": {
                    "expectedRevision": {
                        "type": ["string", "null"],
                        "description": "Optional canonical sha256:<64-lowercase-hex> content revision checked before moving."
                    },
                    "newRelativePath": { "type": "string" },
                    "oldRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "open_vault_file",
            "title": "Open vault file",
            "description": "Classify and open any vault file across the four-stage dispatch chain (.nom, plugin, raw UTF-8 text, or binary fallback), returning canonical sha256 content revisions for readable text and .nom files.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "mimeType": { "type": ["string", "null"] },
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "save_raw_text_file",
            "title": "Save raw text file",
            "description": "Save a non-.nom UTF-8 plain-text file atomically inside the open vault while enforcing optimistic concurrency expectedRevision (sha256:<64-lowercase-hex>).",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath", "content", "expectedRevision"],
                "properties": {
                    "content": { "type": "string" },
                    "expectedRevision": {
                        "type": "string",
                        "description": "Canonical sha256:<64-lowercase-hex> content revision from open_vault_file or previous save_raw_text_file required for optimistic concurrency control."
                    },
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_catalog_is_sorted_has_24_entries_and_declares_strict_zero_param_schemas() {
        let definitions = list_tool_definitions();
        assert_eq!(definitions.len(), 24);
        let names: Vec<&str> = definitions
            .iter()
            .filter_map(|tool| tool.get("name").and_then(JsonValue::as_str))
            .collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(names, sorted);

        let zero_param = [
            "get_active_schema",
            "get_config",
            "get_index_health",
            "get_runtime_status",
            "list_folders",
            "list_plugins",
            "rebuild_index",
        ];
        for tool in definitions {
            let name = tool["name"].as_str().expect("tool name");
            assert!(
                tool["inputSchema"].get("$schema").is_none(),
                "inputSchema for `{name}` must omit $schema"
            );
            assert_eq!(
                tool["annotations"]["openWorldHint"],
                json!(false),
                "openWorldHint for `{name}` must be false"
            );
            if zero_param.contains(&name) {
                assert_eq!(
                    tool["inputSchema"],
                    json!({ "type": "object", "additionalProperties": false }),
                    "zero-parameter tool `{name}` schema mismatch"
                );
            }
        }
    }
}
