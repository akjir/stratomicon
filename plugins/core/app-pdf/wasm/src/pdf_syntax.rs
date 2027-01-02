// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded PDF object lexer, recursive-descent value parser, string decoder (UTF-16BE, UTF-8,
//! `PDFDocEncoding`), and pure-ASCII canonical object serializer.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fmt::Write;

/// Maximum dictionary or array entries decoded from one PDF container.
pub(crate) const MAX_PDF_COLLECTION_ITEMS: usize = 4_096;

/// Maximum container nesting depth permitted during recursive PDF parsing.
pub(crate) const MAX_PDF_DEPTH: usize = 32;

/// Maximum byte length of a single decoded PDF string literal or hex string.
const MAX_PDF_STRING_BYTES: usize = 65_536;

/// Maximum decoded UTF-8 scalar count retained for a single `/Info` string field.
const MAX_DECODED_INFO_SCALARS: usize = 512;

/// Lookup table mapping `PDFDocEncoding` bytes `0x80..=0x9F` to Unicode scalars.
const PDF_DOC_ENCODING_80_9F: [char; 32] = [
    '\u{2022}', '\u{2020}', '\u{2021}', '\u{2026}', '\u{2014}', '\u{2013}', '\u{0192}', '\u{2044}',
    '\u{2039}', '\u{203A}', '\u{2212}', '\u{2030}', '\u{201E}', '\u{201C}', '\u{201D}', '\u{2018}',
    '\u{2019}', '\u{201A}', '\u{2122}', '\u{FB01}', '\u{FB02}', '\u{0141}', '\u{0152}', '\u{0160}',
    '\u{0178}', '\u{017D}', '\u{0131}', '\u{0142}', '\u{0153}', '\u{0161}', '\u{017E}', '\u{FFFD}',
];

/// Parsed PDF value AST node.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum PdfValue {
    Array(Vec<Self>),
    Bool(bool),
    Dict(Vec<(Vec<u8>, Self)>),
    Int(i64),
    Name(Vec<u8>),
    Null,
    Real(String),
    Ref(u32, u16),
    Str(Vec<u8>),
}

impl PdfValue {
    /// Returns the dictionary entry slice when this value is [`Self::Dict`].
    #[must_use]
    pub(crate) fn as_dict(&self) -> Option<&[(Vec<u8>, Self)]> {
        match self {
            Self::Dict(entries) => Some(entries),
            _ => None,
        }
    }

    /// Returns the array item slice when this value is [`Self::Array`].
    #[must_use]
    pub(crate) fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }

    /// Returns the integer value when this value is [`Self::Int`].
    #[must_use]
    pub(crate) const fn as_i64(&self) -> Option<i64> {
        match self {
            Self::Int(value) => Some(*value),
            _ => None,
        }
    }

    /// Returns the floating-point numeric value when this value is [`Self::Int`] or [`Self::Real`].
    #[must_use]
    pub(crate) fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Int(value) => Some(f64::from(i32::try_from(*value).ok()?)),
            Self::Real(text) => text.parse::<f64>().ok().filter(|number| number.is_finite()),
            _ => None,
        }
    }

    /// Returns the UTF-8 name string (without leading `/`) when this value is [`Self::Name`].
    #[must_use]
    pub(crate) fn as_name(&self) -> Option<&str> {
        match self {
            Self::Name(name) => std::str::from_utf8(name).ok(),
            _ => None,
        }
    }

    /// Returns the indirect object reference `(obj_num, generation)` when this value is [`Self::Ref`].
    #[must_use]
    pub(crate) const fn as_ref(&self) -> Option<(u32, u16)> {
        match self {
            Self::Ref(obj_num, generation) => Some((*obj_num, *generation)),
            _ => None,
        }
    }

    /// Returns the raw byte slice when this value is [`Self::Str`].
    #[must_use]
    pub(crate) fn as_bytes(&self) -> Option<&[u8]> {
        match self {
            Self::Str(bytes) => Some(bytes.as_slice()),
            _ => None,
        }
    }

    /// Looks up a key inside a [`Self::Dict`] (returning the last value if repeated per PDF spec).
    #[must_use]
    pub(crate) fn dict_get(&self, key: &str) -> Option<&Self> {
        let entries = self.as_dict()?;
        entries
            .iter()
            .rev()
            .find(|(entry_key, _)| entry_key.as_slice() == key.as_bytes())
            .map(|(_, value)| value)
    }

    /// Collects all direct and nested indirect object IDs referenced by this value.
    pub(crate) fn collect_refs(&self, out: &mut Vec<u32>, skip_dict_key: Option<&str>) {
        match self {
            Self::Ref(obj_num, _) => out.push(*obj_num),
            Self::Array(items) => {
                for item in items {
                    item.collect_refs(out, None);
                }
            }
            Self::Dict(entries) => {
                for (key, value) in entries {
                    if skip_dict_key.is_some_and(|ignored| key.as_slice() == ignored.as_bytes()) {
                        continue;
                    }
                    value.collect_refs(out, None);
                }
            }
            Self::Bool(_)
            | Self::Int(_)
            | Self::Name(_)
            | Self::Null
            | Self::Real(_)
            | Self::Str(_) => {}
        }
    }
}

/// Cursor-based bounded PDF syntax parser operating over a byte slice.
pub(crate) struct PdfParser<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> PdfParser<'a> {
    /// Creates a parser starting at `offset` inside `bytes`.
    #[must_use]
    pub(crate) const fn new(bytes: &'a [u8], offset: usize) -> Self {
        Self { bytes, offset }
    }

    /// Returns the current cursor byte offset.
    #[must_use]
    pub(crate) const fn offset(&self) -> usize {
        self.offset
    }

    /// Parses one PDF value (including indirect references `N G R`) enforcing `MAX_PDF_DEPTH`.
    pub(crate) fn parse_value(&mut self) -> Option<PdfValue> {
        self.parse_value_depth(0)
    }

    /// Parses one indirect object definition `<obj_num> <gen_num> obj <value>`.
    pub(crate) fn parse_indirect_object_header(&mut self) -> Option<(u32, u16)> {
        self.skip_ws_and_comments();
        let obj_num = u32::try_from(self.parse_non_negative_int()?).ok()?;
        let gen_num = u16::try_from(self.parse_non_negative_int()?).ok()?;
        self.skip_ws_and_comments();
        if !self.consume_keyword(b"obj") {
            return None;
        }
        Some((obj_num, gen_num))
    }

    /// Parses a non-negative base-10 integer token after skipping whitespace and comments.
    pub(crate) fn parse_non_negative_int(&mut self) -> Option<u64> {
        self.skip_ws_and_comments();
        let start = self.offset;
        while self.bytes.get(self.offset).is_some_and(u8::is_ascii_digit) {
            self.offset += 1;
        }
        if self.offset == start {
            return None;
        }
        if self
            .bytes
            .get(self.offset)
            .is_some_and(|&next| !is_pdf_delimiter_or_whitespace(next))
        {
            return None;
        }
        let text = std::str::from_utf8(self.bytes.get(start..self.offset)?).ok()?;
        text.parse::<u64>().ok()
    }

    /// Consumes `keyword` if it sits at the cursor followed by whitespace, delimiter, or EOF.
    pub(crate) fn consume_keyword(&mut self, keyword: &[u8]) -> bool {
        self.skip_ws_and_comments();
        let end = self.offset.saturating_add(keyword.len());
        if self.bytes.get(self.offset..end) != Some(keyword) {
            return false;
        }
        if self
            .bytes
            .get(end)
            .is_some_and(|&next| !is_pdf_delimiter_or_whitespace(next))
        {
            return false;
        }
        self.offset = end;
        true
    }

    /// Skips PDF whitespace and `% ...` comments until the next syntactic token.
    pub(crate) fn skip_ws_and_comments(&mut self) {
        while let Some(&byte) = self.bytes.get(self.offset) {
            if is_pdf_whitespace(byte) {
                self.offset += 1;
            } else if byte == b'%' {
                self.offset += 1;
                while let Some(&comment_byte) = self.bytes.get(self.offset) {
                    self.offset += 1;
                    if comment_byte == b'\n' || comment_byte == b'\r' {
                        break;
                    }
                }
            } else {
                break;
            }
        }
    }

    /// Parses an array `[ ... ]` folding `Int Int R` triples into [`PdfValue::Ref`].
    fn parse_array(&mut self, depth: usize) -> Option<PdfValue> {
        if depth >= MAX_PDF_DEPTH || self.bytes.get(self.offset) != Some(&b'[') {
            return None;
        }
        self.offset += 1;
        let mut items = Vec::new();
        loop {
            self.skip_ws_and_comments();
            if self.bytes.get(self.offset) == Some(&b']') {
                self.offset += 1;
                return Some(PdfValue::Array(items));
            }
            if items.len() >= MAX_PDF_COLLECTION_ITEMS {
                return None;
            }
            let item = self.parse_value_depth(depth + 1)?;
            items.push(item);
        }
    }

    /// Parses a dictionary `<< /Key Value ... >>`.
    fn parse_dict(&mut self, depth: usize) -> Option<PdfValue> {
        if depth >= MAX_PDF_DEPTH || self.bytes.get(self.offset..self.offset + 2) != Some(b"<<") {
            return None;
        }
        self.offset += 2;
        let mut entries = Vec::new();
        loop {
            self.skip_ws_and_comments();
            if self.bytes.get(self.offset..self.offset + 2) == Some(b">>") {
                self.offset += 2;
                return Some(PdfValue::Dict(entries));
            }
            if entries.len() >= MAX_PDF_COLLECTION_ITEMS {
                return None;
            }
            let key = self.parse_name()?;
            let value = self.parse_value_depth(depth + 1)?;
            entries.push((key, value));
        }
    }

    /// Parses a hexadecimal PDF string `<48656C6C6F>`.
    fn parse_hex_string(&mut self) -> Option<PdfValue> {
        if self.bytes.get(self.offset) != Some(&b'<') {
            return None;
        }
        self.offset += 1;
        let mut decoded = Vec::new();
        let mut high_nibble: Option<u8> = None;

        while let Some(&byte) = self.bytes.get(self.offset) {
            self.offset += 1;
            if byte == b'>' {
                if let Some(high) = high_nibble {
                    if decoded.len() >= MAX_PDF_STRING_BYTES {
                        return None;
                    }
                    decoded.push(high << 4);
                }
                return Some(PdfValue::Str(decoded));
            }
            if is_pdf_whitespace(byte) {
                continue;
            }
            let nibble = decode_hex_nibble(byte)?;
            if let Some(high) = high_nibble.take() {
                if decoded.len() >= MAX_PDF_STRING_BYTES {
                    return None;
                }
                decoded.push((high << 4) | nibble);
            } else {
                high_nibble = Some(nibble);
            }
        }
        None
    }

    /// Parses a literal PDF string `(...)` with balanced parentheses and escapes.
    fn parse_literal_string(&mut self) -> Option<PdfValue> {
        if self.bytes.get(self.offset) != Some(&b'(') {
            return None;
        }
        self.offset += 1;
        let mut decoded = Vec::new();
        let mut paren_depth: usize = 1;

        while let Some(&byte) = self.bytes.get(self.offset) {
            self.offset += 1;
            if byte == b'\\' {
                let escaped = *self.bytes.get(self.offset)?;
                self.offset += 1;
                match escaped {
                    b'\n' => continue,
                    b'\r' => {
                        if self.bytes.get(self.offset) == Some(&b'\n') {
                            self.offset += 1;
                        }
                        continue;
                    }
                    b'n' => push_bounded_byte(&mut decoded, b'\n')?,
                    b'r' => push_bounded_byte(&mut decoded, b'\r')?,
                    b't' => push_bounded_byte(&mut decoded, b'\t')?,
                    b'b' => push_bounded_byte(&mut decoded, 0x08)?,
                    b'f' => push_bounded_byte(&mut decoded, 0x0C)?,
                    b'(' | b')' | b'\\' => push_bounded_byte(&mut decoded, escaped)?,
                    b'0'..=b'7' => {
                        let mut value = u16::from(escaped - b'0');
                        for _ in 0..2 {
                            if let Some(&digit @ b'0'..=b'7') = self.bytes.get(self.offset) {
                                value = value * 8 + u16::from(digit - b'0');
                                self.offset += 1;
                            } else {
                                break;
                            }
                        }
                        push_bounded_byte(&mut decoded, u8::try_from(value & 0xFF).unwrap_or(0))?;
                    }
                    other => push_bounded_byte(&mut decoded, other)?,
                }
                continue;
            }
            if byte == b'(' {
                paren_depth += 1;
                push_bounded_byte(&mut decoded, byte)?;
                continue;
            }
            if byte == b')' {
                paren_depth -= 1;
                if paren_depth == 0 {
                    return Some(PdfValue::Str(decoded));
                }
                push_bounded_byte(&mut decoded, byte)?;
                continue;
            }
            if byte == b'\r' {
                if self.bytes.get(self.offset) == Some(&b'\n') {
                    self.offset += 1;
                }
                push_bounded_byte(&mut decoded, b'\n')?;
                continue;
            }
            push_bounded_byte(&mut decoded, byte)?;
        }
        None
    }

    /// Parses a PDF name token `/Name#20With#20Hex` and returns the unescaped raw bytes without `/`.
    fn parse_name(&mut self) -> Option<Vec<u8>> {
        self.skip_ws_and_comments();
        if self.bytes.get(self.offset) != Some(&b'/') {
            return None;
        }
        self.offset += 1;
        let mut raw = Vec::new();
        while let Some(&byte) = self.bytes.get(self.offset) {
            if is_pdf_delimiter_or_whitespace(byte) {
                break;
            }
            if byte == b'#' {
                if let (Some(&hi), Some(&lo)) = (
                    self.bytes.get(self.offset + 1),
                    self.bytes.get(self.offset + 2),
                ) {
                    if let (Some(high), Some(low)) = (decode_hex_nibble(hi), decode_hex_nibble(lo))
                    {
                        raw.push((high << 4) | low);
                        self.offset += 3;
                        if raw.len() > 256 {
                            return None;
                        }
                        continue;
                    }
                }
            }
            raw.push(byte);
            self.offset += 1;
            if raw.len() > 256 {
                return None;
            }
        }
        Some(raw)
    }

    /// Parses a signed integer, real number, or indirect object reference (`N G R`), fast-pathing
    /// plain integers whenever the next non-whitespace byte cannot start a generation number.
    fn parse_number_or_ref(&mut self) -> Option<PdfValue> {
        let token_start = self.offset;
        let token = self.read_regular_token()?;
        if let Ok(first_int) = token.parse::<i64>() {
            if first_int >= 0 {
                if let Ok(obj_num) = u32::try_from(first_int) {
                    let saved = self.offset;
                    let mut probe = saved;
                    while self
                        .bytes
                        .get(probe)
                        .is_some_and(|&byte| is_pdf_whitespace(byte))
                    {
                        probe += 1;
                    }
                    if self
                        .bytes
                        .get(probe)
                        .is_some_and(|&byte| byte.is_ascii_digit() || byte == b'%')
                    {
                        self.offset = probe;
                        if let Some(gen_u64) = self.parse_non_negative_int() {
                            if let Ok(gen_num) = u16::try_from(gen_u64) {
                                if self.consume_keyword(b"R") {
                                    return Some(PdfValue::Ref(obj_num, gen_num));
                                }
                            }
                        }
                        self.offset = saved;
                    }
                }
            }
            return Some(PdfValue::Int(first_int));
        }
        if is_valid_pdf_real(token) {
            return Some(PdfValue::Real(token.to_owned()));
        }
        self.offset = token_start;
        None
    }

    /// Parses a single PDF value at recursion depth `depth`.
    fn parse_value_depth(&mut self, depth: usize) -> Option<PdfValue> {
        if depth >= MAX_PDF_DEPTH {
            return None;
        }
        self.skip_ws_and_comments();
        let &first = self.bytes.get(self.offset)?;
        match first {
            b'/' => self.parse_name().map(PdfValue::Name),
            b'(' => self.parse_literal_string(),
            b'[' => self.parse_array(depth),
            b'<' => {
                if self.bytes.get(self.offset + 1) == Some(&b'<') {
                    self.parse_dict(depth)
                } else {
                    self.parse_hex_string()
                }
            }
            b'+' | b'-' | b'.' | b'0'..=b'9' => self.parse_number_or_ref(),
            _ => {
                let token = self.read_regular_token()?;
                match token {
                    "true" => Some(PdfValue::Bool(true)),
                    "false" => Some(PdfValue::Bool(false)),
                    "null" => Some(PdfValue::Null),
                    _ => None,
                }
            }
        }
    }

    /// Reads a contiguous regular PDF token stopping before whitespace or delimiter bytes.
    fn read_regular_token(&mut self) -> Option<&'a str> {
        let start = self.offset;
        while let Some(&byte) = self.bytes.get(self.offset) {
            if is_pdf_delimiter_or_whitespace(byte) {
                break;
            }
            self.offset += 1;
        }
        if self.offset == start {
            return None;
        }
        std::str::from_utf8(self.bytes.get(start..self.offset)?).ok()
    }
}

/// Decodes a raw PDF string (UTF-16BE BOM, UTF-8 BOM, or `PDFDocEncoding`) into sanitized UTF-8.
#[must_use]
pub(crate) fn decode_pdf_text_string(raw: &[u8]) -> Option<String> {
    let decoded = if raw.starts_with(&[0xFE, 0xFF]) {
        decode_utf16_be(&raw[2..])
    } else if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        String::from_utf8_lossy(&raw[3..]).into_owned()
    } else {
        decode_pdf_doc_encoding(raw)
    };
    let sanitized: String = decoded
        .trim()
        .chars()
        .filter(|character| !character.is_control() && !is_bidi_control(*character))
        .take(MAX_DECODED_INFO_SCALARS)
        .collect();
    (!sanitized.is_empty()).then_some(sanitized)
}

/// Encodes a UTF-8 string into a pure-ASCII PDF string token (ASCII `(...)` or UTF-16BE `<FEFF...>`).
#[must_use]
pub(crate) fn encode_pdf_text_string_ascii(text: &str) -> String {
    if text
        .bytes()
        .all(|byte| (0x20..=0x7E).contains(&byte) && byte != b'(' && byte != b')' && byte != b'\\')
    {
        return format!("({text})");
    }
    let mut output = String::with_capacity(6 + text.len() * 4);
    output.push_str("<FEFF");
    for code_unit in text.encode_utf16() {
        let _ = write!(output, "{code_unit:04X}");
    }
    output.push('>');
    output
}

/// Returns true when `byte` terminates a PDF name or regular token.
#[must_use]
pub(crate) const fn is_pdf_delimiter_or_whitespace(byte: u8) -> bool {
    is_pdf_whitespace(byte)
        || matches!(
            byte,
            b'/' | b'<' | b'>' | b'[' | b']' | b'(' | b')' | b'{' | b'}' | b'%'
        )
}

/// Returns true when `byte` is PDF whitespace (`SP`, `HT`, `CR`, `LF`, `FF`, or `NUL`).
#[must_use]
pub(crate) const fn is_pdf_whitespace(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n' | 0x0C | 0x00)
}

/// Serializes `value` as 100% pure 7-bit ASCII PDF syntax, remapping indirect references through
/// `object_remap` (replacing references to unemitted objects with `null`).
pub(crate) fn serialize_pdf_value_ascii(
    value: &PdfValue,
    object_remap: &BTreeMap<u32, u32>,
    output: &mut String,
) {
    match value {
        PdfValue::Null => output.push_str("null"),
        PdfValue::Bool(true) => output.push_str("true"),
        PdfValue::Bool(false) => output.push_str("false"),
        PdfValue::Int(number) => {
            let _ = write!(output, "{number}");
        }
        PdfValue::Real(text) => output.push_str(text),
        PdfValue::Name(name) => write_pdf_name_ascii(name, output),
        PdfValue::Str(bytes) => write_pdf_bytes_ascii(bytes, output),
        PdfValue::Ref(old_obj, _) => {
            if let Some(&new_obj) = object_remap.get(old_obj) {
                let _ = write!(output, "{new_obj} 0 R");
            } else {
                output.push_str("null");
            }
        }
        PdfValue::Array(items) => {
            output.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    output.push(' ');
                }
                serialize_pdf_value_ascii(item, object_remap, output);
            }
            output.push(']');
        }
        PdfValue::Dict(entries) => {
            output.push_str("<<");
            for (key, entry_value) in entries {
                output.push(' ');
                write_pdf_name_ascii(key, output);
                output.push(' ');
                serialize_pdf_value_ascii(entry_value, object_remap, output);
            }
            output.push_str(" >>");
        }
    }
}

/// Writes a PDF name token from raw bytes, escaping `#`, whitespace, delimiters, and non-ASCII or
/// non-printable bytes as `#XX`.
pub(crate) fn write_pdf_name_ascii(name: &[u8], output: &mut String) {
    output.push('/');
    for &byte in name {
        if (0x21..=0x7E).contains(&byte) && byte != b'#' && !is_pdf_delimiter_or_whitespace(byte) {
            output.push(char::from(byte));
        } else {
            let _ = write!(output, "#{byte:02X}");
        }
    }
}

/// Decodes one ASCII hex digit into its `0..=15` value.
const fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Decodes `PDFDocEncoding` bytes into a Rust `String`.
fn decode_pdf_doc_encoding(raw: &[u8]) -> String {
    let mut output = String::with_capacity(raw.len());
    for &byte in raw {
        let character = match byte {
            0x00..=0x7F | 0xA0..=0xFF => char::from(byte),
            0x80..=0x9F => PDF_DOC_ENCODING_80_9F[usize::from(byte - 0x80)],
        };
        output.push(character);
    }
    output
}

/// Decodes UTF-16BE bytes (without BOM) into a Rust `String`.
fn decode_utf16_be(raw: &[u8]) -> String {
    let mut units = Vec::with_capacity(raw.len() / 2);
    let mut index: usize = 0;
    while index + 1 < raw.len() {
        units.push(u16::from_be_bytes([raw[index], raw[index + 1]]));
        index += 2;
    }
    String::from_utf16_lossy(&units)
}

/// Returns true when `character` is a Unicode bidirectional control scalar.
const fn is_bidi_control(character: char) -> bool {
    matches!(
        character,
        '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
}

/// Returns true when `token` is a valid PDF real number (`[+-]?(\d+\.\d*|\.\d+)`).
fn is_valid_pdf_real(token: &str) -> bool {
    let body = token
        .strip_prefix('+')
        .or_else(|| token.strip_prefix('-'))
        .unwrap_or(token);
    let mut saw_dot = false;
    let mut saw_digit = false;
    for byte in body.bytes() {
        if byte == b'.' {
            if saw_dot {
                return false;
            }
            saw_dot = true;
        } else if byte.is_ascii_digit() {
            saw_digit = true;
        } else {
            return false;
        }
    }
    saw_dot && saw_digit
}

/// Appends one byte to `buffer` while enforcing [`MAX_PDF_STRING_BYTES`].
fn push_bounded_byte(buffer: &mut Vec<u8>, byte: u8) -> Option<()> {
    if buffer.len() >= MAX_PDF_STRING_BYTES {
        return None;
    }
    buffer.push(byte);
    Some(())
}

/// Writes raw PDF string bytes using pure 7-bit ASCII (escaped `(...)` for printable ASCII or `<HEX>`).
fn write_pdf_bytes_ascii(bytes: &[u8], output: &mut String) {
    if bytes.iter().all(|&byte| (0x20..=0x7E).contains(&byte)) {
        output.push('(');
        for &byte in bytes {
            if matches!(byte, b'(' | b')' | b'\\') {
                output.push('\\');
            }
            output.push(char::from(byte));
        }
        output.push(')');
        return;
    }
    output.push('<');
    for &byte in bytes {
        let _ = write!(output, "{byte:02X}");
    }
    output.push('>');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_parser_decodes_nested_dicts_arrays_refs_names_and_strings() {
        let raw = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Title (Hello \\(PDF\\)) /Hex <414243> /Esc#20Key true >>";
        let mut parser = PdfParser::new(raw, 0);
        let value = parser.parse_value().expect("valid dict");
        assert_eq!(
            value.dict_get("Type").and_then(PdfValue::as_name),
            Some("Page")
        );
        assert_eq!(
            value.dict_get("Parent").and_then(PdfValue::as_ref),
            Some((2, 0))
        );
        assert_eq!(
            value.dict_get("Title").and_then(PdfValue::as_bytes),
            Some(&b"Hello (PDF)"[..])
        );
        assert_eq!(
            value.dict_get("Hex").and_then(PdfValue::as_bytes),
            Some(&b"ABC"[..])
        );
        assert_eq!(value.dict_get("Esc Key"), Some(&PdfValue::Bool(true)));
    }

    #[test]
    fn decode_pdf_text_string_handles_utf16be_utf8_and_pdf_doc_encoding() {
        let utf16_be = [0xFE, 0xFF, 0x00, b'A', 0x00, 0xE4];
        assert_eq!(
            decode_pdf_text_string(&utf16_be).as_deref(),
            Some("A\u{00E4}")
        );
        assert_eq!(
            decode_pdf_text_string(b"\xEF\xBB\xBFReport \xE2\x80\x94 2026").as_deref(),
            Some("Report \u{2014} 2026")
        );
        assert_eq!(
            decode_pdf_text_string(&[b'T', b'e', b's', b't', 0x80]).as_deref(),
            Some("Test\u{2022}")
        );
    }

    #[test]
    fn serialize_pdf_value_ascii_remaps_refs_and_nullifies_missing_targets() {
        let value = PdfValue::Dict(vec![
            (b"Keep".to_vec(), PdfValue::Ref(10, 0)),
            (b"Drop".to_vec(), PdfValue::Ref(99, 0)),
            (b"Bin".to_vec(), PdfValue::Str(vec![0xFE, 0xFF, 0x00, 0x41])),
        ]);
        let mut remap = BTreeMap::new();
        remap.insert(10, 4);
        let mut output = String::new();
        serialize_pdf_value_ascii(&value, &remap, &mut output);
        assert_eq!(output, "<< /Keep 4 0 R /Drop null /Bin <FEFF0041> >>");
        assert!(output.is_ascii());
    }

    #[test]
    fn pdf_name_preserves_non_utf8_bytes_through_parse_and_ascii_serialize() {
        let raw = b"<< /BaseFont /Font#E9 /Font#E9 /Alias#FF#20Name >>";
        let mut parser = PdfParser::new(raw, 0);
        let parsed = parser
            .parse_value()
            .expect("valid dict with raw byte names");
        let base_font = parsed.dict_get("BaseFont").expect("BaseFont key");
        assert!(matches!(base_font, PdfValue::Name(bytes) if bytes == b"Font\xE9"));
        assert_eq!(base_font.as_name(), None);

        let mut serialized = String::new();
        serialize_pdf_value_ascii(&parsed, &BTreeMap::new(), &mut serialized);
        assert_eq!(
            serialized,
            "<< /BaseFont /Font#E9 /Font#E9 /Alias#FF#20Name >>"
        );
        assert!(serialized.is_ascii());

        let mut reparsed = PdfParser::new(serialized.as_bytes(), 0);
        assert_eq!(reparsed.parse_value(), Some(parsed));
    }

    #[test]
    fn parse_number_or_ref_fast_path_preserves_ints_arrays_and_commented_refs() {
        let raw = b"<< /Length 4096 /Rotate 90 /Kids [1 0 R 2 % comment\n 0 R] /Coords [0 10 20 30] /Neg -5 >>";
        let mut parser = PdfParser::new(raw, 0);
        let parsed = parser.parse_value().expect("valid dict");
        assert_eq!(parsed.dict_get("Length"), Some(&PdfValue::Int(4096)));
        assert_eq!(parsed.dict_get("Rotate"), Some(&PdfValue::Int(90)));
        assert_eq!(parsed.dict_get("Neg"), Some(&PdfValue::Int(-5)));
        assert_eq!(
            parsed.dict_get("Kids"),
            Some(&PdfValue::Array(vec![
                PdfValue::Ref(1, 0),
                PdfValue::Ref(2, 0),
            ]))
        );
        assert_eq!(
            parsed.dict_get("Coords"),
            Some(&PdfValue::Array(vec![
                PdfValue::Int(0),
                PdfValue::Int(10),
                PdfValue::Int(20),
                PdfValue::Int(30),
            ]))
        );
    }
}
