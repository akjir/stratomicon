// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Atomic persistence of canonical hierarchical image tags into `.xmp` sidecars (default Immich
//! model) or lossless embedded XMP containers with strict companion-sidecar consistency.

use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use stratomicon_library::{
    detect_image_xmp_container, extract_embedded_xmp, extract_tags_from_xmp_bytes,
    is_taggable_audio_path, is_taggable_media_path, is_taggable_video_path, normalize_tag_list,
    preferred_xmp_sidecar_path, splice_embedded_xmp, update_xmp_packet_tags, ExtractedImageXmp,
    ImageXmpContainer, ImageXmpError, MAX_EMBEDDED_IMAGE_BYTES, MAX_XMP_PACKET_BYTES,
};

use crate::error::CoreError;
use crate::fs_util::{
    is_symlink_or_reparse_point, open_regular_file_nofollow, read_regular_file_bounded_bytes,
    remove_file_if_exists, verify_expected_file_revision, write_bytes_atomically,
    write_bytes_atomically_checked, FileStatSignature,
};
use crate::revision::Revision;
use crate::runtime::RelativeVaultPath;
use crate::storage::files::FileStore;

use super::containers::{extract_embedded_image_tags_streaming, inflate_zlib_bounded};
use super::sidecar_ops::resolve_existing_sidecar_for_image;
use super::types::{FileTagSource, ImageTagStorageMode, PreparedVaultFileTags};

/// Minimal empty-tag XMP override written in `Sidecar` mode only when clearing tags on an image
/// that still carries embedded XMP tags in its untouched binary.
const EMPTY_TAG_OVERRIDE_XMP: &[u8] = b"<?xpacket begin=\"\xEF\xBB\xBF\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n  <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n    <rdf:Description rdf:about=\"\" xmlns:digiKam=\"http://www.digikam.org/ns/1.0/\">\n      <digiKam:TagsList>\n        <rdf:Seq/>\n      </digiKam:TagsList>\n    </rdf:Description>\n  </rdf:RDF>\n</x:xmpmeta>\n<?xpacket end=\"w\"?>\n";

/// Internal outcome distinguishing unsupported embedded containers (automatic sidecar fallback) from
/// fatal validation or I/O errors.
enum EmbeddedPersistError {
    FallbackToSidecar,
    Fatal(CoreError),
}

/// Pre-validated companion `.xmp` sidecar action computed before mutating the embedded image binary.
enum PlannedSidecarSync {
    Remove {
        sidecar_abs: PathBuf,
    },
    Rewrite {
        bytes: Vec<u8>,
        sidecar_abs: PathBuf,
        sidecar_rel: String,
    },
}

/// Validates and persists canonical hierarchical tags for `image_rel` according to `storage_mode`,
/// returning the freshly observed [`PreparedVaultFileTags`] snapshot for immediate `SQLite` upsert.
///
/// # Errors
///
/// Returns [`CoreError`] when the path is invalid/excluded/non-image/missing, any tag fails
/// canonical validation, a pre-existing sidecar is corrupt or oversized during embedded write,
/// or atomic filesystem persistence fails.
pub(crate) fn persist_vault_image_tags(
    files: &FileStore,
    image_rel: &str,
    raw_tags: &[String],
    storage_mode: ImageTagStorageMode,
) -> Result<PreparedVaultFileTags, CoreError> {
    let validated = RelativeVaultPath::parse(image_rel)?;
    files.ensure_file_not_excluded(validated.as_str())?;
    if !is_taggable_media_path(validated.as_str()) {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let canonical_tags = normalize_tag_list(raw_tags).map_err(|error| CoreError::InvalidQuery {
        detail: error.to_string(),
    })?;
    let image_abs = files.resolve_contained_file(&validated)?;
    let canonical_image_rel = files
        .canonical_relative_path(&image_abs)
        .unwrap_or_else(|| validated.as_str().to_owned());

    if storage_mode == ImageTagStorageMode::Embedded {
        match persist_embedded_xmp(files, &image_abs, &canonical_image_rel, &canonical_tags) {
            Ok(prepared) => return Ok(prepared),
            Err(EmbeddedPersistError::FallbackToSidecar) => {}
            Err(EmbeddedPersistError::Fatal(error)) => return Err(error),
        }
    }

    persist_sidecar_xmp(files, &image_abs, &canonical_image_rel, &canonical_tags)
}

/// Attempts lossless embedded XMP persistence inside `image_abs`, strictly validating and removing
/// or syncing any existing companion `.xmp` sidecar so it never shadows updated embedded tags.
fn persist_embedded_xmp(
    files: &FileStore,
    image_abs: &Path,
    image_rel: &str,
    canonical_tags: &[String],
) -> Result<PreparedVaultFileTags, EmbeddedPersistError> {
    if is_taggable_video_path(image_rel) || is_taggable_audio_path(image_rel) {
        return Err(EmbeddedPersistError::FallbackToSidecar);
    }
    let is_svg_path = image_rel
        .rsplit('.')
        .next()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"));
    if !is_svg_path {
        if let Ok((mut file, _)) = open_regular_file_nofollow(image_abs) {
            let mut sniff = Vec::with_capacity(64);
            if (&mut file).take(64).read_to_end(&mut sniff).is_ok()
                && matches!(
                    detect_image_xmp_container(&sniff),
                    ImageXmpContainer::Gif
                        | ImageXmpContainer::IsoBmff
                        | ImageXmpContainer::Unsupported
                )
            {
                return Err(EmbeddedPersistError::FallbackToSidecar);
            }
        }
    }

    files
        .ensure_within_vault_root_and_not_excluded(image_abs, false)
        .map_err(EmbeddedPersistError::Fatal)?;

    let image_bytes = read_regular_file_bounded_bytes(
        image_abs,
        MAX_EMBEDDED_IMAGE_BYTES,
        |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
    )
    .map_err(EmbeddedPersistError::Fatal)?;
    let expected_image_revision = Revision::from_bytes(&image_bytes);

    let existing_embedded_xml = match extract_embedded_xmp(&image_bytes) {
        Ok(ExtractedImageXmp::RawXml(xml)) => Some(xml),
        Ok(ExtractedImageXmp::CompressedPngZlib(zlib)) => inflate_zlib_bounded(&zlib),
        Ok(ExtractedImageXmp::None) => None,
        Err(ImageXmpError::UnsupportedContainer | ImageXmpError::XmpPacketTooLargeForContainer) => {
            return Err(EmbeddedPersistError::FallbackToSidecar);
        }
        Err(error) => {
            return Err(EmbeddedPersistError::Fatal(CoreError::InvalidQuery {
                detail: error.to_string(),
            }));
        }
    };

    let updated_xmp = update_xmp_packet_tags(existing_embedded_xml.as_deref(), canonical_tags)
        .map_err(|error| {
            EmbeddedPersistError::Fatal(CoreError::InvalidQuery {
                detail: error.to_string(),
            })
        })?;

    let patched_bytes = match splice_embedded_xmp(&image_bytes, updated_xmp.as_deref()) {
        Ok(bytes) => bytes,
        Err(ImageXmpError::UnsupportedContainer | ImageXmpError::XmpPacketTooLargeForContainer) => {
            return Err(EmbeddedPersistError::FallbackToSidecar);
        }
        Err(error) => {
            return Err(EmbeddedPersistError::Fatal(CoreError::InvalidQuery {
                detail: error.to_string(),
            }));
        }
    };

    // Validate any existing sidecar before mutating the image binary so corrupt or oversized
    // sidecars fail closed instead of leaving a shadow sidecar behind.
    let planned_sidecar = plan_existing_sidecar_sync(files, image_rel, canonical_tags)?;

    write_bytes_atomically_checked(
        image_abs,
        ".stratomicon-img-xmp-",
        ".tmp",
        &patched_bytes,
        false,
        CoreError::InvalidRelativeVaultPath,
        |path| {
            verify_expected_file_revision(
                path,
                image_rel,
                &expected_image_revision,
                MAX_EMBEDDED_IMAGE_BYTES,
                |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
            )
        },
    )
    .map_err(EmbeddedPersistError::Fatal)?;

    let active_sidecar = match planned_sidecar {
        None => None,
        Some(PlannedSidecarSync::Remove { sidecar_abs }) => {
            files
                .ensure_within_vault_root_and_not_excluded(&sidecar_abs, false)
                .map_err(EmbeddedPersistError::Fatal)?;
            verify_non_symlink_regular_or_missing(&sidecar_abs)
                .map_err(EmbeddedPersistError::Fatal)?;
            remove_file_if_exists(&sidecar_abs).map_err(EmbeddedPersistError::Fatal)?;
            None
        }
        Some(PlannedSidecarSync::Rewrite {
            bytes,
            sidecar_abs,
            sidecar_rel,
        }) => {
            files
                .ensure_within_vault_root_and_not_excluded(&sidecar_abs, false)
                .map_err(EmbeddedPersistError::Fatal)?;
            verify_non_symlink_regular_or_missing(&sidecar_abs)
                .map_err(EmbeddedPersistError::Fatal)?;
            write_bytes_atomically(
                &sidecar_abs,
                ".stratomicon-xmp-",
                ".tmp",
                &bytes,
                false,
                CoreError::InvalidRelativeVaultPath,
            )
            .map_err(EmbeddedPersistError::Fatal)?;
            let meta = fs::symlink_metadata(&sidecar_abs)
                .map_err(|error| EmbeddedPersistError::Fatal(CoreError::Io(error)))?;
            Some((sidecar_rel, FileStatSignature::from_metadata(&meta)))
        }
    };

    let image_meta = fs::symlink_metadata(image_abs)
        .map_err(|error| EmbeddedPersistError::Fatal(CoreError::Io(error)))?;
    let file_stat = FileStatSignature::from_metadata(&image_meta);
    let (source, sidecar_path, sidecar_stat) = match active_sidecar {
        Some((rel, stat)) => (FileTagSource::Sidecar, Some(rel), Some(stat)),
        None => (
            if canonical_tags.is_empty() {
                FileTagSource::None
            } else {
                FileTagSource::Embedded
            },
            None,
            None,
        ),
    };

    Ok(PreparedVaultFileTags {
        file_stat,
        relative_path: image_rel.to_owned(),
        relative_path_lower: image_rel.to_lowercase(),
        sidecar_path,
        sidecar_stat,
        source,
        tags: canonical_tags.to_vec(),
    })
}

/// Persists canonical hierarchical tags into the image's companion `.xmp` sidecar without mutating
/// the original image binary.
fn persist_sidecar_xmp(
    files: &FileStore,
    image_abs: &Path,
    image_rel: &str,
    canonical_tags: &[String],
) -> Result<PreparedVaultFileTags, CoreError> {
    let existing_sidecar = resolve_existing_sidecar_for_image(files, image_rel);
    let (target_sidecar_rel, existing_bytes) = match existing_sidecar {
        Some((rel, abs, _)) => {
            let bytes = read_regular_file_bounded_bytes(
                &abs,
                MAX_XMP_PACKET_BYTES,
                |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
            )?;
            (rel, Some(bytes))
        }
        None => (preferred_xmp_sidecar_path(image_rel), None),
    };

    let target_sidecar_validated = RelativeVaultPath::parse(&target_sidecar_rel)?;
    files.ensure_file_not_excluded(target_sidecar_validated.as_str())?;
    files.ensure_within_vault_root_and_not_excluded(image_abs, false)?;
    let target_sidecar_abs = image_abs
        .parent()
        .ok_or(CoreError::InvalidRelativeVaultPath)?
        .join(
            Path::new(target_sidecar_validated.as_str())
                .file_name()
                .ok_or(CoreError::InvalidRelativeVaultPath)?,
        );
    files.ensure_within_vault_root_and_not_excluded(&target_sidecar_abs, false)?;
    verify_non_symlink_regular_or_missing(&target_sidecar_abs)?;

    let next_packet =
        update_xmp_packet_tags(existing_bytes.as_deref(), canonical_tags).map_err(|error| {
            CoreError::InvalidQuery {
                detail: error.to_string(),
            }
        })?;

    let (written_sidecar, source) = if let Some(bytes) = next_packet {
        write_bytes_atomically(
            &target_sidecar_abs,
            ".stratomicon-xmp-",
            ".tmp",
            &bytes,
            false,
            CoreError::InvalidRelativeVaultPath,
        )?;
        let meta = fs::symlink_metadata(&target_sidecar_abs)?;
        (
            Some((target_sidecar_rel, FileStatSignature::from_metadata(&meta))),
            FileTagSource::Sidecar,
        )
    } else {
        // If untouched binary still embeds tags, keep a minimal empty-tag sidecar override so
        // clearing tags in Sidecar mode does not resurrect embedded tags on re-read.
        let embedded_tags = extract_embedded_image_tags_streaming(image_abs, image_rel);
        if embedded_tags.is_empty() {
            remove_file_if_exists(&target_sidecar_abs)?;
            (None, FileTagSource::None)
        } else {
            write_bytes_atomically(
                &target_sidecar_abs,
                ".stratomicon-xmp-",
                ".tmp",
                EMPTY_TAG_OVERRIDE_XMP,
                false,
                CoreError::InvalidRelativeVaultPath,
            )?;
            let meta = fs::symlink_metadata(&target_sidecar_abs)?;
            (
                Some((target_sidecar_rel, FileStatSignature::from_metadata(&meta))),
                FileTagSource::Sidecar,
            )
        }
    };

    let image_meta = fs::symlink_metadata(image_abs)?;
    let (sidecar_path, sidecar_stat) = match written_sidecar {
        Some((rel, stat)) => (Some(rel), Some(stat)),
        None => (None, None),
    };
    Ok(PreparedVaultFileTags {
        file_stat: FileStatSignature::from_metadata(&image_meta),
        relative_path: image_rel.to_owned(),
        relative_path_lower: image_rel.to_lowercase(),
        sidecar_path,
        sidecar_stat,
        source,
        tags: canonical_tags.to_vec(),
    })
}

/// Reads and validates any existing companion `.xmp` sidecar before an embedded XMP write,
/// failing explicitly on corrupt or oversized sidecars so stale sidecars can never shadow writes.
fn plan_existing_sidecar_sync(
    files: &FileStore,
    image_rel: &str,
    canonical_tags: &[String],
) -> Result<Option<PlannedSidecarSync>, EmbeddedPersistError> {
    let Some((sidecar_rel, sidecar_abs, _)) = resolve_existing_sidecar_for_image(files, image_rel)
    else {
        return Ok(None);
    };
    files
        .ensure_within_vault_root_and_not_excluded(&sidecar_abs, false)
        .map_err(EmbeddedPersistError::Fatal)?;
    let existing_sidecar = read_regular_file_bounded_bytes(
        &sidecar_abs,
        MAX_XMP_PACKET_BYTES,
        |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
    )
    .map_err(EmbeddedPersistError::Fatal)?;

    let parsed = extract_tags_from_xmp_bytes(&existing_sidecar).map_err(|error| {
        EmbeddedPersistError::Fatal(CoreError::InvalidQuery {
            detail: format!("Pre-existing XMP sidecar cannot be reconciled: {error}"),
        })
    })?;

    if !parsed.has_foreign_metadata {
        return Ok(Some(PlannedSidecarSync::Remove { sidecar_abs }));
    }

    let synced_sidecar =
        update_xmp_packet_tags(Some(&existing_sidecar), canonical_tags).map_err(|error| {
            EmbeddedPersistError::Fatal(CoreError::InvalidQuery {
                detail: error.to_string(),
            })
        })?;
    match synced_sidecar {
        Some(bytes) => Ok(Some(PlannedSidecarSync::Rewrite {
            bytes,
            sidecar_abs,
            sidecar_rel,
        })),
        None => Ok(Some(PlannedSidecarSync::Remove { sidecar_abs })),
    }
}

/// Ensures `path` either does not exist or is a regular non-symlink file before mutating it.
fn verify_non_symlink_regular_or_missing(path: &Path) -> Result<(), CoreError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() => {
            Err(CoreError::InvalidRelativeVaultPath)
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::{crc32_ieee, MAX_XMP_PACKET_BYTES};

    use super::*;

    static PERSIST_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = PERSIST_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-file-tags-persist-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp vault");
        dir
    }

    fn minimal_png_bytes() -> Vec<u8> {
        fn push_chunk(out: &mut Vec<u8>, chunk_type: [u8; 4], payload: &[u8]) {
            let len = u32::try_from(payload.len()).expect("chunk len fits u32");
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(&chunk_type);
            out.extend_from_slice(payload);
            let mut crc_input = Vec::with_capacity(4 + payload.len());
            crc_input.extend_from_slice(&chunk_type);
            crc_input.extend_from_slice(payload);
            out.extend_from_slice(&crc32_ieee(&crc_input).to_be_bytes());
        }

        let mut png = Vec::from([0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        let ihdr = [
            0, 0, 0, 1, // width 1
            0, 0, 0, 1, // height 1
            8, 2, 0, 0, 0, // 8-bit RGB
        ];
        push_chunk(&mut png, *b"IHDR", &ihdr);
        push_chunk(&mut png, *b"IEND", &[]);
        png
    }

    #[test]
    fn persist_embedded_xmp_rejects_corrupt_and_oversized_sidecars_without_mutating_image() {
        let vault_root = unique_temp_vault("corrupt-oversized");
        let files = FileStore::open(&vault_root.to_string_lossy(), &[]).expect("open file store");
        let png = minimal_png_bytes();
        let image_path = vault_root.join("photo.png");
        let sidecar_path = vault_root.join("photo.png.xmp");
        fs::write(&image_path, &png).expect("write png");

        // 1. Corrupt pre-existing sidecar must fail explicitly and keep image bytes unchanged.
        fs::write(&sidecar_path, b"not valid xmp <<<").expect("write corrupt sidecar");
        let corrupt_err = persist_vault_image_tags(
            &files,
            "photo.png",
            &["Travel/Alps".to_owned()],
            ImageTagStorageMode::Embedded,
        )
        .expect_err("corrupt sidecar must fail embedded persistence");
        assert!(
            matches!(corrupt_err, CoreError::InvalidQuery { .. }),
            "expected InvalidQuery on corrupt sidecar, got {corrupt_err:?}"
        );
        assert_eq!(
            fs::read(&image_path).expect("read image"),
            png,
            "image must stay untouched when pre-existing sidecar is corrupt"
        );

        // 2. Oversized pre-existing sidecar must fail explicitly with RawTextFileTooLarge.
        let oversized = vec![b' '; MAX_XMP_PACKET_BYTES + 16];
        fs::write(&sidecar_path, &oversized).expect("write oversized sidecar");
        let oversized_err = persist_vault_image_tags(
            &files,
            "photo.png",
            &["Travel/Alps".to_owned()],
            ImageTagStorageMode::Embedded,
        )
        .expect_err("oversized sidecar must fail embedded persistence");
        assert!(
            matches!(oversized_err, CoreError::RawTextFileTooLarge { .. }),
            "expected RawTextFileTooLarge on oversized sidecar, got {oversized_err:?}"
        );
        assert_eq!(
            fs::read(&image_path).expect("read image"),
            png,
            "image must stay untouched when pre-existing sidecar is oversized"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn persist_embedded_xmp_removes_clean_tag_only_sidecar() {
        let vault_root = unique_temp_vault("clean-sidecar");
        let files = FileStore::open(&vault_root.to_string_lossy(), &[]).expect("open file store");
        let image_path = vault_root.join("photo.png");
        let sidecar_path = vault_root.join("photo.png.xmp");
        fs::write(&image_path, minimal_png_bytes()).expect("write png");

        let sidecar_result = persist_vault_image_tags(
            &files,
            "photo.png",
            &["Old/Tag".to_owned()],
            ImageTagStorageMode::Sidecar,
        )
        .expect("write sidecar tags");
        assert_eq!(sidecar_result.source, FileTagSource::Sidecar);
        assert!(sidecar_path.exists(), "sidecar should exist");

        let embedded_result = persist_vault_image_tags(
            &files,
            "photo.png",
            &["New/Embedded".to_owned()],
            ImageTagStorageMode::Embedded,
        )
        .expect("persist embedded tags");
        assert_eq!(embedded_result.source, FileTagSource::Embedded);
        assert_eq!(embedded_result.tags, vec!["New/Embedded".to_owned()]);
        assert!(
            !sidecar_path.exists(),
            "tag-only sidecar must be removed after embedded persistence"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn persist_sidecar_xmp_rejects_symlinked_sidecar_target() {
        use std::os::unix::fs::symlink;

        let vault_root = unique_temp_vault("symlink-sidecar-target");
        let outside = vault_root
            .parent()
            .expect("temp dir parent")
            .join(format!("outside-sidecar-{}.xmp", std::process::id()));
        fs::write(&outside, b"outside-sentinel").expect("write outside sentinel");

        let files = FileStore::open(&vault_root.to_string_lossy(), &[]).expect("open file store");
        fs::write(vault_root.join("photo.png"), minimal_png_bytes()).expect("write png");
        symlink(&outside, vault_root.join("photo.png.xmp")).expect("create sidecar symlink");

        let err = persist_vault_image_tags(
            &files,
            "photo.png",
            &["Travel/Alps".to_owned()],
            ImageTagStorageMode::Sidecar,
        )
        .expect_err("symlinked sidecar target must fail closed");
        assert!(
            matches!(err, CoreError::InvalidRelativeVaultPath),
            "expected InvalidRelativeVaultPath, got {err:?}"
        );
        assert_eq!(
            fs::read(&outside).expect("read outside sentinel"),
            b"outside-sentinel",
            "outside file must stay untouched"
        );

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&vault_root);
    }
}
