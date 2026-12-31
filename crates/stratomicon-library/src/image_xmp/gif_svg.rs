// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Read-only GIF embedded XMP Application Extension extraction and lossless SVG `<metadata>` XMP
//! extraction and splicing with XXE/DOCTYPE defense.

use crate::image_xmp::types::{
    ExtractedImageXmp, ImageXmpError, MAX_EMBEDDED_IMAGE_BYTES, MAX_IMAGE_CONTAINER_SCAN_CHUNKS,
};
use crate::xmp::{XmpError, MAX_XMP_PACKET_BYTES};

/// GIF Application Extension 11-byte identifier + auth code for embedded XMP (`XMP DataXMP`).
const GIF_XMP_APP_ID: &[u8] = b"XMP DataXMP";

/// Extracts an embedded XMP Application Extension from GIF bytes (read-only).
pub(super) fn extract_gif_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    if bytes.len() < 13 {
        return Ok(ExtractedImageXmp::None);
    }
    let packed = bytes[10];
    let mut cursor: usize = 13;
    if (packed & 0x80) != 0 {
        let entries = 1_usize << (usize::from(packed & 0x07) + 1);
        let Some(next) = entries.checked_mul(3).and_then(|n| cursor.checked_add(n)) else {
            return Ok(ExtractedImageXmp::None);
        };
        cursor = next;
    }

    let mut blocks: usize = 0;
    while cursor < bytes.len() {
        blocks = blocks.saturating_add(1);
        if blocks > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        match bytes[cursor] {
            0x21 => {
                if bytes.get(cursor + 1) == Some(&0xFF)
                    && bytes.get(cursor + 2) == Some(&0x0B)
                    && bytes.get(cursor + 3..cursor + 14) == Some(GIF_XMP_APP_ID)
                {
                    let data_start = cursor + 14;
                    let max_end = bytes
                        .len()
                        .min(data_start.saturating_add(MAX_XMP_PACKET_BYTES + 260));
                    let window = &bytes[data_start..max_end];
                    if let Some(end_offset) = find_gif_xmp_packet_end(window) {
                        let xmp_slice = &window[..end_offset];
                        if xmp_slice.len() > MAX_XMP_PACKET_BYTES {
                            return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
                        }
                        return Ok(ExtractedImageXmp::RawXml(xmp_slice.to_vec()));
                    }
                    return Ok(ExtractedImageXmp::None);
                }
                let Some(next) = skip_gif_sub_blocks(bytes, cursor + 2) else {
                    break;
                };
                cursor = next;
            }
            0x2C => {
                let Some(desc_end) = cursor.checked_add(10) else {
                    break;
                };
                if desc_end > bytes.len() {
                    break;
                }
                let local_packed = bytes[cursor + 9];
                cursor = desc_end;
                if (local_packed & 0x80) != 0 {
                    let entries = 1_usize << (usize::from(local_packed & 0x07) + 1);
                    let Some(next) = entries.checked_mul(3).and_then(|n| cursor.checked_add(n))
                    else {
                        break;
                    };
                    cursor = next;
                }
                let Some(next) = skip_gif_sub_blocks(bytes, cursor + 1) else {
                    break;
                };
                cursor = next;
            }
            _ => break,
        }
    }

    Ok(ExtractedImageXmp::None)
}

/// Extracts an embedded XMP packet from an SVG `<metadata>` or `<x:xmpmeta>` block.
pub(super) fn extract_svg_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    if bytes.len() > MAX_EMBEDDED_IMAGE_BYTES {
        return Err(ImageXmpError::ContainerTooLarge);
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Ok(ExtractedImageXmp::None);
    };
    if contains_forbidden_doctype(bytes) {
        return Err(ImageXmpError::Xmp(XmpError::ForbiddenXmlConstruct));
    }
    if let Some((start, end)) = find_svg_xmp_range(text) {
        let slice = &text.as_bytes()[start..end];
        if slice.len() > MAX_XMP_PACKET_BYTES {
            return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
        }
        return Ok(ExtractedImageXmp::RawXml(slice.to_vec()));
    }
    Ok(ExtractedImageXmp::None)
}

/// Returns true when leading bytes represent a UTF-8 SVG document (including DOCTYPE-prefixed SVG),
/// safely handling multi-byte UTF-8 sequences split across the 4096-byte inspection prefix.
pub(super) fn looks_like_svg(bytes: &[u8]) -> bool {
    let prefix_len = bytes.len().min(4096);
    let prefix = match std::str::from_utf8(&bytes[..prefix_len]) {
        Ok(valid) => valid,
        Err(error) if error.error_len().is_none() && prefix_len < bytes.len() => {
            let Ok(valid) = std::str::from_utf8(&bytes[..error.valid_up_to()]) else {
                return false;
            };
            valid
        }
        Err(_) => return false,
    };
    let trimmed = prefix
        .strip_prefix('\u{FEFF}')
        .unwrap_or(prefix)
        .trim_start();
    if trimmed.starts_with("<svg") {
        return true;
    }
    let starts_with_xml_preamble = trimmed.starts_with("<?xml")
        || trimmed.starts_with("<!--")
        || trimmed
            .get(..9)
            .is_some_and(|head| head.eq_ignore_ascii_case("<!doctype"));
    starts_with_xml_preamble && trimmed.contains("<svg")
}

/// Losslessly splices an XMP `<metadata>` block right after the opening `<svg ...>` tag.
pub(super) fn splice_svg_xmp(
    bytes: &[u8],
    xmp_packet: Option<&[u8]>,
) -> Result<Vec<u8>, ImageXmpError> {
    if contains_forbidden_doctype(bytes) {
        return Err(ImageXmpError::Xmp(XmpError::ForbiddenXmlConstruct));
    }
    let text = std::str::from_utf8(bytes).map_err(|_| ImageXmpError::CorruptContainer)?;
    let mut cleaned = strip_svg_xmp_block(text);

    let Some(svg_start) = find_svg_root_tag_start(&cleaned) else {
        return Err(ImageXmpError::CorruptContainer);
    };
    let Some(svg_rest) = cleaned.get(svg_start..) else {
        return Err(ImageXmpError::CorruptContainer);
    };
    let Some(gt_rel) = find_xml_tag_gt(svg_rest) else {
        return Err(ImageXmpError::CorruptContainer);
    };

    let Some(packet_bytes) = xmp_packet else {
        return Ok(cleaned.into_bytes());
    };
    if contains_forbidden_doctype(packet_bytes) {
        return Err(ImageXmpError::Xmp(XmpError::ForbiddenXmlConstruct));
    }
    let packet_str = std::str::from_utf8(packet_bytes).map_err(|_| XmpError::InvalidUtf8)?;
    let inner_xmp = strip_xpacket_pis(packet_str).trim();
    if inner_xmp.is_empty() {
        return Ok(cleaned.into_bytes());
    }

    let tag_text = &svg_rest[..=gt_rel];
    let is_self_closing = tag_text.ends_with("/>");
    let insert_xml = format!("\n  <metadata>\n{inner_xmp}\n  </metadata>\n");

    if is_self_closing {
        let close_pos = svg_start + gt_rel - 1;
        cleaned.replace_range(
            close_pos..=(svg_start + gt_rel),
            &format!(">{insert_xml}</svg>"),
        );
    } else {
        let insert_pos = svg_start + gt_rel + 1;
        cleaned.insert_str(insert_pos, &insert_xml);
    }

    Ok(cleaned.into_bytes())
}

/// Case-insensitively detects `<!DOCTYPE` or `<!ENTITY` declarations in XML bytes.
fn contains_forbidden_doctype(bytes: &[u8]) -> bool {
    bytes
        .windows(9)
        .any(|w| w.eq_ignore_ascii_case(b"<!doctype"))
        || bytes
            .windows(8)
            .any(|w| w.eq_ignore_ascii_case(b"<!entity"))
}

/// Finds the end byte of a UTF-8 XMP packet inside a GIF XMP Application Extension before its
/// 258-byte magic trailer (`0x01, 0xFF, 0xFE, ..., 0x00, 0x00`).
fn find_gif_xmp_packet_end(window: &[u8]) -> Option<usize> {
    if let Some(pos) = find_subslice(window, b"</x:xmpmeta>") {
        return Some(pos + b"</x:xmpmeta>".len());
    }
    if let Some(pos) = find_subslice(window, b"</rdf:RDF>") {
        return Some(pos + b"</rdf:RDF>".len());
    }
    None
}

/// Finds the first occurrence of `needle` in `haystack`.
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Skips optional UTF-8 BOM, ASCII whitespace, XML processing instructions (`<?...?>`), and XML
/// comments (`<!--...-->`) before matching the root `<svg` tag on a valid XML tag boundary.
fn find_svg_root_tag_start(text: &str) -> Option<usize> {
    let mut cursor: usize = if text.starts_with('\u{FEFF}') { 3 } else { 0 };
    let mut preamble_items: usize = 0;

    while cursor < text.len() {
        let rest = text.get(cursor..)?;
        let ws_len = rest
            .as_bytes()
            .iter()
            .take_while(|byte| byte.is_ascii_whitespace())
            .count();
        cursor += ws_len;
        let rest = text.get(cursor..)?;
        if rest.starts_with("<?") {
            preamble_items = preamble_items.saturating_add(1);
            if preamble_items > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
                return None;
            }
            let end_rel = rest.find("?>")?;
            cursor += end_rel + 2;
            continue;
        }
        if rest.starts_with("<!--") {
            preamble_items = preamble_items.saturating_add(1);
            if preamble_items > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
                return None;
            }
            let end_rel = rest.find("-->")?;
            cursor += end_rel + 3;
            continue;
        }
        if rest.starts_with("<svg")
            && rest
                .as_bytes()
                .get(4)
                .is_some_and(|&next| next.is_ascii_whitespace() || matches!(next, b'>' | b'/'))
        {
            return Some(cursor);
        }
        return None;
    }
    None
}

/// Locates `<x:xmpmeta ...>...</x:xmpmeta>` or `<rdf:RDF ...>...</rdf:RDF>` inside an SVG string.
fn find_svg_xmp_range(text: &str) -> Option<(usize, usize)> {
    if let Some(start) = text.find("<x:xmpmeta") {
        if let Some(end_rel) = text[start..].find("</x:xmpmeta>") {
            return Some((start, start + end_rel + "</x:xmpmeta>".len()));
        }
    }
    if let Some(meta_start) = text.find("<metadata") {
        if let Some(meta_end_rel) = text[meta_start..].find("</metadata>") {
            let meta_slice = &text[meta_start..meta_start + meta_end_rel];
            if let Some(rdf_rel) = meta_slice.find("<rdf:RDF") {
                if let Some(rdf_end_rel) = meta_slice[rdf_rel..].find("</rdf:RDF>") {
                    let abs_start = meta_start + rdf_rel;
                    let abs_end = abs_start + rdf_end_rel + "</rdf:RDF>".len();
                    return Some((abs_start, abs_end));
                }
            }
        }
    }
    None
}

/// Finds closing `>` of a single XML tag respecting quoted attributes.
fn find_xml_tag_gt(slice: &str) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (index, &byte) in slice.as_bytes().iter().enumerate().skip(1) {
        match quote {
            Some(q) if byte == q => quote = None,
            None if byte == b'"' || byte == b'\'' => quote = Some(byte),
            None if byte == b'>' => return Some(index),
            Some(_) | None => {}
        }
    }
    None
}

/// Skips a GIF sub-block chain terminated by a zero-length block.
fn skip_gif_sub_blocks(bytes: &[u8], mut cursor: usize) -> Option<usize> {
    while cursor < bytes.len() {
        let len = usize::from(bytes[cursor]);
        cursor = cursor.checked_add(1)?;
        if len == 0 {
            return Some(cursor);
        }
        cursor = cursor.checked_add(len)?;
    }
    None
}

/// Removes an existing XMP block (and an enclosing empty `<metadata>` element) from an SVG string.
fn strip_svg_xmp_block(text: &str) -> String {
    let Some((xmp_start, xmp_end)) = find_svg_xmp_range(text) else {
        return text.to_owned();
    };
    let before = &text[..xmp_start];
    let after = &text[xmp_end..];

    if let (Some(meta_open), Some(meta_close)) =
        (before.rfind("<metadata"), after.find("</metadata>"))
    {
        let between_open_and_xmp = &before[meta_open..];
        let between_xmp_and_close = &after[..meta_close];
        if let Some(meta_gt) = find_xml_tag_gt(between_open_and_xmp) {
            if between_open_and_xmp[meta_gt + 1..].trim().is_empty()
                && between_xmp_and_close.trim().is_empty()
            {
                let mut result = String::with_capacity(text.len());
                result.push_str(before[..meta_open].trim_end_matches([' ', '\t']));
                let rest = &after[meta_close + "</metadata>".len()..];
                let rest = rest
                    .strip_prefix("\r\n")
                    .or_else(|| rest.strip_prefix('\n'))
                    .unwrap_or(rest);
                result.push_str(rest);
                return result;
            }
        }
    }

    let mut result = String::with_capacity(text.len());
    result.push_str(before);
    result.push_str(after);
    result
}

/// Strips leading/trailing `<?xpacket ...?>` processing instructions for SVG `<metadata>` embedding.
fn strip_xpacket_pis(packet: &str) -> &str {
    let mut slice = packet.strip_prefix('\u{FEFF}').unwrap_or(packet).trim();
    if slice.starts_with("<?xpacket") {
        if let Some(end) = slice.find("?>") {
            slice = slice[end + 2..].trim();
        }
    }
    if let Some(trailer_pos) = slice.rfind("<?xpacket") {
        if slice[trailer_pos..].ends_with("?>") {
            slice = slice[..trailer_pos].trim();
        }
    }
    slice
}

#[cfg(test)]
mod tests {
    use crate::image_xmp::{
        detect_image_xmp_container, extract_embedded_xmp, splice_embedded_xmp, ImageXmpContainer,
    };
    use crate::xmp::{extract_tags_from_xmp_bytes, render_canonical_xmp_packet};

    use super::*;

    #[test]
    fn svg_lossless_splice_and_extract_roundtrips_and_blocks_doctype() {
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><rect width=\"10\" height=\"10\"/></svg>";
        let packet = render_canonical_xmp_packet(&["Diagrams/Core".to_owned()])
            .expect("render")
            .expect("packet");
        let patched = splice_embedded_xmp(svg, Some(&packet)).expect("splice");
        let xml = match extract_embedded_xmp(&patched).expect("extract") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from SVG");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Diagrams/Core".to_owned()]
        );

        let stripped = splice_embedded_xmp(&patched, None).expect("strip");
        assert_eq!(
            extract_embedded_xmp(&stripped).expect("extract"),
            ExtractedImageXmp::None
        );

        let malicious_svg = b"<!DOCTYPE svg [<!ENTITY x \"y\">]><svg></svg>";
        assert_eq!(
            extract_embedded_xmp(malicious_svg),
            Err(ImageXmpError::Xmp(XmpError::ForbiddenXmlConstruct))
        );
    }

    #[test]
    fn gif_extracts_embedded_xmp_and_unsupported_containers_return_unsupported_on_splice() {
        let packet = render_canonical_xmp_packet(&["Memes/Cats".to_owned()])
            .expect("render")
            .expect("packet");
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&[1, 0, 1, 0, 0, 0, 0]); // LSD without GCT
        gif.extend_from_slice(&[0x21, 0xFF, 0x0B]);
        gif.extend_from_slice(GIF_XMP_APP_ID);
        gif.extend_from_slice(&packet);
        gif.extend_from_slice(&[0x01, 0xFF, 0x00, 0x00, 0x3B]);

        let xml = match extract_embedded_xmp(&gif).expect("extract gif") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from GIF");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Memes/Cats".to_owned()]
        );
        assert_eq!(
            splice_embedded_xmp(&gif, Some(&packet)),
            Err(ImageXmpError::UnsupportedContainer)
        );
        assert_eq!(
            splice_embedded_xmp(b"BM\x00\x00\x00\x00", Some(&packet)),
            Err(ImageXmpError::UnsupportedContainer)
        );
    }

    #[test]
    fn svg_detection_handles_4096_utf8_boundary_and_splice_skips_preamble_comments_and_pis() {
        let mut svg_boundary = String::from("<svg xmlns=\"http://www.w3.org/2000/svg\"><text>");
        while svg_boundary.len() < 4095 {
            svg_boundary.push('a');
        }
        // Push a 3-byte UTF-8 character (`€`, bytes 4095..4098) crossing the 4096-byte prefix cap.
        svg_boundary.push('\u{20AC}');
        svg_boundary.push_str("</text></svg>");
        assert_eq!(
            detect_image_xmp_container(svg_boundary.as_bytes()),
            ImageXmpContainer::Svg
        );

        let svg_with_preamble = "\u{FEFF}<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
            <!-- exported by <svg-editor> with <svg> sample -->\n\
            <?xml-stylesheet type=\"text/css\" href=\"style.css\"?>\n\
            <svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><rect/></svg>";
        let packet = render_canonical_xmp_packet(&["Graphics/Icons".to_owned()])
            .expect("render")
            .expect("packet");
        let patched =
            splice_embedded_xmp(svg_with_preamble.as_bytes(), Some(&packet)).expect("splice");
        let patched_str = std::str::from_utf8(&patched).expect("utf8");
        assert!(
            patched_str.contains("<!-- exported by <svg-editor> with <svg> sample -->"),
            "comment containing <svg> must stay untouched: {patched_str}"
        );
        let root_svg_pos = patched_str
            .find("<svg xmlns=")
            .expect("root svg tag present");
        let metadata_pos = patched_str.find("<metadata>").expect("metadata present");
        assert!(
            metadata_pos > root_svg_pos,
            "metadata must be inserted after the real root <svg> tag"
        );
        let xml = match extract_embedded_xmp(&patched).expect("extract") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Graphics/Icons".to_owned()]
        );
    }
}
