// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end unit tests for desktop `context.systemFs` operations.

#[cfg(test)]
use std::fs;
#[cfg(target_os = "linux")]
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(target_os = "linux")]
use crate::system_fs::linux_desktop_apps;
use crate::system_fs::{archive_tar, SystemFsRuntime};

use super::*;

static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(label: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "stratomicon-sysfs-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ));
    fs::create_dir_all(&path)?;
    Ok(path)
}

#[test]
fn path_and_segment_validators_reject_traversal_nul_and_bidi_characters() {
    #[cfg(windows)]
    let invalid_paths = [
        "",
        r"relative\path",
        r"C:\temp\..\Windows",
        "C:\\temp\\has\0nul",
        "C:\\temp\\has\u{202E}bidi",
        "C:\\temp\\has\nnewline",
        r"\\.\pipe\test",
    ];
    #[cfg(not(windows))]
    let invalid_paths = [
        "",
        "relative/path",
        "/tmp/../etc/passwd",
        "/tmp/has\0nul",
        "/tmp/has\u{202E}bidi",
        "/tmp/has\nnewline",
    ];
    for invalid_path in invalid_paths {
        assert!(
            matches!(
                shared::validate_system_path(invalid_path),
                Err(IpcError::SystemFsInvalidPath)
            ),
            "expected SystemFsInvalidPath for `{invalid_path:?}`"
        );
    }
    for invalid_segment in ["", ".", "..", "a/b", "a\\b", "bad\0name", "bad\u{202E}name"] {
        assert!(
            matches!(
                shared::validate_single_segment(invalid_segment),
                Err(IpcError::SystemFsInvalidPath)
            ),
            "expected SystemFsInvalidPath for segment `{invalid_segment:?}`"
        );
    }
    #[cfg(windows)]
    for windows_invalid_segment in [
        "note.txt:ads",
        "file.",
        "file ",
        "CON",
        "NUL .txt",
        "com1.log",
    ] {
        assert!(
            matches!(
                shared::validate_single_segment(windows_invalid_segment),
                Err(IpcError::SystemFsInvalidPath)
            ),
            "expected Windows SystemFsInvalidPath for segment `{windows_invalid_segment:?}`"
        );
    }
}

#[test]
fn is_forbidden_windows_segment_rejects_ads_trailing_dots_spaces_and_dos_devices() {
    for forbidden in [
        "note.txt:ads",
        "file.",
        "file ",
        "CON",
        "con",
        "PRN",
        "AUX",
        "NUL",
        "NUL .txt",
        "com1.log",
        "LPT9.txt",
        "bad*name",
        "a<b",
        "a>b",
        "a\"b",
        "a|b",
        "a?b",
    ] {
        assert!(
            shared::is_forbidden_windows_segment(forbidden),
            "expected forbidden Windows segment for `{forbidden:?}`"
        );
    }
    for valid in [
        "report-1.txt",
        "COM0.txt",
        "CON1.txt",
        ".gitignore",
        "archive.tar.gz",
    ] {
        assert!(
            !shared::is_forbidden_windows_segment(valid),
            "expected allowed Windows segment for `{valid:?}`"
        );
    }
}

#[test]
fn first_valid_directory_candidate_skips_invalid_paths_and_returns_first_existing_dir() {
    let root = unique_temp_dir("home-candidates").expect("temp dir");
    let valid_first = root.join("home-a");
    let valid_second = root.join("home-b");
    let regular_file = root.join("not-a-dir.txt");
    let missing_dir = root.join("missing-dir");
    fs::create_dir_all(&valid_first).expect("create first home");
    fs::create_dir_all(&valid_second).expect("create second home");
    fs::write(&regular_file, "file").expect("create regular file");

    let resolved = places_recents::first_valid_directory_candidate([
        PathBuf::from(""),
        PathBuf::from("relative/home"),
        PathBuf::from("/c/Users/gitbash-nonexistent"),
        regular_file.clone(),
        missing_dir.clone(),
        valid_first.clone(),
        valid_second,
    ]);
    assert_eq!(resolved, Some(valid_first));

    let none_valid = places_recents::first_valid_directory_candidate([
        PathBuf::from("relative/home"),
        regular_file,
        missing_dir,
    ]);
    assert_eq!(none_valid, None);
    assert_eq!(
        places_recents::first_valid_directory_candidate(Vec::<PathBuf>::new()),
        None
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn desktop_crud_copy_conflict_policies_and_delete_work_end_to_end() {
    let root = unique_temp_dir("crud").expect("temp dir");
    let root_str = root.to_str().expect("utf8 root");
    let cancel = AtomicBool::new(false);

    let folder_a = create_directory(root_str, "Alpha").expect("create Alpha");
    assert!(folder_a.is_dir);
    let folder_b = create_directory(root_str, "Beta").expect("create Beta");
    let file_one = create_file(&folder_a.path, "report.txt").expect("create report.txt");
    fs::write(&file_one.path, "hello desktop system fs").expect("write report.txt");

    assert!(matches!(
        create_file(&folder_a.path, "report.txt"),
        Err(IpcError::SystemFsConflict)
    ));

    let listing = list_directory(&folder_a.path, false).expect("list Alpha");
    assert_eq!(listing.entries.len(), 1);
    assert_eq!(listing.entries[0].name, "report.txt");
    assert_eq!(listing.entries[0].mime_type, "text/plain; charset=utf-8");

    let copy_first = copy_entries(
        std::slice::from_ref(&file_one.path),
        &folder_b.path,
        &SystemFsTransferOptionsDto::default(),
        &cancel,
    )
    .expect("initial copy");
    assert_eq!(copy_first[0].status, "ok");

    let copy_fail = copy_entries(
        std::slice::from_ref(&file_one.path),
        &folder_b.path,
        &SystemFsTransferOptionsDto {
            conflict_policy: Some("fail".to_owned()),
            job_id: None,
        },
        &cancel,
    )
    .expect("fail conflict copy returns outcome");
    assert_eq!(copy_fail[0].status, "error");
    assert_eq!(
        copy_fail[0].error_code.as_deref(),
        Some("system_fs_conflict")
    );

    let copy_rename = copy_entries(
        std::slice::from_ref(&file_one.path),
        &folder_b.path,
        &SystemFsTransferOptionsDto {
            conflict_policy: Some("rename".to_owned()),
            job_id: None,
        },
        &cancel,
    )
    .expect("rename copy");
    assert_eq!(copy_rename[0].status, "ok");
    assert!(copy_rename[0]
        .destination_path
        .as_deref()
        .is_some_and(|dest| dest.ends_with("report (copy).txt")));

    let copy_skip = copy_entries(
        std::slice::from_ref(&file_one.path),
        &folder_b.path,
        &SystemFsTransferOptionsDto {
            conflict_policy: Some("skip".to_owned()),
            job_id: None,
        },
        &cancel,
    )
    .expect("skip copy");
    assert_eq!(copy_skip[0].status, "skipped");

    let renamed = rename_entry(&file_one.path, "summary.txt").expect("rename report.txt");
    assert_eq!(renamed.name, "summary.txt");

    delete_permanently(&[folder_b.path], &cancel).expect("delete Beta");
    assert!(!root.join("Beta").exists());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn desktop_search_archive_and_job_cancellation_work_end_to_end() {
    let root = unique_temp_dir("search-archive").expect("temp dir");
    let root_str = root.to_str().expect("utf8 root");
    let cancel = AtomicBool::new(false);

    let folder_a = create_directory(root_str, "Alpha").expect("create Alpha");
    let file_one = create_file(&folder_a.path, "summary.txt").expect("create summary.txt");
    fs::write(&file_one.path, "archive payload text").expect("write summary.txt");

    let found = search_directory(
        root_str,
        &SystemFsSearchOptionsDto {
            extensions: vec!["txt".to_owned()],
            include_hidden: false,
            job_id: None,
            max_results: Some(50),
            query: "summary".to_owned(),
        },
        &cancel,
    )
    .expect("search summary");
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].name, "summary.txt");

    let zip_target = root.join("bundle.zip");
    let zip_entry = compress_entries(
        std::slice::from_ref(&folder_a.path),
        zip_target.to_str().expect("utf8 zip"),
        &SystemFsCompressOptionsDto {
            format: Some("zip".to_owned()),
            job_id: None,
        },
        &cancel,
    )
    .expect("compress zip");
    assert!(zip_entry.size_bytes > 22);
    let zip_bytes = fs::read(&zip_target).expect("read zip bytes");
    assert_eq!(&zip_bytes[0..4], b"PK\x03\x04");

    let targz_target = root.join("bundle.tar.gz");
    let targz_entry = compress_entries(
        std::slice::from_ref(&folder_a.path),
        targz_target.to_str().expect("utf8 tar.gz"),
        &SystemFsCompressOptionsDto {
            format: Some("tar.gz".to_owned()),
            job_id: None,
        },
        &cancel,
    )
    .expect("compress tar.gz");
    assert!(targz_entry.size_bytes > 10);
    let gz_bytes = fs::read(&targz_target).expect("read gz bytes");
    assert_eq!(&gz_bytes[0..2], &[0x1F, 0x8B]);

    let runtime = Arc::new(SystemFsRuntime::new());
    let lease = runtime
        .register_job("files-plugin", Some("job-cancel-1"))
        .expect("register job");
    assert!(!runtime
        .cancel_job("other-plugin", "job-cancel-1")
        .expect("other plugin cancel must return false"));
    assert!(runtime
        .cancel_job("files-plugin", "job-cancel-1")
        .expect("cancel job"));
    assert!(matches!(
        search_directory(
            root_str,
            &SystemFsSearchOptionsDto::default(),
            lease.cancel_flag(),
        ),
        Err(IpcError::SystemFsJobCancelled)
    ));
    drop(lease);
    assert!(!runtime
        .cancel_job("files-plugin", "job-cancel-1")
        .expect("dropped job absent"));

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn unix_symlink_non_traversal_and_chmod_executable_toggle_work_safely() {
    let root = unique_temp_dir("unix-symlink").expect("temp dir");
    let outside = unique_temp_dir("unix-outside").expect("outside dir");
    let outside_secret = outside.join("keep.txt");
    fs::write(&outside_secret, "do-not-delete").expect("write outside file");

    let inside_dir = root.join("Work");
    fs::create_dir_all(&inside_dir).expect("create Work");
    let link_path = inside_dir.join("escape-link");
    std::os::unix::fs::symlink(&outside, &link_path).expect("create symlink");

    let link_stat = stat_path(link_path.to_str().expect("utf8 link")).expect("stat symlink");
    assert!(link_stat.is_symlink);
    assert!(!link_stat.is_dir);
    assert!(link_stat.symlink_target.is_some());

    let cancel = AtomicBool::new(false);
    let search_hits = search_directory(
        root.to_str().expect("utf8 root"),
        &SystemFsSearchOptionsDto {
            query: "keep".to_owned(),
            ..SystemFsSearchOptionsDto::default()
        },
        &cancel,
    )
    .expect("search with symlink");
    assert_eq!(search_hits, Vec::new());

    delete_permanently(&[inside_dir.to_string_lossy().into_owned()], &cancel).expect("delete Work");
    assert!(outside_secret.is_file());

    let script = root.join("run.sh");
    fs::write(&script, "#!/bin/sh\necho ok\n").expect("write script");
    let script_str = script.to_str().expect("utf8 script");
    let made_exec = set_executable(script_str, true).expect("chmod +x");
    assert!(made_exec.is_executable);
    let cleared_exec = set_executable(script_str, false).expect("chmod -x");
    assert!(!cleared_exec.is_executable);

    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(&outside);
}

#[cfg(target_os = "linux")]
#[test]
fn linux_xbel_and_desktop_exec_parsers_handle_spaces_and_quotes() {
    let sample_xbel = r#"<?xml version="1.0" encoding="UTF-8"?>
<xbel version="1.0">
  <bookmark href="file:///tmp/first%20file.txt" visited="2026-01-01T10:00:00Z"/>
  <bookmark href="file:///tmp/second.txt" visited="2026-01-02T12:00:00Z"/>
  <bookmark href="https://ignored.example/doc" visited="2026-01-03T12:00:00Z"/>
</xbel>"#;
    let parsed = places_recents::parse_recently_used_xbel(sample_xbel, 10);
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0], PathBuf::from("/tmp/second.txt"));
    assert_eq!(parsed[1], PathBuf::from("/tmp/first file.txt"));

    let tokens = linux_desktop_apps::tokenize_desktop_exec("\"/usr/bin/my editor\" --wait %F");
    assert_eq!(tokens, vec!["/usr/bin/my editor", "--wait", "%F"]);
    let expanded =
        linux_desktop_apps::expand_desktop_exec_args(&tokens[1..], Path::new("/tmp/a b.txt"));
    assert_eq!(expanded, vec!["--wait", "/tmp/a b.txt"]);

    let url_tokens = vec!["%u".to_owned()];
    let expanded_url = linux_desktop_apps::expand_desktop_exec_args(
        &url_tokens,
        Path::new("/tmp/notes 100% #1?v=2.txt"),
    );
    assert_eq!(
        expanded_url,
        vec!["file:///tmp/notes%20100%25%20%231%3Fv=2.txt"]
    );
}

#[test]
fn streaming_zip_verifies_crc32_and_multibyte_utf8_ustar_path_splits_cleanly() {
    use stratomicon_plugin::NompArchive;

    let root = unique_temp_dir("stream-zip-ustar").expect("temp dir");
    let cancel = AtomicBool::new(false);
    let manifest_path = root.join("plugin.nom");
    fs::write(&manifest_path, "NOM 1.0.0\n").expect("write plugin.nom");
    let source_dir = root.join("Payload");
    fs::create_dir_all(&source_dir).expect("create Payload dir");
    let large_text = "Stratomicon streaming archive line.\n".repeat(2_048);
    fs::write(source_dir.join("large.txt"), &large_text).expect("write large file");
    fs::write(source_dir.join("empty.txt"), b"").expect("write empty file");

    let zip_target = root.join("streamed.zip");
    let zip_entry = compress_entries(
        &[
            manifest_path.to_string_lossy().into_owned(),
            source_dir.to_string_lossy().into_owned(),
        ],
        zip_target.to_str().expect("utf8 zip path"),
        &SystemFsCompressOptionsDto {
            format: Some("zip".to_owned()),
            job_id: None,
        },
        &cancel,
    )
    .expect("streaming zip compression must succeed");
    assert!(zip_entry.size_bytes > 22);

    let archive = NompArchive::open(&zip_target).expect("NompArchive must parse streamed ZIP");
    let read_large = archive
        .read_entry("Payload/large.txt", large_text.len() + 16)
        .expect("NompArchive must decompress and verify CRC-32 of large streamed entry");
    assert_eq!(read_large, large_text.as_bytes());
    let read_empty = archive
        .read_entry("Payload/empty.txt", 16)
        .expect("NompArchive must read empty streamed entry");
    assert_eq!(read_empty, b"");

    // Construct a >155-byte path whose byte index 155 lands inside a multi-byte UTF-8 char (`ü`).
    let utf8_prefix = format!("folder/{}", "ü".repeat(60));
    let utf8_tail = format!("{}/report.txt", "ü".repeat(16));
    let utf8_path = format!("{utf8_prefix}/{utf8_tail}");
    assert!(utf8_path.len() > 155);
    assert!(
        !utf8_path.is_char_boundary(155),
        "test path must cross a UTF-8 char boundary at byte 155"
    );
    let (prefix, name) = archive_tar::split_ustar_path(&utf8_path)
        .expect("split_ustar_path must walk back to valid UTF-8 boundary cleanly");
    assert!(prefix.len() <= 155);
    assert_eq!(prefix, utf8_prefix);
    assert_eq!(name, utf8_tail);

    // Also verify a 3-byte UTF-8 char (`€`) straddling bytes 154..157 splits cleanly.
    let euro_prefix = format!("folder/{}", "a".repeat(122));
    let euro_tail = format!("{}/note.txt", "€".repeat(12));
    let euro_path = format!("{euro_prefix}/{euro_tail}");
    assert!(!euro_path.is_char_boundary(155) && !euro_path.is_char_boundary(156));
    let (euro_split_prefix, euro_split_name) = archive_tar::split_ustar_path(&euro_path)
        .expect("split_ustar_path must handle 3-byte UTF-8 boundary at 155..156");
    assert_eq!(euro_split_prefix, euro_prefix);
    assert_eq!(euro_split_name, euro_tail);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn overwrite_policy_preserves_existing_target_on_failure_or_cancellation_and_swaps_cleanly() {
    let root = unique_temp_dir("overwrite-atomic").expect("temp dir");
    let source_dir = root.join("src");
    let target_dir = root.join("dst");
    fs::create_dir_all(&source_dir).expect("create src");
    fs::create_dir_all(&target_dir).expect("create dst");

    let existing_target = target_dir.join("important.txt");
    fs::write(&existing_target, "original-precious-data").expect("seed existing target");

    let missing_source = source_dir.join("important.txt");
    let overwrite_options = SystemFsTransferOptionsDto {
        conflict_policy: Some("overwrite".to_owned()),
        job_id: None,
    };
    let not_cancelled = AtomicBool::new(false);

    let copy_missing = copy_entries(
        &[missing_source.to_string_lossy().into_owned()],
        target_dir.to_str().expect("utf8 dst"),
        &overwrite_options,
        &not_cancelled,
    )
    .expect("missing copy returns error outcome");
    assert_eq!(copy_missing[0].status, "error");
    assert_eq!(
        fs::read_to_string(&existing_target).expect("existing target must survive failed copy"),
        "original-precious-data"
    );

    let move_missing = move_entries(
        &[missing_source.to_string_lossy().into_owned()],
        target_dir.to_str().expect("utf8 dst"),
        &overwrite_options,
        &not_cancelled,
    )
    .expect("missing move returns error outcome");
    assert_eq!(move_missing[0].status, "error");
    assert_eq!(
        fs::read_to_string(&existing_target).expect("existing target must survive failed move"),
        "original-precious-data"
    );

    fs::write(&missing_source, "new-payload-data").expect("create source file");
    let pre_cancelled = AtomicBool::new(true);
    assert!(matches!(
        copy_entries(
            &[missing_source.to_string_lossy().into_owned()],
            target_dir.to_str().expect("utf8 dst"),
            &overwrite_options,
            &pre_cancelled,
        ),
        Err(IpcError::SystemFsJobCancelled)
    ));
    assert_eq!(
        fs::read_to_string(&existing_target)
            .expect("existing target must survive cancelled overwrite"),
        "original-precious-data"
    );

    let copy_ok = copy_entries(
        &[missing_source.to_string_lossy().into_owned()],
        target_dir.to_str().expect("utf8 dst"),
        &overwrite_options,
        &not_cancelled,
    )
    .expect("successful overwrite copy");
    assert_eq!(copy_ok[0].status, "ok");
    assert_eq!(
        fs::read_to_string(&existing_target).expect("target updated cleanly"),
        "new-payload-data"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn list_directory_skips_hidden_entries_and_sorts_ascii_case_insensitively() {
    let root = unique_temp_dir("list-sort-hidden").expect("temp dir");
    fs::create_dir_all(root.join(".hidden-dir")).expect("create hidden dir");
    fs::write(root.join(".hidden-file"), "secret").expect("create hidden file");
    fs::create_dir_all(root.join("zeta")).expect("create zeta dir");
    fs::create_dir_all(root.join("Alpha")).expect("create Alpha dir");
    fs::write(root.join("beta.txt"), "b").expect("create beta");
    fs::write(root.join("Apple.txt"), "a").expect("create Apple");
    fs::write(root.join("cherry.txt"), "c").expect("create cherry");

    let root_str = root.to_str().expect("utf8 root");
    let visible = list_directory(root_str, false).expect("list without hidden");
    let visible_names: Vec<&str> = visible
        .entries
        .iter()
        .map(|entry| entry.name.as_str())
        .collect();
    assert!(
        !visible_names.iter().any(|name| name.starts_with('.')),
        "hidden entries must be skipped when include_hidden is false: {visible_names:?}"
    );
    assert_eq!(
        visible_names,
        vec!["Alpha", "zeta", "Apple.txt", "beta.txt", "cherry.txt"]
    );

    let all = list_directory(root_str, true).expect("list with hidden");
    assert!(all.entries.iter().any(|entry| entry.name == ".hidden-dir"));
    assert!(all.entries.iter().any(|entry| entry.name == ".hidden-file"));

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn unix_list_directory_breaks_case_only_ties_deterministically() {
    let root = unique_temp_dir("list-case-tie").expect("temp dir");
    fs::write(root.join("beta.txt"), "b").expect("create beta");
    fs::write(root.join("apple.txt"), "a2").expect("create apple");
    fs::write(root.join("Apple.txt"), "a1").expect("create Apple");

    let listing = list_directory(root.to_str().expect("utf8 root"), false).expect("list dir");
    let names: Vec<&str> = listing
        .entries
        .iter()
        .map(|entry| entry.name.as_str())
        .collect();
    assert_eq!(names, vec!["Apple.txt", "apple.txt", "beta.txt"]);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn delete_permanently_removes_readonly_file_cleanly() {
    let root = unique_temp_dir("delete-readonly").expect("temp dir");
    let readonly_file = root.join("locked.txt");
    fs::write(&readonly_file, "readonly payload").expect("create readonly file");
    let mut permissions = fs::metadata(&readonly_file)
        .expect("readonly file metadata")
        .permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&readonly_file, permissions).expect("mark file readonly");

    let cancel = AtomicBool::new(false);
    delete_permanently(&[readonly_file.to_string_lossy().into_owned()], &cancel)
        .expect("delete_permanently must remove readonly files cleanly");
    assert!(!readonly_file.exists());

    let _ = fs::remove_dir_all(&root);
}

#[cfg(target_os = "linux")]
#[test]
fn decode_proc_mount_path_decodes_octal_escapes_in_single_pass() {
    assert_eq!(
        places_recents::decode_proc_mount_path("/mnt/My\\040Drive\\011Tab\\012Line\\134Slash"),
        "/mnt/My Drive\tTab\nLine\\Slash"
    );
    assert_eq!(
        places_recents::decode_proc_mount_path("/mnt/plain/path"),
        "/mnt/plain/path"
    );
    assert_eq!(
        places_recents::decode_proc_mount_path("/mnt/\\134040literal-backslash-then-040"),
        "/mnt/\\040literal-backslash-then-040"
    );
    assert_eq!(
        places_recents::decode_proc_mount_path("/mnt/Übersicht\\040Folder"),
        "/mnt/Übersicht Folder"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn linux_desktop_mime_essence_strips_parameters_and_maps_common_types() {
    let cases = [
        ("notes.txt", "text/plain"),
        ("doc.nom", "text/plain"),
        ("readme.md", "text/plain"),
        ("config.json", "application/json"),
        ("index.html", "text/html"),
        ("app.js", "text/javascript"),
        ("style.css", "text/css"),
        ("photo.png", "image/png"),
        ("photo.webp", "image/webp"),
        ("song.mp3", "audio/mpeg"),
        ("clip.mp4", "video/mp4"),
        ("bundle.zip", "application/zip"),
        ("main.rs", "text/plain"),
        ("archive.bin", "application/octet-stream"),
    ];
    for (file_name, expected) in cases {
        assert_eq!(
            launch_ops::resolve_desktop_mime_essence(file_name),
            expected
        );
    }
}

#[test]
fn list_directory_omits_subfolder_child_count_while_stat_path_computes_it() {
    let root = unique_temp_dir("child-count-perf").expect("temp dir");
    let sub = root.join("Subfolder");
    fs::create_dir_all(&sub).expect("create subfolder");
    fs::write(sub.join("one.txt"), "1").expect("write one");
    fs::write(sub.join("two.txt"), "2").expect("write two");

    let listing = list_directory(root.to_str().expect("utf8 root"), false).expect("list dir");
    let listed_sub = listing
        .entries
        .iter()
        .find(|entry| entry.name == "Subfolder")
        .expect("Subfolder in listing");
    assert!(listed_sub.is_dir);
    assert_eq!(
        listed_sub.child_count, None,
        "list_directory must not pay O(subdirs) child scans"
    );

    let stat = stat_path(sub.to_str().expect("utf8 sub")).expect("stat subfolder");
    assert_eq!(stat.child_count, Some(2));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn two_step_sibling_rename_succeeds_and_rolls_back_when_second_step_fails() {
    let root = unique_temp_dir("two-step-rename").expect("temp dir");
    let source = root.join("notes.txt");
    let target = root.join("Notes.txt");
    fs::write(&source, "precious payload").expect("write source");

    write_ops::rename_via_temp_sibling(&root, &source, &target).expect("two-step rename");
    assert!(target.exists());
    assert_eq!(
        fs::read_to_string(&target).expect("read target"),
        "precious payload"
    );

    // If destination is a non-empty directory so step 2 fails, rollback must restore source.
    let blocking_dir = root.join("blocking");
    fs::create_dir_all(&blocking_dir).expect("create blocking dir");
    fs::write(blocking_dir.join("keep.txt"), "keep").expect("populate blocking dir");
    assert!(write_ops::rename_via_temp_sibling(&root, &target, &blocking_dir).is_err());
    assert!(target.exists(), "source must be rolled back after failure");
    assert_eq!(
        fs::read_to_string(&target).expect("read restored source"),
        "precious payload"
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn read_bounded_follow_symlinks_reads_symlinked_xdg_files_and_rejects_oversized_or_dirs() {
    use std::os::unix::fs::symlink;

    let root = unique_temp_dir("xdg-symlink-read").expect("temp dir");
    let target_file = root.join("store-entry.desktop");
    let link_file = root.join("linked.desktop");
    fs::write(&target_file, b"[Desktop Entry]\nName=Demo\nExec=demo %f\n").expect("write target");
    symlink(&target_file, &link_file).expect("symlink file");

    let bytes = shared::read_bounded_follow_symlinks(&link_file, 1024)
        .expect("symlinked regular XDG metadata file must be readable");
    assert!(String::from_utf8_lossy(&bytes).contains("Name=Demo"));
    assert!(
        shared::read_bounded_follow_symlinks(&link_file, 8).is_none(),
        "symlinked file exceeding byte bound must be rejected"
    );

    let target_dir = root.join("store-dir");
    let link_dir = root.join("linked-dir");
    fs::create_dir_all(&target_dir).expect("create dir");
    symlink(&target_dir, &link_dir).expect("symlink dir");
    assert!(
        shared::read_bounded_follow_symlinks(&link_dir, 1024).is_none(),
        "symlink to directory must be rejected"
    );

    let _ = fs::remove_dir_all(&root);
}
