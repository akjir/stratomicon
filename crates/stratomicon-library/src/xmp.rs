// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only, XXE-immune XMP (ISO 16684-1 RDF/XML) hierarchical tag parser, property-preserving
//! updater, and non-tag metadata comparator.
//!
//! Reads tags across `digiKam:TagsList` (`/`), `lr:hierarchicalSubject` (`|` mapped to `/`),
//! `MicrosoftPhoto:LastKeywordXMP` (`/`), and flat `dc:subject` (deduplicated against hierarchical
//! leaves). Writes canonical `digiKam:TagsList`, `lr:hierarchicalSubject`, and flat `dc:subject`
//! leaves while preserving unrelated XMP properties (such as ratings, descriptions, EXIF, and
//! Lightroom adjustments).

use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::tags::{
    normalize_tag, normalize_tag_key, normalize_tag_list, tag_leaf_segment, TagError,
    MAX_TAGS_PER_FILE,
};

/// Maximum accepted UTF-8 byte length of a single XMP packet (`256 KiB`).
pub const MAX_XMP_PACKET_BYTES: usize = 256 * 1024;

/// Maximum XML nesting depth accepted while scanning an XMP packet.
const MAX_XMP_XML_DEPTH: usize = 64;

/// Maximum number of XML tag/text events scanned in a single XMP packet.
const MAX_XMP_XML_TOKENS: usize = 16_384;

/// XML namespace URI for Dublin Core (`dc:subject`).
const DC_NAMESPACE: &str = "http://purl.org/dc/elements/1.1/";

/// XML namespace URI for digiKam (`digiKam:TagsList`, also used by Immich).
const DIGIKAM_NAMESPACE: &str = "http://www.digikam.org/ns/1.0/";

/// XML namespace URI for Adobe Lightroom (`lr:hierarchicalSubject`).
const LR_NAMESPACE: &str = "http://ns.adobe.com/lightroom/1.0/";

/// XML namespace URI for Microsoft Photo (`MicrosoftPhoto:LastKeywordXMP`).
const MICROSOFT_PHOTO_NAMESPACE: &str = "http://ns.microsoft.com/photo/1.2/";

/// XML namespace URI for RDF (`rdf:RDF`, `rdf:Description`, `rdf:Seq`, `rdf:Bag`, `rdf:li`).
const RDF_NAMESPACE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";

/// Standard XMP packet trailer comment/PI.
const XPACKET_HEADER: &str = "<?xpacket begin=\"\u{FEFF}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n";
const XPACKET_TRAILER: &str = "<?xpacket end=\"w\"?>\n";

/// Structured error returned when parsing, validating, or updating an XMP RDF/XML packet.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum XmpError {
    /// Input contained forbidden `<!DOCTYPE` or `<!ENTITY` XML declarations (XXE defense).
    ForbiddenXmlConstruct,
    /// A caller-supplied tag failed canonical tag validation.
    InvalidTag(TagError),
    /// Input bytes were not valid UTF-8.
    InvalidUtf8,
    /// XML structure was truncated, unbalanced, or lacked an `<rdf:RDF>` root container.
    MalformedXml,
    /// Input or serialized XMP packet exceeded [`MAX_XMP_PACKET_BYTES`].
    PacketTooLarge,
    /// Input exceeded maximum XML token or nesting depth complexity bounds.
    TooComplex,
}

impl Display for XmpError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::ForbiddenXmlConstruct => {
                formatter.write_str("XMP packet contains forbidden DOCTYPE or ENTITY declaration.")
            }
            Self::InvalidTag(error) => write!(formatter, "Invalid tag for XMP packet: {error}"),
            Self::InvalidUtf8 => formatter.write_str("XMP packet is not valid UTF-8."),
            Self::MalformedXml => formatter.write_str("XMP packet contains malformed XML."),
            Self::PacketTooLarge => {
                write!(
                    formatter,
                    "XMP packet exceeds maximum size of {MAX_XMP_PACKET_BYTES} bytes."
                )
            }
            Self::TooComplex => formatter.write_str("XMP packet exceeds XML complexity bounds."),
        }
    }
}

impl Error for XmpError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::InvalidTag(error) => Some(error),
            _ => None,
        }
    }
}

impl From<TagError> for XmpError {
    fn from(value: TagError) -> Self {
        Self::InvalidTag(value)
    }
}

/// Extracted hierarchical tags and foreign-metadata indicator parsed from an XMP packet.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct XmpExtractedTags {
    /// True when the XMP packet contains non-tag RDF attributes or elements that must be preserved.
    pub has_foreign_metadata: bool,
    /// Deduplicated, canonically sorted hierarchical tags extracted from the XMP packet.
    pub tags: Vec<String>,
}

/// Recognized XMP tag container property kinds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TagPropertyKind {
    DcSubject,
    DigiKamTagsList,
    LrHierarchicalSubject,
    MicrosoftLastKeywordXmp,
}

/// Parsed XML attribute pair on an opening or self-closing tag.
struct XmlAttr<'a> {
    name: &'a str,
    value: &'a str,
}

/// Resolved namespace prefix binding for emitting tag properties inside `<rdf:Description>`.
#[derive(Clone, Debug)]
struct PrefixBinding {
    needs_xmlns: bool,
    prefix: String,
}

/// Metadata recorded for the first top-level `<rdf:Description>` block to enable
/// property-preserving updates.
#[derive(Clone, Debug)]
struct DescriptionSpan {
    close_tag_start_byte: usize,
    dc_binding: PrefixBinding,
    digikam_binding: PrefixBinding,
    is_self_closing: bool,
    lr_binding: PrefixBinding,
    open_start_byte: usize,
    open_tag_close_byte: usize,
    raw_name: String,
    rdf_binding: PrefixBinding,
}

/// Active element entry pushed onto the bounded XML parser stack.
struct StackFrame<'a> {
    canonical_name: Option<String>,
    is_rdf_li: bool,
    is_rdf_root: bool,
    is_top_level_description: bool,
    namespaces: Vec<(String, String)>,
    raw_name: &'a str,
    start_byte: usize,
    tag_property: Option<TagPropertyKind>,
}

/// Canonical token emitted for non-tag XMP structure comparison during three-way sync merges.
#[derive(Clone, Debug, Eq, PartialEq)]
enum NonTagToken {
    End(String),
    Start {
        attrs: Vec<(String, String)>,
        name: String,
    },
    Text(String),
}

/// Internal result produced by the single-pass XMP scanner.
struct ScannedXmp {
    dc_subject: Vec<String>,
    digikam_tags: Vec<String>,
    first_description: Option<DescriptionSpan>,
    has_foreign_metadata: bool,
    has_rdf_root: bool,
    lr_tags: Vec<String>,
    ms_tags: Vec<String>,
    non_tag_tokens: Vec<NonTagToken>,
    tag_property_ranges: Vec<(usize, usize)>,
}

/// Extracts canonical hierarchical tags and foreign-metadata status from an XMP RDF/XML packet.
///
/// # Errors
///
/// Returns [`XmpError`] when `bytes` is oversized, invalid UTF-8, contains forbidden DTD/entity
/// declarations, or is malformed XML.
pub fn extract_tags_from_xmp_bytes(bytes: &[u8]) -> Result<XmpExtractedTags, XmpError> {
    let xml = validate_xmp_utf8(bytes)?;
    let scanned = scan_xmp(xml, false)?;
    let tags = resolve_extracted_tags(&scanned);
    Ok(XmpExtractedTags {
        has_foreign_metadata: scanned.has_foreign_metadata,
        tags,
    })
}

/// Returns true when two valid XMP packets differ in any non-tag metadata property (such as rating,
/// description, EXIF overrides, or Lightroom adjustments).
///
/// # Errors
///
/// Returns [`XmpError`] when either XMP packet is invalid or exceeds safety limits.
pub fn has_non_tag_xmp_difference(left: &[u8], right: &[u8]) -> Result<bool, XmpError> {
    let left_xml = validate_xmp_utf8(left)?;
    let right_xml = validate_xmp_utf8(right)?;
    let left_scanned = scan_xmp(left_xml, true)?;
    let right_scanned = scan_xmp(right_xml, true)?;
    Ok(left_scanned.non_tag_tokens != right_scanned.non_tag_tokens)
}

/// Renders a canonical standalone XMP packet (including `<?xpacket ...?>` wrappers) containing
/// `tags`, or returns `Ok(None)` when `tags` is empty.
///
/// # Errors
///
/// Returns [`XmpError`] when any tag is invalid or the rendered packet exceeds
/// [`MAX_XMP_PACKET_BYTES`].
pub fn render_canonical_xmp_packet(tags: &[String]) -> Result<Option<Vec<u8>>, XmpError> {
    update_xmp_packet_tags(None, tags)
}

/// Updates `existing_xmp` (or builds a new XMP packet when `None`) with canonical `tags` across
/// `digiKam:TagsList`, `lr:hierarchicalSubject`, and `dc:subject` while preserving unrelated XMP
/// properties verbatim.
///
/// Returns `Ok(None)` when `tags` is empty and no unrelated XMP metadata remains (signaling that an
/// empty sidecar file or embedded XMP block may be deleted).
///
/// # Errors
///
/// Returns [`XmpError`] when `existing_xmp` is invalid, any tag is invalid, or the output exceeds
/// [`MAX_XMP_PACKET_BYTES`].
pub fn update_xmp_packet_tags(
    existing_xmp: Option<&[u8]>,
    tags: &[String],
) -> Result<Option<Vec<u8>>, XmpError> {
    let canonical_tags = normalize_tag_list(tags)?;

    let Some(existing_bytes) = existing_xmp else {
        if canonical_tags.is_empty() {
            return Ok(None);
        }
        return render_fresh_xmp_packet(&canonical_tags).map(Some);
    };

    let xml = validate_xmp_utf8(existing_bytes)?;
    let scanned = scan_xmp(xml, false)?;

    if canonical_tags.is_empty() && !scanned.has_foreign_metadata {
        return Ok(None);
    }

    let Some(desc) = scanned.first_description else {
        if canonical_tags.is_empty() {
            return Ok(None);
        }
        return render_fresh_xmp_packet(&canonical_tags).map(Some);
    };

    let mut missing_ns = String::new();
    if !canonical_tags.is_empty() {
        append_xmlns_if_needed(&mut missing_ns, &desc.rdf_binding, RDF_NAMESPACE);
        append_xmlns_if_needed(&mut missing_ns, &desc.dc_binding, DC_NAMESPACE);
        append_xmlns_if_needed(&mut missing_ns, &desc.digikam_binding, DIGIKAM_NAMESPACE);
        append_xmlns_if_needed(&mut missing_ns, &desc.lr_binding, LR_NAMESPACE);
    }

    let tag_xml_fragment = if canonical_tags.is_empty() {
        String::new()
    } else {
        render_tag_properties_xml_with_prefixes(
            &canonical_tags,
            "      ",
            &desc.rdf_binding.prefix,
            &desc.dc_binding.prefix,
            &desc.digikam_binding.prefix,
            &desc.lr_binding.prefix,
        )
    };

    let mut output = String::with_capacity(xml.len().saturating_add(tag_xml_fragment.len() + 128));
    let mut ranges = scanned.tag_property_ranges;
    ranges.sort_unstable_by_key(|(start, _)| *start);

    if desc.is_self_closing {
        let prefix = xml
            .get(..desc.open_tag_close_byte)
            .ok_or(XmpError::MalformedXml)?;
        output.push_str(prefix);
        output.push_str(&missing_ns);
        if tag_xml_fragment.is_empty() {
            output.push_str("/>");
        } else {
            output.push_str(">\n");
            output.push_str(&tag_xml_fragment);
            output.push_str("    </");
            output.push_str(&desc.raw_name);
            output.push('>');
        }
        let mut cursor = desc.open_tag_close_byte.saturating_add(2);
        for (range_start, range_end) in ranges {
            if range_start >= cursor {
                let trimmed_start = trim_leading_line_indent(xml, cursor, range_start);
                append_slice_checked(&mut output, xml, cursor, trimmed_start)?;
                cursor = consume_trailing_newline(xml, range_end);
            }
        }
        if let Some(tail) = xml.get(cursor..) {
            output.push_str(tail);
        }
    } else {
        let mut cursor: usize = 0;
        if !missing_ns.is_empty() {
            let before_open_close = xml
                .get(..desc.open_tag_close_byte)
                .ok_or(XmpError::MalformedXml)?;
            output.push_str(before_open_close);
            output.push_str(&missing_ns);
            cursor = desc.open_tag_close_byte;
        }

        let mut inserted_tags = false;
        for (range_start, range_end) in ranges {
            if !inserted_tags && range_start >= desc.close_tag_start_byte {
                append_slice_checked(&mut output, xml, cursor, desc.close_tag_start_byte)?;
                if !tag_xml_fragment.is_empty() {
                    if !output.ends_with('\n') {
                        output.push('\n');
                    }
                    output.push_str(&tag_xml_fragment);
                }
                cursor = desc.close_tag_start_byte;
                inserted_tags = true;
            }
            if range_start >= cursor {
                let trimmed_start = trim_leading_line_indent(xml, cursor, range_start);
                append_slice_checked(&mut output, xml, cursor, trimmed_start)?;
                cursor = consume_trailing_newline(xml, range_end);
            }
        }

        if !inserted_tags {
            let insert_pos = desc.close_tag_start_byte.max(cursor);
            append_slice_checked(&mut output, xml, cursor, insert_pos)?;
            if !tag_xml_fragment.is_empty() {
                if !output.ends_with('\n') {
                    output.push('\n');
                }
                output.push_str(&tag_xml_fragment);
            }
            cursor = insert_pos;
        }

        if let Some(tail) = xml.get(cursor..) {
            output.push_str(tail);
        }
    }

    let bytes = output.into_bytes();
    if bytes.len() > MAX_XMP_PACKET_BYTES {
        return Err(XmpError::PacketTooLarge);
    }
    Ok(Some(bytes))
}

/// Appends `xml[start..end]` to `output`, validating slice boundaries.
fn append_slice_checked(
    output: &mut String,
    xml: &str,
    start: usize,
    end: usize,
) -> Result<(), XmpError> {
    if end < start {
        return Err(XmpError::MalformedXml);
    }
    let slice = xml.get(start..end).ok_or(XmpError::MalformedXml)?;
    output.push_str(slice);
    Ok(())
}

/// Case-insensitively checks whether `haystack` contains ASCII `needle` without allocations.
fn contains_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|window| window.eq_ignore_ascii_case(needle))
}

/// Consumes a single trailing `\r\n` or `\n` immediately following a removed XML element.
fn consume_trailing_newline(xml: &str, offset: usize) -> usize {
    let rest = xml.get(offset..).unwrap_or_default();
    if rest.starts_with("\r\n") {
        offset.saturating_add(2)
    } else if rest.starts_with('\n') {
        offset.saturating_add(1)
    } else {
        offset
    }
}

/// Escapes XML 1.0 special characters (`&`, `<`, `>`, `"`, `'`) into `out`.
fn escape_xml_text(raw: &str, out: &mut String) {
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
}

/// Scans an attribute list inside an XML start tag (`name="value"` or `name='value'`).
fn parse_xml_attributes(raw: &str) -> Result<Vec<XmlAttr<'_>>, XmpError> {
    let bytes = raw.as_bytes();
    let mut cursor: usize = 0;
    let mut attrs = Vec::new();

    while cursor < bytes.len() {
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            break;
        }

        let name_start = cursor;
        while cursor < bytes.len() && !bytes[cursor].is_ascii_whitespace() && bytes[cursor] != b'='
        {
            cursor += 1;
        }
        let name = raw.get(name_start..cursor).ok_or(XmpError::MalformedXml)?;
        if name.is_empty() {
            return Err(XmpError::MalformedXml);
        }

        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if bytes.get(cursor) != Some(&b'=') {
            return Err(XmpError::MalformedXml);
        }
        cursor += 1;

        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        let Some(&quote) = bytes.get(cursor) else {
            return Err(XmpError::MalformedXml);
        };
        if quote != b'"' && quote != b'\'' {
            return Err(XmpError::MalformedXml);
        }
        cursor += 1;

        let value_start = cursor;
        while cursor < bytes.len() && bytes[cursor] != quote {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            return Err(XmpError::MalformedXml);
        }
        let value = raw.get(value_start..cursor).ok_or(XmpError::MalformedXml)?;
        cursor += 1;

        attrs.push(XmlAttr { name, value });
    }

    Ok(attrs)
}

/// Renders a fresh minimal canonical XMP packet containing `canonical_tags`.
fn render_fresh_xmp_packet(canonical_tags: &[String]) -> Result<Vec<u8>, XmpError> {
    let mut xml = String::with_capacity(512 + canonical_tags.len().saturating_mul(96));
    xml.push_str(XPACKET_HEADER);
    xml.push_str("<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n");
    xml.push_str("  <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n");
    xml.push_str(
        "    <rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:digiKam=\"http://www.digikam.org/ns/1.0/\" xmlns:lr=\"http://ns.adobe.com/lightroom/1.0/\">\n",
    );
    xml.push_str(&render_tag_properties_xml(canonical_tags, "      "));
    xml.push_str("    </rdf:Description>\n");
    xml.push_str("  </rdf:RDF>\n");
    xml.push_str("</x:xmpmeta>\n");
    xml.push_str(XPACKET_TRAILER);

    let bytes = xml.into_bytes();
    if bytes.len() > MAX_XMP_PACKET_BYTES {
        return Err(XmpError::PacketTooLarge);
    }
    Ok(bytes)
}

/// Appends an `xmlns:<prefix>="<uri>"` declaration when `binding.needs_xmlns` is true.
fn append_xmlns_if_needed(out: &mut String, binding: &PrefixBinding, uri: &str) {
    if !binding.needs_xmlns || binding.prefix.is_empty() {
        return;
    }
    out.push_str(" xmlns:");
    out.push_str(&binding.prefix);
    out.push_str("=\"");
    out.push_str(uri);
    out.push('"');
}

/// Appends `<prefix:local>` or `<local>` (when `prefix` is empty) into `out`.
fn push_xml_qname(out: &mut String, prefix: &str, local: &str) {
    if !prefix.is_empty() {
        out.push_str(prefix);
        out.push(':');
    }
    out.push_str(local);
}

/// Formats a canonical `{uri}local` XML qualified name for prefix-independent comparisons.
fn format_canonical_qname(ns_uri: Option<&str>, local_name: &str, raw_name: &str) -> String {
    match ns_uri {
        Some(uri) => {
            let mut key = String::with_capacity(uri.len() + local_name.len() + 2);
            key.push('{');
            key.push_str(uri);
            key.push('}');
            key.push_str(local_name);
            key
        }
        None => raw_name.to_owned(),
    }
}

/// Renders the three canonical XMP tag property blocks (`digiKam:TagsList`,
/// `lr:hierarchicalSubject`, and flat deduplicated `dc:subject`) using standard prefixes.
fn render_tag_properties_xml(canonical_tags: &[String], indent: &str) -> String {
    render_tag_properties_xml_with_prefixes(canonical_tags, indent, "rdf", "dc", "digiKam", "lr")
}

/// Renders the three canonical XMP tag property blocks using the resolved active XML namespace
/// prefixes for RDF, Dublin Core, digiKam, and Lightroom.
fn render_tag_properties_xml_with_prefixes(
    canonical_tags: &[String],
    indent: &str,
    rdf_prefix: &str,
    dc_prefix: &str,
    digikam_prefix: &str,
    lr_prefix: &str,
) -> String {
    let mut out = String::new();

    // 1. digiKam:TagsList (slash-delimited, read/written by Immich & digiKam)
    out.push_str(indent);
    out.push('<');
    push_xml_qname(&mut out, digikam_prefix, "TagsList");
    out.push_str(">\n");
    out.push_str(indent);
    out.push_str("  <");
    push_xml_qname(&mut out, rdf_prefix, "Seq");
    out.push_str(">\n");
    for tag in canonical_tags {
        out.push_str(indent);
        out.push_str("    <");
        push_xml_qname(&mut out, rdf_prefix, "li");
        out.push('>');
        escape_xml_text(tag, &mut out);
        out.push_str("</");
        push_xml_qname(&mut out, rdf_prefix, "li");
        out.push_str(">\n");
    }
    out.push_str(indent);
    out.push_str("  </");
    push_xml_qname(&mut out, rdf_prefix, "Seq");
    out.push_str(">\n");
    out.push_str(indent);
    out.push_str("</");
    push_xml_qname(&mut out, digikam_prefix, "TagsList");
    out.push_str(">\n");

    // 2. lr:hierarchicalSubject (pipe-delimited, read by Lightroom, darktable, ExifTool, Immich)
    out.push_str(indent);
    out.push('<');
    push_xml_qname(&mut out, lr_prefix, "hierarchicalSubject");
    out.push_str(">\n");
    out.push_str(indent);
    out.push_str("  <");
    push_xml_qname(&mut out, rdf_prefix, "Bag");
    out.push_str(">\n");
    for tag in canonical_tags {
        out.push_str(indent);
        out.push_str("    <");
        push_xml_qname(&mut out, rdf_prefix, "li");
        out.push('>');
        let pipe_path = tag.replace('/', "|");
        escape_xml_text(&pipe_path, &mut out);
        out.push_str("</");
        push_xml_qname(&mut out, rdf_prefix, "li");
        out.push_str(">\n");
    }
    out.push_str(indent);
    out.push_str("  </");
    push_xml_qname(&mut out, rdf_prefix, "Bag");
    out.push_str(">\n");
    out.push_str(indent);
    out.push_str("</");
    push_xml_qname(&mut out, lr_prefix, "hierarchicalSubject");
    out.push_str(">\n");

    // 3. dc:subject (deduplicated flat leaf keywords for broad viewer/OS interoperability)
    let mut flat_leaves: BTreeMap<String, String> = BTreeMap::new();
    for tag in canonical_tags {
        let leaf = tag_leaf_segment(tag);
        let key = normalize_tag_key(leaf);
        flat_leaves.entry(key).or_insert_with(|| leaf.to_owned());
    }
    out.push_str(indent);
    out.push('<');
    push_xml_qname(&mut out, dc_prefix, "subject");
    out.push_str(">\n");
    out.push_str(indent);
    out.push_str("  <");
    push_xml_qname(&mut out, rdf_prefix, "Bag");
    out.push_str(">\n");
    for leaf in flat_leaves.values() {
        out.push_str(indent);
        out.push_str("    <");
        push_xml_qname(&mut out, rdf_prefix, "li");
        out.push('>');
        escape_xml_text(leaf, &mut out);
        out.push_str("</");
        push_xml_qname(&mut out, rdf_prefix, "li");
        out.push_str(">\n");
    }
    out.push_str(indent);
    out.push_str("  </");
    push_xml_qname(&mut out, rdf_prefix, "Bag");
    out.push_str(">\n");
    out.push_str(indent);
    out.push_str("</");
    push_xml_qname(&mut out, dc_prefix, "subject");
    out.push_str(">\n");

    out
}

/// Resolves a qualified XML name against the active `xmlns` stack with standard XMP fallback prefixes.
fn resolve_qualified_name<'name, 'ns>(
    raw_name: &'name str,
    stack: &'ns [StackFrame<'_>],
    local_ns: &'ns [(String, String)],
) -> (Option<&'name str>, &'name str, Option<&'ns str>) {
    let (prefix, local) = match raw_name.split_once(':') {
        Some((prefix, local)) => (Some(prefix), local),
        None => (None, raw_name),
    };
    let lookup_prefix = prefix.unwrap_or("");
    for (bound_prefix, uri) in local_ns.iter().rev() {
        if bound_prefix == lookup_prefix {
            return (prefix, local, Some(uri.as_str()));
        }
    }
    for frame in stack.iter().rev() {
        for (bound_prefix, uri) in frame.namespaces.iter().rev() {
            if bound_prefix == lookup_prefix {
                return (prefix, local, Some(uri.as_str()));
            }
        }
    }
    let fallback_uri = match prefix {
        Some("rdf") => Some(RDF_NAMESPACE),
        Some("dc") => Some(DC_NAMESPACE),
        Some("digiKam") => Some(DIGIKAM_NAMESPACE),
        Some("lr") => Some(LR_NAMESPACE),
        Some("MicrosoftPhoto") => Some(MICROSOFT_PHOTO_NAMESPACE),
        _ => None,
    };
    (prefix, local, fallback_uri)
}

/// Resolves the active non-colliding XML prefix binding for `target_ns` on `<Description>`.
///
/// Prefers `preferred_prefix` (or an existing in-scope binding for `target_ns`), and avoids
/// emitting duplicate `xmlns:<prefix>` attributes when `preferred_prefix` is already declared on
/// `<Description>` for a different URI.
fn resolve_prefix_binding(
    preferred_prefix: &str,
    fallback_prefix: &str,
    target_ns: &str,
    allow_default_ns: bool,
    stack: &[StackFrame<'_>],
    local_ns: &[(String, String)],
) -> PrefixBinding {
    if is_prefix_bound_to(preferred_prefix, target_ns, stack, local_ns) {
        return PrefixBinding {
            needs_xmlns: false,
            prefix: preferred_prefix.to_owned(),
        };
    }

    if let Some(existing_prefix) =
        find_active_prefix_for_namespace(target_ns, allow_default_ns, stack, local_ns)
    {
        return PrefixBinding {
            needs_xmlns: false,
            prefix: existing_prefix,
        };
    }

    if !is_prefix_declared_locally(preferred_prefix, local_ns) {
        return PrefixBinding {
            needs_xmlns: true,
            prefix: preferred_prefix.to_owned(),
        };
    }

    if !is_prefix_declared_locally(fallback_prefix, local_ns) {
        return PrefixBinding {
            needs_xmlns: true,
            prefix: fallback_prefix.to_owned(),
        };
    }

    let mut suffix: usize = 1;
    loop {
        let candidate = format!("{fallback_prefix}{suffix}");
        if !is_prefix_declared_locally(&candidate, local_ns) {
            return PrefixBinding {
                needs_xmlns: true,
                prefix: candidate,
            };
        }
        suffix = suffix.saturating_add(1);
    }
}

/// Finds an active prefix currently bound to `target_ns` (not shadowed by a closer scope).
fn find_active_prefix_for_namespace(
    target_ns: &str,
    allow_default_ns: bool,
    stack: &[StackFrame<'_>],
    local_ns: &[(String, String)],
) -> Option<String> {
    let mut seen_prefixes: BTreeSet<&str> = BTreeSet::new();
    for (prefix, uri) in local_ns.iter().rev() {
        if !seen_prefixes.insert(prefix.as_str()) {
            continue;
        }
        if uri == target_ns && (allow_default_ns || !prefix.is_empty()) {
            return Some(prefix.clone());
        }
    }
    for frame in stack.iter().rev() {
        for (prefix, uri) in frame.namespaces.iter().rev() {
            if !seen_prefixes.insert(prefix.as_str()) {
                continue;
            }
            if uri == target_ns && (allow_default_ns || !prefix.is_empty()) {
                return Some(prefix.clone());
            }
        }
    }
    None
}

/// Returns true when `target_prefix` already appears as an `xmlns` declaration on the current element.
fn is_prefix_declared_locally(target_prefix: &str, local_ns: &[(String, String)]) -> bool {
    local_ns.iter().any(|(prefix, _)| prefix == target_prefix)
}

/// Checks whether a prefix is bound to `target_ns` anywhere on `stack` or in `local_ns`.
fn is_prefix_bound_to(
    target_prefix: &str,
    target_ns: &str,
    stack: &[StackFrame<'_>],
    local_ns: &[(String, String)],
) -> bool {
    for (prefix, uri) in local_ns.iter().rev() {
        if prefix == target_prefix {
            return uri == target_ns;
        }
    }
    for frame in stack.iter().rev() {
        for (prefix, uri) in frame.namespaces.iter().rev() {
            if prefix == target_prefix {
                return uri == target_ns;
            }
        }
    }
    false
}

/// Classifies an element inside `<rdf:Description>` as one of the four recognized XMP tag properties.
fn classify_tag_property(ns_uri: Option<&str>, local_name: &str) -> Option<TagPropertyKind> {
    match (ns_uri, local_name) {
        (Some(DIGIKAM_NAMESPACE), "TagsList") => Some(TagPropertyKind::DigiKamTagsList),
        (Some(LR_NAMESPACE), "hierarchicalSubject") => Some(TagPropertyKind::LrHierarchicalSubject),
        (Some(MICROSOFT_PHOTO_NAMESPACE), "LastKeywordXMP") => {
            Some(TagPropertyKind::MicrosoftLastKeywordXmp)
        }
        (Some(DC_NAMESPACE), "subject") => Some(TagPropertyKind::DcSubject),
        _ => None,
    }
}

/// Combines extracted hierarchical and flat XMP tag fields using Immich/MWG precedence rules,
/// deduplicating flat `dc:subject` keywords already represented as segments/leaves of hierarchical
/// tags.
fn resolve_extracted_tags(scanned: &ScannedXmp) -> Vec<String> {
    let mut by_key: BTreeMap<String, String> = BTreeMap::new();
    let mut covered_segments: BTreeSet<String> = BTreeSet::new();

    for raw in &scanned.digikam_tags {
        insert_hierarchical_tag(raw, &mut by_key, &mut covered_segments);
    }
    for raw in &scanned.lr_tags {
        let converted = raw.replace('|', "/");
        insert_hierarchical_tag(&converted, &mut by_key, &mut covered_segments);
    }
    for raw in &scanned.ms_tags {
        insert_hierarchical_tag(raw, &mut by_key, &mut covered_segments);
    }

    for raw in &scanned.dc_subject {
        let Ok(normalized) = normalize_tag(raw) else {
            continue;
        };
        let key = normalize_tag_key(&normalized);
        if by_key.contains_key(&key) || covered_segments.contains(&key) {
            continue;
        }
        if by_key.len() >= MAX_TAGS_PER_FILE {
            break;
        }
        by_key.insert(key, normalized);
    }

    by_key.into_values().collect()
}

/// Normalizes and inserts one hierarchical tag while recording its segment/leaf keys for flat
/// `dc:subject` deduplication.
fn insert_hierarchical_tag(
    raw: &str,
    by_key: &mut BTreeMap<String, String>,
    covered_segments: &mut BTreeSet<String>,
) {
    let Ok(normalized) = normalize_tag(raw) else {
        return;
    };
    let key = normalize_tag_key(&normalized);
    if !by_key.contains_key(&key) {
        if by_key.len() >= MAX_TAGS_PER_FILE {
            return;
        }
        by_key.insert(key, normalized.clone());
    }
    for segment in normalized.split('/') {
        covered_segments.insert(normalize_tag_key(segment));
    }
}

/// Single-pass bounded XML scanner extracting tag items, foreign-metadata presence, byte ranges of
/// existing tag elements, and (when `collect_non_tag_tokens` is true) canonical non-tag tokens.
fn scan_xmp(xml: &str, collect_non_tag_tokens: bool) -> Result<ScannedXmp, XmpError> {
    let bytes = xml.as_bytes();
    let mut cursor: usize = 0;
    let mut root_elements_seen: usize = 0;
    let mut token_count: usize = 0;
    let mut stack: Vec<StackFrame<'_>> = Vec::new();
    let mut active_li_buffer: Option<String> = None;

    let mut result = ScannedXmp {
        dc_subject: Vec::new(),
        digikam_tags: Vec::new(),
        first_description: None,
        has_foreign_metadata: false,
        has_rdf_root: false,
        lr_tags: Vec::new(),
        ms_tags: Vec::new(),
        non_tag_tokens: Vec::new(),
        tag_property_ranges: Vec::new(),
    };

    while cursor < bytes.len() {
        let Some(lt_rel) = bytes[cursor..].iter().position(|&b| b == b'<') else {
            let tail = xml.get(cursor..).unwrap_or_default();
            handle_text_chunk(
                tail,
                &stack,
                &mut active_li_buffer,
                collect_non_tag_tokens,
                &mut result.non_tag_tokens,
            )?;
            break;
        };

        if lt_rel > 0 {
            let text_slice = xml
                .get(cursor..cursor + lt_rel)
                .ok_or(XmpError::MalformedXml)?;
            handle_text_chunk(
                text_slice,
                &stack,
                &mut active_li_buffer,
                collect_non_tag_tokens,
                &mut result.non_tag_tokens,
            )?;
        }

        let tag_start = cursor + lt_rel;
        token_count = token_count.saturating_add(1);
        if token_count > MAX_XMP_XML_TOKENS {
            return Err(XmpError::TooComplex);
        }

        let rest = xml.get(tag_start..).ok_or(XmpError::MalformedXml)?;
        if rest.starts_with("<!--") {
            let Some(end_rel) = rest.find("-->") else {
                return Err(XmpError::MalformedXml);
            };
            cursor = tag_start + end_rel + 3;
            continue;
        }
        if rest.starts_with("<?") {
            let Some(end_rel) = rest.find("?>") else {
                return Err(XmpError::MalformedXml);
            };
            cursor = tag_start + end_rel + 2;
            continue;
        }
        if rest.starts_with("<![CDATA[") {
            let Some(end_rel) = rest.find("]]>") else {
                return Err(XmpError::MalformedXml);
            };
            let cdata = rest.get(9..end_rel).ok_or(XmpError::MalformedXml)?;
            if let Some(buffer) = active_li_buffer.as_mut() {
                buffer.push_str(cdata);
            } else if collect_non_tag_tokens
                && !is_inside_tag_property(&stack)
                && !cdata.trim().is_empty()
            {
                result
                    .non_tag_tokens
                    .push(NonTagToken::Text(cdata.trim().to_owned()));
            }
            cursor = tag_start + end_rel + 3;
            continue;
        }
        if rest.starts_with("<!") {
            return Err(XmpError::ForbiddenXmlConstruct);
        }

        let tag_end_rel = find_tag_close_gt(rest)?;
        let inside = rest.get(1..tag_end_rel).ok_or(XmpError::MalformedXml)?;
        let after_tag = tag_start + tag_end_rel + 1;

        if let Some(end_name_raw) = inside.strip_prefix('/') {
            let end_name = end_name_raw.trim();
            let Some(popped) = stack.pop() else {
                return Err(XmpError::MalformedXml);
            };
            if popped.raw_name != end_name {
                return Err(XmpError::MalformedXml);
            }

            if popped.is_rdf_li {
                if let Some(value) = active_li_buffer.take() {
                    if let Some(kind) = active_tag_property(&stack) {
                        push_tag_item(&mut result, kind, value);
                    }
                }
            }

            if popped.tag_property.is_some() {
                result
                    .tag_property_ranges
                    .push((popped.start_byte, after_tag));
            } else if collect_non_tag_tokens
                && !is_inside_tag_property(&stack)
                && !popped.is_rdf_root
            {
                let end_name = popped
                    .canonical_name
                    .unwrap_or_else(|| popped.raw_name.to_owned());
                result.non_tag_tokens.push(NonTagToken::End(end_name));
            }

            if popped.is_top_level_description {
                if let Some(desc) = result.first_description.as_mut() {
                    if popped.start_byte == desc.open_start_byte && !desc.is_self_closing {
                        desc.close_tag_start_byte = tag_start;
                    }
                }
            }

            cursor = after_tag;
            continue;
        }

        let is_self_closing = inside.ends_with('/');
        let header_body = if is_self_closing {
            inside
                .strip_suffix('/')
                .ok_or(XmpError::MalformedXml)?
                .trim()
        } else {
            inside.trim()
        };

        let name_end = header_body
            .find(|ch: char| ch.is_ascii_whitespace())
            .unwrap_or(header_body.len());
        let raw_name = header_body.get(..name_end).ok_or(XmpError::MalformedXml)?;
        if raw_name.is_empty() || raw_name.contains('/') {
            return Err(XmpError::MalformedXml);
        }
        if stack.is_empty() {
            root_elements_seen = root_elements_seen.saturating_add(1);
            if root_elements_seen > 1 {
                return Err(XmpError::MalformedXml);
            }
        }
        let attrs_raw = header_body.get(name_end..).unwrap_or_default();
        let attrs = parse_xml_attributes(attrs_raw)?;

        let mut local_ns = Vec::new();
        for attr in &attrs {
            if attr.name == "xmlns" {
                local_ns.push((String::new(), unescape_xml_entities(attr.value)?));
            } else if let Some(prefix) = attr.name.strip_prefix("xmlns:") {
                local_ns.push((prefix.to_owned(), unescape_xml_entities(attr.value)?));
            }
        }

        let (raw_prefix, local_name, ns_uri) = resolve_qualified_name(raw_name, &stack, &local_ns);
        let is_rdf_root = ns_uri == Some(RDF_NAMESPACE) && local_name == "RDF";
        let is_top_level_description = ns_uri == Some(RDF_NAMESPACE)
            && local_name == "Description"
            && stack.last().is_some_and(|frame| frame.is_rdf_root);
        let is_rdf_li = ns_uri == Some(RDF_NAMESPACE) && local_name == "li";

        if is_rdf_root {
            result.has_rdf_root = true;
        }

        let parent_is_description = stack
            .last()
            .is_some_and(|frame| frame.is_top_level_description);
        let tag_property = if parent_is_description {
            classify_tag_property(ns_uri, local_name)
        } else {
            None
        };

        if parent_is_description && tag_property.is_none() {
            result.has_foreign_metadata = true;
        }

        if is_top_level_description {
            for attr in &attrs {
                if attr.name == "xmlns" || attr.name.starts_with("xmlns:") {
                    continue;
                }
                let (_, attr_local, attr_ns) = resolve_qualified_name(attr.name, &stack, &local_ns);
                let is_empty_about = attr_ns == Some(RDF_NAMESPACE)
                    && attr_local == "about"
                    && attr.value.is_empty();
                if !is_empty_about {
                    result.has_foreign_metadata = true;
                }
            }
            if result.first_description.is_none() {
                let close_pos = if is_self_closing {
                    tag_start + tag_end_rel.saturating_sub(1)
                } else {
                    tag_start + tag_end_rel
                };
                let preferred_rdf = raw_prefix.unwrap_or("");
                let rdf_binding =
                    if is_prefix_bound_to(preferred_rdf, RDF_NAMESPACE, &stack, &local_ns) {
                        PrefixBinding {
                            needs_xmlns: false,
                            prefix: preferred_rdf.to_owned(),
                        }
                    } else {
                        resolve_prefix_binding(
                            "rdf",
                            "strat_rdf",
                            RDF_NAMESPACE,
                            true,
                            &stack,
                            &local_ns,
                        )
                    };
                result.first_description = Some(DescriptionSpan {
                    close_tag_start_byte: if is_self_closing { close_pos } else { 0 },
                    dc_binding: resolve_prefix_binding(
                        "dc",
                        "strat_dc",
                        DC_NAMESPACE,
                        false,
                        &stack,
                        &local_ns,
                    ),
                    digikam_binding: resolve_prefix_binding(
                        "digiKam",
                        "strat_dk",
                        DIGIKAM_NAMESPACE,
                        false,
                        &stack,
                        &local_ns,
                    ),
                    is_self_closing,
                    lr_binding: resolve_prefix_binding(
                        "lr",
                        "strat_lr",
                        LR_NAMESPACE,
                        false,
                        &stack,
                        &local_ns,
                    ),
                    open_start_byte: tag_start,
                    open_tag_close_byte: close_pos,
                    raw_name: raw_name.to_owned(),
                    rdf_binding,
                });
            }
        }

        let canonical_el_name = if collect_non_tag_tokens {
            Some(format_canonical_qname(ns_uri, local_name, raw_name))
        } else {
            None
        };

        if collect_non_tag_tokens
            && tag_property.is_none()
            && !is_inside_tag_property(&stack)
            && !is_rdf_root
        {
            let mut canonical_attrs: Vec<(String, String)> = Vec::new();
            for attr in &attrs {
                if attr.name == "xmlns" || attr.name.starts_with("xmlns:") {
                    continue;
                }
                let (_, attr_local, attr_ns) = resolve_qualified_name(attr.name, &stack, &local_ns);
                let canonical_attr_name = format_canonical_qname(attr_ns, attr_local, attr.name);
                canonical_attrs.push((canonical_attr_name, unescape_xml_entities(attr.value)?));
            }
            canonical_attrs.sort();
            let canonical_name = canonical_el_name
                .clone()
                .unwrap_or_else(|| raw_name.to_owned());
            result.non_tag_tokens.push(NonTagToken::Start {
                attrs: canonical_attrs,
                name: canonical_name.clone(),
            });
            if is_self_closing {
                result.non_tag_tokens.push(NonTagToken::End(canonical_name));
            }
        }

        if is_self_closing {
            if tag_property.is_some() {
                result.tag_property_ranges.push((tag_start, after_tag));
            }
            cursor = after_tag;
            continue;
        }

        if stack.len() >= MAX_XMP_XML_DEPTH {
            return Err(XmpError::TooComplex);
        }

        let in_tag_prop = active_tag_property(&stack).is_some();
        if is_rdf_li && in_tag_prop {
            active_li_buffer = Some(String::new());
        }

        stack.push(StackFrame {
            canonical_name: canonical_el_name,
            is_rdf_li,
            is_rdf_root,
            is_top_level_description,
            namespaces: local_ns,
            raw_name,
            start_byte: tag_start,
            tag_property,
        });
        cursor = after_tag;
    }

    if !stack.is_empty() || root_elements_seen != 1 || !result.has_rdf_root {
        return Err(XmpError::MalformedXml);
    }

    Ok(result)
}

/// Returns the active recognized [`TagPropertyKind`] enclosing the current XML position, if any.
fn active_tag_property(stack: &[StackFrame<'_>]) -> Option<TagPropertyKind> {
    stack.iter().rev().find_map(|frame| frame.tag_property)
}

/// Returns true when currently nested inside any recognized XMP tag property element.
fn is_inside_tag_property(stack: &[StackFrame<'_>]) -> bool {
    active_tag_property(stack).is_some()
}

/// Pushes a decoded `<rdf:li>` text value into the corresponding tag bucket.
fn push_tag_item(scanned: &mut ScannedXmp, kind: TagPropertyKind, value: String) {
    match kind {
        TagPropertyKind::DigiKamTagsList => scanned.digikam_tags.push(value),
        TagPropertyKind::LrHierarchicalSubject => scanned.lr_tags.push(value),
        TagPropertyKind::MicrosoftLastKeywordXmp => scanned.ms_tags.push(value),
        TagPropertyKind::DcSubject => scanned.dc_subject.push(value),
    }
}

/// Processes a raw text chunk between XML tags (capturing `<rdf:li>` text or non-tag text tokens).
fn handle_text_chunk(
    raw: &str,
    stack: &[StackFrame<'_>],
    active_li_buffer: &mut Option<String>,
    collect_non_tag_tokens: bool,
    non_tag_tokens: &mut Vec<NonTagToken>,
) -> Result<(), XmpError> {
    if let Some(buffer) = active_li_buffer.as_mut() {
        let decoded = unescape_xml_entities(raw)?;
        buffer.push_str(&decoded);
        return Ok(());
    }
    if collect_non_tag_tokens && !is_inside_tag_property(stack) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let decoded = unescape_xml_entities(trimmed)?;
            non_tag_tokens.push(NonTagToken::Text(decoded));
        }
    }
    Ok(())
}

/// Finds the closing `>` of an XML tag while respecting quoted attribute values.
fn find_tag_close_gt(rest: &str) -> Result<usize, XmpError> {
    let bytes = rest.as_bytes();
    let mut quote: Option<u8> = None;
    for (index, &byte) in bytes.iter().enumerate().skip(1) {
        match quote {
            Some(active_quote) if byte == active_quote => quote = None,
            None if byte == b'"' || byte == b'\'' => quote = Some(byte),
            None if byte == b'>' => return Ok(index),
            None if byte == b'<' => return Err(XmpError::MalformedXml),
            Some(_) | None => {}
        }
    }
    Err(XmpError::MalformedXml)
}

/// Steps back across leading spaces/tabs on the same line before a removed XML tag element.
fn trim_leading_line_indent(xml: &str, floor: usize, tag_start: usize) -> usize {
    let bytes = xml.as_bytes();
    let mut cursor = tag_start;
    while cursor > floor {
        let prev = bytes[cursor - 1];
        if prev == b' ' || prev == b'\t' {
            cursor -= 1;
        } else {
            break;
        }
    }
    if cursor == floor || bytes.get(cursor.saturating_sub(1)) == Some(&b'\n') {
        cursor
    } else {
        tag_start
    }
}

/// Unescapes the 5 predefined XML 1.0 entities and numeric character references cleanly.
fn unescape_xml_entities(raw: &str) -> Result<String, XmpError> {
    if !raw.contains('&') {
        return Ok(raw.to_owned());
    }
    let mut out = String::with_capacity(raw.len());
    let mut cursor: usize = 0;
    let bytes = raw.as_bytes();

    while cursor < bytes.len() {
        let Some(amp_rel) = bytes[cursor..].iter().position(|&b| b == b'&') else {
            out.push_str(raw.get(cursor..).unwrap_or_default());
            break;
        };
        if amp_rel > 0 {
            out.push_str(raw.get(cursor..cursor + amp_rel).unwrap_or_default());
        }
        let entity_start = cursor + amp_rel + 1;
        let Some(semi_rel) = bytes[entity_start..].iter().position(|&b| b == b';') else {
            return Err(XmpError::MalformedXml);
        };
        let entity = raw
            .get(entity_start..entity_start + semi_rel)
            .ok_or(XmpError::MalformedXml)?;
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            numeric if numeric.starts_with('#') => {
                let code_point = parse_numeric_xml_entity(numeric)?;
                out.push(code_point);
            }
            _ => return Err(XmpError::MalformedXml),
        }
        cursor = entity_start + semi_rel + 1;
    }

    Ok(out)
}

/// Decodes a bounded decimal (`#123`) or hexadecimal (`#x7B`) XML numeric character reference.
fn parse_numeric_xml_entity(entity: &str) -> Result<char, XmpError> {
    let body = entity.strip_prefix('#').ok_or(XmpError::MalformedXml)?;
    let value = if let Some(hex) = body.strip_prefix('x').or_else(|| body.strip_prefix('X')) {
        if hex.is_empty() || hex.len() > 6 {
            return Err(XmpError::MalformedXml);
        }
        u32::from_str_radix(hex, 16).map_err(|_| XmpError::MalformedXml)?
    } else {
        if body.is_empty() || body.len() > 7 {
            return Err(XmpError::MalformedXml);
        }
        body.parse::<u32>().map_err(|_| XmpError::MalformedXml)?
    };
    if value == 0 {
        return Err(XmpError::MalformedXml);
    }
    char::from_u32(value).ok_or(XmpError::MalformedXml)
}

/// Validates XMP packet byte length, UTF-8 encoding, and absence of XXE/DTD declarations.
fn validate_xmp_utf8(bytes: &[u8]) -> Result<&str, XmpError> {
    if bytes.len() > MAX_XMP_PACKET_BYTES {
        return Err(XmpError::PacketTooLarge);
    }
    if bytes.contains(&0) {
        return Err(XmpError::MalformedXml);
    }
    if contains_ascii_case_insensitive(bytes, b"<!doctype")
        || contains_ascii_case_insensitive(bytes, b"<!entity")
    {
        return Err(XmpError::ForbiddenXmlConstruct);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| XmpError::InvalidUtf8)?;
    Ok(text.strip_prefix('\u{FEFF}').unwrap_or(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_render_and_roundtrip_preserve_hierarchy_and_deduplicate_leaves() {
        let input = vec![
            "Travel/Europe/Italy".to_owned(),
            "Nature/Mountains".to_owned(),
            "Solo".to_owned(),
        ];
        let packet = render_canonical_xmp_packet(&input)
            .expect("render must succeed")
            .expect("non-empty tags must produce packet");
        let packet_str = std::str::from_utf8(&packet).expect("valid utf8");
        assert!(packet_str.contains("<digiKam:TagsList>"));
        assert!(packet_str.contains("Travel/Europe/Italy"));
        assert!(packet_str.contains("<lr:hierarchicalSubject>"));
        assert!(packet_str.contains("Travel|Europe|Italy"));
        assert!(packet_str.contains("<dc:subject>"));

        let extracted = extract_tags_from_xmp_bytes(&packet).expect("extract must succeed");
        assert!(!extracted.has_foreign_metadata);
        assert_eq!(
            extracted.tags,
            vec![
                "Nature/Mountains".to_owned(),
                "Solo".to_owned(),
                "Travel/Europe/Italy".to_owned(),
            ]
        );
    }

    #[test]
    fn extract_reads_immich_lightroom_microsoft_and_flat_dc_subject() {
        let xmp = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
          <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
            <rdf:Description rdf:about=""
                xmlns:dk="http://www.digikam.org/ns/1.0/"
                xmlns:light="http://ns.adobe.com/lightroom/1.0/"
                xmlns:mp="http://ns.microsoft.com/photo/1.2/"
                xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dk:TagsList><rdf:Seq><rdf:li>Trips/2026/Rome</rdf:li></rdf:Seq></dk:TagsList>
              <light:hierarchicalSubject><rdf:Bag><rdf:li>People|Family|Ada</rdf:li></rdf:Bag></light:hierarchicalSubject>
              <mp:LastKeywordXMP><rdf:Bag><rdf:li>Camera/Fuji</rdf:li></rdf:Bag></mp:LastKeywordXMP>
              <dc:subject><rdf:Bag><rdf:li>Rome</rdf:li><rdf:li>Favorites</rdf:li></rdf:Bag></dc:subject>
            </rdf:Description>
          </rdf:RDF>
        </x:xmpmeta>"#;

        let extracted = extract_tags_from_xmp_bytes(xmp).expect("extract must succeed");
        assert_eq!(
            extracted.tags,
            vec![
                "Camera/Fuji".to_owned(),
                "Favorites".to_owned(),
                "People/Family/Ada".to_owned(),
                "Trips/2026/Rome".to_owned(),
            ]
        );
    }

    #[test]
    fn update_preserves_foreign_metadata_and_cleans_empty_sidecars() {
        let with_foreign = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="5">
      <xmp:CreatorTool>Lightroom</xmp:CreatorTool>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;

        let updated = update_xmp_packet_tags(Some(with_foreign), &["Events/2026".to_owned()])
            .expect("update must succeed")
            .expect("packet must remain present");
        let text = std::str::from_utf8(&updated).expect("utf8");
        assert!(text.contains("xmp:Rating=\"5\""));
        assert!(text.contains("<xmp:CreatorTool>Lightroom</xmp:CreatorTool>"));
        assert!(text.contains("Events/2026"));

        let extracted = extract_tags_from_xmp_bytes(&updated).expect("extract must succeed");
        assert!(extracted.has_foreign_metadata);
        assert_eq!(extracted.tags, vec!["Events/2026".to_owned()]);

        // Clearing tags preserves foreign metadata rather than deleting the packet.
        let cleared_foreign = update_xmp_packet_tags(Some(&updated), &[])
            .expect("clear must succeed")
            .expect("foreign metadata keeps packet");
        let cleared_info = extract_tags_from_xmp_bytes(&cleared_foreign).expect("extract");
        assert!(cleared_info.has_foreign_metadata);
        assert_eq!(cleared_info.tags, Vec::<String>::new());

        // Clearing tags on a tag-only packet returns None so empty sidecar is deleted.
        let tag_only = render_canonical_xmp_packet(&["Only/Tag".to_owned()])
            .expect("render")
            .expect("packet");
        let cleared_only = update_xmp_packet_tags(Some(&tag_only), &[]).expect("clear");
        assert!(cleared_only.is_none());
    }

    #[test]
    fn update_handles_self_closing_description_with_foreign_attributes() {
        let self_closing = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="4"/>
  </rdf:RDF>
</x:xmpmeta>"#;

        let updated = update_xmp_packet_tags(Some(self_closing), &["Art/Sketch".to_owned()])
            .expect("update must succeed")
            .expect("packet");
        let extracted = extract_tags_from_xmp_bytes(&updated).expect("extract");
        assert!(extracted.has_foreign_metadata);
        assert_eq!(extracted.tags, vec!["Art/Sketch".to_owned()]);

        // Multi-Description XMP where first Description is self-closing and second carries old tags.
        let multi_desc = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="4"/>
    <rdf:Description rdf:about="" xmlns:digiKam="http://www.digikam.org/ns/1.0/">
      <digiKam:TagsList><rdf:Seq><rdf:li>Old/Tag</rdf:li></rdf:Seq></digiKam:TagsList>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;
        let updated_multi = update_xmp_packet_tags(Some(multi_desc), &["New/Tag".to_owned()])
            .expect("update multi")
            .expect("packet");
        let multi_extracted = extract_tags_from_xmp_bytes(&updated_multi).expect("extract multi");
        assert!(multi_extracted.has_foreign_metadata);
        assert_eq!(multi_extracted.tags, vec!["New/Tag".to_owned()]);
    }

    #[test]
    fn rejects_xxe_oversized_and_malformed_xml() {
        let xxe = b"<!DOCTYPE foo [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]><rdf:RDF/>";
        assert_eq!(
            extract_tags_from_xmp_bytes(xxe),
            Err(XmpError::ForbiddenXmlConstruct)
        );

        let oversized = vec![b' '; MAX_XMP_PACKET_BYTES + 1];
        assert_eq!(
            extract_tags_from_xmp_bytes(&oversized),
            Err(XmpError::PacketTooLarge)
        );

        let malformed = b"<x:xmpmeta><rdf:RDF><rdf:Description></x:xmpmeta>";
        assert_eq!(
            extract_tags_from_xmp_bytes(malformed),
            Err(XmpError::MalformedXml)
        );
    }

    #[test]
    fn escapes_and_unescapes_xml_special_characters_in_tags() {
        let special = vec!["Food/Tom & Jerry/<Sweet>/'Pie'".to_owned()];
        let packet = render_canonical_xmp_packet(&special)
            .expect("render")
            .expect("packet");
        let extracted = extract_tags_from_xmp_bytes(&packet).expect("extract");
        assert_eq!(extracted.tags, special);
    }

    #[test]
    fn detects_non_tag_xmp_differences_accurately() {
        let left = render_canonical_xmp_packet(&["A".to_owned()])
            .expect("render")
            .expect("packet");
        let right = render_canonical_xmp_packet(&["B".to_owned()])
            .expect("render")
            .expect("packet");
        assert!(!has_non_tag_xmp_difference(&left, &right).expect("diff"));

        let rated = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
          <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
            <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="5"/>
          </rdf:RDF>
        </x:xmpmeta>"#;
        assert!(has_non_tag_xmp_difference(&left, rated).expect("diff"));
    }

    #[test]
    fn update_preserves_custom_rdf_prefix_on_self_closing_description_and_avoids_duplicate_xmlns() {
        let custom_self_closing = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <r:Description r:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://example.com/custom-dc/" xmlns:dk="http://www.digikam.org/ns/1.0/" xmp:Rating="5"/>
  </r:RDF>
</x:xmpmeta>"#;

        let updated = update_xmp_packet_tags(
            Some(custom_self_closing),
            &["Travel/Alps".to_owned(), "Nature".to_owned()],
        )
        .expect("update custom prefix")
        .expect("packet must remain");
        let text = std::str::from_utf8(&updated).expect("utf8");
        assert!(
            text.contains("</r:Description>"),
            "self-closing r:Description must close with matching raw_name: {text}"
        );
        assert!(
            text.contains("<r:Seq>") && text.contains("<r:Bag>") && text.contains("<r:li>"),
            "emitted RDF containers must use active `r:` prefix: {text}"
        );
        assert!(
            text.contains("<dk:TagsList>"),
            "existing digiKam prefix `dk:` must be reused without duplicating xmlns: {text}"
        );
        assert_eq!(
            text.matches("xmlns:dc=").count(),
            1,
            "must not emit duplicate xmlns:dc attribute when dc is locally bound to another URI: {text}"
        );
        assert!(
            text.contains("xmlns:strat_dc=\"http://purl.org/dc/elements/1.1/\""),
            "colliding dc prefix must fall back to non-colliding strat_dc binding: {text}"
        );

        let extracted = extract_tags_from_xmp_bytes(&updated).expect("roundtrip extract");
        assert!(extracted.has_foreign_metadata);
        assert_eq!(
            extracted.tags,
            vec!["Nature".to_owned(), "Travel/Alps".to_owned()]
        );
    }

    #[test]
    fn non_tag_difference_treats_prefix_renamed_identical_metadata_as_equal() {
        let canonical_prefixes = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="4">
      <xmp:CreatorTool>Darktable</xmp:CreatorTool>
      <xmp:Label/>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;

        let renamed_prefixes = br#"<m:xmpmeta xmlns:m="adobe:ns:meta/">
  <r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <r:Description r:about="" xmlns:meta="http://ns.adobe.com/xap/1.0/" meta:Rating="4">
      <meta:CreatorTool>Darktable</meta:CreatorTool>
      <meta:Label/>
    </r:Description>
  </r:RDF>
</m:xmpmeta>"#;

        assert!(
            !has_non_tag_xmp_difference(canonical_prefixes, renamed_prefixes)
                .expect("prefix-renamed compare"),
            "prefix-renamed identical XMP metadata must not trigger a false non-tag conflict"
        );

        let changed_value = br#"<m:xmpmeta xmlns:m="adobe:ns:meta/">
  <r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <r:Description r:about="" xmlns:meta="http://ns.adobe.com/xap/1.0/" meta:Rating="5">
      <meta:CreatorTool>Darktable</meta:CreatorTool>
      <meta:Label/>
    </r:Description>
  </r:RDF>
</m:xmpmeta>"#;

        assert!(
            has_non_tag_xmp_difference(canonical_prefixes, changed_value)
                .expect("changed rating compare"),
            "actual non-tag metadata change must still be detected"
        );
    }

    #[test]
    fn update_preserves_nested_rdf_description_in_exif_flash_and_xmpmm_history() {
        let nested_xmp = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
        xmlns:dc="http://purl.org/dc/elements/1.1/"
        xmlns:exif="http://ns.adobe.com/exif/1.0/"
        xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
        xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
      <exif:Flash>
        <rdf:Description>
          <exif:Fired>True</exif:Fired>
          <exif:Return>0</exif:Return>
          <dc:subject><rdf:Bag><rdf:li>NestedIgnored</rdf:li></rdf:Bag></dc:subject>
        </rdf:Description>
      </exif:Flash>
      <xmpMM:History>
        <rdf:Seq>
          <rdf:li>
            <rdf:Description stEvt:action="saved" stEvt:instanceID="xmp.iid:1234">
              <stEvt:when>2026-01-01T00:00:00Z</stEvt:when>
            </rdf:Description>
          </rdf:li>
        </rdf:Seq>
      </xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;

        // Nested dc:subject inside <exif:Flash><rdf:Description> must not be extracted as document tags.
        let initial = extract_tags_from_xmp_bytes(nested_xmp).expect("initial extract");
        assert!(initial.has_foreign_metadata);
        assert!(
            initial.tags.is_empty(),
            "nested rdf:Description children must not be misclassified as top-level document tags"
        );

        // First tag update must insert tags inside the top-level <rdf:Description>, not nested blocks.
        let updated = update_xmp_packet_tags(
            Some(nested_xmp),
            &["Camera/Flash".to_owned(), "Events/2026".to_owned()],
        )
        .expect("first update")
        .expect("packet must remain");
        let updated_text = std::str::from_utf8(&updated).expect("utf8");
        let history_close = updated_text
            .find("</xmpMM:History>")
            .expect("xmpMM:History close preserved");
        let digikam_open = updated_text
            .find("<digiKam:TagsList>")
            .expect("top-level digiKam:TagsList emitted");
        assert!(
            digikam_open > history_close,
            "tags must be inserted at top-level Description end after nested blocks: {updated_text}"
        );
        assert!(
            updated_text.contains("<exif:Fired>True</exif:Fired>")
                && updated_text.contains("NestedIgnored")
                && updated_text.contains("<stEvt:when>2026-01-01T00:00:00Z</stEvt:when>"),
            "nested exif:Flash and xmpMM:History structures must remain intact: {updated_text}"
        );
        assert!(
            !has_non_tag_xmp_difference(nested_xmp, &updated).expect("non-tag diff"),
            "tag update must not alter non-tag nested rdf:Description metadata"
        );

        let extracted = extract_tags_from_xmp_bytes(&updated).expect("extract updated");
        assert!(extracted.has_foreign_metadata);
        assert_eq!(
            extracted.tags,
            vec!["Camera/Flash".to_owned(), "Events/2026".to_owned()]
        );

        // Second update and clearing tags must round-trip cleanly without duplicating or corrupting XML.
        let replaced = update_xmp_packet_tags(Some(&updated), &["Solo".to_owned()])
            .expect("second update")
            .expect("packet must remain");
        let replaced_extracted = extract_tags_from_xmp_bytes(&replaced).expect("extract replaced");
        assert!(replaced_extracted.has_foreign_metadata);
        assert_eq!(replaced_extracted.tags, vec!["Solo".to_owned()]);
        assert!(!has_non_tag_xmp_difference(nested_xmp, &replaced).expect("non-tag diff 2"));

        let cleared = update_xmp_packet_tags(Some(&replaced), &[])
            .expect("clear tags")
            .expect("foreign metadata retains packet");
        let cleared_extracted = extract_tags_from_xmp_bytes(&cleared).expect("extract cleared");
        assert!(cleared_extracted.has_foreign_metadata);
        assert_eq!(cleared_extracted.tags, Vec::<String>::new());
        assert!(!has_non_tag_xmp_difference(nested_xmp, &cleared).expect("non-tag diff 3"));
    }

    #[test]
    fn rejects_double_slash_self_closing_tags_and_resolves_borrowed_namespaces() {
        for malformed in [
            b"<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description rdf:about=\"\"//></rdf:RDF></x:xmpmeta>".as_slice(),
            b"<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description//></rdf:RDF></x:xmpmeta>".as_slice(),
            b"<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description / /></rdf:RDF></x:xmpmeta>".as_slice(),
        ] {
            assert_eq!(
                extract_tags_from_xmp_bytes(malformed),
                Err(XmpError::MalformedXml),
                "double-slash self-closing tag must fail with MalformedXml"
            );
        }

        let parent_stack = vec![StackFrame {
            canonical_name: None,
            is_rdf_li: false,
            is_rdf_root: true,
            is_top_level_description: false,
            namespaces: vec![
                ("p".to_owned(), "http://example.com/parent/".to_owned()),
                ("shared".to_owned(), "http://example.com/outer/".to_owned()),
            ],
            raw_name: "rdf:RDF",
            start_byte: 0,
            tag_property: None,
        }];
        let local_ns = vec![("shared".to_owned(), "http://example.com/inner/".to_owned())];

        assert_eq!(
            resolve_qualified_name("shared:Item", &parent_stack, &local_ns),
            (Some("shared"), "Item", Some("http://example.com/inner/"))
        );
        assert_eq!(
            resolve_qualified_name("p:Field", &parent_stack, &local_ns),
            (Some("p"), "Field", Some("http://example.com/parent/"))
        );
        assert_eq!(
            resolve_qualified_name("dc:subject", &parent_stack, &local_ns),
            (Some("dc"), "subject", Some(DC_NAMESPACE))
        );
        assert_eq!(
            resolve_qualified_name("unknown:Node", &parent_stack, &local_ns),
            (Some("unknown"), "Node", None)
        );
    }
}
