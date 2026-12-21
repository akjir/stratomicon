// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unit tests for native OS dialog sanitization, clipboard bounds, and platform capabilities.

#[cfg(test)]
use std::fs;
use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use super::*;

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .as_nanos();
    std::env::temp_dir().join(format!("stratomicon-platform-os-{label}-{nanos}"))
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
    let local = FilePath::from(PathBuf::from("/home/stefan/vault/Welcome.nom"));
    assert_eq!(
        normalize_dialog_file_path(local).as_deref(),
        Some("/home/stefan/vault/Welcome.nom")
    );

    let file_url =
        FilePath::from_str("file:///home/stefan/vault/Welcome.nom").expect("file url parse");
    assert_eq!(
        normalize_dialog_file_path(file_url).as_deref(),
        Some("/home/stefan/vault/Welcome.nom")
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

    let injected_path = FilePath::from(PathBuf::from("/tmp/evil\0path.nom"));
    assert_eq!(normalize_dialog_file_path(injected_path), None);

    let bidi_path = FilePath::from(PathBuf::from("/tmp/evil\u{202E}nom.exe"));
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
    assert_eq!(
        validate_local_open_path(Path::new("/home/stefan/vault/paper.pdf")).expect("clean path"),
        "/home/stefan/vault/paper.pdf"
    );
    assert!(matches!(
        validate_local_open_path(Path::new("")),
        Err(IpcError::ExternalOpenFailed)
    ));
    assert!(matches!(
        validate_local_open_path(Path::new("/tmp/bad\0file.pdf")),
        Err(IpcError::ExternalOpenFailed)
    ));
    assert!(matches!(
        validate_local_open_path(Path::new("/tmp/bad\u{202E}file.pdf")),
        Err(IpcError::ExternalOpenFailed)
    ));
    let oversized = format!("/{}", "a".repeat(MAX_PICKED_PATH_BYTES));
    for rejected in [
        "relative/paper.pdf",
        "-flag.pdf",
        "/tmp/-flag.pdf",
        "/tmp/-dir/paper.pdf",
        "/tmp/../etc/passwd",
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
