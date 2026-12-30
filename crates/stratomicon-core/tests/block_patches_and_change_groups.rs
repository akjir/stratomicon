// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end integration tests for fine-grained block/field `.nom` entity operations
//! (`append_block`, `insert_block_after`, `update_block`, `move_block`, `delete_block`,
//! `set_entity_field`, `remove_entity_field`) and bounded change groups (`ChangeGroup`).

#![forbid(unsafe_code)]

use crate::common;

#[cfg(test)]
mod tests {
    use std::fs;

    use stratomicon_core::{
        AppendBlockRequest, ArgumentToken, BeginChangeGroupRequest, BlockMember, BlockMoveTarget,
        BlockNode, BlockUpdatePatch, ChangeGroupStatus, ChangeGroupStepOutcome, CoreApi, CoreError,
        CoreEvent, CreateEntityRequest, DeleteBlockRequest, EventReplay, FieldNode,
        IndexHealthStatus, InsertBlockAfterRequest, MoveBlockRequest, MutationSource,
        NewBlockInput, NomBaseErrorCode, RemoveEntityFieldRequest, Revision, RuntimeMode,
        SetEntityFieldRequest, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
        UpdateBlockRequest, MAX_RETAINED_CHANGE_GROUPS,
    };

    use super::common::{core_with_app_plugins, unique_temp_vault};

    fn field(name: &str, value: &str) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(value.to_owned())],
            name: name.to_owned(),
            span: None,
        }
    }

    fn bare_field(name: &str, value: &str) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(value.to_owned())],
            name: name.to_owned(),
            span: None,
        }
    }

    fn text_block(id: &str, content: &str) -> BlockNode {
        BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(field("body", content))],
            directive: "text".to_owned(),
            id: id.to_owned(),
            modified: None,
            span: None,
        }
    }

    fn create_sample_document(
        core: &mut CoreApi,
        relative_path: &str,
        title: &str,
    ) -> (String, String) {
        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: vec![
                    text_block("blk001", "Alpha paragraph"),
                    text_block("blk002", "Beta paragraph"),
                ],
                directive: "document".to_owned(),
                fields: vec![bare_field("doc_spec", "0.1.0")],
                relative_path: Some(relative_path.to_owned()),
                title: title.to_owned(),
            })
            .expect("create sample document");
        (created.file.entity.id, created.revision)
    }

    #[test]
    fn all_seven_block_and_field_operations_preserve_untouched_data_and_nom_sync_invariants() {
        let vault_dir = unique_temp_vault("patch-ops-all7");
        let mut core = core_with_app_plugins();
        core.open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let (entity_id, rev0) = create_sample_document(&mut core, "notes/plan.nom", "plan");
        let initial = core.get_entity(&entity_id).expect("load initial");
        let blk1_initial_mod = initial.file.entity.blocks[0].modified.expect("blk1 mod");
        let blk2_initial_mod = initial.file.entity.blocks[1].modified.expect("blk2 mod");
        let entity_initial_mod = initial.file.entity.modified;

        // 1. append_block (auto-generates unique block ID).
        let appended = core
            .append_block(&AppendBlockRequest {
                block: NewBlockInput {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![BlockMember::Field(field("body", "Gamma paragraph"))],
                    directive: "text".to_owned(),
                    id: None,
                },
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: rev0.clone(),
            })
            .expect("append_block must succeed");
        assert_eq!(appended.operation, "append_block");
        assert_eq!(appended.previous_revision, rev0);
        assert_ne!(appended.revision, rev0);
        assert_eq!(appended.index_status, IndexHealthStatus::Current);
        assert_eq!(appended.block_count, 3);
        let generated_id = appended
            .affected_block_id
            .clone()
            .expect("generated block id");
        assert!(appended.affected_block.is_some());
        let after_append = core.get_entity(&entity_id).expect("after append");
        assert_eq!(
            after_append.file.entity.blocks[0].modified,
            Some(blk1_initial_mod)
        );
        assert_eq!(
            after_append.file.entity.blocks[1].modified,
            Some(blk2_initial_mod)
        );
        assert!(after_append.file.entity.modified > entity_initial_mod);

        // 2. insert_block_after (explicit ID after blk001).
        let inserted = core
            .insert_block_after(&InsertBlockAfterRequest {
                after_block_id: "blk001".to_owned(),
                block: NewBlockInput {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![BlockMember::Field(field("body", "Between alpha and beta"))],
                    directive: "text".to_owned(),
                    id: Some("blkMid".to_owned()),
                },
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: appended.revision.clone(),
            })
            .expect("insert_block_after must succeed");
        assert_eq!(inserted.block_count, 4);
        assert_eq!(inserted.affected_block_id.as_deref(), Some("blkMid"));
        let after_insert = core.get_entity(&entity_id).expect("after insert");
        let order_after_insert: Vec<&str> = after_insert
            .file
            .entity
            .blocks
            .iter()
            .map(|b| b.id.as_str())
            .collect();
        assert_eq!(
            order_after_insert,
            vec!["blk001", "blkMid", "blk002", generated_id.as_str()]
        );
        let entity_mod_before_update = after_insert.file.entity.modified;
        let mid_mod_before_update = after_insert.file.entity.blocks[1]
            .modified
            .expect("mid mod");

        // 3. update_block: advances ONLY blk002.modified; entity.modified and sibling modified stay unchanged.
        let updated = core
            .update_block(&UpdateBlockRequest {
                block_id: "blk002".to_owned(),
                change_group_id: None,
                changes: BlockUpdatePatch {
                    attributes: None,
                    remove_attributes: Vec::new(),
                    set_attributes: std::collections::BTreeMap::new(),
                    children: None,
                    directive: None,
                    remove_fields: Vec::new(),
                    set_fields: vec![field("body", "Beta updated in place")],
                },
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: inserted.revision.clone(),
            })
            .expect("update_block must succeed");
        assert_eq!(updated.affected_block_id.as_deref(), Some("blk002"));
        let after_update = core.get_entity(&entity_id).expect("after update");
        assert_eq!(
            after_update.file.entity.modified, entity_mod_before_update,
            "update_block must not advance entity.modified per NOM-SYNC-005"
        );
        assert_eq!(
            after_update.file.entity.blocks[0].modified,
            Some(blk1_initial_mod),
            "untouched sibling blk001.modified must remain unchanged"
        );
        assert_eq!(
            after_update.file.entity.blocks[1].modified,
            Some(mid_mod_before_update),
            "untouched sibling blkMid.modified must remain unchanged"
        );
        let blk2_updated_mod = after_update.file.entity.blocks[2]
            .modified
            .expect("blk2 mod");
        assert!(
            blk2_updated_mod > blk2_initial_mod,
            "target blk002.modified must advance monotonically"
        );

        // 4. move_block: moves generated_id to position 0; preserves every block's modified timestamp.
        let moved = core
            .move_block(&MoveBlockRequest {
                block_id: generated_id.clone(),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: updated.revision.clone(),
                target: BlockMoveTarget::Position(0),
            })
            .expect("move_block must succeed");
        let after_move = core.get_entity(&entity_id).expect("after move");
        let order_after_move: Vec<&str> = after_move
            .file
            .entity
            .blocks
            .iter()
            .map(|b| b.id.as_str())
            .collect();
        assert_eq!(
            order_after_move,
            vec![generated_id.as_str(), "blk001", "blkMid", "blk002"]
        );
        assert!(after_move.file.entity.modified > entity_mod_before_update);
        assert_eq!(
            after_move.file.entity.blocks[1].modified,
            Some(blk1_initial_mod)
        );
        assert_eq!(
            after_move.file.entity.blocks[3].modified,
            Some(blk2_updated_mod)
        );

        // 5. delete_block: deletes blkMid and writes NOM Sync 1.0.0 deleted tombstone.
        let deleted = core
            .delete_block(&DeleteBlockRequest {
                block_id: "blkMid".to_owned(),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: moved.revision.clone(),
            })
            .expect("delete_block must succeed");
        assert_eq!(deleted.affected_block_id.as_deref(), Some("blkMid"));
        assert!(deleted.affected_block.is_none());
        assert_eq!(deleted.block_count, 3);
        let after_delete = core.get_entity(&entity_id).expect("after delete");
        assert_eq!(after_delete.file.deleted.len(), 1);
        assert_eq!(after_delete.file.deleted[0].block_id, "blkMid");
        assert!(after_delete.file.deleted[0].deleted_at > mid_mod_before_update);

        // Active tombstone protection: reusing blkMid must be rejected with DuplicateIdentifier.
        let reuse_err = core
            .append_block(&AppendBlockRequest {
                block: NewBlockInput {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![BlockMember::Field(field("body", "Reused"))],
                    directive: "text".to_owned(),
                    id: Some("blkMid".to_owned()),
                },
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: deleted.revision.clone(),
            })
            .expect_err("reusing active tombstoned block id must fail");
        assert!(matches!(
            reuse_err,
            CoreError::NomBase(error) if error.code == NomBaseErrorCode::DuplicateIdentifier
        ));

        // 6. set_entity_field: sets tags without touching blocks or tombstones.
        let set_field = core
            .set_entity_field(&SetEntityFieldRequest {
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: deleted.revision.clone(),
                field: "tags".to_owned(),
                value: vec![ArgumentToken::QuotedString("architecture".to_owned())],
            })
            .expect("set_entity_field must succeed");
        assert_eq!(set_field.affected_field_name.as_deref(), Some("tags"));
        assert!(set_field.affected_field.is_some());
        let after_set = core.get_entity(&entity_id).expect("after set_entity_field");
        assert_eq!(after_set.file.entity.fields.len(), 2);
        assert_eq!(after_set.file.entity.blocks.len(), 3);
        assert_eq!(after_set.file.deleted.len(), 1);

        // 7. remove_entity_field: removes optional tags while preserving doc_spec and blocks.
        let removed_field = core
            .remove_entity_field(&RemoveEntityFieldRequest {
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: set_field.revision.clone(),
                field: "tags".to_owned(),
            })
            .expect("remove_entity_field must succeed");
        assert_eq!(removed_field.affected_field_name.as_deref(), Some("tags"));
        assert!(removed_field.affected_field.is_none());
        let after_remove = core
            .get_entity(&entity_id)
            .expect("after remove_entity_field");
        assert_eq!(after_remove.file.entity.fields.len(), 1);
        assert_eq!(after_remove.file.entity.fields[0].name, "doc_spec");
        assert_eq!(after_remove.file.deleted.len(), 1);

        // Verify SQLite rebuild parity matches live state after all 7 operations.
        let stats_before = after_remove.stats.clone();
        let rebuilt = core.rebuild_index().expect("rebuild index");
        assert_eq!(rebuilt.entity_count, stats_before.entity_count);
        assert_eq!(rebuilt.block_count, stats_before.block_count);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn all_seven_operations_enforce_strict_occ_and_reject_stale_revision() {
        let vault_dir = unique_temp_vault("patch-ops-occ");
        let mut core = core_with_app_plugins();
        core.open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let (entity_id, stale_rev) = create_sample_document(&mut core, "notes/occ.nom", "occ");
        let fresh = core
            .set_entity_field(&SetEntityFieldRequest {
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: stale_rev.clone(),
                field: "tags".to_owned(),
                value: vec![ArgumentToken::QuotedString("advanced".to_owned())],
            })
            .expect("advance revision");
        let disk_before = fs::read_to_string(vault_dir.join("notes/occ.nom")).expect("read disk");

        let conflict_cases: Vec<(&str, Result<_, CoreError>)> = vec![
            (
                "append_block",
                core.append_block(&AppendBlockRequest {
                    block: NewBlockInput {
                        attributes: std::collections::BTreeMap::new(),
                        children: vec![BlockMember::Field(field("body", "Stale"))],
                        directive: "text".to_owned(),
                        id: None,
                    },
                    change_group_id: None,
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: stale_rev.clone(),
                }),
            ),
            (
                "insert_block_after",
                core.insert_block_after(&InsertBlockAfterRequest {
                    after_block_id: "blk001".to_owned(),
                    block: NewBlockInput {
                        attributes: std::collections::BTreeMap::new(),
                        children: vec![BlockMember::Field(field("body", "Stale"))],
                        directive: "text".to_owned(),
                        id: None,
                    },
                    change_group_id: None,
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: stale_rev.clone(),
                }),
            ),
            (
                "update_block",
                core.update_block(&UpdateBlockRequest {
                    block_id: "blk001".to_owned(),
                    change_group_id: None,
                    changes: BlockUpdatePatch {
                        set_fields: vec![field("body", "Stale")],
                        ..BlockUpdatePatch::default()
                    },
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: stale_rev.clone(),
                }),
            ),
            (
                "move_block",
                core.move_block(&MoveBlockRequest {
                    block_id: "blk002".to_owned(),
                    change_group_id: None,
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: stale_rev.clone(),
                    target: BlockMoveTarget::Position(0),
                }),
            ),
            (
                "delete_block",
                core.delete_block(&DeleteBlockRequest {
                    block_id: "blk001".to_owned(),
                    change_group_id: None,
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: stale_rev.clone(),
                }),
            ),
            (
                "set_entity_field",
                core.set_entity_field(&SetEntityFieldRequest {
                    change_group_id: None,
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: stale_rev.clone(),
                    field: "tags".to_owned(),
                    value: vec![ArgumentToken::QuotedString("stale".to_owned())],
                }),
            ),
            (
                "remove_entity_field",
                core.remove_entity_field(&RemoveEntityFieldRequest {
                    change_group_id: None,
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: stale_rev.clone(),
                    field: "tags".to_owned(),
                }),
            ),
        ];

        for (label, outcome) in conflict_cases {
            assert!(
                matches!(
                    outcome,
                    Err(CoreError::RevisionConflict {
                        ref expected_revision,
                        current_revision: Some(ref current),
                        ..
                    }) if expected_revision == &stale_rev && current == &fresh.revision
                ),
                "{label} must reject stale revision with RevisionConflict"
            );
        }

        assert_eq!(
            fs::read_to_string(vault_dir.join("notes/occ.nom")).expect("read disk after"),
            disk_before,
            "OCC conflicts must leave disk untouched"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn ruleset_write_gate_rejects_invalid_blocks_and_required_field_removal_in_stage_one() {
        let vault_dir = unique_temp_vault("patch-ops-ruleset");
        let mut core = core_with_app_plugins();
        core.open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        // Create a `template` entity which requires `template_spec` (cardinality 1 1 in document.nom).
        let template = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: vec![text_block("t1", "Template body")],
                directive: "template".to_owned(),
                fields: vec![bare_field("template_spec", "0.1.0")],
                relative_path: Some("templates/note.nom".to_owned()),
                title: "note".to_owned(),
            })
            .expect("create template entity");
        let disk_before =
            fs::read_to_string(vault_dir.join("templates/note.nom")).expect("read template");

        // Removing required field `template_spec` must fail in Stage 1 with SchemaValidationFailed.
        let remove_required = core.remove_entity_field(&RemoveEntityFieldRequest {
            change_group_id: None,
            dry_run: false,
            entity_id: template.file.entity.id.clone(),
            expected_revision: template.revision.clone(),
            field: "template_spec".to_owned(),
        });
        assert!(matches!(
            remove_required,
            Err(CoreError::SchemaValidationFailed { .. })
        ));

        // Appending a `heading` block with out-of-range level 9 must fail in Stage 1.
        let bad_heading = core.append_block(&AppendBlockRequest {
            block: NewBlockInput {
                attributes: std::collections::BTreeMap::new(),
                children: vec![
                    BlockMember::Field(bare_field("level", "9")),
                    BlockMember::Field(field("body", "Invalid level")),
                ],
                directive: "heading".to_owned(),
                id: None,
            },
            change_group_id: None,
            dry_run: false,
            entity_id: template.file.entity.id.clone(),
            expected_revision: template.revision.clone(),
        });
        assert!(matches!(
            bad_heading,
            Err(CoreError::SchemaValidationFailed { .. })
        ));

        // Missing anchor block ID must fail with BlockNotFound.
        let missing_anchor = core.insert_block_after(&InsertBlockAfterRequest {
            after_block_id: "doesNotExist".to_owned(),
            block: NewBlockInput {
                attributes: std::collections::BTreeMap::new(),
                children: vec![BlockMember::Field(field("body", "Text"))],
                directive: "text".to_owned(),
                id: None,
            },
            change_group_id: None,
            dry_run: false,
            entity_id: template.file.entity.id.clone(),
            expected_revision: template.revision.clone(),
        });
        assert!(matches!(missing_anchor, Err(CoreError::BlockNotFound)));

        assert_eq!(
            fs::read_to_string(vault_dir.join("templates/note.nom")).expect("read after"),
            disk_before,
            "Stage 1 rejections must leave disk completely untouched"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn change_group_supports_full_lifecycle_dry_run_preview_cancellation_and_partial_failures() {
        let vault_dir = unique_temp_vault("change-groups");
        let mut core = core_with_app_plugins();
        core.open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");
        core.settings_set(
            &SettingsScope::global("logging").expect("logging scope"),
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable logging for audit verification");

        let (first_id, first_rev) = create_sample_document(&mut core, "notes/a.nom", "a");
        let (second_id, second_rev) = create_sample_document(&mut core, "notes/b.nom", "b");

        // 1. Dry-run change group: verifies 0 disk writes, 0 entity events, surfaces conflicts & validation errors.
        let first_disk_before = fs::read_to_string(vault_dir.join("notes/a.nom")).expect("read a");
        let second_disk_before = fs::read_to_string(vault_dir.join("notes/b.nom")).expect("read b");
        let seq_before_dry_run = core.get_runtime_status().event_seq;

        let dry_group = core
            .with_mutation_source(MutationSource::Mcp, |api| {
                api.begin_change_group(&BeginChangeGroupRequest {
                    description: Some("Preview batch update".to_owned()),
                    dry_run: true,
                    origin: Some("mcp:planner".to_owned()),
                    planned_count: Some(3),
                    title: "Dry-run preview".to_owned(),
                })
            })
            .expect("begin dry-run group");
        assert!(dry_group.dry_run);
        assert_eq!(dry_group.status, ChangeGroupStatus::Active);
        assert_eq!(dry_group.mutation_source, "mcp");
        assert_eq!(dry_group.origin, "mcp:planner");

        // Step 1 (valid preview on A)
        let preview_ok = core
            .append_block(&AppendBlockRequest {
                block: NewBlockInput {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![BlockMember::Field(field("body", "Preview line"))],
                    directive: "text".to_owned(),
                    id: Some("dryBlk".to_owned()),
                },
                change_group_id: Some(dry_group.change_group_id.clone()),
                dry_run: false, // group dry_run=true forces preview!
                entity_id: first_id.clone(),
                expected_revision: first_rev.clone(),
            })
            .expect("dry-run append must succeed");
        assert!(preview_ok.dry_run);
        assert_ne!(preview_ok.revision, first_rev);

        // Step 2 (OCC conflict preview on B with fake stale revision)
        let bogus_rev =
            "sha256:0000000000000000000000000000000000000000000000000000000000000000".to_owned();
        let preview_conflict = core.update_block(&UpdateBlockRequest {
            block_id: "blk001".to_owned(),
            change_group_id: Some(dry_group.change_group_id.clone()),
            changes: BlockUpdatePatch {
                set_fields: vec![field("body", "Conflict")],
                ..BlockUpdatePatch::default()
            },
            dry_run: true,
            entity_id: second_id.clone(),
            expected_revision: bogus_rev,
        });
        assert!(matches!(
            preview_conflict,
            Err(CoreError::RevisionConflict { .. })
        ));

        // Step 3 (save_entity inside dry-run group also performs 0 disk writes)
        let mut first_detail = core.get_entity(&first_id).expect("load a");
        first_detail
            .file
            .entity
            .fields
            .push(field("tags", "preview"));
        let preview_save = core
            .save_entity_in_group(
                &first_detail.file,
                &first_rev,
                Some(&dry_group.change_group_id),
            )
            .expect("save_entity in dry-run group must preview");
        assert_ne!(preview_save.revision, first_rev);

        // Confirm disk is byte-for-byte unchanged and no EntityUpdated event was emitted!
        assert_eq!(
            fs::read_to_string(vault_dir.join("notes/a.nom")).expect("read a after dry-run"),
            first_disk_before
        );
        assert_eq!(
            fs::read_to_string(vault_dir.join("notes/b.nom")).expect("read b after dry-run"),
            second_disk_before
        );
        if let EventReplay::Events(events) = core.events_since(seq_before_dry_run) {
            assert!(
                !events
                    .iter()
                    .any(|env| matches!(env.event, CoreEvent::EntityUpdated { .. })),
                "dry-run preview must never emit EntityUpdated"
            );
        }

        let finished_dry = core
            .finish_change_group(&dry_group.change_group_id)
            .expect("finish dry-run group");
        assert_eq!(finished_dry.status, ChangeGroupStatus::PartiallyFailed);
        assert_eq!(finished_dry.previewed_count, 2);
        assert_eq!(finished_dry.succeeded_count, 0);
        assert_eq!(finished_dry.failed_count, 1);
        assert_eq!(finished_dry.entries.len(), 3);
        assert_eq!(
            finished_dry.entries[0].outcome,
            ChangeGroupStepOutcome::Previewed
        );
        assert_eq!(
            finished_dry.entries[1].outcome,
            ChangeGroupStepOutcome::Failed
        );
        assert_eq!(
            finished_dry.entries[1].error_code.as_deref(),
            Some("revision_conflict")
        );
        assert_eq!(
            finished_dry.entries[1].conflict_current_revision.as_deref(),
            Some(second_rev.as_str())
        );

        // 2. Real commit change group: begin -> append on A + save_entity_in_group on B -> finish.
        let live_group = core
            .begin_change_group(&BeginChangeGroupRequest {
                description: None,
                dry_run: false,
                origin: None,
                planned_count: Some(2),
                title: "Live batch update".to_owned(),
            })
            .expect("begin live group");
        let step1 = core
            .append_block(&AppendBlockRequest {
                block: NewBlockInput {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![BlockMember::Field(field("body", "Committed via group"))],
                    directive: "text".to_owned(),
                    id: Some("grpB1".to_owned()),
                },
                change_group_id: Some(live_group.change_group_id.clone()),
                dry_run: false,
                entity_id: first_id.clone(),
                expected_revision: first_rev.clone(),
            })
            .expect("step 1 commit");
        let mut second_detail = core.get_entity(&second_id).expect("load b");
        second_detail
            .file
            .entity
            .fields
            .push(field("tags", "batched"));
        let step2 = core
            .save_entity_in_group(
                &second_detail.file,
                &second_rev,
                Some(&live_group.change_group_id),
            )
            .expect("step 2 save_entity_in_group commit");

        let finished_live = core
            .finish_change_group(&live_group.change_group_id)
            .expect("finish live group");
        assert_eq!(finished_live.status, ChangeGroupStatus::Completed);
        assert_eq!(finished_live.succeeded_count, 2);
        assert_eq!(finished_live.failed_count, 0);
        assert_eq!(finished_live.affected_entity_ids.len(), 2);
        assert_eq!(
            finished_live.entries[0].before_revision.as_deref(),
            Some(first_rev.as_str())
        );
        assert_eq!(
            finished_live.entries[0].after_revision.as_deref(),
            Some(step1.revision.as_str())
        );
        assert_eq!(
            finished_live.entries[1].after_revision.as_deref(),
            Some(step2.revision.as_str())
        );

        let logs = core.get_log_snapshot();
        assert!(
            logs.lines
                .iter()
                .any(|line| line.text.contains("change_group.finish")
                    && line.text.contains(&live_group.change_group_id)),
            "finish_change_group must write a consolidated audit entry to LogStore"
        );

        // Finished group rejects further mutations with ChangeGroupAlreadyFinished.
        let post_finish_err = core.delete_block(&DeleteBlockRequest {
            block_id: "blk001".to_owned(),
            change_group_id: Some(live_group.change_group_id.clone()),
            dry_run: false,
            entity_id: first_id.clone(),
            expected_revision: step1.revision.clone(),
        });
        assert!(matches!(
            post_finish_err,
            Err(CoreError::ChangeGroupAlreadyFinished)
        ));

        // 3. Cooperative cancellation: step 1 commits, then cancel_change_group blocks step 2 before Stage 3
        // while step 1 remains persisted on disk (no cross-file ACID rollback).
        let cancel_group = core
            .begin_change_group(&BeginChangeGroupRequest {
                description: None,
                dry_run: false,
                origin: None,
                planned_count: Some(2),
                title: "Cancellable batch".to_owned(),
            })
            .expect("begin cancellable group");
        let committed_before_cancel = core
            .set_entity_field(&SetEntityFieldRequest {
                change_group_id: Some(cancel_group.change_group_id.clone()),
                dry_run: false,
                entity_id: first_id.clone(),
                expected_revision: step1.revision.clone(),
                field: "tags".to_owned(),
                value: vec![ArgumentToken::QuotedString("kept-after-cancel".to_owned())],
            })
            .expect("commit before cancel");
        let cancelled = core
            .cancel_change_group(&cancel_group.change_group_id, Some("User stopped batch"))
            .expect("cancel group");
        assert_eq!(cancelled.status, ChangeGroupStatus::Cancelled);
        assert_eq!(
            cancelled.cancel_reason.as_deref(),
            Some("User stopped batch")
        );

        let rejected_after_cancel = core.set_entity_field(&SetEntityFieldRequest {
            change_group_id: Some(cancel_group.change_group_id.clone()),
            dry_run: false,
            entity_id: second_id.clone(),
            expected_revision: step2.revision.clone(),
            field: "tags".to_owned(),
            value: vec![ArgumentToken::QuotedString("must-not-write".to_owned())],
        });
        assert!(matches!(
            rejected_after_cancel,
            Err(CoreError::ChangeGroupCancelled)
        ));
        // Earlier committed step on A remains persisted on disk; B remains at step2.revision.
        assert_eq!(
            core.get_entity(&first_id).expect("reload a").revision,
            committed_before_cancel.revision
        );
        assert_eq!(
            core.get_entity(&second_id).expect("reload b").revision,
            step2.revision
        );

        // Vault close clears in-memory change groups cleanly.
        assert!(core.close_vault());
        assert!(matches!(
            core.get_change_group(&live_group.change_group_id),
            Err(CoreError::ChangeGroupNotFound)
        ));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn change_group_registry_enforces_memory_capacity_and_evicts_oldest_completed() {
        let vault_dir = unique_temp_vault("change-groups-bounds");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let mut active_ids = Vec::with_capacity(MAX_RETAINED_CHANGE_GROUPS);
        for index in 0..MAX_RETAINED_CHANGE_GROUPS {
            let group = core
                .begin_change_group(&BeginChangeGroupRequest {
                    title: format!("Batch {index}"),
                    ..BeginChangeGroupRequest::default()
                })
                .expect("create up to MAX_RETAINED_CHANGE_GROUPS");
            active_ids.push(group.change_group_id);
        }

        // All 64 active -> creating one more fails with ChangeGroupLimitExceeded.
        assert!(matches!(
            core.begin_change_group(&BeginChangeGroupRequest {
                title: "Overflow".to_owned(),
                ..BeginChangeGroupRequest::default()
            }),
            Err(CoreError::ChangeGroupLimitExceeded {
                max_limit: MAX_RETAINED_CHANGE_GROUPS
            })
        ));

        // Finish the oldest group -> next begin evicts it cleanly.
        core.finish_change_group(&active_ids[0])
            .expect("finish oldest");
        let replacement = core
            .begin_change_group(&BeginChangeGroupRequest {
                title: "Replacement".to_owned(),
                ..BeginChangeGroupRequest::default()
            })
            .expect("evict oldest finished group");
        assert_ne!(replacement.change_group_id, active_ids[0]);
        assert!(matches!(
            core.get_change_group(&active_ids[0]),
            Err(CoreError::ChangeGroupNotFound)
        ));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn entity_patch_rejects_on_disk_entity_id_mismatch_without_evicting_other_entity() {
        let vault_dir = unique_temp_vault("patch-entity-id-mismatch");
        let mut core = core_with_app_plugins();
        core.open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let (first_entity_id, _) = create_sample_document(&mut core, "notes/a.nom", "a");
        let (second_entity_id, _) = create_sample_document(&mut core, "notes/b.nom", "b");
        let detail_second = core
            .get_entity(&second_entity_id)
            .expect("load second entity");
        let raw_second = detail_second.raw_nom.clone();

        // Simulate external edit overwriting notes/a.nom with notes/b.nom's raw content.
        fs::write(vault_dir.join("notes/a.nom"), &raw_second).expect("overwrite a.nom with b.nom");
        let current_revision = Revision::from_bytes(raw_second.as_bytes()).into_string();

        let patch_result = core.append_block(&AppendBlockRequest {
            block: NewBlockInput {
                attributes: std::collections::BTreeMap::new(),
                children: vec![BlockMember::Field(field("body", "Patched"))],
                directive: "text".to_owned(),
                id: None,
            },
            change_group_id: None,
            dry_run: false,
            entity_id: first_entity_id,
            expected_revision: current_revision,
        });
        assert!(
            matches!(patch_result, Err(CoreError::EntityIdMismatch)),
            "entity patch must fail with EntityIdMismatch when disk file holds another entity ID, got {patch_result:?}"
        );

        // Both files on disk and SQLite's mapping for second_entity_id must remain untouched.
        assert_eq!(
            core.get_entity(&second_entity_id)
                .expect("second entity must remain indexed at notes/b.nom")
                .relative_path,
            "notes/b.nom"
        );
        assert_eq!(
            fs::read_to_string(vault_dir.join("notes/a.nom")).expect("read a.nom"),
            raw_second
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn change_group_record_step_bounds_failed_step_strings_and_rejects_non_entity_ids() {
        let vault_dir = unique_temp_vault("cg-unbounded-step");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        let group = core
            .begin_change_group(&BeginChangeGroupRequest {
                title: "Batch".to_owned(),
                ..BeginChangeGroupRequest::default()
            })
            .expect("begin change group");

        let oversized_entity_id = "X".repeat(256 * 1024);
        let oversized_block_id = "Y".repeat(256 * 1024);
        let oversized_field_name = "Z".repeat(256 * 1024);
        for _ in 0..8 {
            let _ = core.delete_block(&DeleteBlockRequest {
                block_id: oversized_block_id.clone(),
                change_group_id: Some(group.change_group_id.clone()),
                dry_run: false,
                entity_id: oversized_entity_id.clone(),
                expected_revision: "not-a-valid-revision".to_owned(),
            });
            let _ = core.set_entity_field(&SetEntityFieldRequest {
                change_group_id: Some(group.change_group_id.clone()),
                dry_run: false,
                entity_id: oversized_entity_id.clone(),
                expected_revision: "not-a-valid-revision".to_owned(),
                field: oversized_field_name.clone(),
                value: vec![ArgumentToken::BareWord("v".to_owned())],
            });
        }

        let summary = core
            .get_change_group(&group.change_group_id)
            .expect("get change group");
        assert_eq!(summary.entries.len(), 16);
        assert!(
            summary
                .entries
                .iter()
                .all(|entry| entry.entity_id.len() <= 64
                    && entry.block_id.as_deref().map_or(0, str::len) <= 64
                    && entry.field_name.as_deref().map_or(0, str::len) <= 64),
            "change group entries must bound caller-supplied identifier strings"
        );
        assert!(
            summary.affected_entity_ids.is_empty(),
            "affected_entity_ids must not retain invalid non-entity-ID strings: {:?}",
            summary.affected_entity_ids
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn failed_change_group_step_sanitizes_control_ansi_and_bidi_and_rejects_disguised_entity_ids() {
        let vault_dir = unique_temp_vault("cg-failed-sanitize");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        let group = core
            .begin_change_group(&BeginChangeGroupRequest {
                title: "Batch".to_owned(),
                ..BeginChangeGroupRequest::default()
            })
            .expect("begin change group");

        let dirty_entity_id = format!("bad\r\n\x1b[31m\u{202E}\0{}", "A".repeat(256 * 1024));
        let dirty_block_id = format!("blk\n\u{2066}\u{0085}{}", "B".repeat(256 * 1024));
        let dirty_field_name = format!("fld\r\t\u{202E}{}", "C".repeat(256 * 1024));

        let err_delete = core.delete_block(&DeleteBlockRequest {
            block_id: dirty_block_id,
            change_group_id: Some(group.change_group_id.clone()),
            dry_run: false,
            entity_id: dirty_entity_id,
            expected_revision: "not-a-revision".to_owned(),
        });
        assert!(matches!(err_delete, Err(CoreError::InvalidRevision)));

        // Disguised entity ID: stripping BiDi yields 10 Base62 chars ("1234567890"), which must
        // NEVER be promoted into `affected_entity_ids` because the caller input was invalid.
        let disguised_entity_id = "12345\u{202E}67890".to_owned();
        let err_field = core.set_entity_field(&SetEntityFieldRequest {
            change_group_id: Some(group.change_group_id.clone()),
            dry_run: false,
            entity_id: disguised_entity_id,
            expected_revision: "not-a-revision".to_owned(),
            field: dirty_field_name,
            value: vec![ArgumentToken::BareWord("v".to_owned())],
        });
        assert!(matches!(err_field, Err(CoreError::InvalidRevision)));

        let summary = core
            .get_change_group(&group.change_group_id)
            .expect("get change group");
        assert_eq!(summary.entries.len(), 2);
        assert!(
            summary.affected_entity_ids.is_empty(),
            "disguised/invalid entity_id must never enter affected_entity_ids: {:?}",
            summary.affected_entity_ids
        );
        for entry in &summary.entries {
            assert!(entry.entity_id.len() <= 64);
            assert!(entry.block_id.as_deref().map_or(0, str::len) <= 64);
            assert!(entry.field_name.as_deref().map_or(0, str::len) <= 64);
            for token in [
                Some(entry.entity_id.as_str()),
                entry.block_id.as_deref(),
                entry.field_name.as_deref(),
                entry.error_message.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                assert!(
                    !token.chars().any(|ch| matches!(ch, '\r' | '\n' | '\0')
                        || stratomicon_library::is_forbidden_control_or_bidi(ch)),
                    "change group entry retained forbidden control/BiDi scalar: {token:?}"
                );
            }
        }

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
