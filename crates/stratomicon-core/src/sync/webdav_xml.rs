// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, zero-dependency, single-pass `O(N)` RFC 4918 `WebDAV` `207 Multi-Status` XML parser.
//!
//! Enforces strict size and nesting depth limits, rejects `<!DOCTYPE` / `<!ENTITY` declarations
//! (XXE / Billion Laughs protection), maintains an explicit XML namespace stack to handle
//! arbitrary `DAV:` prefixes (`D:`, `d:`, `lp1:`, default `xmlns="DAV:"`, mixed element-level
//! namespaces, and non-DAV extensions such as Nextcloud `oc:`/`nc:`), and filters `<propstat>`
//! blocks strictly to HTTP `200` status entries.

use std::collections::BTreeMap;
use std::rc::Rc;

use stratomicon_library::{days_from_civil, NomUtcTimestamp, SECONDS_PER_DAY};

use crate::sync::remote::{RemoteError, MAX_REMOTE_OBJECTS};

/// Exact RFC 4918 `WebDAV` XML namespace URI.
const DAV_NAMESPACE: &str = "DAV:";

/// Maximum permitted UTF-8 byte length of a single `PROPFIND` XML response body (`16 MiB`).
pub const MAX_PROPFIND_XML_BYTES: usize = 16 * 1024 * 1024;

/// Maximum permitted XML element nesting depth inside a `207 Multi-Status` payload.
const MAX_XML_DEPTH: usize = 32;

/// Maximum permitted byte length accumulated inside a single XML text element (`8 KiB`).
const MAX_XML_TEXT_BYTES: usize = 8_192;

/// One parsed `<response>` item extracted from a `WebDAV` `207 Multi-Status` XML payload.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DavPropfindEntry {
    /// Optional `<getcontentlength>` byte count reported in a `200` `<propstat>`.
    pub content_length: Option<u64>,
    /// Optional raw `<getetag>` token reported in a `200` `<propstat>`.
    pub etag: Option<String>,
    /// Exact `<href>` string from the `<response>` element.
    pub href: String,
    /// True when `<resourcetype>` contained a `DAV:collection` child element.
    pub is_collection: bool,
    /// Optional parsed `<getlastmodified>` UTC timestamp reported in a `200` `<propstat>`.
    pub last_modified: Option<NomUtcTimestamp>,
}

/// Active XML element frame tracked on the parser's explicit copy-on-write namespace stack.
struct ElementFrame {
    local_name: String,
    namespace: String,
    /// Shared namespace prefix map (`""` key represents the default `xmlns="..."` declaration).
    namespaces: Rc<BTreeMap<String, String>>,
}

/// Mutable accumulation state while scanning one `<propstat>` element.
#[derive(Default)]
struct PropstatBuilder {
    content_length: Option<u64>,
    etag: Option<String>,
    is_collection: bool,
    last_modified: Option<NomUtcTimestamp>,
    status_ok: Option<bool>,
}

/// Mutable accumulation state while scanning one `<response>` element.
#[derive(Default)]
struct ResponseBuilder {
    content_length: Option<u64>,
    etag: Option<String>,
    href: Option<String>,
    is_collection: bool,
    last_modified: Option<NomUtcTimestamp>,
}

/// Stateful streaming parser converting a `207 Multi-Status` XML document into [`DavPropfindEntry`] records.
struct MultistatusParser<'a> {
    bytes: &'a [u8],
    cursor: usize,
    entries: Vec<DavPropfindEntry>,
    propstat: Option<PropstatBuilder>,
    response: Option<ResponseBuilder>,
    saw_multistatus: bool,
    stack: Vec<ElementFrame>,
    text_buffer: String,
}

impl<'a> MultistatusParser<'a> {
    /// Creates a new bounded parser positioned after any optional UTF-8 BOM.
    fn new(input: &'a str) -> Self {
        let stripped = input.strip_prefix('\u{FEFF}').unwrap_or(input);
        Self {
            bytes: stripped.as_bytes(),
            cursor: 0,
            entries: Vec::new(),
            propstat: None,
            response: None,
            saw_multistatus: false,
            stack: Vec::with_capacity(8),
            text_buffer: String::new(),
        }
    }

    /// Parses the entire `207 Multi-Status` XML document in one linear pass.
    fn parse(mut self) -> Result<Vec<DavPropfindEntry>, RemoteError> {
        while self.cursor < self.bytes.len() {
            if self.bytes[self.cursor] == b'<' {
                self.parse_markup()?;
            } else {
                self.parse_text()?;
            }
        }
        if !self.stack.is_empty() {
            return Err(RemoteError::CorruptData {
                path: "<propfind>".to_owned(),
                reason: "unclosed XML element in PROPFIND multistatus response".to_owned(),
            });
        }
        if !self.saw_multistatus {
            return Err(RemoteError::CorruptData {
                path: "<propfind>".to_owned(),
                reason: "PROPFIND response missing DAV:multistatus root element".to_owned(),
            });
        }
        Ok(self.entries)
    }

    /// Parses a `<...>` markup construct (comment, CDATA, PI, DTD rejection, closing or opening tag).
    fn parse_markup(&mut self) -> Result<(), RemoteError> {
        let rest = &self.bytes[self.cursor..];
        if rest.starts_with(b"<!--") {
            let Some(end_rel) = find_bytes(&rest[4..], b"-->") else {
                return Err(xml_corrupt("unterminated XML comment in PROPFIND response"));
            };
            self.cursor += 4 + end_rel + 3;
            return Ok(());
        }
        if rest.starts_with(b"<![CDATA[") {
            let Some(end_rel) = find_bytes(&rest[9..], b"]]>") else {
                return Err(xml_corrupt(
                    "unterminated CDATA section in PROPFIND response",
                ));
            };
            let cdata = std::str::from_utf8(&rest[9..9 + end_rel])
                .map_err(|_| xml_corrupt("invalid UTF-8 inside CDATA section"))?;
            self.append_text_if_capturing(cdata)?;
            self.cursor += 9 + end_rel + 3;
            return Ok(());
        }
        if rest.starts_with(b"<?") {
            let Some(end_rel) = find_bytes(&rest[2..], b"?>") else {
                return Err(xml_corrupt(
                    "unterminated XML processing instruction in PROPFIND response",
                ));
            };
            self.cursor += 2 + end_rel + 2;
            return Ok(());
        }
        if rest.starts_with(b"<!") {
            return Err(xml_corrupt(
                "XML DOCTYPE/ENTITY declarations are forbidden in PROPFIND responses",
            ));
        }
        if rest.starts_with(b"</") {
            return self.parse_closing_tag();
        }
        self.parse_opening_tag()
    }

    /// Parses an XML closing tag `</name>` and reconciles stack/builder transitions.
    fn parse_closing_tag(&mut self) -> Result<(), RemoteError> {
        let start = self.cursor + 2;
        let Some(gt_rel) = find_byte(&self.bytes[start..], b'>') else {
            return Err(xml_corrupt("unterminated closing XML tag"));
        };
        let raw_name = std::str::from_utf8(&self.bytes[start..start + gt_rel])
            .map_err(|_| xml_corrupt("invalid UTF-8 in closing XML tag"))?
            .trim();
        let (_, expected_local) = split_qname(raw_name);
        let Some(frame) = self.stack.pop() else {
            return Err(xml_corrupt("unexpected closing XML tag"));
        };
        if frame.local_name != expected_local {
            return Err(xml_corrupt(
                "mismatched closing XML tag in PROPFIND response",
            ));
        }
        self.cursor = start + gt_rel + 1;
        self.on_element_end(&frame)?;
        Ok(())
    }

    /// Parses an XML opening or self-closing tag `<name attrs... />`.
    fn parse_opening_tag(&mut self) -> Result<(), RemoteError> {
        let mut index = self.cursor + 1;
        let name_start = index;
        while index < self.bytes.len()
            && !self.bytes[index].is_ascii_whitespace()
            && !matches!(self.bytes[index], b'/' | b'>')
        {
            index += 1;
        }
        if index == name_start {
            return Err(xml_corrupt("empty XML tag name in PROPFIND response"));
        }
        let raw_qname = std::str::from_utf8(&self.bytes[name_start..index])
            .map_err(|_| xml_corrupt("invalid UTF-8 in XML tag name"))?;
        let parsed_attrs = parse_tag_attributes(self.bytes, index)?;
        self.cursor = parsed_attrs.next_cursor;

        if self.stack.len() >= MAX_XML_DEPTH {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_XML_DEPTH,
                path: "<propfind>".to_owned(),
            });
        }

        let mut namespaces = self.stack.last().map_or_else(
            || Rc::new(BTreeMap::new()),
            |parent| Rc::clone(&parent.namespaces),
        );
        for (attr_name, attr_value) in parsed_attrs.attrs {
            if attr_name == "xmlns" {
                Rc::make_mut(&mut namespaces).insert(String::new(), attr_value);
            } else if let Some(prefix) = attr_name.strip_prefix("xmlns:") {
                if !prefix.is_empty() {
                    Rc::make_mut(&mut namespaces).insert(prefix.to_owned(), attr_value);
                }
            }
        }

        let (prefix, local_name) = split_qname(raw_qname);
        let namespace = namespaces
            .get(prefix.unwrap_or(""))
            .cloned()
            .unwrap_or_default();

        let frame = ElementFrame {
            local_name: local_name.to_owned(),
            namespace,
            namespaces,
        };
        self.on_element_start(&frame);
        if parsed_attrs.self_closing {
            self.on_element_end(&frame)?;
        } else {
            self.stack.push(frame);
        }
        Ok(())
    }

    /// Parses character data between tags, decoding XML entities when inside a captured leaf element.
    fn parse_text(&mut self) -> Result<(), RemoteError> {
        let start = self.cursor;
        while self.cursor < self.bytes.len() && self.bytes[self.cursor] != b'<' {
            self.cursor += 1;
        }
        if !self.is_capturing_text() {
            return Ok(());
        }
        let raw_text = std::str::from_utf8(&self.bytes[start..self.cursor])
            .map_err(|_| xml_corrupt("invalid UTF-8 in XML text node"))?;
        let decoded = decode_xml_entities(raw_text)?;
        self.append_text_if_capturing(&decoded)
    }

    /// Appends decoded text into `text_buffer` under [`MAX_XML_TEXT_BYTES`] when capturing a leaf tag.
    fn append_text_if_capturing(&mut self, slice: &str) -> Result<(), RemoteError> {
        if !self.is_capturing_text() {
            return Ok(());
        }
        if self.text_buffer.len().saturating_add(slice.len()) > MAX_XML_TEXT_BYTES {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_XML_TEXT_BYTES,
                path: "<propfind>".to_owned(),
            });
        }
        self.text_buffer.push_str(slice);
        Ok(())
    }

    /// Returns `true` when the active element stack points to a `DAV:` text leaf we extract.
    fn is_capturing_text(&self) -> bool {
        let Some(top) = self.stack.last() else {
            return false;
        };
        if top.namespace != DAV_NAMESPACE {
            return false;
        }
        matches!(
            top.local_name.as_str(),
            "href" | "status" | "getetag" | "getcontentlength" | "getlastmodified"
        )
    }

    /// Handles state transitions upon entering an XML element.
    fn on_element_start(&mut self, frame: &ElementFrame) {
        if frame.namespace != DAV_NAMESPACE {
            return;
        }
        match frame.local_name.as_str() {
            "multistatus" if self.stack.is_empty() => {
                self.saw_multistatus = true;
            }
            "response" if self.parent_is_dav("multistatus") => {
                self.response = Some(ResponseBuilder::default());
            }
            "propstat" if self.parent_is_dav("response") => {
                self.propstat = Some(PropstatBuilder::default());
            }
            "collection" if self.parent_is_dav("resourcetype") => {
                if let Some(propstat) = self.propstat.as_mut() {
                    propstat.is_collection = true;
                }
            }
            "href" | "status" | "getetag" | "getcontentlength" | "getlastmodified" => {
                self.text_buffer.clear();
            }
            _ => {}
        }
    }

    /// Handles state transitions upon leaving an XML element.
    fn on_element_end(&mut self, frame: &ElementFrame) -> Result<(), RemoteError> {
        if frame.namespace != DAV_NAMESPACE {
            return Ok(());
        }
        match frame.local_name.as_str() {
            "href" if self.parent_is_dav("response") => {
                if let Some(response) = self.response.as_mut() {
                    let href = self.text_buffer.trim().to_owned();
                    if !href.is_empty() && response.href.is_none() {
                        response.href = Some(href);
                    }
                }
                self.text_buffer.clear();
            }
            "status" if self.parent_is_dav("propstat") => {
                if let Some(propstat) = self.propstat.as_mut() {
                    propstat.status_ok = Some(is_http_200_status_line(&self.text_buffer));
                }
                self.text_buffer.clear();
            }
            "getetag" if self.parent_is_dav("prop") => {
                if let Some(propstat) = self.propstat.as_mut() {
                    let trimmed = self.text_buffer.trim();
                    if !trimmed.is_empty() {
                        propstat.etag = Some(trimmed.to_owned());
                    }
                }
                self.text_buffer.clear();
            }
            "getcontentlength" if self.parent_is_dav("prop") => {
                if let Some(propstat) = self.propstat.as_mut() {
                    if let Ok(length) = self.text_buffer.trim().parse::<u64>() {
                        propstat.content_length = Some(length);
                    }
                }
                self.text_buffer.clear();
            }
            "getlastmodified" if self.parent_is_dav("prop") => {
                if let Some(propstat) = self.propstat.as_mut() {
                    propstat.last_modified = parse_http_or_iso_timestamp(self.text_buffer.trim());
                }
                self.text_buffer.clear();
            }
            "propstat" if self.parent_is_dav("response") => {
                if let (Some(propstat), Some(response)) =
                    (self.propstat.take(), self.response.as_mut())
                {
                    if propstat.status_ok.unwrap_or(true) {
                        if propstat.is_collection {
                            response.is_collection = true;
                        }
                        if propstat.etag.is_some() {
                            response.etag = propstat.etag;
                        }
                        if propstat.content_length.is_some() {
                            response.content_length = propstat.content_length;
                        }
                        if propstat.last_modified.is_some() {
                            response.last_modified = propstat.last_modified;
                        }
                    }
                }
            }
            "response" if self.parent_is_dav("multistatus") => {
                if let Some(response) = self.response.take() {
                    if let Some(href) = response.href {
                        if self.entries.len() >= MAX_REMOTE_OBJECTS {
                            return Err(RemoteError::LimitExceeded {
                                limit: MAX_REMOTE_OBJECTS,
                                path: "<propfind>".to_owned(),
                            });
                        }
                        self.entries.push(DavPropfindEntry {
                            content_length: response.content_length,
                            etag: response.etag,
                            href,
                            is_collection: response.is_collection,
                            last_modified: response.last_modified,
                        });
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Returns `true` when the immediate parent on `self.stack` is `<DAV:expected_local>`.
    fn parent_is_dav(&self, expected_local: &str) -> bool {
        self.stack.last().is_some_and(|parent| {
            parent.namespace == DAV_NAMESPACE && parent.local_name == expected_local
        })
    }
}

/// Parses an RFC 4918 `207 Multi-Status` XML body into [`DavPropfindEntry`] records.
///
/// # Errors
///
/// Returns [`RemoteError::LimitExceeded`] when the payload exceeds [`MAX_PROPFIND_XML_BYTES`],
/// nesting depth, or object count bounds, or [`RemoteError::CorruptData`] on malformed XML or
/// forbidden `<!DOCTYPE`/`<!ENTITY` declarations.
pub fn parse_propfind_multistatus(xml: &str) -> Result<Vec<DavPropfindEntry>, RemoteError> {
    if xml.len() > MAX_PROPFIND_XML_BYTES {
        return Err(RemoteError::LimitExceeded {
            limit: MAX_PROPFIND_XML_BYTES,
            path: "<propfind>".to_owned(),
        });
    }
    MultistatusParser::new(xml).parse()
}

/// Parses an RFC 9110 HTTP-date (`IMF-fixdate`, e.g. `Tue, 15 Nov 2026 08:12:31 GMT`) or strict
/// ISO-8601 UTC timestamp (`2026-11-15T08:12:31Z`) into a [`NomUtcTimestamp`].
#[must_use]
pub fn parse_http_or_iso_timestamp(raw: &str) -> Option<NomUtcTimestamp> {
    let trimmed = raw.trim();
    if let Some(parsed) = NomUtcTimestamp::parse_strict(trimmed) {
        return Some(parsed);
    }
    parse_imf_fixdate(trimmed)
}

/// Decodes XML built-in entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`) and numeric char refs.
fn decode_xml_entities(input: &str) -> Result<String, RemoteError> {
    if !input.as_bytes().contains(&b'&') {
        return Ok(input.to_owned());
    }
    let mut output = String::with_capacity(input.len());
    let mut cursor = 0;
    while cursor < input.len() {
        let rest = &input[cursor..];
        let Some(amp_pos) = rest.find('&') else {
            output.push_str(rest);
            break;
        };
        output.push_str(&rest[..amp_pos]);
        let after_amp = &rest[amp_pos + 1..];
        let Some(semi_pos) = after_amp.find(';') else {
            return Err(xml_corrupt("unterminated XML entity reference"));
        };
        let entity = &after_amp[..semi_pos];
        match entity {
            "amp" => output.push('&'),
            "lt" => output.push('<'),
            "gt" => output.push('>'),
            "quot" => output.push('"'),
            "apos" => output.push('\''),
            _ if entity.starts_with('#') => {
                let codepoint = parse_numeric_char_ref(entity)?;
                output.push(codepoint);
            }
            _ => return Err(xml_corrupt("unsupported XML entity reference")),
        }
        cursor += amp_pos + 1 + semi_pos + 1;
    }
    Ok(output)
}

/// Finds the first index of `needle` inside `haystack`.
fn find_byte(haystack: &[u8], needle: u8) -> Option<usize> {
    haystack.iter().position(|&b| b == needle)
}

/// Finds the first starting index of byte slice `needle` inside `haystack`.
fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Returns `true` when a `<DAV:status>` line represents an HTTP `200` success status.
fn is_http_200_status_line(raw: &str) -> bool {
    let mut parts = raw.split_ascii_whitespace();
    let Some(protocol) = parts.next() else {
        return false;
    };
    let Some(code) = parts.next() else {
        return false;
    };
    protocol.starts_with("HTTP/") && code == "200"
}

/// Parses an RFC 9110 `IMF-fixdate` (`Day, DD Mon YYYY HH:MM:SS GMT`) into [`NomUtcTimestamp`].
fn parse_imf_fixdate(raw: &str) -> Option<NomUtcTimestamp> {
    let after_comma = match raw.split_once(',') {
        Some((_, rest)) => rest.trim(),
        None => raw,
    };
    let parts: Vec<&str> = after_comma.split_ascii_whitespace().collect();
    if parts.len() != 5 {
        return None;
    }
    if !parts[4].eq_ignore_ascii_case("GMT") && !parts[4].eq_ignore_ascii_case("UTC") {
        return None;
    }
    let day = parts[0].parse::<u8>().ok()?;
    let month = match parts[1] {
        "Jan" => 1_u8,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year = parts[2].parse::<u16>().ok()?;
    let mut time_parts = parts[3].split(':');
    let hour = time_parts.next()?.parse::<u8>().ok()?;
    let minute = time_parts.next()?.parse::<u8>().ok()?;
    let second = time_parts.next()?.parse::<u8>().ok()?;
    if time_parts.next().is_some() {
        return None;
    }
    let candidate = NomUtcTimestamp {
        day,
        hour,
        minute,
        month,
        second,
        year,
    };
    if !candidate.is_valid() {
        return None;
    }
    // Roundtrip via days_from_civil to guarantee valid UTC seconds representation.
    let days = days_from_civil(i32::from(candidate.year), candidate.month, candidate.day);
    let secs = days.checked_mul(SECONDS_PER_DAY)?.checked_add(
        i64::from(candidate.hour) * 3_600
            + i64::from(candidate.minute) * 60
            + i64::from(candidate.second),
    )?;
    NomUtcTimestamp::from_utc_seconds(secs)
}

/// Parses a decimal (`#65`) or hexadecimal (`#x41`) numeric XML character reference.
fn parse_numeric_char_ref(entity: &str) -> Result<char, RemoteError> {
    let digits = entity.strip_prefix('#').unwrap_or_default();
    let code = if let Some(hex) = digits
        .strip_prefix('x')
        .or_else(|| digits.strip_prefix('X'))
    {
        u32::from_str_radix(hex, 16).map_err(|_| xml_corrupt("invalid hex XML char reference"))?
    } else {
        digits
            .parse::<u32>()
            .map_err(|_| xml_corrupt("invalid decimal XML char reference"))?
    };
    if code == 0 {
        return Err(xml_corrupt("forbidden NUL character reference in XML"));
    }
    char::from_u32(code).ok_or_else(|| xml_corrupt("invalid Unicode scalar in XML char reference"))
}

/// Parsed opening XML tag attributes and closing delimiter state.
struct ParsedTagAttributes {
    attrs: Vec<(String, String)>,
    next_cursor: usize,
    self_closing: bool,
}

/// Parses XML tag attributes starting at `start_index`.
fn parse_tag_attributes(
    bytes: &[u8],
    start_index: usize,
) -> Result<ParsedTagAttributes, RemoteError> {
    let mut index = start_index;
    let mut attrs = Vec::new();
    while index < bytes.len() {
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() {
            return Err(xml_corrupt("unterminated opening XML tag"));
        }
        if bytes[index] == b'>' {
            return Ok(ParsedTagAttributes {
                attrs,
                next_cursor: index + 1,
                self_closing: false,
            });
        }
        if bytes[index] == b'/' {
            if bytes.get(index + 1) == Some(&b'>') {
                return Ok(ParsedTagAttributes {
                    attrs,
                    next_cursor: index + 2,
                    self_closing: true,
                });
            }
            return Err(xml_corrupt("malformed self-closing XML tag"));
        }

        let key_start = index;
        while index < bytes.len()
            && !bytes[index].is_ascii_whitespace()
            && !matches!(bytes[index], b'=' | b'/' | b'>')
        {
            index += 1;
        }
        let key = std::str::from_utf8(&bytes[key_start..index])
            .map_err(|_| xml_corrupt("invalid UTF-8 in XML attribute name"))?;
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if bytes.get(index) != Some(&b'=') {
            return Err(xml_corrupt("XML attribute missing '='"));
        }
        index += 1;
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        let Some(&quote) = bytes.get(index).filter(|b| matches!(b, b'"' | b'\'')) else {
            return Err(xml_corrupt("XML attribute value must be quoted"));
        };
        index += 1;
        let val_start = index;
        while index < bytes.len() && bytes[index] != quote {
            index += 1;
        }
        if index >= bytes.len() {
            return Err(xml_corrupt("unterminated XML attribute value"));
        }
        let raw_val = std::str::from_utf8(&bytes[val_start..index])
            .map_err(|_| xml_corrupt("invalid UTF-8 in XML attribute value"))?;
        let decoded_val = decode_xml_entities(raw_val)?;
        attrs.push((key.to_owned(), decoded_val));
        index += 1;
    }
    Err(xml_corrupt("unterminated opening XML tag"))
}

/// Splits an XML `QName` into `(optional_prefix, local_name)`.
fn split_qname(qname: &str) -> (Option<&str>, &str) {
    match qname.split_once(':') {
        Some((prefix, local)) => (Some(prefix), local),
        None => (None, qname),
    }
}

/// Constructs a standardized [`RemoteError::CorruptData`] diagnostic for malformed XML.
fn xml_corrupt(reason: &str) -> RemoteError {
    RemoteError::CorruptData {
        path: "<propfind>".to_owned(),
        reason: reason.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_nextcloud_d_prefix_apache_upper_prefix_and_default_namespace_variants() {
        let nextcloud_xml = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
  <!-- root collection -->
  <d:response>
    <d:href>/dav/vault/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/></d:resourcetype>
        <oc:size>999999</oc:size>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/vault/Notes/A%20&amp;%20B.nom</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype/>
        <d:getetag>&quot;etag-123&quot;</d:getetag>
        <d:getcontentlength>42</d:getcontentlength>
        <d:getlastmodified>Tue, 15 Dec 2026 08:12:31 GMT</d:getlastmodified>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop>
        <d:getetag>"wrong-404-etag"</d:getetag>
      </d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>"#;

        let entries = parse_propfind_multistatus(nextcloud_xml).expect("parse nextcloud xml");
        assert_eq!(entries.len(), 2);
        assert!(entries[0].is_collection);
        assert_eq!(entries[0].href, "/dav/vault/");
        assert!(!entries[1].is_collection);
        assert_eq!(entries[1].href, "/dav/vault/Notes/A%20&%20B.nom");
        assert_eq!(entries[1].etag.as_deref(), Some("\"etag-123\""));
        assert_eq!(entries[1].content_length, Some(42));
        assert_eq!(
            entries[1].last_modified.map(|ts| ts.to_string()).as_deref(),
            Some("2026-12-15T08:12:31Z")
        );

        let default_ns_xml = "\u{FEFF}<multistatus xmlns=\"DAV:\"><response><href>/dav/doc.nom</href><propstat><prop><getetag><![CDATA[W/\"weak-9\"]]></getetag><getcontentlength>128</getcontentlength></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>";
        let default_entries = parse_propfind_multistatus(default_ns_xml).expect("parse default ns");
        assert_eq!(default_entries.len(), 1);
        assert_eq!(default_entries[0].etag.as_deref(), Some("W/\"weak-9\""));
        assert_eq!(default_entries[0].content_length, Some(128));

        let apache_xml = r#"<D:multistatus xmlns:D="DAV:">
            <D:response xmlns:lp1="DAV:">
                <D:href>/dav/Sub/</D:href>
                <D:propstat>
                    <D:prop><lp1:resourcetype><lp1:collection></lp1:collection></lp1:resourcetype></D:prop>
                    <D:status>HTTP/1.1 200 OK</D:status>
                </D:propstat>
            </D:response>
        </D:multistatus>"#;
        let apache_entries = parse_propfind_multistatus(apache_xml).expect("parse apache xml");
        assert_eq!(apache_entries.len(), 1);
        assert!(apache_entries[0].is_collection);
    }

    #[test]
    fn rejects_xxe_doctype_malformed_xml_and_missing_multistatus() {
        let xxe = r#"<!DOCTYPE foo [<!ENTITY xxe "boom">]><D:multistatus xmlns:D="DAV:"/>"#;
        assert!(matches!(
            parse_propfind_multistatus(xxe),
            Err(RemoteError::CorruptData { .. })
        ));
        assert!(matches!(
            parse_propfind_multistatus("<html/>"),
            Err(RemoteError::CorruptData { .. })
        ));
        assert!(matches!(
            parse_propfind_multistatus("<D:multistatus xmlns:D=\"DAV:\"><D:response>"),
            Err(RemoteError::CorruptData { .. })
        ));
    }

    #[test]
    fn copy_on_write_namespace_stack_isolates_child_shadowing_from_siblings() {
        let xml = r#"<multistatus xmlns="DAV:" xmlns:x="DAV:">
            <response>
                <href>/dav/first.nom</href>
                <propstat>
                    <prop xmlns="urn:custom:override" xmlns:x="urn:custom:shadow">
                        <getetag>"ignored-shadowed-etag"</getetag>
                        <x:getcontentlength>99999</x:getcontentlength>
                    </prop>
                    <prop>
                        <getetag>"visible-sibling-etag"</getetag>
                        <x:getcontentlength>55</x:getcontentlength>
                    </prop>
                    <status>HTTP/1.1 200 OK</status>
                </propstat>
            </response>
        </multistatus>"#;

        let entries = parse_propfind_multistatus(xml).expect("parse shadowed xml");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].href, "/dav/first.nom");
        assert_eq!(
            entries[0].etag.as_deref(),
            Some("\"visible-sibling-etag\""),
            "sibling prop must restore parent default namespace after child override"
        );
        assert_eq!(
            entries[0].content_length,
            Some(55),
            "sibling prop must restore parent x: prefix after child shadow"
        );
    }
}
