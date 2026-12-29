// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end Optimistic Concurrency Control (OCC) integration tests for `stratomicon-core`:
//! revision format verification, sequential save chaining, editor-vs-MCP conflict preservation
//! (zero lost blocks and zero spurious tombstones), external disk modification/deletion detection,
//! `MustNotExist` create protection, and optional structural `expected_revision` guards.

#![forbid(unsafe_code)]

use crate::common;

use std::fs;

use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreError, CreateEntityRequest, DeleteBlockRequest,
    FieldNode, MutationSource, OpenedVaultFile, RawNomSaveResult, Revision,
};

fn assert_revision_conflict<T: std::fmt::Debug>(
    result: Result<T, CoreError>,
    expected_target: &str,
    expected_rev: &str,
    current_rev: Option<&str>,
) {
    assert!(
        matches!(result, Err(CoreError::RevisionConflict { .. })),
        "expected CoreError::RevisionConflict, got {result:?}"
    );
    if let Err(CoreError::RevisionConflict {
        current_revision,
        expected_revision,
        target,
    }) = result
    {
        assert_eq!(target, expected_target, "conflict target must match");
        assert_eq!(
            expected_revision, expected_rev,
            "conflict expected_revision must match"
        );
        assert_eq!(
            current_revision.as_deref(),
            current_rev,
            "conflict current_revision must match"
        );
    }
}

fn text_block(block_id: &str, body: &str) -> BlockNode {
    BlockNode {
        attributes: std::collections::BTreeMap::new(),
        children: vec![BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(body.to_owned())],
            name: "body".to_owned(),
            span: None,
        })],
        directive: "text".to_owned(),
        id: block_id.to_owned(),
        modified: None,
        span: None,
    }
}

fn sample_document_request(relative_path: &str, blocks: Vec<BlockNode>) -> CreateEntityRequest {
    CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks,
        directive: "document".to_owned(),
        fields: vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
            name: "doc_spec".to_owned(),
            span: None,
        }],
        relative_path: Some(relative_path.to_owned()),
        title: String::new(),
    }
}

#[test]
fn structured_saves_return_disk_sha256_revisions_and_chain_consecutively() {
    let vault_dir = common::unique_temp_vault("occ-chain");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let created = core
        .create_entity(&sample_document_request(
            "notes/Chained.nom",
            vec![text_block("b1aAaA", "Initial block")],
        ))
        .expect("create entity");
    let disk_after_create = fs::read(vault_dir.join("notes/Chained.nom")).expect("read disk file");
    assert_eq!(
        created.revision,
        Revision::from_bytes(&disk_after_create).as_str(),
        "created revision must match canonical sha256:<hex> of on-disk bytes"
    );

    let mut first_edit = created.file.clone();
    first_edit
        .entity
        .blocks
        .push(text_block("b2bBbB", "Second block"));
    let saved_one = core
        .save_entity(&first_edit, &created.revision)
        .expect("first save with current revision must succeed");
    assert_ne!(saved_one.revision, created.revision);
    let disk_after_one = fs::read(vault_dir.join("notes/Chained.nom")).expect("read disk file");
    assert_eq!(
        saved_one.revision,
        Revision::from_bytes(&disk_after_one).as_str()
    );

    let mut second_edit = saved_one.file.clone();
    second_edit
        .entity
        .blocks
        .push(text_block("b3cCcC", "Third block"));
    let saved_two = core
        .save_entity(&second_edit, &saved_one.revision)
        .expect("second consecutive save chaining returned revision must succeed");
    assert_ne!(saved_two.revision, saved_one.revision);
    assert_eq!(saved_two.file.entity.blocks.len(), 3);

    let disk_after_two = fs::read(vault_dir.join("notes/Chained.nom")).expect("read disk file");
    assert_eq!(
        saved_two.revision,
        Revision::from_bytes(&disk_after_two).as_str()
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn stale_editor_save_after_concurrent_mcp_append_fails_without_losing_block_or_creating_tombstone()
{
    let vault_dir = common::unique_temp_vault("occ-editor-vs-mcp");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // Seed document with blocks A and B.
    let created = core
        .create_entity(&sample_document_request(
            "notes/Shared.nom",
            vec![
                text_block("b1BlKa", "Block A"),
                text_block("b2BlKb", "Block B"),
            ],
        ))
        .expect("create shared document");
    let entity_id = created.file.entity.id.clone();

    // Editor reads rev1 (blocks A, B).
    let editor_snapshot = core.get_entity(&entity_id).expect("editor read");
    let rev1 = editor_snapshot.revision.clone();

    // Concurrent MCP agent reads rev1 and appends block C -> commits rev2.
    let mcp_saved = core
        .with_mutation_source(MutationSource::Mcp, |api| {
            let mut mcp_file = editor_snapshot.file.clone();
            mcp_file
                .entity
                .blocks
                .push(text_block("b3BlKc", "Block C from MCP"));
            api.save_entity(&mcp_file, &rev1)
        })
        .expect("MCP append must succeed against rev1");
    let rev2 = mcp_saved.revision.clone();
    assert_ne!(rev2, rev1);
    let seq_after_mcp = core.current_event_seq();

    // Stale editor modifies block A and tries to save with expected_revision = rev1.
    let mut stale_editor_file = editor_snapshot.file;
    stale_editor_file.entity.blocks[0] = text_block("b1BlKa", "Block A edited by stale editor");
    let conflict_result = core.with_mutation_source(MutationSource::Ui, |api| {
        api.save_entity(&stale_editor_file, &rev1)
    });
    assert_revision_conflict(conflict_result, "notes/Shared.nom", &rev1, Some(&rev2));

    // Block C remains intact on disk and in SQLite, zero tombstones were written, zero events emitted.
    assert_eq!(core.current_event_seq(), seq_after_mcp);
    let current = core
        .get_entity(&entity_id)
        .expect("document must remain readable");
    assert_eq!(current.revision, rev2);
    assert_eq!(current.file.entity.blocks.len(), 3);
    assert!(current
        .file
        .entity
        .blocks
        .iter()
        .any(|block| block.id == "b3BlKc"));
    assert!(
        current.file.deleted.is_empty(),
        "rejected stale save must never emit block tombstones"
    );
    assert_eq!(
        fs::read_to_string(vault_dir.join("notes/Shared.nom")).expect("read disk"),
        mcp_saved.raw_nom
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn external_disk_edit_and_deletion_are_rejected_across_structured_raw_nom_and_raw_text_writes() {
    let vault_dir = common::unique_temp_vault("occ-external-disk");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // 1. External edit on a `.nom` document rejects save_entity, save_raw_nom, and save_raw_nom_file.
    let created = core
        .create_entity(&sample_document_request(
            "notes/External.nom",
            vec![text_block("b1eXt1", "Original")],
        ))
        .expect("create entity");
    let old_rev = created.revision.clone();
    let external_nom_content = created.raw_nom.replace("Original", "Externally Edited");
    fs::write(vault_dir.join("notes/External.nom"), &external_nom_content)
        .expect("write external nom edit");
    let external_nom_rev = Revision::from_bytes(external_nom_content.as_bytes())
        .as_str()
        .to_owned();

    let mut local_edit = created.file.clone();
    local_edit.entity.blocks[0] = text_block("b1eXt1", "Local overwrite");
    assert_revision_conflict(
        core.save_entity(&local_edit, &old_rev),
        "notes/External.nom",
        &old_rev,
        Some(&external_nom_rev),
    );
    assert_revision_conflict(
        core.save_raw_nom(&created.file.entity.id, &created.raw_nom, &old_rev),
        "notes/External.nom",
        &old_rev,
        Some(&external_nom_rev),
    );
    assert_revision_conflict(
        core.save_raw_nom_file("notes/External.nom", &created.raw_nom, &old_rev),
        "notes/External.nom",
        &old_rev,
        Some(&external_nom_rev),
    );
    assert_eq!(
        fs::read_to_string(vault_dir.join("notes/External.nom")).expect("read external nom"),
        external_nom_content,
        "external edit on disk must never be overwritten by rejected saves"
    );

    // 2. External edit on a raw text file rejects save_raw_text_file and plugin_save_raw_text_file.
    fs::write(vault_dir.join("notes.txt"), "v1\n").expect("seed notes.txt");
    let txt_rev1 = match core
        .open_vault_file("notes.txt", None)
        .expect("open notes.txt")
    {
        OpenedVaultFile::RawText { revision, .. } => Some(revision),
        _ => None,
    }
    .expect("expected RawText");
    fs::write(vault_dir.join("notes.txt"), "v2 external\n").expect("external txt edit");
    let txt_rev2 = Revision::from_bytes(b"v2 external\n").as_str().to_owned();

    assert_revision_conflict(
        core.save_raw_text_file("notes.txt", "stale local\n", &txt_rev1),
        "notes.txt",
        &txt_rev1,
        Some(&txt_rev2),
    );
    assert_revision_conflict(
        core.plugin_save_raw_text_file("app-docs", "notes.txt", "stale plugin\n", &txt_rev1),
        "notes.txt",
        &txt_rev1,
        Some(&txt_rev2),
    );

    // 3. External deletion surfaces RevisionConflict with current_revision = None.
    fs::remove_file(vault_dir.join("notes.txt")).expect("externally delete notes.txt");
    assert_revision_conflict(
        core.save_raw_text_file("notes.txt", "resurrect?\n", &txt_rev2),
        "notes.txt",
        &txt_rev2,
        None,
    );
    assert!(!vault_dir.join("notes.txt").exists());

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn invalid_revision_format_must_not_exist_and_optional_structural_guards_enforce_occ_contract() {
    let vault_dir = common::unique_temp_vault("occ-guards");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let created = core
        .create_entity(&sample_document_request(
            "notes/Target.nom",
            vec![text_block("b1gRd1", "Initial")],
        ))
        .expect("create initial entity");

    // 1. Malformed expected_revision is rejected upfront with InvalidRevision.
    for malformed in [
        "",
        "md5:0000",
        "sha256:short",
        "sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "0000000000000000000000000000000000000000000000000000000000000000",
    ] {
        assert!(
            matches!(
                core.save_entity(&created.file, malformed),
                Err(CoreError::InvalidRevision)
            ),
            "malformed revision `{malformed}` must be rejected"
        );
    }

    // 2. create_entity enforces MustNotExist on an already-existing target path.
    let duplicate_create = core.create_entity(&sample_document_request(
        "notes/Target.nom",
        vec![text_block("b1dUp2", "Overwrite attempt")],
    ));
    assert!(matches!(duplicate_create, Err(CoreError::TargetPathExists)));
    assert_eq!(
        core.get_entity(&created.file.entity.id)
            .expect("original entity must remain intact")
            .revision,
        created.revision
    );

    // 3. Structural move_entity / delete_entity reject stale Some(revision) and accept None.
    let stale_rev = Revision::from_bytes(b"outdated").as_str().to_owned();
    assert_revision_conflict(
        core.move_entity(&created.file.entity.id, "notes/Moved.nom", Some(&stale_rev)),
        "notes/Target.nom",
        &stale_rev,
        Some(&created.revision),
    );
    assert_revision_conflict(
        core.delete_entity(&created.file.entity.id, Some(&stale_rev)),
        "notes/Target.nom",
        &stale_rev,
        Some(&created.revision),
    );

    // Move with None remains permitted for explorer operations.
    let moved = core
        .move_entity(&created.file.entity.id, "notes/Moved.nom", None)
        .expect("move_entity with None revision must succeed");
    assert_eq!(moved.relative_path, "notes/Moved.nom");

    // Non-`.nom` structural move/delete with stale revision vs None.
    fs::write(vault_dir.join("scratch.txt"), "hello").expect("seed scratch.txt");
    let scratch_rev = Revision::from_bytes(b"hello").as_str().to_owned();
    assert_revision_conflict(
        core.move_vault_file("scratch.txt", "scratch-moved.txt", Some(&stale_rev)),
        "scratch.txt",
        &stale_rev,
        Some(&scratch_rev),
    );
    assert_revision_conflict(
        core.delete_vault_file("scratch.txt", Some(&stale_rev)),
        "scratch.txt",
        &stale_rev,
        Some(&scratch_rev),
    );
    let _ = core
        .delete_vault_file("scratch.txt", Some(&scratch_rev))
        .expect("delete_vault_file with matching revision must succeed");
    assert!(!vault_dir.join("scratch.txt").exists());

    // Raw `.nom` invalid save chains its returned revision cleanly.
    let invalid_raw = core
        .save_raw_nom_file("notes/Moved.nom", "BROKEN\n", &moved.revision)
        .expect("raw invalid save with current revision must succeed");
    let invalid_rev = match invalid_raw {
        RawNomSaveResult::Invalid { revision, .. } => Some(revision),
        RawNomSaveResult::Valid { .. } => None,
    }
    .expect("expected invalid raw save");
    assert_eq!(invalid_rev, Revision::from_bytes(b"BROKEN\n").as_str());
    let _ = core
        .delete_vault_file("notes/Moved.nom", None)
        .expect("delete_vault_file with None revision must succeed");

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn save_entity_save_raw_nom_and_move_entity_return_revision_conflict_on_divergent_disk_state() {
    let vault_dir = common::unique_temp_vault("occ-divergent-disk");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // 1. save_entity with stale revision after concurrent block deletion (tombstone written)
    // must report RevisionConflict instead of NomBase(DuplicateIdentifier).
    let created = core
        .create_entity(&sample_document_request(
            "notes/Shared.nom",
            vec![
                text_block("b1BlKa", "First block"),
                text_block("b2BlKb", "Second block"),
            ],
        ))
        .expect("create shared entity");
    let entity_id = created.file.entity.id.clone();
    let rev1 = created.revision.clone();

    let deleted = core
        .delete_block(&DeleteBlockRequest {
            block_id: "b2BlKb".to_owned(),
            change_group_id: None,
            dry_run: false,
            entity_id: entity_id.clone(),
            expected_revision: rev1.clone(),
        })
        .expect("concurrent delete_block");
    let rev2 = deleted.revision;

    let mut stale_file = created.file;
    if let Some(BlockMember::Field(field)) = stale_file.entity.blocks[0].children.first_mut() {
        field.arguments = vec![ArgumentToken::QuotedString("Stale edit".to_owned())];
    }
    assert_revision_conflict(
        core.save_entity(&stale_file, &rev1),
        "notes/Shared.nom",
        &rev1,
        Some(&rev2),
    );

    // 2. save_raw_nom with stale revision after concurrent directive change via save_raw_nom_file
    // must report RevisionConflict instead of EntityDirectiveMismatch.
    let created_two = core
        .create_entity(&sample_document_request(
            "notes/Directive.nom",
            vec![text_block("b1DrC1", "Directive body")],
        ))
        .expect("create directive entity");
    let entity_two_id = created_two.file.entity.id.clone();
    let rev_a = created_two.revision.clone();
    let changed_directive_raw =
        format!("NOM 1.0.0\n\nnote {entity_two_id} 2026-12-06T00:00:05Z {{\n}}\n");
    let saved_changed = core
        .save_raw_nom_file("notes/Directive.nom", &changed_directive_raw, &rev_a)
        .expect("raw save changing directive");
    let rev_b = match saved_changed {
        RawNomSaveResult::Valid { detail } => Some(detail.revision),
        RawNomSaveResult::Invalid { .. } => None,
    }
    .expect("expected valid raw save");
    assert_revision_conflict(
        core.save_raw_nom(&entity_two_id, &created_two.raw_nom, &rev_a),
        "notes/Directive.nom",
        &rev_a,
        Some(&rev_b),
    );

    // 3. move_entity with stale Some(revision) after disk was externally overwritten with broken
    // `.nom` syntax or non-UTF-8 bytes must report RevisionConflict instead of NomBase/Io.
    let broken_bytes = b"BROKEN\n";
    fs::write(vault_dir.join("notes/Directive.nom"), broken_bytes).expect("write broken nom");
    let rev_broken = Revision::from_bytes(broken_bytes).into_string();
    assert_revision_conflict(
        core.move_entity(&entity_two_id, "notes/Moved.nom", Some(&rev_b)),
        "notes/Directive.nom",
        &rev_b,
        Some(&rev_broken),
    );

    let non_utf8_bytes: &[u8] = &[0xFF, 0xFE, 0xFD];
    fs::write(vault_dir.join("notes/Directive.nom"), non_utf8_bytes).expect("write non-utf8");
    let rev_non_utf8 = Revision::from_bytes(non_utf8_bytes).into_string();
    assert_revision_conflict(
        core.move_entity(&entity_two_id, "notes/Moved.nom", Some(&rev_b)),
        "notes/Directive.nom",
        &rev_b,
        Some(&rev_non_utf8),
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn save_raw_nom_rejects_on_disk_entity_id_mismatch_when_index_is_stale() {
    let vault_directory = common::unique_temp_vault("save-raw-nom-id-mismatch");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_directory.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let created = core
        .create_entity(&sample_document_request("notes/Target.nom", Vec::new()))
        .expect("create E1");
    let entity_one_id = created.file.entity.id.clone();

    // Externally overwrite notes/Target.nom with a different entity E2 (same directive "document").
    let foreign_raw =
        "NOM 1.0.0\n\ndocument 2fOrEiGn02 2026-12-06T00:00:05Z {\n    doc_spec 0.1.0\n}\n";
    fs::write(vault_directory.join("notes/Target.nom"), foreign_raw).expect("write foreign entity");
    let foreign_revision = Revision::from_bytes(foreign_raw.as_bytes()).into_string();

    let result = core.save_raw_nom(&entity_one_id, &created.raw_nom, &foreign_revision);
    assert!(
        matches!(result, Err(CoreError::EntityIdMismatch)),
        "save_raw_nom must reject overwriting a foreign entity on disk, got {result:?}"
    );
    assert_eq!(
        fs::read_to_string(vault_directory.join("notes/Target.nom")).expect("read untouched file"),
        foreign_raw
    );
    let _ = fs::remove_dir_all(&vault_directory);
}
