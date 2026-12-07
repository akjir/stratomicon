// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Dependency-free Rust WebAssembly PDF metadata inspector for Stratomicon's core `pdf` plugin.
//!
//! Exposes Stratomicon WASM Host-Guest ABI `v2` over linear memory, reading invocation-scoped
//! vault file slices strictly through `stratomicon_host::{file_size, read_file_slice}` with
//! fixed `64 KiB` guest buffer memory and zero Base64 or full-file buffering.

use std::borrow::Cow;
use std::fmt::Write;
use std::ptr;
use std::slice;

/// Supported Stratomicon WASM host-guest ABI version.
pub const ABI_VERSION: u32 = 2;

/// Fixed streaming read buffer size in bytes (`64 KiB`, matching `MAX_WASM_FILE_SLICE_BYTES`).
pub const STREAM_CHUNK_BYTES: usize = 65_536;

/// Maximum JSON request/response buffer size allocated in guest linear memory (`1 MiB`).
pub const MAX_GUEST_JSON_BYTES: usize = 1024 * 1024;

/// Maximum PDF file size streamed by a single inspection invocation (`32 MiB`).
pub const MAX_INSPECTED_FILE_BYTES: usize = 32 * 1024 * 1024;

/// Maximum header search window for the `%PDF-x.y` signature per the PDF specification.
const PDF_HEADER_SEARCH_WINDOW: usize = 1024;

/// Maximum trailing window scanned for the `%%EOF` end-of-file marker.
const PDF_TRAILER_SEARCH_WINDOW: usize = 4096;

/// Static JSON payload returned by `stratomicon_plugin_info` (`ABI v2`).
const PLUGIN_INFO_JSON: &str =
    r#"{"abiVersion":2,"pluginId":"pdf","version":"0.1.0","commands":["inspect_pdf"],"hooks":[]}"#;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "stratomicon_host")]
extern "C" {
    fn file_size() -> i64;
    fn read_file_slice(offset: i64, dest_ptr: i32, len: i32) -> i32;
}

/// Extracted structural metadata returned for an inspected PDF stream.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PdfMetadata {
    /// Total byte length of the inspected PDF file.
    pub byte_length: usize,
    /// Estimated page count derived from `/Type /Page` object entries.
    pub estimated_page_count: usize,
    /// True when the trailing window contains a `%%EOF` marker.
    pub has_eof_marker: bool,
    /// True when the file contains a `trailer` or `startxref` structure.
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

/// Exact streaming state machine matching `/Type <ws> /Page <delim>` across arbitrary chunk boundaries.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum PageMatcherState {
    #[default]
    Idle,
    MatchingType(usize),
    AfterTypeWhitespace,
    MatchingPage(usize),
    AwaitingPageDelimiter,
}

/// Incremental `O(1)`-memory scanner for PDF page dictionaries and trailer markers across chunks.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct PdfStreamScanner {
    estimated_page_count: usize,
    has_trailer: bool,
    page_state: PageMatcherState,
    startxref_match: usize,
    trailer_match: usize,
}

impl PdfStreamScanner {
    /// Feeds one byte slice into the streaming scanner without requiring chunk overlap.
    fn feed(&mut self, chunk: &[u8]) {
        for &byte in chunk {
            if matches!(self.page_state, PageMatcherState::Idle)
                && self.trailer_match == 0
                && self.startxref_match == 0
                && byte != b'/'
                && byte != b't'
                && byte != b's'
            {
                continue;
            }
            self.step_page_matcher(byte);
            if !self.has_trailer {
                self.step_trailer_matchers(byte);
            }
        }
    }

    /// Finalizes EOF-terminated `/Type /Page` matches at stream end.
    fn finish(&mut self) {
        if matches!(self.page_state, PageMatcherState::AwaitingPageDelimiter) {
            self.estimated_page_count += 1;
            self.page_state = PageMatcherState::Idle;
        }
    }

    /// Advances the `/Type <ws> /Page <delim>` state machine by one input byte.
    #[inline]
    fn step_page_matcher(&mut self, byte: u8) {
        const TYPE_TOKEN: &[u8] = b"/Type";
        const PAGE_TOKEN: &[u8] = b"/Page";

        self.page_state = match self.page_state {
            PageMatcherState::Idle => {
                if byte == b'/' {
                    PageMatcherState::MatchingType(1)
                } else {
                    PageMatcherState::Idle
                }
            }
            PageMatcherState::MatchingType(matched) => {
                if TYPE_TOKEN.get(matched) == Some(&byte) {
                    if matched + 1 == TYPE_TOKEN.len() {
                        PageMatcherState::AfterTypeWhitespace
                    } else {
                        PageMatcherState::MatchingType(matched + 1)
                    }
                } else if byte == b'/' {
                    PageMatcherState::MatchingType(1)
                } else {
                    PageMatcherState::Idle
                }
            }
            PageMatcherState::AfterTypeWhitespace => {
                if is_pdf_whitespace(byte) {
                    PageMatcherState::AfterTypeWhitespace
                } else if byte == b'/' {
                    PageMatcherState::MatchingPage(1)
                } else {
                    PageMatcherState::Idle
                }
            }
            PageMatcherState::MatchingPage(matched) => {
                if PAGE_TOKEN.get(matched) == Some(&byte) {
                    if matched + 1 == PAGE_TOKEN.len() {
                        PageMatcherState::AwaitingPageDelimiter
                    } else {
                        PageMatcherState::MatchingPage(matched + 1)
                    }
                } else if matched == 1 && byte == b'T' {
                    PageMatcherState::MatchingType(2)
                } else if byte == b'/' {
                    PageMatcherState::MatchingType(1)
                } else {
                    PageMatcherState::Idle
                }
            }
            PageMatcherState::AwaitingPageDelimiter => {
                if is_pdf_delimiter_or_whitespace(byte) {
                    self.estimated_page_count += 1;
                    if byte == b'/' {
                        PageMatcherState::MatchingType(1)
                    } else {
                        PageMatcherState::Idle
                    }
                } else if byte == b'/' {
                    PageMatcherState::MatchingType(1)
                } else {
                    PageMatcherState::Idle
                }
            }
        };
    }

    /// Advances `trailer` and `startxref` matchers by one input byte.
    #[inline]
    fn step_trailer_matchers(&mut self, byte: u8) {
        const TRAILER_TOKEN: &[u8] = b"trailer";
        const STARTXREF_TOKEN: &[u8] = b"startxref";

        if TRAILER_TOKEN.get(self.trailer_match) == Some(&byte) {
            self.trailer_match += 1;
            if self.trailer_match == TRAILER_TOKEN.len() {
                self.has_trailer = true;
                self.trailer_match = 0;
                return;
            }
        } else {
            self.trailer_match = usize::from(byte == b't');
        }

        if STARTXREF_TOKEN.get(self.startxref_match) == Some(&byte) {
            self.startxref_match += 1;
            if self.startxref_match == STARTXREF_TOKEN.len() {
                self.has_trailer = true;
                self.startxref_match = 0;
            }
        } else {
            self.startxref_match = usize::from(byte == b's');
        }
    }
}

/// Processes a serialized `WasmInvocationRequest` JSON payload using an ABI v2 host slice reader.
#[must_use]
pub fn handle_invoke_with_reader<F>(
    input_bytes: &[u8],
    total_file_size: Option<usize>,
    read_slice: F,
) -> String
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    let Ok(input_text) = std::str::from_utf8(input_bytes) else {
        return encode_error_response("Invocation request must be valid UTF-8 JSON.");
    };

    let Some(command) = extract_command_name(input_text) else {
        return encode_error_response("Invocation request is missing a command field.");
    };

    if command != "inspect_pdf" {
        return encode_error_response("Unsupported command for core pdf plugin.");
    }

    let Some(byte_length) = total_file_size else {
        return encode_error_response("No input file attached to inspect_pdf invocation.");
    };
    if byte_length > MAX_INSPECTED_FILE_BYTES {
        return encode_error_response("Input PDF exceeds maximum supported size.");
    }

    let Some(metadata) = inspect_pdf_stream(byte_length, read_slice) else {
        return encode_error_response("Failed to read PDF slices from host sandbox.");
    };
    format!(
        "{{\"ok\":true,\"data\":{},\"error\":null}}",
        metadata.to_json()
    )
}

/// Inspects raw PDF bytes in a single streaming pass without external libraries.
#[must_use]
pub fn inspect_pdf_bytes(bytes: &[u8]) -> PdfMetadata {
    inspect_pdf_stream(bytes.len(), |offset, destination| {
        let slice = bytes.get(offset..)?;
        let count = slice.len().min(destination.len());
        destination[..count].copy_from_slice(&slice[..count]);
        Some(count)
    })
    .unwrap_or(PdfMetadata {
        byte_length: bytes.len(),
        estimated_page_count: 0,
        has_eof_marker: false,
        has_trailer: false,
        is_valid_pdf: false,
        pdf_version: None,
    })
}

/// Inspects a PDF of `total_size` bytes using fixed-size streaming reads into one reusable buffer.
#[must_use]
pub fn inspect_pdf_stream<F>(total_size: usize, mut read_slice: F) -> Option<PdfMetadata>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    if total_size == 0 {
        return Some(PdfMetadata {
            byte_length: 0,
            estimated_page_count: 0,
            has_eof_marker: false,
            has_trailer: false,
            is_valid_pdf: false,
            pdf_version: None,
        });
    }

    let buffer_capacity = total_size.min(STREAM_CHUNK_BYTES);
    let mut buffer = vec![0_u8; buffer_capacity];
    let mut scanner = PdfStreamScanner::default();
    let mut header_window = [0_u8; PDF_HEADER_SEARCH_WINDOW];
    let mut header_filled: usize = 0;
    let mut tail_window = [0_u8; PDF_TRAILER_SEARCH_WINDOW];
    let mut tail_filled: usize = 0;

    let mut offset: usize = 0;
    while offset < total_size {
        let remaining = total_size - offset;
        let requested = remaining.min(buffer.len());
        let read_count = read_slice(offset, &mut buffer[..requested])?;
        if read_count == 0 {
            break;
        }
        let chunk = &buffer[..read_count];
        if header_filled < PDF_HEADER_SEARCH_WINDOW {
            let take = (PDF_HEADER_SEARCH_WINDOW - header_filled).min(chunk.len());
            header_window[header_filled..header_filled + take].copy_from_slice(&chunk[..take]);
            header_filled += take;
        }
        scanner.feed(chunk);
        update_trailing_window(&mut tail_window, &mut tail_filled, chunk);
        offset = offset.saturating_add(read_count);
    }
    scanner.finish();

    let pdf_version = parse_pdf_header_version(&header_window[..header_filled]);
    let has_eof_marker = find_subslice(&tail_window[..tail_filled], b"%%EOF").is_some();
    let is_valid_pdf = pdf_version.is_some() && (has_eof_marker || scanner.has_trailer);
    Some(PdfMetadata {
        byte_length: total_size,
        estimated_page_count: scanner.estimated_page_count,
        has_eof_marker,
        has_trailer: scanner.has_trailer,
        is_valid_pdf,
        pdf_version,
    })
}

/// Allocates a guest linear-memory buffer of `length` bytes for host input writes.
#[no_mangle]
pub extern "C" fn stratomicon_alloc(length: i32) -> i32 {
    let Ok(byte_length) = usize::try_from(length) else {
        return 0;
    };
    if byte_length == 0 || byte_length > MAX_GUEST_JSON_BYTES {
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
    if address == 0 || byte_length == 0 || byte_length > MAX_GUEST_JSON_BYTES {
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

/// Handles a versioned ABI v2 `stratomicon_invoke` JSON request and returns packed `(ptr << 32) | len`.
#[no_mangle]
pub extern "C" fn stratomicon_invoke(pointer: i32, length: i32) -> i64 {
    let Some(input_bytes) = read_guest_bytes(pointer, length) else {
        return leak_json_response(&encode_error_response(
            "Invalid input buffer pointer or length.",
        ));
    };
    let total_file_size = query_host_file_size();
    let response_json = handle_invoke_with_reader(input_bytes, total_file_size, read_host_slice);
    leak_json_response(&response_json)
}

/// Returns packed `(ptr << 32) | len` pointing to the static ABI v2 plugin metadata JSON.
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

/// Maps one escaped byte following `\` inside a JSON string to its decoded character.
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

/// Decodes a JSON string literal starting at `opening_quote`, borrowing when unescaped.
fn decode_json_string_at(source: &str, opening_quote: usize) -> Option<Cow<'_, str>> {
    let bytes = source.as_bytes();
    let closing_quote = scan_json_string_end(bytes, opening_quote)?;
    let raw_slice = source.get(opening_quote + 1..closing_quote)?;
    if !raw_slice.as_bytes().contains(&b'\\') {
        return Some(Cow::Borrowed(raw_slice));
    }
    unescape_json_string(raw_slice).map(Cow::Owned)
}

/// Encodes a sanitized failure `WasmInvocationResponse` JSON string.
fn encode_error_response(message: &str) -> String {
    format!(
        "{{\"ok\":false,\"data\":null,\"error\":\"{}\"}}",
        escape_json_string(message)
    )
}

/// Returns the byte index of the first key inside a JSON object, or `None` if empty or invalid.
fn enter_json_object(bytes: &[u8]) -> Option<usize> {
    let object_start = skip_json_whitespace(bytes, 0);
    if bytes.get(object_start) != Some(&b'{') {
        return None;
    }
    let first_entry = skip_json_whitespace(bytes, object_start + 1);
    (bytes.get(first_entry) != Some(&b'}')).then_some(first_entry)
}

/// Escapes special JSON string characters for safe serialization.
fn escape_json_string(raw: &str) -> String {
    let mut output = String::with_capacity(raw.len());
    for character in raw.chars() {
        push_escaped_json_char(&mut output, character);
    }
    output
}

/// Extracts the top-level `"command"` string from a serialized `WasmInvocationRequest` object.
fn extract_command_name(source: &str) -> Option<Cow<'_, str>> {
    let bytes = source.as_bytes();
    let mut command_offset = None;
    scan_json_object_entries(bytes, |key_slice, value_start| {
        if key_slice == b"command" && command_offset.is_none() {
            command_offset = Some(value_start);
            return true;
        }
        false
    });
    decode_json_string_at(source, command_offset?)
}

/// Finds the first index of `needle` inside `haystack`.
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Returns true when `byte` terminates a PDF name token (whitespace or delimiter).
const fn is_pdf_delimiter_or_whitespace(byte: u8) -> bool {
    is_pdf_whitespace(byte) || matches!(byte, b'/' | b'<' | b'>' | b'[' | b']' | b'(' | b')' | b'%')
}

/// Returns true when `byte` is PDF whitespace (`SP`, `HT`, `CR`, `LF`, `FF`, or `NUL`).
const fn is_pdf_whitespace(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n' | 0x0C | 0x00)
}

/// Leaks a newly allocated UTF-8 response buffer into guest linear memory and returns `(ptr << 32) | len`.
fn leak_json_response(json: &str) -> i64 {
    let mut boxed = json.as_bytes().to_vec().into_boxed_slice();
    let length = boxed.len();
    if length == 0 || length > MAX_GUEST_JSON_BYTES {
        return 0;
    }
    let Some(packed) = pack_pointer_and_length(boxed.as_mut_ptr() as usize, length) else {
        return 0;
    };
    let _ = Box::into_raw(boxed);
    packed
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

/// Queries the attached read-only file length from the `stratomicon_host` ABI v2 import.
#[cfg(target_arch = "wasm32")]
fn query_host_file_size() -> Option<usize> {
    // SAFETY: `stratomicon_host::file_size` is a pure host-provided import returning `-1` or `>= 0`.
    let raw_size = unsafe { file_size() };
    usize::try_from(raw_size).ok()
}

/// Stub host file-size query for non-wasm32 native compilation targets.
#[cfg(not(target_arch = "wasm32"))]
const fn query_host_file_size() -> Option<usize> {
    None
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

/// Reads a bounded file slice at `offset` into `destination` through `stratomicon_host::read_file_slice`.
#[cfg(target_arch = "wasm32")]
fn read_host_slice(offset: usize, destination: &mut [u8]) -> Option<usize> {
    let offset_i64 = i64::try_from(offset).ok()?;
    let dest_ptr = i32::try_from(destination.as_mut_ptr() as usize).ok()?;
    let length_i32 = i32::try_from(destination.len()).ok()?;
    // SAFETY: `destination` is a valid mutable slice inside guest linear memory of length `length_i32`.
    let read_result = unsafe { read_file_slice(offset_i64, dest_ptr, length_i32) };
    let read_count = usize::try_from(read_result).ok()?;
    (read_count <= destination.len()).then_some(read_count)
}

/// Stub host slice reader for non-wasm32 native compilation targets.
#[cfg(not(target_arch = "wasm32"))]
fn read_host_slice(_offset: usize, _destination: &mut [u8]) -> Option<usize> {
    None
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

/// Maintains the trailing `PDF_TRAILER_SEARCH_WINDOW` bytes across streamed chunks without extra heap allocation.
fn update_trailing_window(
    window: &mut [u8; PDF_TRAILER_SEARCH_WINDOW],
    filled: &mut usize,
    chunk: &[u8],
) {
    if chunk.len() >= PDF_TRAILER_SEARCH_WINDOW {
        let start = chunk.len() - PDF_TRAILER_SEARCH_WINDOW;
        window.copy_from_slice(&chunk[start..]);
        *filled = PDF_TRAILER_SEARCH_WINDOW;
        return;
    }
    let combined = filled.saturating_add(chunk.len());
    if combined <= PDF_TRAILER_SEARCH_WINDOW {
        window[*filled..combined].copy_from_slice(chunk);
        *filled = combined;
        return;
    }
    let keep_old = PDF_TRAILER_SEARCH_WINDOW - chunk.len();
    let drop_old = *filled - keep_old;
    window.copy_within(drop_old..*filled, 0);
    window[keep_old..PDF_TRAILER_SEARCH_WINDOW].copy_from_slice(chunk);
    *filled = PDF_TRAILER_SEARCH_WINDOW;
}

/// Validates non-null address, bounded length, and non-overflowing end offset for guest slices.
const fn validate_guest_slice_bounds(address: usize, byte_length: usize) -> bool {
    address != 0
        && byte_length <= MAX_GUEST_JSON_BYTES
        && address.checked_add(byte_length).is_some()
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
    fn inspect_pdf_bytes_accepts_pdf_15_xref_stream_without_trailer_keyword() {
        let xref_stream_pdf = concat!(
            "%PDF-1.5\n",
            "1 0 obj << /Type /Page >> endobj\n",
            "startxref\n42\n%%EOF\n"
        );
        let metadata = inspect_pdf_bytes(xref_stream_pdf.as_bytes());
        assert!(metadata.is_valid_pdf);
        assert_eq!(metadata.pdf_version.as_deref(), Some("1.5"));
        assert_eq!(metadata.estimated_page_count, 1);
        assert!(metadata.has_trailer);
        assert!(metadata.has_eof_marker);
    }

    #[test]
    fn inspect_pdf_stream_handles_one_byte_chunks_and_adjacent_token_boundaries() {
        let edge_pdf = concat!(
            "%PDF-1.6\n",
            "/Type/Type /Page/Type /Page\n",
            "/Type /Pages\n",
            "/Type\t\r\n/Page",
        )
        .as_bytes();
        let mut full = edge_pdf.to_vec();
        full.extend_from_slice(b"\nstartxref\n10\n%%EOF");

        let single_byte = inspect_pdf_stream(full.len(), |offset, destination| {
            let byte = *full.get(offset)?;
            destination[0] = byte;
            Some(1)
        })
        .expect("1-byte chunk stream must succeed");
        let whole = inspect_pdf_bytes(&full);
        assert_eq!(single_byte, whole);
        assert!(whole.is_valid_pdf);
        assert_eq!(whole.pdf_version.as_deref(), Some("1.6"));
        assert_eq!(whole.estimated_page_count, 3);
        assert!(whole.has_trailer);
        assert!(whole.has_eof_marker);
    }

    #[test]
    fn inspect_pdf_stream_handles_four_mib_payload_with_split_markers_across_64k_boundary() {
        let mut pdf = Vec::with_capacity(4 * 1024 * 1024 + 512);
        pdf.extend_from_slice(b"%PDF-1.7\n");
        let pad_before_boundary = STREAM_CHUNK_BYTES - pdf.len() - 3;
        pdf.resize(pdf.len() + pad_before_boundary, b' ');
        // Split `/Type /Page` right across the 64 KiB chunk boundary.
        pdf.extend_from_slice(b"/Type /Page\n");
        let remaining_pad = (4_usize * 1024 * 1024).saturating_sub(pdf.len());
        pdf.resize(pdf.len() + remaining_pad, b'x');
        pdf.extend_from_slice(b"\n1 0 obj << /Type /Page >> endobj\ntrailer << >>\n%%EOF\n");

        let request =
            r#"{"abiVersion":2,"command":"inspect_pdf","payload":{"relativePath":"big.pdf"}}"#;
        let response =
            handle_invoke_with_reader(request.as_bytes(), Some(pdf.len()), |offset, dst| {
                let slice = pdf.get(offset..)?;
                let count = slice.len().min(dst.len());
                dst[..count].copy_from_slice(&slice[..count]);
                Some(count)
            });
        assert!(response.contains("\"ok\":true"), "got {response}");
        assert!(response.contains("\"isValidPdf\":true"), "got {response}");
        assert!(
            response.contains("\"pdfVersion\":\"1.7\""),
            "got {response}"
        );
        assert!(
            response.contains("\"estimatedPageCount\":2"),
            "split boundary page must be counted: {response}"
        );
        assert!(response.contains("\"hasTrailer\":true"), "got {response}");
        assert!(response.contains("\"hasEofMarker\":true"), "got {response}");
    }

    #[test]
    fn handle_invoke_with_reader_rejects_unknown_command_missing_file_and_oversized_file() {
        let unknown = r#"{"abiVersion":2,"command":"unknown_cmd","payload":{}}"#;
        let unknown_response = handle_invoke_with_reader(unknown.as_bytes(), None, |_, _| None);
        assert!(unknown_response.contains("\"ok\":false"));
        assert!(unknown_response.contains("Unsupported command"));

        let missing_file = r#"{"abiVersion":2,"command":"inspect_pdf","payload":{}}"#;
        let missing_response =
            handle_invoke_with_reader(missing_file.as_bytes(), None, |_, _| None);
        assert!(missing_response.contains("\"ok\":false"));
        assert!(missing_response.contains("No input file attached"));

        let oversized_response = handle_invoke_with_reader(
            missing_file.as_bytes(),
            Some(MAX_INSPECTED_FILE_BYTES + 1),
            |_, _| None,
        );
        assert!(oversized_response.contains("\"ok\":false"));
        assert!(oversized_response.contains("exceeds maximum"));

        let invalid_utf8 = handle_invoke_with_reader(&[0xFF, 0xFE], None, |_, _| None);
        assert!(invalid_utf8.contains("valid UTF-8"));
    }

    #[test]
    fn handle_invoke_with_reader_ignores_nested_command_key_in_payload() {
        let request = concat!(
            "{\"payload\":{\"command\":\"fake\",\"nested\":{\"note\":\"quoted \\\"command\\\"\"}},",
            "\"abiVersion\":2,\"command\":\"inspect_pdf\"}"
        );
        let response = handle_invoke_with_reader(
            request.as_bytes(),
            Some(MINIMAL_TWO_PAGE_PDF.len()),
            |offset, dst| {
                let slice = MINIMAL_TWO_PAGE_PDF.get(offset..)?;
                let count = slice.len().min(dst.len());
                dst[..count].copy_from_slice(&slice[..count]);
                Some(count)
            },
        );
        assert!(response.contains("\"ok\":true"), "got {response}");
        assert!(
            response.contains("\"estimatedPageCount\":2"),
            "got {response}"
        );
    }

    #[test]
    fn plugin_info_declares_abi_v2_and_empty_pdf_is_invalid() {
        assert!(PLUGIN_INFO_JSON.contains("\"abiVersion\":2"));
        assert_eq!(ABI_VERSION, 2);
        let empty = inspect_pdf_bytes(&[]);
        assert!(!empty.is_valid_pdf);
        assert_eq!(empty.byte_length, 0);
        assert_eq!(empty.estimated_page_count, 0);
    }

    #[test]
    fn alloc_and_dealloc_reject_zero_negative_and_oversized_requests() {
        assert_eq!(stratomicon_alloc(0), 0);
        assert_eq!(stratomicon_alloc(-1), 0);
        assert_eq!(stratomicon_alloc(i32::MAX), 0);
        stratomicon_dealloc(0, 16);
        stratomicon_dealloc(-1, 16);
        stratomicon_dealloc(16, 0);
        stratomicon_dealloc(16, -1);
    }
}
