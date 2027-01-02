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
use stratomicon_library::sanitize_single_line_label;

use crate::manifest::types::FileHandlerSpec;
use crate::registry::PluginRegistry;
use crate::routing::file::ResolvedFileHandler;

pub use crate::routing::file::{
    extension_to_config_key, extract_lowercase_extension, has_nom_extension,
    normalize_handled_extension,
};

/// Sorted lowercase dot-prefixed non-`.nom` extensions configurable in File handling by default.
pub const KNOWN_HANDLED_EXTENSIONS: &[&str] = &[
    ".3gp", ".7z", ".aac", ".avi", ".avif", ".bin", ".bmp", ".class", ".csv", ".dat", ".db",
    ".dll", ".doc", ".docx", ".dylib", ".eot", ".epub", ".exe", ".flac", ".gif", ".gz", ".ico",
    ".jar", ".jpeg", ".jpg", ".json", ".m4a", ".m4v", ".md", ".mkv", ".mov", ".mp3", ".mp4",
    ".mpeg", ".mpg", ".o", ".ods", ".odt", ".ogg", ".ogv", ".opus", ".otf", ".pdf", ".png", ".ppt",
    ".pptx", ".pyc", ".rar", ".rm", ".rtf", ".so", ".sqlite", ".sqlite3", ".svg", ".tar", ".ttf",
    ".txt", ".wasm", ".wav", ".webm", ".webp", ".wmv", ".woff", ".woff2", ".xls", ".xlsx", ".xml",
    ".xz", ".yaml", ".yml", ".zip",
];

/// Maximum file size permitted for plain-text raw editing in the UI (2 MiB).
pub const MAX_RAW_TEXT_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// Maximum leading byte sample inspected when distinguishing UTF-8 text from binary files (8 KiB).
pub const TEXT_SNIFF_BYTES: usize = 8_192;

/// File extensions treated as binary even when empty or when a prefix sample happens to be UTF-8.
const KNOWN_BINARY_EXTENSIONS: &[&str] = &[
    ".3gp", ".7z", ".aac", ".avi", ".avif", ".bin", ".bmp", ".class", ".dat", ".db", ".dll",
    ".doc", ".docx", ".dylib", ".eot", ".epub", ".exe", ".flac", ".gif", ".gz", ".ico", ".jar",
    ".jpeg", ".jpg", ".m4a", ".m4v", ".mkv", ".mov", ".mp3", ".mp4", ".mpeg", ".mpg", ".o", ".ods",
    ".odt", ".ogg", ".ogv", ".opus", ".otf", ".pdf", ".png", ".ppt", ".pptx", ".pyc", ".rar",
    ".rm", ".so", ".sqlite", ".sqlite3", ".tar", ".ttf", ".wasm", ".wav", ".webm", ".webp", ".wmv",
    ".woff", ".woff2", ".xls", ".xlsx", ".xz", ".zip",
];

/// Maximum byte length retained for caller-supplied MIME hints in binary fallback labels.
const MAX_BINARY_LABEL_MIME_BYTES: usize = 128;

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

/// Detects a concise Sentence-case type description from MIME hints, magic headers, or extension.
#[must_use]
pub fn detect_binary_label(
    relative_path: &str,
    mime_type: Option<&str>,
    sample_bytes: &[u8],
) -> String {
    if let Some(mime_label) = mime_type.and_then(sanitize_mime_label) {
        return mime_label;
    }
    if sample_bytes.starts_with(b"%PDF-") {
        return "PDF document (application/pdf)".to_owned();
    }
    if let Some(image_label) = detect_image_magic_label(sample_bytes) {
        return image_label.to_owned();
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
    if let Some(extension) =
        extract_lowercase_extension(relative_path).and_then(|value| sanitize_mime_label(&value))
    {
        return format!("Binary file ({extension})");
    }
    "Binary data (application/octet-stream)".to_owned()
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

    let inspect_length = sample_bytes.len().min(TEXT_SNIFF_BYTES);
    let prefix = &sample_bytes[..inspect_length];
    if prefix.contains(&0) {
        return false;
    }
    if prefix.iter().any(|byte| is_binary_control_byte(*byte)) {
        return false;
    }

    let is_truncated = usize::try_from(size_bytes).map_or(true, |total| inspect_length < total);
    match std::str::from_utf8(prefix) {
        Ok(_) => true,
        Err(error) => is_truncated && error.error_len().is_none(),
    }
}

/// Detects image container formats from leading magic headers without unchecked indexing.
fn detect_image_magic_label(sample_bytes: &[u8]) -> Option<&'static str> {
    if sample_bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("PNG image (image/png)");
    }
    if sample_bytes.starts_with(b"\xFF\xD8\xFF") {
        return Some("JPEG image (image/jpeg)");
    }
    if sample_bytes.starts_with(b"GIF87a") || sample_bytes.starts_with(b"GIF89a") {
        return Some("GIF image (image/gif)");
    }
    if sample_bytes.starts_with(b"RIFF") && sample_bytes.get(8..12) == Some(b"WEBP") {
        return Some("WebP image (image/webp)");
    }
    if sample_bytes.len() >= 14
        && sample_bytes.starts_with(b"BM")
        && sample_bytes.get(6..10) == Some(b"\0\0\0\0")
    {
        return Some("BMP image (image/bmp)");
    }
    if sample_bytes.len() >= 6
        && sample_bytes.starts_with(b"\x00\x00\x01\x00")
        && sample_bytes.get(4..6) != Some(b"\x00\x00")
    {
        return Some("ICO icon (image/x-icon)");
    }
    if is_avif_magic(sample_bytes) {
        return Some("AVIF image (image/avif)");
    }
    None
}

/// Returns true when `sample_bytes` starts with an ISO BMFF `ftyp` box declaring AVIF brands.
fn is_avif_magic(sample_bytes: &[u8]) -> bool {
    let Some(size_bytes) = sample_bytes
        .get(0..4)
        .and_then(|raw| <[u8; 4]>::try_from(raw).ok())
    else {
        return false;
    };
    if sample_bytes.len() < 16 || sample_bytes.get(4..8) != Some(b"ftyp") {
        return false;
    }
    let box_size = u32::from_be_bytes(size_bytes);
    if box_size != 0 && box_size < 16 {
        return false;
    }
    let Some(major_brand) = sample_bytes.get(8..12) else {
        return false;
    };
    if matches!(major_brand, b"avif" | b"avis") {
        return true;
    }
    if !matches!(major_brand, b"mif1" | b"msf1" | b"miaf") {
        return false;
    }
    let ftyp_end = if box_size == 0 {
        sample_bytes.len()
    } else {
        usize::try_from(box_size)
            .unwrap_or(sample_bytes.len())
            .min(sample_bytes.len())
    };
    sample_bytes.get(16..ftyp_end).is_some_and(|rest| {
        rest.as_chunks::<4>()
            .0
            .iter()
            .take(16)
            .any(|brand| brand == b"avif" || brand == b"avis")
    })
}

/// Returns true for non-whitespace ASCII control bytes that signal binary payloads.
const fn is_binary_control_byte(byte: u8) -> bool {
    byte < 0x20 && !matches!(byte, b'\t' | b'\n' | b'\r' | 0x0B | 0x0C)
}

/// Strips forbidden control/`BiDi` characters and clamps untrusted MIME hints to [`MAX_BINARY_LABEL_MIME_BYTES`].
fn sanitize_mime_label(raw: &str) -> Option<String> {
    let sanitized = sanitize_single_line_label(raw, MAX_BINARY_LABEL_MIME_BYTES);
    if sanitized.is_empty() {
        None
    } else {
        Some(sanitized)
    }
}
