// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for Stratomicon's generic, entity-blind, schema-aware Query Engine:
//! real-world entity/block/graph/timestamp/validation queries, deterministic pagination,
//! SQL parameterization and resource bounds, degraded/rebuilding gating, parallel reads,
//! and automatic `SQLite` v5 -> v6 schema rebuild parity.

#![forbid(unsafe_code)]

use crate::common;

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::thread;

    use rusqlite::Connection;
    use stratomicon_core::{
        ArgumentToken, BlockFieldProjection, BlockMember, BlockNode, CoreApi, CoreError,
        CreateEntityRequest, FieldFilterOp, FieldNode, IndexHealthStatus, QueryComparisonOp,
        QueryFilter, QueryPagination, QueryResultItem, QuerySort, QuerySortBy, QuerySortDirection,
        QueryTarget, QueryValue, VaultQuery, MAX_QUERY_FILTER_DEPTH, MAX_QUERY_IN_VALUES,
        MAX_QUERY_LIMIT, MAX_QUERY_OFFSET, MAX_QUERY_PREDICATES, MAX_QUERY_SELECT_BLOCK_DIRECTIVES,
        MAX_QUERY_SELECT_FIELDS, MAX_QUERY_SORT_TERMS, MAX_QUERY_VALUE_BYTES,
    };

    use super::common;

    const ACME_PLUGIN_MANIFEST: &str = r#"NOM 1.0.0

plugin 9aCmEpLg01 2026-12-01T00:00:00Z {
    plugin_spec 0.5.0
    id acme
    name "Acme Work"
    version 0.1.0
    description "Test external ruleset plugin for generic query engine verification."
    origin external

    ruleset_file rs-acme 2026-12-01T00:00:00Z {
        path "rulesets/acme.nom"
    }
}
"#;

    const ACME_RULESET_NOM: &str = r"NOM 1.0.0

ruleset 9aCmErUl01 2026-12-01T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme

    entity_rule ent-task 2026-12-01T00:00:00Z {
        directive acme::task
        blocks open

        field status {
            name status
            cardinality 1 1
            arg 1 {
                type enum
                values open in_progress done
            }
        }

        field assignee {
            name assignee
            cardinality 1 1
            arg 1 {
                type string
            }
        }

        field priority {
            name priority
            cardinality 0 1
            arg 1 {
                type int
                range 1 100
            }
        }

        field estimate-hours {
            name estimate_hours
            cardinality 0 1
            arg 1 {
                type float
            }
        }

        field due-date {
            name due_date
            cardinality 0 1
            arg 1 {
                type date
            }
        }

        field archived {
            name archived
            cardinality 0 1
            arg 1 {
                type bool
            }
        }

        field project {
            name project
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }

        field tags {
            name tags
            cardinality 0 8
            arg 1 {
                type string
            }
        }
    }

    entity_rule ent-contract 2026-12-01T00:00:00Z {
        directive acme::contract
        blocks open

        field customer {
            name customer
            cardinality 1 1
            arg 1 {
                type string
            }
        }

        field expires-on {
            name expires_on
            cardinality 1 1
            arg 1 {
                type date
            }
        }

        field annual-value {
            name annual_value
            cardinality 0 1
            arg 1 {
                type float
            }
        }
    }

    block_rule blk-update 2026-12-01T00:00:00Z {
        directive acme::update
        applies_to acme::task

        field severity {
            name severity
            cardinality 0 1
            arg 1 {
                type int
            }
        }

        field summary {
            name summary
            cardinality 1 1
            arg 1 {
                type string
            }
        }
    }
}
";

    fn write_file(vault_dir: &Path, relative_path: &str, content: &str) {
        let full_path = vault_dir.join(relative_path);
        if let Some(parent) = full_path.parent() {
            fs::create_dir_all(parent).expect("create fixture parent dir");
        }
        fs::write(full_path, content).expect("write fixture file");
    }

    fn install_acme_plugin(vault_dir: &Path) {
        let plugin_dir = vault_dir.join(".stratomicon").join("plugins").join("acme");
        fs::create_dir_all(plugin_dir.join("rulesets")).expect("create plugin dirs");
        fs::write(plugin_dir.join("plugin.nom"), ACME_PLUGIN_MANIFEST).expect("write plugin.nom");
        fs::write(
            plugin_dir.join("rulesets").join("acme.nom"),
            ACME_RULESET_NOM,
        )
        .expect("write acme ruleset");
    }

    fn open_acme_vault(label: &str, seed_fixtures: impl FnOnce(&Path)) -> (PathBuf, CoreApi) {
        let vault_dir = common::unique_temp_vault(label);
        fs::create_dir_all(&vault_dir).expect("create temp vault");
        install_acme_plugin(&vault_dir);
        seed_fixtures(&vault_dir);

        let mut core = common::core_with_app_plugins();
        let vault_str = vault_dir.to_str().expect("utf8 vault path");
        let _ = core.open_vault(vault_str, false).expect("initial open");
        let _ = core
            .set_allow_external_plugins(true)
            .expect("allow external plugins");
        let _ = core.set_plugin_enabled("acme", true).expect("enable acme");
        let _ = core
            .rebuild_index()
            .expect("rebuild index with acme ruleset");
        (vault_dir, core)
    }

    fn seed_rich_domain_vault(vault_dir: &Path) {
        // 1. Documents (for graph/orphan/properties/blocks queries)
        write_file(
            vault_dir,
            "docs/Hub.nom",
            r#"NOM 1.0.0

document 4dOcHuB001 2026-12-05T10:00:00Z {
    doc_spec 0.1.0

    properties p1 2026-12-05T10:00:00Z {
        owner "alice"
        category "architecture"
    }

    text b1 2026-12-05T10:00:00Z {
        body "Links to [[4dOcRef002|Reference]]"
    }
}
"#,
        );
        write_file(
            vault_dir,
            "docs/Reference.nom",
            r#"NOM 1.0.0

document 4dOcRef002 2026-12-12T08:00:00Z {
    doc_spec 0.1.0

    properties p2 2026-12-12T08:00:00Z {
        owner "bob"
        category "guide"
    }

    text b2 2026-12-15T14:30:00Z {
        body "Updated reference details."
    }
}
"#,
        );
        write_file(
            vault_dir,
            "docs/OrphanNote.nom",
            r#"NOM 1.0.0

document 4dOcOrP003 2026-12-02T09:00:00Z {
    doc_spec 0.1.0

    text b3 2026-12-02T09:00:00Z {
        body "Nobody links to this document."
    }
}
"#,
        );

        // 2. Tasks (mixed statuses, assignees, numeric priority including 2 vs 10, floats, bools, field_ref project)
        write_file(
            vault_dir,
            "tasks/DeployApi.nom",
            r#"NOM 1.0.0

acme::task 4tSkAlP001 2026-12-14T11:00:00Z {
    status open
    assignee "Alice"
    priority 10
    estimate_hours 4.5
    due_date 2026-12-20
    archived false
    project 4dOcHuB001
    tags "backend"
    tags "urgent"

    acme::update u1 2026-12-16T09:00:00Z {
        severity 3
        summary "API deployment checklist ready."
    }
}
"#,
        );
        write_file(
            vault_dir,
            "tasks/FixLogin.nom",
            r#"NOM 1.0.0

acme::task 4tSkBeT002 2026-12-15T12:00:00Z {
    status open
    assignee "alice"
    priority 2
    estimate_hours 1.25
    due_date 2026-12-18
    archived false
    project 4dOcHuB001
    tags "security"

    acme::update u2 2026-12-19T17:45:00Z {
        severity 5
        summary "Login token race reproduced."
    }
}
"#,
        );
        write_file(
            vault_dir,
            "tasks/ClosedTask.nom",
            r#"NOM 1.0.0

acme::task 4tSkGaM003 2026-12-03T12:00:00Z {
    status done
    assignee "alice"
    priority 1
    due_date 2026-12-01
    archived true
}
"#,
        );
        write_file(
            vault_dir,
            "tasks/BobTask.nom",
            r#"NOM 1.0.0

acme::task 4tSkDeL004 2026-12-11T12:00:00Z {
    status in_progress
    assignee "bob"
    priority 5
    due_date 2026-12-22
    archived false
}
"#,
        );
        // Task with MISSING required field `assignee` AND invalid status enum value -> validation error + missing required field
        write_file(
            vault_dir,
            "tasks/BrokenTask.nom",
            r"NOM 1.0.0

acme::task 4tSkBrK005 2026-12-13T12:00:00Z {
    status invalid_state
}
",
        );

        // 3. Contracts (date range filtering)
        write_file(
            vault_dir,
            "contracts/Northwind.nom",
            r#"NOM 1.0.0

acme::contract 4cNtNrT001 2026-12-01T00:00:00Z {
    customer "Northwind GmbH"
    expires_on 2026-06-15
    annual_value 12500.5
}
"#,
        );
        write_file(
            vault_dir,
            "contracts/Contoso.nom",
            r#"NOM 1.0.0

acme::contract 4cNtCnT002 2026-12-01T00:00:00Z {
    customer "Contoso AG"
    expires_on 2026-09-30
    annual_value 48000.0
}
"#,
        );
        write_file(
            vault_dir,
            "contracts/Fabrikam.nom",
            r#"NOM 1.0.0

acme::contract 4cNtFbK003 2026-12-01T00:00:00Z {
    customer "Fabrikam Ltd"
    expires_on 2027-01-15
    annual_value 9500.0
}
"#,
        );

        // 4. Unrecognized custom entity (tests dynamic/untyped field graceful handling)
        write_file(
            vault_dir,
            "misc/Asset.nom",
            r#"NOM 1.0.0

inventory_item 4iNvAsS001 2026-12-08T10:00:00Z {
    sku "SRV-42"
    rack_units 4
    active true
}
"#,
        );
    }

    fn entity_ids(result: &stratomicon_core::QueryResult) -> Vec<String> {
        let mut ids = Vec::with_capacity(result.items.len());
        for item in &result.items {
            assert!(
                matches!(item, QueryResultItem::Entity(_)),
                "expected entity hit"
            );
            if let QueryResultItem::Entity(hit) = item {
                ids.push(hit.id.clone());
            }
        }
        ids
    }

    fn block_ids(result: &stratomicon_core::QueryResult) -> Vec<String> {
        let mut ids = Vec::with_capacity(result.items.len());
        for item in &result.items {
            assert!(
                matches!(item, QueryResultItem::Block(_)),
                "expected block hit"
            );
            if let QueryResultItem::Block(hit) = item {
                ids.push(format!("{}:{}", hit.entity_id, hit.block_id));
            }
        }
        ids
    }

    #[test]
    fn real_world_queries_cover_types_fields_dates_orphans_blocks_validation_and_projection() {
        let (vault_dir, core) = open_acme_vault("query-real-world", seed_rich_domain_vault);

        // Use case 1: All entities of a specific type.
        let all_contracts = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::EntityType {
                    directive: "acme::contract".to_owned(),
                }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Title,
                    direction: QuerySortDirection::Asc,
                    field: None,
                }],
                ..VaultQuery::default()
            })
            .expect("query all contracts");
        assert_eq!(all_contracts.total_count, 3);
        assert_eq!(
            entity_ids(&all_contracts),
            vec!["4cNtCnT002", "4cNtFbK003", "4cNtNrT001"]
        );

        // Use case 2: Open tasks of an employee sorted numerically by priority (2 < 10, not "10" < "2")
        // with select_fields projection.
        let alice_open_tasks = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "acme::task".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "status".to_owned(),
                            op: FieldFilterOp::Eq,
                            value: Some(QueryValue::String("open".to_owned())),
                            values: None,
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "assignee".to_owned(),
                            op: FieldFilterOp::Eq,
                            value: Some(QueryValue::String("alice".to_owned())),
                            values: None,
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "archived".to_owned(),
                            op: FieldFilterOp::Eq,
                            value: Some(QueryValue::Bool(false)),
                            values: None,
                        },
                    ],
                }),
                select_fields: Some(vec!["status".to_owned(), "priority".to_owned()]),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("priority".to_owned()),
                }],
                ..VaultQuery::default()
            })
            .expect("query alice open tasks");
        assert_eq!(alice_open_tasks.total_count, 2);
        assert_eq!(
            entity_ids(&alice_open_tasks),
            vec!["4tSkBeT002", "4tSkAlP001"]
        );
        for item in &alice_open_tasks.items {
            assert!(matches!(item, QueryResultItem::Entity(_)));
            let QueryResultItem::Entity(hit) = item else {
                continue;
            };
            let names: Vec<&str> = hit.fields.iter().map(|f| f.name.as_str()).collect();
            assert_eq!(names, vec!["status", "priority"]);
            assert!(hit.revision.starts_with("sha256:"));
            assert_eq!(hit.validation_status, "matched");
            assert!(!hit.has_validation_errors);
        }

        // Empty projection `Some([])` returns zero fields without error.
        let no_fields_query = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::EntityId {
                    entity_id: "4tSkAlP001".to_owned(),
                }),
                select_fields: Some(Vec::new()),
                ..VaultQuery::default()
            })
            .expect("query with empty field projection");
        assert_eq!(no_fields_query.items.len(), 1);
        if let QueryResultItem::Entity(hit) = &no_fields_query.items[0] {
            assert_eq!(hit.fields, Vec::new());
        }

        // Use case 3: Contracts expiring in a date range (2026-06-01 ..= 2026-09-30), sorted by expires_on.
        let expiring_contracts = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "acme::contract".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "expires_on".to_owned(),
                            op: FieldFilterOp::Gte,
                            value: Some(QueryValue::String("2026-06-01".to_owned())),
                            values: None,
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "expires_on".to_owned(),
                            op: FieldFilterOp::Lte,
                            value: Some(QueryValue::String("2026-09-30".to_owned())),
                            values: None,
                        },
                    ],
                }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("expires_on".to_owned()),
                }],
                ..VaultQuery::default()
            })
            .expect("query expiring contracts");
        assert_eq!(
            entity_ids(&expiring_contracts),
            vec!["4cNtNrT001", "4cNtCnT002"]
        );

        // Use case 4: Orphan documents (incoming_link_count == 0) + graph links_to / linked_from.
        let orphan_docs = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "document".to_owned(),
                        },
                        QueryFilter::IncomingLinkCount {
                            op: QueryComparisonOp::Eq,
                            value: 0,
                        },
                    ],
                }),
                ..VaultQuery::default()
            })
            .expect("query orphan documents");
        // Hub has 2 incoming field_ref links from tasks; Reference has 1 inline link from Hub; only OrphanNote has 0.
        assert_eq!(entity_ids(&orphan_docs), vec!["4dOcOrP003"]);

        let linked_to_hub = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::LinksTo {
                    target_entity_id: "4dOcHuB001".to_owned(),
                }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Title,
                    direction: QuerySortDirection::Asc,
                    field: None,
                }],
                ..VaultQuery::default()
            })
            .expect("query entities linking to Hub via field_ref");
        assert_eq!(entity_ids(&linked_to_hub), vec!["4tSkAlP001", "4tSkBeT002"]);

        let linked_from_hub = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::LinkedFrom {
                    source_entity_id: "4dOcHuB001".to_owned(),
                }),
                ..VaultQuery::default()
            })
            .expect("query entities linked from Hub via inline link");
        assert_eq!(entity_ids(&linked_from_hub), vec!["4dOcRef002"]);

        // Use case 5: Top-Level Blocks modified since 2026-12-15 sorted newest-first.
        let recent_blocks = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::ModifiedSince {
                    timestamp: "2026-12-15".to_owned(),
                }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Modified,
                    direction: QuerySortDirection::Desc,
                    field: None,
                }],
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("query recent blocks");
        assert_eq!(
            block_ids(&recent_blocks),
            vec!["4tSkBeT002:u2", "4tSkAlP001:u1", "4dOcRef002:b2"]
        );

        // Block-level numeric field filter on `acme::update` blocks (`severity >= 4`).
        let high_sev_blocks = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::BlockType {
                            directive: "acme::update".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "severity".to_owned(),
                            op: FieldFilterOp::Gte,
                            value: Some(QueryValue::Int(4)),
                            values: None,
                        },
                    ],
                }),
                select_fields: Some(vec!["summary".to_owned()]),
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("query high severity blocks");
        assert_eq!(block_ids(&high_sev_blocks), vec!["4tSkBeT002:u2"]);
        if let QueryResultItem::Block(hit) = &high_sev_blocks.items[0] {
            assert_eq!(hit.fields.len(), 1);
            assert_eq!(hit.fields[0].name, "summary");
        }

        // Use case 6: Entities with validation errors and missing required fields.
        let missing_required = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::MissingRequiredFields { value: true }),
                ..VaultQuery::default()
            })
            .expect("query missing required fields");
        assert_eq!(entity_ids(&missing_required), vec!["4tSkBrK005"]);
        if let QueryResultItem::Entity(hit) = &missing_required.items[0] {
            assert!(hit.has_validation_errors);
            assert!(hit.has_missing_required_fields);
            assert!(hit.validation_error_count >= 2);
        }

        let valid_tasks = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "acme::task".to_owned(),
                        },
                        QueryFilter::HasValidationErrors { value: false },
                    ],
                }),
                ..VaultQuery::default()
            })
            .expect("query valid tasks");
        assert_eq!(valid_tasks.total_count, 4);

        // Entity-level query filtering by `properties` block field (`block_directive = Some("properties")`)
        // plus `Not`, `Or`, `In`, `Contains`, `Missing`, `PathPrefix`, and dynamic untyped entity fields.
        let docs_by_alice = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::PathPrefix {
                            prefix: "docs".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: Some("properties".to_owned()),
                            case_sensitive: None,
                            field: "owner".to_owned(),
                            op: FieldFilterOp::Eq,
                            value: Some(QueryValue::String("alice".to_owned())),
                            values: None,
                        },
                    ],
                }),
                ..VaultQuery::default()
            })
            .expect("query document by properties block field");
        assert_eq!(entity_ids(&docs_by_alice), vec!["4dOcHuB001"]);

        // `Not` over missing field (must include tasks lacking `due_date`, proving zero 3-valued NULL traps).
        let tasks_not_due_2026_12_18 = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "acme::task".to_owned(),
                        },
                        QueryFilter::Not {
                            filter: Box::new(QueryFilter::Field {
                                arg_index: None,
                                block_directive: None,
                                case_sensitive: None,
                                field: "due_date".to_owned(),
                                op: FieldFilterOp::Eq,
                                value: Some(QueryValue::String("2026-12-18".to_owned())),
                                values: None,
                            }),
                        },
                    ],
                }),
                ..VaultQuery::default()
            })
            .expect("query NOT over nullable field");
        assert_eq!(tasks_not_due_2026_12_18.total_count, 4);
        assert!(entity_ids(&tasks_not_due_2026_12_18).contains(&"4tSkBrK005".to_owned()));

        // `In`, `Contains`, `Missing`, and dynamic untyped entity (`inventory_item`).
        let in_statuses = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "status".to_owned(),
                    op: FieldFilterOp::In,
                    value: None,
                    values: Some(vec![
                        QueryValue::String("done".to_owned()),
                        QueryValue::String("in_progress".to_owned()),
                    ]),
                }),
                ..VaultQuery::default()
            })
            .expect("query status IN");
        assert_eq!(in_statuses.total_count, 2);

        let dynamic_item = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "inventory_item".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "rack_units".to_owned(),
                            op: FieldFilterOp::Gte,
                            value: Some(QueryValue::Int(4)),
                            values: None,
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: Some(true),
                            field: "sku".to_owned(),
                            op: FieldFilterOp::Contains,
                            value: Some(QueryValue::String("SRV".to_owned())),
                            values: None,
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "retired_on".to_owned(),
                            op: FieldFilterOp::Missing,
                            value: None,
                            values: None,
                        },
                    ],
                }),
                ..VaultQuery::default()
            })
            .expect("query dynamic unrecognized entity fields");
        assert_eq!(entity_ids(&dynamic_item), vec!["4iNvAsS001"]);

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn pagination_is_deterministic_with_zero_duplicates_or_omissions_for_entities_and_blocks() {
        let (vault_dir, core) = open_acme_vault("query-pagination", |dir| {
            // Create 17 tasks with tied priorities to exercise deterministic ID tie-breaking across pages.
            for idx in 1..=17_u32 {
                let entity_id = format!("4pAgE{idx:05}");
                let priority = (idx % 3) + 1;
                let content = format!(
                    concat!(
                        "NOM 1.0.0\n\n",
                        "acme::task {entity_id} 2026-12-10T00:00:00Z {{\n",
                        "    status open\n",
                        "    assignee \"team\"\n",
                        "    priority {priority}\n",
                        "    acme::update blkA 2026-12-10T00:00:00Z {{\n",
                        "        summary \"First block {idx}\"\n",
                        "    }}\n",
                        "    acme::update blkB 2026-12-11T00:00:00Z {{\n",
                        "        summary \"Second block {idx}\"\n",
                        "    }}\n",
                        "}}\n"
                    ),
                    entity_id = entity_id,
                    priority = priority,
                    idx = idx,
                );
                write_file(dir, &format!("tasks/Task{idx:02}.nom"), &content);
            }
        });

        // Cursor pagination across all 17 entities (page size 4 -> 5 pages).
        let mut cursor: Option<String> = None;
        let mut seen_ids = Vec::new();
        let mut pages = 0_usize;
        loop {
            let page = core
                .query_vault(&VaultQuery {
                    filter: Some(QueryFilter::EntityType {
                        directive: "acme::task".to_owned(),
                    }),
                    pagination: QueryPagination {
                        cursor: cursor.clone(),
                        limit: Some(4),
                        offset: None,
                    },
                    sort: vec![QuerySort {
                        block_directive: None,
                        by: QuerySortBy::Field,
                        direction: QuerySortDirection::Asc,
                        field: Some("priority".to_owned()),
                    }],
                    ..VaultQuery::default()
                })
                .expect("paginated entity query");
            assert_eq!(page.total_count, 17);
            assert_eq!(page.limit, 4);
            seen_ids.extend(entity_ids(&page));
            pages += 1;
            if page.has_more {
                assert!(page.next_cursor.is_some());
                assert_eq!(page.next_offset, Some(page.offset + page.items.len()));
                cursor = page.next_cursor;
            } else {
                assert!(page.next_cursor.is_none());
                assert!(page.next_offset.is_none());
                break;
            }
        }
        assert_eq!(pages, 5);
        assert_eq!(seen_ids.len(), 17);
        let unique: BTreeSet<&str> = seen_ids.iter().map(String::as_str).collect();
        assert_eq!(unique.len(), 17);

        // Offset pagination matches exact same ordering as cursor pagination.
        let full = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::EntityType {
                    directive: "acme::task".to_owned(),
                }),
                pagination: QueryPagination {
                    cursor: None,
                    limit: Some(50),
                    offset: Some(0),
                },
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("priority".to_owned()),
                }],
                ..VaultQuery::default()
            })
            .expect("full entity query");
        assert_eq!(entity_ids(&full), seen_ids);

        // Block pagination across all 34 blocks (page size 7 -> 5 pages).
        let mut block_cursor: Option<String> = None;
        let mut seen_blocks = Vec::new();
        loop {
            let page = core
                .query_vault(&VaultQuery {
                    pagination: QueryPagination {
                        cursor: block_cursor.clone(),
                        limit: Some(7),
                        offset: None,
                    },
                    sort: vec![QuerySort {
                        block_directive: None,
                        by: QuerySortBy::Modified,
                        direction: QuerySortDirection::Desc,
                        field: None,
                    }],
                    target: QueryTarget::Blocks,
                    ..VaultQuery::default()
                })
                .expect("paginated block query");
            assert_eq!(page.total_count, 34);
            seen_blocks.extend(block_ids(&page));
            if page.has_more {
                block_cursor = page.next_cursor;
            } else {
                break;
            }
        }
        assert_eq!(seen_blocks.len(), 34);
        let unique_blocks: BTreeSet<&str> = seen_blocks.iter().map(String::as_str).collect();
        assert_eq!(unique_blocks.len(), 34);

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn security_sql_injection_payloads_and_resource_limits_fail_safely() {
        let (vault_dir, core) = open_acme_vault("query-security", seed_rich_domain_vault);

        // 1. SQL injection payloads in filter values are strictly bound parameters -> 0 unintended hits, intact DB.
        let sqli_values = [
            "open' OR '1'='1",
            "'; DROP TABLE entities; --",
            "\" UNION SELECT id FROM entities --",
            "1; DELETE FROM links; --",
        ];
        for payload in sqli_values {
            let res = core
                .query_vault(&VaultQuery {
                    filter: Some(QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "status".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String(payload.to_owned())),
                        values: None,
                    }),
                    ..VaultQuery::default()
                })
                .expect("parameterized sqli value must execute safely without error");
            assert_eq!(
                res.total_count, 0,
                "sqli payload `{payload}` must not match"
            );
        }
        // Verify DB is completely intact after SQLi probes.
        let intact = core
            .query_vault(&VaultQuery::default())
            .expect("vault must remain intact after SQLi attempts");
        assert_eq!(intact.total_count, 12);

        // 2. SQL injection payloads in identifiers / paths -> InvalidQuery upfront.
        let bad_identifier_queries = vec![
            VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "status' OR 1=1--".to_owned(),
                    op: FieldFilterOp::Exists,
                    value: None,
                    values: None,
                }),
                ..VaultQuery::default()
            },
            VaultQuery {
                filter: Some(QueryFilter::EntityType {
                    directive: "acme::task; DROP TABLE entities".to_owned(),
                }),
                ..VaultQuery::default()
            },
            VaultQuery {
                filter: Some(QueryFilter::PathPrefix {
                    prefix: "../etc/passwd".to_owned(),
                }),
                ..VaultQuery::default()
            },
            VaultQuery {
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("priority; DROP TABLE entities".to_owned()),
                }],
                ..VaultQuery::default()
            },
        ];
        for bad_query in bad_identifier_queries {
            assert!(
                matches!(
                    core.query_vault(&bad_query),
                    Err(CoreError::InvalidQuery { .. })
                ),
                "malicious identifier/path must return InvalidQuery"
            );
        }

        // 3. Hard resource limits -> InvalidQuery.
        // Limit 0 and Limit > MAX_QUERY_LIMIT
        for bad_limit in [0, MAX_QUERY_LIMIT + 1] {
            assert!(matches!(
                core.query_vault(&VaultQuery {
                    pagination: QueryPagination {
                        limit: Some(bad_limit),
                        ..QueryPagination::default()
                    },
                    ..VaultQuery::default()
                }),
                Err(CoreError::InvalidQuery { .. })
            ));
        }
        // Offset > MAX_QUERY_OFFSET
        assert!(matches!(
            core.query_vault(&VaultQuery {
                pagination: QueryPagination {
                    offset: Some(MAX_QUERY_OFFSET + 1),
                    ..QueryPagination::default()
                },
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        // Malformed cursor
        assert!(matches!(
            core.query_vault(&VaultQuery {
                pagination: QueryPagination {
                    cursor: Some("not-a-cursor".to_owned()),
                    ..QueryPagination::default()
                },
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        // Nesting depth > MAX_QUERY_FILTER_DEPTH
        let mut deep = QueryFilter::EntityType {
            directive: "document".to_owned(),
        };
        for _ in 0..=MAX_QUERY_FILTER_DEPTH {
            deep = QueryFilter::Not {
                filter: Box::new(deep),
            };
        }
        assert!(matches!(
            core.query_vault(&VaultQuery {
                filter: Some(deep),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        // Predicate count > MAX_QUERY_PREDICATES
        let too_many_predicates = (0..=MAX_QUERY_PREDICATES)
            .map(|_| QueryFilter::EntityType {
                directive: "document".to_owned(),
            })
            .collect();
        assert!(matches!(
            core.query_vault(&VaultQuery {
                filter: Some(QueryFilter::Or {
                    filters: too_many_predicates
                }),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        // IN list length > MAX_QUERY_IN_VALUES
        let too_many_in_values = (0..=MAX_QUERY_IN_VALUES)
            .map(|i| QueryValue::String(format!("v{i}")))
            .collect();
        assert!(matches!(
            core.query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "status".to_owned(),
                    op: FieldFilterOp::In,
                    value: None,
                    values: Some(too_many_in_values),
                }),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        // Too many sort terms & select_fields
        let too_many_sorts = (0..=MAX_QUERY_SORT_TERMS)
            .map(|_| QuerySort {
                block_directive: None,
                by: QuerySortBy::Title,
                direction: QuerySortDirection::Asc,
                field: None,
            })
            .collect();
        assert!(matches!(
            core.query_vault(&VaultQuery {
                sort: too_many_sorts,
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        let too_many_select: Vec<String> = (0..=MAX_QUERY_SELECT_FIELDS)
            .map(|i| format!("field_{i}"))
            .collect();
        assert!(matches!(
            core.query_vault(&VaultQuery {
                select_fields: Some(too_many_select),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        // Oversized value string, NUL byte, non-finite float, schema type mismatch
        assert!(matches!(
            core.query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "assignee".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("a".repeat(MAX_QUERY_VALUE_BYTES + 1))),
                    values: None,
                }),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        assert!(matches!(
            core.query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "estimate_hours".to_owned(),
                    op: FieldFilterOp::Gt,
                    value: Some(QueryValue::Float(f64::NAN)),
                    values: None,
                }),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        // Schema type mismatch: `priority` is `int`, comparing against string fails cleanly
        assert!(matches!(
            core.query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "acme::task".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "priority".to_owned(),
                            op: FieldFilterOp::Gt,
                            value: Some(QueryValue::String("high".to_owned())),
                            values: None,
                        },
                    ],
                }),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn degraded_and_rebuilding_states_return_index_degraded_and_parallel_reads_and_v5_migration_succeed(
    ) {
        let (vault_dir, mut core) =
            open_acme_vault("query-health-parallel", seed_rich_domain_vault);
        let read_handle = core.read_handle();

        // 1. Parallel CoreReadHandle queries across 6 threads return identical results.
        let query = VaultQuery {
            filter: Some(QueryFilter::EntityType {
                directive: "acme::task".to_owned(),
            }),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: QuerySortDirection::Asc,
                field: Some("priority".to_owned()),
            }],
            ..VaultQuery::default()
        };
        let expected = core.query_vault(&query).expect("direct query");
        let mut threads = Vec::new();
        for _ in 0..6 {
            let handle = read_handle.clone();
            let query_clone = query.clone();
            threads.push(thread::spawn(move || handle.query_vault(&query_clone)));
        }
        for handle in threads {
            let result = handle
                .join()
                .expect("join reader")
                .expect("parallel query must succeed");
            assert_eq!(result, expected);
        }

        // 2. While index is `Rebuilding`, BOTH CoreApi and CoreReadHandle reject with IndexDegraded.
        let prepared = core.begin_index_rebuild().expect("begin rebuild");
        assert_eq!(
            core.get_index_health().expect("health").status,
            IndexHealthStatus::Rebuilding
        );
        assert!(matches!(
            core.query_vault(&query),
            Err(CoreError::IndexDegraded)
        ));
        assert!(matches!(
            read_handle.query_vault(&query),
            Err(CoreError::IndexDegraded)
        ));
        let built = prepared.build_staging().expect("build staging");
        let _ = core.commit_index_rebuild(built).expect("commit rebuild");
        assert_eq!(
            read_handle.query_vault(&query).expect("post-rebuild query"),
            expected
        );

        // 3. Simulate legacy SQLite v5 database -> reopening automatically migrates & rebuilds to v6.
        let db_path = core
            .active_vault_db_dir()
            .expect("active vault db dir before close")
            .join("index.sqlite3");
        assert!(core.close_vault(), "close vault must return true");
        {
            let conn = Connection::open(&db_path).expect("open sqlite for v5 downgrade sim");
            conn.pragma_update(None, "user_version", 5_i64)
                .expect("set user_version=5");
        }
        let vault_str = vault_dir.to_str().expect("utf8 vault path");
        let reopened = core.open_vault(vault_str, false).expect("reopen vault");
        assert_eq!(reopened.index_health.status, IndexHealthStatus::Current);
        assert_eq!(
            core.query_vault(&query)
                .expect("query after v5->v6 auto-migration"),
            expected
        );

        // 4. Unrecoverable Degraded index -> BOTH CoreApi and CoreReadHandle return IndexDegraded.
        assert!(core.close_vault(), "close vault before degrade");
        for suffix in ["", "-wal", "-shm"] {
            let target = PathBuf::from(format!("{}{suffix}", db_path.display()));
            let _ = fs::remove_file(&target);
        }
        fs::create_dir_all(&db_path).expect("replace index.sqlite3 with blocking directory");
        let degraded_snapshot = core
            .open_vault(vault_str, false)
            .expect("vault opens cleanly in Degraded state");
        assert_eq!(
            degraded_snapshot.index_health.status,
            IndexHealthStatus::Degraded
        );
        assert!(matches!(
            core.query_vault(&query),
            Err(CoreError::IndexDegraded)
        ));
        assert!(matches!(
            core.read_handle().query_vault(&query),
            Err(CoreError::IndexDegraded)
        ));

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn vault_query_contains_folds_non_ascii_utf8_case_insensitively_across_writer_and_parallel_reads(
    ) {
        let vault_dir = common::unique_temp_vault("unicode-contains");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");
        let vault_str = vault_dir.to_str().expect("utf8 path");

        let mut core = common::core_with_app_plugins();
        let _ = core.open_vault(vault_str, false).expect("open vault");
        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: vec![BlockNode {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString(
                            "Äpfel und Öl aus München".to_owned(),
                        )],
                        name: "body".to_owned(),
                        span: None,
                    })],
                    directive: "text".to_owned(),
                    id: "u1".to_owned(),
                    modified: None,
                    span: None,
                }],
                directive: "document".to_owned(),
                fields: vec![FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
                    name: "doc_spec".to_owned(),
                    span: None,
                }],
                relative_path: Some("Unicode.nom".to_owned()),
                title: String::new(),
            })
            .expect("create unicode document");

        let ci_lower_query = VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: None,
                field: "body".to_owned(),
                op: FieldFilterOp::Contains,
                value: Some(QueryValue::String("äpfel".to_owned())),
                values: None,
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let ci_upper_query = VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: Some("text".to_owned()),
                case_sensitive: Some(false),
                field: "body".to_owned(),
                op: FieldFilterOp::Contains,
                value: Some(QueryValue::String("ÖL AUS MÜNCHEN".to_owned())),
                values: None,
            }),
            target: QueryTarget::Entities,
            ..VaultQuery::default()
        };
        let cs_mismatch_query = VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: Some(true),
                field: "body".to_owned(),
                op: FieldFilterOp::Contains,
                value: Some(QueryValue::String("äpfel".to_owned())),
                values: None,
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };

        // Verify on BOTH single-writer VaultIndex AND parallel ReadOnlyVaultIndex connections.
        for label in ["writer", "parallel"] {
            let lower_res = if label == "writer" {
                core.query_vault(&ci_lower_query).expect("writer ci lower")
            } else {
                core.read_handle()
                    .query_vault(&ci_lower_query)
                    .expect("parallel ci lower")
            };
            assert_eq!(
                lower_res.total_count, 1,
                "{label}: case-insensitive `contains` must match 'Äpfel' with 'äpfel'"
            );
            let upper_res = if label == "writer" {
                core.query_vault(&ci_upper_query).expect("writer ci upper")
            } else {
                core.read_handle()
                    .query_vault(&ci_upper_query)
                    .expect("parallel ci upper")
            };
            assert_eq!(
                upper_res.total_count, 1,
                "{label}: case-insensitive `contains` must match 'Öl aus München' with 'ÖL AUS MÜNCHEN'"
            );
            let cs_res = if label == "writer" {
                core.query_vault(&cs_mismatch_query).expect("writer cs")
            } else {
                core.read_handle()
                    .query_vault(&cs_mismatch_query)
                    .expect("parallel cs")
            };
            assert_eq!(
                cs_res.total_count, 0,
                "{label}: case-sensitive `contains` must NOT match 'Äpfel' with 'äpfel'"
            );
        }

        assert_eq!(created.relative_path, "Unicode.nom");
        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn entities_block_directive_range_conjunction_matches_across_multiple_blocks() {
        let vault_dir = common::unique_temp_vault("multi-block-range");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");
        write_file(
            &vault_dir,
            "docs/MultiHeading.nom",
            r#"NOM 1.0.0

document 4mLtHdG001 2026-12-20T00:00:00Z {
    doc_spec 0.1.0

    heading h1 2026-12-20T00:00:00Z {
        level 1
        text "Intro"
    }

    heading h2 2026-12-20T00:00:00Z {
        level 4
        text "Details"
    }
}
"#,
        );
        write_file(
            &vault_dir,
            "notes/CustomMultiLevel.nom",
            r"NOM 1.0.0

custom_note 4cStMlT002 2026-12-20T00:00:00Z {
    heading h1 2026-12-20T00:00:00Z {
        level 1
        level 4
    }
}
",
        );

        let mut core = common::core_with_app_plugins();
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        let entity_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "document".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: Some("heading".to_owned()),
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::Int(1)),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: Some("heading".to_owned()),
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::Int(4)),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Entities,
            ..VaultQuery::default()
        };
        let entity_result = core.query_vault(&entity_query).expect("valid entity query");
        assert_eq!(entity_ids(&entity_result), vec!["4mLtHdG001"]);

        // Un-narrowed Blocks query must not fuse `level` on `custom_note` (not targeted by blk-heading).
        let block_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "heading".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::Int(1)),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::Int(4)),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let block_result = core.query_vault(&block_query).expect("valid block query");
        assert_eq!(block_ids(&block_result), vec!["4cStMlT002:h1"]);

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn heterogeneous_list_item_matches_depth_kind_and_text_slots_with_and_without_arg_index() {
        let vault_dir = common::unique_temp_vault("list-multi-arg");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");
        write_file(
            &vault_dir,
            "docs/Groceries.nom",
            r#"NOM 1.0.0

document 4gRoCrY001 2026-12-20T00:00:00Z {
    doc_spec 0.1.0

    list l1 2026-12-20T00:00:00Z {
        item 0 unchecked "Buy milk"
        item 1 ordered "Compare organic brands"
        item 0 checked "Bake bread"
    }
}
"#,
        );

        let mut core = common::core_with_app_plugins();
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        let contains_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "list".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "item".to_owned(),
                        op: FieldFilterOp::Contains,
                        value: Some(QueryValue::String("milk".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let contains_result = core
            .query_vault(&contains_query)
            .expect("must match string arg 3 of list item");
        assert_eq!(block_ids(&contains_result), vec!["4gRoCrY001:l1"]);

        let entity_eq_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "document".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: Some("list".to_owned()),
                        case_sensitive: None,
                        field: "item".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("Buy milk".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Entities,
            ..VaultQuery::default()
        };
        let entity_eq_result = core
            .query_vault(&entity_eq_query)
            .expect("entity block_directive list.item eq string");
        assert_eq!(entity_ids(&entity_eq_result), vec!["4gRoCrY001"]);

        let checked_kind_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "list".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: Some(1),
                        block_directive: None,
                        case_sensitive: None,
                        field: "item".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("checked".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let checked_kind_result = core
            .query_vault(&checked_kind_query)
            .expect("list.item arg_index 1 eq checked");
        assert_eq!(block_ids(&checked_kind_result), vec!["4gRoCrY001:l1"]);

        let depth_int_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "list".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: Some(0),
                        block_directive: None,
                        case_sensitive: None,
                        field: "item".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::Int(1)),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let depth_int_result = core
            .query_vault(&depth_int_query)
            .expect("list.item arg_index 0 eq int depth 1");
        assert_eq!(block_ids(&depth_int_result), vec!["4gRoCrY001:l1"]);

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn any_scalar_field_supports_numeric_bool_filters_and_numeric_sort() {
        const WIDGET_MANIFEST: &str = r#"NOM 1.0.0

plugin 9wDgPlG001 2026-12-01T00:00:00Z {
    plugin_spec 0.5.0
    id widget
    name "Widget"
    version 0.1.0
    description "Test plugin with any_scalar and closed rules."
    origin external

    ruleset_file rs-widget 2026-12-01T00:00:00Z {
        path "rulesets/widget.nom"
    }
}
"#;
        const WIDGET_RULESET: &str = r"NOM 1.0.0

ruleset 9wDgRuL001 2026-12-01T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace widget

    entity_rule ent-widget 2026-12-01T00:00:00Z {
        directive widget::item
        blocks open
        field meta {
            name meta
            cardinality 0 1
            arg 1 {
                type any_scalar
            }
        }
    }
}
";

        let vault_dir = common::unique_temp_vault("any-scalar");
        fs::create_dir_all(&vault_dir).expect("create temp vault");
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("widget");
        fs::create_dir_all(plugin_dir.join("rulesets")).expect("create plugin dirs");
        fs::write(plugin_dir.join("plugin.nom"), WIDGET_MANIFEST).expect("write manifest");
        fs::write(
            plugin_dir.join("rulesets").join("widget.nom"),
            WIDGET_RULESET,
        )
        .expect("write ruleset");

        write_file(
            &vault_dir,
            "widgets/Small.nom",
            "NOM 1.0.0\n\nwidget::item 4wDgSmL001 2026-12-20T00:00:00Z {\n    meta 2\n}\n",
        );
        write_file(
            &vault_dir,
            "widgets/Large.nom",
            "NOM 1.0.0\n\nwidget::item 4wDgLrG002 2026-12-20T00:00:00Z {\n    meta 10\n}\n",
        );
        write_file(
            &vault_dir,
            "widgets/Flagged.nom",
            "NOM 1.0.0\n\nwidget::item 4wDgFlG003 2026-12-20T00:00:00Z {\n    meta true\n}\n",
        );

        let mut core = common::core_with_app_plugins();
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let _ = core
            .set_allow_external_plugins(true)
            .expect("allow external");
        let _ = core
            .set_plugin_enabled("widget", true)
            .expect("enable widget");
        let _ = core.rebuild_index().expect("rebuild index");

        let filtered_int = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "widget::item".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "meta".to_owned(),
                            op: FieldFilterOp::Gt,
                            value: Some(QueryValue::Int(5)),
                            values: None,
                        },
                    ],
                }),
                ..VaultQuery::default()
            })
            .expect("any_scalar must accept Int Gt filter");
        assert_eq!(entity_ids(&filtered_int), vec!["4wDgLrG002"]);

        let filtered_bool = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "widget::item".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "meta".to_owned(),
                            op: FieldFilterOp::Eq,
                            value: Some(QueryValue::Bool(true)),
                            values: None,
                        },
                    ],
                }),
                ..VaultQuery::default()
            })
            .expect("any_scalar must accept Bool Eq filter");
        assert_eq!(entity_ids(&filtered_bool), vec!["4wDgFlG003"]);

        let sorted = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::EntityType {
                    directive: "widget::item".to_owned(),
                }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("meta".to_owned()),
                }],
                ..VaultQuery::default()
            })
            .expect("sort any_scalar");
        let ordered_ids = entity_ids(&sorted);
        let small_position = ordered_ids
            .iter()
            .position(|id| id == "4wDgSmL001")
            .expect("small widget present");
        let large_position = ordered_ids
            .iter()
            .position(|id| id == "4wDgLrG002")
            .expect("large widget present");
        assert!(
            small_position < large_position,
            "any_scalar numeric values must sort numerically (2 before 10), got {ordered_ids:?}"
        );

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn declarative_view_entity_id_filter_does_not_collide_across_base62_case() {
        const PROJECT_TASKS_VIEW: &str = r#"NOM 1.0.0

view 7vIwPrJ001 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id project-tasks
    title "Project tasks"
    view_type list
    page_size 50

    source src001 2026-12-23T00:00:00Z {
        target entities
        entity_type acme::task

        filter flt001 {
            field project
            op eq
            value "000000000A"
        }
    }

    column col001 2026-12-23T00:00:00Z {
        field title
        label "Title"
        renderer text
    }
}
"#;

        let (vault_dir, core) = open_acme_vault("base62-view-case", |dir| {
            write_file(
                dir,
                "tasks/UpperProject.nom",
                r#"NOM 1.0.0

acme::task 4tSkUpP001 2026-12-20T00:00:00Z {
    status open
    assignee "alice"
    project 000000000A
}
"#,
            );
            write_file(
                dir,
                "tasks/LowerProject.nom",
                r#"NOM 1.0.0

acme::task 4tSkLoW002 2026-12-20T00:00:00Z {
    status open
    assignee "alice"
    project 000000000a
}
"#,
            );
        });

        let view = stratomicon_core::parse_declarative_view(PROJECT_TASKS_VIEW)
            .expect("parse project tasks view");
        let compiled_query = stratomicon_core::compile_declarative_view_query(
            &view,
            &stratomicon_core::DeclarativeViewQueryOverrides::default(),
        )
        .expect("compile declarative view");
        let result = core.query_vault(&compiled_query).expect("execute view");
        assert_eq!(entity_ids(&result), vec!["4tSkUpP001"]);

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn entities_block_directive_filter_and_sort_ignore_nested_sub_blocks() {
        let vault_dir = common::unique_temp_vault("top-level-block-scope");
        fs::create_dir_all(&vault_dir).expect("create temp vault");

        write_file(
            &vault_dir,
            "docs/NestedOnly.nom",
            r#"NOM 1.0.0

custom_doc 4nStOnL001 2026-12-20T00:00:00Z {
    section s1 2026-12-20T00:00:00Z {
        properties p1 {
            status "open"
        }
    }
}
"#,
        );
        write_file(
            &vault_dir,
            "docs/TopAndNested.nom",
            r#"NOM 1.0.0

custom_doc 4tOpNst002 2026-12-20T00:00:00Z {
    section a1 2026-12-20T00:00:00Z {
        properties p2 {
            status "aaa_nested"
        }
    }

    properties z1 2026-12-20T00:00:00Z {
        status "zzz_top"
    }
}
"#,
        );
        write_file(
            &vault_dir,
            "docs/TopAlpha.nom",
            r#"NOM 1.0.0

custom_doc 4tOpAlp003 2026-12-20T00:00:00Z {
    properties m1 2026-12-20T00:00:00Z {
        status "mmm_top"
    }
}
"#,
        );

        let mut core = common::core_with_app_plugins();
        let snapshot = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        assert_eq!(snapshot.stats.entity_count, 3);

        let eq_nested = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: Some("properties".to_owned()),
                    case_sensitive: None,
                    field: "status".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("open".to_owned())),
                    values: None,
                }),
                target: QueryTarget::Entities,
                ..VaultQuery::default()
            })
            .expect("eq query");
        assert_eq!(eq_nested.total_count, 0);

        let neq_nested = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: Some("properties".to_owned()),
                    case_sensitive: None,
                    field: "status".to_owned(),
                    op: FieldFilterOp::Neq,
                    value: Some(QueryValue::String("aaa_nested".to_owned())),
                    values: None,
                }),
                sort: vec![QuerySort {
                    block_directive: Some("properties".to_owned()),
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("status".to_owned()),
                }],
                target: QueryTarget::Entities,
                ..VaultQuery::default()
            })
            .expect("neq and sort query");
        // Must exclude NestedOnly, keep TopAlpha (`mmm_top`) BEFORE TopAndNested (`zzz_top`).
        assert_eq!(entity_ids(&neq_nested), vec!["4tOpAlp003", "4tOpNst002"]);

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn entity_narrowed_blocks_or_nested_and_and_unnarrowed_properties_queries_succeed() {
        let vault_dir = common::unique_temp_vault("narrowing-and-any-field");
        fs::create_dir_all(&vault_dir).expect("create temp vault");

        write_file(
            &vault_dir,
            "notes/CustomHeading.nom",
            r#"NOM 1.0.0

custom_note 4cStHdG001 2026-12-20T00:00:00Z {
    heading h1 2026-12-20T00:00:00Z {
        level "senior"
    }
}
"#,
        );
        write_file(
            &vault_dir,
            "docs/MixedBlocks.nom",
            r#"NOM 1.0.0

document 4mXdBlK002 2026-12-20T00:00:00Z {
    doc_spec 0.1.0

    heading h1 2026-12-20T00:00:00Z {
        level 1
        text "Heading"
    }

    properties p1 2026-12-20T00:00:00Z {
        level "senior"
    }

    properties p2 2026-12-20T00:00:00Z {
        level "2"
    }
}
"#,
        );

        let mut core = common::core_with_app_plugins();
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        // Finding #71: entity-narrowed `custom_note` heading must not inherit `document`'s `blk-heading`.
        let custom_heading = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "custom_note".to_owned(),
                        },
                        QueryFilter::BlockType {
                            directive: "heading".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "level".to_owned(),
                            op: FieldFilterOp::Eq,
                            value: Some(QueryValue::String("senior".to_owned())),
                            values: None,
                        },
                    ],
                }),
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("custom_note heading is not governed by document blk-heading");
        assert_eq!(block_ids(&custom_heading), vec!["4cStHdG001:h1"]);

        // Finding #72: Or-nested And branches narrow independently and respect properties.any_field.
        let or_query = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Or {
                    filters: vec![
                        QueryFilter::And {
                            filters: vec![
                                QueryFilter::BlockType {
                                    directive: "heading".to_owned(),
                                },
                                QueryFilter::Field {
                                    arg_index: None,
                                    block_directive: None,
                                    case_sensitive: None,
                                    field: "level".to_owned(),
                                    op: FieldFilterOp::Eq,
                                    value: Some(QueryValue::Int(1)),
                                    values: None,
                                },
                            ],
                        },
                        QueryFilter::And {
                            filters: vec![
                                QueryFilter::BlockType {
                                    directive: "properties".to_owned(),
                                },
                                QueryFilter::Field {
                                    arg_index: None,
                                    block_directive: None,
                                    case_sensitive: None,
                                    field: "level".to_owned(),
                                    op: FieldFilterOp::Eq,
                                    value: Some(QueryValue::String("senior".to_owned())),
                                    values: None,
                                },
                            ],
                        },
                    ],
                }),
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("nested Or/And must match both heading and properties");
        assert_eq!(block_ids(&or_query), vec!["4mXdBlK002:h1", "4mXdBlK002:p1"]);

        // Finding #72: Un-narrowed string "2" query must match quoted `properties p2 { level "2" }`.
        let quoted_two = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "level".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("2".to_owned())),
                    values: None,
                }),
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("unnarrowed string level query must succeed");
        assert_eq!(block_ids(&quoted_two), vec!["4mXdBlK002:p2"]);

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn unnarrowed_block_and_entity_queries_do_not_inherit_unrelated_rule_or_any_field_types() {
        let vault_dir = common::unique_temp_vault("unnarrowed-any-field-regression");
        fs::create_dir_all(&vault_dir).expect("create temp vault");
        write_file(
            &vault_dir,
            "docs/Metrics.nom",
            r"NOM 1.0.0

document 4dOcMtr001 2026-12-20T00:00:00Z {
    doc_spec 0.1.0

    acme::metric m1 2026-12-20T00:00:00Z {
        score 2
        enabled true
    }

    acme::metric m2 2026-12-20T00:00:00Z {
        score 10
        enabled false
    }
}
",
        );
        write_file(
            &vault_dir,
            "notes/CustomTemplate.nom",
            r#"NOM 1.0.0

custom_note 4cStTmP002 2026-12-20T00:00:00Z {
    template "Weekly Review"
}
"#,
        );

        let mut core = common::core_with_app_plugins();
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        // 1. Un-narrowed numeric and boolean block filters (with and without EntityType("document"))
        //    must not be hijacked by blk-properties.any_field (`type string`).
        let high_scores = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "score".to_owned(),
                    op: FieldFilterOp::Gte,
                    value: Some(QueryValue::Int(5)),
                    values: None,
                }),
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("unnarrowed numeric block filter must succeed");
        assert_eq!(block_ids(&high_scores), vec!["4dOcMtr001:m2"]);

        let document_enabled = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::EntityType {
                            directive: "document".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "enabled".to_owned(),
                            op: FieldFilterOp::Eq,
                            value: Some(QueryValue::Bool(true)),
                            values: None,
                        },
                    ],
                }),
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("entity-narrowed block bool filter without BlockType must succeed");
        assert_eq!(block_ids(&document_enabled), vec!["4dOcMtr001:m1"]);

        // 2. Un-narrowed block numeric sort must sort 2 before 10 (not lexicographical "10" before "2").
        let sorted = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "score".to_owned(),
                    op: FieldFilterOp::Exists,
                    value: None,
                    values: None,
                }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("score".to_owned()),
                }],
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("unnarrowed numeric block sort must succeed");
        assert_eq!(block_ids(&sorted), vec!["4dOcMtr001:m1", "4dOcMtr001:m2"]);

        // 3. Un-narrowed Entities query must not inherit document.template (EntityId) and override
        //    explicit `case_sensitive: Some(false)`.
        let custom_template = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: Some(false),
                    field: "template".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("weekly review".to_owned())),
                    values: None,
                }),
                target: QueryTarget::Entities,
                ..VaultQuery::default()
            })
            .expect("unnarrowed entity template query");
        assert_eq!(entity_ids(&custom_template), vec!["4cStTmP002"]);

        let _ = fs::remove_dir_all(vault_dir);

        // 4. With plugin ruleset declaring `acme::task.priority: int`, un-narrowed Entities queries
        //    must still match string `priority` fields on open `document` entities without error or drop.
        let (acme_vault_dir, acme_core) =
            open_acme_vault("unnarrowed-entity-priority", |directory| {
                write_file(
                    directory,
                    "docs/StringHigh.nom",
                    r#"NOM 1.0.0

document 4dOcPrH001 2026-12-20T00:00:00Z {
    doc_spec 0.1.0
    priority "high"
}
"#,
                );
                write_file(
                    directory,
                    "docs/StringTwo.nom",
                    r#"NOM 1.0.0

document 4dOcPrT002 2026-12-20T00:00:00Z {
    doc_spec 0.1.0
    priority "2"
}
"#,
                );
                write_file(
                    directory,
                    "docs/StringAlpha.nom",
                    r#"NOM 1.0.0

document 4dOcPrA003 2026-12-20T00:00:00Z {
    doc_spec 0.1.0
    priority "alpha"
}
"#,
                );
            });

        let priority_high = acme_core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "priority".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("high".to_owned())),
                    values: None,
                }),
                target: QueryTarget::Entities,
                ..VaultQuery::default()
            })
            .expect("unnarrowed entity priority string Eq must succeed");
        assert_eq!(entity_ids(&priority_high), vec!["4dOcPrH001"]);

        let priority_two = acme_core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "priority".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("2".to_owned())),
                    values: None,
                }),
                target: QueryTarget::Entities,
                ..VaultQuery::default()
            })
            .expect("unnarrowed entity priority quoted '2' Eq must succeed");
        assert_eq!(entity_ids(&priority_two), vec!["4dOcPrT002"]);

        let sorted_priorities = acme_core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "priority".to_owned(),
                    op: FieldFilterOp::Exists,
                    value: None,
                    values: None,
                }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("priority".to_owned()),
                }],
                target: QueryTarget::Entities,
                ..VaultQuery::default()
            })
            .expect("unnarrowed entity priority sort must succeed");
        assert_eq!(
            entity_ids(&sorted_priorities),
            vec!["4dOcPrT002", "4dOcPrA003", "4dOcPrH001"]
        );

        let _ = fs::remove_dir_all(acme_vault_dir);
    }

    #[test]
    fn block_directive_query_without_entity_type_must_not_inherit_scoped_block_rule_type() {
        let vault_dir = common::unique_temp_vault("scoped-block-rule-leak");
        fs::create_dir_all(&vault_dir).expect("create temp vault");
        write_file(
            &vault_dir,
            "notes/CustomHeadings.nom",
            r#"NOM 1.0.0

custom_note 4cStHdG001 2026-12-20T00:00:00Z {
    heading h1 2026-12-20T00:00:00Z {
        level "senior"
    }

    heading h2 2026-12-20T00:00:00Z {
        level "2"
    }

    heading h3 2026-12-20T00:00:00Z {
        level "alpha"
    }
}
"#,
        );

        let mut core = common::core_with_app_plugins();
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        // 1. BlockType(heading) without EntityType must match QuotedString `level "2"`.
        let quoted_two = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::And {
                    filters: vec![
                        QueryFilter::BlockType {
                            directive: "heading".to_owned(),
                        },
                        QueryFilter::Field {
                            arg_index: None,
                            block_directive: None,
                            case_sensitive: None,
                            field: "level".to_owned(),
                            op: FieldFilterOp::Eq,
                            value: Some(QueryValue::String("2".to_owned())),
                            values: None,
                        },
                    ],
                }),
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("block query with BlockType(heading) and string '2'");
        assert_eq!(block_ids(&quoted_two), vec!["4cStHdG001:h2"]);

        // 2. Entities + block_directive("heading") without EntityType must accept string "senior".
        let entity_senior = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: Some("heading".to_owned()),
                    case_sensitive: None,
                    field: "level".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("senior".to_owned())),
                    values: None,
                }),
                target: QueryTarget::Entities,
                ..VaultQuery::default()
            })
            .expect("entity query with block_directive(heading) and string 'senior' must succeed");
        assert_eq!(entity_ids(&entity_senior), vec!["4cStHdG001"]);

        // 3. Sorting BlockType(heading) without EntityType must preserve string sort order (not NULLs).
        let sorted_headings = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::BlockType {
                    directive: "heading".to_owned(),
                }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: QuerySortDirection::Asc,
                    field: Some("level".to_owned()),
                }],
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            })
            .expect("sort BlockType(heading) without EntityType");
        assert_eq!(
            block_ids(&sorted_headings),
            vec!["4cStHdG001:h2", "4cStHdG001:h3", "4cStHdG001:h1"]
        );

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn contains_on_entity_id_and_node_address_enforces_base62_case_sensitivity() {
        const ADDRESS_PLUGIN_MANIFEST: &str = r#"NOM 1.0.0

plugin 9aDrPlG001 2026-12-01T00:00:00Z {
    plugin_spec 0.5.0
    id addr
    name "Address Test"
    version 0.1.0
    description "Test plugin with node_address field."
    origin external

    ruleset_file rs-addr 2026-12-01T00:00:00Z {
        path "rulesets/addr.nom"
    }
}
"#;
        const ADDRESS_RULESET: &str = r"NOM 1.0.0

ruleset 9aDrRuL001 2026-12-01T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace addr

    entity_rule ent-bookmark 2026-12-01T00:00:00Z {
        directive addr::bookmark
        blocks open
        field anchor {
            name anchor
            cardinality 0 1
            arg 1 {
                type node_address
            }
        }
    }
}
";

        let vault_dir = common::unique_temp_vault("entity-id-and-node-address-contains-case");
        fs::create_dir_all(&vault_dir).expect("create temp vault");
        let plugin_dir = vault_dir.join(".stratomicon").join("plugins").join("addr");
        fs::create_dir_all(plugin_dir.join("rulesets")).expect("create plugin dirs");
        fs::write(plugin_dir.join("plugin.nom"), ADDRESS_PLUGIN_MANIFEST).expect("write manifest");
        fs::write(
            plugin_dir.join("rulesets").join("addr.nom"),
            ADDRESS_RULESET,
        )
        .expect("write ruleset");

        write_file(
            &vault_dir,
            "docs/Upper.nom",
            "NOM 1.0.0\n\ndocument 4dOcUpP001 2026-12-20T00:00:00Z {\n    doc_spec 0.1.0\n    template 000000000A\n}\n",
        );
        write_file(
            &vault_dir,
            "docs/Lower.nom",
            "NOM 1.0.0\n\ndocument 4dOcLoW002 2026-12-20T00:00:00Z {\n    doc_spec 0.1.0\n    template 000000000a\n}\n",
        );
        write_file(
            &vault_dir,
            "bookmarks/UpperAnchor.nom",
            "NOM 1.0.0\n\naddr::bookmark 4bMkUpP003 2026-12-20T00:00:00Z {\n    anchor 000000000A:b1\n}\n",
        );
        write_file(
            &vault_dir,
            "bookmarks/LowerAnchor.nom",
            "NOM 1.0.0\n\naddr::bookmark 4bMkLoW004 2026-12-20T00:00:00Z {\n    anchor 000000000a:b1\n}\n",
        );

        let mut core = common::core_with_app_plugins();
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let _ = core
            .set_allow_external_plugins(true)
            .expect("allow external plugins");
        let _ = core.set_plugin_enabled("addr", true).expect("enable addr");
        let _ = core.rebuild_index().expect("rebuild index");

        for case_sensitive in [None, Some(false)] {
            let document_result = core
                .query_vault(&VaultQuery {
                    filter: Some(QueryFilter::And {
                        filters: vec![
                            QueryFilter::EntityType {
                                directive: "document".to_owned(),
                            },
                            QueryFilter::Field {
                                arg_index: None,
                                block_directive: None,
                                case_sensitive,
                                field: "template".to_owned(),
                                op: FieldFilterOp::Contains,
                                value: Some(QueryValue::String("000000000A".to_owned())),
                                values: None,
                            },
                        ],
                    }),
                    ..VaultQuery::default()
                })
                .expect("query document.template contains");
            assert_eq!(
                entity_ids(&document_result),
                vec!["4dOcUpP001"],
                "document.template Contains must not collide across Base62 case (case_sensitive={case_sensitive:?})"
            );

            let bookmark_result = core
                .query_vault(&VaultQuery {
                    filter: Some(QueryFilter::And {
                        filters: vec![
                            QueryFilter::EntityType {
                                directive: "addr::bookmark".to_owned(),
                            },
                            QueryFilter::Field {
                                arg_index: None,
                                block_directive: None,
                                case_sensitive,
                                field: "anchor".to_owned(),
                                op: FieldFilterOp::Contains,
                                value: Some(QueryValue::String("000000000A".to_owned())),
                                values: None,
                            },
                        ],
                    }),
                    ..VaultQuery::default()
                })
                .expect("query addr::bookmark.anchor contains");
            assert_eq!(
                entity_ids(&bookmark_result),
                vec!["4bMkUpP003"],
                "addr::bookmark.anchor Contains must not collide across Base62 case (case_sensitive={case_sensitive:?})"
            );
        }

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[test]
    fn select_block_fields_projects_properties_and_custom_blocks_with_bounds_and_rebuild_parity() {
        let vault_dir = common::unique_temp_vault("select-block-fields");
        fs::create_dir_all(&vault_dir).expect("create temp vault");
        write_file(
            &vault_dir,
            "Galaxie/Planeten/Alkara Prime.nom",
            concat!(
                "NOM 1.0.0\n\n",
                "document 4pLnAlK001 2026-12-27T00:00:00Z {\n",
                "    tags \"planet\" \"alkara\"\n",
                "    properties prop01 2026-12-27T00:00:00Z {\n",
                "        typ \"Planet\"\n",
                "        sektor \"Alkara\"\n",
                "        bevoelkerung 4200000\n",
                "        ignored \"skip\"\n",
                "    }\n",
                "    callout note01 2026-12-27T00:00:00Z {\n",
                "        tone info\n",
                "        body \"Capital world\"\n",
                "    }\n",
                "}\n",
            ),
        );
        write_file(
            &vault_dir,
            "Galaxie/Planeten/Vela IV.nom",
            concat!(
                "NOM 1.0.0\n\n",
                "document 4pLnVeL002 2026-12-27T00:00:00Z {\n",
                "    properties prop02 2026-12-27T00:00:00Z {\n",
                "        typ \"Gasriese\"\n",
                "        sektor \"Alkara\"\n",
                "        bevoelkerung 0\n",
                "    }\n",
                "}\n",
            ),
        );

        let mut core = common::core_with_app_plugins();
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        // 1. Project selected `properties` fields plus all `callout` fields, sorted by `properties.bevoelkerung` DESC.
        let query = VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: Some("properties".to_owned()),
                case_sensitive: None,
                field: "sektor".to_owned(),
                op: FieldFilterOp::Eq,
                value: Some(QueryValue::String("Alkara".to_owned())),
                values: None,
            }),
            select_block_fields: Some(vec![
                BlockFieldProjection {
                    block_directive: "properties".to_owned(),
                    fields: Some(vec!["typ".to_owned(), "bevoelkerung".to_owned()]),
                },
                BlockFieldProjection {
                    block_directive: "callout".to_owned(),
                    fields: None,
                },
            ]),
            select_fields: Some(vec!["tags".to_owned()]),
            sort: vec![QuerySort {
                block_directive: Some("properties".to_owned()),
                by: QuerySortBy::Field,
                direction: QuerySortDirection::Desc,
                field: Some("bevoelkerung".to_owned()),
            }],
            ..VaultQuery::default()
        };

        let result = core
            .query_vault(&query)
            .expect("query with block field projection");
        assert_eq!(result.items.len(), 2);

        let first = match &result.items[0] {
            QueryResultItem::Entity(hit) => Some(hit),
            QueryResultItem::Block(_) => None,
        }
        .expect("expected entity hit");
        assert_eq!(first.id, "4pLnAlK001");
        assert_eq!(first.block_fields.len(), 2);
        assert_eq!(first.block_fields[0].block_directive, "properties");
        assert_eq!(first.block_fields[0].block_id, "prop01");
        let prop_names: Vec<&str> = first.block_fields[0]
            .fields
            .iter()
            .map(|field| field.name.as_str())
            .collect();
        assert_eq!(
            prop_names,
            vec!["typ", "bevoelkerung"],
            "unselected properties fields must be filtered out"
        );
        assert_eq!(first.block_fields[1].block_directive, "callout");
        assert_eq!(first.block_fields[1].fields.len(), 2);

        // 2. Verify SQLite rebuild parity produces identical projected results.
        let _ = core.rebuild_index().expect("rebuild index");
        let rebuilt = core.query_vault(&query).expect("query after rebuild");
        assert_eq!(rebuilt.items, result.items);

        // 3. Reject `select_block_fields` on `QueryTarget::Blocks`.
        let invalid_target = core.query_vault(&VaultQuery {
            select_block_fields: Some(vec![BlockFieldProjection {
                block_directive: "properties".to_owned(),
                fields: Some(vec!["typ".to_owned()]),
            }]),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        });
        assert!(matches!(
            invalid_target,
            Err(CoreError::InvalidQuery { .. })
        ));

        // 4. Exact-bound 16-directive projection (64 total fields) succeeds in document order,
        // and exceeding the 64-field total bound is rejected fail-closed.
        let mut exact_bound_projections: Vec<BlockFieldProjection> = Vec::new();
        exact_bound_projections.push(BlockFieldProjection {
            block_directive: "callout".to_owned(),
            fields: Some(vec![
                "tone".to_owned(),
                "body".to_owned(),
                "extra_c1".to_owned(),
                "extra_c2".to_owned(),
            ]),
        });
        for idx in 0..14 {
            exact_bound_projections.push(BlockFieldProjection {
                block_directive: format!("dummy_blk_{idx}"),
                fields: Some(vec![
                    "f1".to_owned(),
                    "f2".to_owned(),
                    "f3".to_owned(),
                    "f4".to_owned(),
                ]),
            });
        }
        exact_bound_projections.push(BlockFieldProjection {
            block_directive: "properties".to_owned(),
            fields: Some(vec![
                "typ".to_owned(),
                "bevoelkerung".to_owned(),
                "extra_p1".to_owned(),
                "extra_p2".to_owned(),
            ]),
        });
        let wide_result = core
            .query_vault(&VaultQuery {
                select_block_fields: Some(exact_bound_projections.clone()),
                sort: query.sort.clone(),
                ..VaultQuery::default()
            })
            .expect("exact-bound 16x4 select_block_fields query must succeed");
        let wide_first = match &wide_result.items[0] {
            QueryResultItem::Entity(hit) => Some(hit),
            QueryResultItem::Block(_) => None,
        }
        .expect("expected entity hit");
        assert_eq!(
            wide_first.block_fields, first.block_fields,
            "16-directive projection must preserve exact document block order"
        );
        let mut over_field_cap = exact_bound_projections;
        if let Some(last) = over_field_cap.last_mut() {
            if let Some(fields) = last.fields.as_mut() {
                fields.push("field_65".to_owned());
            }
        }
        assert!(matches!(
            core.query_vault(&VaultQuery {
                select_block_fields: Some(over_field_cap),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));

        // 5. Reject excessive block directive projections.
        let too_many_directives: Vec<BlockFieldProjection> = (0
            ..=MAX_QUERY_SELECT_BLOCK_DIRECTIVES)
            .map(|idx| BlockFieldProjection {
                block_directive: format!("blk_{idx}"),
                fields: None,
            })
            .collect();
        assert!(matches!(
            core.query_vault(&VaultQuery {
                select_block_fields: Some(too_many_directives),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));

        let _ = fs::remove_dir_all(vault_dir);
    }
}
