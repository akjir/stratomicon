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
        r"C:\temp\.",
        r"C:\temp\.\nested",
        "C:\\temp\\has\0nul",
        "C:\\temp\\has\u{202E}bidi",
        "C:\\temp\\has\nnewline",
        r"\\.\pipe\test",
        r"\\?\pipe\test",
        r"\\?\GLOBALROOT\Device\HarddiskVolume1",
        r"\\?\PhysicalDrive0",
        r"\\?\NUL",
        r"//?/pipe/test",
        r"//./pipe/test",
        r"\\?\UNC\?\pipe",
        r"\\?\UNC\.\pipe",
        r"\\?\C:\temp\..\Windows",
        r"\\?\C:\temp\.",
        r"\\?\C:/temp",
    ];
    #[cfg(not(windows))]
    let invalid_paths = [
        "",
        "relative/path",
        "/tmp/../etc/passwd",
        "/tmp/work/.",
        "/tmp/./work",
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
        &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
    )
    .expect("skip copy");
    assert_eq!(copy_skip[0].status, "skipped");

    let renamed = rename_entry(&file_one.path, "summary.txt").expect("rename report.txt");
    assert_eq!(renamed.name, "summary.txt");

    delete_permanently(&[folder_b.path], &cancel, &mut JobProgress::disabled())
        .expect("delete Beta");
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
        &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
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
            &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
    )
    .expect("search with symlink");
    assert_eq!(search_hits, Vec::new());

    delete_permanently(
        &[inside_dir.to_string_lossy().into_owned()],
        &cancel,
        &mut JobProgress::disabled(),
    )
    .expect("delete Work");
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
    let expanded = linux_desktop_apps::expand_desktop_exec_args(
        &tokens[1..],
        Path::new("/tmp/a b.txt"),
        "My Editor",
    );
    assert_eq!(expanded, vec!["--wait", "/tmp/a b.txt"]);

    let url_tokens = vec!["%u".to_owned()];
    let expanded_url = linux_desktop_apps::expand_desktop_exec_args(
        &url_tokens,
        Path::new("/tmp/notes 100% #1?v=2.txt"),
        "My Editor",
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
        &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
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
            &mut JobProgress::disabled(),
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
        &mut JobProgress::disabled(),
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
    delete_permanently(
        &[readonly_file.to_string_lossy().into_owned()],
        &cancel,
        &mut JobProgress::disabled(),
    )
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

#[test]
fn is_forbidden_windows_namespace_path_rejects_verbatim_device_and_slash_pipe_bypasses() {
    for forbidden in [
        r"\\.\pipe\test",
        r"\\.\PhysicalDrive0",
        r"\\?\pipe\test",
        r"\\?\GLOBALROOT\Device\HarddiskVolume1",
        r"\\?\PhysicalDrive0",
        r"\\?\NUL",
        r"//?/pipe/test",
        r"//./pipe/test",
        r"\\?/pipe/test",
        r"/\?/pipe/test",
        r"\/?/pipe/test",
        r"\\?\UNC\?\pipe",
        r"\\?\UNC\.\pipe",
        r"\\?\UNC\server\",
        r"\\?\C:/Users/alice",
        r"\\?\C:",
        r"\\?\unc\server\share",
        r"\\\?\pipe\test",
    ] {
        assert!(
            shared::is_forbidden_windows_namespace_path(forbidden),
            "expected forbidden Windows namespace path for `{forbidden:?}`"
        );
    }
    for allowed in [
        r"C:\Users\alice\notes.txt",
        r"C:\",
        r"\\fileserver\share\notes.txt",
        r"\\?\C:\Users\alice\notes.txt",
        r"\\?\C:\",
        r"\\?\UNC\fileserver\share\notes.txt",
    ] {
        assert!(
            !shared::is_forbidden_windows_namespace_path(allowed),
            "expected allowed Windows path for `{allowed:?}`"
        );
    }
}

#[test]
fn validate_system_path_strips_trailing_separators_and_preserves_roots() {
    #[cfg(not(windows))]
    {
        assert_eq!(
            shared::validate_system_path("/")
                .expect("root path valid")
                .to_str(),
            Some("/")
        );
        assert_eq!(
            shared::validate_system_path("///")
                .expect("multi-slash root valid")
                .to_str(),
            Some("/")
        );
        assert_eq!(
            shared::validate_system_path("/tmp/work/dir/")
                .expect("trailing slash normalized")
                .to_str(),
            Some("/tmp/work/dir")
        );
    }
    #[cfg(windows)]
    {
        assert_eq!(
            shared::validate_system_path(r"C:\")
                .expect("drive root valid")
                .to_str(),
            Some(r"C:\")
        );
        assert_eq!(
            shared::validate_system_path(r"C:\work\dir\")
                .expect("trailing backslash normalized")
                .to_str(),
            Some(r"C:\work\dir")
        );
    }
}

#[cfg(unix)]
#[test]
fn unix_trailing_slash_and_dot_on_symlink_never_dereference_or_delete_target() {
    use std::os::unix::fs::symlink;
    use stratomicon_plugin::NompArchive;

    let root = unique_temp_dir("unix-trailing-slash-symlink").expect("temp dir");
    let work = root.join("work");
    let outside = root.join("outside");
    let copy_destination = root.join("copy-destination");
    fs::create_dir_all(&work).expect("create work");
    fs::create_dir_all(&outside).expect("create outside");
    fs::create_dir_all(&copy_destination).expect("create copy_destination");

    let outside_keep = outside.join("keep.txt");
    fs::write(&outside_keep, "precious-outside-data").expect("write outside file");

    let link_path = work.join("escape-link");
    symlink(&outside, &link_path).expect("create symlink to outside");
    let link_with_slash = format!("{}/", link_path.display());
    let link_with_dot = format!("{}/.", link_path.display());

    let stat_result = stat_path(&link_with_slash).expect("stat trailing-slash symlink");
    assert!(
        stat_result.is_symlink,
        "trailing slash must not cause stat_path to dereference symlink"
    );
    assert!(!stat_result.is_dir);
    assert!(stat_result.symlink_target.is_some());

    let cancel = AtomicBool::new(false);
    let copy_outcomes = copy_entries(
        std::slice::from_ref(&link_with_slash),
        copy_destination.to_str().expect("utf8 copy_destination"),
        &SystemFsTransferOptionsDto::default(),
        &cancel,
        &mut JobProgress::disabled(),
    )
    .expect("copy trailing-slash symlink");
    assert_eq!(copy_outcomes[0].status, "ok");
    let copied_link = copy_destination.join("escape-link");
    assert!(
        fs::symlink_metadata(&copied_link)
            .expect("copied link metadata")
            .file_type()
            .is_symlink(),
        "copy_entries with trailing slash must copy symlink entry without dereferencing target"
    );

    let archive_path = root.join("symlink-only.zip");
    let _ = compress_entries(
        std::slice::from_ref(&link_with_slash),
        archive_path.to_str().expect("utf8 archive"),
        &SystemFsCompressOptionsDto {
            format: Some("zip".to_owned()),
            job_id: None,
        },
        &cancel,
        &mut JobProgress::disabled(),
    )
    .expect("compress trailing-slash symlink");
    let zip_bytes = fs::read(&archive_path).expect("read zip bytes");
    let outside_text = outside.to_string_lossy();
    assert!(
        zip_bytes
            .windows(outside_text.len())
            .any(|window| window == outside_text.as_bytes()),
        "zip archive must store the symlink target path verbatim"
    );
    assert!(
        !zip_bytes
            .windows(b"keep.txt".len())
            .any(|window| window == b"keep.txt"),
        "compress_entries with trailing slash must not traverse symlink target"
    );
    assert!(
        NompArchive::open(&archive_path).is_err(),
        "NompArchive rejects zip archives containing preserved symlink entries"
    );

    assert!(
        matches!(
            delete_permanently(&[link_with_dot], &cancel, &mut JobProgress::disabled()),
            Err(IpcError::SystemFsInvalidPath)
        ),
        "trailing '/.' path must be rejected by validate_system_path"
    );
    assert!(
        outside_keep.is_file(),
        "outside target must survive rejected '/.' deletion attempt"
    );

    delete_permanently(&[link_with_slash], &cancel, &mut JobProgress::disabled())
        .expect("delete trailing-slash symlink");
    assert!(
        !shared::path_exists_no_follow(&link_path),
        "symlink itself must be unlinked"
    );
    assert!(
        outside_keep.is_file(),
        "outside target must never be deleted when deleting symlink with trailing slash"
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn unix_open_verified_regular_file_blocks_toctou_symlink_swap_race() {
    use std::io::Read;
    use std::os::unix::fs::symlink;
    use std::thread;
    use std::time::Instant;

    let root = unique_temp_dir("toctou-open-regular").expect("temp dir");
    let secret = root.join("secret.txt");
    let direct_link = root.join("direct-link.txt");
    let target = root.join("target.txt");
    let stage_regular = root.join("stage-regular.tmp");
    let stage_link = root.join("stage-link.tmp");
    fs::write(&secret, "SECRET").expect("write secret");
    symlink(&secret, &direct_link).expect("create direct symlink");
    fs::write(&target, "safe").expect("write initial target");

    assert!(
        matches!(
            shared::open_verified_regular_file(&direct_link),
            Err(IpcError::SystemFsInvalidPath)
        ),
        "direct symlink must be rejected by open_verified_regular_file"
    );
    assert!(
        matches!(
            shared::open_verified_regular_file(&root),
            Err(IpcError::SystemFsInvalidPath)
        ),
        "directory must be rejected by open_verified_regular_file"
    );

    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = Arc::clone(&stop);
    let secret_worker = secret.clone();
    let target_worker = target.clone();
    let swapper = thread::spawn(move || {
        while !stop_worker.load(Ordering::Relaxed) {
            let _ = fs::write(&stage_regular, "safe");
            let _ = fs::rename(&stage_regular, &target_worker);
            let _ = fs::remove_file(&stage_link);
            let _ = symlink(&secret_worker, &stage_link);
            let _ = fs::rename(&stage_link, &target_worker);
        }
    });

    let mut leaked_secret = false;
    let deadline = Instant::now() + std::time::Duration::from_secs(3);
    for _ in 0..20_000_usize {
        if Instant::now() >= deadline {
            break;
        }
        if let Ok(mut file) = shared::open_verified_regular_file(&target) {
            let mut content = String::new();
            if file.read_to_string(&mut content).is_ok() && content == "SECRET" {
                leaked_secret = true;
                break;
            }
        }
    }

    stop.store(true, Ordering::Relaxed);
    swapper.join().expect("swapper thread joins");
    let _ = fs::remove_dir_all(&root);

    assert!(
        !leaked_secret,
        "open_verified_regular_file must never follow a TOCTOU symlink swap to read secret target"
    );
}

#[test]
fn rename_conflict_policy_fails_with_conflict_instead_of_overwriting_overflow_target() {
    let root = unique_temp_dir("rename-overflow").expect("temp dir");
    let source_dir = root.join("src");
    let target_dir = root.join("dst");
    fs::create_dir_all(&source_dir).expect("create src");
    fs::create_dir_all(&target_dir).expect("create dst");

    let source_file = source_dir.join("note.txt");
    fs::write(&source_file, "new").expect("write source");
    fs::write(target_dir.join("note.txt"), "existing-base").expect("write base");
    fs::write(target_dir.join("note (copy).txt"), "existing-1").expect("write copy 1");
    for index in 2_u32..10_000_u32 {
        fs::write(target_dir.join(format!("note (copy {index}).txt")), "x")
            .expect("write numbered copy");
    }
    let overflow_file = target_dir.join("note (copy overflow).txt");
    fs::write(&overflow_file, "precious").expect("write overflow target");

    let cancel = AtomicBool::new(false);
    let rename_options = SystemFsTransferOptionsDto {
        conflict_policy: Some("rename".to_owned()),
        job_id: None,
    };
    let move_outcomes = move_entries(
        &[source_file.to_string_lossy().into_owned()],
        target_dir.to_str().expect("utf8 dst"),
        &rename_options,
        &cancel,
        &mut JobProgress::disabled(),
    )
    .expect("move_entries must return per-item outcome");
    assert_eq!(move_outcomes[0].status, "error");
    assert_eq!(
        move_outcomes[0].error_code.as_deref(),
        Some("system_fs_conflict")
    );
    assert_eq!(
        fs::read_to_string(&overflow_file).expect("overflow target must survive"),
        "precious"
    );
    assert_eq!(
        fs::read_to_string(&source_file).expect("source must remain intact on conflict"),
        "new"
    );

    let copy_outcomes = copy_entries(
        &[source_file.to_string_lossy().into_owned()],
        target_dir.to_str().expect("utf8 dst"),
        &rename_options,
        &cancel,
        &mut JobProgress::disabled(),
    )
    .expect("copy_entries must return per-item outcome");
    assert_eq!(copy_outcomes[0].status, "error");
    assert_eq!(
        copy_outcomes[0].error_code.as_deref(),
        Some("system_fs_conflict")
    );
    assert_eq!(
        fs::read_to_string(&overflow_file).expect("overflow target must survive copy"),
        "precious"
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn unix_set_executable_preserves_private_group_and_other_permission_isolation() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let root = unique_temp_dir("chmod-private").expect("temp dir");

    let cases = [
        ("private-600", 0o600_u32, 0o700_u32),
        ("group-read-640", 0o640_u32, 0o750_u32),
        ("world-read-644", 0o644_u32, 0o755_u32),
    ];
    for (file_name, initial_mode, expected_executable_mode) in cases {
        let file_path = root.join(file_name);
        fs::write(&file_path, "#!/bin/sh\necho ok\n").expect("write script");
        fs::set_permissions(&file_path, fs::Permissions::from_mode(initial_mode))
            .expect("set initial mode");

        let path_text = file_path.to_str().expect("utf8 path");
        let made_executable = set_executable(path_text, true).expect("chmod +x");
        assert!(
            made_executable.is_executable,
            "{file_name} should be executable"
        );
        let after_enable = fs::metadata(&file_path)
            .expect("metadata after +x")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            after_enable, expected_executable_mode,
            "{file_name}: expected {expected_executable_mode:04o}, got {after_enable:04o}"
        );

        let cleared_executable = set_executable(path_text, false).expect("chmod -x");
        assert!(
            !cleared_executable.is_executable,
            "{file_name} should no longer be executable"
        );
        let after_disable = fs::metadata(&file_path)
            .expect("metadata after -x")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            after_disable, initial_mode,
            "{file_name}: expected restored mode {initial_mode:04o}, got {after_disable:04o}"
        );
    }

    let symlink_target = root.join("symlink-target");
    let symlink_path = root.join("symlink-entry");
    fs::write(&symlink_target, "data").expect("write symlink target");
    fs::set_permissions(&symlink_target, fs::Permissions::from_mode(0o600))
        .expect("set target mode");
    symlink(&symlink_target, &symlink_path).expect("create symlink");
    assert!(
        matches!(
            set_executable(symlink_path.to_str().expect("utf8 symlink"), true),
            Err(IpcError::SystemFsInvalidPath)
        ),
        "set_executable must reject symlinks"
    );
    let target_mode = fs::metadata(&symlink_target)
        .expect("target metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        target_mode, 0o600,
        "symlink target permissions must remain untouched"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn is_forbidden_windows_segment_rejects_latin1_superscript_dos_devices() {
    for forbidden in [
        "COM\u{00B9}",
        "COM\u{00B2}.txt",
        "com\u{00B3} .log",
        "LPT\u{00B9}",
        "LPT\u{00B2}.txt",
        "lpt\u{00B3} .log",
    ] {
        assert!(
            shared::is_forbidden_windows_segment(forbidden),
            "expected forbidden Windows DOS device segment for `{forbidden:?}`"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn read_bounded_follow_symlinks_must_not_hang_on_fifo_toctou_swap() {
    use std::fs::OpenOptions;
    use std::process::Command;
    use std::thread;
    use std::time::{Duration, Instant};

    use crate::fs_open_flags::apply_nonblock_open_flags;

    let root = unique_temp_dir("xdg-fifo-toctou").expect("temp dir");
    let regular_template = root.join("regular.desktop");
    let fifo_anchor = root.join("fifo.anchor");
    let target = root.join("target.desktop");
    let stage_swap = root.join(".stage-swap");
    fs::write(&regular_template, b"[Desktop Entry]\nName=Demo\n").expect("write regular template");
    assert!(
        Command::new("mkfifo")
            .arg(&fifo_anchor)
            .status()
            .expect("mkfifo")
            .success(),
        "mkfifo must succeed"
    );
    fs::hard_link(&regular_template, &target).expect("seed target");

    let stop = Arc::new(AtomicBool::new(false));
    let swaps = Arc::new(AtomicU64::new(0));
    let stop_swap = Arc::clone(&stop);
    let swaps_writer = Arc::clone(&swaps);
    let regular_swap = regular_template.clone();
    let fifo_swap = fifo_anchor.clone();
    let target_swap = target.clone();
    let swapper = thread::spawn(move || {
        let mut use_fifo = true;
        while !stop_swap.load(Ordering::Relaxed) {
            let _ = fs::remove_file(&stage_swap);
            let source = if use_fifo { &fifo_swap } else { &regular_swap };
            if fs::hard_link(source, &stage_swap).is_ok()
                && fs::rename(&stage_swap, &target_swap).is_ok()
            {
                swaps_writer.fetch_add(1, Ordering::Relaxed);
            }
            use_fifo = !use_fifo;
        }
    });

    let progress = Arc::new(AtomicU64::new(0));
    let finished = Arc::new(AtomicBool::new(false));
    let progress_reader = Arc::clone(&progress);
    let finished_reader = Arc::clone(&finished);
    let stop_reader = Arc::clone(&stop);
    let swaps_reader = Arc::clone(&swaps);
    let target_reader = target.clone();
    let reader = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut saw_regular = false;
        let mut saw_rejected = false;
        for _ in 0..50_000_usize {
            if stop_reader.load(Ordering::Relaxed) || Instant::now() >= deadline {
                break;
            }
            match shared::read_bounded_follow_symlinks(&target_reader, 1024) {
                Some(_) => saw_regular = true,
                None => saw_rejected = true,
            }
            let completed_reads = progress_reader.fetch_add(1, Ordering::Relaxed) + 1;
            if saw_regular
                && saw_rejected
                && completed_reads >= 500
                && swaps_reader.load(Ordering::Relaxed) >= 50
            {
                break;
            }
        }
        finished_reader.store(true, Ordering::Release);
    });

    let mut last_progress = progress.load(Ordering::Relaxed);
    let mut last_advance = Instant::now();
    let mut hung = false;
    while !finished.load(Ordering::Acquire) {
        thread::sleep(Duration::from_millis(5));
        let current = progress.load(Ordering::Relaxed);
        if current != last_progress {
            last_progress = current;
            last_advance = Instant::now();
        } else if last_advance.elapsed() >= Duration::from_millis(500) {
            hung = true;
            break;
        }
    }

    stop.store(true, Ordering::SeqCst);
    swapper.join().expect("join swapper thread");
    if hung {
        let mut wake_options = OpenOptions::new();
        wake_options.write(true);
        apply_nonblock_open_flags(&mut wake_options);
        let _ = wake_options.open(&fifo_anchor);
    }
    reader.join().expect("join reader thread");
    let _ = fs::remove_dir_all(&root);

    assert!(
        !hung,
        "read_bounded_follow_symlinks hung indefinitely on concurrent FIFO swap"
    );
}

#[test]
fn copy_entries_rename_policy_handles_near_max_length_filenames_without_enametoolong() {
    let root = unique_temp_dir("rename-long-name").expect("temp dir");
    let source_dir = root.join("src");
    let target_dir = root.join("dst");
    fs::create_dir_all(&source_dir).expect("create src");
    fs::create_dir_all(&target_dir).expect("create dst");

    let rename_options = SystemFsTransferOptionsDto {
        conflict_policy: Some("rename".to_owned()),
        job_id: None,
    };
    let cancel = AtomicBool::new(false);

    // 250-byte ASCII filename, 255-byte exact max filename, multi-byte UTF-8 near-max filename,
    // and extreme-length extension filename must all succeed under ConflictPolicy::Rename.
    let long_cases = [
        format!("{}.txt", "a".repeat(246)),
        format!("{}.txt", "b".repeat(251)),
        format!("{}.txt", "\u{00FC}".repeat(124)),
        format!("a.{}", "e".repeat(253)),
    ];
    for long_name in long_cases {
        assert!(
            long_name.len() <= 255,
            "fixture filename must be <= 255 bytes"
        );
        let source_entry = create_file(source_dir.to_str().expect("utf8 src"), &long_name)
            .expect("create valid source file");
        let _existing = create_file(target_dir.to_str().expect("utf8 dst"), &long_name)
            .expect("seed colliding target file");

        for copy_round in 0..2_usize {
            let outcomes = copy_entries(
                std::slice::from_ref(&source_entry.path),
                target_dir.to_str().expect("utf8 dst"),
                &rename_options,
                &cancel,
                &mut JobProgress::disabled(),
            )
            .expect("copy_entries returns outcome");
            assert_eq!(
                outcomes[0].status,
                "ok",
                "rename policy round {copy_round} must succeed for {}-byte filename: {:?}",
                long_name.len(),
                outcomes[0]
            );
            let destination_name = PathBuf::from(
                outcomes[0]
                    .destination_path
                    .as_deref()
                    .expect("destination path"),
            )
            .file_name()
            .expect("destination file name")
            .to_string_lossy()
            .into_owned();
            assert!(
                destination_name.len() <= 255,
                "generated rename candidate must not exceed 255 bytes: {}",
                destination_name.len()
            );
        }
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn extract_created_trash_ids_preserves_order_and_ignores_stale_or_foreign_entries() {
    use std::collections::HashSet;
    use std::ffi::OsString;

    let make_item = |id: &str, parent: &str, name: &str, time_deleted: i64| trash::TrashItem {
        id: OsString::from(id),
        name: OsString::from(name),
        original_parent: PathBuf::from(parent),
        time_deleted,
    };

    let mut before_ids = HashSet::new();
    before_ids.insert(OsString::from("trash-old-same-path"));
    before_ids.insert(OsString::from("trash-old-unrelated"));

    let after_items = vec![
        // Pre-existing copy of the exact same path must never be returned as newly created.
        make_item("trash-old-same-path", "/work/docs", "beta.txt", 100),
        make_item("trash-old-unrelated", "/work/other", "old.txt", 100),
        // Newly created items in scrambled OS listing order plus one concurrent unrelated entry.
        make_item("trash-new-alpha", "/work/docs", "alpha.txt", 200),
        make_item(
            "trash-foreign-concurrent",
            "/work/other",
            "foreign.pdf",
            201,
        ),
        make_item("trash-new-beta-older", "/work/docs", "beta.txt", 199),
        make_item("trash-new-beta-newest", "/work/docs", "beta.txt", 202),
    ];

    let expected_paths = vec![
        PathBuf::from("/work/docs/beta.txt"),
        PathBuf::from("/work/docs/alpha.txt"),
    ];
    let created = trash_ops::extract_created_trash_ids(&before_ids, after_items, &expected_paths);
    assert_eq!(
        created,
        vec![
            "trash-new-beta-newest".to_owned(),
            "trash-new-alpha".to_owned()
        ],
        "created Trash IDs must preserve input order, pick newest match, and ignore stale/foreign items"
    );

    let empty = trash_ops::extract_created_trash_ids(&before_ids, Vec::new(), &[]);
    assert_eq!(empty, Vec::<String>::new());
}

#[test]
fn normalize_windows_trash_path_str_matches_verbatim_unc_and_mixed_case_paths() {
    assert_eq!(
        trash_ops::normalize_windows_trash_path_str(r"\\?\C:\Users\Alice\Docs\Report.txt"),
        trash_ops::normalize_windows_trash_path_str(r"c:\users\alice\docs\report.txt")
    );
    assert_eq!(
        trash_ops::normalize_windows_trash_path_str(r"\\?\UNC\FileSrv\Share\Dir\Note.txt"),
        trash_ops::normalize_windows_trash_path_str(r"\\filesrv\share\dir\NOTE.TXT")
    );
    assert_eq!(
        trash_ops::normalize_windows_trash_path_str(r"\\?\unc\FileSrv\Share\Sub\"),
        r"\\filesrv\share\sub"
    );
    assert_eq!(
        trash_ops::normalize_windows_trash_path_str("C:/Users/Alice/Sub/"),
        r"c:\users\alice\sub"
    );
    assert_eq!(
        trash_ops::normalize_windows_trash_path_str(r"\\?\C:\"),
        r"c:\"
    );
}

#[test]
fn trash_entries_returns_created_ids_that_restore_entries_end_to_end() {
    struct TrashCleanupGuard {
        root: PathBuf,
        trash_ids: Vec<String>,
    }

    impl Drop for TrashCleanupGuard {
        fn drop(&mut self) {
            if !self.trash_ids.is_empty() {
                let _ = fs::remove_dir_all(&self.root);
                let _ = restore_trash_entries(&self.trash_ids);
            }
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    assert!(matches!(
        trash_entries(&[]),
        Err(IpcError::SystemFsInvalidPath)
    ));
    #[cfg(unix)]
    assert!(matches!(
        trash_entries(&["/".to_owned()]),
        Err(IpcError::SystemFsInvalidPath)
    ));

    let root = unique_temp_dir("trash-undo-ids").expect("temp dir");
    let mut guard = TrashCleanupGuard {
        root: root.clone(),
        trash_ids: Vec::new(),
    };

    let real_dir = root.join("real");
    fs::create_dir_all(&real_dir).expect("create real dir");

    // Pre-trash one version of `reused.txt` to verify re-trashing returns only the new Trash ID.
    let reused_path = real_dir.join("reused.txt");
    let reused_str = reused_path.to_str().expect("utf8 reused").to_owned();
    fs::write(&reused_path, "v1").expect("write v1");
    let first_ids = trash_entries(std::slice::from_ref(&reused_str)).expect("trash v1");
    assert_eq!(first_ids.len(), 1, "first trash must return one Trash ID");
    guard.trash_ids.extend(first_ids.iter().cloned());

    // Recreate `reused.txt` with v2 content alongside a second file (addressed via symlinked
    // parent on Unix) and a non-empty subdirectory sharing `real_dir` as its parent.
    fs::write(&reused_path, "v2").expect("write v2");
    let second_real_path = real_dir.join("second.txt");
    fs::write(&second_real_path, "second payload").expect("write second");
    let nested_dir = real_dir.join("folder-bundle");
    let nested_child = nested_dir.join("inside.txt");
    fs::create_dir_all(&nested_dir).expect("create nested dir");
    fs::write(&nested_child, "nested payload").expect("write nested child");
    let nested_dir_str = nested_dir.to_str().expect("utf8 nested dir").to_owned();

    #[cfg(unix)]
    let second_input_str = {
        let link_dir = root.join("link-parent");
        std::os::unix::fs::symlink(&real_dir, &link_dir).expect("create symlink parent");
        link_dir
            .join("second.txt")
            .to_str()
            .expect("utf8 symlinked second")
            .to_owned()
    };
    #[cfg(not(unix))]
    let second_input_str = second_real_path.to_str().expect("utf8 second").to_owned();

    let batch_ids = trash_entries(&[second_input_str, reused_str.clone(), nested_dir_str])
        .expect("trash three-entry batch");
    assert_eq!(
        batch_ids.len(),
        3,
        "batch trash must return one Trash ID per trashed entry"
    );
    assert_ne!(batch_ids[0], batch_ids[1], "batch IDs must be distinct");
    assert_ne!(batch_ids[0], batch_ids[2], "batch IDs must be distinct");
    assert_ne!(batch_ids[1], batch_ids[2], "batch IDs must be distinct");
    assert_ne!(
        batch_ids[1], first_ids[0],
        "re-trashed path must return the new Trash ID rather than the older copy"
    );
    assert!(!reused_path.exists());
    assert!(!second_real_path.exists());
    assert!(!nested_dir.exists());
    guard.trash_ids.extend(batch_ids.iter().cloned());

    // Undo batch via returned Trash IDs and confirm exact files and directory contents are restored.
    restore_trash_entries(&batch_ids).expect("restore batch via returned Trash IDs");
    assert_eq!(
        fs::read_to_string(&second_real_path).expect("read restored second"),
        "second payload"
    );
    assert_eq!(
        fs::read_to_string(&reused_path).expect("read restored v2"),
        "v2"
    );
    assert_eq!(
        fs::read_to_string(&nested_child).expect("read restored nested child"),
        "nested payload"
    );

    // Cleanly remove the older v1 item from OS Trash via its own ID so the host Trash stays spotless.
    fs::remove_file(&reused_path).expect("remove v2 before restoring v1 for cleanup");
    restore_trash_entries(&first_ids).expect("restore v1 for cleanup");
    assert_eq!(
        fs::read_to_string(&reused_path).expect("read restored v1"),
        "v1"
    );
    guard.trash_ids.clear();
}

#[test]
fn desktop_capabilities_and_new_system_fs_endpoints_validate_end_to_end() {
    use std::collections::BTreeSet;
    use stratomicon_core::PluginPermission;

    let read_only = BTreeSet::from([PluginPermission::SystemFsRead]);
    let read_caps = shared::build_capabilities(&read_only);
    assert!(read_caps.can_read);
    assert!(!read_caps.can_create_symlink);
    assert!(!read_caps.can_set_default_app);

    let full = BTreeSet::from([
        PluginPermission::SystemFsRead,
        PluginPermission::SystemFsWrite,
        PluginPermission::OsLaunch,
    ]);
    let full_caps = shared::build_capabilities(&full);
    assert!(full_caps.can_create_symlink);
    assert_eq!(full_caps.can_set_default_app, cfg!(target_os = "linux"));

    let root = unique_temp_dir("new-endpoints").expect("temp dir");
    let root_str = root.to_str().expect("utf8 root");
    let cancel = AtomicBool::new(false);

    let child = create_file(root_str, "sample.txt").expect("create sample");
    fs::write(&child.path, "1234567890").expect("write sample");

    let measured = measure_directory_size(root_str, &cancel).expect("measure root");
    assert_eq!(measured.file_count, 1);
    assert_eq!(measured.total_bytes, 10);

    #[cfg(unix)]
    {
        let link = create_symlink(
            root_str,
            "sample-link.txt",
            "sample.txt",
            &SystemFsCreateSymlinkOptionsDto::default(),
        )
        .expect("create symlink");
        assert!(link.is_symlink);
        assert_eq!(link.symlink_target.as_deref(), Some("sample.txt"));

        let chmodded = set_permissions(
            &child.path,
            &SystemFsPermissionsOptionsDto {
                mode: Some(0o600),
                ..SystemFsPermissionsOptionsDto::default()
            },
            &cancel,
        )
        .expect("set 0o600 permissions");
        assert_eq!(chmodded.permissions_mode, Some(0o600));
        assert_eq!(chmodded.permissions_text.as_deref(), Some("rw-------"));

        let statted = stat_path(&child.path).expect("stat chmodded file");
        assert_eq!(statted.permissions_mode, Some(0o600));
    }

    // set_default_app rejects invalid desktop IDs on Linux and returns unsupported on Windows.
    let bad_default = set_default_app(&child.path, "../evil.desktop");
    #[cfg(target_os = "linux")]
    assert!(matches!(bad_default, Err(IpcError::SystemFsInvalidPath)));
    #[cfg(not(target_os = "linux"))]
    assert!(matches!(bad_default, Err(IpcError::SystemFsUnsupported)));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn desktop_extract_archive_round_trips_zip_and_tar_gz_and_enforces_policies_and_subfolders() {
    use std::collections::BTreeSet;
    use stratomicon_core::PluginPermission;

    let mut approved = BTreeSet::new();
    approved.insert(PluginPermission::SystemFsWrite);
    let capabilities = shared::build_capabilities(&approved);
    assert!(capabilities.can_compress);
    assert!(capabilities.can_extract);

    let root = unique_temp_dir("extract-roundtrip").expect("temp dir");
    let source_dir = root.join("src");
    fs::create_dir_all(source_dir.join("Docs/Sub")).expect("create nested dir");
    let large_body = "Stratomicon archive extraction test line.\n".repeat(1_500);
    fs::write(source_dir.join("Docs/large.txt"), &large_body).expect("write large");
    fs::write(source_dir.join("Docs/Sub/empty.txt"), b"").expect("write empty");
    fs::write(source_dir.join("root-note.txt"), "top level").expect("write root note");

    let cancel = AtomicBool::new(false);
    let compress_inputs = vec![
        source_dir.join("Docs").to_string_lossy().into_owned(),
        source_dir
            .join("root-note.txt")
            .to_string_lossy()
            .into_owned(),
    ];

    let zip_path = root.join("release.zip");
    let _zip_entry = compress_entries(
        &compress_inputs,
        zip_path.to_str().expect("utf8 zip"),
        &SystemFsCompressOptionsDto {
            format: Some("zip".to_owned()),
            job_id: None,
        },
        &cancel,
        &mut JobProgress::disabled(),
    )
    .expect("compress zip");

    let tar_gz_path = root.join("release.tar.gz");
    let _tar_entry = compress_entries(
        &compress_inputs,
        tar_gz_path.to_str().expect("utf8 tar.gz"),
        &SystemFsCompressOptionsDto {
            format: Some("tar.gz".to_owned()),
            job_id: None,
        },
        &cancel,
        &mut JobProgress::disabled(),
    )
    .expect("compress tar.gz");

    // 1. Direct extraction (subfolder_mode = "never") round-trips both ZIP and TAR.GZ cleanly.
    let zip_out = root.join("zip-out");
    fs::create_dir_all(&zip_out).expect("create zip-out");
    let zip_res = extract_archive(
        zip_path.to_str().expect("utf8 zip"),
        zip_out.to_str().expect("utf8 zip-out"),
        &SystemFsExtractOptionsDto::default(),
        &cancel,
    )
    .expect("extract zip directly");
    assert_eq!(zip_res.destination_path, zip_out.to_string_lossy());
    assert_eq!(zip_res.extracted_files, 3);
    assert_eq!(zip_res.extracted_dirs, 2);
    assert_eq!(zip_res.skipped_entries, 0);
    assert!(!zip_res.truncated);
    assert_eq!(zip_res.entries.len(), 2);
    assert_eq!(
        fs::read_to_string(zip_out.join("Docs/large.txt")).expect("read large"),
        large_body
    );
    assert_eq!(
        fs::read(zip_out.join("Docs/Sub/empty.txt")).expect("read empty"),
        b""
    );
    assert_eq!(
        fs::read_to_string(zip_out.join("root-note.txt")).expect("read root-note"),
        "top level"
    );

    let tar_out = root.join("tar-out");
    fs::create_dir_all(&tar_out).expect("create tar-out");
    let tar_res = extract_archive(
        tar_gz_path.to_str().expect("utf8 tar.gz"),
        tar_out.to_str().expect("utf8 tar-out"),
        &SystemFsExtractOptionsDto::default(),
        &cancel,
    )
    .expect("extract tar.gz directly");
    assert_eq!(tar_res.extracted_files, 3);
    assert_eq!(
        fs::read_to_string(tar_out.join("Docs/large.txt")).expect("read tar large"),
        large_body
    );

    // 2. subfolder_mode = "auto" creates `<stem>/` for multi-root archive, and stays direct for single-root.
    let auto_multi_out = root.join("auto-multi");
    fs::create_dir_all(&auto_multi_out).expect("create auto-multi");
    let auto_multi_res = extract_archive(
        tar_gz_path.to_str().expect("utf8 tar.gz"),
        auto_multi_out.to_str().expect("utf8 auto-multi"),
        &SystemFsExtractOptionsDto {
            subfolder_mode: Some("auto".to_owned()),
            ..SystemFsExtractOptionsDto::default()
        },
        &cancel,
    )
    .expect("extract multi-root tar.gz with auto subfolder");
    assert_eq!(
        auto_multi_res.destination_path,
        auto_multi_out.join("release").to_string_lossy()
    );
    assert!(auto_multi_out.join("release/root-note.txt").is_file());

    let single_zip = root.join("single.zip");
    let _ = compress_entries(
        &[source_dir.join("Docs").to_string_lossy().into_owned()],
        single_zip.to_str().expect("utf8 single zip"),
        &SystemFsCompressOptionsDto {
            format: Some("zip".to_owned()),
            job_id: None,
        },
        &cancel,
        &mut JobProgress::disabled(),
    )
    .expect("compress single-root zip");
    let auto_single_out = root.join("auto-single");
    fs::create_dir_all(&auto_single_out).expect("create auto-single");
    let auto_single_res = extract_archive(
        single_zip.to_str().expect("utf8 single zip"),
        auto_single_out.to_str().expect("utf8 auto-single"),
        &SystemFsExtractOptionsDto {
            subfolder_mode: Some("auto".to_owned()),
            ..SystemFsExtractOptionsDto::default()
        },
        &cancel,
    )
    .expect("extract single-root zip with auto subfolder");
    assert_eq!(
        auto_single_res.destination_path,
        auto_single_out.to_string_lossy()
    );
    assert!(auto_single_out.join("Docs/large.txt").is_file());

    // 3. Conflict policies: fail (atomic zero-mutation), skip, rename, overwrite.
    let conflict_out = root.join("conflicts");
    fs::create_dir_all(&conflict_out).expect("create conflicts");
    fs::write(conflict_out.join("root-note.txt"), "existing-precious").expect("seed conflict");

    let fail_res = extract_archive(
        zip_path.to_str().expect("utf8 zip"),
        conflict_out.to_str().expect("utf8 conflicts"),
        &SystemFsExtractOptionsDto {
            conflict_policy: Some("fail".to_owned()),
            ..SystemFsExtractOptionsDto::default()
        },
        &cancel,
    );
    assert!(matches!(fail_res, Err(IpcError::SystemFsConflict)));
    assert!(
        fs::symlink_metadata(conflict_out.join("Docs")).is_err(),
        "fail conflict policy must not leave partial extracted directories"
    );

    let skip_res = extract_archive(
        zip_path.to_str().expect("utf8 zip"),
        conflict_out.to_str().expect("utf8 conflicts"),
        &SystemFsExtractOptionsDto {
            conflict_policy: Some("skip".to_owned()),
            ..SystemFsExtractOptionsDto::default()
        },
        &cancel,
    )
    .expect("skip conflict policy succeeds");
    assert_eq!(skip_res.skipped_entries, 1);
    assert_eq!(skip_res.extracted_files, 2);
    assert_eq!(
        fs::read_to_string(conflict_out.join("root-note.txt")).expect("existing preserved"),
        "existing-precious"
    );

    let rename_res = extract_archive(
        zip_path.to_str().expect("utf8 zip"),
        conflict_out.to_str().expect("utf8 conflicts"),
        &SystemFsExtractOptionsDto {
            conflict_policy: Some("rename".to_owned()),
            ..SystemFsExtractOptionsDto::default()
        },
        &cancel,
    )
    .expect("rename conflict policy succeeds");
    assert_eq!(rename_res.extracted_files, 3);
    assert_eq!(
        fs::read_to_string(conflict_out.join("root-note (copy).txt")).expect("renamed copy"),
        "top level"
    );

    let overwrite_res = extract_archive(
        zip_path.to_str().expect("utf8 zip"),
        conflict_out.to_str().expect("utf8 conflicts"),
        &SystemFsExtractOptionsDto {
            conflict_policy: Some("overwrite".to_owned()),
            ..SystemFsExtractOptionsDto::default()
        },
        &cancel,
    )
    .expect("overwrite conflict policy succeeds");
    assert_eq!(overwrite_res.extracted_files, 3);
    assert_eq!(
        fs::read_to_string(conflict_out.join("root-note.txt")).expect("overwritten"),
        "top level"
    );

    // 4. Cancellation stops cleanly without leaving artifacts.
    let cancelled_out = root.join("cancelled");
    fs::create_dir_all(&cancelled_out).expect("create cancelled");
    let cancelled = AtomicBool::new(true);
    let cancel_res = extract_archive(
        zip_path.to_str().expect("utf8 zip"),
        cancelled_out.to_str().expect("utf8 cancelled"),
        &SystemFsExtractOptionsDto::default(),
        &cancelled,
    );
    assert!(matches!(cancel_res, Err(IpcError::SystemFsJobCancelled)));
    assert_eq!(
        fs::read_dir(&cancelled_out)
            .expect("read cancelled")
            .count(),
        0
    );

    // 5. Symlinked archive path or target directory is rejected on Unix.
    #[cfg(unix)]
    {
        let linked_zip = root.join("linked.zip");
        std::os::unix::fs::symlink(&zip_path, &linked_zip).expect("symlink zip");
        assert!(matches!(
            extract_archive(
                linked_zip.to_str().expect("utf8 linked zip"),
                cancelled_out.to_str().expect("utf8 out"),
                &SystemFsExtractOptionsDto::default(),
                &cancel,
            ),
            Err(IpcError::SystemFsInvalidPath)
        ));

        let linked_dir = root.join("linked-dir");
        std::os::unix::fs::symlink(&cancelled_out, &linked_dir).expect("symlink dir");
        assert!(matches!(
            extract_archive(
                zip_path.to_str().expect("utf8 zip"),
                linked_dir.to_str().expect("utf8 linked dir"),
                &SystemFsExtractOptionsDto::default(),
                &cancel,
            ),
            Err(IpcError::SystemFsInvalidPath)
        ));

        // 6. Existing symlinked subdirectory inside targetDir is never traversed under any policy.
        let outside = root.join("outside-escape");
        fs::create_dir_all(&outside).expect("create outside dir");
        for policy in ["fail", "overwrite", "skip", "rename"] {
            let policy_dir = root.join(format!("symlink-sub-{policy}"));
            fs::create_dir_all(&policy_dir).expect("create policy dir");
            std::os::unix::fs::symlink(&outside, policy_dir.join("Docs")).expect("symlink Docs");
            let outcome = extract_archive(
                single_zip.to_str().expect("utf8 single zip"),
                policy_dir.to_str().expect("utf8 policy dir"),
                &SystemFsExtractOptionsDto {
                    conflict_policy: Some(policy.to_owned()),
                    ..SystemFsExtractOptionsDto::default()
                },
                &cancel,
            );
            match policy {
                "fail" | "overwrite" => {
                    assert!(
                        matches!(outcome, Err(IpcError::SystemFsConflict)),
                        "policy `{policy}` must reject symlinked subdirectory collision"
                    );
                }
                "skip" => {
                    let summary = outcome.expect("skip policy skips symlinked dir collision");
                    assert_eq!(summary.extracted_files, 0);
                }
                "rename" => {
                    let summary = outcome.expect("rename policy allocates non-colliding folder");
                    assert!(policy_dir.join("Docs (copy)/large.txt").is_file());
                    assert_eq!(summary.extracted_files, 2);
                }
                _ => {}
            }
            assert_eq!(
                fs::read_dir(&outside).expect("read outside").count(),
                0,
                "policy `{policy}` must never write through symlinked subdirectory into outside dir"
            );
        }
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn job_progress_streams_determinate_copy_skip_move_compress_delete_and_indeterminate_search() {
    use std::sync::Mutex;
    use std::time::Duration;

    use crate::system_fs::dto::{SystemFsJobOperation, SystemFsJobPhase, SystemFsJobProgressDto};
    use crate::system_fs::jobs::JobProgressEmitter;

    let root = unique_temp_dir("job-progress-e2e").expect("temp dir");
    let src_dir = root.join("src");
    let nested_dir = src_dir.join("sub");
    let dst_dir = root.join("dst");
    let outside_dir = root.join("outside");
    fs::create_dir_all(&nested_dir).expect("create nested src");
    fs::create_dir_all(&dst_dir).expect("create dst");
    fs::create_dir_all(&outside_dir).expect("create outside");

    let large_payload = vec![b'x'; 72 * 1024];
    let small_payload = b"hello world".to_vec();
    let large_file = src_dir.join("large.bin");
    let small_file = nested_dir.join("small.txt");
    fs::write(&large_file, &large_payload).expect("write large.bin");
    fs::write(&small_file, &small_payload).expect("write small.txt");
    let outside_secret = outside_dir.join("secret.txt");
    fs::write(&outside_secret, "keep-me").expect("write outside secret");

    #[cfg(unix)]
    let has_symlink = {
        std::os::unix::fs::symlink(&outside_dir, src_dir.join("link-out")).expect("create symlink");
        true
    };
    #[cfg(not(unix))]
    let has_symlink = false;

    let expected_tree_items: u64 = if has_symlink { 5 } else { 4 };
    let expected_tree_bytes =
        u64::try_from(large_payload.len() + small_payload.len()).expect("bytes");
    let cancel = AtomicBool::new(false);

    let make_collector = || -> (Arc<Mutex<Vec<SystemFsJobProgressDto>>>, JobProgressEmitter) {
        let buffer = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&buffer);
        let emitter: JobProgressEmitter = Arc::new(move |event| {
            sink.lock().expect("lock collector").push(event);
        });
        (buffer, emitter)
    };

    // 1. Copy tree: Scanning -> determinate Running with streaming byte chunks -> Completed.
    let (copy_buf, copy_emitter) = make_collector();
    let mut copy_progress = JobProgress::for_test(
        "files-plugin",
        "copy-1",
        SystemFsJobOperation::Copy,
        Duration::ZERO,
        copy_emitter,
    );
    let copy_result = copy_entries(
        &[src_dir.to_string_lossy().into_owned()],
        dst_dir.to_str().expect("utf8 dst"),
        &SystemFsTransferOptionsDto::default(),
        &cancel,
        &mut copy_progress,
    );
    copy_progress.finish(&copy_result);
    assert_eq!(copy_result.expect("copy ok")[0].status, "ok");

    let copy_events = copy_buf.lock().expect("lock copy events").clone();
    assert_eq!(copy_events[0].phase, SystemFsJobPhase::Scanning);
    assert!(copy_events[0].indeterminate);
    assert!(
        copy_events
            .iter()
            .any(|event| event.phase == SystemFsJobPhase::Running
                && !event.indeterminate
                && event.bytes_done > 0
                && event.bytes_done < expected_tree_bytes),
        "copy_entries must stream intermediate determinate byte chunks"
    );
    let copy_last = copy_events.last().expect("copy final");
    assert_eq!(copy_last.phase, SystemFsJobPhase::Completed);
    assert_eq!(copy_last.items_done, expected_tree_items);
    assert_eq!(copy_last.items_total, Some(expected_tree_items));
    assert_eq!(copy_last.bytes_done, expected_tree_bytes);
    assert_eq!(copy_last.bytes_total, Some(expected_tree_bytes));

    // 2. Copy with ConflictPolicy::Skip reconciles uncopied bytes truthfully.
    let skip_dst = root.join("skip-dst");
    fs::create_dir_all(&skip_dst).expect("create skip-dst");
    fs::write(skip_dst.join("small.txt"), "existing").expect("seed collision");
    let (skip_buf, skip_emitter) = make_collector();
    let mut skip_progress = JobProgress::for_test(
        "files-plugin",
        "copy-skip",
        SystemFsJobOperation::Copy,
        Duration::ZERO,
        skip_emitter,
    );
    let skip_result = copy_entries(
        &[
            large_file.to_string_lossy().into_owned(),
            small_file.to_string_lossy().into_owned(),
        ],
        skip_dst.to_str().expect("utf8 skip dst"),
        &SystemFsTransferOptionsDto {
            conflict_policy: Some("skip".to_owned()),
            job_id: Some("copy-skip".to_owned()),
        },
        &cancel,
        &mut skip_progress,
    );
    skip_progress.finish(&skip_result);
    let skip_outcomes = skip_result.expect("skip batch ok");
    assert_eq!(skip_outcomes[0].status, "ok");
    assert_eq!(skip_outcomes[1].status, "skipped");
    let skip_last = skip_buf
        .lock()
        .expect("lock")
        .last()
        .cloned()
        .expect("last");
    assert_eq!(skip_last.phase, SystemFsJobPhase::Completed);
    assert_eq!(skip_last.items_done, 2);
    assert_eq!(skip_last.items_total, Some(2));
    assert_eq!(
        skip_last.bytes_done,
        u64::try_from(large_payload.len()).expect("len")
    );
    assert_eq!(skip_last.bytes_total, Some(skip_last.bytes_done));

    // 3. Same-device move: immediate determinate Running item progress without Scanning walk.
    let move_dst = root.join("move-dst");
    fs::create_dir_all(&move_dst).expect("create move-dst");
    let moved_one = root.join("m1.txt");
    let moved_two = root.join("m2.txt");
    fs::write(&moved_one, "one").expect("write m1");
    fs::write(&moved_two, "two").expect("write m2");
    let (move_buf, move_emitter) = make_collector();
    let mut move_progress = JobProgress::for_test(
        "files-plugin",
        "move-1",
        SystemFsJobOperation::Move,
        Duration::ZERO,
        move_emitter,
    );
    let move_result = move_entries(
        &[
            moved_one.to_string_lossy().into_owned(),
            moved_two.to_string_lossy().into_owned(),
        ],
        move_dst.to_str().expect("utf8 move dst"),
        &SystemFsTransferOptionsDto::default(),
        &cancel,
        &mut move_progress,
    );
    move_progress.finish(&move_result);
    assert_eq!(move_result.expect("move ok").len(), 2);
    let move_events = move_buf.lock().expect("lock").clone();
    assert!(
        move_events
            .iter()
            .all(|event| event.phase != SystemFsJobPhase::Scanning),
        "same-device move must not perform an upfront recursive scan"
    );
    assert_eq!(move_events[0].phase, SystemFsJobPhase::Running);
    assert!(!move_events[0].indeterminate);
    assert_eq!(move_events[0].items_total, Some(2));
    assert_eq!(move_events[0].bytes_total, None);
    let move_last = move_events.last().expect("move final");
    assert_eq!(move_last.phase, SystemFsJobPhase::Completed);
    assert_eq!(move_last.items_done, 2);
    assert_eq!(move_last.items_total, Some(2));

    // 4. Compress (.zip and .tar.gz): Scanning -> determinate Running with streaming chunks -> Completed.
    for (format, file_name) in [("zip", "out.zip"), ("tar.gz", "out.tar.gz")] {
        let (arch_buf, arch_emitter) = make_collector();
        let mut arch_progress = JobProgress::for_test(
            "files-plugin",
            &format!("arch-{format}"),
            SystemFsJobOperation::Compress,
            Duration::ZERO,
            arch_emitter,
        );
        let archive_path = root.join(file_name);
        let arch_result = compress_entries(
            &[src_dir.to_string_lossy().into_owned()],
            archive_path.to_str().expect("utf8 archive"),
            &SystemFsCompressOptionsDto {
                format: Some(format.to_owned()),
                job_id: Some(format!("arch-{format}")),
            },
            &cancel,
            &mut arch_progress,
        );
        arch_progress.finish(&arch_result);
        assert!(arch_result.is_ok(), "compress {format} ok");

        let arch_events = arch_buf.lock().expect("lock").clone();
        assert_eq!(arch_events[0].phase, SystemFsJobPhase::Scanning);
        assert!(
            arch_events
                .iter()
                .any(|event| event.phase == SystemFsJobPhase::Running
                    && event.bytes_done > 0
                    && event.bytes_done < expected_tree_bytes),
            "compress {format} must stream intermediate byte progress"
        );
        let arch_last = arch_events.last().expect("arch final");
        assert_eq!(arch_last.phase, SystemFsJobPhase::Completed);
        assert_eq!(arch_last.items_done, expected_tree_items);
        assert_eq!(arch_last.items_total, Some(expected_tree_items));
        assert_eq!(arch_last.bytes_done, expected_tree_bytes);
        assert_eq!(arch_last.bytes_total, Some(expected_tree_bytes));
    }

    // 5. Search: indeterminate Running streaming scanned entries -> Completed.
    let (search_buf, search_emitter) = make_collector();
    let mut search_progress = JobProgress::for_test(
        "files-plugin",
        "search-1",
        SystemFsJobOperation::Search,
        Duration::ZERO,
        search_emitter,
    );
    let search_result = search_directory(
        src_dir.to_str().expect("utf8 src"),
        &SystemFsSearchOptionsDto {
            query: "small".to_owned(),
            ..SystemFsSearchOptionsDto::default()
        },
        &cancel,
        &mut search_progress,
    );
    search_progress.finish(&search_result);
    assert_eq!(search_result.expect("search ok").len(), 1);
    let search_events = search_buf.lock().expect("lock").clone();
    assert_eq!(search_events[0].phase, SystemFsJobPhase::Running);
    assert!(search_events[0].indeterminate);
    let search_last = search_events.last().expect("search final");
    assert_eq!(search_last.phase, SystemFsJobPhase::Completed);
    assert!(search_last.indeterminate);
    assert_eq!(search_last.items_total, None);
    assert_eq!(search_last.bytes_total, None);
    assert!(
        search_last.items_done >= 2,
        "search must stream scanned item count"
    );

    // 6. Delete permanently: Scanning -> determinate Running -> Completed (symlink target preserved).
    let (del_buf, del_emitter) = make_collector();
    let mut del_progress = JobProgress::for_test(
        "files-plugin",
        "del-1",
        SystemFsJobOperation::Delete,
        Duration::ZERO,
        del_emitter,
    );
    let del_result = delete_permanently(
        &[dst_dir.join("src").to_string_lossy().into_owned()],
        &cancel,
        &mut del_progress,
    );
    del_progress.finish(&del_result);
    assert!(del_result.is_ok(), "delete ok");
    let del_events = del_buf.lock().expect("lock").clone();
    assert_eq!(del_events[0].phase, SystemFsJobPhase::Scanning);
    let del_last = del_events.last().expect("del final");
    assert_eq!(del_last.phase, SystemFsJobPhase::Completed);
    assert!(!del_last.indeterminate);
    assert_eq!(del_last.items_done, expected_tree_items);
    assert_eq!(del_last.items_total, Some(expected_tree_items));
    assert_eq!(del_last.bytes_done, expected_tree_bytes);
    assert_eq!(del_last.bytes_total, Some(expected_tree_bytes));
    assert!(
        outside_secret.is_file(),
        "symlink target outside deleted tree must survive"
    );

    // 7. Cancelled job emits Cancelled terminal progress with sanitized error code.
    let (cancel_buf, cancel_emitter) = make_collector();
    let mut cancel_progress = JobProgress::for_test(
        "files-plugin",
        "copy-cancel",
        SystemFsJobOperation::Copy,
        Duration::ZERO,
        cancel_emitter,
    );
    let pre_cancelled = AtomicBool::new(true);
    let cancelled_result = copy_entries(
        &[large_file.to_string_lossy().into_owned()],
        dst_dir.to_str().expect("utf8 dst"),
        &SystemFsTransferOptionsDto::default(),
        &pre_cancelled,
        &mut cancel_progress,
    );
    cancel_progress.finish(&cancelled_result);
    assert!(matches!(
        cancelled_result,
        Err(IpcError::SystemFsJobCancelled)
    ));
    let cancel_last = cancel_buf
        .lock()
        .expect("lock")
        .last()
        .cloned()
        .expect("cancel final");
    assert_eq!(cancel_last.phase, SystemFsJobPhase::Cancelled);
    assert_eq!(
        cancel_last.error_code.as_deref(),
        Some("system_fs_job_cancelled")
    );

    let _ = fs::remove_dir_all(&root);
}
