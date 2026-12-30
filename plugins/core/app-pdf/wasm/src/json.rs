// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Zero-dependency JSON request scanning, transform payload decoding, string escaping, and ABI v2
//! response encoding.

#![forbid(unsafe_code)]

use std::borrow::Cow;
use std::fmt::Write;

/// Maximum Unicode scalar count permitted in a user-provided `/Info` metadata string.
const MAX_INFO_FIELD_SCALARS: usize = 512;

/// Maximum pages requested in a single transform plan.
pub const MAX_TRANSFORM_PAGES: usize = 4_096;

/// Metadata update mode applied to the output PDF.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum MetadataTransform {
    /// Preserve existing `/Info` and `/Metadata` stream when present.
    #[default]
    Keep,
    /// Replace `/Info` with sanitized caller-provided fields and omit `/Metadata` XMP stream.
    Set(PdfInfoUpdate),
    /// Remove `/Info` and `/Metadata` XMP stream completely.
    Strip,
}

/// One requested output page entry (1-based source page index + clockwise rotation delta).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PageTransformSpec {
    pub page: u32,
    pub rotate_delta: u16,
}

/// Sanitized `/Info` metadata fields written when [`MetadataTransform::Set`] is active.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PdfInfoUpdate {
    pub author: Option<String>,
    pub creator: Option<String>,
    pub keywords: Option<String>,
    pub subject: Option<String>,
    pub title: Option<String>,
}

/// Input request specifying which pages to emit and how metadata should be handled.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PdfTransformRequest {
    pub metadata: MetadataTransform,
    pub pages: Vec<PageTransformSpec>,
}

/// Encodes a sanitized failure `WasmInvocationResponse` JSON string.
#[must_use]
pub(crate) fn encode_error_response(message: &str) -> String {
    format!(
        "{{\"ok\":false,\"data\":null,\"error\":\"{}\"}}",
        escape_json_string(message)
    )
}

/// Encodes a successful `WasmInvocationResponse` JSON string wrapping pre-encoded `data_json`.
#[must_use]
pub(crate) fn encode_ok_response(data_json: &str) -> String {
    format!("{{\"ok\":true,\"data\":{data_json},\"error\":null}}")
}

/// Encodes an optional UTF-8 string as either a quoted JSON string or `null`.
#[must_use]
pub(crate) fn encode_optional_string(value: Option<&str>) -> String {
    match value {
        Some(text) => format!("\"{}\"", escape_json_string(text)),
        None => "null".to_owned(),
    }
}

/// Escapes special JSON string characters for safe serialization.
#[must_use]
pub(crate) fn escape_json_string(raw: &str) -> String {
    let mut output = String::with_capacity(escaped_json_str_len(raw));
    push_escaped_json_str(&mut output, raw);
    output
}

/// Returns the exact UTF-8 byte length that [`push_escaped_json_str`] writes for `raw`.
#[must_use]
pub(crate) fn escaped_json_str_len(raw: &str) -> usize {
    raw.chars().fold(0_usize, |total, character| {
        total.saturating_add(escaped_json_char_len(character))
    })
}

/// Extracts the top-level `"command"` string from a serialized `WasmInvocationRequest` object.
#[must_use]
pub(crate) fn extract_command_name(source: &str) -> Option<Cow<'_, str>> {
    let bytes = source.as_bytes();
    let mut command_offset = None;
    scan_json_object_entries(bytes, 0, |key_slice, value_start| {
        if key_slice == b"command" && command_offset.is_none() {
            command_offset = Some(value_start);
            return true;
        }
        false
    });
    decode_json_string_at(source, command_offset?)
}

/// Parses the `"payload"` object of a `plan_pdf_transform` `WasmInvocationRequest`.
pub(crate) fn extract_transform_request(source: &str) -> Result<PdfTransformRequest, &'static str> {
    let bytes = source.as_bytes();
    let mut payload_offset = None;
    scan_json_object_entries(bytes, 0, |key_slice, value_start| {
        if key_slice == b"payload" && payload_offset.is_none() {
            payload_offset = Some(value_start);
            return true;
        }
        false
    });
    let payload_start = payload_offset.ok_or("Missing payload object in transform request.")?;
    if bytes.get(payload_start) != Some(&b'{') {
        return Err("Transform payload must be a JSON object.");
    }

    let mut pages_offset = None;
    let mut metadata_offset = None;
    scan_json_object_entries(bytes, payload_start, |key_slice, value_start| {
        if key_slice == b"pages" && pages_offset.is_none() {
            pages_offset = Some(value_start);
        } else if key_slice == b"metadata" && metadata_offset.is_none() {
            metadata_offset = Some(value_start);
        }
        false
    });

    let pages_start = pages_offset.ok_or("Transform request is missing a pages array.")?;
    let pages = parse_pages_array(source, pages_start)?;
    let metadata = match metadata_offset {
        Some(offset) if bytes.get(offset) == Some(&b'{') => parse_metadata_object(source, offset)?,
        Some(offset) if bytes.get(offset..offset + 4) == Some(b"null") => MetadataTransform::Keep,
        Some(_) => return Err("Transform metadata field must be an object or null."),
        None => MetadataTransform::Keep,
    };

    Ok(PdfTransformRequest { metadata, pages })
}

/// Appends `raw` with JSON string escaping directly into `output` without intermediate allocations.
pub(crate) fn push_escaped_json_str(output: &mut String, raw: &str) {
    for character in raw.chars() {
        push_escaped_json_char(output, character);
    }
}

/// Advances past `,` to the next JSON object key, or returns `None` at `}` or malformed input.
fn advance_to_next_entry(bytes: &[u8], after_value: usize) -> Option<usize> {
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
        b'b' => Some('\x08'),
        b'f' => Some('\x0C'),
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

/// Parses a non-negative JSON integer token starting at `value_start`.
fn decode_json_u32_at(bytes: &[u8], value_start: usize) -> Option<u32> {
    let end = skip_json_primitive(bytes, value_start)?;
    let token = std::str::from_utf8(bytes.get(value_start..end)?).ok()?;
    token.parse::<u32>().ok()
}

/// Returns the byte index of the first key inside a JSON object starting at `object_offset`.
fn enter_json_object(bytes: &[u8], object_offset: usize) -> Option<usize> {
    let object_start = skip_json_whitespace(bytes, object_offset);
    if bytes.get(object_start) != Some(&b'{') {
        return None;
    }
    let first_entry = skip_json_whitespace(bytes, object_start + 1);
    (bytes.get(first_entry) != Some(&b'}')).then_some(first_entry)
}

/// Returns the exact JSON-escaped UTF-8 byte length for a single Unicode scalar.
const fn escaped_json_char_len(character: char) -> usize {
    match character {
        '\\' | '"' | '\n' | '\r' | '\t' => 2,
        control if (control as u32) < 0x20 => 6,
        other => other.len_utf8(),
    }
}

/// Parses a JSON `"metadata"` object into a validated [`MetadataTransform`].
fn parse_metadata_object(
    source: &str,
    object_offset: usize,
) -> Result<MetadataTransform, &'static str> {
    let bytes = source.as_bytes();
    let mut mode: Option<String> = None;
    let mut info = PdfInfoUpdate::default();
    let mut invalid_field = false;

    scan_json_object_entries(bytes, object_offset, |key_slice, value_start| {
        match key_slice {
            b"mode" => match decode_json_string_at(source, value_start) {
                Some(value) => mode = Some(value.into_owned()),
                None => invalid_field = true,
            },
            b"title" => {
                if !parse_optional_info_field(source, value_start, &mut info.title) {
                    invalid_field = true;
                }
            }
            b"author" => {
                if !parse_optional_info_field(source, value_start, &mut info.author) {
                    invalid_field = true;
                }
            }
            b"subject" => {
                if !parse_optional_info_field(source, value_start, &mut info.subject) {
                    invalid_field = true;
                }
            }
            b"keywords" => {
                if !parse_optional_info_field(source, value_start, &mut info.keywords) {
                    invalid_field = true;
                }
            }
            b"creator" => {
                if !parse_optional_info_field(source, value_start, &mut info.creator) {
                    invalid_field = true;
                }
            }
            _ => {}
        }
        invalid_field
    });

    if invalid_field {
        return Err("Metadata fields must be strings (<= 512 chars) or null.");
    }
    match mode.as_deref().unwrap_or("keep") {
        "keep" => Ok(MetadataTransform::Keep),
        "strip" => Ok(MetadataTransform::Strip),
        "set" => Ok(MetadataTransform::Set(info)),
        _ => Err("Unsupported metadata mode (expected keep, strip, or set)."),
    }
}

/// Parses an optional JSON string or `null` into `target`, enforcing length and control-char bounds.
fn parse_optional_info_field(
    source: &str,
    value_start: usize,
    target: &mut Option<String>,
) -> bool {
    let bytes = source.as_bytes();
    if bytes.get(value_start..value_start + 4) == Some(b"null") {
        *target = None;
        return true;
    }
    let Some(decoded) = decode_json_string_at(source, value_start) else {
        return false;
    };
    let trimmed = decoded.trim();
    if trimmed.chars().count() > MAX_INFO_FIELD_SCALARS {
        return false;
    }
    if trimmed.is_empty() {
        *target = None;
    } else {
        let sanitized: String = trimmed
            .chars()
            .filter(|character| !character.is_control() && !is_bidi_control(*character))
            .collect();
        *target = (!sanitized.is_empty()).then_some(sanitized);
    }
    true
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

/// Parses a `"pages"` JSON array of `{ "page": <1-based>, "rotateDelta"?: <0|90|180|270> }` items
/// (also accepting bare 1-based integers).
fn parse_pages_array(
    source: &str,
    array_start: usize,
) -> Result<Vec<PageTransformSpec>, &'static str> {
    let bytes = source.as_bytes();
    if bytes.get(array_start) != Some(&b'[') {
        return Err("Transform pages field must be a JSON array.");
    }
    let mut offset = skip_json_whitespace(bytes, array_start + 1);
    if bytes.get(offset) == Some(&b']') {
        return Err("Transform pages array must contain at least one page.");
    }

    let mut pages = Vec::new();
    while offset < bytes.len() {
        if pages.len() >= MAX_TRANSFORM_PAGES {
            return Err("Transform pages array exceeds maximum supported page count.");
        }
        let item = match bytes.get(offset) {
            Some(b'{') => parse_single_page_object(bytes, offset)?,
            Some(b'0'..=b'9') => {
                let page = decode_json_u32_at(bytes, offset)
                    .ok_or("Page entry must be a positive 1-based page number.")?;
                PageTransformSpec {
                    page,
                    rotate_delta: 0,
                }
            }
            _ => return Err("Each page entry must be an object or 1-based page integer."),
        };
        pages.push(item);
        let after_item = skip_json_value(bytes, offset)
            .ok_or("Malformed entry inside transform pages array.")?;
        let next_token = skip_json_whitespace(bytes, after_item);
        match bytes.get(next_token) {
            Some(b',') => offset = skip_json_whitespace(bytes, next_token + 1),
            Some(b']') => return Ok(pages),
            _ => return Err("Expected ',' or ']' in transform pages array."),
        }
    }
    Err("Unterminated transform pages array.")
}

/// Parses one `{ "page": <u32>, "rotateDelta"?: <0|90|180|270> }` JSON object.
fn parse_single_page_object(
    bytes: &[u8],
    object_offset: usize,
) -> Result<PageTransformSpec, &'static str> {
    let mut page: Option<u32> = None;
    let mut rotate_delta: u16 = 0;
    let mut invalid = false;

    scan_json_object_entries(bytes, object_offset, |key_slice, value_start| {
        match key_slice {
            b"page" => match decode_json_u32_at(bytes, value_start) {
                Some(parsed) => page = Some(parsed),
                None => invalid = true,
            },
            b"rotateDelta" => match decode_json_u32_at(bytes, value_start) {
                Some(0) => rotate_delta = 0,
                Some(90) => rotate_delta = 90,
                Some(180) => rotate_delta = 180,
                Some(270) => rotate_delta = 270,
                _ => invalid = true,
            },
            _ => {}
        }
        invalid
    });

    if invalid {
        return Err("Invalid page number or rotateDelta (expected 0, 90, 180, or 270).");
    }
    let page_number = page.ok_or("Page object is missing a page number.")?;
    Ok(PageTransformSpec {
        page: page_number,
        rotate_delta,
    })
}

/// Returns true when `character` is a Unicode bidirectional control scalar.
const fn is_bidi_control(character: char) -> bool {
    matches!(
        character,
        '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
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

/// Visits direct key-value headers of a JSON object starting at `object_offset`.
fn scan_json_object_entries(
    bytes: &[u8],
    object_offset: usize,
    mut visitor: impl FnMut(&[u8], usize) -> bool,
) {
    let Some(mut offset) = enter_json_object(bytes, object_offset) else {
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
        let Some(next_offset) = advance_to_next_entry(bytes, after_value) else {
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
            offset = offset.saturating_add(2);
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

/// Decodes a 4-hex-digit `\uXXXX` escape starting at `hex_start`.
fn parse_hex_u16(bytes: &[u8], hex_start: usize) -> Option<u16> {
    let slice = bytes.get(hex_start..hex_start + 4)?;
    let text = std::str::from_utf8(slice).ok()?;
    u16::from_str_radix(text, 16).ok()
}

/// Decodes supported JSON escape sequences (including `\uXXXX` and surrogate pairs) inside `raw_slice`.
fn unescape_json_string(raw_slice: &str) -> Option<String> {
    let bytes = raw_slice.as_bytes();
    let mut decoded = String::with_capacity(raw_slice.len());
    let mut index: usize = 0;

    while let Some(&current) = bytes.get(index) {
        if current == b'\\' {
            let escaped = *bytes.get(index + 1)?;
            if escaped == b'u' {
                let first_unit = parse_hex_u16(bytes, index + 2)?;
                index += 6;
                if (0xD800..=0xDBFF).contains(&first_unit) {
                    if bytes.get(index..index + 2) != Some(b"\\u") {
                        return None;
                    }
                    let second_unit = parse_hex_u16(bytes, index + 2)?;
                    if !(0xDC00..=0xDFFF).contains(&second_unit) {
                        return None;
                    }
                    index += 6;
                    let scalar = 0x10000
                        + ((u32::from(first_unit) - 0xD800) << 10)
                        + (u32::from(second_unit) - 0xDC00);
                    decoded.push(char::from_u32(scalar)?);
                } else {
                    decoded.push(char::from_u32(u32::from(first_unit))?);
                }
                continue;
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_json_string_escapes_quotes_backslashes_and_control_bytes() {
        assert_eq!(
            escape_json_string("a\"b\\c\n\r\t\x00\x1f"),
            "a\\\"b\\\\c\\n\\r\\t\\u0000\\u001f"
        );
    }

    #[test]
    fn extract_command_name_handles_nested_payloads_escapes_and_malformed_json() {
        let nested = concat!(
            "{\"payload\":{\"command\":\"fake\",\"nested\":{\"note\":\"quoted \\\"command\\\"\"}},",
            "\"abiVersion\":2,\"command\":\"inspect_pdf\"}"
        );
        assert_eq!(extract_command_name(nested).as_deref(), Some("inspect_pdf"));

        let escaped = r#"{"command":"plan\u005fpdf\u005ftransform"}"#;
        assert_eq!(
            extract_command_name(escaped).as_deref(),
            Some("plan_pdf_transform")
        );

        assert_eq!(extract_command_name("{}"), None);
        assert_eq!(extract_command_name("[]"), None);
        assert_eq!(extract_command_name("{\"command\":\"unterminated\\"), None);
    }

    #[test]
    fn extract_transform_request_parses_pages_rotations_and_metadata_modes() {
        let request = concat!(
            "{\"abiVersion\":2,\"command\":\"plan_pdf_transform\",\"payload\":{",
            "\"relativePath\":\"docs/report.pdf\",",
            "\"pages\":[{\"page\":3,\"rotateDelta\":90},1,{\"page\":2,\"rotateDelta\":270}],",
            "\"metadata\":{\"mode\":\"set\",\"title\":\"Quarterly\\u0020Report\",\"author\":\"Alice\",\"subject\":null}",
            "}}"
        );
        let parsed = extract_transform_request(request).expect("valid transform request");
        assert_eq!(
            parsed.pages,
            vec![
                PageTransformSpec {
                    page: 3,
                    rotate_delta: 90
                },
                PageTransformSpec {
                    page: 1,
                    rotate_delta: 0
                },
                PageTransformSpec {
                    page: 2,
                    rotate_delta: 270
                },
            ]
        );
        assert_eq!(
            parsed.metadata,
            MetadataTransform::Set(PdfInfoUpdate {
                author: Some("Alice".to_owned()),
                creator: None,
                keywords: None,
                subject: None,
                title: Some("Quarterly Report".to_owned()),
            })
        );

        let invalid_rotate =
            r#"{"command":"plan_pdf_transform","payload":{"pages":[{"page":1,"rotateDelta":45}]}}"#;
        assert!(extract_transform_request(invalid_rotate).is_err());

        let empty_pages = r#"{"command":"plan_pdf_transform","payload":{"pages":[]}}"#;
        assert!(extract_transform_request(empty_pages).is_err());
    }
}
