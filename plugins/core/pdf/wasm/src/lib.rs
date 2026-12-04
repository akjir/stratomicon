// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Dependency-free Rust WebAssembly PDF metadata inspector for Stratomicon's core `pdf` plugin.
//!
//! Exposes the versioned Stratomicon guest ABI (`v1`) over WebAssembly linear memory without WASI,
//! filesystem, or network imports.

use std::slice;

/// Supported Stratomicon WASM host-guest ABI version.
pub const ABI_VERSION: u32 = 1;

/// Maximum input bytes accepted by guest allocation or PDF inspection (8 MiB).
pub const MAX_GUEST_BYTES: usize = 8 * 1024 * 1024;

/// Maximum header search window for the `%PDF-x.y` signature per the PDF specification.
const PDF_HEADER_SEARCH_WINDOW: usize = 1024;

/// Maximum trailing window scanned for the `%%EOF` end-of-file marker.
const PDF_TRAILER_SEARCH_WINDOW: usize = 4096;

/// Static JSON payload returned by `stratomicon_plugin_info`.
const PLUGIN_INFO_JSON: &str =
    r#"{"abiVersion":1,"pluginId":"pdf","version":"0.1.0","commands":["inspect_pdf"],"hooks":[]}"#;

/// Extracted structural metadata returned for an inspected PDF byte slice.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PdfMetadata {
    /// Total byte length of the inspected payload.
    pub byte_length: usize,
    /// Estimated page count derived from `/Type /Page` object entries.
    pub estimated_page_count: usize,
    /// True when the trailing window contains a `%%EOF` marker.
    pub has_eof_marker: bool,
    /// True when the payload contains a `trailer` or `startxref` structure.
    pub has_trailer: bool,
    /// True when header validation succeeded and trailer or EOF structure is present.
    pub is_valid_pdf: bool,
    /// Parsed `major.minor` version from `%PDF-x.y` when valid.
    pub pdf_version: Option<String>,
}

impl PdfMetadata {
    /// Encodes the extracted metadata into a compact UTF-8 JSON object string.
    #[must_use]
    pub fn to_json(&self) -> String {
        let version_json = match &self.pdf_version {
            Some(version) => format!("\"{}\"", escape_json_string(version)),
            None => "null".to_owned(),
        };
        format!(
            concat!(
                "{{\"byteLength\":{},\"estimatedPageCount\":{},\"hasEofMarker\":{},",
                "\"hasTrailer\":{},\"isValidPdf\":{},\"pdfVersion\":{}}}"
            ),
            self.byte_length,
            self.estimated_page_count,
            self.has_eof_marker,
            self.has_trailer,
            self.is_valid_pdf,
            version_json,
        )
    }
}

/// Allocates a guest linear-memory buffer of `length` bytes for host input writes.
#[no_mangle]
pub extern "C" fn stratomicon_alloc(length: i32) -> i32 {
    let Ok(byte_length) = usize::try_from(length) else {
        return 0;
    };
    if byte_length == 0 || byte_length > MAX_GUEST_BYTES {
        return 0;
    }
    let mut buffer = vec![0_u8; byte_length];
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    i32::try_from(pointer as usize).unwrap_or(0)
}

/// Releases a guest linear-memory buffer previously allocated with `stratomicon_alloc`.
#[no_mangle]
pub extern "C" fn stratomicon_dealloc(pointer: i32, length: i32) {
    let Ok(address) = usize::try_from(pointer) else {
        return;
    };
    let Ok(byte_length) = usize::try_from(length) else {
        return;
    };
    if address == 0 || byte_length == 0 || byte_length > MAX_GUEST_BYTES {
        return;
    }
    // SAFETY: Caller passes a pointer and length previously allocated by `stratomicon_alloc`
    // or returned by a guest invocation.
    unsafe {
        let _ = Vec::from_raw_parts(address as *mut u8, byte_length, byte_length);
    }
}

/// Handles a versioned `stratomicon_invoke` JSON request and returns packed `(ptr << 32) | len`.
#[no_mangle]
pub extern "C" fn stratomicon_invoke(pointer: i32, length: i32) -> i64 {
    let Some(input_bytes) = read_guest_bytes(pointer, length) else {
        return leak_json_response(&encode_error_response(
            "Invalid input buffer pointer or length.",
        ));
    };
    let response_json = handle_invoke_json(input_bytes);
    leak_json_response(&response_json)
}

/// Returns packed `(ptr << 32) | len` pointing to the static plugin metadata JSON.
#[no_mangle]
pub extern "C" fn stratomicon_plugin_info() -> i64 {
    leak_json_response(PLUGIN_INFO_JSON)
}

/// Processes a serialized `WasmInvocationRequest` JSON payload and returns response JSON.
#[must_use]
pub fn handle_invoke_json(input_bytes: &[u8]) -> String {
    let Ok(input_text) = std::str::from_utf8(input_bytes) else {
        return encode_error_response("Invocation request must be valid UTF-8 JSON.");
    };

    let Some(command) = extract_json_string_field(input_text, "command") else {
        return encode_error_response("Invocation request is missing a command field.");
    };

    if command != "inspect_pdf" {
        return encode_error_response("Unsupported command for core pdf plugin.");
    }

    let Some(pdf_bytes) = extract_pdf_bytes_from_json(input_text) else {
        return encode_error_response(
            "Missing PDF bytes payload (fileBytesBase64, bytesBase64, or bytes).",
        );
    };

    let metadata = inspect_pdf_bytes(&pdf_bytes);
    format!(
        "{{\"ok\":true,\"data\":{},\"error\":null}}",
        metadata.to_json()
    )
}

/// Inspects raw PDF bytes in a single bounded pass without external libraries.
#[must_use]
pub fn inspect_pdf_bytes(bytes: &[u8]) -> PdfMetadata {
    let pdf_version = parse_pdf_header_version(bytes);
    let has_eof_marker = contains_eof_marker(bytes);
    let has_trailer = contains_trailer_or_xref(bytes);
    let estimated_page_count = count_page_objects(bytes);
    let is_valid_pdf = pdf_version.is_some() && (has_eof_marker || has_trailer);

    PdfMetadata {
        byte_length: bytes.len(),
        estimated_page_count,
        has_eof_marker,
        has_trailer,
        is_valid_pdf,
        pdf_version,
    }
}

/// Checks whether the trailing slice of `bytes` contains `%%EOF`.
fn contains_eof_marker(bytes: &[u8]) -> bool {
    let start = bytes.len().saturating_sub(PDF_TRAILER_SEARCH_WINDOW);
    find_subslice(&bytes[start..], b"%%EOF").is_some()
}

/// Checks whether `bytes` contains a `trailer` or `startxref` keyword.
fn contains_trailer_or_xref(bytes: &[u8]) -> bool {
    find_subslice(bytes, b"trailer").is_some() || find_subslice(bytes, b"startxref").is_some()
}

/// Counts `/Type /Page` entries while excluding `/Type /Pages` container dictionaries.
fn count_page_objects(bytes: &[u8]) -> usize {
    let mut count: usize = 0;
    let mut index: usize = 0;
    let needle = b"/Type";

    while index + needle.len() <= bytes.len() {
        if &bytes[index..index + needle.len()] == needle {
            let next_offset = skip_pdf_whitespace(bytes, index + needle.len());
            if is_exact_page_name(bytes, next_offset) {
                count += 1;
                index = next_offset + 5;
                continue;
            }
        }
        index += 1;
    }

    count
}

/// Decodes a standard RFC 4648 base64 string (ignoring ASCII whitespace) into raw bytes.
fn decode_base64(encoded: &str) -> Option<Vec<u8>> {
    let mut output = Vec::with_capacity((encoded.len() / 4) * 3);
    let mut quartet = [0_u8; 4];
    let mut quartet_len: usize = 0;
    let mut padding: usize = 0;

    for byte in encoded.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            padding += 1;
            quartet[quartet_len] = 0;
            quartet_len += 1;
        } else {
            if padding > 0 {
                return None;
            }
            let value = decode_base64_digit(byte)?;
            quartet[quartet_len] = value;
            quartet_len += 1;
        }

        if quartet_len == 4 {
            flush_base64_quartet(quartet, padding, &mut output)?;
            quartet_len = 0;
            padding = 0;
        }
    }

    if quartet_len != 0 {
        return None;
    }
    Some(output)
}

/// Maps one base64 ASCII byte to its 6-bit value.
const fn decode_base64_digit(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Encodes a sanitized error response in the `WasmInvocationResponse` JSON format.
fn encode_error_response(message: &str) -> String {
    format!(
        "{{\"ok\":false,\"data\":null,\"error\":\"{}\"}}",
        escape_json_string(message)
    )
}

/// Escapes special characters for safe JSON string emission.
fn escape_json_string(input: &str) -> String {
    let mut escaped = String::with_capacity(input.len());
    for character in input.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            other => escaped.push(other),
        }
    }
    escaped
}

/// Extracts a JSON integer array field such as `"bytes":[37,80,68,70]`.
fn extract_json_byte_array(source: &str, field_name: &str) -> Option<Vec<u8>> {
    let value_start = find_json_field_value_start(source, field_name)?;
    let slice = source.get(value_start..)?.trim_start();
    let after_open = slice.strip_prefix('[')?;
    let close_index = after_open.find(']')?;
    let body = after_open[..close_index].trim();
    if body.is_empty() {
        return Some(Vec::new());
    }

    let mut bytes = Vec::new();
    for item in body.split(',') {
        let parsed = item.trim().parse::<u8>().ok()?;
        if bytes.len() >= MAX_GUEST_BYTES {
            return None;
        }
        bytes.push(parsed);
    }
    Some(bytes)
}

/// Extracts a decoded JSON string value for `field_name` from `source`.
fn extract_json_string_field(source: &str, field_name: &str) -> Option<String> {
    let value_start = find_json_field_value_start(source, field_name)?;
    let slice = source.get(value_start..)?.trim_start();
    let bytes = slice.as_bytes();
    if bytes.first().copied() != Some(b'"') {
        return None;
    }

    let mut decoded = String::new();
    let mut index: usize = 1;
    while index < bytes.len() {
        let current = bytes[index];
        if current == b'"' {
            return Some(decoded);
        }
        if current == b'\\' {
            index += 1;
            let escaped = *bytes.get(index)?;
            let mapped = match escaped {
                b'"' => '"',
                b'\\' => '\\',
                b'/' => '/',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                _ => return None,
            };
            decoded.push(mapped);
            index += 1;
            continue;
        }
        let character = slice.get(index..)?.chars().next()?;
        decoded.push(character);
        index += character.len_utf8();
    }
    None
}

/// Extracts raw PDF bytes from `fileBytesBase64`, `bytesBase64`, or `bytes` payload fields.
fn extract_pdf_bytes_from_json(source: &str) -> Option<Vec<u8>> {
    if let Some(encoded) = extract_json_string_field(source, "fileBytesBase64") {
        return decode_base64(&encoded);
    }
    if let Some(encoded) = extract_json_string_field(source, "bytesBase64") {
        return decode_base64(&encoded);
    }
    extract_json_byte_array(source, "bytes")
}

/// Finds the byte offset immediately after `"field_name":` in a JSON object string.
fn find_json_field_value_start(source: &str, field_name: &str) -> Option<usize> {
    let key_pattern = format!("\"{field_name}\"");
    let mut search_offset: usize = 0;

    while let Some(relative_pos) = source.get(search_offset..)?.find(&key_pattern) {
        let after_key = search_offset + relative_pos + key_pattern.len();
        let rest = source.get(after_key..)?;
        let trimmed = rest.trim_start();
        if let Some(after_colon) = trimmed.strip_prefix(':') {
            let consumed = rest.len() - after_colon.len();
            return Some(after_key + consumed);
        }
        search_offset = after_key;
    }
    None
}

/// Finds the first index of `needle` inside `haystack` in linear memory.
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Appends 1 to 3 decoded bytes from one 4-character base64 quartet into `output`.
fn flush_base64_quartet(quartet: [u8; 4], padding: usize, output: &mut Vec<u8>) -> Option<()> {
    if padding > 2 {
        return None;
    }
    if output.len() + 3 > MAX_GUEST_BYTES {
        return None;
    }
    output.push((quartet[0] << 2) | (quartet[1] >> 4));
    if padding < 2 {
        output.push((quartet[1] << 4) | (quartet[2] >> 2));
    }
    if padding == 0 {
        output.push((quartet[2] << 6) | quartet[3]);
    }
    Some(())
}

/// Returns true when `bytes[offset..]` begins with `/Page` followed by a PDF delimiter or whitespace.
fn is_exact_page_name(bytes: &[u8], offset: usize) -> bool {
    let target = b"/Page";
    if offset + target.len() > bytes.len() || &bytes[offset..offset + target.len()] != target {
        return false;
    }
    match bytes.get(offset + target.len()).copied() {
        None => true,
        Some(next_byte) => is_pdf_delimiter_or_whitespace(next_byte),
    }
}

/// Returns true when `byte` terminates a PDF name token (whitespace or delimiter).
const fn is_pdf_delimiter_or_whitespace(byte: u8) -> bool {
    matches!(
        byte,
        b' ' | b'\t'
            | b'\r'
            | b'\n'
            | 0x0C
            | 0x00
            | b'/'
            | b'<'
            | b'>'
            | b'['
            | b']'
            | b'('
            | b')'
            | b'%'
    )
}

/// Leaks a newly allocated UTF-8 response buffer into guest linear memory and returns `(ptr << 32) | len`.
fn leak_json_response(json: &str) -> i64 {
    let bytes = json.as_bytes().to_vec();
    let length = bytes.len();
    let pointer = bytes.as_ptr() as usize;
    std::mem::forget(bytes);
    pack_pointer_and_length(pointer, length)
}

/// Packs a 32-bit pointer and 32-bit byte length into a single `i64` return value.
fn pack_pointer_and_length(pointer: usize, length: usize) -> i64 {
    let high = u64::try_from(pointer).unwrap_or(0) << 32;
    let low = u64::try_from(length).unwrap_or(0) & 0xFFFF_FFFF;
    let combined = high | low;
    i64::from_ne_bytes(combined.to_ne_bytes())
}

/// Locates and validates a `%PDF-x.y` header within the leading header window.
fn parse_pdf_header_version(bytes: &[u8]) -> Option<String> {
    let window_end = bytes.len().min(PDF_HEADER_SEARCH_WINDOW);
    let header_slice = &bytes[..window_end];
    let marker_index = find_subslice(header_slice, b"%PDF-")?;
    let version_start = marker_index + 5;
    let version_bytes = header_slice.get(version_start..version_start + 3)?;
    if version_bytes[0].is_ascii_digit()
        && version_bytes[1] == b'.'
        && version_bytes[2].is_ascii_digit()
    {
        let major = char::from(version_bytes[0]);
        let minor = char::from(version_bytes[2]);
        return Some(format!("{major}.{minor}"));
    }
    None
}

/// Reads an immutable byte slice from guest linear memory after validating bounds.
fn read_guest_bytes<'a>(pointer: i32, length: i32) -> Option<&'a [u8]> {
    let address = usize::try_from(pointer).ok()?;
    let byte_length = usize::try_from(length).ok()?;
    if address == 0 || byte_length > MAX_GUEST_BYTES {
        return None;
    }
    // SAFETY: The host allocated `pointer` via `stratomicon_alloc` inside linear memory and
    // wrote `length` valid bytes before calling `stratomicon_invoke`.
    Some(unsafe { slice::from_raw_parts(address as *const u8, byte_length) })
}

/// Advances past ASCII/PDF whitespace bytes starting at `offset`.
fn skip_pdf_whitespace(bytes: &[u8], mut offset: usize) -> usize {
    while offset < bytes.len()
        && matches!(bytes[offset], b' ' | b'\t' | b'\r' | b'\n' | 0x0C | 0x00)
    {
        offset += 1;
    }
    offset
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINIMAL_TWO_PAGE_PDF: &[u8] = concat!(
        "%PDF-1.7\n",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        "2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj\n",
        "3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n",
        "4 0 obj << /Type   /Page /Parent 2 0 R >> endobj\n",
        "trailer << /Root 1 0 R >>\n",
        "%%EOF\n"
    )
    .as_bytes();

    #[test]
    fn inspect_pdf_bytes_extracts_version_pages_trailer_and_eof_accurately() {
        let metadata = inspect_pdf_bytes(MINIMAL_TWO_PAGE_PDF);
        assert!(metadata.is_valid_pdf);
        assert_eq!(metadata.pdf_version.as_deref(), Some("1.7"));
        assert_eq!(metadata.estimated_page_count, 2);
        assert!(metadata.has_trailer);
        assert!(metadata.has_eof_marker);
        assert_eq!(metadata.byte_length, MINIMAL_TWO_PAGE_PDF.len());
    }

    #[test]
    fn inspect_pdf_bytes_marks_non_pdf_payload_invalid() {
        let metadata = inspect_pdf_bytes(b"Hello plain text file");
        assert!(!metadata.is_valid_pdf);
        assert_eq!(metadata.pdf_version, None);
        assert_eq!(metadata.estimated_page_count, 0);
        assert!(!metadata.has_trailer);
        assert!(!metadata.has_eof_marker);
    }

    #[test]
    fn handle_invoke_json_decodes_base64_and_rejects_unknown_commands() {
        let sample_b64 =
            "JVBERi0xLjQKMSAwIG9iaiA8PCAvVHlwZSAvUGFnZSA+PiBlbmRvYmoKdHJhaWxlcgolJUVPRgo=";
        let request = format!(
            "{{\"abiVersion\":1,\"command\":\"inspect_pdf\",\"payload\":{{\"fileBytesBase64\":\"{sample_b64}\"}}}}"
        );
        let response = handle_invoke_json(request.as_bytes());
        assert!(response.contains("\"ok\":true"), "response={response}");
        assert!(
            response.contains("\"pdfVersion\":\"1.4\""),
            "response={response}"
        );
        assert!(
            response.contains("\"estimatedPageCount\":1"),
            "response={response}"
        );
        assert!(
            response.contains("\"isValidPdf\":true"),
            "response={response}"
        );

        let unknown = r#"{"abiVersion":1,"command":"unknown_cmd","payload":{}}"#;
        let error_response = handle_invoke_json(unknown.as_bytes());
        assert!(error_response.contains("\"ok\":false"));
    }
}
