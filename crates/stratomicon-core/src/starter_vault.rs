// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Starter vault fixtures seeded into empty local vault directories.

use std::fs;
use std::path::Path;

use crate::error::CoreError;
use crate::model::{
    BlockPayload, CalloutTone, ChecklistItem, DocumentKind, NomBlock, NomDocument, PropertyEntry,
    QueryBlock,
};
use crate::nom_serializer::serialize_nom_document;

/// Returns the starter `.nom` documents and templates demonstrating core Stratomicon features.
pub(crate) fn build_starter_files() -> Vec<(&'static str, NomDocument)> {
    vec![
        ("Welcome to Stratomicon.nom", welcome_document()),
        (
            "projects/Core architecture.nom",
            core_architecture_document(),
        ),
        (
            "tasks/Build nom parser and serializer.nom",
            nom_parser_task_document(),
        ),
        (
            "tasks/Verify path-independent file move.nom",
            move_file_demo_task_document(),
        ),
        ("templates/Standard note.nom", note_template_document()),
        ("templates/Task.nom", task_template_document()),
    ]
}

/// Writes all starter `.nom` files into an empty `vault_root` directory.
pub(crate) fn seed_starter_vault(vault_root: &Path) -> Result<(), CoreError> {
    for (relative_path, document) in build_starter_files() {
        let target_path = vault_root.join(relative_path);
        if let Some(parent_directory) = target_path.parent() {
            fs::create_dir_all(parent_directory)?;
        }
        let serialized = serialize_nom_document(&document)?;
        fs::write(target_path, serialized)?;
    }
    Ok(())
}

/// Builds the starter architecture overview note.
fn core_architecture_document() -> NomDocument {
    NomDocument {
        blocks: vec![
            NomBlock {
                id: "blk-props".into(),
                payload: BlockPayload::Properties {
                    entries: vec![
                        PropertyEntry {
                            key: "status".into(),
                            value: "active".into(),
                        },
                        PropertyEntry {
                            key: "home".into(),
                            value: "[[doc-welcome|Welcome guide]]".into(),
                        },
                    ],
                },
            },
            NomBlock {
                id: "blk-summary".into(),
                payload: BlockPayload::Text {
                    body: "All canonical knowledge lives in plain-text `.nom` files. The `SQLite` database under `.stratomicon/index.sqlite3` is strictly disposable and rebuilt with `rayon`.".into(),
                },
            },
            NomBlock {
                id: "blk-tasks".into(),
                payload: BlockPayload::Checklist {
                    items: vec![
                        ChecklistItem {
                            done: true,
                            text: "Implement single-pass parser in [[doc-task-nom-parser]]".into(),
                        },
                        ChecklistItem {
                            done: false,
                            text: "Try moving [[doc-task-move-test]] to another folder".into(),
                        },
                    ],
                },
            },
        ],
        id: "doc-core-design".into(),
        kind: DocumentKind::Note,
        tags: vec!["architecture".into(), "core".into()],
        template_id: Some("tpl-note".into()),
    }
}

/// Builds the open starter task inviting the user to move the file and verify ID survival.
fn move_file_demo_task_document() -> NomDocument {
    NomDocument {
        blocks: vec![
            NomBlock {
                id: "blk-props".into(),
                payload: BlockPayload::Properties {
                    entries: vec![
                        PropertyEntry {
                            key: "status".into(),
                            value: "open".into(),
                        },
                        PropertyEntry {
                            key: "priority".into(),
                            value: "high".into(),
                        },
                        PropertyEntry {
                            key: "project".into(),
                            value: "[[doc-core-design]]".into(),
                        },
                    ],
                },
            },
            NomBlock {
                id: "blk-steps".into(),
                payload: BlockPayload::Checklist {
                    items: vec![
                        ChecklistItem {
                            done: false,
                            text: "Rename or move this file to `archive/Moved demo.nom`".into(),
                        },
                        ChecklistItem {
                            done: false,
                            text: "Confirm backlinks from [[doc-welcome]] and [[doc-core-design]] stay resolved".into(),
                        },
                    ],
                },
            },
            NomBlock {
                id: "blk-notes".into(),
                payload: BlockPayload::Text {
                    body: "Because interlinks store stable IDs (`[[doc-task-move-test]]`) rather than paths, moving or renaming this `.nom` file breaks **zero** links.".into(),
                },
            },
        ],
        id: "doc-task-move-test".into(),
        kind: DocumentKind::Note,
        tags: vec!["task".into(), "demo".into()],
        template_id: Some("tpl-task".into()),
    }
}

/// Builds the completed starter task document.
fn nom_parser_task_document() -> NomDocument {
    NomDocument {
        blocks: vec![
            NomBlock {
                id: "blk-props".into(),
                payload: BlockPayload::Properties {
                    entries: vec![
                        PropertyEntry {
                            key: "status".into(),
                            value: "done".into(),
                        },
                        PropertyEntry {
                            key: "priority".into(),
                            value: "high".into(),
                        },
                        PropertyEntry {
                            key: "project".into(),
                            value: "[[doc-core-design]]".into(),
                        },
                    ],
                },
            },
            NomBlock {
                id: "blk-steps".into(),
                payload: BlockPayload::Checklist {
                    items: vec![
                        ChecklistItem {
                            done: true,
                            text:
                                "Build single-pass `.nom` lexer, parser, and canonical serializer"
                                    .into(),
                        },
                        ChecklistItem {
                            done: true,
                            text: "Index titles, blocks, properties, and interlinks in `SQLite`"
                                .into(),
                        },
                    ],
                },
            },
            NomBlock {
                id: "blk-notes".into(),
                payload: BlockPayload::Text {
                    body: "Completed for Draft v0.1. Linked from [[doc-core-design#blk-tasks]]."
                        .into(),
                },
            },
        ],
        id: "doc-task-nom-parser".into(),
        kind: DocumentKind::Note,
        tags: vec!["task".into(), "core".into()],
        template_id: Some("tpl-task".into()),
    }
}

/// Builds the reusable note template document.
fn note_template_document() -> NomDocument {
    NomDocument {
        blocks: vec![
            NomBlock {
                id: "tpl-blk-props".into(),
                payload: BlockPayload::Properties {
                    entries: vec![PropertyEntry {
                        key: "status".into(),
                        value: "draft".into(),
                    }],
                },
            },
            NomBlock {
                id: "tpl-blk-body".into(),
                payload: BlockPayload::Text {
                    body: "Write structured notes with **bold**, *italic*, `code`, and `[[document-id]]` interlinks.".into(),
                },
            },
        ],
        id: "tpl-note".into(),
        kind: DocumentKind::Template,
        tags: vec!["note".into()],
        template_id: None,
    }
}

/// Builds the reusable structured task template demonstrating TierTask-style composition.
fn task_template_document() -> NomDocument {
    NomDocument {
        blocks: vec![
            NomBlock {
                id: "tpl-blk-props".into(),
                payload: BlockPayload::Properties {
                    entries: vec![
                        PropertyEntry {
                            key: "status".into(),
                            value: "open".into(),
                        },
                        PropertyEntry {
                            key: "priority".into(),
                            value: "medium".into(),
                        },
                        PropertyEntry {
                            key: "project".into(),
                            value: "[[doc-core-design]]".into(),
                        },
                    ],
                },
            },
            NomBlock {
                id: "tpl-blk-steps".into(),
                payload: BlockPayload::Checklist {
                    items: vec![ChecklistItem {
                        done: false,
                        text: "Define acceptance criteria".into(),
                    }],
                },
            },
            NomBlock {
                id: "tpl-blk-notes".into(),
                payload: BlockPayload::Text {
                    body: "Additional context and interlinks.".into(),
                },
            },
        ],
        id: "tpl-task".into(),
        kind: DocumentKind::Template,
        tags: vec!["task".into()],
        template_id: None,
    }
}

/// Builds the landing welcome document with all five core building blocks.
fn welcome_document() -> NomDocument {
    NomDocument {
        blocks: vec![
            NomBlock {
                id: "blk-props".into(),
                payload: BlockPayload::Properties {
                    entries: vec![
                        PropertyEntry {
                            key: "status".into(),
                            value: "active".into(),
                        },
                        PropertyEntry {
                            key: "architecture".into(),
                            value: "[[doc-core-design|Core architecture]]".into(),
                        },
                    ],
                },
            },
            NomBlock {
                id: "blk-intro".into(),
                payload: BlockPayload::Text {
                    body: "Every document is a plain-text `.nom` file with **bold**, *italic*, `code`, and interlinks such as [[doc-task-move-test]] across every field.".into(),
                },
            },
            NomBlock {
                id: "blk-steps".into(),
                payload: BlockPayload::Checklist {
                    items: vec![
                        ChecklistItem {
                            done: true,
                            text: "Inspect canonical `.nom` source using the Raw `.nom` tab".into(),
                        },
                        ChecklistItem {
                            done: false,
                            text: "Move [[doc-task-move-test]] to a new folder without breaking links".into(),
                        },
                        ChecklistItem {
                            done: false,
                            text: "Create a new task from the `Task` template and watch the query block update".into(),
                        },
                    ],
                },
            },
            NomBlock {
                id: "blk-callout".into(),
                payload: BlockPayload::Callout {
                    body: "Click Rebuild index at any time to delete `.stratomicon/index.sqlite3` and reconstruct it purely from `.nom` files.".into(),
                    heading: "Disposable SQLite cache".into(),
                    tone: CalloutTone::Info,
                },
            },
            NomBlock {
                id: "blk-open-tasks".into(),
                payload: BlockPayload::Query(QueryBlock {
                    filter_kind: Some(DocumentKind::Note),
                    filter_property_key: Some("status".into()),
                    filter_property_value: Some("open".into()),
                    filter_tag: None,
                    filter_template: Some("tpl-task".into()),
                    heading: "Open tasks (live SQLite query)".into(),
                    limit: 20,
                }),
            },
        ],
        id: "doc-welcome".into(),
        kind: DocumentKind::Note,
        tags: vec!["guide".into(), "core".into()],
        template_id: Some("tpl-note".into()),
    }
}
