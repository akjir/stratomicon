// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for `NOM Base 1.0.0` declarative view parsing, allowlist validation,
//! `DeclarativeOnly` trust classification, and directory / `.nomp` archive discovery.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    use flate2::Crc;
    use stratomicon_plugin::{
        classify_trust_profile, parse_declarative_view, parse_plugin_manifest,
        DeclarativeActionKind, DeclarativeFieldRenderer, DeclarativeFieldToken,
        DeclarativeFilterOp, DeclarativeFilterValue, DeclarativeFloat, DeclarativeSortBy,
        DeclarativeSortDirection, DeclarativeTokenKind, DeclarativeViewTarget, DeclarativeViewType,
        PluginCodeAuditability, PluginError, PluginExecutionModel, PluginIsolationLevel,
        PluginOrigin, PluginRegistry, PluginTrustPolicy, PluginTrustRequirement, RiskLevel,
        MAX_VIEW_PAGE_SIZE,
    };

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "stratomicon-plugin-dview-{label}-{}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp test dir");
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

    const SAMPLE_TABLE_VIEW: &str = r#"NOM 1.0.0

view 7vIwTab001 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id tasks-table
    title "Task table"
    view_type table
    icon table
    order 20
    page_size 25
    description "All active tasks in tabular layout."

    source src001 2026-12-23T00:00:00Z {
        target entities
        entity_type acme::task
        path_prefix "tasks"

        filter flt001 {
            field archived
            op eq
            value false
        }

        filter flt002 {
            field status
            op in
            values todo in_progress review
        }

        sort srt001 {
            by field
            field due_date
            direction asc
        }

        sort srt002 {
            by title
            direction asc
        }
    }

    column col001 2026-12-23T00:00:00Z {
        field title
        label "Task"
        renderer text
        sortable true
    }

    column col002 2026-12-23T00:00:00Z {
        field status
        label "Status"
        renderer badge
        sortable true
    }

    column col003 2026-12-23T00:00:00Z {
        field due_date
        label "Due date"
        renderer date
        sortable true
    }

    column col004 2026-12-23T00:00:00Z {
        field project_ref
        label "Project"
        renderer link
        sortable false
    }

    column col005 2026-12-23T00:00:00Z {
        field urgent
        label "Urgent"
        renderer boolean
        sortable true
    }

    column col006 2026-12-23T00:00:00Z {
        field points
        label "Points"
        renderer number
        sortable true
    }

    action act001 2026-12-23T00:00:00Z {
        kind open_entity
        label "Open task"
    }

    action act002 2026-12-23T00:00:00Z {
        kind create_entity
        label "New task"
        template "templates/Task Template.nom"
        entity_type acme::task
        target_folder "tasks"
    }

    action act003 2026-12-23T00:00:00Z {
        kind set_entity_field
        label "Mark done"
        field status
        value done
    }
}
"#;

    const SAMPLE_LIST_VIEW: &str = r#"NOM 1.0.0

view 7vIwLst001 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id tasks-list
    title "Task list"
    view_type list
    order 30

    source src001 2026-12-23T00:00:00Z {
        entity_type acme::task

        sort srt001 {
            by modified
            direction desc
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

    action act001 2026-12-23T00:00:00Z {
        kind open_entity
    }
}
"#;

    const SAMPLE_BOARD_VIEW: &str = r#"NOM 1.0.0

view 7vIwBrd001 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id tasks-board
    title "Task board"
    view_type board
    icon columns
    order 10
    page_size 100
    group_by status
    group_order todo in_progress "Waiting review" done

    source src001 2026-12-23T00:00:00Z {
        entity_type acme::task

        filter flt001 {
            field archived
            op missing
        }
    }

    column col001 2026-12-23T00:00:00Z {
        field title
        label "Title"
        renderer text
    }

    column col002 2026-12-23T00:00:00Z {
        field priority
        label "Priority"
        renderer badge
    }

    action act001 2026-12-23T00:00:00Z {
        kind set_entity_field
        label "Move to done"
        field status
        value "done"
    }
}
"#;

    const DECLARATIVE_PLUGIN_MANIFEST: &str = r#"NOM 1.0.0

plugin 7pLgTsk001 2026-12-23T00:00:00Z {
    plugin_spec 0.5.0
    id acme-tasks
    name "Acme tasks"
    version 1.0.0
    origin external
    description "Pure declarative task tracker with zero JavaScript or WASM."

    ruleset_file rsf001 2026-12-23T00:00:00Z {
        path "rulesets/tasks.nom"
    }

    view_file vwf001 2026-12-23T00:00:00Z {
        path "views/task-table.nom"
    }

    view_file vwf002 2026-12-23T00:00:00Z {
        path "views/task-board.nom"
    }
}
"#;

    const SAMPLE_RULESET: &str = r"NOM 1.0.0

ruleset 7rLsTsk001 2026-12-23T00:00:00Z {
    ruleset_spec 0.5.0
    namespace acme-tasks

    entity_rule ent001 2026-12-23T00:00:00Z {
        directive acme-tasks_task
        blocks_mode open
    }
}
";

    fn create_nomp_archive(archive_path: &Path, entries: &[(&str, &str)]) {
        let mut archive = Vec::new();
        let mut central_directory = Vec::new();

        for (entry_name, contents) in entries {
            let data = contents.as_bytes();
            let local_header_offset = u32::try_from(archive.len()).unwrap_or(u32::MAX);
            let mut crc = Crc::new();
            crc.update(data);
            let actual_crc = crc.sum();
            let size = u32::try_from(data.len()).unwrap_or(u32::MAX);
            let name_bytes = entry_name.as_bytes();
            let name_len = u16::try_from(name_bytes.len()).unwrap_or(u16::MAX);

            archive.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
            archive.extend_from_slice(&20_u16.to_le_bytes());
            archive.extend_from_slice(&0_u16.to_le_bytes());
            archive.extend_from_slice(&0_u16.to_le_bytes());
            archive.extend_from_slice(&0_u16.to_le_bytes());
            archive.extend_from_slice(&0_u16.to_le_bytes());
            archive.extend_from_slice(&actual_crc.to_le_bytes());
            archive.extend_from_slice(&size.to_le_bytes());
            archive.extend_from_slice(&size.to_le_bytes());
            archive.extend_from_slice(&name_len.to_le_bytes());
            archive.extend_from_slice(&0_u16.to_le_bytes());
            archive.extend_from_slice(name_bytes);
            archive.extend_from_slice(data);

            central_directory.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
            central_directory.extend_from_slice(&20_u16.to_le_bytes());
            central_directory.extend_from_slice(&20_u16.to_le_bytes());
            central_directory.extend_from_slice(&0_u16.to_le_bytes());
            central_directory.extend_from_slice(&0_u16.to_le_bytes());
            central_directory.extend_from_slice(&0_u16.to_le_bytes());
            central_directory.extend_from_slice(&0_u16.to_le_bytes());
            central_directory.extend_from_slice(&actual_crc.to_le_bytes());
            central_directory.extend_from_slice(&size.to_le_bytes());
            central_directory.extend_from_slice(&size.to_le_bytes());
            central_directory.extend_from_slice(&name_len.to_le_bytes());
            central_directory.extend_from_slice(&0_u16.to_le_bytes());
            central_directory.extend_from_slice(&0_u16.to_le_bytes());
            central_directory.extend_from_slice(&0_u16.to_le_bytes());
            central_directory.extend_from_slice(&0_u16.to_le_bytes());
            central_directory.extend_from_slice(&0_u32.to_le_bytes());
            central_directory.extend_from_slice(&local_header_offset.to_le_bytes());
            central_directory.extend_from_slice(name_bytes);
        }

        let cd_offset = u32::try_from(archive.len()).unwrap_or(u32::MAX);
        let cd_size = u32::try_from(central_directory.len()).unwrap_or(u32::MAX);
        let entry_count = u16::try_from(entries.len()).unwrap_or(u16::MAX);
        archive.extend_from_slice(&central_directory);
        archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&entry_count.to_le_bytes());
        archive.extend_from_slice(&entry_count.to_le_bytes());
        archive.extend_from_slice(&cd_size.to_le_bytes());
        archive.extend_from_slice(&cd_offset.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        fs::write(archive_path, archive).expect("write .nomp archive");
    }

    #[test]
    fn parses_valid_table_list_and_board_views_in_nom_base() {
        let table = parse_declarative_view(SAMPLE_TABLE_VIEW).expect("parse valid table view");
        assert_eq!(table.id, "tasks-table");
        assert_eq!(table.title, "Task table");
        assert_eq!(table.view_type, DeclarativeViewType::Table);
        assert_eq!(table.page_size, 25);
        assert_eq!(table.order, 20);
        assert_eq!(table.source.target, DeclarativeViewTarget::Entities);
        assert_eq!(table.source.entity_type.as_deref(), Some("acme::task"));
        assert_eq!(table.source.path_prefix.as_deref(), Some("tasks"));
        assert_eq!(table.source.filters.len(), 2);
        assert_eq!(table.source.filters[0].op, DeclarativeFilterOp::Eq);
        assert_eq!(
            table.source.filters[0].value,
            Some(DeclarativeFilterValue::Bool(false))
        );
        assert_eq!(table.source.filters[1].op, DeclarativeFilterOp::In);
        assert_eq!(table.source.filters[1].values.len(), 3);
        assert_eq!(table.source.sorts.len(), 2);
        assert_eq!(table.source.sorts[0].by, DeclarativeSortBy::Field);
        assert_eq!(
            table.source.sorts[0].direction,
            DeclarativeSortDirection::Asc
        );
        assert_eq!(table.columns.len(), 6);
        assert_eq!(table.columns[0].renderer, DeclarativeFieldRenderer::Text);
        assert_eq!(table.columns[1].renderer, DeclarativeFieldRenderer::Badge);
        assert_eq!(table.columns[2].renderer, DeclarativeFieldRenderer::Date);
        assert_eq!(table.columns[3].renderer, DeclarativeFieldRenderer::Link);
        assert!(!table.columns[3].sortable);
        assert_eq!(table.columns[4].renderer, DeclarativeFieldRenderer::Boolean);
        assert_eq!(table.columns[5].renderer, DeclarativeFieldRenderer::Number);
        assert_eq!(table.actions.len(), 3);
        assert_eq!(table.actions[0].kind, DeclarativeActionKind::OpenEntity);
        assert_eq!(table.actions[1].kind, DeclarativeActionKind::CreateEntity);
        assert_eq!(
            table.actions[1].template.as_deref(),
            Some("templates/Task Template.nom")
        );
        assert_eq!(table.actions[2].kind, DeclarativeActionKind::SetEntityField);
        assert_eq!(
            table.actions[2].value.as_ref().map(|token| token.kind),
            Some(DeclarativeTokenKind::Bare)
        );

        let list = parse_declarative_view(SAMPLE_LIST_VIEW).expect("parse valid list view");
        assert_eq!(list.view_type, DeclarativeViewType::List);
        assert_eq!(list.page_size, 50);
        assert_eq!(list.actions[0].label, "Open");

        let board = parse_declarative_view(SAMPLE_BOARD_VIEW).expect("parse valid board view");
        assert_eq!(board.view_type, DeclarativeViewType::Board);
        assert_eq!(board.group_by.as_deref(), Some("status"));
        assert_eq!(
            board.group_order,
            vec!["todo", "in_progress", "Waiting review", "done"]
        );
        assert_eq!(
            board.actions[0].value.as_ref().map(|token| token.kind),
            Some(DeclarativeTokenKind::Quoted)
        );
    }

    #[test]
    fn rejects_invalid_view_type_renderer_action_and_cross_field_rules() {
        let invalid_view_type = SAMPLE_LIST_VIEW.replace("view_type list", "view_type gantt");
        assert!(matches!(
            parse_declarative_view(&invalid_view_type),
            Err(PluginError::ViewInvalidValue { .. })
        ));

        let invalid_renderer = SAMPLE_LIST_VIEW.replace("renderer badge", "renderer html_script");
        assert!(matches!(
            parse_declarative_view(&invalid_renderer),
            Err(PluginError::ViewInvalidValue { .. })
        ));

        let unknown_action = SAMPLE_LIST_VIEW.replace("kind open_entity", "kind eval_script");
        assert!(matches!(
            parse_declarative_view(&unknown_action),
            Err(PluginError::ViewInvalidValue { .. })
        ));

        let board_missing_group_by = SAMPLE_BOARD_VIEW.replace("    group_by status\n", "");
        assert!(matches!(
            parse_declarative_view(&board_missing_group_by),
            Err(PluginError::ViewMissingField { field: "group_by" })
        ));

        let table_with_group_by =
            SAMPLE_LIST_VIEW.replace("    order 30\n", "    order 30\n    group_by status\n");
        assert!(matches!(
            parse_declarative_view(&table_with_group_by),
            Err(PluginError::ViewInvalidValue { .. })
        ));

        let oversized_page = SAMPLE_TABLE_VIEW.replace(
            "page_size 25",
            &format!("page_size {}", MAX_VIEW_PAGE_SIZE + 1),
        );
        assert!(matches!(
            parse_declarative_view(&oversized_page),
            Err(PluginError::ViewInvalidValue { .. })
        ));

        let traversal_template = SAMPLE_TABLE_VIEW.replace(
            "template \"templates/Task Template.nom\"",
            "template \"../secrets/evil.nom\"",
        );
        assert!(matches!(
            parse_declarative_view(&traversal_template),
            Err(PluginError::ViewInvalidValue { .. })
        ));

        let wrong_root = SAMPLE_LIST_VIEW.replace("view 7vIwLst001", "document 7vIwLst001");
        assert!(matches!(
            parse_declarative_view(&wrong_root),
            Err(PluginError::ViewInvalidEntity { .. })
        ));
    }

    #[test]
    fn plugin_with_ruleset_and_declarative_views_remains_declarative_only() {
        let manifest =
            parse_plugin_manifest(DECLARATIVE_PLUGIN_MANIFEST).expect("parse declarative manifest");
        assert!(!manifest.has_ui_script());
        assert_eq!(manifest.views.len(), 2);

        let profile = classify_trust_profile(&manifest, PluginOrigin::External);
        assert_eq!(
            profile.execution_model,
            PluginExecutionModel::DeclarativeOnly
        );
        assert_eq!(profile.risk_level, RiskLevel::Low);
        assert_eq!(profile.risk_category, "declarative_only");
        assert_eq!(profile.isolation_level, PluginIsolationLevel::DataModelOnly);
        assert_eq!(
            profile.code_auditability,
            PluginCodeAuditability::DeclarativeData
        );
        assert_eq!(
            profile.trust_requirement,
            PluginTrustRequirement::MinimalDataOnly
        );
    }

    #[test]
    fn discovers_declarative_views_from_directory_and_nomp_and_records_diagnostics_without_crashing(
    ) {
        let dir_root = TempDirGuard::new("dir");
        let plugin_dir = dir_root.path().join("acme-tasks");
        fs::create_dir_all(plugin_dir.join("rulesets")).expect("create rulesets dir");
        fs::create_dir_all(plugin_dir.join("views")).expect("create views dir");
        fs::write(plugin_dir.join("plugin.nom"), DECLARATIVE_PLUGIN_MANIFEST)
            .expect("write manifest");
        fs::write(plugin_dir.join("rulesets/tasks.nom"), SAMPLE_RULESET).expect("write ruleset");
        fs::write(plugin_dir.join("views/task-table.nom"), SAMPLE_TABLE_VIEW)
            .expect("write table view");
        fs::write(plugin_dir.join("views/task-board.nom"), SAMPLE_BOARD_VIEW)
            .expect("write board view");

        let mut dir_registry = PluginRegistry::new(PluginTrustPolicy::new());
        dir_registry.set_allow_external_plugins(true);
        let loaded = dir_registry
            .load_external_plugins_dir(dir_root.path())
            .expect("load unpacked declarative plugin");
        assert_eq!(loaded, 1);

        let descriptor = dir_registry
            .list_plugins()
            .into_iter()
            .find(|entry| entry.id == "acme-tasks")
            .expect("descriptor for acme-tasks");
        assert_eq!(
            descriptor.execution_model,
            PluginExecutionModel::DeclarativeOnly
        );
        assert_eq!(descriptor.risk_level, RiskLevel::Low);
        assert_eq!(descriptor.views.len(), 2);
        assert_eq!(descriptor.declarative_views.len(), 2);
        assert_eq!(descriptor.declarative_view_diagnostics, Vec::new());
        // Sorted deterministically by ascending `(order, id)`: board (order 10) before table (order 20).
        assert_eq!(descriptor.declarative_views[0].id, "tasks-board");
        assert_eq!(descriptor.declarative_views[1].id, "tasks-table");

        // Archive parity + non-crashing diagnostics when one view file has an invalid renderer.
        let archive_root = TempDirGuard::new("archive");
        let invalid_board =
            SAMPLE_BOARD_VIEW.replace("renderer badge", "renderer unsupported_widget");
        create_nomp_archive(
            &archive_root.path().join("acme-tasks.nomp"),
            &[
                ("plugin.nom", DECLARATIVE_PLUGIN_MANIFEST),
                ("rulesets/tasks.nom", SAMPLE_RULESET),
                ("views/task-table.nom", SAMPLE_TABLE_VIEW),
                ("views/task-board.nom", &invalid_board),
            ],
        );

        let mut archive_registry = PluginRegistry::new(PluginTrustPolicy::new());
        archive_registry.set_allow_external_plugins(true);
        let loaded_archive = archive_registry
            .load_external_plugins_dir(archive_root.path())
            .expect("load .nomp with one invalid view without crashing");
        assert_eq!(loaded_archive, 1);

        let archive_desc = archive_registry
            .list_plugins()
            .into_iter()
            .find(|entry| entry.id == "acme-tasks")
            .expect("archive descriptor");
        assert_eq!(archive_desc.declarative_views.len(), 1);
        assert_eq!(archive_desc.declarative_views[0].id, "tasks-table");
        assert_eq!(archive_desc.declarative_view_diagnostics.len(), 1);
        assert_eq!(
            archive_desc.declarative_view_diagnostics[0].path,
            "views/task-board.nom"
        );
        assert_eq!(
            archive_desc.declarative_view_diagnostics[0].code,
            "view_invalid_value"
        );
        assert!(archive_desc.declarative_view_diagnostics[0].line.is_some());
    }

    #[test]
    fn rejects_invalid_contains_operands_and_heterogeneous_in_lists() {
        let build_view = |filter_body: &str| {
            format!(
                "NOM 1.0.0\n\nview 7vIwBad001 2026-12-23T00:00:00Z {{\n\
                 \x20   view_spec 0.1.0\n\
                 \x20   id bad-filter\n\
                 \x20   title \"Bad filter\"\n\
                 \x20   view_type list\n\
                 \x20   source src001 2026-12-23T00:00:00Z {{\n\
                 \x20       entity_type task\n\
                 \x20       filter flt001 {{\n\
                 {filter_body}\n\
                 \x20       }}\n\
                 \x20   }}\n\
                 \x20   column col001 2026-12-23T00:00:00Z {{\n\
                 \x20       field title\n\
                 \x20       label \"Title\"\n\
                 \x20       renderer text\n\
                 \x20   }}\n\
                 }}\n"
            )
        };

        for valid_filter in [
            "            field notes\n            op contains\n            value \"urgent\"",
            "            field priority\n            op in\n            values 1 2.5",
        ] {
            assert!(
                parse_declarative_view(&build_view(valid_filter)).is_ok(),
                "expected valid filter to parse:\n{valid_filter}"
            );
        }

        for invalid_filter in [
            "            field notes\n            op contains\n            value \"\"",
            "            field priority\n            op contains\n            value 42",
            "            field archived\n            op contains\n            value true",
            "            field score\n            op contains\n            value 3.5",
            "            field status\n            op in\n            values todo 1",
            "            field flag\n            op in\n            values true \"yes\"",
            "            field mixed\n            op in\n            values 1 true",
            "            field mixed_float\n            op in\n            values 1.5 \"two\"",
        ] {
            assert!(
                matches!(
                    parse_declarative_view(&build_view(invalid_filter)),
                    Err(PluginError::ViewInvalidValue { .. })
                ),
                "expected ViewInvalidValue for filter:\n{invalid_filter}"
            );
        }
    }

    #[test]
    fn validate_rejects_invalid_set_entity_field_tokens_and_nul_description() {
        let valid_source = r#"NOM 1.0.0

view 7vIwAct001 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id task-actions
    title "Task actions"
    view_type list

    source src001 2026-12-23T00:00:00Z {
        entity_type task
    }

    column col001 2026-12-23T00:00:00Z {
        field title
        label "Title"
        renderer text
    }

    action act001 2026-12-23T00:00:00Z {
        kind set_entity_field
        label "Mark done"
        field status
        value done
    }
}
"#;
        let base = parse_declarative_view(valid_source).expect("valid view must parse");

        let mut valid_quoted = base.clone();
        valid_quoted.actions[0].value = Some(DeclarativeFieldToken {
            kind: DeclarativeTokenKind::Quoted,
            value: "line1\nline2\tindented\r".to_owned(),
        });
        assert!(
            valid_quoted.validate().is_ok(),
            "quoted token with allowed LF/CR/TAB escapes must validate"
        );

        for bad_bare in [
            "",
            "has space",
            "done\n    injected evil",
            "bad{brace",
            "bad}brace",
            "bad\"quote",
            "bad#comment",
            "café",
        ] {
            let mut spec = base.clone();
            spec.actions[0].value = Some(DeclarativeFieldToken {
                kind: DeclarativeTokenKind::Bare,
                value: bad_bare.to_owned(),
            });
            assert!(
                matches!(spec.validate(), Err(PluginError::ViewInvalidValue { .. })),
                "expected Bare token `{bad_bare:?}` to fail validate()"
            );
        }

        for bad_quoted in [
            "ok\x1b[31m",
            "ok\u{202E}bidi",
            "\u{FEFF}bom",
            "ok\u{0085}c1",
            "ok\0nul",
        ] {
            let mut spec = base.clone();
            spec.actions[0].value = Some(DeclarativeFieldToken {
                kind: DeclarativeTokenKind::Quoted,
                value: bad_quoted.to_owned(),
            });
            assert!(
                matches!(spec.validate(), Err(PluginError::ViewInvalidValue { .. })),
                "expected Quoted token `{bad_quoted:?}` to fail validate()"
            );
        }

        let mut nul_desc = base;
        nul_desc.description = "bad\0description".to_owned();
        assert!(matches!(
            nul_desc.validate(),
            Err(PluginError::ViewInvalidValue { .. })
        ));
    }

    #[test]
    fn parses_scientific_notation_float_barewords_without_decimal_point() {
        let build_view = |filter_body: &str| {
            format!(
                "NOM 1.0.0\n\nview 7vIwSci001 2026-12-23T00:00:00Z {{\n\
                 \x20   view_spec 0.1.0\n\
                 \x20   id sci-filter\n\
                 \x20   title \"Scientific filter\"\n\
                 \x20   view_type list\n\
                 \x20   source src001 2026-12-23T00:00:00Z {{\n\
                 \x20       entity_type metric\n\
                 \x20       filter flt001 {{\n\
                 {filter_body}\n\
                 \x20       }}\n\
                 \x20   }}\n\
                 \x20   column col001 2026-12-23T00:00:00Z {{\n\
                 \x20       field title\n\
                 \x20       label \"Title\"\n\
                 \x20       renderer text\n\
                 \x20   }}\n\
                 }}\n"
            )
        };

        let in_rates = parse_declarative_view(&build_view(
            "            field rate\n            op in\n            values 0.5 1e-3",
        ))
        .expect("homogeneous float in-filter with exponent-only float must parse");
        assert_eq!(
            in_rates.source.filters[0].values,
            vec![
                DeclarativeFilterValue::Float(DeclarativeFloat::new(0.5).expect("0.5 finite")),
                DeclarativeFilterValue::Float(DeclarativeFloat::new(1e-3).expect("1e-3 finite")),
            ]
        );

        let in_mixed_numeric = parse_declarative_view(&build_view(
            "            field score\n            op in\n            values 1 1e5 -2E6",
        ))
        .expect("homogeneous numeric in-filter with int and exponent-only floats must parse");
        assert_eq!(
            in_mixed_numeric.source.filters[0].values,
            vec![
                DeclarativeFilterValue::Int(1),
                DeclarativeFilterValue::Float(DeclarativeFloat::new(1e5).expect("1e5 finite")),
                DeclarativeFilterValue::Float(DeclarativeFloat::new(-2e6).expect("-2e6 finite")),
            ]
        );

        let gt_sci = parse_declarative_view(&build_view(
            "            field score\n            op gt\n            value 1e5",
        ))
        .expect("gt filter with exponent-only float must parse");
        assert_eq!(
            gt_sci.source.filters[0].value,
            Some(DeclarativeFilterValue::Float(
                DeclarativeFloat::new(1e5).expect("1e5 finite")
            ))
        );

        // Non-finite tokens and quoted strings must continue to parse as String.
        for raw_text in ["NaN", "inf", "-inf", "infinity", "1e999", "\"1e5\""] {
            let expected = raw_text.trim_matches('"');
            let parsed = parse_declarative_view(&build_view(&format!(
                "            field label\n            op eq\n            value {raw_text}"
            )))
            .expect("non-finite or quoted token must parse as string");
            assert_eq!(
                parsed.source.filters[0].value,
                Some(DeclarativeFilterValue::String(expected.to_owned())),
                "expected String for `{raw_text}`"
            );
        }
    }
}
