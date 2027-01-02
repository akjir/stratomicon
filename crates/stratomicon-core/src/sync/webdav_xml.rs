// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, zero-dependency, single-pass `O(N)` RFC 4918 `WebDAV` `207 Multi-Status` XML parser.
//!
//! Enforces strict size and nesting depth limits, rejects `<!DOCTYPE` / `<!ENTITY` declarations
//! (XXE / Billion Laughs protection), maintains an explicit XML namespace stack to handle
//! arbitrary `DAV:` prefixes (`D:`, `d:`, `lp1:`, default `xmlns="DAV:"`, mixed element-level
//! namespaces, and non-DAV extensions such as Nextcloud `oc:`/`nc:`), and filters `<propstat>`
//! blocks strictly to HTTP `200` status entries.

use std::borrow::Cow;
use std::collections::BTreeMap;

use stratomicon_library::{days_from_civil, NomUtcTimestamp, SECONDS_PER_DAY};

use crate::sync::remote::{RemoteError, MAX_REMOTE_OBJECTS};

/// Maximum permitted UTF-8 byte length of a single `PROPFIND` XML response body (`16 MiB`).
pub const MAX_PROPFIND_XML_BYTES: usize = 16 * 1024 * 1024;

/// Exact RFC 4918 `WebDAV` XML namespace URI.
const DAV_NAMESPACE: &str = "DAV:";

/// Maximum permitted XML attributes declared on a single opening tag.
const MAX_XML_ATTRS_PER_TAG: usize = 128;

/// Maximum permitted XML element nesting depth inside a `207 Multi-Status` payload.
const MAX_XML_DEPTH: usize = 32;

/// Maximum permitted distinct XML namespace prefixes active simultaneously in scope.
const MAX_XML_NAMESPACES: usize = 256;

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

/// Leaf `DAV:` element text capture target maintained in `O(1)` on element open/close.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CaptureTarget {
    GetContentLength,
    GetEtag,
    GetLastModified,
    Href,
    None,
    PropstatStatus,
    ResponseStatus,
}

/// Canonical `DAV:` container path state tracked per element frame for `O(1)` transition checks.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DavPathState {
    Multistatus,
    Other,
    Prop,
    Propstat,
    Resourcetype,
    Response,
}

/// Active XML element frame borrowing slices directly from the XML input with an index into the
/// parser-owned flat namespace undo stack.
#[derive(Clone, Copy)]
struct ElementFrame<'a> {
    capture_target: CaptureTarget,
    /// Starting index in [`MultistatusParser::namespace_undo`] for bindings introduced by this tag.
    namespace_undo_start: usize,
    path_state: DavPathState,
    /// Exact opening tag qualified name (`prefix:local` or `local`) enforced on closing tag match.
    raw_qname: &'a str,
}

/// Closing delimiter state produced while scanning opening XML tag attributes.
struct ParsedTagEnd {
    next_cursor: usize,
    self_closing: bool,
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
    status_ok: Option<bool>,
}

/// Stateful streaming parser converting a `207 Multi-Status` XML document into [`DavPropfindEntry`] records.
struct MultistatusParser<'a> {
    bytes: &'a [u8],
    capture_target: CaptureTarget,
    cursor: usize,
    entries: Vec<DavPropfindEntry>,
    input: &'a str,
    /// Flat parser-owned undo stack restoring shadowed or added namespace prefixes on element close.
    namespace_undo: Vec<(&'a str, Option<bool>)>,
    /// Active namespace prefix bindings (`""` key represents default `xmlns="..."`; `true` iff `"DAV:"`).
    namespaces: BTreeMap<&'a str, bool>,
    propstat: Option<PropstatBuilder>,
    response: Option<ResponseBuilder>,
    saw_multistatus: bool,
    stack: Vec<ElementFrame<'a>>,
    text_buffer: String,
}

impl<'a> MultistatusParser<'a> {
    /// Creates a new bounded parser positioned after any optional UTF-8 BOM.
    fn new(input: &'a str) -> Self {
        let stripped = input.strip_prefix('\u{FEFF}').unwrap_or(input);
        Self {
            bytes: stripped.as_bytes(),
            capture_target: CaptureTarget::None,
            cursor: 0,
            entries: Vec::new(),
            input: stripped,
            namespace_undo: Vec::with_capacity(8),
            namespaces: BTreeMap::new(),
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
            let cdata_start = self.cursor + 9;
            let cdata_end = cdata_start + end_rel;
            let cdata = slice_input_str(
                self.input,
                cdata_start,
                cdata_end,
                "invalid UTF-8 inside CDATA section",
            )?;
            self.append_text_if_capturing(cdata)?;
            self.cursor = cdata_end + 3;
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
        let raw_content = slice_input_str(
            self.input,
            start,
            start + gt_rel,
            "invalid UTF-8 in closing XML tag",
        )?;
        let raw_name = raw_content.trim_end_matches([' ', '\t', '\r', '\n']);
        if raw_name.is_empty() || raw_name.chars().any(char::is_whitespace) {
            return Err(xml_corrupt(
                "malformed closing XML tag in PROPFIND response",
            ));
        }
        let Some(frame) = self.stack.pop() else {
            return Err(xml_corrupt("unexpected closing XML tag"));
        };
        if frame.raw_qname != raw_name {
            return Err(xml_corrupt(
                "mismatched closing XML tag in PROPFIND response",
            ));
        }
        self.cursor = start + gt_rel + 1;
        self.finish_element(frame)?;
        Ok(())
    }

    /// Parses an XML opening or self-closing tag `<name attrs... />`.
    fn parse_opening_tag(&mut self) -> Result<(), RemoteError> {
        let bytes = self.bytes;
        let mut index = self.cursor + 1;
        let name_start = index;
        while index < bytes.len()
            && !bytes[index].is_ascii_whitespace()
            && !matches!(bytes[index], b'/' | b'>')
        {
            index += 1;
        }
        if index == name_start {
            return Err(xml_corrupt("empty XML tag name in PROPFIND response"));
        }
        let raw_qname = slice_input_str(
            self.input,
            name_start,
            index,
            "invalid UTF-8 in XML tag name",
        )?;

        if self.stack.len() >= MAX_XML_DEPTH {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_XML_DEPTH,
                path: "<propfind>".to_owned(),
            });
        }

        let namespace_undo_start = self.namespace_undo.len();
        let parsed_end = parse_tag_attributes(
            self.input,
            bytes,
            index,
            &mut self.namespaces,
            &mut self.namespace_undo,
        )?;
        self.cursor = parsed_end.next_cursor;

        let (prefix, local_name) = split_qname(raw_qname);
        let is_dav = self
            .namespaces
            .get(prefix.unwrap_or(""))
            .copied()
            .unwrap_or(false);

        let (path_state, capture_target) = self.classify_child_element(is_dav, local_name);
        let frame = ElementFrame {
            capture_target,
            namespace_undo_start,
            path_state,
            raw_qname,
        };
        self.on_element_start(&frame, is_dav, local_name);
        if parsed_end.self_closing {
            self.finish_element(frame)?;
        } else {
            self.stack.push(frame);
        }
        Ok(())
    }

    /// Reconciles element close transitions and restores namespace bindings shadowed by `frame`.
    fn finish_element(&mut self, frame: ElementFrame<'a>) -> Result<(), RemoteError> {
        let end_result = self.on_element_end(&frame);
        self.capture_target = self
            .stack
            .last()
            .map_or(CaptureTarget::None, |parent| parent.capture_target);
        while self.namespace_undo.len() > frame.namespace_undo_start {
            if let Some((prefix_key, previous)) = self.namespace_undo.pop() {
                match previous {
                    Some(previous_is_dav) => {
                        self.namespaces.insert(prefix_key, previous_is_dav);
                    }
                    None => {
                        self.namespaces.remove(prefix_key);
                    }
                }
            }
        }
        end_result
    }

    /// Parses character data between tags, decoding XML entities when inside a captured leaf element.
    fn parse_text(&mut self) -> Result<(), RemoteError> {
        let start = self.cursor;
        while self.cursor < self.bytes.len() && self.bytes[self.cursor] != b'<' {
            self.cursor += 1;
        }
        if self.capture_target == CaptureTarget::None {
            return Ok(());
        }
        let raw_text = slice_input_str(
            self.input,
            start,
            self.cursor,
            "invalid UTF-8 in XML text node",
        )?;
        let decoded = decode_xml_entities(raw_text)?;
        self.append_text_if_capturing(&decoded)
    }

    /// Appends decoded text into `text_buffer` under [`MAX_XML_TEXT_BYTES`] when capturing a leaf tag.
    fn append_text_if_capturing(&mut self, slice: &str) -> Result<(), RemoteError> {
        if self.capture_target == CaptureTarget::None {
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

    /// Computes the `O(1)` `(DavPathState, CaptureTarget)` transition for an opening child element.
    fn classify_child_element(
        &self,
        is_dav: bool,
        local_name: &str,
    ) -> (DavPathState, CaptureTarget) {
        if !is_dav {
            return (DavPathState::Other, CaptureTarget::None);
        }
        let parent_state = self.stack.last().map(|frame| frame.path_state);
        match (parent_state, local_name) {
            (None, "multistatus") => (DavPathState::Multistatus, CaptureTarget::None),
            (Some(DavPathState::Multistatus), "response") => {
                (DavPathState::Response, CaptureTarget::None)
            }
            (Some(DavPathState::Response), "href") => (DavPathState::Other, CaptureTarget::Href),
            (Some(DavPathState::Response), "status") => {
                (DavPathState::Other, CaptureTarget::ResponseStatus)
            }
            (Some(DavPathState::Response), "propstat") => {
                (DavPathState::Propstat, CaptureTarget::None)
            }
            (Some(DavPathState::Propstat), "status") => {
                (DavPathState::Other, CaptureTarget::PropstatStatus)
            }
            (Some(DavPathState::Propstat), "prop") => (DavPathState::Prop, CaptureTarget::None),
            (Some(DavPathState::Prop), "resourcetype") => {
                (DavPathState::Resourcetype, CaptureTarget::None)
            }
            (Some(DavPathState::Prop), "getetag") => (DavPathState::Other, CaptureTarget::GetEtag),
            (Some(DavPathState::Prop), "getcontentlength") => {
                (DavPathState::Other, CaptureTarget::GetContentLength)
            }
            (Some(DavPathState::Prop), "getlastmodified") => {
                (DavPathState::Other, CaptureTarget::GetLastModified)
            }
            _ => (DavPathState::Other, CaptureTarget::None),
        }
    }

    /// Handles state transitions upon entering an XML element in `O(1)` time.
    fn on_element_start(&mut self, frame: &ElementFrame<'a>, is_dav: bool, local_name: &str) {
        self.capture_target = frame.capture_target;
        if frame.capture_target != CaptureTarget::None {
            self.text_buffer.clear();
            return;
        }
        match frame.path_state {
            DavPathState::Multistatus => {
                self.saw_multistatus = true;
            }
            DavPathState::Response => {
                self.response = Some(ResponseBuilder::default());
            }
            DavPathState::Propstat => {
                self.propstat = Some(PropstatBuilder::default());
            }
            DavPathState::Other
                if is_dav
                    && local_name == "collection"
                    && self
                        .stack
                        .last()
                        .is_some_and(|parent| parent.path_state == DavPathState::Resourcetype) =>
            {
                if let Some(propstat) = self.propstat.as_mut() {
                    propstat.is_collection = true;
                }
            }
            DavPathState::Other | DavPathState::Prop | DavPathState::Resourcetype => {}
        }
    }

    /// Handles state transitions upon leaving an XML element in `O(1)` time.
    fn on_element_end(&mut self, frame: &ElementFrame<'a>) -> Result<(), RemoteError> {
        match frame.capture_target {
            CaptureTarget::Href => {
                if let Some(response) = self.response.as_mut() {
                    let href = self.text_buffer.trim().to_owned();
                    if !href.is_empty() && response.href.is_none() {
                        response.href = Some(href);
                    }
                }
                self.text_buffer.clear();
                return Ok(());
            }
            CaptureTarget::PropstatStatus => {
                if let Some(propstat) = self.propstat.as_mut() {
                    propstat.status_ok = Some(is_http_200_status_line(&self.text_buffer));
                }
                self.text_buffer.clear();
                return Ok(());
            }
            CaptureTarget::ResponseStatus => {
                if let Some(response) = self.response.as_mut() {
                    response.status_ok = Some(is_http_200_status_line(&self.text_buffer));
                }
                self.text_buffer.clear();
                return Ok(());
            }
            CaptureTarget::GetEtag => {
                if let Some(propstat) = self.propstat.as_mut() {
                    let trimmed = self.text_buffer.trim();
                    if !trimmed.is_empty() {
                        propstat.etag = Some(trimmed.to_owned());
                    }
                }
                self.text_buffer.clear();
                return Ok(());
            }
            CaptureTarget::GetContentLength => {
                if let Some(propstat) = self.propstat.as_mut() {
                    if let Ok(length) = self.text_buffer.trim().parse::<u64>() {
                        propstat.content_length = Some(length);
                    }
                }
                self.text_buffer.clear();
                return Ok(());
            }
            CaptureTarget::GetLastModified => {
                if let Some(propstat) = self.propstat.as_mut() {
                    propstat.last_modified = parse_http_or_iso_timestamp(self.text_buffer.trim());
                }
                self.text_buffer.clear();
                return Ok(());
            }
            CaptureTarget::None => {}
        }

        match frame.path_state {
            DavPathState::Propstat => {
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
            DavPathState::Response => {
                if let Some(response) = self.response.take() {
                    if response.status_ok == Some(false) {
                        return Ok(());
                    }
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
            DavPathState::Multistatus
            | DavPathState::Other
            | DavPathState::Prop
            | DavPathState::Resourcetype => {}
        }
        Ok(())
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

/// Decodes XML built-in entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`) and numeric char
/// refs, borrowing `input` with zero heap allocation whenever no `&` byte is present.
fn decode_xml_entities(input: &str) -> Result<Cow<'_, str>, RemoteError> {
    if !input.as_bytes().contains(&b'&') {
        return Ok(Cow::Borrowed(input));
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
    Ok(Cow::Owned(output))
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

/// Parses an RFC 9110 `IMF-fixdate` (`Day, DD Mon YYYY HH:MM:SS GMT`) into [`NomUtcTimestamp`]
/// without heap allocation.
fn parse_imf_fixdate(raw: &str) -> Option<NomUtcTimestamp> {
    let after_comma = match raw.split_once(',') {
        Some((_, rest)) => rest.trim(),
        None => raw,
    };
    let mut parts = after_comma.split_ascii_whitespace();
    let day_token = parts.next()?;
    let month_token = parts.next()?;
    let year_token = parts.next()?;
    let time_token = parts.next()?;
    let zone_token = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if !zone_token.eq_ignore_ascii_case("GMT") && !zone_token.eq_ignore_ascii_case("UTC") {
        return None;
    }
    let day = day_token.parse::<u8>().ok()?;
    let month = match month_token {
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
    let year = year_token.parse::<u16>().ok()?;
    let mut time_parts = time_token.split(':');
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

/// Parses XML tag attributes starting at `start_index`, decoding and recording only bounded
/// `xmlns` / `xmlns:*` bindings directly into `namespaces` and the flat `namespace_undo` log.
fn parse_tag_attributes<'a>(
    input: &'a str,
    bytes: &'a [u8],
    start_index: usize,
    namespaces: &mut BTreeMap<&'a str, bool>,
    namespace_undo: &mut Vec<(&'a str, Option<bool>)>,
) -> Result<ParsedTagEnd, RemoteError> {
    let mut index = start_index;
    let mut attr_count: usize = 0;
    while index < bytes.len() {
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() {
            return Err(xml_corrupt("unterminated opening XML tag"));
        }
        if bytes[index] == b'>' {
            return Ok(ParsedTagEnd {
                next_cursor: index + 1,
                self_closing: false,
            });
        }
        if bytes[index] == b'/' {
            if bytes.get(index + 1) == Some(&b'>') {
                return Ok(ParsedTagEnd {
                    next_cursor: index + 2,
                    self_closing: true,
                });
            }
            return Err(xml_corrupt("malformed self-closing XML tag"));
        }

        attr_count += 1;
        if attr_count > MAX_XML_ATTRS_PER_TAG {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_XML_ATTRS_PER_TAG,
                path: "<propfind>".to_owned(),
            });
        }

        let key_start = index;
        while index < bytes.len()
            && !bytes[index].is_ascii_whitespace()
            && !matches!(bytes[index], b'=' | b'/' | b'>')
        {
            index += 1;
        }
        let key = slice_input_str(
            input,
            key_start,
            index,
            "invalid UTF-8 in XML attribute name",
        )?;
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
        let Some(&quote) = bytes.get(index).filter(|byte| matches!(byte, b'"' | b'\'')) else {
            return Err(xml_corrupt("XML attribute value must be quoted"));
        };
        index += 1;
        let value_start = index;
        while index < bytes.len() && bytes[index] != quote {
            index += 1;
        }
        if index >= bytes.len() {
            return Err(xml_corrupt("unterminated XML attribute value"));
        }
        let raw_value = slice_input_str(
            input,
            value_start,
            index,
            "invalid UTF-8 in XML attribute value",
        )?;
        if raw_value.len() > MAX_XML_TEXT_BYTES {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_XML_TEXT_BYTES,
                path: "<propfind>".to_owned(),
            });
        }
        let xmlns_prefix = if key == "xmlns" {
            Some("")
        } else {
            key.strip_prefix("xmlns:")
                .filter(|prefix| !prefix.is_empty())
        };
        if let Some(prefix_key) = xmlns_prefix {
            let decoded_value = decode_xml_entities(raw_value)?;
            if !namespaces.contains_key(prefix_key) && namespaces.len() >= MAX_XML_NAMESPACES {
                return Err(RemoteError::LimitExceeded {
                    limit: MAX_XML_NAMESPACES,
                    path: "<propfind>".to_owned(),
                });
            }
            let previous = namespaces.insert(prefix_key, decoded_value.as_ref() == DAV_NAMESPACE);
            namespace_undo.push((prefix_key, previous));
        }
        index += 1;
    }
    Err(xml_corrupt("unterminated opening XML tag"))
}

/// Slices a validated UTF-8 `&str` range in `O(1)` without re-scanning interior bytes.
fn slice_input_str<'a>(
    input: &'a str,
    start: usize,
    end: usize,
    error_reason: &str,
) -> Result<&'a str, RemoteError> {
    input
        .get(start..end)
        .ok_or_else(|| xml_corrupt(error_reason))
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
    use std::fmt::Write as _;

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

    #[test]
    fn propfind_parser_handles_many_xmlns_declarations_in_linear_time_and_bounded_memory() {
        // 1. Oversized xmlns count on root returns LimitExceeded immediately.
        let root_namespace_count = 8_000usize;
        let sibling_count = 8_000usize;
        let mut oversized_xml = String::from("<d:multistatus xmlns:d=\"DAV:\"");
        for index in 0..root_namespace_count {
            let _ = write!(oversized_xml, " xmlns:p{index}=\"u\"");
        }
        oversized_xml.push('>');
        for _ in 0..sibling_count {
            oversized_xml.push_str("<x xmlns:q=\"v\"/>");
        }
        oversized_xml.push_str("</d:multistatus>");
        assert!(oversized_xml.len() < MAX_PROPFIND_XML_BYTES);

        let started_oversized = std::time::Instant::now();
        let oversized_result = parse_propfind_multistatus(&oversized_xml);
        assert!(
            matches!(oversized_result, Err(RemoteError::LimitExceeded { .. })),
            "excessive xmlns attributes must fail with LimitExceeded, got {oversized_result:?}"
        );
        assert!(
            started_oversized.elapsed() < std::time::Duration::from_millis(500),
            "oversized xmlns document must fail fast"
        );

        // 2. Under-cap root namespaces + many sibling xmlns overrides still run in strict O(N) time.
        let mut linear_xml = String::from("<d:multistatus xmlns:d=\"DAV:\"");
        for index in 0..64usize {
            let _ = write!(linear_xml, " xmlns:p{index}=\"u\"");
        }
        linear_xml.push('>');
        for _ in 0..10_000usize {
            linear_xml.push_str("<x xmlns:q=\"v\"/>");
        }
        linear_xml.push_str("</d:multistatus>");
        let started_linear = std::time::Instant::now();
        let linear_entries =
            parse_propfind_multistatus(&linear_xml).expect("bounded xmlns document must parse");
        assert_eq!(linear_entries, Vec::new());
        assert!(
            started_linear.elapsed() < std::time::Duration::from_millis(500),
            "undo-log namespace stack must process many sibling overrides in linear time"
        );

        // 3. Self-closing override and repeated prefix binding restore exact outer scope.
        let restore_xml = r#"<multistatus xmlns="DAV:">
            <noop xmlns="urn:self-closing"/>
            <response>
                <href>/dav/restored.nom</href>
                <propstat>
                    <ignored xmlns="urn:first" xmlns="urn:second"/>
                    <prop><getetag>"ok"</getetag></prop>
                    <status>HTTP/1.1 200 OK</status>
                </propstat>
            </response>
        </multistatus>"#;
        let restored = parse_propfind_multistatus(restore_xml).expect("parse restored scope");
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].etag.as_deref(), Some("\"ok\""));
    }

    #[test]
    fn propfind_parser_ignores_non_200_direct_response_status_entries() {
        let xml = r#"<d:multistatus xmlns:d="DAV:">
            <d:response>
                <d:href>/dav/missing.nom</d:href>
                <d:status>HTTP/1.1 404 Not Found</d:status>
            </d:response>
            <d:response>
                <d:href>/dav/forbidden.nom</d:href>
                <d:status>HTTP/1.1 403 Forbidden</d:status>
            </d:response>
            <d:response>
                <d:href>/dav/ok.nom</d:href>
                <d:propstat>
                    <d:prop><d:getetag>"e1"</d:getetag></d:prop>
                    <d:status>HTTP/1.1 200 OK</d:status>
                </d:propstat>
            </d:response>
        </d:multistatus>"#;

        let entries = parse_propfind_multistatus(xml).expect("valid RFC 4918 multistatus");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].href, "/dav/ok.nom");
    }

    #[test]
    fn nested_dav_elements_inside_prop_do_not_clobber_response_or_misclassify_files() {
        let nested_multistatus_xml = r#"<d:multistatus xmlns:d="DAV:">
            <d:response>
                <d:href>/dav/real.nom</d:href>
                <d:propstat>
                    <d:prop>
                        <d:resourcetype/>
                        <d:getetag>"real-etag"</d:getetag>
                        <d:multistatus>
                            <d:response>
                                <d:href>/dav/injected.nom</d:href>
                                <d:propstat>
                                    <d:prop><d:getetag>"fake"</d:getetag></d:prop>
                                    <d:status>HTTP/1.1 200 OK</d:status>
                                </d:propstat>
                            </d:response>
                        </d:multistatus>
                    </d:prop>
                    <d:status>HTTP/1.1 200 OK</d:status>
                </d:propstat>
            </d:response>
        </d:multistatus>"#;
        let entries = parse_propfind_multistatus(nested_multistatus_xml).expect("parse xml");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].href, "/dav/real.nom");
        assert_eq!(entries[0].etag.as_deref(), Some("\"real-etag\""));

        let extension_xml = r#"<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
            <d:response>
                <d:href>/dav/doc.nom</d:href>
                <d:propstat>
                    <d:prop>
                        <d:resourcetype/>
                        <d:getetag>"real-etag"</d:getetag>
                        <oc:meta>
                            <d:resourcetype><d:collection/></d:resourcetype>
                            <d:prop><d:getetag>"poisoned-etag"</d:getetag></d:prop>
                        </oc:meta>
                    </d:prop>
                    <d:status>HTTP/1.1 200 OK</d:status>
                </d:propstat>
            </d:response>
        </d:multistatus>"#;
        let ext_entries = parse_propfind_multistatus(extension_xml).expect("parse extension xml");
        assert_eq!(ext_entries.len(), 1);
        assert!(!ext_entries[0].is_collection);
        assert_eq!(ext_entries[0].etag.as_deref(), Some("\"real-etag\""));
    }

    #[test]
    fn rejects_mismatched_closing_tag_prefix_and_leading_whitespace() {
        let mismatched_prefix = r#"<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
            <d:response>
                <d:href>/dav/doc.nom</d:href>
            </d:response>
        </wrong:multistatus>"#;
        assert!(matches!(
            parse_propfind_multistatus(mismatched_prefix),
            Err(RemoteError::CorruptData { .. })
        ));

        let leading_whitespace = r#"<d:multistatus xmlns:d="DAV:">
            <d:response>
                <d:href>/dav/doc.nom</ d:href>
            </d:response>
        </d:multistatus>"#;
        assert!(matches!(
            parse_propfind_multistatus(leading_whitespace),
            Err(RemoteError::CorruptData { .. })
        ));
    }

    #[test]
    fn parses_large_multistatus_xml_with_exact_parity_and_zero_alloc_entity_fast_path() {
        // Verify decode_xml_entities returns Cow::Borrowed when no '&' is present and Cow::Owned otherwise.
        let plain = decode_xml_entities("/dav/vault/plain-path.nom").expect("decode plain");
        assert!(matches!(plain, Cow::Borrowed("/dav/vault/plain-path.nom")));
        let decoded =
            decode_xml_entities("/dav/vault/A&amp;B&#x20;C.nom").expect("decode entities");
        assert!(matches!(decoded, Cow::Owned(_)));
        assert_eq!(decoded.as_ref(), "/dav/vault/A&B C.nom");

        let total_items = 2_500usize;
        let mut xml = String::with_capacity(total_items * 380);
        xml.push_str(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?><d:multistatus xmlns:d=\"DAV:\" xmlns:oc=\"http://owncloud.org/ns\" data-ignored=\"non-xmlns-&not-an-entity\">",
        );

        let mut expected = Vec::with_capacity(total_items);
        for index in 0..total_items {
            if index % 10 == 0 {
                // Collection response with shadowed default namespace inside sibling prop.
                let href = format!("/dav/vault/dir_{index:04}/");
                let _ = write!(
                    xml,
                    "<d:response xml:lang=\"en\"><d:href>{href}</d:href><d:propstat><d:prop xmlns=\"urn:shadow\" attr=\"raw&amp;untouched\"><getetag>\"ignored\"</getetag><d:resourcetype><d:collection/></d:resourcetype><oc:permissions>RGDNVW</oc:permissions></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                );
                expected.push(DavPropfindEntry {
                    content_length: None,
                    etag: None,
                    href,
                    is_collection: true,
                    last_modified: None,
                });
            } else if index % 7 == 0 {
                // Entity-escaped href + etag + CDATA + ignored 404 propstat + alternate DAV prefix.
                let _ = write!(
                    xml,
                    "<d:response xmlns:lp1=\"DAV:\"><lp1:href>/dav/vault/Notes/Item%20&amp;%20{index:04}.nom</lp1:href><lp1:propstat><lp1:prop><lp1:resourcetype/><lp1:getetag><![CDATA[W/\"weak-{index}\"]]></lp1:getetag><lp1:getcontentlength>{len}</lp1:getcontentlength><lp1:getlastmodified>2026-12-15T08:12:31Z</lp1:getlastmodified></lp1:prop><lp1:status>HTTP/1.1 200 OK</lp1:status></lp1:propstat><lp1:propstat><lp1:prop><lp1:getetag>\"404-ignored\"</lp1:getetag></lp1:prop><lp1:status>HTTP/1.1 404 Not Found</lp1:status></lp1:propstat></d:response>",
                    len = 100 + index
                );
                expected.push(DavPropfindEntry {
                    content_length: Some(u64::try_from(100 + index).expect("u64 len")),
                    etag: Some(format!("W/\"weak-{index}\"")),
                    href: format!("/dav/vault/Notes/Item%20&%20{index:04}.nom"),
                    is_collection: false,
                    last_modified: parse_http_or_iso_timestamp("2026-12-15T08:12:31Z"),
                });
            } else {
                // Plain zero-entity file entry with IMF-fixdate timestamp and non-xmlns attributes.
                let href = format!("/dav/vault/doc_{index:04}.nom");
                let _ = write!(
                    xml,
                    "<d:response id=\"r-{index}\"><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>\"etag-{index}\"</d:getetag><d:getcontentlength>{len}</d:getcontentlength><d:getlastmodified>Tue, 15 Dec 2026 08:12:31 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
                    len = 50 + index
                );
                expected.push(DavPropfindEntry {
                    content_length: Some(u64::try_from(50 + index).expect("u64 len")),
                    etag: Some(format!("\"etag-{index}\"")),
                    href,
                    is_collection: false,
                    last_modified: parse_http_or_iso_timestamp("2026-12-15T08:12:31Z"),
                });
            }
        }
        // Include one direct non-200 response that must be skipped.
        xml.push_str(
            "<d:response><d:href>/dav/vault/denied.nom</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response></d:multistatus>",
        );

        let parsed = parse_propfind_multistatus(&xml).expect("parse large multistatus XML");
        assert_eq!(parsed.len(), expected.len());
        assert_eq!(parsed, expected);
    }

    #[test]
    fn capture_target_state_machine_handles_nested_child_tags_and_imf_fixdate_edge_cases() {
        let xml = concat!(
            "<d:multistatus xmlns:d=\"DAV:\">",
            "<d:response>",
            "<d:href>/dav/<ignored>secret</ignored>nested.nom</d:href>",
            "<d:propstat>",
            "<d:prop>",
            "<d:getetag>\"e<noise>x</noise>1\"</d:getetag>",
            "<d:getcontentlength>4<noise>9</noise>2</d:getcontentlength>",
            "<d:getlastmodified>Sun, 06 Nov 2026 08:49:37 UTC</d:getlastmodified>",
            "</d:prop>",
            "<d:status>HTTP/1.1 200 OK</d:status>",
            "</d:propstat>",
            "</d:response>",
            "</d:multistatus>"
        );
        let parsed = parse_propfind_multistatus(xml).expect("parse nested leaf tags");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].href, "/dav/nested.nom");
        assert_eq!(parsed[0].etag.as_deref(), Some("\"e1\""));
        assert_eq!(parsed[0].content_length, Some(42));
        assert_eq!(
            parsed[0].last_modified.map(|ts| ts.to_string()).as_deref(),
            Some("2026-11-06T08:49:37Z")
        );

        assert!(parse_http_or_iso_timestamp("Tue, 15 Dec 2026 08:12:31 GMT").is_some());
        assert!(parse_http_or_iso_timestamp("Tue, 15 Dec 2026 08:12:31 EST").is_none());
        assert!(parse_http_or_iso_timestamp("Tue, 15 Dec 2026 08:12:31 GMT extra").is_none());
        assert!(parse_http_or_iso_timestamp("Tue, 31 Feb 2026 08:12:31 GMT").is_none());
    }
}
