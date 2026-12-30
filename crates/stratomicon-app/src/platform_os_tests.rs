// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unit tests for native OS dialog sanitization, clipboard bounds, and platform capabilities.

#[cfg(test)]
use std::fs;
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use super::*;

static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .as_nanos();
    let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "stratomicon-platform-os-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ))
}

#[test]
fn platform_capabilities_cover_windows_linux_android_ios_and_unknown_fallback() {
    for desktop_platform in ["windows", "linux"] {
        let capabilities = capabilities_for_platform(desktop_platform);
        assert_eq!(capabilities.platform(), desktop_platform);
        assert!(capabilities.external_open_supported());
        assert!(capabilities.file_chooser_supported());
        assert!(capabilities.folder_picker_supported());
        assert!(capabilities.reveal_in_explorer_supported());
        assert!(capabilities.ios_architected_untested());
    }

    for mobile_platform in ["android", "ios"] {
        let capabilities = capabilities_for_platform(mobile_platform);
        assert_eq!(capabilities.platform(), mobile_platform);
        assert!(capabilities.external_open_supported());
        assert!(capabilities.file_chooser_supported());
        assert!(!capabilities.folder_picker_supported());
        assert!(!capabilities.reveal_in_explorer_supported());
        assert!(capabilities.ios_architected_untested());
    }

    let fallback = capabilities_for_platform("unknown");
    assert_eq!(fallback.platform(), "unknown");
    assert!(!fallback.external_open_supported());
    assert!(!fallback.file_chooser_supported());
    assert!(!fallback.folder_picker_supported());
    assert!(!fallback.reveal_in_explorer_supported());
    assert!(!fallback.vault_watcher_supported());
    assert!(fallback.ios_architected_untested());

    let current = current_platform_capabilities();
    let serialized = serde_json::to_value(current).expect("capabilities must serialize");
    assert_eq!(
        serialized["platform"],
        Value::String(current.platform().into())
    );
    assert_eq!(
        serialized["externalOpenSupported"],
        Value::Bool(current.external_open_supported())
    );
    assert_eq!(
        serialized["fileChooserSupported"],
        Value::Bool(current.file_chooser_supported())
    );
    assert_eq!(
        serialized["folderPickerSupported"],
        Value::Bool(current.folder_picker_supported())
    );
    assert_eq!(
        serialized["iosArchitectedUntested"],
        Value::Bool(current.ios_architected_untested())
    );
    assert_eq!(
        serialized["revealInExplorerSupported"],
        Value::Bool(current.reveal_in_explorer_supported())
    );
    assert_eq!(
        serialized["vaultWatcherSupported"],
        Value::Bool(current.vault_watcher_supported())
    );
}

#[test]
fn sanitize_dialog_title_strips_controls_bidi_and_clamps_utf8_boundaries() {
    assert_eq!(sanitize_dialog_title(None), None);
    assert_eq!(sanitize_dialog_title(Some("")), None);
    assert_eq!(sanitize_dialog_title(Some("   \t\r\n\0  ")), None);
    assert_eq!(
        sanitize_dialog_title(Some("  Select vault\x1b\u{009B}\u{202E}\u{2066}\u{061C}  ")),
        Some("Select vault".to_owned())
    );

    let exact_limit = "a".repeat(MAX_DIALOG_TITLE_BYTES);
    assert_eq!(
        sanitize_dialog_title(Some(&exact_limit)).as_deref(),
        Some(exact_limit.as_str())
    );

    let over_limit = "a".repeat(MAX_DIALOG_TITLE_BYTES + 25);
    let clamped_ascii = sanitize_dialog_title(Some(&over_limit)).expect("clamped title");
    assert_eq!(clamped_ascii.len(), MAX_DIALOG_TITLE_BYTES);

    // Two-byte UTF-8 character (`é`) repeated past the byte cap must clamp cleanly on char boundary.
    let multibyte = "é".repeat(MAX_DIALOG_TITLE_BYTES);
    let clamped_utf8 = sanitize_dialog_title(Some(&multibyte)).expect("clamped utf8 title");
    assert!(clamped_utf8.len() <= MAX_DIALOG_TITLE_BYTES);
    assert!(clamped_utf8.len() >= MAX_DIALOG_TITLE_BYTES - 1);
}

#[test]
fn sanitize_initial_directory_validates_existence_type_controls_and_traversal() {
    let workspace = unique_temp_dir("init-dir");
    let existing_dir = workspace.join("vault");
    let regular_file = workspace.join("note.nom");
    fs::create_dir_all(&existing_dir).expect("create test directory");
    fs::write(&regular_file, "document \"doc-1\" {}").expect("create test file");

    assert_eq!(sanitize_initial_directory(None), None);
    assert_eq!(sanitize_initial_directory(Some("")), None);
    assert_eq!(sanitize_initial_directory(Some("   ")), None);

    let valid_str = existing_dir.to_str().expect("utf8 dir path");
    assert_eq!(
        sanitize_initial_directory(Some(&format!("  {valid_str}  "))),
        Some(existing_dir.clone())
    );

    let file_str = regular_file.to_str().expect("utf8 file path");
    assert_eq!(
        sanitize_initial_directory(Some(file_str)),
        None,
        "regular file must not pass as initial directory"
    );

    let missing = workspace.join("does-not-exist");
    assert_eq!(
        sanitize_initial_directory(missing.to_str()),
        None,
        "non-existent directory must be rejected"
    );

    let traversal = format!("{valid_str}/../vault");
    assert_eq!(
        sanitize_initial_directory(Some(&traversal)),
        None,
        "parent traversal must be rejected"
    );

    for injected in [
        format!("{valid_str}\0"),
        format!("{valid_str}\n"),
        format!("{valid_str}\u{202E}"),
        "a".repeat(MAX_INITIAL_DIRECTORY_BYTES + 1),
    ] {
        assert_eq!(
            sanitize_initial_directory(Some(&injected)),
            None,
            "injected or oversized initial directory must be rejected"
        );
    }

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn sanitize_default_file_name_enforces_path_bounds_and_injection_rules() {
    assert_eq!(sanitize_default_file_name(None), None);
    assert_eq!(sanitize_default_file_name(Some("")), None);
    assert_eq!(sanitize_default_file_name(Some("   ")), None);

    assert_eq!(
        sanitize_default_file_name(Some("  Quarterly Report.nom  ")),
        Some("Quarterly Report.nom".to_owned())
    );
    assert_eq!(
        sanitize_default_file_name(Some("archive.tar.gz")),
        Some("archive.tar.gz".to_owned())
    );
    assert_eq!(
        sanitize_default_file_name(Some(".env")),
        Some(".env".to_owned())
    );

    let max_len_name = "a".repeat(MAX_DEFAULT_FILE_NAME_BYTES);
    assert_eq!(
        sanitize_default_file_name(Some(&max_len_name)).as_deref(),
        Some(max_len_name.as_str())
    );
    let over_len_name = "a".repeat(MAX_DEFAULT_FILE_NAME_BYTES + 1);
    assert_eq!(sanitize_default_file_name(Some(&over_len_name)), None);

    let rejected = [
        ".",
        "..",
        "../secret.nom",
        "notes/child.nom",
        "notes\\child.nom",
        "C:evil.nom",
        "note.nom:ads",
        "trailing.",
        "a..b.nom",
        "encoded%2Fslash.nom",
        "encoded%2fslash.nom",
        "encoded%5Cslash.nom",
        "encoded%00nul.nom",
        "nul\0byte.nom",
        "newline\nfile.nom",
        "trailing-newline.nom\n",
        "trailing-cr.nom\r",
        "ansi\x1bfile.nom",
        "bidi\u{202E}txt.exe",
        "bidi\u{200F}file.nom",
    ];
    for candidate in rejected {
        assert_eq!(
            sanitize_default_file_name(Some(candidate)),
            None,
            "expected rejection for default file name `{candidate:?}`"
        );
    }
}

#[test]
fn sanitize_file_filters_bounds_counts_normalizes_extensions_and_skips_invalid_entries() {
    let input = vec![
        FilePickerFilterDto {
            extensions: vec![
                ".NOM".into(),
                "nom".into(),
                "txt".into(),
                "my-ext_1".into(),
                String::new(),
                ".".into(),
                "..nom".into(),
                "bad/ext".into(),
                "bad ext".into(),
                "*.pdf".into(),
                "a".repeat(MAX_EXTENSION_BYTES),
                "b".repeat(MAX_EXTENSION_BYTES + 1),
            ],
            name: "  Stratomicon\x1b Notes \u{202E} ".into(),
        },
        FilePickerFilterDto {
            extensions: vec!["pdf".into()],
            name: "   \0\n ".into(),
        },
        FilePickerFilterDto {
            extensions: vec!["../bad".into(), String::new()],
            name: "All invalid".into(),
        },
    ];

    let sanitized = sanitize_file_filters(&input);
    assert_eq!(
        sanitized.len(),
        1,
        "empty-label and empty-ext filters must drop"
    );
    assert_eq!(sanitized[0].name, "Stratomicon Notes");
    assert_eq!(
        sanitized[0].extensions,
        vec![
            "nom".to_owned(),
            "txt".to_owned(),
            "my-ext_1".to_owned(),
            "a".repeat(MAX_EXTENSION_BYTES),
        ]
    );

    let excessive_extensions: Vec<String> = (0..(MAX_EXTENSIONS_PER_FILTER + 10))
        .map(|index| format!("ext{index}"))
        .collect();
    let excessive_filters: Vec<FilePickerFilterDto> = (0..(MAX_FILE_FILTERS + 10))
        .map(|index| FilePickerFilterDto {
            extensions: excessive_extensions.clone(),
            name: format!("Group {index}"),
        })
        .collect();
    let bounded = sanitize_file_filters(&excessive_filters);
    assert_eq!(bounded.len(), MAX_FILE_FILTERS);
    assert_eq!(bounded[0].extensions.len(), MAX_EXTENSIONS_PER_FILTER);
}

#[test]
fn normalize_dialog_file_path_handles_local_paths_file_urls_android_saf_and_rejections() {
    #[cfg(windows)]
    let (sample_local_path, sample_file_url, injected_raw, bidi_raw) = (
        r"C:\Users\alice\vault\Welcome.nom",
        "file:///C:/Users/alice/vault/Welcome.nom",
        "C:\\tmp\\evil\0path.nom",
        "C:\\tmp\\evil\u{202E}nom.exe",
    );
    #[cfg(not(windows))]
    let (sample_local_path, sample_file_url, injected_raw, bidi_raw) = (
        "/tmp/stratomicon-vault/Welcome.nom",
        "file:///tmp/stratomicon-vault/Welcome.nom",
        "/tmp/evil\0path.nom",
        "/tmp/evil\u{202E}nom.exe",
    );

    let local = FilePath::from(PathBuf::from(sample_local_path));
    assert_eq!(
        normalize_dialog_file_path(local).as_deref(),
        Some(sample_local_path)
    );

    let file_url = FilePath::from_str(sample_file_url).expect("file url parse");
    assert_eq!(
        normalize_dialog_file_path(file_url).as_deref(),
        Some(sample_local_path)
    );

    let saf_uri = FilePath::from_str(
        "content://com.android.externalstorage.documents/document/primary%3ADocuments%2FWelcome.nom",
    )
    .expect("content uri parse");
    assert_eq!(
        normalize_dialog_file_path(saf_uri).as_deref(),
        Some(
            "content://com.android.externalstorage.documents/document/primary%3ADocuments%2FWelcome.nom"
        )
    );

    let empty_path = FilePath::from(PathBuf::from("   "));
    assert_eq!(normalize_dialog_file_path(empty_path), None);

    let injected_path = FilePath::from(PathBuf::from(injected_raw));
    assert_eq!(normalize_dialog_file_path(injected_path), None);

    let bidi_path = FilePath::from(PathBuf::from(bidi_raw));
    assert_eq!(normalize_dialog_file_path(bidi_path), None);

    for rejected_url in [
        "javascript:alert(1)",
        "https://example.com/file.nom",
        "http://127.0.0.1/file.nom",
        "content:///missing-authority/doc/1",
        "content://user:pass@com.android.providers/doc/1",
    ] {
        let parsed = FilePath::from_str(rejected_url).expect("from_str is infallible");
        assert_eq!(
            normalize_dialog_file_path(parsed),
            None,
            "disallowed dialog URI `{rejected_url}` must be rejected"
        );
    }
}

#[test]
fn validate_local_open_path_accepts_clean_paths_and_rejects_injected_or_oversized_paths() {
    #[cfg(windows)]
    let (clean_path, nul_path, bidi_path, dash_file, dash_dir, traversal_path, oversized) = (
        r"C:\Users\alice\vault\paper.pdf",
        "C:\\tmp\\bad\0file.pdf",
        "C:\\tmp\\bad\u{202E}file.pdf",
        r"C:\tmp\-flag.pdf",
        r"C:\tmp\-dir\paper.pdf",
        r"C:\tmp\..\Windows\win.ini",
        format!(r"C:\{}", "a".repeat(MAX_PICKED_PATH_BYTES - 2)),
    );
    #[cfg(not(windows))]
    let (clean_path, nul_path, bidi_path, dash_file, dash_dir, traversal_path, oversized) = (
        "/home/stefan/vault/paper.pdf",
        "/tmp/bad\0file.pdf",
        "/tmp/bad\u{202E}file.pdf",
        "/tmp/-flag.pdf",
        "/tmp/-dir/paper.pdf",
        "/tmp/../etc/passwd",
        format!("/{}", "a".repeat(MAX_PICKED_PATH_BYTES)),
    );

    assert_eq!(oversized.len(), MAX_PICKED_PATH_BYTES + 1);
    assert_eq!(
        validate_local_open_path(Path::new(clean_path)).expect("clean path"),
        clean_path
    );
    for rejected in [
        "",
        "relative/paper.pdf",
        "-flag.pdf",
        nul_path,
        bidi_path,
        dash_file,
        dash_dir,
        traversal_path,
        oversized.as_str(),
    ] {
        assert!(
            matches!(
                validate_local_open_path(Path::new(rejected)),
                Err(IpcError::ExternalOpenFailed)
            ),
            "expected ExternalOpenFailed for `{rejected}`"
        );
    }
}

#[test]
fn simplify_windows_verbatim_path_strips_short_drive_and_unc_prefixes_only() {
    let drive_simplified = simplify_windows_verbatim_path_str(r"\\?\C:\Users\Alice\paper.pdf");
    assert_eq!(drive_simplified.as_ref(), r"C:\Users\Alice\paper.pdf");
    assert!(matches!(drive_simplified, Cow::Borrowed(_)));

    assert_eq!(
        simplify_windows_verbatim_path_str(r"\\?\c:\Users\Alice\paper.pdf").as_ref(),
        r"c:\Users\Alice\paper.pdf"
    );

    let unc_simplified = simplify_windows_verbatim_path_str(r"\\?\UNC\server\share\paper.pdf");
    assert_eq!(unc_simplified.as_ref(), r"\\server\share\paper.pdf");
    assert!(matches!(unc_simplified, Cow::Owned(_)));

    assert_eq!(
        simplify_windows_verbatim_path_str(r"\\?\unc\server\share\paper.pdf").as_ref(),
        r"\\server\share\paper.pdf"
    );
    assert_eq!(
        simplify_windows_verbatim_path_str(r"\\?\UNC\").as_ref(),
        r"\\?\UNC\"
    );

    let max_short_drive = format!(r"\\?\C:\{}", "a".repeat(WINDOWS_MAX_PATH_BYTES - 4));
    assert_eq!(
        simplify_windows_verbatim_path_str(&max_short_drive).as_ref(),
        format!(r"C:\{}", "a".repeat(WINDOWS_MAX_PATH_BYTES - 4))
    );

    let long_drive = format!(r"\\?\C:\{}", "a".repeat(WINDOWS_MAX_PATH_BYTES - 3));
    assert_eq!(
        simplify_windows_verbatim_path_str(&long_drive).as_ref(),
        long_drive.as_str()
    );

    assert_eq!(
        simplify_windows_verbatim_path_str(r"\\?\Volume{01234567}\paper.pdf").as_ref(),
        r"\\?\Volume{01234567}\paper.pdf"
    );
    assert_eq!(
        simplify_windows_verbatim_path_str("/tmp/paper.pdf").as_ref(),
        "/tmp/paper.pdf"
    );
}

#[test]
fn file_picker_options_dto_round_trips_camel_case_json() {
    let raw_json = r#"{
        "defaultFileName": "Report.nom",
        "filters": [{ "extensions": [".nom", "txt"], "name": "Nom documents" }],
        "initialPath": "/home/stefan/vault",
        "title": "Select note"
    }"#;
    let decoded: FilePickerOptionsDto =
        serde_json::from_str(raw_json).expect("FilePickerOptionsDto must deserialize");
    assert_eq!(decoded.default_file_name.as_deref(), Some("Report.nom"));
    assert_eq!(decoded.title.as_deref(), Some("Select note"));
    assert_eq!(decoded.initial_path.as_deref(), Some("/home/stefan/vault"));
    assert_eq!(decoded.filters.len(), 1);
    assert_eq!(decoded.filters[0].name, "Nom documents");
    assert_eq!(decoded.filters[0].extensions, vec![".nom", "txt"]);

    let empty: FilePickerOptionsDto =
        serde_json::from_str("{}").expect("empty object must deserialize with defaults");
    assert_eq!(empty, FilePickerOptionsDto::default());
}

#[test]
fn validate_clipboard_text_accepts_verbatim_code_and_rejects_oversized_or_nul() {
    assert_eq!(validate_clipboard_text("").expect("empty text"), "");
    let multiline_code =
        "fn main() {\r\n\tprintln!(\"[[4wElC0mE1a]] \u{200E} Hello, Stratomicon!\");\r\n}\n";
    assert_eq!(
        validate_clipboard_text(multiline_code).expect("multiline source code"),
        multiline_code
    );

    let below_limit = "x".repeat(MAX_CLIPBOARD_TEXT_BYTES - 1);
    assert_eq!(
        validate_clipboard_text(&below_limit).expect("below limit must pass"),
        below_limit.as_str()
    );
    let exact_limit = "x".repeat(MAX_CLIPBOARD_TEXT_BYTES);
    assert_eq!(
        validate_clipboard_text(&exact_limit).expect("exact limit must pass"),
        exact_limit.as_str()
    );
    // 2-byte UTF-8 scalar repeating exactly 1 MiB passes; adding one more crosses 1 MiB.
    let exact_utf8_limit = "é".repeat(MAX_CLIPBOARD_TEXT_BYTES / 2);
    assert_eq!(exact_utf8_limit.len(), MAX_CLIPBOARD_TEXT_BYTES);
    assert_eq!(
        validate_clipboard_text(&exact_utf8_limit).expect("exact multibyte UTF-8 limit"),
        exact_utf8_limit.as_str()
    );
    let over_utf8_limit = format!("{exact_utf8_limit}é");
    assert_eq!(
        validate_clipboard_text(&over_utf8_limit)
            .expect_err("multibyte UTF-8 over 1 MiB must fail")
            .code(),
        "clipboard_text_too_large"
    );

    let over_limit = "x".repeat(MAX_CLIPBOARD_TEXT_BYTES + 1);
    assert_eq!(
        validate_clipboard_text(&over_limit)
            .expect_err("oversized must fail")
            .code(),
        "clipboard_text_too_large"
    );
    // Size bound takes precedence over NUL scan to avoid scanning arbitrarily large payloads.
    let oversized_with_nul = format!("\0{}", "x".repeat(MAX_CLIPBOARD_TEXT_BYTES));
    assert_eq!(
        validate_clipboard_text(&oversized_with_nul)
            .expect_err("oversized payload with NUL must report size limit first")
            .code(),
        "clipboard_text_too_large"
    );

    for invalid in ["\0", "\0leading", "hello\0world", "trailing\0"] {
        assert_eq!(
            validate_clipboard_text(invalid)
                .expect_err("embedded NUL byte must fail")
                .code(),
            "invalid_clipboard_text"
        );
    }
}

#[test]
fn simplify_windows_verbatim_path_does_not_strip_prefix_from_forward_slash_or_traversal_paths() {
    for bypassed in [
        r"\\?\C:\tmp/../Windows/win.ini",
        r"\\?\C:\tmp/-flag.pdf",
        r"\\?\UNC\server\share\vault/../../secret.pdf",
    ] {
        assert_eq!(
            simplify_windows_verbatim_path_str(bypassed).as_ref(),
            bypassed,
            "malformed verbatim path with forward slashes must not have \\\\?\\ stripped: `{bypassed}`"
        );
        assert!(
            matches!(
                validate_windows_verbatim_open_path_str(bypassed),
                Err(IpcError::ExternalOpenFailed)
            ),
            "verbatim validator must reject `{bypassed}`"
        );
    }
    for clean_verbatim in [
        r"\\?\C:\Users\Alice\paper.pdf",
        r"\\?\UNC\server\share\paper.pdf",
    ] {
        assert!(
            validate_windows_verbatim_open_path_str(clean_verbatim).is_ok(),
            "clean Windows verbatim path must pass validation: `{clean_verbatim}`"
        );
    }
    for backslash_bypass in [
        r"\\?\C:\tmp\..\Windows\win.ini",
        r"\\?\C:\tmp\-flag.pdf",
        r"\\?\UNC\server\share\..\secret.pdf",
    ] {
        assert!(
            matches!(
                validate_windows_verbatim_open_path_str(backslash_bypass),
                Err(IpcError::ExternalOpenFailed)
            ),
            "verbatim validator must reject backslash traversal/dash: `{backslash_bypass}`"
        );
        assert_eq!(
            simplify_windows_verbatim_path_str(backslash_bypass).as_ref(),
            backslash_bypass,
            "malformed backslash verbatim path must not be simplified: `{backslash_bypass}`"
        );
    }
}

#[cfg(windows)]
#[test]
fn validate_local_open_path_rejects_forward_slash_traversal_and_dash_under_windows_verbatim_prefix()
{
    for bypassed in [
        r"\\?\C:\tmp/../Windows/win.ini",
        r"\\?\C:\tmp/-flag.pdf",
        r"\\?\C:\tmp\..\Windows\win.ini",
        r"\\?\UNC\server\share\vault/../../secret.pdf",
    ] {
        assert!(
            matches!(
                validate_local_open_path(Path::new(bypassed)),
                Err(IpcError::ExternalOpenFailed)
            ),
            "verbatim path with forward-slash traversal or dash segment must be rejected: `{bypassed}`"
        );
    }
}

#[cfg(unix)]
#[test]
fn normalize_dialog_file_path_rejects_non_utf8_paths_without_lossy_corruption() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let invalid_utf8 = PathBuf::from(OsString::from_vec(b"/tmp/notes_\xff.nom".to_vec()));
    assert_eq!(
        normalize_dialog_file_path(FilePath::from(invalid_utf8)),
        None,
        "non-UTF-8 OS path must be rejected rather than corrupted with U+FFFD"
    );

    let invalid_file_url = FilePath::from_str("file:///tmp/notes_%FF.nom").expect("file url");
    assert_eq!(
        normalize_dialog_file_path(invalid_file_url),
        None,
        "file:// URL decoding to non-UTF-8 bytes must be rejected"
    );
}

#[test]
fn validate_external_http_url_and_inline_local_path_resolution_enforce_safety() {
    assert_eq!(
        validate_external_http_url("https://example.com/docs?a=1#top").expect("valid https url"),
        "https://example.com/docs?a=1#top"
    );
    assert_eq!(
        validate_external_http_url("http://127.0.0.1:8080/status").expect("valid http url"),
        "http://127.0.0.1:8080/status"
    );
    for invalid_url in [
        "",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "https://user:pass@example.com",
        "https://example.com/bad\u{202E}url",
        "https://example.com/has space",
    ] {
        assert!(
            matches!(
                validate_external_http_url(invalid_url),
                Err(IpcError::ExternalOpenFailed)
            ),
            "expected ExternalOpenFailed for `{invalid_url}`"
        );
    }

    #[cfg(windows)]
    let (home_dir, direct_path, file_uri, expected_file_uri, expected_tilde) = (
        PathBuf::from(r"C:\Users\Alice"),
        r"C:\Users\Alice\Notes",
        "file:///C:/Users/Alice/My%20Docs",
        PathBuf::from("C:/Users/Alice/My Docs"),
        PathBuf::from(r"C:\Users\Alice").join("Documents/Spec"),
    );
    #[cfg(not(windows))]
    let (home_dir, direct_path, file_uri, expected_file_uri, expected_tilde) = (
        PathBuf::from("/home/alice"),
        "/home/alice/Notes",
        "file:///home/alice/My%20Docs",
        PathBuf::from("/home/alice/My Docs"),
        PathBuf::from("/home/alice/Documents/Spec"),
    );

    assert_eq!(
        resolve_inline_local_path_with_home(direct_path, Some(&home_dir)).expect("direct path"),
        PathBuf::from(direct_path)
    );
    assert_eq!(
        resolve_inline_local_path_with_home(file_uri, Some(&home_dir)).expect("file uri"),
        expected_file_uri
    );
    assert_eq!(
        resolve_inline_local_path_with_home("~", Some(&home_dir)).expect("home root"),
        home_dir
    );
    assert_eq!(
        resolve_inline_local_path_with_home("~/", Some(&home_dir)).expect("home trailing slash"),
        home_dir
    );
    assert_eq!(
        resolve_inline_local_path_with_home("~/Documents/Spec", Some(&home_dir))
            .expect("tilde path"),
        expected_tilde
    );
    assert!(matches!(
        resolve_inline_local_path_with_home("~/Documents/Spec", None),
        Err(IpcError::ExternalOpenFailed)
    ));

    for invalid_local in [
        "",
        "relative/path",
        "/home/../etc/passwd",
        "~/../etc/passwd",
        "~//etc/passwd",
        "~\\\\\\server\\share",
        "~/C:/Windows",
        "~\\C:\\Windows",
        "//server/share",
        "file://evil.example/share",
        "file:///home/%2e%2e/secret",
        "/tmp/-flag-dir",
        "https://example.com",
    ] {
        assert!(
            matches!(
                resolve_inline_local_path_with_home(invalid_local, Some(&home_dir)),
                Err(IpcError::ExternalOpenFailed)
            ),
            "expected ExternalOpenFailed for local path `{invalid_local}`"
        );
    }
}

#[test]
fn encode_posix_file_uri_bytes_percent_encodes_reserved_and_utf8_bytes_and_rejects_invalid() {
    assert_eq!(
        encode_posix_file_uri_bytes(b"/home/alice/notes/Report.nom").as_deref(),
        Some("file:///home/alice/notes/Report.nom")
    );
    assert_eq!(
        encode_posix_file_uri_bytes("/home/alice/My Notes/100% #1?a&Ü.nom".as_bytes()).as_deref(),
        Some("file:///home/alice/My%20Notes/100%25%20%231%3Fa%26%C3%9C.nom")
    );
    for invalid in [
        b"".as_slice(),
        b"relative/path.nom".as_slice(),
        b"/bad\0path.nom".as_slice(),
    ] {
        assert_eq!(
            encode_posix_file_uri_bytes(invalid),
            None,
            "invalid POSIX path `{invalid:?}` must not produce a file:// URI"
        );
    }
}

#[cfg(not(target_os = "android"))]
#[test]
fn desktop_clipboard_state_starts_empty_and_cleanup_is_idempotent() {
    let state = DesktopClipboardState::new();
    state.cleanup();
    state.cleanup();
}

#[test]
fn clipboard_snapshot_builders_enforce_bounds_sanitization_and_deterministic_fingerprints() {
    let empty_a = build_empty_clipboard_snapshot();
    let empty_b = build_empty_clipboard_snapshot();
    assert_eq!(empty_a.kind, "empty");
    assert_eq!(empty_a.item_count, 0);
    assert_eq!(empty_a.byte_length, 0);
    assert_eq!(empty_a.fingerprint, empty_b.fingerprint);
    assert_eq!(empty_a.fingerprint.len(), 64);

    let text_snap = build_text_clipboard_snapshot("Hello\nWorld".to_owned()).expect("valid text");
    assert_eq!(text_snap.kind, "text");
    assert_eq!(text_snap.item_count, 1);
    assert_eq!(text_snap.byte_length, 11);
    assert_eq!(text_snap.text.as_deref(), Some("Hello\nWorld"));
    assert_ne!(text_snap.fingerprint, empty_a.fingerprint);
    let fp = clipboard_snapshot_to_fingerprint(&text_snap);
    assert_eq!(fp.kind, "text");
    assert_eq!(fp.fingerprint, text_snap.fingerprint);
    assert_eq!(fp.byte_length, 11);

    // Empty string maps cleanly to empty snapshot.
    let empty_from_text = build_text_clipboard_snapshot(String::new()).expect("empty text");
    assert_eq!(empty_from_text.kind, "empty");

    // NUL byte and >1 MiB text are rejected fail-closed.
    assert!(matches!(
        build_text_clipboard_snapshot("bad\0text".to_owned()),
        Err(IpcError::InvalidClipboardText)
    ));
    assert!(matches!(
        build_text_clipboard_snapshot("a".repeat(MAX_CLIPBOARD_TEXT_BYTES + 1)),
        Err(IpcError::ClipboardTextTooLarge)
    ));

    // File list snapshots sanitize invalid entries and cap at MAX_CLIPBOARD_PATHS.
    #[cfg(windows)]
    let (valid_a, valid_b, bad_nul) = (
        PathBuf::from(r"C:\Users\alice\one.txt"),
        PathBuf::from(r"C:\Users\alice\two.png"),
        PathBuf::from("C:\\Users\\alice\\bad\0.txt"),
    );
    #[cfg(not(windows))]
    let (valid_a, valid_b, bad_nul) = (
        PathBuf::from("/home/alice/one.txt"),
        PathBuf::from("/home/alice/two.png"),
        PathBuf::from("/home/alice/bad\0.txt"),
    );
    let files_snap = build_files_clipboard_snapshot(&[valid_a.clone(), bad_nul, valid_b.clone()])
        .expect("valid file list snapshot");
    assert_eq!(files_snap.kind, "files");
    assert_eq!(files_snap.item_count, 2);
    assert_eq!(files_snap.paths.as_ref().map(Vec::len), Some(2));
    assert_ne!(files_snap.fingerprint, text_snap.fingerprint);

    let many_paths = vec![valid_a; MAX_CLIPBOARD_PATHS + 10];
    let capped = build_files_clipboard_snapshot(&many_paths).expect("capped file list");
    assert_eq!(capped.item_count, MAX_CLIPBOARD_PATHS);
}

#[test]
fn validate_clipboard_file_paths_enforces_bounds_absolute_paths_traversal_and_controls() {
    #[cfg(windows)]
    let (
        valid_a,
        valid_dash,
        nul_path,
        c1_path,
        bidi_path,
        traversal_slash,
        traversal_back,
        oversized,
    ) = (
        r"C:\Users\alice\docs\report.pdf".to_owned(),
        r"C:\Users\alice\docs\-draft.txt".to_owned(),
        "C:\\Users\\alice\\bad\0file.txt".to_owned(),
        "C:\\Users\\alice\\bad\u{0085}file.txt".to_owned(),
        "C:\\Users\\alice\\bad\u{202E}file.txt".to_owned(),
        r"C:\Users\alice/../secret.txt".to_owned(),
        r"C:\Users\alice\..\secret.txt".to_owned(),
        format!(r"C:\{}", "a".repeat(MAX_PICKED_PATH_BYTES - 2)),
    );
    #[cfg(not(windows))]
    let (
        valid_a,
        valid_dash,
        nul_path,
        c1_path,
        bidi_path,
        traversal_slash,
        traversal_back,
        oversized,
    ) = (
        "/home/alice/docs/report.pdf".to_owned(),
        "/home/alice/docs/-draft.txt".to_owned(),
        "/home/alice/bad\0file.txt".to_owned(),
        "/home/alice/bad\u{0085}file.txt".to_owned(),
        "/home/alice/bad\u{202E}file.txt".to_owned(),
        "/home/alice/../secret.txt".to_owned(),
        "/home/alice\\..\\secret.txt".to_owned(),
        format!("/{}", "a".repeat(MAX_PICKED_PATH_BYTES)),
    );

    assert_eq!(oversized.len(), MAX_PICKED_PATH_BYTES + 1);
    #[cfg(windows)]
    let (exact_limit, multibyte_over_limit) = (
        format!(r"C:\{}", "a".repeat(MAX_PICKED_PATH_BYTES - 3)),
        format!(r"C:\{}", "é".repeat(MAX_PICKED_PATH_BYTES / 2)),
    );
    #[cfg(not(windows))]
    let (exact_limit, multibyte_over_limit) = (
        format!("/{}", "a".repeat(MAX_PICKED_PATH_BYTES - 1)),
        format!("/{}", "é".repeat(MAX_PICKED_PATH_BYTES / 2)),
    );
    assert_eq!(exact_limit.len(), MAX_PICKED_PATH_BYTES);
    assert!(multibyte_over_limit.len() > MAX_PICKED_PATH_BYTES);
    assert!(
        validate_clipboard_file_paths(&[exact_limit]).is_ok(),
        "exact MAX_PICKED_PATH_BYTES path must pass"
    );
    assert_eq!(
        validate_clipboard_file_paths(&[multibyte_over_limit])
            .expect_err("multibyte UTF-8 path exceeding MAX_PICKED_PATH_BYTES must fail")
            .code(),
        "invalid_clipboard_files"
    );
    let validated = validate_clipboard_file_paths(&[valid_a.clone(), valid_dash.clone()])
        .expect("valid absolute local paths including leading-dash filename must pass");
    assert_eq!(
        validated,
        vec![PathBuf::from(&valid_a), PathBuf::from(&valid_dash)]
    );

    let max_batch = vec![valid_a.clone(); MAX_CLIPBOARD_PATHS];
    assert_eq!(
        validate_clipboard_file_paths(&max_batch)
            .expect("exact MAX_CLIPBOARD_PATHS must pass")
            .len(),
        MAX_CLIPBOARD_PATHS
    );

    assert_eq!(
        validate_clipboard_file_paths(&[])
            .expect_err("empty list must fail")
            .code(),
        "invalid_clipboard_files"
    );
    let over_batch = vec![valid_a.clone(); MAX_CLIPBOARD_PATHS + 1];
    assert_eq!(
        validate_clipboard_file_paths(&over_batch)
            .expect_err("list exceeding MAX_CLIPBOARD_PATHS must fail")
            .code(),
        "invalid_clipboard_files"
    );

    for invalid in [
        String::new(),
        "   ".to_owned(),
        "relative/file.txt".to_owned(),
        "./file.txt".to_owned(),
        "file:///tmp/file.txt".to_owned(),
        "https://example.com/file.txt".to_owned(),
        "//server/share/file.txt".to_owned(),
        r"\\.\pipe\stratomicon".to_owned(),
        r"\\?\GLOBALROOT\Device\Harddisk0".to_owned(),
        r"\\?\C:\tmp/../secret.txt".to_owned(),
        nul_path,
        c1_path,
        bidi_path,
        traversal_slash,
        traversal_back,
        oversized,
    ] {
        assert_eq!(
            validate_clipboard_file_paths(&[valid_a.clone(), invalid.clone()])
                .expect_err(&format!("invalid path `{invalid:?}` must fail whole batch"))
                .code(),
            "invalid_clipboard_files"
        );
    }
}

#[cfg(not(target_os = "android"))]
#[test]
fn desktop_clipboard_state_write_files_rejects_empty_oversized_and_missing_paths() {
    let workspace = unique_temp_dir("clipboard-write-files");
    fs::create_dir_all(&workspace).expect("create workspace dir");
    let existing_file = workspace.join("existing.txt");
    fs::write(&existing_file, "hello").expect("create existing file");
    let missing_file = workspace.join("missing.txt");

    let state = DesktopClipboardState::new();
    assert_eq!(
        state
            .write_files(&[])
            .expect_err("empty slice must fail")
            .code(),
        "invalid_clipboard_files"
    );
    let too_many = vec![existing_file.clone(); MAX_CLIPBOARD_PATHS + 1];
    assert_eq!(
        state
            .write_files(&too_many)
            .expect_err("oversized slice must fail")
            .code(),
        "invalid_clipboard_files"
    );
    assert_eq!(
        state
            .write_files(&[existing_file, missing_file])
            .expect_err("batch containing a missing path must fail closed")
            .code(),
        "invalid_clipboard_files"
    );

    state.cleanup();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn resolve_windows_default_open_target_simplifies_safe_short_verbatim_paths_only() {
    assert_eq!(
        resolve_windows_default_open_target(Path::new(r"\\?\C:\Users\Alice\paper.pdf")),
        r"C:\Users\Alice\paper.pdf"
    );
    assert_eq!(
        resolve_windows_default_open_target(Path::new(r"\\?\UNC\server\share\paper.pdf")),
        r"\\server\share\paper.pdf"
    );

    let long_verbatim = format!(r"\\?\C:\{}\paper.pdf", "a".repeat(260));
    assert_eq!(
        resolve_windows_default_open_target(Path::new(&long_verbatim)),
        long_verbatim
    );
    assert_eq!(
        resolve_windows_default_open_target(Path::new(r"\\?\C:\Users\..\secret.pdf")),
        r"\\?\C:\Users\..\secret.pdf"
    );
    assert_eq!(
        resolve_windows_default_open_target(Path::new("/tmp/paper.pdf")),
        "/tmp/paper.pdf"
    );
}
