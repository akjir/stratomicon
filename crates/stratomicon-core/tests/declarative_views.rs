// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for deterministic `DeclarativeViewSpec -> VaultQuery` compilation and
//! end-to-end execution through [`CoreApi::query_declarative_view`] and OCC mutations.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    use stratomicon_core::{
        compile_declarative_view_query, parse_declarative_view, ArgumentToken, CoreApi, CoreError,
        CreateEntityRequest, DeclarativeViewQueryOverrides, FieldFilterOp, FieldNode,
        PluginExecutionModel, QueryFilter, QueryResultItem, QuerySort, QuerySortBy,
        QuerySortDirection, QueryTarget, QueryValue, RiskLevel, RuntimeMode, SetEntityFieldRequest,
    };

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "stratomicon-core-dview-{label}-{}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp vault dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    const TASK_TABLE_VIEW: &str = r#"NOM 1.0.0

view 7vIwCor001 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id tasks-table
    title "Tasks"
    view_type table
    page_size 2

    source src001 2026-12-23T00:00:00Z {
        target entities
        entity_type task
        path_prefix "tasks"

        filter flt001 {
            field archived
            op eq
            value false
        }

        sort srt001 {
            by field
            field priority_rank
            direction asc
        }
    }

    column col001 2026-12-23T00:00:00Z {
        field title
        label "Title"
        renderer text
    }

    column col002 2026-12-23T00:00:00Z {
        field status
        label "Status"
        renderer badge
    }

    column col003 2026-12-23T00:00:00Z {
        field priority_rank
        label "Priority"
        renderer number
    }
}
"#;

    const TASK_BOARD_VIEW: &str = r#"NOM 1.0.0

view 7vIwCor002 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id tasks-board
    title "Task board"
    view_type board
    group_by status
    group_order todo in_progress done
    page_size 50

    source src001 2026-12-23T00:00:00Z {
        entity_type task
    }

    column col001 2026-12-23T00:00:00Z {
        field title
        label "Title"
        renderer text
    }

    column col002 2026-12-23T00:00:00Z {
        field due_date
        label "Due"
        renderer date
    }
}
"#;

    fn make_field(name: &str, token: ArgumentToken) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![token],
            name: name.to_owned(),
            span: None,
        }
    }

    fn make_task_request(
        relative_path: &str,
        status: &str,
        priority_rank: &str,
        archived: &str,
    ) -> CreateEntityRequest {
        CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "task".to_owned(),
            fields: vec![
                make_field("status", ArgumentToken::BareWord(status.to_owned())),
                make_field(
                    "priority_rank",
                    ArgumentToken::BareWord(priority_rank.to_owned()),
                ),
                make_field("archived", ArgumentToken::BareWord(archived.to_owned())),
                make_field(
                    "unselected_note",
                    ArgumentToken::QuotedString("secret".to_owned()),
                ),
            ],
            relative_path: Some(relative_path.to_owned()),
            title: "Task".to_owned(),
        }
    }

    #[test]
    fn compiles_declarative_views_deterministically_into_vault_queries() {
        let table = parse_declarative_view(TASK_TABLE_VIEW).expect("parse table view");
        let query =
            compile_declarative_view_query(&table, &DeclarativeViewQueryOverrides::default())
                .expect("compile table view query");

        assert_eq!(query.target, QueryTarget::Entities);
        assert_eq!(query.pagination.limit, Some(2));
        assert_eq!(query.pagination.offset, None);
        // Built-in `title` excluded from `select_fields`; custom fields preserved in declaration order.
        assert_eq!(
            query.select_fields,
            Some(vec!["status".to_owned(), "priority_rank".to_owned()])
        );
        assert_eq!(
            query.sort,
            vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: QuerySortDirection::Asc,
                field: Some("priority_rank".to_owned()),
            }]
        );
        assert_eq!(
            query.filter,
            Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "task".to_owned(),
                    },
                    QueryFilter::PathPrefix {
                        prefix: "tasks".to_owned(),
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
            })
        );

        // Board view automatically projects `group_by` field into `select_fields` even when not listed as a column.
        let board = parse_declarative_view(TASK_BOARD_VIEW).expect("parse board view");
        let board_query =
            compile_declarative_view_query(&board, &DeclarativeViewQueryOverrides::default())
                .expect("compile board view query");
        assert_eq!(
            board_query.select_fields,
            Some(vec!["due_date".to_owned(), "status".to_owned()])
        );

        // Runtime overrides supersede sort and pagination cleanly.
        let overridden = compile_declarative_view_query(
            &table,
            &DeclarativeViewQueryOverrides {
                cursor: Some("offset:2".to_owned()),
                extra_filter: None,
                limit: Some(10),
                offset: None,
                sort: Some(vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Title,
                    direction: QuerySortDirection::Desc,
                    field: None,
                }]),
            },
        )
        .expect("compile overridden query");
        assert_eq!(overridden.pagination.limit, Some(10));
        assert_eq!(overridden.pagination.cursor.as_deref(), Some("offset:2"));
        assert_eq!(overridden.sort[0].by, QuerySortBy::Title);
        assert_eq!(overridden.sort[0].direction, QuerySortDirection::Desc);
    }

    #[test]
    fn executes_declarative_view_with_pagination_projection_and_occ_mutation() {
        let temp = TempDirGuard::new("vault");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.open_vault(temp.path().to_str().expect("utf8 path"), false)
            .expect("open vault");

        core.create_entity(&make_task_request("tasks/Task A.nom", "todo", "3", "false"))
            .expect("create Task A");
        let task_b = core
            .create_entity(&make_task_request(
                "tasks/Task B.nom",
                "in_progress",
                "1",
                "false",
            ))
            .expect("create Task B");
        core.create_entity(&make_task_request("tasks/Task C.nom", "todo", "2", "false"))
            .expect("create Task C");
        core.create_entity(&make_task_request(
            "tasks/Archived.nom",
            "done",
            "0",
            "true",
        ))
        .expect("create archived task");
        core.create_entity(&make_task_request(
            "other/Outside.nom",
            "todo",
            "0",
            "false",
        ))
        .expect("create outside task");

        let table = parse_declarative_view(TASK_TABLE_VIEW).expect("parse table view");
        let page1 = core
            .query_declarative_view(&table, &DeclarativeViewQueryOverrides::default())
            .expect("execute page 1");
        assert_eq!(page1.total_count, 3);
        assert_eq!(page1.items.len(), 2);
        assert!(page1.has_more);
        assert_eq!(page1.next_cursor.as_deref(), Some("offset:2"));

        let first_hit = match &page1.items[0] {
            QueryResultItem::Entity(hit) => Some(hit),
            QueryResultItem::Block(_) => None,
        }
        .expect("expected entity query hit");
        assert_eq!(first_hit.id, task_b.file.entity.id);
        assert_eq!(first_hit.title_plain, "Task B");
        // Only projected fields (`status`, `priority_rank`) are returned.
        assert!(first_hit.fields.iter().any(|field| field.name == "status"));
        assert!(first_hit
            .fields
            .iter()
            .any(|field| field.name == "priority_rank"));
        assert!(!first_hit
            .fields
            .iter()
            .any(|field| field.name == "unselected_note"));

        // Page 2 via cursor returns remaining task.
        let page2 = core
            .query_declarative_view(
                &table,
                &DeclarativeViewQueryOverrides {
                    cursor: page1.next_cursor.clone(),
                    ..DeclarativeViewQueryOverrides::default()
                },
            )
            .expect("execute page 2");
        assert_eq!(page2.items.len(), 1);
        assert!(!page2.has_more);

        // OCC set_entity_field succeeds with hit.revision and fails with RevisionConflict on stale revision.
        let original_revision = first_hit.revision.clone();
        let mutation = core
            .set_entity_field(&SetEntityFieldRequest {
                change_group_id: None,
                dry_run: false,
                entity_id: first_hit.id.clone(),
                expected_revision: original_revision.clone(),
                field: "status".to_owned(),
                value: vec![ArgumentToken::BareWord("done".to_owned())],
            })
            .expect("OCC set_entity_field succeeds");
        assert_ne!(mutation.revision, original_revision);

        let stale = core.set_entity_field(&SetEntityFieldRequest {
            change_group_id: None,
            dry_run: false,
            entity_id: first_hit.id.clone(),
            expected_revision: original_revision,
            field: "status".to_owned(),
            value: vec![ArgumentToken::BareWord("todo".to_owned())],
        });
        assert!(matches!(stale, Err(CoreError::RevisionConflict { .. })));
    }

    #[test]
    fn core_loads_external_declarative_only_plugin_views_from_vault_plugins_dir() {
        let temp = TempDirGuard::new("vault");
        let plugin_dir = temp.path().join(".stratomicon/plugins/task-views");
        fs::create_dir_all(plugin_dir.join("views")).expect("create plugin views dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            r#"NOM 1.0.0

plugin 7pLgExt001 2026-12-23T00:00:00Z {
    plugin_spec 0.4.0
    id task-views
    name "Task views"
    version 1.0.0
    origin external
    description "Zero-code task views."

    view_file vwf001 2026-12-23T00:00:00Z {
        path "views/board.nom"
    }
}
"#,
        )
        .expect("write plugin.nom");
        fs::write(plugin_dir.join("views/board.nom"), TASK_BOARD_VIEW).expect("write board.nom");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.open_vault(temp.path().to_str().expect("utf8 path"), false)
            .expect("open vault");
        let plugins = core.list_plugins();
        let desc = plugins
            .into_iter()
            .find(|entry| entry.id == "task-views")
            .expect("task-views plugin discovered");
        assert_eq!(desc.execution_model, PluginExecutionModel::DeclarativeOnly);
        assert_eq!(desc.risk_level, RiskLevel::Low);
        assert_eq!(desc.declarative_views.len(), 1);
        assert_eq!(desc.declarative_views[0].id, "tasks-board");
    }

    #[test]
    fn example_task_tracker_plugin_is_valid_declarative_only_and_compiles_all_views() {
        let example_parent = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../plugins/examples")
            .canonicalize()
            .expect("canonicalize plugins/examples");
        let task_tracker_dir = example_parent.join("task-tracker");
        assert!(task_tracker_dir.is_dir(), "task-tracker example must exist");

        let temp_vault = TempDirGuard::new("example-tracker");
        let installed_dir = temp_vault.path().join(".stratomicon/plugins/task-tracker");
        fs::create_dir_all(installed_dir.join("rulesets")).expect("create rulesets dir");
        fs::create_dir_all(installed_dir.join("views")).expect("create views dir");
        for relative in [
            "plugin.nom",
            "rulesets/tasks.nom",
            "views/task-board.nom",
            "views/task-table.nom",
            "views/task-list.nom",
        ] {
            fs::copy(
                task_tracker_dir.join(relative),
                installed_dir.join(relative),
            )
            .expect("copy example plugin file");
        }

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.open_vault(temp_vault.path().to_str().expect("utf8 path"), false)
            .expect("open vault with task-tracker plugin");
        core.set_allow_external_plugins(true)
            .expect("enable external plugins");
        let _ = core
            .set_plugin_enabled("task-tracker", true)
            .expect("enable task-tracker");

        let desc = core
            .list_plugins()
            .into_iter()
            .find(|entry| entry.id == "task-tracker")
            .expect("task-tracker descriptor");
        assert_eq!(desc.execution_model, PluginExecutionModel::DeclarativeOnly);
        assert_eq!(desc.risk_level, RiskLevel::Low);
        assert!(
            desc.declarative_view_diagnostics.is_empty(),
            "expected zero view diagnostics, got {:?}",
            desc.declarative_view_diagnostics
        );
        assert_eq!(desc.declarative_views.len(), 3);
        let view_ids: Vec<&str> = desc
            .declarative_views
            .iter()
            .map(|view| view.id.as_str())
            .collect();
        assert_eq!(view_ids, vec!["tasks-board", "tasks-table", "tasks-list"]);

        for view in &desc.declarative_views {
            let compiled =
                compile_declarative_view_query(view, &DeclarativeViewQueryOverrides::default())
                    .expect("compile example declarative view");
            let result = core.query_vault(&compiled).expect("execute example view");
            assert_eq!(result.total_count, 0);
        }

        assert!(
            core.ruleset_registry()
                .entity_rule("task-tracker::task")
                .is_some(),
            "task-tracker ruleset must compile cleanly into ActiveSchema"
        );
    }
}
