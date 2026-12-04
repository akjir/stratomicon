// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure file dispatch classifier implementing Stratomicon's four-stage vault file routing chain.
//!
//! Routing precedence:
//! 1. `.nom` files -> [`FileDispatchResult::NativeNom`]
//! 2. Registered plugin handler -> [`FileDispatchResult::PluginHandled`]
//! 3. Unhandled valid UTF-8 plain text (no NUL bytes, bounded size) -> [`FileDispatchResult::RawText`]
//! 4. Unhandled binary or oversized files -> [`FileDispatchResult::BinaryUnsupported`]

use serde::{Deserialize, Serialize};
use stratomicon_library::{is_valid_identifier, MAX_IDENTIFIER_BYTES};

use crate::manifest::FileHandlerSpec;
use crate::registry::{PluginRegistry, ResolvedFileHandler};

/// Sorted lowercase dot-prefixed non-`.nom` extensions configurable in File handling by default.
pub const KNOWN_HANDLED_EXTENSIONS: &[&str] = &[
    ".7z", ".avi", ".bin", ".bmp", ".class", ".csv", ".dat", ".db", ".dll", ".doc", ".docx",
    ".dylib", ".eot", ".epub", ".exe", ".flac", ".gif", ".gz", ".ico", ".jar", ".jpeg", ".jpg",
    ".json", ".md", ".mkv", ".mov", ".mp3", ".mp4", ".o", ".ods", ".odt", ".ogg", ".otf", ".pdf",
    ".png", ".ppt", ".pptx", ".pyc", ".rar", ".rtf", ".so", ".sqlite", ".sqlite3", ".svg", ".tar",
    ".ttf", ".txt", ".wasm", ".wav", ".webm", ".webp", ".woff", ".woff2", ".xls", ".xlsx", ".xml",
    ".xz", ".yaml", ".yml", ".zip",
];

/// Maximum file size permitted for plain-text raw editing in the UI (2 MiB).
pub const MAX_RAW_TEXT_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// Maximum leading byte sample inspected when distinguishing UTF-8 text from binary files (8 KiB).
pub const TEXT_SNIFF_BYTES: usize = 8_192;

/// File extensions treated as binary even when empty or when a prefix sample happens to be UTF-8.
const KNOWN_BINARY_EXTENSIONS: &[&str] = &[
    ".7z", ".avi", ".bin", ".bmp", ".class", ".dat", ".db", ".dll", ".doc", ".docx", ".dylib",
    ".eot", ".epub", ".exe", ".flac", ".gif", ".gz", ".ico", ".jar", ".jpeg", ".jpg", ".mkv",
    ".mov", ".mp3", ".mp4", ".o", ".ods", ".odt", ".ogg", ".otf", ".pdf", ".png", ".ppt", ".pptx",
    ".pyc", ".rar", ".so", ".sqlite", ".sqlite3", ".tar", ".ttf", ".wasm", ".wav", ".webm",
    ".webp", ".woff", ".woff2", ".xls", ".xlsx", ".xz", ".zip",
];

/// Four-way classification result produced by [`FileClassifier::classify`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum FileDispatchResult {
    /// No plugin handles this file and it is binary or exceeds the raw-text safety bound.
    #[serde(rename_all = "camelCase")]
    BinaryUnsupported {
        /// Human-readable detected file category or MIME hint.
        detected_type: String,
        /// File size in bytes on disk.
        size_bytes: u64,
    },
    /// Native Stratomicon `.nom` document handled exclusively by `stratomicon-core`.
    NativeNom,
    /// File matched a registered plugin file handler.
    #[serde(rename_all = "camelCase")]
    PluginHandled {
        /// Matched declarative file handler metadata.
        handler: FileHandlerSpec,
        /// True when the owning plugin manifest declares a WASM module.
        has_wasm: bool,
        /// Stable identifier of the owning plugin.
        plugin_id: String,
        /// Optional relative path to the plugin's UI entry script.
        ui_entry: Option<String>,
        /// Optional relative path to the plugin's UI stylesheet.
        ui_styles: Option<String>,
        /// Optional custom element tag name for mounting the plugin UI.
        ui_tag_name: Option<String>,
        /// True when WASM is permitted by trust policy and its `.wasm` artifact is available.
        wasm_enabled: bool,
    },
    /// No plugin handles this file and it passed UTF-8 plain-text heuristics.
    #[serde(rename_all = "camelCase")]
    RawText {
        /// File size in bytes on disk.
        size_bytes: u64,
    },
}

impl FileDispatchResult {
    /// Builds [`FileDispatchResult::PluginHandled`] from a [`ResolvedFileHandler`].
    #[must_use]
    pub fn from_resolved_handler(resolved: ResolvedFileHandler) -> Self {
        Self::PluginHandled {
            handler: resolved.handler,
            has_wasm: resolved.has_wasm,
            plugin_id: resolved.plugin_id,
            ui_entry: resolved.ui_entry,
            ui_styles: resolved.ui_styles,
            ui_tag_name: resolved.ui_tag_name,
            wasm_enabled: resolved.wasm_enabled,
        }
    }
}

/// Pure, I/O-free classifier routing vault files into native `.nom`, plugin, raw text, or binary fallback.
pub struct FileClassifier;

impl FileClassifier {
    /// Classifies a vault file from its normalized relative path, optional MIME hint,
    /// leading byte sample, and total byte size.
    #[must_use]
    pub fn classify(
        registry: &PluginRegistry,
        relative_path: &str,
        mime_type: Option<&str>,
        sample_bytes: &[u8],
        size_bytes: u64,
    ) -> FileDispatchResult {
        if has_nom_extension(relative_path) {
            return FileDispatchResult::NativeNom;
        }

        if let Some(resolved) = registry.resolve_file_handler(relative_path, mime_type) {
            return FileDispatchResult::from_resolved_handler(resolved);
        }

        Self::classify_without_plugins(relative_path, mime_type, sample_bytes, size_bytes)
    }

    /// Classifies a vault file bypassing all plugin handlers (`.nom`, raw UTF-8 text, or binary fallback).
    #[must_use]
    pub fn classify_without_plugins(
        relative_path: &str,
        mime_type: Option<&str>,
        sample_bytes: &[u8],
        size_bytes: u64,
    ) -> FileDispatchResult {
        if has_nom_extension(relative_path) {
            return FileDispatchResult::NativeNom;
        }

        if is_probably_utf8_text(relative_path, sample_bytes, size_bytes) {
            return FileDispatchResult::RawText { size_bytes };
        }

        FileDispatchResult::BinaryUnsupported {
            detected_type: detect_binary_label(relative_path, mime_type, sample_bytes),
            size_bytes,
        }
    }
}

/// Detects a concise Sentence-case type description from MIME hints, magic headers, or extension.
#[must_use]
pub fn detect_binary_label(
    relative_path: &str,
    mime_type: Option<&str>,
    sample_bytes: &[u8],
) -> String {
    if let Some(mime) = mime_type.map(str::trim).filter(|value| !value.is_empty()) {
        return mime.to_owned();
    }
    if sample_bytes.starts_with(b"%PDF-") {
        return "PDF document (application/pdf)".to_owned();
    }
    if sample_bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "PNG image (image/png)".to_owned();
    }
    if sample_bytes.starts_with(b"\xFF\xD8\xFF") {
        return "JPEG image (image/jpeg)".to_owned();
    }
    if sample_bytes.starts_with(b"PK\x03\x04") {
        return "ZIP archive (application/zip)".to_owned();
    }
    if sample_bytes.starts_with(b"\0asm") {
        return "WebAssembly binary (application/wasm)".to_owned();
    }
    if sample_bytes.starts_with(b"SQLite format 3\0") {
        return "SQLite database".to_owned();
    }
    if let Some(extension) = extract_lowercase_extension(relative_path) {
        return format!("Binary file ({extension})");
    }
    "Binary data (application/octet-stream)".to_owned()
}

/// Converts a dot-prefixed or bare extension (such as `".PDF"` or `"pdf"`) into its canonical
/// lowercase `config.nom` key (`"pdf"`), rejecting `.nom` and invalid identifiers.
#[must_use]
pub fn extension_to_config_key(extension: &str) -> Option<String> {
    let trimmed = extension.trim();
    let stripped = trimmed.strip_prefix('.').unwrap_or(trimmed);
    if stripped.is_empty() || stripped.len() > MAX_IDENTIFIER_BYTES {
        return None;
    }
    let lowered = stripped.to_ascii_lowercase();
    if lowered == "nom" || !is_valid_identifier(&lowered) {
        return None;
    }
    Some(lowered)
}

/// Extracts the normalized lowercase dot-prefixed extension of `relative_path`, if present.
#[must_use]
pub fn extract_lowercase_extension(relative_path: &str) -> Option<String> {
    let file_name = relative_path.rsplit(['/', '\\']).next()?;
    let dot_index = file_name.rfind('.')?;
    if dot_index == 0 || dot_index + 1 >= file_name.len() {
        return None;
    }
    Some(file_name[dot_index..].to_ascii_lowercase())
}

/// Returns true when `relative_path` ends with `.nom` (ASCII case-insensitive) and has a stem.
#[must_use]
pub fn has_nom_extension(relative_path: &str) -> bool {
    let Some(file_name) = relative_path.rsplit(['/', '\\']).next() else {
        return false;
    };
    file_name.len() > 4 && file_name[file_name.len() - 4..].eq_ignore_ascii_case(".nom")
}

/// Returns true when `extension` belongs to Stratomicon's built-in known binary extension list.
#[must_use]
pub fn is_known_binary_extension(extension: &str) -> bool {
    let Some(normalized) = normalize_handled_extension(extension) else {
        return false;
    };
    KNOWN_BINARY_EXTENSIONS
        .binary_search(&normalized.as_str())
        .is_ok()
}

/// Returns true when `extension` is a known non-`.nom` extension built into Stratomicon or
/// declared by at least one currently active registered plugin file handler.
#[must_use]
pub fn is_known_handled_extension(registry: &PluginRegistry, extension: &str) -> bool {
    let Some(normalized) = normalize_handled_extension(extension) else {
        return false;
    };
    if KNOWN_HANDLED_EXTENSIONS
        .binary_search(&normalized.as_str())
        .is_ok()
    {
        return true;
    }
    registry.has_active_file_handler_for_extension(&normalized)
}

/// Applies bounded UTF-8, NUL-byte, control-byte, and known-binary-extension heuristics.
#[must_use]
pub fn is_probably_utf8_text(relative_path: &str, sample_bytes: &[u8], size_bytes: u64) -> bool {
    if size_bytes > MAX_RAW_TEXT_FILE_BYTES {
        return false;
    }
    if let Some(extension) = extract_lowercase_extension(relative_path) {
        if KNOWN_BINARY_EXTENSIONS
            .binary_search(&extension.as_str())
            .is_ok()
        {
            return false;
        }
    }

    let inspect_len = sample_bytes.len().min(TEXT_SNIFF_BYTES);
    let prefix = &sample_bytes[..inspect_len];
    if prefix.contains(&0) {
        return false;
    }
    if prefix.iter().any(|byte| is_binary_control_byte(*byte)) {
        return false;
    }

    let is_truncated = usize::try_from(size_bytes).map_or(true, |total| inspect_len < total);
    match std::str::from_utf8(prefix) {
        Ok(_) => true,
        Err(error) => is_truncated && error.error_len().is_none(),
    }
}

/// Normalizes a dot-prefixed or bare extension into canonical lowercase `".pdf"`, rejecting `.nom`,
/// path separators, empty strings, and invalid identifiers.
#[must_use]
pub fn normalize_handled_extension(raw: &str) -> Option<String> {
    let key = extension_to_config_key(raw)?;
    let mut normalized = String::with_capacity(key.len().saturating_add(1));
    normalized.push('.');
    normalized.push_str(&key);
    Some(normalized)
}

/// Returns true for non-whitespace ASCII control bytes that signal binary payloads.
const fn is_binary_control_byte(byte: u8) -> bool {
    byte < 0x20 && !matches!(byte, b'\t' | b'\n' | b'\r' | 0x0B | 0x0C)
}
