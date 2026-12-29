// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests verifying deterministic cursor/offset pagination for
//! [`CoreApi::list_entities_page`] and [`CoreApi::list_vault_files_page`].

#![forbid(unsafe_code)]

use crate::common;

#[cfg(test)]
mod tests {
    use std::fs;

    use stratomicon_core::{
        ArgumentToken, BlockMember, BlockNode, CoreError, CreateEntityRequest, EntityFilter,
        FieldNode, VaultFileFilter,
    };

    use super::common;

    fn create_document(
        core: &mut stratomicon_core::CoreApi,
        relative_path: &str,
        body_text: &str,
    ) -> String {
        core.create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: vec![BlockNode {
                attributes: std::collections::BTreeMap::new(),
                children: vec![BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::QuotedString(body_text.to_owned())],
                    name: "body".into(),
                    span: None,
                })],
                directive: "text".into(),
                id: "tXt1".into(),
                modified: None,
                span: None,
            }],
            directive: "document".into(),
            fields: vec![FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord("0.1.0".into())],
                name: "doc_spec".into(),
                span: None,
            }],
            relative_path: Some(relative_path.to_owned()),
            title: String::new(),
        })
        .expect("create_entity must succeed")
        .file
        .entity
        .id
    }

    #[test]
    fn list_entities_page_paginates_deterministically_with_offset_cursor_and_search() {
        let temp_vault = common::unique_temp_vault("entity-pagination");
        let mut core = common::core_with_app_plugins();
        core.open_vault(temp_vault.to_str().expect("utf8 path"), false)
            .expect("open_vault must succeed");

        for index in 0..12 {
            let tag = if index % 2 == 0 {
                "alpha-signal"
            } else {
                "beta-signal"
            };
            let path = format!("notes/Note {index:02}.nom");
            create_document(&mut core, &path, &format!("Body payload {tag} #{index}"));
        }

        let full_list = core
            .list_entities(&EntityFilter {
                limit: Some(50),
                ..EntityFilter::default()
            })
            .expect("full list_entities must succeed");
        assert_eq!(full_list.len(), 12);

        let mut collected_ids = Vec::new();
        let mut cursor: Option<String> = None;
        let mut page_count = 0usize;
        loop {
            let page = core
                .list_entities_page(&EntityFilter {
                    cursor: cursor.clone(),
                    limit: Some(5),
                    ..EntityFilter::default()
                })
                .expect("paginated list_entities_page must succeed");
            assert_eq!(page.total_count, 12);
            assert_eq!(page.limit, 5);
            collected_ids.extend(page.items.iter().map(|entry| entry.id.clone()));
            page_count += 1;
            if !page.has_more {
                assert!(page.next_cursor.is_none());
                assert!(page.next_offset.is_none());
                break;
            }
            assert!(page.next_cursor.is_some());
            assert_eq!(page.next_offset, Some(page.offset + page.items.len()));
            cursor = page.next_cursor;
        }

        assert_eq!(page_count, 3);
        let expected_ids: Vec<String> = full_list.into_iter().map(|entry| entry.id).collect();
        assert_eq!(collected_ids, expected_ids);

        // Search query pagination reports filtered total_count accurately.
        let search_page_1 = core
            .list_entities_page(&EntityFilter {
                limit: Some(4),
                offset: Some(0),
                search_query: Some("alpha-signal".into()),
                ..EntityFilter::default()
            })
            .expect("search page 1 must succeed");
        assert_eq!(search_page_1.total_count, 6);
        assert_eq!(search_page_1.items.len(), 4);
        assert!(search_page_1.has_more);
        assert_eq!(search_page_1.next_offset, Some(4));

        let search_page_2 = core
            .list_entities_page(&EntityFilter {
                cursor: search_page_1.next_cursor,
                limit: Some(4),
                search_query: Some("alpha-signal".into()),
                ..EntityFilter::default()
            })
            .expect("search page 2 must succeed");
        assert_eq!(search_page_2.total_count, 6);
        assert_eq!(search_page_2.items.len(), 2);
        assert!(!search_page_2.has_more);

        // Offset past total_count returns empty page cleanly.
        let past_end = core
            .list_entities_page(&EntityFilter {
                limit: Some(5),
                offset: Some(99),
                ..EntityFilter::default()
            })
            .expect("out-of-range offset must succeed cleanly");
        assert_eq!(past_end.items, Vec::new());
        assert_eq!(past_end.total_count, 12);
        assert!(!past_end.has_more);

        // Malformed cursor must fail closed with InvalidIdentifier.
        let bad_cursor = core.list_entities_page(&EntityFilter {
            cursor: Some("invalid-cursor".into()),
            limit: Some(5),
            ..EntityFilter::default()
        });
        assert!(matches!(bad_cursor, Err(CoreError::InvalidIdentifier)));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn list_vault_files_page_supports_folder_scoping_non_recursive_and_cursor_pagination() {
        let temp_vault = common::unique_temp_vault("files-pagination");
        let mut core = common::core_with_app_plugins();
        core.open_vault(temp_vault.to_str().expect("utf8 path"), false)
            .expect("open_vault must succeed");

        create_document(&mut core, "Root A.nom", "root doc");
        create_document(&mut core, "docs/Doc 1.nom", "doc 1");
        create_document(&mut core, "docs/Doc 2.nom", "doc 2");
        create_document(&mut core, "docs/nested/Deep.nom", "deep doc");
        fs::write(temp_vault.join("docs/readme.txt"), "plain text").expect("write attachment");
        fs::write(temp_vault.join("root-note.txt"), "root text").expect("write root attachment");

        let all_files = core
            .list_vault_files()
            .expect("list_vault_files must succeed");
        assert_eq!(all_files.len(), 6);

        // Full recursive pagination matches list_vault_files ordering.
        let mut paged_paths = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let page = core
                .list_vault_files_page(&VaultFileFilter {
                    cursor: cursor.clone(),
                    folder_prefix: None,
                    limit: Some(2),
                    offset: None,
                    recursive: Some(true),
                })
                .expect("list_vault_files_page must succeed");
            assert_eq!(page.total_count, 6);
            paged_paths.extend(page.items.iter().map(|entry| entry.relative_path.clone()));
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
        }
        let expected_paths: Vec<String> = all_files.into_iter().map(|f| f.relative_path).collect();
        assert_eq!(paged_paths, expected_paths);

        // Non-recursive folder listing returns only direct children of `docs`.
        let docs_direct = core
            .list_vault_files_page(&VaultFileFilter {
                cursor: None,
                folder_prefix: Some("docs".into()),
                limit: Some(10),
                offset: Some(0),
                recursive: Some(false),
            })
            .expect("non-recursive folder page must succeed");
        let docs_direct_paths: Vec<&str> = docs_direct
            .items
            .iter()
            .map(|entry| entry.relative_path.as_str())
            .collect();
        assert_eq!(
            docs_direct_paths,
            vec!["docs/Doc 1.nom", "docs/Doc 2.nom", "docs/readme.txt"]
        );
        assert_eq!(docs_direct.total_count, 3);
        assert!(!docs_direct.has_more);

        // Non-recursive root listing returns only direct root children.
        let root_direct = core
            .list_vault_files_page(&VaultFileFilter {
                cursor: None,
                folder_prefix: Some(String::new()),
                limit: Some(10),
                offset: Some(0),
                recursive: Some(false),
            })
            .expect("non-recursive root page must succeed");
        let root_direct_paths: Vec<&str> = root_direct
            .items
            .iter()
            .map(|entry| entry.relative_path.as_str())
            .collect();
        assert_eq!(root_direct_paths, vec!["Root A.nom", "root-note.txt"]);

        // Malformed cursor fails closed.
        let invalid = core.list_vault_files_page(&VaultFileFilter {
            cursor: Some("bad".into()),
            ..VaultFileFilter::default()
        });
        assert!(matches!(invalid, Err(CoreError::InvalidIdentifier)));

        let _ = fs::remove_dir_all(&temp_vault);
    }
}
