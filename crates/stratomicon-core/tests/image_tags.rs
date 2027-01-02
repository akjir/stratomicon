// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end integration tests for vault image hierarchical XMP tags across `CoreApi`,
//! disposable `SQLite` v8 indexing/rebuilds, sidecar vs embedded storage modes, companion `.xmp`
//! lifecycle pairing, `core.excluded_paths`, external watcher reconciliation, and multi-device
//! three-way `.xmp` synchronization.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Arc;

    use stratomicon_core::{
        CoreApi, CoreError, CoreEvent, EventReplay, ExternalVaultChangeBatch, FileTagSource,
        MutationSource, RuntimeMode, SettingsBucket, SettingsScope, SettingsValue,
        SettingsWriteOptions, SimulatedRemote, SyncEngine, SystemClock, VaultFileTagFilter,
        MAX_BATCH_FILE_TAG_PATHS,
    };
    use stratomicon_library::{
        crc32_ieee, extract_embedded_xmp, extract_tags_from_xmp_bytes, render_canonical_xmp_packet,
        splice_embedded_xmp, ExtractedImageXmp, ISO_BMFF_XMP_UUID,
    };

    use crate::common::unique_temp_vault;

    fn minimal_jpeg_bytes() -> Vec<u8> {
        let mut bytes = vec![0xFF, 0xD8];
        bytes.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x07, b'J', b'F', b'I', b'F', 0x00]);
        bytes.extend_from_slice(&[
            0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x03, 0x00, 0x04, 0x01, 0x01, 0x11, 0x00,
        ]);
        bytes.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x04, 0x00, 0x00, 0xAB, 0xCD, 0xFF, 0xD9]);
        bytes
    }

    fn minimal_png_bytes() -> Vec<u8> {
        fn chunk(kind: [u8; 4], data: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&u32::try_from(data.len()).expect("len").to_be_bytes());
            out.extend_from_slice(&kind);
            out.extend_from_slice(data);
            let mut crc_in = Vec::with_capacity(4 + data.len());
            crc_in.extend_from_slice(&kind);
            crc_in.extend_from_slice(data);
            out.extend_from_slice(&crc32_ieee(&crc_in).to_be_bytes());
            out
        }
        let mut out = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        out.extend_from_slice(&chunk(*b"IHDR", &[0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]));
        out.extend_from_slice(&chunk(*b"IDAT", &[0x08, 0x1D, 0x01, 0x00]));
        out.extend_from_slice(&chunk(*b"IEND", &[]));
        out
    }

    fn open_test_core(label: &str) -> (PathBuf, CoreApi) {
        let vault_dir = unique_temp_vault(label);
        fs::create_dir_all(&vault_dir).expect("create temp vault");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");
        (vault_dir, core)
    }

    #[test]
    fn sidecar_mode_persists_xmp_rebuilds_sqlite_and_cleans_empty_sidecars() {
        let (vault_dir, mut core) = open_test_core("img-sidecar-rebuild");

        let jpeg = minimal_jpeg_bytes();
        let _ = core
            .create_binary_vault_file_bytes("assets/vacation.jpg", &jpeg)
            .expect("create image");

        let seq_before = core.current_event_seq();
        let updated = core
            .set_vault_file_tags(
                "assets/vacation.jpg",
                &[
                    "#Travel/Europe/Italy".to_owned(),
                    "People/Family".to_owned(),
                    "travel/europe/italy".to_owned(),
                ],
            )
            .expect("set image tags");
        assert_eq!(updated.source, FileTagSource::Sidecar);
        assert_eq!(
            updated.sidecar_path.as_deref(),
            Some("assets/vacation.jpg.xmp")
        );
        assert_eq!(
            updated.tags,
            vec!["People/Family".to_owned(), "Travel/Europe/Italy".to_owned(),]
        );
        // Original image bytes remain completely untouched in sidecar mode.
        assert_eq!(
            fs::read(vault_dir.join("assets/vacation.jpg")).expect("read jpg"),
            jpeg
        );
        // Sidecar file exists and parses cleanly as XMP with digiKam:TagsList + lr:hierarchicalSubject.
        let sidecar_bytes =
            fs::read(vault_dir.join("assets/vacation.jpg.xmp")).expect("read xmp sidecar");
        let sidecar_text = std::str::from_utf8(&sidecar_bytes).expect("utf8 xmp");
        assert!(sidecar_text.contains("<digiKam:TagsList>"));
        assert!(sidecar_text.contains("Travel/Europe/Italy"));
        assert!(sidecar_text.contains("Travel|Europe|Italy"));

        // Emitted VaultFileTagsUpdated event.
        let EventReplay::Events(replayed) = core.events_since(seq_before) else {
            assert_eq!(1, 0, "expected event replay");
            return;
        };
        assert!(replayed.iter().any(|env| matches!(
            &env.event,
            CoreEvent::VaultFileTagsUpdated { relative_path, tags, .. }
                if relative_path == "assets/vacation.jpg" && tags.len() == 2
        )));

        // Vault file listing flags paired .xmp as is_sidecar = true.
        let files = core.list_vault_files().expect("list vault files");
        let sidecar_entry = files
            .iter()
            .find(|f| f.relative_path == "assets/vacation.jpg.xmp")
            .expect("sidecar entry");
        assert!(sidecar_entry.is_sidecar);

        // Rolled-up ancestor tag counts include Travel, Travel/Europe, Travel/Europe/Italy.
        let listing = core
            .list_vault_file_tags(&VaultFileTagFilter {
                folder_prefix: Some("assets".to_owned()),
                include_untagged: false,
                tag_prefix: Some("travel/europe".to_owned()),
            })
            .expect("list tags");
        assert_eq!(listing.files.len(), 1);
        assert!(listing
            .tag_counts
            .iter()
            .any(|c| c.key == "travel" && c.count == 1));
        assert!(listing
            .tag_counts
            .iter()
            .any(|c| c.key == "travel/europe" && c.count == 1));

        // Delete disposable SQLite index, reopen vault, and verify 100% rebuild parity from disk.
        let _ = core.close_vault();
        let index_db = vault_dir.join(".stratomicon").join("index.sqlite3");
        if index_db.exists() {
            fs::remove_file(&index_db).expect("delete index.sqlite3");
        }
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("reopen vault");
        let after_rebuild = core
            .get_vault_file_tags("assets/vacation.jpg")
            .expect("get after rebuild");
        assert_eq!(after_rebuild.tags, updated.tags);
        assert_eq!(after_rebuild.source, FileTagSource::Sidecar);

        // Clearing all tags removes the empty tag-only sidecar file cleanly.
        let cleared = core
            .set_vault_file_tags("assets/vacation.jpg", &[])
            .expect("clear tags");
        assert_eq!(cleared.source, FileTagSource::None);
        assert_eq!(cleared.tags, Vec::<String>::new());
        assert!(!vault_dir.join("assets/vacation.jpg.xmp").exists());

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn embedded_mode_splices_jpeg_and_png_losslessly_and_falls_back_to_sidecar_for_bmp() {
        let (vault_dir, mut core) = open_test_core("img-embedded-mode");
        let core_scope = SettingsScope::global("core").expect("core scope");
        let _ = core
            .settings_set(
                &core_scope,
                "image_tag_storage",
                SettingsValue::String("embedded".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("set core.image_tag_storage=embedded");

        let _ = core
            .create_binary_vault_file_bytes("photos/peak.jpg", &minimal_jpeg_bytes())
            .expect("create jpg");
        let _ = core
            .create_binary_vault_file_bytes("photos/ui.png", &minimal_png_bytes())
            .expect("create png");
        let _ = core
            .create_binary_vault_file_bytes("photos/legacy.bmp", b"BM\x00\x00\x00\x00")
            .expect("create bmp");

        let jpg_detail = core
            .set_vault_file_tags("photos/peak.jpg", &["Nature/Mountains/Alps".to_owned()])
            .expect("embed jpg tags");
        assert_eq!(jpg_detail.source, FileTagSource::Embedded);
        assert!(jpg_detail.sidecar_path.is_none());
        assert!(!vault_dir.join("photos/peak.jpg.xmp").exists());

        let jpg_disk = fs::read(vault_dir.join("photos/peak.jpg")).expect("read jpg");
        let xml = match extract_embedded_xmp(&jpg_disk).expect("extract embedded jpg") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Nature/Mountains/Alps".to_owned()]
        );

        let png_detail = core
            .set_vault_file_tags("photos/ui.png", &["Design/Mockup".to_owned()])
            .expect("embed png tags");
        assert_eq!(png_detail.source, FileTagSource::Embedded);

        // BMP does not support embedded XMP -> falls back cleanly to .xmp sidecar.
        let bmp_detail = core
            .set_vault_file_tags("photos/legacy.bmp", &["Archive/Old".to_owned()])
            .expect("fallback bmp tags");
        assert_eq!(bmp_detail.source, FileTagSource::Sidecar);
        assert_eq!(
            bmp_detail.sidecar_path.as_deref(),
            Some("photos/legacy.bmp.xmp")
        );
        assert!(vault_dir.join("photos/legacy.bmp.xmp").exists());

        // Switching back to Sidecar mode and clearing tags on an embedded JPEG creates an empty-tag
        // override sidecar so the untouched embedded tag does not resurrect.
        let _ = core
            .settings_set(
                &core_scope,
                "image_tag_storage",
                SettingsValue::String("sidecar".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("switch back to sidecar");
        let cleared = core
            .set_vault_file_tags("photos/peak.jpg", &[])
            .expect("clear tags in sidecar mode");
        assert_eq!(cleared.tags, Vec::<String>::new());
        assert_eq!(cleared.source, FileTagSource::Sidecar);
        assert!(vault_dir.join("photos/peak.jpg.xmp").exists());

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn companion_sidecar_follows_move_copy_delete_folder_ops_and_external_reconcile() {
        let (vault_dir, mut core) = open_test_core("img-companion-lifecycle");

        // Import a pre-tagged embedded JPEG: tags are indexed immediately on create_binary_vault_file.
        let packet = render_canonical_xmp_packet(&["Imported/Camera".to_owned()])
            .expect("render")
            .expect("packet");
        let tagged_jpeg =
            splice_embedded_xmp(&minimal_jpeg_bytes(), Some(&packet)).expect("splice");
        let _ = core
            .create_binary_vault_file_bytes("inbox/shot.jpg", &tagged_jpeg)
            .expect("import tagged jpeg");
        let imported = core
            .get_vault_file_tags("inbox/shot.jpg")
            .expect("get imported");
        assert_eq!(imported.source, FileTagSource::Embedded);
        assert_eq!(imported.tags, vec!["Imported/Camera".to_owned()]);

        // Write sidecar tags, then move, copy, folder-rename, and delete.
        let _ = core
            .set_vault_file_tags("inbox/shot.jpg", &["Trips/2026/Japan".to_owned()])
            .expect("set sidecar");
        assert!(vault_dir.join("inbox/shot.jpg.xmp").exists());

        let _ = core
            .move_vault_file("inbox/shot.jpg", "gallery/kyoto.jpg", None)
            .expect("move image");
        assert!(!vault_dir.join("inbox/shot.jpg.xmp").exists());
        assert!(vault_dir.join("gallery/kyoto.jpg.xmp").exists());
        assert_eq!(
            core.get_vault_file_tags("gallery/kyoto.jpg")
                .expect("get moved")
                .tags,
            vec!["Trips/2026/Japan".to_owned()]
        );

        let _ = core
            .copy_vault_file("gallery/kyoto.jpg", "gallery/kyoto-copy.jpg")
            .expect("copy image");
        assert!(vault_dir.join("gallery/kyoto-copy.jpg.xmp").exists());
        assert_eq!(
            core.get_vault_file_tags("gallery/kyoto-copy.jpg")
                .expect("get copy")
                .tags,
            vec!["Trips/2026/Japan".to_owned()]
        );

        // Folder rename updates indexed image tag paths cleanly.
        let _ = core
            .rename_folder("gallery", "albums")
            .expect("rename folder");
        assert_eq!(
            core.get_vault_file_tags("albums/kyoto.jpg")
                .expect("get after folder rename")
                .tags,
            vec!["Trips/2026/Japan".to_owned()]
        );

        // External modification to .xmp sidecar reconciles SQLite and emits VaultFileTagsUpdated.
        let external_xmp = render_canonical_xmp_packet(&["External/Immich/Sync".to_owned()])
            .expect("render")
            .expect("packet");
        fs::write(vault_dir.join("albums/kyoto.jpg.xmp"), &external_xmp)
            .expect("write external xmp");
        let seq = core.current_event_seq();
        let _ = core
            .reconcile_external_changes(
                &ExternalVaultChangeBatch {
                    file_paths: vec!["albums/kyoto.jpg.xmp".to_owned()],
                    ..ExternalVaultChangeBatch::default()
                },
                MutationSource::FileWatcher,
            )
            .expect("reconcile external xmp");
        assert_eq!(
            core.get_vault_file_tags("albums/kyoto.jpg")
                .expect("get after external")
                .tags,
            vec!["External/Immich/Sync".to_owned()]
        );
        let EventReplay::Events(events) = core.events_since(seq) else {
            assert_eq!(1, 0, "expected events");
            return;
        };
        assert!(events.iter().any(|env| matches!(
        &env.event,
        CoreEvent::VaultFileTagsUpdated { relative_path, tags, .. }
            if relative_path == "albums/kyoto.jpg" && tags == &vec!["External/Immich/Sync".to_owned()]
    )));

        // Deleting image deletes its companion sidecar too.
        let _ = core
            .delete_vault_file("albums/kyoto.jpg", None)
            .expect("delete image");
        assert!(!vault_dir.join("albums/kyoto.jpg.xmp").exists());

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn enforces_excluded_paths_non_oracle_batch_bounds_and_sync_three_way_xmp_merge() {
        let (vault_dir, mut core) = open_test_core("img-exclusions-batch");
        let _ = core
            .create_binary_vault_file_bytes("private/secret.jpg", &minimal_jpeg_bytes())
            .expect("create private image");
        let _ = core
            .create_binary_vault_file_bytes("public/one.jpg", &minimal_jpeg_bytes())
            .expect("create public one");
        let _ = core
            .create_binary_vault_file_bytes("public/two.jpg", &minimal_jpeg_bytes())
            .expect("create public two");

        let core_scope = SettingsScope::global("core").expect("core scope");
        let _ = core
            .settings_set(
                &core_scope,
                "excluded_paths",
                SettingsValue::StringList(vec!["private/**".to_owned()]),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("set excluded_paths");

        assert!(matches!(
            core.get_vault_file_tags("private/secret.jpg"),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.set_vault_file_tags("private/secret.jpg", &["Leak".to_owned()]),
            Err(CoreError::PathExcluded)
        ));

        // Batch update handles partial failure cleanly and enforces MAX_BATCH_FILE_TAG_PATHS.
        let batch = core
            .batch_update_vault_file_tags(
                &[
                    "public/one.jpg".to_owned(),
                    "public/two.jpg".to_owned(),
                    "private/secret.jpg".to_owned(),
                ],
                &["Work/Deck".to_owned()],
                &[],
            )
            .expect("batch add");
        assert_eq!(batch.updated.len(), 2);
        assert_eq!(batch.failed.len(), 1);
        assert_eq!(batch.failed[0].relative_path, "private/secret.jpg");

        let oversized: Vec<String> = (0..=MAX_BATCH_FILE_TAG_PATHS)
            .map(|i| format!("public/img-{i}.jpg"))
            .collect();
        assert!(matches!(
            core.batch_update_vault_file_tags(&oversized, &["A".to_owned()], &[]),
            Err(CoreError::InvalidQuery { .. })
        ));

        // Verify SyncEngine uses XmpTagMergeHandler by default for .xmp concurrent tag edits.
        let remote = SimulatedRemote::new(Arc::new(SystemClock));
        let engine = SyncEngine::new();
        let (vault_a, mut core_a) = open_test_core("img-sync-xmp-a");
        let (vault_b, mut core_b) = open_test_core("img-sync-xmp-b");

        let _ = core_a
            .create_binary_vault_file_bytes("pic.jpg", &minimal_jpeg_bytes())
            .expect("a create pic");
        let _ = core_a
            .set_vault_file_tags("pic.jpg", &["Shared/Base".to_owned()])
            .expect("a tag base");

        let _ = engine.sync_once(&mut core_a, &remote).expect("a push");
        let _ = engine.sync_once(&mut core_b, &remote).expect("b pull");

        // Both devices concurrently edit tags offline without touching pic.jpg bytes!
        let _ = core_a
            .set_vault_file_tags(
                "pic.jpg",
                &["Shared/Base".to_owned(), "DeviceA/Tag".to_owned()],
            )
            .expect("a tag offline");
        let _ = core_b
            .set_vault_file_tags(
                "pic.jpg",
                &["Shared/Base".to_owned(), "DeviceB/Tag".to_owned()],
            )
            .expect("b tag offline");

        let _ = engine.sync_once(&mut core_a, &remote).expect("a sync 2");
        let summary_b = engine.sync_once(&mut core_b, &remote).expect("b sync 2");
        assert!(!summary_b.has_unresolved_conflicts());
        let _ = engine.sync_once(&mut core_a, &remote).expect("a sync 3");

        let expected = vec![
            "DeviceA/Tag".to_owned(),
            "DeviceB/Tag".to_owned(),
            "Shared/Base".to_owned(),
        ];
        assert_eq!(
            core_a.get_vault_file_tags("pic.jpg").expect("a final").tags,
            expected
        );
        assert_eq!(
            core_b.get_vault_file_tags("pic.jpg").expect("b final").tags,
            expected
        );

        let _ = fs::remove_dir_all(&vault_dir);
        let _ = fs::remove_dir_all(&vault_a);
        let _ = fs::remove_dir_all(&vault_b);
    }

    fn make_mp4_box(box_type: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = u32::try_from(8 + payload.len()).expect("mp4 box size");
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(&box_type);
        out.extend_from_slice(payload);
        out
    }

    fn minimal_mp4_with_embedded_xmp(tags: &[&str], dummy_mdat_len: usize) -> Vec<u8> {
        let mut mp4 = Vec::new();
        mp4.extend_from_slice(&make_mp4_box(*b"ftyp", b"isom\x00\x00\x02\x00isommp41"));
        mp4.extend_from_slice(&make_mp4_box(*b"mdat", &vec![0x55_u8; dummy_mdat_len]));
        if !tags.is_empty() {
            let owned: Vec<String> = tags.iter().map(|t| (*t).to_owned()).collect();
            let packet = render_canonical_xmp_packet(&owned)
                .expect("render video xmp")
                .expect("xmp packet");
            let mut uuid_payload = Vec::with_capacity(16 + packet.len());
            uuid_payload.extend_from_slice(&ISO_BMFF_XMP_UUID);
            uuid_payload.extend_from_slice(&packet);
            mp4.extend_from_slice(&make_mp4_box(*b"uuid", &uuid_payload));
        }
        mp4
    }

    #[test]
    fn video_xmp_sidecar_isobmff_streaming_embedded_fallback_lifecycle_and_sync_merge() {
        let (vault_dir, mut core) = open_test_core("video-xmp-full");

        // 1. Streaming ISO BMFF reader skips mdat (>64 KiB) to extract embedded MP4 XMP tags.
        let mp4_bytes = minimal_mp4_with_embedded_xmp(&["Clips/Drone/Alps"], 128 * 1024);
        let _ = core
            .create_binary_vault_file_bytes("videos/alps.mp4", &mp4_bytes)
            .expect("create mp4");
        let embedded = core
            .get_vault_file_tags("videos/alps.mp4")
            .expect("read embedded mp4 tags");
        assert_eq!(embedded.source, FileTagSource::Embedded);
        assert_eq!(embedded.sidecar_path, None);
        assert_eq!(embedded.tags, vec!["Clips/Drone/Alps".to_owned()]);

        // 2. Clearing tags in sidecar mode writes an empty-tag override sidecar without mutating MP4.
        let cleared = core
            .set_vault_file_tags("videos/alps.mp4", &[])
            .expect("clear embedded video tags");
        assert_eq!(cleared.source, FileTagSource::Sidecar);
        assert_eq!(cleared.sidecar_path.as_deref(), Some("videos/alps.mp4.xmp"));
        assert_eq!(cleared.tags, Vec::<String>::new());
        assert_eq!(
            fs::read(vault_dir.join("videos/alps.mp4")).expect("read untouched mp4"),
            mp4_bytes
        );

        // 3. Even when core.image_tag_storage = "embedded", video writes fall back cleanly to sidecar.
        let core_scope = SettingsScope::global("core").expect("core scope");
        let _ = core
            .settings_set(
                &core_scope,
                "image_tag_storage",
                SettingsValue::String("embedded".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("set embedded mode");
        let updated = core
            .set_vault_file_tags(
                "videos/alps.mp4",
                &["Clips/Drone/Alps".to_owned(), "Trips/2026".to_owned()],
            )
            .expect("write video tags in embedded mode");
        assert_eq!(updated.source, FileTagSource::Sidecar);
        assert_eq!(updated.sidecar_path.as_deref(), Some("videos/alps.mp4.xmp"));
        assert_eq!(
            fs::read(vault_dir.join("videos/alps.mp4")).expect("mp4 still untouched"),
            mp4_bytes
        );

        // Regression: SVGs with >64-byte XML prologs/comments still embed XMP cleanly in embedded mode.
        let prolog_svg = concat!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<!-- Long header comment padding exceeding sixty-four leading bytes before svg tag -->\n",
            "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n"
        );
        let _ = core
            .create_binary_vault_file_bytes("diagrams/prolog.svg", prolog_svg.as_bytes())
            .expect("create svg with long prolog");
        let svg_tags = core
            .set_vault_file_tags("diagrams/prolog.svg", &["Diagrams/Prolog".to_owned()])
            .expect("embed svg tags");
        assert_eq!(svg_tags.source, FileTagSource::Embedded);
        assert!(svg_tags.sidecar_path.is_none());

        // 4. Vault file listing flags videos/alps.mp4.xmp as is_sidecar = true.
        let files = core.list_vault_files().expect("list vault files");
        let sidecar_entry = files
            .iter()
            .find(|entry| entry.relative_path == "videos/alps.mp4.xmp")
            .expect("video sidecar must be listed");
        assert!(sidecar_entry.is_sidecar);

        // 5. Moving, copying, and deleting a tagged video carries its companion .xmp sidecar.
        let _ = core
            .move_vault_file("videos/alps.mp4", "archive/alps-final.mp4", None)
            .expect("move video");
        assert!(!vault_dir.join("videos/alps.mp4.xmp").exists());
        assert!(vault_dir.join("archive/alps-final.mp4.xmp").exists());
        assert_eq!(
            core.get_vault_file_tags("archive/alps-final.mp4")
                .expect("moved video tags")
                .tags,
            vec!["Clips/Drone/Alps".to_owned(), "Trips/2026".to_owned()]
        );

        let _ = core
            .copy_vault_file("archive/alps-final.mp4", "archive/alps-copy.mp4")
            .expect("copy video");
        assert!(vault_dir.join("archive/alps-copy.mp4.xmp").exists());
        assert_eq!(
            core.get_vault_file_tags("archive/alps-copy.mp4")
                .expect("copied video tags")
                .tags,
            vec!["Clips/Drone/Alps".to_owned(), "Trips/2026".to_owned()]
        );

        // 6. SQLite rebuild reproduces video tags identically from disk.
        let _ = core.close_vault();
        let _ = fs::remove_file(vault_dir.join(".stratomicon").join("index.sqlite3"));
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("reopen vault for rebuild");
        let rebuilt = core
            .list_vault_file_tags(&VaultFileTagFilter {
                folder_prefix: Some("archive".to_owned()),
                include_untagged: false,
                tag_prefix: Some("clips/drone".to_owned()),
            })
            .expect("list rebuilt video tags");
        assert_eq!(rebuilt.files.len(), 2);

        let _ = core
            .delete_vault_file("archive/alps-copy.mp4", None)
            .expect("delete copied video");
        assert!(!vault_dir.join("archive/alps-copy.mp4.xmp").exists());

        // 7. Three-way SyncEngine merges concurrent video .xmp sidecar edits commutatively.
        let remote = SimulatedRemote::new(Arc::new(SystemClock));
        let engine = SyncEngine::new();
        let (vault_a, mut core_a) = open_test_core("video-sync-xmp-a");
        let (vault_b, mut core_b) = open_test_core("video-sync-xmp-b");
        let webm_bytes = b"\x1A\x45\xDF\xA3\x01\x00\x00\x00";
        let _ = core_a
            .create_binary_vault_file_bytes("clip.webm", webm_bytes)
            .expect("a create webm");
        let _ = core_a
            .set_vault_file_tags("clip.webm", &["Video/Base".to_owned()])
            .expect("a base tag");
        let _ = engine.sync_once(&mut core_a, &remote).expect("a push");
        let _ = engine.sync_once(&mut core_b, &remote).expect("b pull");

        let _ = core_a
            .set_vault_file_tags("clip.webm", &["Video/Base".to_owned(), "Edit/A".to_owned()])
            .expect("a tag");
        let _ = core_b
            .set_vault_file_tags("clip.webm", &["Video/Base".to_owned(), "Edit/B".to_owned()])
            .expect("b tag");
        let _ = engine.sync_once(&mut core_a, &remote).expect("a sync 2");
        let summary_b = engine.sync_once(&mut core_b, &remote).expect("b sync 2");
        assert!(!summary_b.has_unresolved_conflicts());
        let _ = engine.sync_once(&mut core_a, &remote).expect("a sync 3");

        let expected = vec![
            "Edit/A".to_owned(),
            "Edit/B".to_owned(),
            "Video/Base".to_owned(),
        ];
        assert_eq!(
            core_a
                .get_vault_file_tags("clip.webm")
                .expect("a final")
                .tags,
            expected
        );
        assert_eq!(
            core_b
                .get_vault_file_tags("clip.webm")
                .expect("b final")
                .tags,
            expected
        );

        let _ = fs::remove_dir_all(&vault_dir);
        let _ = fs::remove_dir_all(&vault_a);
        let _ = fs::remove_dir_all(&vault_b);
    }

    #[test]
    fn moving_xmp_sidecar_to_media_extension_refreshes_paired_image_indexed_tags() {
        let (vault_dir, mut core) = open_test_core("xmp-move-to-media");
        let jpeg = minimal_jpeg_bytes();
        let _ = core
            .create_binary_vault_file_bytes("photo.jpg", &jpeg)
            .expect("create photo.jpg");
        let tagged = core
            .set_vault_file_tags("photo.jpg", &["Nature/Forest".to_owned()])
            .expect("set sidecar tag");
        assert_eq!(tagged.source, FileTagSource::Sidecar);
        assert_eq!(tagged.sidecar_path.as_deref(), Some("photo.jpg.xmp"));

        let before = core
            .list_vault_file_tags(&VaultFileTagFilter {
                folder_prefix: None,
                include_untagged: false,
                tag_prefix: Some("nature/forest".to_owned()),
            })
            .expect("list tags before sidecar move");
        assert_eq!(before.files.len(), 1);
        assert_eq!(before.files[0].relative_path, "photo.jpg");

        let moved = core
            .move_vault_file("photo.jpg.xmp", "other.png", None)
            .expect("move photo.jpg.xmp to other.png");
        assert_eq!(moved.old_relative_path, "photo.jpg.xmp");
        assert_eq!(moved.new_relative_path, "other.png");

        let photo_after = core
            .get_vault_file_tags("photo.jpg")
            .expect("get photo.jpg tags after sidecar move");
        assert_eq!(photo_after.tags, Vec::<String>::new());
        assert_eq!(photo_after.source, FileTagSource::None);
        assert_eq!(photo_after.sidecar_path, None);

        let after_listing = core
            .list_vault_file_tags(&VaultFileTagFilter {
                folder_prefix: None,
                include_untagged: false,
                tag_prefix: Some("nature/forest".to_owned()),
            })
            .expect("list tags after sidecar move");
        assert_eq!(after_listing.files.len(), 0);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn audio_files_persist_tags_via_sidecar_even_in_embedded_mode_and_survive_rebuild() {
        let (vault_dir, mut core) = open_test_core("audio-xmp-sidecar");
        let audio_bytes = b"ID3\x04\x00\x00\x00\x00\x00\x00audio-payload".to_vec();
        let _ = core
            .create_binary_vault_file_bytes("audio/voice-note.mp3", &audio_bytes)
            .expect("create audio/voice-note.mp3");

        let core_scope = SettingsScope::global("core").expect("core scope");
        let _ = core
            .settings_set(
                &core_scope,
                "image_tag_storage",
                SettingsValue::String("embedded".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("set core.image_tag_storage=embedded");

        let saved = core
            .set_vault_file_tags(
                "audio/voice-note.mp3",
                &["Audio/Podcast".to_owned(), "Meetings/Q4".to_owned()],
            )
            .expect("audio file must persist XMP sidecar tags");
        assert_eq!(saved.source, FileTagSource::Sidecar);
        assert_eq!(
            saved.sidecar_path.as_deref(),
            Some("audio/voice-note.mp3.xmp")
        );
        assert_eq!(
            saved.tags,
            vec!["Audio/Podcast".to_owned(), "Meetings/Q4".to_owned()]
        );
        assert_eq!(
            fs::read(vault_dir.join("audio/voice-note.mp3")).expect("read audio bytes"),
            audio_bytes,
            "audio binary must remain untouched when persisting sidecar XMP tags"
        );

        let _ = core.rebuild_index().expect("rebuild index");
        let reloaded = core
            .get_vault_file_tags("audio/voice-note.mp3")
            .expect("reload audio tags after index rebuild");
        assert_eq!(reloaded.source, FileTagSource::Sidecar);
        assert_eq!(
            reloaded.tags,
            vec!["Audio/Podcast".to_owned(), "Meetings/Q4".to_owned()]
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn universal_xmp_sidecars_are_marked_and_follow_arbitrary_files_videos_and_nom_entities() {
        let (vault_dir, mut core) = open_test_core("universal-xmp-companions");
        let xmp_bytes = render_canonical_xmp_packet(&["Archive/Important".to_owned()])
            .expect("render xmp")
            .expect("xmp packet");

        // Create arbitrary files (PDF, RAW, video with fallback .xmp, .nom entity, standalone .xmp, ambiguous pair).
        let _ = core
            .create_binary_vault_file_bytes("docs/report.pdf", b"%PDF-1.7\n")
            .expect("create pdf");
        let pdf_sidecar_entry = core
            .create_binary_vault_file_bytes("docs/report.pdf.xmp", &xmp_bytes)
            .expect("create pdf xmp");
        assert!(
            pdf_sidecar_entry.is_sidecar,
            "single-file creation of a paired .xmp sidecar must flag is_sidecar"
        );

        let _ = core
            .create_binary_vault_file_bytes("raw/IMG_0001.CR2", b"II*\x00RAW")
            .expect("create raw");
        let _ = core
            .create_binary_vault_file_bytes("raw/IMG_0001.xmp", &xmp_bytes)
            .expect("create raw fallback xmp");

        let _ = core
            .create_binary_vault_file_bytes("clips/lecture.mkv", b"\x1A\x45\xDF\xA3mkv")
            .expect("create mkv");
        let _ = core
            .create_binary_vault_file_bytes("clips/lecture.xmp", &xmp_bytes)
            .expect("create mkv fallback xmp");

        let _ = core
            .create_binary_vault_file_bytes("docs/standalone.xmp", &xmp_bytes)
            .expect("create standalone xmp");

        let _ = core
            .create_binary_vault_file_bytes("mixed/shared.pdf", b"%PDF-1.7\n")
            .expect("create shared pdf");
        let _ = core
            .create_binary_vault_file_bytes("mixed/shared.txt", b"text")
            .expect("create shared txt");
        let _ = core
            .create_binary_vault_file_bytes("mixed/shared.xmp", &xmp_bytes)
            .expect("create ambiguous fallback xmp");

        let created_entity = core
            .create_entity(&stratomicon_core::CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: vec![],
                directive: "document".to_owned(),
                fields: vec![],
                relative_path: Some("notes/Project.nom".to_owned()),
                title: "Project".to_owned(),
            })
            .expect("create nom entity");
        let _ = core
            .create_binary_vault_file_bytes("notes/Project.nom.xmp", &xmp_bytes)
            .expect("create nom sidecar xmp");

        // 1. list_vault_files marks all paired sidecars (PDF, RAW, MKV fallback, .nom) while leaving
        //    standalone and ambiguous fallback .xmp files unmarked.
        let listed = core.list_vault_files().expect("list vault files");
        let is_sidecar_for = |path: &str| -> bool {
            listed
                .iter()
                .find(|entry| entry.relative_path == path)
                .expect("listed path must exist")
                .is_sidecar
        };
        assert!(is_sidecar_for("docs/report.pdf.xmp"));
        assert!(is_sidecar_for("raw/IMG_0001.xmp"));
        assert!(is_sidecar_for("clips/lecture.xmp"));
        assert!(is_sidecar_for("notes/Project.nom.xmp"));
        assert!(!is_sidecar_for("docs/standalone.xmp"));
        assert!(!is_sidecar_for("mixed/shared.xmp"));

        // 2. Moving an arbitrary PDF transparently moves its .xmp sidecar and emits VaultFileMoved for both.
        let seq_before_pdf_move = core.current_event_seq();
        let _ = core
            .move_vault_file("docs/report.pdf", "archive/final-report.pdf", None)
            .expect("move pdf");
        assert!(!vault_dir.join("docs/report.pdf.xmp").exists());
        assert!(vault_dir.join("archive/final-report.pdf.xmp").is_file());
        let EventReplay::Events(pdf_events) = core.events_since(seq_before_pdf_move) else {
            assert_eq!(1, 0, "expected pdf move events");
            return;
        };
        assert!(pdf_events.iter().any(|env| matches!(
            &env.event,
            CoreEvent::VaultFileMoved { old_relative_path, new_relative_path }
                if old_relative_path == "docs/report.pdf.xmp"
                    && new_relative_path == "archive/final-report.pdf.xmp"
        )));

        // 3. Moving video with fallback <stem>.xmp into a folder with a competing stem upgrades to <file>.xmp
        //    and preserves indexed tags.
        let _ = core
            .create_binary_vault_file_bytes("archive/lecture.pdf", b"%PDF-1.7\n")
            .expect("create competing stem in archive");
        let _ = core
            .move_vault_file("clips/lecture.mkv", "archive/lecture.mkv", None)
            .expect("move mkv");
        assert!(!vault_dir.join("clips/lecture.xmp").exists());
        assert!(vault_dir.join("archive/lecture.mkv.xmp").is_file());
        assert_eq!(
            core.get_vault_file_tags("archive/lecture.mkv")
                .expect("moved mkv tags")
                .tags,
            vec!["Archive/Important".to_owned()]
        );

        // 4. Copying and deleting arbitrary PDF transparently copies and deletes its .xmp sidecar.
        let seq_before_copy = core.current_event_seq();
        let _ = core
            .copy_vault_file("archive/final-report.pdf", "archive/final-report-copy.pdf")
            .expect("copy pdf");
        assert!(vault_dir
            .join("archive/final-report-copy.pdf.xmp")
            .is_file());
        let EventReplay::Events(copy_events) = core.events_since(seq_before_copy) else {
            assert_eq!(1, 0, "expected copy events");
            return;
        };
        assert!(copy_events.iter().any(|env| matches!(
            &env.event,
            CoreEvent::VaultFileChanged { relative_path, change_kind, .. }
                if relative_path == "archive/final-report-copy.pdf.xmp"
                    && *change_kind == stratomicon_core::VaultFileChangeKind::Created
        )));

        let seq_before_delete = core.current_event_seq();
        let _ = core
            .delete_vault_file("archive/final-report-copy.pdf", None)
            .expect("delete copied pdf");
        assert!(!vault_dir.join("archive/final-report-copy.pdf.xmp").exists());
        let EventReplay::Events(delete_events) = core.events_since(seq_before_delete) else {
            assert_eq!(1, 0, "expected delete events");
            return;
        };
        assert!(delete_events.iter().any(|env| matches!(
            &env.event,
            CoreEvent::VaultFileChanged { relative_path, change_kind, .. }
                if relative_path == "archive/final-report-copy.pdf.xmp"
                    && *change_kind == stratomicon_core::VaultFileChangeKind::Deleted
        )));

        // 5. Moving and deleting a .nom entity transparently moves and deletes its companion .xmp sidecar.
        let entity_id = created_entity.file.entity.id.clone();
        let _ = core
            .move_entity(&entity_id, "archive/ProjectRenamed.nom", None)
            .expect("move nom entity");
        assert!(!vault_dir.join("notes/Project.nom.xmp").exists());
        assert!(vault_dir.join("archive/ProjectRenamed.nom.xmp").is_file());

        let _ = core
            .delete_entity(&entity_id, None)
            .expect("delete nom entity");
        assert!(!vault_dir.join("archive/ProjectRenamed.nom.xmp").exists());

        // 6. Ambiguous fallback shared.xmp must NOT move when moving mixed/shared.pdf.
        let _ = core
            .move_vault_file("mixed/shared.pdf", "archive/shared.pdf", None)
            .expect("move shared pdf");
        assert!(
            vault_dir.join("mixed/shared.xmp").is_file(),
            "ambiguous fallback sidecar must stay untouched"
        );
        assert!(!vault_dir.join("archive/shared.xmp").exists());
        assert!(!vault_dir.join("archive/shared.pdf.xmp").exists());

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
