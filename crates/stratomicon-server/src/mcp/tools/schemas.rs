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

/// Builds the complete static list of 41 MCP tool schema definitions sorted ascending by `name`.
fn build_tool_definitions() -> Vec<JsonValue> {
    let mut definitions = Vec::with_capacity(41);
    definitions.extend(change_group_tool_definitions());
    definitions.extend(entity_patch_tool_definitions());
    definitions.extend(entity_read_tool_definitions());
    definitions.extend(entity_write_tool_definitions());
    definitions.extend(entity_mutation_tool_definitions());
    definitions.extend(history_tool_definitions());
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

/// Tool schema definitions covering local version history inspection and OCC-protected restore.
///
/// Destructive history purge commands (`purge_document_history`, `purge_vault_history`) are
/// intentionally omitted from the MCP tool surface.
fn history_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_history_snapshot",
            "title": "Get history snapshot",
            "description": "Load the verified historical metadata and exact pre-write file snapshot content (UTF-8 text and Base64 bytes) for one local version history entryId.",
            "inputSchema": {
                "type": "object",
                "required": ["entryId"],
                "properties": {
                    "entryId": {
                        "type": "string",
                        "description": "Sortable history entry identifier returned by list_document_history (for example 'hv-20261223T160000Z-000001-Ab12Cd')."
                    }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_document_history",
            "title": "List document history",
            "description": "List local pre-write version history snapshots stored under .stratomicon/history/, optionally filtered by entityId, relativePath, or changeGroupId, sorted newest-first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "changeGroupId": {
                        "type": ["string", "null"],
                        "description": "Optional change group identifier (cg-...) to inspect snapshots captured before steps in that change group."
                    },
                    "entityId": {
                        "type": ["string", "null"],
                        "description": "Optional 10-character Base62 .nom entity identifier."
                    },
                    "limit": {
                        "type": ["integer", "null"],
                        "minimum": 1,
                        "maximum": 1000,
                        "description": "Optional maximum entries returned (default 100, max 1000)."
                    },
                    "relativePath": {
                        "type": ["string", "null"],
                        "description": "Optional normalized vault-relative file path."
                    }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "restore_document_version",
            "title": "Restore document version",
            "description": "Restore a previously captured local version history snapshot through MutationCoordinator. Requires expectedRevision whenever the target file currently exists on disk (returns revision_conflict if omitted or stale); pass expectedRevision=null only when recreating a previously deleted file. Captures the pre-restore state as a new 'restore' history entry before overwriting.",
            "inputSchema": {
                "type": "object",
                "required": ["entryId"],
                "properties": {
                    "entryId": {
                        "type": "string",
                        "description": "History entry identifier returned by list_document_history."
                    },
                    "expectedRevision": {
                        "type": ["string", "null"],
                        "description": "Canonical sha256:<64-lowercase-hex> revision currently on disk (required when target exists; null when recreating a deleted file)."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering bounded change group lifecycle, dry-run preview, progress,
/// and cooperative cancellation.
fn change_group_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "begin_change_group",
            "title": "Begin change group",
            "description": "Start a logical change group to bracket multi-step edits with optional dry-run preview, progress tracking, before/after revision audit logging, and cooperative cancellation. Note: change groups do NOT provide cross-file ACID transactions; steps already committed before cancellation or partial failure remain on disk.",
            "inputSchema": {
                "type": "object",
                "required": ["title"],
                "properties": {
                    "description": {
                        "type": ["string", "null"],
                        "description": "Optional multi-line description of the planned batch scope."
                    },
                    "dryRun": {
                        "type": "boolean",
                        "description": "When true, every mutation associated with this group executes Stage 1 validation and Stage 2 OCC checks only with zero disk, index, or event side effects."
                    },
                    "origin": {
                        "type": ["string", "null"],
                        "description": "Optional audit origin label (for example 'mcp' or 'agent:bulk-tag'). Defaults to 'mcp'."
                    },
                    "plannedCount": {
                        "type": ["integer", "null"],
                        "minimum": 0,
                        "maximum": 1024,
                        "description": "Optional estimated number of steps for progress reporting."
                    },
                    "title": {
                        "type": "string",
                        "description": "Short single-line title identifying the batch operation (for example 'Normalize architecture note headings')."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "cancel_change_group",
            "title": "Cancel change group",
            "description": "Cooperatively cancel an active change group so any subsequent mutation tagged with its changeGroupId is rejected before Stage 3 with code 'change_group_cancelled'. Steps already committed to disk before cancellation are NOT automatically rolled back.",
            "inputSchema": {
                "type": "object",
                "required": ["changeGroupId"],
                "properties": {
                    "changeGroupId": {
                        "type": "string",
                        "description": "Identifier returned by begin_change_group (for example 'cg-4wElC0mE1a')."
                    },
                    "reason": {
                        "type": ["string", "null"],
                        "description": "Optional single-line cancellation reason recorded in the group audit log."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "finish_change_group",
            "title": "Finish change group",
            "description": "Finalize an active change group (status becomes 'completed' when failedCount is 0, otherwise 'partially_failed') and write a consolidated audit entry into the diagnostic LogStore.",
            "inputSchema": {
                "type": "object",
                "required": ["changeGroupId"],
                "properties": {
                    "changeGroupId": {
                        "type": "string",
                        "description": "Identifier returned by begin_change_group."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_change_group",
            "title": "Get change group",
            "description": "Inspect the current lifecycle status ('active', 'completed', 'cancelled', or 'partially_failed'), progress counts (succeededCount, previewedCount, failedCount, plannedCount), affected entity IDs, before/after content revisions, and error details of a change group.",
            "inputSchema": {
                "type": "object",
                "required": ["changeGroupId"],
                "properties": {
                    "changeGroupId": {
                        "type": "string",
                        "description": "Identifier returned by begin_change_group."
                    }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering fine-grained, OCC-protected block and entity-field patch operations.
fn entity_patch_tool_definitions() -> Vec<JsonValue> {
    let arg_token_schema = json!({
        "type": "object",
        "required": ["kind", "value"],
        "properties": {
            "kind": { "type": "string", "enum": ["bare", "quoted"] },
            "value": { "type": "string" }
        }
    });
    let field_schema = json!({
        "type": "object",
        "required": ["name", "arguments"],
        "properties": {
            "arguments": { "type": "array", "minItems": 1, "items": arg_token_schema },
            "name": { "type": "string" }
        }
    });
    let new_block_schema = json!({
        "type": "object",
        "required": ["directive"],
        "description": "New Top-Level Block specification. Omit 'id' to auto-generate a unique 6-character Base62 block ID. Example: { \"directive\": \"text\", \"children\": [{ \"kind\": \"field\", \"name\": \"content\", \"arguments\": [{ \"kind\": \"quoted\", \"value\": \"Hello\" }] }] }.",
        "properties": {
            "children": {
                "type": "array",
                "description": "Ordered NomBlockMemberDto entries ({ \"kind\": \"field\", \"name\", \"arguments\" } or { \"kind\": \"sub_block\", \"directive\", \"id\", \"children\" })."
            },
            "directive": { "type": "string", "description": "Block directive name (for example from get_active_schema)." },
            "id": { "type": ["string", "null"], "description": "Optional explicit safe-ASCII block ID; auto-generated when omitted or empty." }
        }
    });
    vec![
        json!({
            "name": "append_block",
            "title": "Append block",
            "description": "Append a single new Top-Level Block to the end of an existing .nom entity without resending the full document. Enforces mandatory expectedRevision OCC, NOM Sync 1.0.0 timestamps, and active ruleset validation. Returns the new revision, indexStatus, and affectedBlock (including generated ID).",
            "inputSchema": {
                "type": "object",
                "required": ["block", "entityId", "expectedRevision"],
                "properties": {
                    "block": new_block_schema,
                    "changeGroupId": { "type": ["string", "null"], "description": "Optional active changeGroupId from begin_change_group." },
                    "dryRun": { "type": "boolean", "description": "When true, validates and checks OCC without modifying disk, index, or events." },
                    "entityId": { "type": "string", "description": "Stable 10-character Base62 entity ID." },
                    "expectedRevision": { "type": "string", "description": "Canonical sha256:<64-lowercase-hex> content revision required for OCC." }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "delete_block",
            "title": "Delete block",
            "description": "Remove one Top-Level Block by blockId from an existing .nom entity and record its NOM Sync 1.0.0 deleted tombstone without modifying sibling blocks. Enforces mandatory expectedRevision OCC and active ruleset validation.",
            "inputSchema": {
                "type": "object",
                "required": ["blockId", "entityId", "expectedRevision"],
                "properties": {
                    "blockId": { "type": "string", "description": "Existing Top-Level block ID to delete." },
                    "changeGroupId": { "type": ["string", "null"], "description": "Optional active changeGroupId from begin_change_group." },
                    "dryRun": { "type": "boolean", "description": "When true, validates and checks OCC without modifying disk, index, or events." },
                    "entityId": { "type": "string", "description": "Stable 10-character Base62 entity ID." },
                    "expectedRevision": { "type": "string", "description": "Canonical sha256:<64-lowercase-hex> content revision required for OCC." }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "insert_block_after",
            "title": "Insert block after",
            "description": "Insert a single new Top-Level Block immediately after afterBlockId in an existing .nom entity without resending untouched blocks. Rejects unknown afterBlockId with 'block_not_found'. Enforces mandatory expectedRevision OCC and active ruleset validation.",
            "inputSchema": {
                "type": "object",
                "required": ["afterBlockId", "block", "entityId", "expectedRevision"],
                "properties": {
                    "afterBlockId": { "type": "string", "description": "Existing Top-Level block ID after which to insert." },
                    "block": new_block_schema,
                    "changeGroupId": { "type": ["string", "null"], "description": "Optional active changeGroupId from begin_change_group." },
                    "dryRun": { "type": "boolean", "description": "When true, validates and checks OCC without modifying disk, index, or events." },
                    "entityId": { "type": "string", "description": "Stable 10-character Base62 entity ID." },
                    "expectedRevision": { "type": "string", "description": "Canonical sha256:<64-lowercase-hex> content revision required for OCC." }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "move_block",
            "title": "Move block",
            "description": "Deterministically reorder one Top-Level Block within an entity by specifying either targetPosition (0-based index) or afterBlockId (mutually exclusive). Preserves all block bodies and block modified timestamps while advancing entity.modified per NOM Sync 1.0.0.",
            "inputSchema": {
                "type": "object",
                "required": ["blockId", "entityId", "expectedRevision"],
                "properties": {
                    "afterBlockId": { "type": ["string", "null"], "description": "Sibling block ID after which to place blockId (mutually exclusive with targetPosition)." },
                    "blockId": { "type": "string", "description": "Existing Top-Level block ID to move." },
                    "changeGroupId": { "type": ["string", "null"], "description": "Optional active changeGroupId from begin_change_group." },
                    "dryRun": { "type": "boolean", "description": "When true, validates and checks OCC without modifying disk, index, or events." },
                    "entityId": { "type": "string", "description": "Stable 10-character Base62 entity ID." },
                    "expectedRevision": { "type": "string", "description": "Canonical sha256:<64-lowercase-hex> content revision required for OCC." },
                    "targetPosition": { "type": ["integer", "null"], "minimum": 0, "description": "Zero-based target index in entity.blocks (mutually exclusive with afterBlockId)." }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "remove_entity_field",
            "title": "Remove entity field",
            "description": "Remove one direct Entity Field by name without modifying any blocks. Fails in Stage 1 with 'schema_validation_failed' if an active ruleset marks the field as required, or 'field_not_found' if absent. Enforces mandatory expectedRevision OCC.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId", "expectedRevision", "field"],
                "properties": {
                    "changeGroupId": { "type": ["string", "null"], "description": "Optional active changeGroupId from begin_change_group." },
                    "dryRun": { "type": "boolean", "description": "When true, validates and checks OCC without modifying disk, index, or events." },
                    "entityId": { "type": "string", "description": "Stable 10-character Base62 entity ID." },
                    "expectedRevision": { "type": "string", "description": "Canonical sha256:<64-lowercase-hex> content revision required for OCC." },
                    "field": { "type": "string", "description": "Direct entity field name to remove." }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "set_entity_field",
            "title": "Set entity field",
            "description": "Set or replace a single direct Entity Field without modifying any blocks. Example: field='status', value=[{ \"kind\": \"bare\", \"value\": \"active\" }]. Enforces mandatory expectedRevision OCC and active ruleset type/cardinality validation.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId", "expectedRevision", "field", "value"],
                "properties": {
                    "changeGroupId": { "type": ["string", "null"], "description": "Optional active changeGroupId from begin_change_group." },
                    "dryRun": { "type": "boolean", "description": "When true, validates and checks OCC without modifying disk, index, or events." },
                    "entityId": { "type": "string", "description": "Stable 10-character Base62 entity ID." },
                    "expectedRevision": { "type": "string", "description": "Canonical sha256:<64-lowercase-hex> content revision required for OCC." },
                    "field": { "type": "string", "description": "Direct entity field name to set or update." },
                    "value": {
                        "type": "array",
                        "minItems": 1,
                        "items": arg_token_schema,
                        "description": "Non-empty ordered NOM Base 1.0.0 field argument tokens ({ \"kind\": \"bare\" | \"quoted\", \"value\": \"...\" })."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "update_block",
            "title": "Update block",
            "description": "Patch fields, children, or directive of one existing Top-Level Block without modifying sibling blocks. Advances only the target block's modified timestamp per NOM Sync 1.0.0. Example changes: { \"setFields\": [{ \"name\": \"content\", \"arguments\": [{ \"kind\": \"quoted\", \"value\": \"Updated text\" }] }] }.",
            "inputSchema": {
                "type": "object",
                "required": ["blockId", "changes", "entityId", "expectedRevision"],
                "properties": {
                    "blockId": { "type": "string", "description": "Existing Top-Level block ID to update." },
                    "changeGroupId": { "type": ["string", "null"], "description": "Optional active changeGroupId from begin_change_group." },
                    "changes": {
                        "type": "object",
                        "description": "At least one of setFields, removeFields, children, or directive must be supplied.",
                        "properties": {
                            "children": { "type": ["array", "null"], "description": "Optional full replacement ordered NomBlockMemberDto child list." },
                            "directive": { "type": ["string", "null"], "description": "Optional replacement block directive name." },
                            "removeFields": { "type": "array", "items": { "type": "string" }, "description": "Direct child field names to remove from the block." },
                            "setFields": { "type": "array", "items": field_schema, "description": "Direct child fields to insert or update in place." }
                        }
                    },
                    "dryRun": { "type": "boolean", "description": "When true, validates and checks OCC without modifying disk, index, or events." },
                    "entityId": { "type": "string", "description": "Stable 10-character Base62 entity ID." },
                    "expectedRevision": { "type": "string", "description": "Canonical sha256:<64-lowercase-hex> content revision required for OCC." }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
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
            "name": "query_vault",
            "title": "Query vault",
            "description": "Execute a structured, schema-aware, read-only query over indexed .nom entities or Top-Level Blocks without raw SQL. Supports composable and/or/not filters (entity_type, block_type, path_prefix, entity_id, type-aware field eq/neq/gt/gte/lt/lte/contains/in/exists/missing, modified_since/modified_before, links_to/linked_from/incoming_link_count/outgoing_link_count, has_validation_errors, missing_required_fields), deterministic multi-key sorting, optional selectFields projection, and cursor/offset pagination (limit 1..=200, default 50). Rejects degraded or rebuilding indexes with index_degraded. Example 1 (open tasks sorted by due_date): { \"target\": \"entities\", \"filter\": { \"kind\": \"and\", \"filters\": [{ \"kind\": \"entity_type\", \"directive\": \"task\" }, { \"kind\": \"field\", \"field\": \"status\", \"op\": \"eq\", \"value\": \"open\" }, { \"kind\": \"field\", \"field\": \"assignee\", \"op\": \"eq\", \"value\": \"alice\" }] }, \"sort\": [{ \"by\": \"field\", \"field\": \"due_date\", \"direction\": \"asc\" }], \"selectFields\": [\"status\", \"assignee\", \"due_date\"], \"pagination\": { \"limit\": 50 } }. Example 2 (orphan documents): { \"target\": \"entities\", \"filter\": { \"kind\": \"and\", \"filters\": [{ \"kind\": \"entity_type\", \"directive\": \"document\" }, { \"kind\": \"incoming_link_count\", \"op\": \"eq\", \"value\": 0 }] } }. Example 3 (blocks modified since date): { \"target\": \"blocks\", \"filter\": { \"kind\": \"modified_since\", \"timestamp\": \"2026-12-01\" }, \"sort\": [{ \"by\": \"modified\", \"direction\": \"desc\" }] }.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "enum": ["entities", "blocks"],
                        "default": "entities",
                        "description": "Query granularity: 'entities' (default) or 'blocks' (Top-Level Blocks)."
                    },
                    "filter": {
                        "type": ["object", "null"],
                        "description": "Optional composable filter tree tagged by 'kind'. Supported kinds: 'and' ({filters}), 'or' ({filters}), 'not' ({filter}), 'entity_type' ({directive}), 'block_type' ({directive}), 'path_prefix' ({prefix}), 'entity_id' ({entityId}), 'field' ({field, op, value?, values?, blockDirective?, argIndex?, caseSensitive?}), 'modified_since' ({timestamp}), 'modified_before' ({timestamp}), 'links_to' ({targetEntityId}), 'linked_from' ({sourceEntityId}), 'incoming_link_count' ({op, value}), 'outgoing_link_count' ({op, value}), 'has_validation_errors' ({value}), 'missing_required_fields' ({value}). Max nesting depth 8, max 64 predicates, max 64 values in 'in'."
                    },
                    "sort": {
                        "type": "array",
                        "maxItems": 4,
                        "description": "Optional ordered sort clauses (max 4), always followed by deterministic entityId/blockId tie-breakers.",
                        "items": {
                            "type": "object",
                            "required": ["by"],
                            "properties": {
                                "by": {
                                    "type": "string",
                                    "enum": ["field", "incoming_link_count", "modified", "path", "position", "title"]
                                },
                                "direction": {
                                    "type": "string",
                                    "enum": ["asc", "desc"],
                                    "default": "asc"
                                },
                                "field": {
                                    "type": ["string", "null"],
                                    "description": "Required when by='field'."
                                },
                                "blockDirective": {
                                    "type": ["string", "null"],
                                    "description": "Optional Top-Level Block directive when sorting target='entities' by a block field (for example 'properties')."
                                }
                            }
                        }
                    },
                    "selectFields": {
                        "type": ["array", "null"],
                        "maxItems": 64,
                        "items": { "type": "string" },
                        "description": "Optional field projection limiting returned fields per hit (omit or null for all fields; empty array [] omits fields)."
                    },
                    "pagination": {
                        "type": "object",
                        "properties": {
                            "limit": {
                                "type": ["integer", "null"],
                                "minimum": 1,
                                "maximum": 200,
                                "description": "Maximum items per page (1..=200, default 50)."
                            },
                            "offset": {
                                "type": ["integer", "null"],
                                "minimum": 0,
                                "maximum": 250_000,
                                "description": "Zero-based result offset."
                            },
                            "cursor": {
                                "type": ["string", "null"],
                                "description": "Opaque continuation cursor ('offset:<N>') returned by a previous page; overrides offset."
                            }
                        }
                    }
                }
            },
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
                    "changeGroupId": {
                        "type": ["string", "null"],
                        "description": "Optional active changeGroupId from begin_change_group. If the group was started with dryRun=true, save_entity runs Stage 1 + Stage 2 preview only without modifying disk."
                    },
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
            "name": "get_sync_conflict",
            "title": "Get sync conflict",
            "description": "Inspect one unresolved persistent synchronization conflict including base/local/remote previews, .nom per-block diffs, live local revision, and allowed resolution strategies. Resolving conflicts remains an explicit user action in the UI or HTTP/IPC API and is not exposed on MCP.",
            "inputSchema": {
                "type": "object",
                "required": ["conflictId"],
                "properties": {
                    "conflictId": {
                        "type": "string",
                        "description": "Deterministic sync conflict identifier returned by list_sync_conflicts (for example 'sc-0123456789abcdef')."
                    }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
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
        json!({
            "name": "get_sync_status",
            "title": "Get sync status",
            "description": "Read the active vault's synchronization status, baseline count, unresolved conflict count, last sync timestamp, and sanitized WebDAV readiness flags (read-only). Configuring, testing, or triggering remote sync remains restricted to UI/HTTP/IPC outside MCP.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_sync_conflicts",
            "title": "List sync conflicts",
            "description": "List all unresolved multi-device synchronization conflicts persisted in .stratomicon/sync/conflicts.json (read-only). Resolving sync conflicts requires explicit user approval outside MCP.",
            "inputSchema": { "type": "object", "additionalProperties": false },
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
    fn tool_catalog_is_sorted_has_42_entries_and_declares_strict_zero_param_schemas() {
        let definitions = list_tool_definitions();
        assert_eq!(definitions.len(), 42);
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
