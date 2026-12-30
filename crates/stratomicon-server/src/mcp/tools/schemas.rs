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

/// Builds the complete static list of 47 MCP tool schema definitions sorted ascending by `name`.
fn build_tool_definitions() -> Vec<JsonValue> {
    let mut definitions = Vec::with_capacity(47);
    definitions.extend(change_group_tool_definitions());
    definitions.extend(entity_mutation_tool_definitions());
    definitions.extend(entity_patch_tool_definitions());
    definitions.extend(entity_read_tool_definitions());
    definitions.extend(entity_write_tool_definitions());
    definitions.extend(history_tool_definitions());
    definitions.extend(plugin_and_sync_tool_definitions());
    definitions.extend(vault_and_folder_tool_definitions());
    definitions.extend(vault_file_tool_definitions());
    definitions.sort_unstable_by(|left, right| {
        let left_name = left.get("name").and_then(JsonValue::as_str).unwrap_or("");
        let right_name = right.get("name").and_then(JsonValue::as_str).unwrap_or("");
        left_name.cmp(right_name)
    });
    definitions
}

/// Tool schema definitions covering bounded change group lifecycle, dry-run preview, and cancellation.
fn change_group_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "begin_change_group",
            "description": "Start a non-ACID change group for multi-step edits, dry-run previews, audit logs, and cancellation.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["title"],
                "properties": {
                    "description": { "type": ["string", "null"] },
                    "dryRun": { "type": "boolean" },
                    "origin": { "type": ["string", "null"] },
                    "plannedCount": { "type": ["integer", "null"], "minimum": 0, "maximum": 1024 },
                    "title": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "cancel_change_group",
            "description": "Cancel an active change group so later tagged writes fail with change_group_cancelled (committed steps stay on disk).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["changeGroupId"],
                "properties": {
                    "changeGroupId": { "type": "string" },
                    "reason": { "type": ["string", "null"] }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "finish_change_group",
            "description": "Finalize an active change group (completed or partially_failed) and log its audit summary.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["changeGroupId"],
                "properties": {
                    "changeGroupId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_change_group",
            "description": "Return status, counts, affected entities, revisions, and errors for a change group.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["changeGroupId"],
                "properties": {
                    "changeGroupId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering `.nom` entity raw save, move, and deletion.
fn entity_mutation_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "save_raw_nom",
            "description": "Save raw NOM Base 1.0.0 text with matching entityId, directive, and required sha256 expectedRevision OCC.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["entityId", "rawSource", "expectedRevision"],
                "properties": {
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": "string" },
                    "rawSource": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "move_entity",
            "description": "Move or rename a .nom file preserving entity ID and links; optional expectedRevision OCC.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["entityId", "newRelativePath"],
                "properties": {
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": ["string", "null"] },
                    "newRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "delete_entity",
            "description": "Delete a .nom entity from disk and SQLite index; optional expectedRevision OCC.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["entityId"],
                "properties": {
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": ["string", "null"] }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering fine-grained, OCC-protected block and entity-field patch operations.
fn entity_patch_tool_definitions() -> Vec<JsonValue> {
    let arg_token_schema = json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["kind", "value"],
        "properties": {
            "kind": { "type": "string", "enum": ["bare", "quoted"] },
            "value": { "type": "string" }
        }
    });
    let field_schema = json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["name", "arguments"],
        "properties": {
            "arguments": { "type": "array", "minItems": 1, "items": arg_token_schema },
            "name": { "type": "string" }
        }
    });
    let block_schema = json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["directive"],
        "description": "Omit id to auto-generate. Example: {\"directive\":\"text\",\"children\":[{\"kind\":\"field\",\"name\":\"body\",\"arguments\":[{\"kind\":\"quoted\",\"value\":\"Hello\"}]}]}.",
        "properties": {
            "attributes": { "type": "object" },
            "children": { "type": "array" },
            "directive": { "type": "string" },
            "id": { "type": ["string", "null"] }
        }
    });
    vec![
        json!({
            "name": "append_block",
            "description": "Append a Top-Level Block to an entity (required sha256 expectedRevision OCC, ruleset-validated).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["block", "entityId", "expectedRevision"],
                "properties": {
                    "block": block_schema.clone(),
                    "changeGroupId": { "type": ["string", "null"] },
                    "dryRun": { "type": "boolean" },
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "delete_block",
            "description": "Delete a Top-Level Block by blockId with NOM Sync tombstone and required expectedRevision OCC.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["blockId", "entityId", "expectedRevision"],
                "properties": {
                    "blockId": { "type": "string" },
                    "changeGroupId": { "type": ["string", "null"] },
                    "dryRun": { "type": "boolean" },
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "insert_block_after",
            "description": "Insert a Top-Level Block after afterBlockId (required expectedRevision OCC, ruleset-validated).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["afterBlockId", "block", "entityId", "expectedRevision"],
                "properties": {
                    "afterBlockId": { "type": "string" },
                    "block": block_schema,
                    "changeGroupId": { "type": ["string", "null"] },
                    "dryRun": { "type": "boolean" },
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "move_block",
            "description": "Reorder a Top-Level Block via targetPosition or afterBlockId (mutually exclusive, required OCC).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["blockId", "entityId", "expectedRevision"],
                "properties": {
                    "afterBlockId": { "type": ["string", "null"] },
                    "blockId": { "type": "string" },
                    "changeGroupId": { "type": ["string", "null"] },
                    "dryRun": { "type": "boolean" },
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": "string" },
                    "targetPosition": { "type": ["integer", "null"], "minimum": 0 }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "remove_entity_field",
            "description": "Remove one direct entity field by name (required expectedRevision OCC, ruleset-validated).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["entityId", "expectedRevision", "field"],
                "properties": {
                    "changeGroupId": { "type": ["string", "null"] },
                    "dryRun": { "type": "boolean" },
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": "string" },
                    "field": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "set_entity_field",
            "description": "Set or replace one direct entity field (required expectedRevision OCC, ruleset-validated).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["entityId", "expectedRevision", "field", "value"],
                "properties": {
                    "changeGroupId": { "type": ["string", "null"] },
                    "dryRun": { "type": "boolean" },
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": "string" },
                    "field": { "type": "string" },
                    "value": { "type": "array", "minItems": 1, "items": arg_token_schema }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "update_block",
            "description": "Patch fields, children, or directive of one Top-Level Block (required OCC). Example changes: {\"setFields\":[{\"name\":\"body\",\"arguments\":[{\"kind\":\"quoted\",\"value\":\"Updated\"}]}]}.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["blockId", "changes", "entityId", "expectedRevision"],
                "properties": {
                    "blockId": { "type": "string" },
                    "changeGroupId": { "type": ["string", "null"] },
                    "changes": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "attributes": { "type": ["object", "null"] },
                            "children": { "type": ["array", "null"] },
                            "directive": { "type": ["string", "null"] },
                            "removeAttributes": { "type": "array", "items": { "type": "string" } },
                            "removeFields": { "type": "array", "items": { "type": "string" } },
                            "setAttributes": { "type": "object" },
                            "setFields": { "type": "array", "items": field_schema }
                        }
                    },
                    "dryRun": { "type": "boolean" },
                    "entityId": { "type": "string" },
                    "expectedRevision": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering active schema introspection, entity listing, retrieval, and index repair.
fn entity_read_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_active_schema",
            "description": "Return the compiled read-only STRAT-RULESET 0.5.0 schema across active plugins.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_link_graph",
            "description": "Return global link graph or local N-hop neighborhood (1..=5 hops, both/incoming/outgoing) with node metadata, edges, and unresolved links.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "centerEntityId": { "type": ["string", "null"] },
                    "direction": { "type": ["string", "null"], "enum": ["both", "incoming", "outgoing", null] },
                    "includeOrphans": { "type": "boolean", "default": true },
                    "maxHops": { "type": ["integer", "null"], "minimum": 1, "maximum": 5 },
                    "maxNodes": { "type": ["integer", "null"], "minimum": 1, "maximum": 5000 },
                    "selectFields": { "type": ["array", "null"], "maxItems": 64, "items": { "type": "string" } }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_entities",
            "description": "Filter indexed .nom entities by directive, field, or text search (default limit 50, max 200).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "blockDirective": { "type": "string" },
                    "blockFieldName": { "type": "string" },
                    "blockFieldValue": { "type": "string" },
                    "cursor": { "type": "string" },
                    "directive": { "type": "string" },
                    "entityFieldName": { "type": "string" },
                    "entityFieldPrefix": { "type": "string" },
                    "entityFieldValue": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 },
                    "offset": { "type": "integer", "minimum": 0 },
                    "searchQuery": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_entity",
            "description": "Fetch a .nom entity by 10-char Base62 ID with AST, raw source, sha256 revision, links, and validation.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["entityId"],
                "properties": {
                    "entityId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_index_health",
            "description": "Return SQLite index status (current, dirty, rebuilding, degraded), dirty paths, and recovery flags.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "query_vault",
            "description": "Run a structured schema-aware query over entities or Top-Level Blocks with filters, sorting, selectFields, and pagination (limit 1..=200, default 50).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "target": { "type": "string", "enum": ["entities", "blocks"], "default": "entities" },
                    "filter": {
                        "type": ["object", "null"],
                        "description": "Tagged by 'kind': and/or({filters}), not({filter}), entity_type/block_type({directive}), path_prefix({prefix}), entity_id({entityId}), field({field,op:eq|neq|gt|gte|lt|lte|contains|in|exists|missing,value?,values?,blockDirective?,argIndex?,caseSensitive?}), modified_since/modified_before({timestamp}), links_to({targetEntityId}), linked_from({sourceEntityId}), incoming_link_count/outgoing_link_count({op,value}), has_validation_errors/missing_required_fields({value})."
                    },
                    "sort": {
                        "type": "array",
                        "maxItems": 4,
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["by"],
                            "properties": {
                                "by": { "type": "string", "enum": ["field", "incoming_link_count", "modified", "path", "position", "title"] },
                                "direction": { "type": "string", "enum": ["asc", "desc"], "default": "asc" },
                                "field": { "type": ["string", "null"] },
                                "blockDirective": { "type": ["string", "null"] }
                            }
                        }
                    },
                    "selectBlockFields": {
                        "type": ["array", "null"],
                        "maxItems": 16,
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["blockDirective"],
                            "properties": {
                                "blockDirective": { "type": "string" },
                                "fields": { "type": ["array", "null"], "maxItems": 64, "items": { "type": "string" } }
                            }
                        }
                    },
                    "selectFields": { "type": ["array", "null"], "maxItems": 64, "items": { "type": "string" } },
                    "pagination": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "limit": { "type": ["integer", "null"], "minimum": 1, "maximum": 200 },
                            "offset": { "type": ["integer", "null"], "minimum": 0, "maximum": 250_000 },
                            "cursor": { "type": ["string", "null"] }
                        }
                    }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "rebuild_index",
            "description": "Rebuild the disposable SQLite index from canonical .nom files on disk.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "repair_index",
            "description": "Repair dirty paths in SQLite, or run a full atomic rebuild when required or forceRebuild is true.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "forceRebuild": { "type": "boolean" }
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
            "description": "Create a .nom entity in the open vault (filename stem is the display title; check get_active_schema).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["directive", "title"],
                "properties": {
                    "attributes": { "type": "object" },
                    "blocks": { "type": "array" },
                    "directive": { "type": "string" },
                    "fields": { "type": "array" },
                    "relativePath": { "type": "string" },
                    "title": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "save_entity",
            "description": "Validate, reconcile NOM Sync metadata, verify required expectedRevision OCC, and persist a NomFileDto AST.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["file", "expectedRevision"],
                "properties": {
                    "changeGroupId": { "type": ["string", "null"] },
                    "expectedRevision": { "type": "string" },
                    "file": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["entity"],
                        "properties": {
                            "deleted": { "type": "array" },
                            "entity": {
                                "type": "object",
                                "additionalProperties": false,
                                "required": ["id", "directive"],
                                "properties": {
                                    "attributes": { "type": "object" },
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

/// Tool schema definitions covering local version history inspection and OCC-protected restore.
///
/// Destructive history purge commands (`purge_document_history`, `purge_vault_history`) are
/// intentionally omitted from the MCP tool surface.
fn history_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_history_snapshot",
            "description": "Load verified metadata and pre-write content (UTF-8 text, or Base64 for binary) for one entryId.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["entryId"],
                "properties": {
                    "entryId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_document_history",
            "description": "List local pre-write version history snapshots newest-first, optionally filtered by entity, path, or group.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "changeGroupId": { "type": ["string", "null"] },
                    "entityId": { "type": ["string", "null"] },
                    "limit": { "type": ["integer", "null"], "minimum": 1, "maximum": 1000 },
                    "relativePath": { "type": ["string", "null"] }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "restore_document_version",
            "description": "Restore a local history snapshot with OCC (current sha256 expectedRevision when file exists, or null to recreate deleted).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["entryId"],
                "properties": {
                    "entryId": { "type": "string" },
                    "expectedRevision": { "type": ["string", "null"] }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering plugin inspection, plugin commands, and sync inspection.
fn plugin_and_sync_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "list_plugins",
            "description": "List loaded core and external plugins with origin, risk, permissions, rulesets, handlers, and commands.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "invoke_plugin_command",
            "description": "Execute a declared sandboxed WASM plugin command under active trust policy.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["pluginId", "command"],
                "properties": {
                    "command": { "type": "string" },
                    "payload": { "type": "object" },
                    "pluginId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "get_sync_conflict",
            "description": "Inspect one unresolved sync conflict with base/local/remote previews, .nom block diffs, and local revision.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["conflictId"],
                "properties": {
                    "conflictId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_sync_rules_for",
            "description": "Resolve effective declarative sync rules for a vault-relative file path.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_sync_status",
            "description": "Read active vault sync status, baseline count, conflict count, last sync timestamp, and WebDAV readiness.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_sync_conflicts",
            "description": "List all unresolved multi-device sync conflicts for the open vault.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering runtime, vault lifecycle, and folders.
fn vault_and_folder_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_settings",
            "description": "Read active multi-tier settings snapshot (read-only; full JSON also at stratomicon://settings).",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_runtime_status",
            "description": "Return core runtime metadata, version, health, mode, and active vault path.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "open_vault",
            "description": "Open a local vault directory and return a compact summary (vaultPath, stats, indexHealth, counts).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "rawPath": { "type": ["string", "null"] },
                    "seedIfEmpty": { "type": "boolean" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "list_folders",
            "description": "List all non-hidden relative folder paths in the open vault.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "create_folder",
            "description": "Create a safe relative folder path inside the open vault.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "rename_folder",
            "description": "Rename an existing folder in place, updating indexed .nom paths while preserving entity IDs.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["oldRelativePath", "newName"],
                "properties": {
                    "newName": { "type": "string" },
                    "oldRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering vault file listing, moving, opening, and raw text saves.
fn vault_file_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_file_preview",
            "description": "Return a structured Tier B preview (kind, metadata, text excerpt, dimensions, animation flag) for a vault file, folder, or .nom entity.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_vault_file_tags",
            "description": "Read hierarchical XMP image tags (sidecar or embedded) for one vault image file.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_vault_file_tags",
            "description": "List indexed hierarchical XMP image tags and rolled-up tag counts in the open vault with optional folderPrefix, tagPrefix, and includeUntagged.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "folderPrefix": { "type": "string" },
                    "includeUntagged": { "type": "boolean" },
                    "tagPrefix": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "set_vault_file_tags",
            "description": "Replace hierarchical XMP tags on a vault image file (writes Immich-compatible .xmp sidecar or embedded XMP per core.image_tag_storage).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["relativePath", "tags"],
                "properties": {
                    "relativePath": { "type": "string" },
                    "tags": {
                        "type": "array",
                        "items": { "type": "string" },
                        "maxItems": 128
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_vault_files",
            "description": "List non-hidden files in the open vault with optional folderPrefix, recursive, limit, offset, and cursor.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "cursor": { "type": "string" },
                    "folderPrefix": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000 },
                    "offset": { "type": "integer", "minimum": 0 },
                    "recursive": { "type": "boolean" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "move_vault_file",
            "description": "Move or rename a vault file preserving .nom entity IDs and links; optional expectedRevision OCC.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["oldRelativePath", "newRelativePath"],
                "properties": {
                    "expectedRevision": { "type": ["string", "null"] },
                    "newRelativePath": { "type": "string" },
                    "oldRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "open_vault_file",
            "description": "Classify and open a vault file (.nom, plugin, UTF-8 text, or binary fallback) with sha256 revision.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["relativePath"],
                "properties": {
                    "mimeType": { "type": ["string", "null"] },
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "save_raw_text_file",
            "description": "Atomically save a non-.nom UTF-8 text file with required sha256 expectedRevision OCC.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["relativePath", "content", "expectedRevision"],
                "properties": {
                    "content": { "type": "string" },
                    "expectedRevision": { "type": "string" },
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
    fn tool_catalog_is_sorted_has_47_entries_and_declares_strict_zero_param_schemas() {
        let definitions = list_tool_definitions();
        assert_eq!(definitions.len(), 47);
        let names: Vec<&str> = definitions
            .iter()
            .filter_map(|tool| tool.get("name").and_then(JsonValue::as_str))
            .collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(names, sorted);

        let zero_param = [
            "get_active_schema",
            "get_index_health",
            "get_runtime_status",
            "get_sync_status",
            "list_folders",
            "list_plugins",
            "list_sync_conflicts",
            "rebuild_index",
        ];
        for tool in definitions {
            let name = tool["name"].as_str().expect("tool name");
            assert!(
                tool["inputSchema"].get("$schema").is_none(),
                "inputSchema for `{name}` must omit $schema"
            );
            assert_eq!(
                tool["inputSchema"]["additionalProperties"],
                json!(false),
                "inputSchema for `{name}` must set additionalProperties: false"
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
