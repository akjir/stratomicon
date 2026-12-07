// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Dependency-free Rust WebAssembly PDF metadata inspector for Stratomicon's core `pdf` plugin.
//!
//! Exposes the versioned Stratomicon guest ABI (`v1`) over WebAssembly linear memory without WASI,
//! filesystem, or network imports.

use std::borrow::Cow;
use std::fmt::Write;
use std::ptr;
use std::slice;

/// Supported Stratomicon WASM host-guest ABI version.
pub const ABI_VERSION: u32 = 1;

/// Maximum input bytes accepted by guest allocation or PDF inspection (8 MiB).
pub const MAX_GUEST_BYTES: usize = 8 * 1024 * 1024;

/// Compile-time lookup table mapping ASCII bytes to 6-bit base64 values or [`BASE64_INVALID`].
const BASE64_DECODE_TABLE: [u8; 256] = build_base64_decode_table();

/// Sentinel entry in [`BASE64_DECODE_TABLE`] for bytes that are not RFC 4648 base64 digits.
const BASE64_INVALID: u8 = 0xFF;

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

/// Incremental state for streaming RFC 4648 base64 decoding.
struct Base64DecoderState {
    finished_with_padding: bool,
    output: Vec<u8>,
    padding: usize,
    quartet: [u8; 4],
    quartet_length: usize,
}

impl Base64DecoderState {
    /// Creates an empty decoder preallocated for up to `capacity` decoded bytes.
    fn with_capacity(capacity: usize) -> Self {
        Self {
            finished_with_padding: false,
            output: Vec::with_capacity(capacity),
            padding: 0,
            quartet: [0_u8; 4],
            quartet_length: 0,
        }
    }

    /// Completes decoding and returns the output bytes when no partial quartet remains.
    fn finish(self) -> Option<Vec<u8>> {
        if self.quartet_length != 0 {
            return None;
        }
        Some(self.output)
    }

    /// Pushes one logical RFC 4648 byte (ignoring ASCII whitespace) into the active quartet.
    fn push_byte(&mut self, byte: u8) -> Option<()> {
        if byte.is_ascii_whitespace() {
            return Some(());
        }
        if self.finished_with_padding {
            return None;
        }
        let slot = self.quartet.get_mut(self.quartet_length)?;
        if byte == b'=' {
            self.padding += 1;
            *slot = 0;
        } else {
            if self.padding > 0 {
                return None;
            }
            *slot = decode_base64_digit(byte)?;
        }
        self.quartet_length += 1;
        if self.quartet_length == 4 {
            flush_base64_quartet(self.quartet, self.padding, &mut self.output)?;
            if self.padding > 0 {
                self.finished_with_padding = true;
            }
            self.quartet_length = 0;
            self.padding = 0;
        }
        Some(())
    }

    /// Decodes four unescaped, unpadded base64 digits at `offset` in a single step when eligible.
    ///
    /// Returns `Some(true)` if four bytes were consumed, `Some(false)` when slow-path handling is
    /// required, or `None` if emitting three bytes would exceed [`MAX_GUEST_BYTES`].
    #[inline]
    fn try_push_fast_quartet(&mut self, bytes: &[u8], offset: usize) -> Option<bool> {
        if self.quartet_length != 0 || self.finished_with_padding {
            return Some(false);
        }
        let Some(&[first, second, third, fourth]) =
            offset.checked_add(4).and_then(|end| bytes.get(offset..end))
        else {
            return Some(false);
        };
        let digit0 = decode_base64_raw(first);
        let digit1 = decode_base64_raw(second);
        let digit2 = decode_base64_raw(third);
        let digit3 = decode_base64_raw(fourth);
        if (digit0 | digit1 | digit2 | digit3) >= 64 {
            return Some(false);
        }
        if self.output.len().saturating_add(3) > MAX_GUEST_BYTES {
            return None;
        }
        self.output.extend_from_slice(&[
            (digit0 << 2) | (digit1 >> 4),
            (digit1 << 4) | (digit2 >> 2),
            (digit2 << 6) | digit3,
        ]);
        Some(true)
    }
}

/// Byte offsets of top-level request envelope fields located in one JSON scan.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct InvocationEnvelopeOffsets {
    command: Option<usize>,
    payload: Option<usize>,
    top_level_payload: PayloadFieldOffsets,
}

/// Byte offsets of supported PDF payload fields located in one JSON object scan.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct PayloadFieldOffsets {
    bytes: Option<usize>,
    bytes_base64: Option<usize>,
    file_bytes_base64: Option<usize>,
}

/// Structural metrics collected during a single-pass PDF body scan.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct PdfBodyScan {
    estimated_page_count: usize,
    has_trailer: bool,
}

/// Processes a serialized `WasmInvocationRequest` JSON payload and returns response JSON.
#[must_use]
pub fn handle_invoke_json(input_bytes: &[u8]) -> String {
    let Ok(input_text) = std::str::from_utf8(input_bytes) else {
        return encode_error_response("Invocation request must be valid UTF-8 JSON.");
    };

    let envelope = scan_invocation_envelope(input_text);
    let Some(command_offset) = envelope.command else {
        return encode_error_response("Invocation request is missing a command field.");
    };
    let Some(command) = decode_json_string_at(input_text, command_offset) else {
        return encode_error_response("Invocation request is missing a command field.");
    };

    if command != "inspect_pdf" {
        return encode_error_response("Unsupported command for core pdf plugin.");
    }

    let Some(pdf_bytes) = extract_pdf_bytes(input_text, envelope) else {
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
    let body_scan = scan_pdf_structure(bytes);
    let is_valid_pdf = pdf_version.is_some() && (has_eof_marker || body_scan.has_trailer);

    PdfMetadata {
        byte_length: bytes.len(),
        estimated_page_count: body_scan.estimated_page_count,
        has_eof_marker,
        has_trailer: body_scan.has_trailer,
        is_valid_pdf,
        pdf_version,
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
    let mut boxed = vec![0_u8; byte_length].into_boxed_slice();
    let Ok(guest_pointer) = i32::try_from(boxed.as_mut_ptr() as usize) else {
        return 0;
    };
    let _ = Box::into_raw(boxed);
    guest_pointer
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
    // SAFETY: Caller passes a pointer and length previously allocated as a `Box<[u8]>` by
    // `stratomicon_alloc` or `leak_json_response`.
    unsafe {
        drop(Box::from_raw(ptr::slice_from_raw_parts_mut(
            address as *mut u8,
            byte_length,
        )));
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

/// Advances past `,` to the next JSON object key, or returns `None` at `}` or malformed input.
fn advance_to_next_object_entry(bytes: &[u8], after_value: usize) -> Option<usize> {
    let delimiter_offset = skip_json_whitespace(bytes, after_value);
    if bytes.get(delimiter_offset) != Some(&b',') {
        return None;
    }
    Some(skip_json_whitespace(bytes, delimiter_offset + 1))
}

/// Builds the compile-time 256-entry ASCII lookup table for RFC 4648 base64 decoding.
const fn build_base64_decode_table() -> [u8; 256] {
    let mut table = [BASE64_INVALID; 256];
    let mut letter_index: u8 = 0;
    while letter_index < 26 {
        table[(b'A' + letter_index) as usize] = letter_index;
        table[(b'a' + letter_index) as usize] = letter_index + 26;
        letter_index += 1;
    }
    let mut digit_index: u8 = 0;
    while digit_index < 10 {
        table[(b'0' + digit_index) as usize] = digit_index + 52;
        digit_index += 1;
    }
    table[b'+' as usize] = 62;
    table[b'/' as usize] = 63;
    table
}

/// Checks whether the trailing slice of `bytes` contains `%%EOF`.
fn contains_eof_marker(bytes: &[u8]) -> bool {
    let start = bytes.len().saturating_sub(PDF_TRAILER_SEARCH_WINDOW);
    bytes
        .get(start..)
        .is_some_and(|tail| find_subslice(tail, b"%%EOF").is_some())
}

/// Maps one base64 ASCII byte to its 6-bit value.
#[inline]
fn decode_base64_digit(byte: u8) -> Option<u8> {
    let value = decode_base64_raw(byte);
    (value < 64).then_some(value)
}

/// Decodes a base64 JSON string starting at `value_start` (`"`) without allocating an intermediate `String`.
fn decode_base64_json_string_at(source: &str, value_start: usize) -> Option<Vec<u8>> {
    let bytes = source.as_bytes();
    if bytes.get(value_start) != Some(&b'"') {
        return None;
    }
    let remaining = bytes.get(value_start + 1..)?;
    let initial_capacity = ((remaining.len() / 4).saturating_mul(3)).min(MAX_GUEST_BYTES);
    let mut state = Base64DecoderState::with_capacity(initial_capacity);
    let mut offset: usize = 0;

    while let Some(&byte) = remaining.get(offset) {
        if state.try_push_fast_quartet(remaining, offset)? {
            offset += 4;
            continue;
        }
        if byte == b'"' {
            return state.finish();
        }
        let (decoded_byte, consumed) = decode_json_base64_byte(remaining, offset)?;
        state.push_byte(decoded_byte)?;
        offset += consumed;
    }
    None
}

/// Looks up one raw entry in [`BASE64_DECODE_TABLE`], returning [`BASE64_INVALID`] on out-of-range.
#[inline]
fn decode_base64_raw(byte: u8) -> u8 {
    BASE64_DECODE_TABLE
        .get(usize::from(byte))
        .copied()
        .unwrap_or(BASE64_INVALID)
}

/// Reads one logical byte (decoding JSON escapes `\/`, `\n`, `\r`, `\t`) from a base64 JSON string.
fn decode_json_base64_byte(bytes: &[u8], offset: usize) -> Option<(u8, usize)> {
    let current = *bytes.get(offset)?;
    if current != b'\\' {
        return Some((current, 1));
    }
    let escaped = *bytes.get(offset + 1)?;
    let decoded = match escaped {
        b'/' => b'/',
        b'n' => b'\n',
        b'r' => b'\r',
        b't' => b'\t',
        _ => return None,
    };
    Some((decoded, 2))
}

/// Maps a supported JSON single-character escape code to its decoded character.
const fn decode_json_escape(escaped: u8) -> Option<char> {
    match escaped {
        b'"' => Some('"'),
        b'\\' => Some('\\'),
        b'/' => Some('/'),
        b'n' => Some('\n'),
        b'r' => Some('\r'),
        b't' => Some('\t'),
        _ => None,
    }
}

/// Decodes a JSON string literal starting at `value_start`, borrowing directly when unescaped.
fn decode_json_string_at(source: &str, value_start: usize) -> Option<Cow<'_, str>> {
    let bytes = source.as_bytes();
    let closing_quote = scan_json_string_end(bytes, value_start)?;
    let raw_slice = source.get(value_start + 1..closing_quote)?;
    if !raw_slice.as_bytes().contains(&b'\\') {
        return Some(Cow::Borrowed(raw_slice));
    }
    unescape_json_string(raw_slice).map(Cow::Owned)
}

/// Encodes a sanitized error response in the `WasmInvocationResponse` JSON format.
fn encode_error_response(message: &str) -> String {
    format!(
        "{{\"ok\":false,\"data\":null,\"error\":\"{}\"}}",
        escape_json_string(message)
    )
}

/// Enters a JSON object at the start of `bytes` and returns the offset of its first key, if non-empty.
fn enter_json_object(bytes: &[u8]) -> Option<usize> {
    let opening_brace = skip_json_whitespace(bytes, 0);
    if bytes.get(opening_brace) != Some(&b'{') {
        return None;
    }
    let first_entry = skip_json_whitespace(bytes, opening_brace + 1);
    if bytes.get(first_entry) == Some(&b'}') {
        return None;
    }
    Some(first_entry)
}

/// Escapes special characters for safe JSON string emission.
fn escape_json_string(input: &str) -> String {
    let mut escaped = String::with_capacity(input.len());
    for character in input.chars() {
        push_escaped_json_char(&mut escaped, character);
    }
    escaped
}

/// Extracts a JSON integer array field such as `[37,80,68,70]` starting at `value_start`.
fn extract_json_byte_array_at(source: &str, value_start: usize) -> Option<Vec<u8>> {
    let slice = source.get(value_start..)?;
    let after_open = slice.strip_prefix('[')?;
    let close_index = after_open.find(']')?;
    let body = after_open.get(..close_index)?.trim();
    if body.is_empty() {
        return Some(Vec::new());
    }

    let mut bytes = Vec::with_capacity((body.len() / 4).min(MAX_GUEST_BYTES));
    for item in body.split(',') {
        let parsed = item.trim().parse::<u8>().ok()?;
        if bytes.len() >= MAX_GUEST_BYTES {
            return None;
        }
        bytes.push(parsed);
    }
    Some(bytes)
}

/// Resolves PDF bytes from the nested `"payload"` object, or from top-level fields when absent.
fn extract_pdf_bytes(source: &str, envelope: InvocationEnvelopeOffsets) -> Option<Vec<u8>> {
    if let Some(payload_offset) = envelope.payload {
        let payload_source = source.get(payload_offset..)?;
        let offsets = scan_payload_field_offsets(payload_source);
        return extract_pdf_bytes_from_offsets(payload_source, offsets);
    }
    extract_pdf_bytes_from_offsets(source, envelope.top_level_payload)
}

/// Decodes PDF bytes in priority order (`fileBytesBase64`, `bytesBase64`, then `bytes`).
fn extract_pdf_bytes_from_offsets(source: &str, offsets: PayloadFieldOffsets) -> Option<Vec<u8>> {
    if let Some(value_start) = offsets.file_bytes_base64 {
        return decode_base64_json_string_at(source, value_start);
    }
    if let Some(value_start) = offsets.bytes_base64 {
        return decode_base64_json_string_at(source, value_start);
    }
    let value_start = offsets.bytes?;
    extract_json_byte_array_at(source, value_start)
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
    let emitted_bytes = 3 - padding;
    if output.len().saturating_add(emitted_bytes) > MAX_GUEST_BYTES {
        return None;
    }
    let [first, second, third, fourth] = quartet;
    output.push((first << 2) | (second >> 4));
    if padding < 2 {
        output.push((second << 4) | (third >> 2));
    }
    if padding == 0 {
        output.push((third << 6) | fourth);
    }
    Some(())
}

/// Inspects a candidate PDF token starting at `index` and returns the next scan offset.
fn inspect_pdf_candidate(bytes: &[u8], index: usize, byte: u8, scan: &mut PdfBodyScan) -> usize {
    if byte == b'/' {
        if let Some(after_page) = match_page_object_at(bytes, index) {
            scan.estimated_page_count += 1;
            return after_page;
        }
        return index + 1;
    }
    if !scan.has_trailer {
        if byte == b't' && starts_with_bytes(bytes, index, b"trailer") {
            scan.has_trailer = true;
            return index + b"trailer".len();
        }
        if byte == b's' && starts_with_bytes(bytes, index, b"startxref") {
            scan.has_trailer = true;
            return index + b"startxref".len();
        }
    }
    index + 1
}

/// Returns true when `bytes[offset..]` begins with `/Page` followed by a PDF delimiter or whitespace.
fn is_exact_page_name(bytes: &[u8], offset: usize) -> bool {
    if !starts_with_bytes(bytes, offset, b"/Page") {
        return false;
    }
    match bytes.get(offset + b"/Page".len()).copied() {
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
    let mut boxed = json.as_bytes().to_vec().into_boxed_slice();
    let length = boxed.len();
    if length == 0 || length > MAX_GUEST_BYTES {
        return 0;
    }
    let Some(packed) = pack_pointer_and_length(boxed.as_mut_ptr() as usize, length) else {
        return 0;
    };
    let _ = Box::into_raw(boxed);
    packed
}

/// Matches `/Type <ws> /Page<delim>` at `index` and returns the offset immediately after `/Page`.
fn match_page_object_at(bytes: &[u8], index: usize) -> Option<usize> {
    if !starts_with_bytes(bytes, index, b"/Type") {
        return None;
    }
    let next_offset = skip_pdf_whitespace(bytes, index + b"/Type".len());
    if !is_exact_page_name(bytes, next_offset) {
        return None;
    }
    Some(next_offset + b"/Page".len())
}

/// Packs a 32-bit pointer and 32-bit byte length into a single `i64`, returning `None` on overflow.
fn pack_pointer_and_length(pointer: usize, length: usize) -> Option<i64> {
    let pointer_bits = u32::try_from(pointer).ok()?;
    let length_bits = u32::try_from(length).ok()?;
    let combined = (u64::from(pointer_bits) << 32) | u64::from(length_bits);
    Some(i64::from_ne_bytes(combined.to_ne_bytes()))
}

/// Parses `"key" : ` at `offset` and returns `(raw_key_bytes, value_start_offset)`.
fn parse_json_object_entry_header(bytes: &[u8], offset: usize) -> Option<(&[u8], usize)> {
    let closing_quote = scan_json_string_end(bytes, offset)?;
    let raw_key = bytes.get(offset + 1..closing_quote)?;
    let colon_offset = skip_json_whitespace(bytes, closing_quote + 1);
    if bytes.get(colon_offset) != Some(&b':') {
        return None;
    }
    let value_start = skip_json_whitespace(bytes, colon_offset + 1);
    Some((raw_key, value_start))
}

/// Locates and validates a `%PDF-x.y` header within the leading header window.
fn parse_pdf_header_version(bytes: &[u8]) -> Option<String> {
    let window_end = bytes.len().min(PDF_HEADER_SEARCH_WINDOW);
    let header_slice = bytes.get(..window_end)?;
    let marker_index = find_subslice(header_slice, b"%PDF-")?;
    let version_start = marker_index + b"%PDF-".len();
    let &[major_byte, dot_byte, minor_byte] = header_slice.get(version_start..version_start + 3)?
    else {
        return None;
    };
    if major_byte.is_ascii_digit() && dot_byte == b'.' && minor_byte.is_ascii_digit() {
        let major = char::from(major_byte);
        let minor = char::from(minor_byte);
        return Some(format!("{major}.{minor}"));
    }
    None
}

/// Appends one JSON-escaped character into `output`.
fn push_escaped_json_char(output: &mut String, character: char) {
    match character {
        '\\' => output.push_str("\\\\"),
        '"' => output.push_str("\\\""),
        '\n' => output.push_str("\\n"),
        '\r' => output.push_str("\\r"),
        '\t' => output.push_str("\\t"),
        control if (control as u32) < 0x20 => {
            let _ = write!(output, "\\u{:04x}", control as u32);
        }
        other => output.push(other),
    }
}

/// Reads an immutable byte slice from guest linear memory after validating bounds.
fn read_guest_bytes<'a>(pointer: i32, length: i32) -> Option<&'a [u8]> {
    let address = usize::try_from(pointer).ok()?;
    let byte_length = usize::try_from(length).ok()?;
    if !validate_guest_slice_bounds(address, byte_length) {
        return None;
    }
    // SAFETY: The host allocated `pointer` via `stratomicon_alloc` inside linear memory and
    // wrote `length` valid bytes before calling `stratomicon_invoke`, and `address + byte_length`
    // is verified not to overflow `usize`.
    Some(unsafe { slice::from_raw_parts(address as *const u8, byte_length) })
}

/// Records the first matching value offset for `fileBytesBase64`, `bytesBase64`, or `bytes`.
fn record_payload_field_offset(
    offsets: &mut PayloadFieldOffsets,
    bytes: &[u8],
    key_slice: &[u8],
    value_start: usize,
) {
    let first_value_byte = bytes.get(value_start).copied();
    if key_slice == b"fileBytesBase64"
        && offsets.file_bytes_base64.is_none()
        && first_value_byte == Some(b'"')
    {
        offsets.file_bytes_base64 = Some(value_start);
    } else if key_slice == b"bytesBase64"
        && offsets.bytes_base64.is_none()
        && first_value_byte == Some(b'"')
    {
        offsets.bytes_base64 = Some(value_start);
    } else if key_slice == b"bytes" && offsets.bytes.is_none() && first_value_byte == Some(b'[') {
        offsets.bytes = Some(value_start);
    }
}

/// Scans top-level JSON object keys once to locate `command`, `payload`, and fallback payload keys.
fn scan_invocation_envelope(source: &str) -> InvocationEnvelopeOffsets {
    let mut envelope = InvocationEnvelopeOffsets::default();
    let bytes = source.as_bytes();
    scan_json_object_entries(bytes, |key_slice, value_start| {
        if key_slice == b"command" && envelope.command.is_none() {
            envelope.command = Some(value_start);
        } else if key_slice == b"payload" && envelope.payload.is_none() {
            envelope.payload = Some(value_start);
        } else {
            record_payload_field_offset(
                &mut envelope.top_level_payload,
                bytes,
                key_slice,
                value_start,
            );
        }
        envelope.command.is_some() && envelope.payload.is_some()
    });
    envelope
}

/// Visits direct key-value headers of a JSON object in one pass until `visitor` returns `true`.
fn scan_json_object_entries(bytes: &[u8], mut visitor: impl FnMut(&[u8], usize) -> bool) {
    let Some(mut offset) = enter_json_object(bytes) else {
        return;
    };

    while offset < bytes.len() {
        let Some((key_slice, value_start)) = parse_json_object_entry_header(bytes, offset) else {
            break;
        };
        if visitor(key_slice, value_start) {
            break;
        }
        let Some(after_value) = skip_json_value(bytes, value_start) else {
            break;
        };
        let Some(next_offset) = advance_to_next_object_entry(bytes, after_value) else {
            break;
        };
        offset = next_offset;
    }
}

/// Finds the byte index of the closing `"` for a JSON string starting at `opening_quote`.
fn scan_json_string_end(bytes: &[u8], opening_quote: usize) -> Option<usize> {
    if bytes.get(opening_quote) != Some(&b'"') {
        return None;
    }
    let mut offset = opening_quote + 1;
    while let Some(&byte) = bytes.get(offset) {
        if byte == b'"' {
            return Some(offset);
        }
        if byte == b'\\' {
            offset += 2;
            continue;
        }
        offset += 1;
    }
    None
}

/// Scans one JSON payload object to locate `fileBytesBase64`, `bytesBase64`, and `bytes` offsets.
fn scan_payload_field_offsets(source: &str) -> PayloadFieldOffsets {
    let mut offsets = PayloadFieldOffsets::default();
    let bytes = source.as_bytes();
    scan_json_object_entries(bytes, |key_slice, value_start| {
        record_payload_field_offset(&mut offsets, bytes, key_slice, value_start);
        offsets.file_bytes_base64.is_some()
    });
    offsets
}

/// Scans PDF bytes in one pass to count `/Type /Page` dictionaries and detect `trailer`/`startxref`.
fn scan_pdf_structure(bytes: &[u8]) -> PdfBodyScan {
    let mut scan = PdfBodyScan::default();
    let mut index: usize = 0;

    while let Some(&byte) = bytes.get(index) {
        if byte != b'/' && byte != b't' && byte != b's' {
            index += 1;
            continue;
        }
        index = inspect_pdf_candidate(bytes, index, byte, &mut scan);
    }

    scan
}

/// Skips a JSON object (`{...}`) or array (`[...]`) starting at `container_start`.
fn skip_json_container(bytes: &[u8], container_start: usize) -> Option<usize> {
    if !matches!(bytes.get(container_start), Some(b'{' | b'[')) {
        return None;
    }
    let mut depth: usize = 0;
    let mut offset = container_start;
    while let Some(&byte) = bytes.get(offset) {
        if byte == b'"' {
            offset = scan_json_string_end(bytes, offset)? + 1;
            continue;
        }
        depth = update_container_depth(depth, byte)?;
        offset += 1;
        if depth == 0 {
            return Some(offset);
        }
    }
    None
}

/// Skips a non-string, non-container JSON primitive token (`number`, `true`, `false`, `null`).
fn skip_json_primitive(bytes: &[u8], value_start: usize) -> Option<usize> {
    let mut offset = value_start;
    while let Some(&byte) = bytes.get(offset) {
        if matches!(byte, b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n') {
            break;
        }
        offset += 1;
    }
    (offset > value_start).then_some(offset)
}

/// Skips one complete JSON value starting at `value_start` and returns the offset right after it.
fn skip_json_value(bytes: &[u8], value_start: usize) -> Option<usize> {
    match bytes.get(value_start).copied()? {
        b'"' => scan_json_string_end(bytes, value_start).map(|closing| closing + 1),
        b'{' | b'[' => skip_json_container(bytes, value_start),
        _ => skip_json_primitive(bytes, value_start),
    }
}

/// Advances past RFC 8259 JSON whitespace bytes starting at `offset`.
fn skip_json_whitespace(bytes: &[u8], mut offset: usize) -> usize {
    while let Some(&byte) = bytes.get(offset) {
        if !matches!(byte, b' ' | b'\t' | b'\r' | b'\n') {
            break;
        }
        offset += 1;
    }
    offset
}

/// Advances past ASCII/PDF whitespace bytes starting at `offset`.
fn skip_pdf_whitespace(bytes: &[u8], mut offset: usize) -> usize {
    while let Some(&byte) = bytes.get(offset) {
        if !matches!(byte, b' ' | b'\t' | b'\r' | b'\n' | 0x0C | 0x00) {
            break;
        }
        offset += 1;
    }
    offset
}

/// Returns true when `bytes[offset..]` begins with `needle` without panicking on bounds.
#[inline]
fn starts_with_bytes(bytes: &[u8], offset: usize, needle: &[u8]) -> bool {
    bytes
        .get(offset..)
        .is_some_and(|tail| tail.starts_with(needle))
}

/// Decodes supported JSON escape sequences inside `raw_slice` (excluding surrounding quotes).
fn unescape_json_string(raw_slice: &str) -> Option<String> {
    let bytes = raw_slice.as_bytes();
    let mut decoded = String::with_capacity(raw_slice.len());
    let mut index: usize = 0;

    while let Some(&current) = bytes.get(index) {
        if current == b'\\' {
            let escaped = *bytes.get(index + 1)?;
            decoded.push(decode_json_escape(escaped)?);
            index += 2;
            continue;
        }
        let character = raw_slice.get(index..)?.chars().next()?;
        decoded.push(character);
        index += character.len_utf8();
    }
    Some(decoded)
}

/// Adjusts JSON container nesting depth for a non-string structural byte.
const fn update_container_depth(depth: usize, byte: u8) -> Option<usize> {
    match byte {
        b'{' | b'[' => depth.checked_add(1),
        b'}' | b']' => depth.checked_sub(1),
        _ => Some(depth),
    }
}

/// Validates non-null address, bounded length, and non-overflowing end offset for guest slices.
const fn validate_guest_slice_bounds(address: usize, byte_length: usize) -> bool {
    address != 0 && byte_length <= MAX_GUEST_BYTES && address.checked_add(byte_length).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE64_ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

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

    fn encode_base64_for_test(input: &[u8]) -> String {
        let mut encoded = String::with_capacity(input.len().div_ceil(3) * 4);
        for chunk in input.chunks(3) {
            let byte0 = chunk.first().copied().unwrap_or(0);
            let byte1 = chunk.get(1).copied().unwrap_or(0);
            let byte2 = chunk.get(2).copied().unwrap_or(0);
            let triple = (u32::from(byte0) << 16) | (u32::from(byte1) << 8) | u32::from(byte2);
            encoded.push(char::from(
                BASE64_ALPHABET[((triple >> 18) & 0x3F) as usize],
            ));
            encoded.push(char::from(
                BASE64_ALPHABET[((triple >> 12) & 0x3F) as usize],
            ));
            if chunk.len() > 1 {
                encoded.push(char::from(BASE64_ALPHABET[((triple >> 6) & 0x3F) as usize]));
            } else {
                encoded.push('=');
            }
            if chunk.len() > 2 {
                encoded.push(char::from(BASE64_ALPHABET[(triple & 0x3F) as usize]));
            } else {
                encoded.push('=');
            }
        }
        encoded
    }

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
    fn inspect_pdf_bytes_accepts_pdf_15_xref_stream_without_trailer_keyword() {
        let xref_stream_pdf = concat!(
            "%PDF-1.5\n",
            "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
            "2 0 obj << /Type /Pages /Count 2 >> endobj\n",
            "3 0 obj << /Type/Page/Parent 2 0 R >> endobj\n",
            "4 0 obj << /Type /PageLabel >> endobj\n",
            "5 0 obj << /Type\t\r\n/Page >> endobj\n",
            "6 0 obj << /Type /XRef /Length 0 >> stream\nendstream endobj\n",
            "startxref\n210\n%%EOF\n"
        );
        let metadata = inspect_pdf_bytes(xref_stream_pdf.as_bytes());
        assert!(metadata.is_valid_pdf);
        assert_eq!(metadata.pdf_version.as_deref(), Some("1.5"));
        assert_eq!(metadata.estimated_page_count, 2);
        assert!(metadata.has_trailer);
        assert!(metadata.has_eof_marker);
        assert_eq!(metadata.byte_length, xref_stream_pdf.len());
    }

    #[test]
    fn inspect_pdf_bytes_and_invoke_handle_large_four_mib_payload_in_single_pass() {
        let target_size = 4 * 1024 * 1024;
        let mut pdf = Vec::with_capacity(target_size + 512);
        pdf.extend_from_slice(b"%PDF-1.7\n1 0 obj << /Type /Pages /Count 3 >> endobj\n");
        pdf.extend_from_slice(b"2 0 obj << /Type /Page /Parent 1 0 R >> endobj\n");

        let filler_pattern = b"0123456789/ts/Type /Pages trailer_noise startxre_noise\n";
        while pdf.len() < target_size / 2 {
            pdf.extend_from_slice(filler_pattern);
        }
        pdf.extend_from_slice(b"3 0 obj << /Type /Page /Parent 1 0 R >> endobj\n");
        while pdf.len() < target_size {
            pdf.extend_from_slice(filler_pattern);
        }
        pdf.extend_from_slice(b"4 0 obj << /Type /Page /Parent 1 0 R >> endobj\n");
        pdf.extend_from_slice(b"startxref\n4194304\n%%EOF\n");

        let direct = inspect_pdf_bytes(&pdf);
        assert!(direct.is_valid_pdf);
        assert_eq!(direct.pdf_version.as_deref(), Some("1.7"));
        assert_eq!(direct.estimated_page_count, 3);
        assert!(direct.has_trailer);
        assert!(direct.has_eof_marker);
        assert_eq!(direct.byte_length, pdf.len());

        let encoded = encode_base64_for_test(&pdf);
        let request = format!(
            "{{\"abiVersion\":1,\"command\":\"inspect_pdf\",\"payload\":{{\"fileBytesBase64\":\"{encoded}\"}}}}"
        );
        let response = handle_invoke_json(request.as_bytes());
        assert!(response.contains("\"ok\":true"), "response={response}");
        assert!(
            response.contains(&format!("\"byteLength\":{}", pdf.len())),
            "response={response}"
        );
        assert!(
            response.contains("\"estimatedPageCount\":3"),
            "response={response}"
        );
        assert!(
            response.contains("\"hasTrailer\":true"),
            "response={response}"
        );
        assert!(
            response.contains("\"hasEofMarker\":true"),
            "response={response}"
        );
    }

    #[test]
    fn handle_invoke_json_decodes_base64_and_rejects_unknown_commands() {
        let sample_base64 =
            "JVBERi0xLjQKMSAwIG9iaiA8PCAvVHlwZSAvUGFnZSA+PiBlbmRvYmoKdHJhaWxlcgolJUVPRgo=";
        let request = format!(
            "{{\"abiVersion\":1,\"command\":\"inspect_pdf\",\"payload\":{{\"fileBytesBase64\":\"{sample_base64}\"}}}}"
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

    #[test]
    fn handle_invoke_json_ignores_embedded_and_nested_fake_fields() {
        let sample_base64 = encode_base64_for_test(MINIMAL_TWO_PAGE_PDF);
        let request = format!(
            concat!(
                "{{\"meta\":{{\"command\":\"fake\",\"bytes\":[1,2,3]}},",
                "\"note\":\"escaped \\\"command\\\":\\\"fake\\\" and trailing backslash \\\\\",",
                "\"abiVersion\":1,\"command\":\"inspect_pdf\",",
                "\"payload\":{{\"nested\":{{\"fileBytesBase64\":\"AAAA\",\"bytes\":[9]}},",
                "\"note\":\"embedded \\\"bytes\\\":[1] \\\\\",\"fileBytesBase64\":\"{}\"}}}}"
            ),
            sample_base64
        );
        let response = handle_invoke_json(request.as_bytes());
        assert!(response.contains("\"ok\":true"), "response={response}");
        assert!(
            response.contains("\"pdfVersion\":\"1.7\""),
            "response={response}"
        );
        assert!(
            response.contains("\"estimatedPageCount\":2"),
            "response={response}"
        );

        let payload_first = format!(
            concat!(
                "{{\"payload\":{{\"command\":\"fake\",\"bytesBase64\":\"{}\"}},",
                "\"command\":\"inspect_pdf\"}}"
            ),
            sample_base64
        );
        let payload_first_response = handle_invoke_json(payload_first.as_bytes());
        assert!(
            payload_first_response.contains("\"ok\":true"),
            "response={payload_first_response}"
        );
        assert!(
            payload_first_response.contains("\"estimatedPageCount\":2"),
            "response={payload_first_response}"
        );
    }

    #[test]
    fn handle_invoke_json_decodes_json_escaped_slashes_and_whitespace_in_base64() {
        let base64_with_slash = encode_base64_for_test(MINIMAL_TWO_PAGE_PDF);
        let escaped_base64 = base64_with_slash.replace('/', "\\/");
        let wrapped_base64 = format!("  {escaped_base64}\\n\\t");
        let request = format!(
            "{{\"abiVersion\":1,\"command\":\"inspect_pdf\",\"payload\":{{\"bytesBase64\":\"{wrapped_base64}\"}}}}"
        );
        let response = handle_invoke_json(request.as_bytes());
        assert!(response.contains("\"ok\":true"), "response={response}");
        assert!(
            response.contains(&format!("\"byteLength\":{}", MINIMAL_TWO_PAGE_PDF.len())),
            "response={response}"
        );
        assert!(
            response.contains("\"estimatedPageCount\":2"),
            "response={response}"
        );
    }

    #[test]
    fn decode_base64_json_string_accepts_exact_max_guest_bytes_and_rejects_overflow() {
        let full_quartets = MAX_GUEST_BYTES / 3;

        let mut exact_max = String::with_capacity(full_quartets * 4 + 6);
        exact_max.push('"');
        exact_max.push_str(&"AAAA".repeat(full_quartets));
        exact_max.push_str("AAA=\"");
        let decoded_exact = decode_base64_json_string_at(&exact_max, 0);
        assert_eq!(
            decoded_exact.as_ref().map(Vec::len),
            Some(MAX_GUEST_BYTES),
            "exact MAX_GUEST_BYTES base64 payload (padding=1) must succeed"
        );

        let mut minus_one = String::with_capacity(full_quartets * 4 + 6);
        minus_one.push('"');
        minus_one.push_str(&"AAAA".repeat(full_quartets));
        minus_one.push_str("AA==\"");
        let decoded_minus_one = decode_base64_json_string_at(&minus_one, 0);
        assert_eq!(
            decoded_minus_one.as_ref().map(Vec::len),
            Some(MAX_GUEST_BYTES - 1),
            "MAX_GUEST_BYTES - 1 base64 payload (padding=2) must succeed"
        );

        let mut overflow = String::with_capacity(full_quartets * 4 + 6);
        overflow.push('"');
        overflow.push_str(&"AAAA".repeat(full_quartets));
        overflow.push_str("AAAA\"");
        assert!(
            decode_base64_json_string_at(&overflow, 0).is_none(),
            "MAX_GUEST_BYTES + 1 base64 payload must be rejected"
        );
    }

    #[test]
    fn handle_invoke_json_rejects_invalid_utf8_and_malformed_base64_payloads() {
        let invalid_utf8_response = handle_invoke_json(&[0xFF, 0xFE, 0xFD]);
        assert!(
            invalid_utf8_response.contains("\"ok\":false"),
            "response={invalid_utf8_response}"
        );
        assert!(
            invalid_utf8_response.contains("valid UTF-8 JSON"),
            "response={invalid_utf8_response}"
        );

        let invalid_base64_cases = [
            "\"@@@=\"",
            "\"ABC\"",
            "\"A===\"",
            "\"====\"",
            "\"AA=A\"",
            "\"QQ==QQ==\"",
            "\"AA\\u0041A\"",
            "\"AA\\xAA\"",
            "\"AAAA",
        ];
        for case in invalid_base64_cases {
            assert!(
                decode_base64_json_string_at(case, 0).is_none(),
                "invalid base64 JSON string must fail: {case}"
            );
        }

        let bad_byte_array = r#"{"command":"inspect_pdf","payload":{"bytes":[256]}}"#;
        let bad_array_response = handle_invoke_json(bad_byte_array.as_bytes());
        assert!(
            bad_array_response.contains("\"ok\":false"),
            "response={bad_array_response}"
        );
    }

    #[test]
    fn ffi_bounds_validate_overflow_and_invalid_pointers() {
        assert_eq!(stratomicon_alloc(0), 0);
        assert_eq!(stratomicon_alloc(-1), 0);
        if let Ok(over_limit) = i32::try_from(MAX_GUEST_BYTES + 1) {
            assert_eq!(stratomicon_alloc(over_limit), 0);
        }

        assert!(read_guest_bytes(0, 16).is_none());
        assert!(read_guest_bytes(-4, 16).is_none());
        assert!(read_guest_bytes(16, -1).is_none());
        assert!(read_guest_bytes(16, i32::MAX).is_none());

        assert!(!validate_guest_slice_bounds(0, 1));
        assert!(!validate_guest_slice_bounds(16, MAX_GUEST_BYTES + 1));
        assert!(!validate_guest_slice_bounds(usize::MAX, 1));
        assert!(!validate_guest_slice_bounds(usize::MAX - 4, 8));
        assert!(validate_guest_slice_bounds(64, MAX_GUEST_BYTES));

        let packed = pack_pointer_and_length(0x1234_5678, 0x0000_0040);
        assert!(packed.is_some(), "32-bit pointer and length must pack");
        if let Some(value) = packed {
            let bits = u64::from_ne_bytes(value.to_ne_bytes());
            assert_eq!(bits >> 32, 0x1234_5678);
            assert_eq!(bits & 0xFFFF_FFFF, 0x0000_0040);
        }

        #[cfg(target_pointer_width = "64")]
        {
            assert!(pack_pointer_and_length(usize::MAX, 1).is_none());
            assert!(pack_pointer_and_length(1, usize::MAX).is_none());
            assert!(pack_pointer_and_length((u32::MAX as usize) + 1, 1).is_none());
        }
    }

    #[test]
    fn handle_invoke_json_supports_byte_arrays_null_fallbacks_and_non_string_command_rejection() {
        let byte_list: Vec<String> = MINIMAL_TWO_PAGE_PDF
            .iter()
            .map(ToString::to_string)
            .collect();
        let request = format!(
            concat!(
                "{{\"abiVersion\":1,\"command\":\"inspect_pdf\",",
                "\"payload\":{{\"fileBytesBase64\":null,\"bytesBase64\":null,\"bytes\":[{}]}}}}",
            ),
            byte_list.join(",")
        );
        let response = handle_invoke_json(request.as_bytes());
        assert!(response.contains("\"ok\":true"), "response={response}");
        assert!(
            response.contains("\"estimatedPageCount\":2"),
            "response={response}"
        );

        let empty_bytes = r#"{"command":"inspect_pdf","payload":{"bytes":[]}}"#;
        let empty_response = handle_invoke_json(empty_bytes.as_bytes());
        assert!(
            empty_response.contains("\"isValidPdf\":false"),
            "response={empty_response}"
        );

        let non_string_command = r#"{"command":123,"payload":{"bytes":[]}}"#;
        let command_error = handle_invoke_json(non_string_command.as_bytes());
        assert!(
            command_error.contains("\"ok\":false"),
            "response={command_error}"
        );

        let escaped = escape_json_string("a\"b\\c\n\r\t\x01");
        assert_eq!(escaped, r#"a\"b\\c\n\r\t\u0001"#);
    }
}
