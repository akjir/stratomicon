// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Random-access `O(1)`-memory structural PDF inspector with bounded fallback scanning for
//! damaged or xref-less PDF files.

#![forbid(unsafe_code)]

use std::fmt::Write;

use crate::json;
use crate::pdf_doc::{
    extract_info_string, find_subslice, is_token_boundary, parse_pdf_header_version, PdfDocument,
    PdfLoadError,
};
use crate::pdf_reader::{CachedPdfReader, StreamReadError};
use crate::pdf_syntax::is_pdf_whitespace;

/// Maximum leading bytes scanned during fallback page-count estimation on damaged PDFs (`256 KiB`).
const FALLBACK_HEAD_SCAN_BYTES: usize = 256 * 1024;

/// Maximum trailing bytes scanned during fallback EOF/trailer detection (`64 KiB`).
const FALLBACK_TAIL_SCAN_BYTES: usize = 64 * 1024;

/// Maximum per-page summary entries included directly in the `inspect_pdf` JSON response.
const MAX_REPORTED_PAGE_SUMMARIES: usize = 256;

/// Extracted `/Info` dictionary metadata fields.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PdfDocumentInfo {
    pub author: Option<String>,
    pub creation_date: Option<String>,
    pub creator: Option<String>,
    pub keywords: Option<String>,
    pub mod_date: Option<String>,
    pub producer: Option<String>,
    pub subject: Option<String>,
    pub title: Option<String>,
}

impl PdfDocumentInfo {
    /// Encodes the `/Info` fields as a compact JSON object.
    #[must_use]
    pub fn to_json(&self) -> String {
        format!(
            concat!(
                "{{\"author\":{},\"creationDate\":{},\"creator\":{},\"keywords\":{},",
                "\"modDate\":{},\"producer\":{},\"subject\":{},\"title\":{}}}"
            ),
            json::encode_optional_string(self.author.as_deref()),
            json::encode_optional_string(self.creation_date.as_deref()),
            json::encode_optional_string(self.creator.as_deref()),
            json::encode_optional_string(self.keywords.as_deref()),
            json::encode_optional_string(self.mod_date.as_deref()),
            json::encode_optional_string(self.producer.as_deref()),
            json::encode_optional_string(self.subject.as_deref()),
            json::encode_optional_string(self.title.as_deref()),
        )
    }
}

/// Compact per-page geometry and rotation summary for the viewer inspector and toolkit chips.
#[derive(Clone, Debug, PartialEq)]
pub struct PdfPageSummary {
    pub height_pt: Option<f64>,
    pub page: u32,
    pub rotation: u16,
    pub width_pt: Option<f64>,
}

/// Complete extracted PDF metadata returned by `inspect_pdf`.
#[derive(Clone, Debug, PartialEq)]
pub struct PdfMetadata {
    pub byte_length: usize,
    pub can_transform: bool,
    pub estimated_page_count: usize,
    pub has_eof_marker: bool,
    pub has_forms: bool,
    pub has_outlines: bool,
    pub has_trailer: bool,
    pub has_xref_stream: bool,
    pub info: PdfDocumentInfo,
    pub is_encrypted: bool,
    pub is_linearized: bool,
    pub is_valid_pdf: bool,
    pub page_count: usize,
    pub page_count_exact: bool,
    pub pages: Vec<PdfPageSummary>,
    pub pages_truncated: bool,
    pub pdf_version: Option<String>,
    pub transform_blocked_reason: Option<String>,
}

impl PdfMetadata {
    /// Encodes extracted metadata into a compact UTF-8 JSON object.
    #[must_use]
    pub fn to_json(&self) -> String {
        let mut pages_json = String::with_capacity(self.pages.len().saturating_mul(48) + 2);
        pages_json.push('[');
        for (index, page) in self.pages.iter().enumerate() {
            if index > 0 {
                pages_json.push(',');
            }
            let width_json = format_optional_pt(page.width_pt);
            let height_json = format_optional_pt(page.height_pt);
            let _ = write!(
                pages_json,
                "{{\"heightPt\":{height_json},\"page\":{},\"rotation\":{},\"widthPt\":{width_json}}}",
                page.page, page.rotation
            );
        }
        pages_json.push(']');

        format!(
            concat!(
                "{{\"byteLength\":{},\"canTransform\":{},\"estimatedPageCount\":{},",
                "\"hasEofMarker\":{},\"hasForms\":{},\"hasOutlines\":{},\"hasTrailer\":{},",
                "\"hasXrefStream\":{},\"info\":{},\"isEncrypted\":{},\"isLinearized\":{},",
                "\"isValidPdf\":{},\"pageCount\":{},\"pageCountExact\":{},\"pages\":{},",
                "\"pagesTruncated\":{},\"pdfVersion\":{},\"transformBlockedReason\":{}}}"
            ),
            self.byte_length,
            self.can_transform,
            self.estimated_page_count,
            self.has_eof_marker,
            self.has_forms,
            self.has_outlines,
            self.has_trailer,
            self.has_xref_stream,
            self.info.to_json(),
            self.is_encrypted,
            self.is_linearized,
            self.is_valid_pdf,
            self.page_count,
            self.page_count_exact,
            pages_json,
            self.pages_truncated,
            json::encode_optional_string(self.pdf_version.as_deref()),
            json::encode_optional_string(self.transform_blocked_reason.as_deref()),
        )
    }
}

/// Inspects raw PDF bytes in memory without external libraries.
#[must_use]
pub fn inspect_pdf_bytes(bytes: &[u8]) -> PdfMetadata {
    inspect_pdf_stream(bytes.len(), |offset, destination| {
        let slice = bytes.get(offset..)?;
        let count = slice.len().min(destination.len());
        destination
            .get_mut(..count)?
            .copy_from_slice(slice.get(..count)?);
        Some(count)
    })
    .unwrap_or_else(|| empty_invalid_metadata(bytes.len()))
}

/// Inspects a PDF of `total_size` bytes using random-access host slices.
#[must_use]
pub fn inspect_pdf_stream<F>(total_size: usize, read_slice: F) -> Option<PdfMetadata>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    inspect_pdf_stream_checked(total_size, read_slice).ok()
}

/// Inspects a PDF stream and reports explicit stream-read error variants.
pub(crate) fn inspect_pdf_stream_checked<F>(
    total_size: usize,
    read_slice: F,
) -> Result<PdfMetadata, StreamReadError>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    if total_size == 0 {
        return Ok(empty_invalid_metadata(0));
    }

    let doc = match PdfDocument::load_for_inspect(total_size, read_slice) {
        Ok(loaded) => loaded,
        Err(PdfLoadError::Stream(error)) => return Err(error),
    };

    let is_valid_pdf = doc.pdf_version.is_some() && (doc.has_eof_marker || doc.has_trailer);
    let has_outlines = doc
        .catalog_dict
        .as_ref()
        .is_some_and(|catalog| catalog.dict_get("Outlines").is_some());
    let has_forms = doc
        .catalog_dict
        .as_ref()
        .is_some_and(|catalog| catalog.dict_get("AcroForm").is_some());

    let info = doc
        .info_dict
        .as_ref()
        .map_or_else(PdfDocumentInfo::default, |dict| PdfDocumentInfo {
            author: extract_info_string(dict, "Author"),
            creation_date: extract_info_string(dict, "CreationDate"),
            creator: extract_info_string(dict, "Creator"),
            keywords: extract_info_string(dict, "Keywords"),
            mod_date: extract_info_string(dict, "ModDate"),
            producer: extract_info_string(dict, "Producer"),
            subject: extract_info_string(dict, "Subject"),
            title: extract_info_string(dict, "Title"),
        });

    let mut page_count = doc.pages.len();
    let mut page_count_exact = !doc.pages.is_empty();

    if !page_count_exact {
        if let Some(linearized_count) = doc.linearized_page_count {
            page_count = linearized_count;
            page_count_exact = linearized_count > 0;
        }
    }

    // Bounded heuristic fallback when xref or /Pages tree could not be resolved structurally.
    let mut fallback_has_eof = doc.has_eof_marker;
    let mut fallback_has_trailer = doc.has_trailer;
    let mut fallback_version = doc.pdf_version.clone();
    if !page_count_exact || !is_valid_pdf {
        let mut fallback_reader = doc.reader;
        let fallback = run_bounded_fallback_scan(&mut fallback_reader)?;
        if fallback_version.is_none() {
            fallback_version = fallback.pdf_version;
        }
        fallback_has_eof |= fallback.has_eof_marker;
        fallback_has_trailer |= fallback.has_trailer;
        if !page_count_exact && fallback.estimated_page_count > 0 {
            page_count = fallback.estimated_page_count;
        }
    }

    let final_valid = fallback_version.is_some() && (fallback_has_eof || fallback_has_trailer);
    let pages_truncated = doc.pages.len() > MAX_REPORTED_PAGE_SUMMARIES;
    let mut pages = Vec::with_capacity(doc.pages.len().min(MAX_REPORTED_PAGE_SUMMARIES));
    for (index, entry) in doc
        .pages
        .iter()
        .take(MAX_REPORTED_PAGE_SUMMARIES)
        .enumerate()
    {
        let page_num = u32::try_from(index + 1).unwrap_or(u32::MAX);
        pages.push(PdfPageSummary {
            height_pt: entry.height_pt,
            page: page_num,
            rotation: entry.rotation,
            width_pt: entry.width_pt,
        });
    }

    let (can_transform, transform_blocked_reason) = if !final_valid {
        (false, Some("File is not a valid PDF document.".to_owned()))
    } else if doc.is_encrypted {
        (false, Some("Encrypted PDFs cannot be modified.".to_owned()))
    } else if doc.pages.is_empty() || doc.xref.is_empty() {
        (
            false,
            Some("PDF cross-reference or page tree is damaged or unsupported.".to_owned()),
        )
    } else {
        (true, None)
    };

    Ok(PdfMetadata {
        byte_length: total_size,
        can_transform,
        estimated_page_count: page_count,
        has_eof_marker: fallback_has_eof,
        has_forms,
        has_outlines,
        has_trailer: fallback_has_trailer,
        has_xref_stream: doc.has_xref_stream,
        info,
        is_encrypted: doc.is_encrypted,
        is_linearized: doc.is_linearized,
        is_valid_pdf: final_valid,
        page_count,
        page_count_exact,
        pages,
        pages_truncated,
        pdf_version: fallback_version,
        transform_blocked_reason,
    })
}

/// Result of bounded head + tail heuristic scanning for xref-less or damaged PDFs.
struct FallbackScanResult {
    estimated_page_count: usize,
    has_eof_marker: bool,
    has_trailer: bool,
    pdf_version: Option<String>,
}

/// Counts `/Type <ws> /Page <delim>` occurrences inside `slice` in one linear pass.
fn count_page_tokens(slice: &[u8]) -> usize {
    let mut count: usize = 0;
    let mut offset: usize = 0;
    while let Some(rel) = find_subslice(slice.get(offset..).unwrap_or(&[]), b"/Type") {
        let mut cursor = offset + rel + b"/Type".len();
        while slice
            .get(cursor)
            .is_some_and(|&byte| is_pdf_whitespace(byte))
        {
            cursor += 1;
        }
        if slice.get(cursor..cursor + 5) == Some(b"/Page")
            && slice
                .get(cursor + 5)
                .is_none_or(|&next| is_token_boundary(next))
        {
            count += 1;
            offset = cursor + 5;
        } else {
            offset = offset + rel + 5;
        }
    }
    count
}

/// Builds an empty invalid [`PdfMetadata`] snapshot for zero-byte or unreadable inputs.
fn empty_invalid_metadata(byte_length: usize) -> PdfMetadata {
    PdfMetadata {
        byte_length,
        can_transform: false,
        estimated_page_count: 0,
        has_eof_marker: false,
        has_forms: false,
        has_outlines: false,
        has_trailer: false,
        has_xref_stream: false,
        info: PdfDocumentInfo::default(),
        is_encrypted: false,
        is_linearized: false,
        is_valid_pdf: false,
        page_count: 0,
        page_count_exact: false,
        pages: Vec::new(),
        pages_truncated: false,
        pdf_version: None,
        transform_blocked_reason: Some("File is not a valid PDF document.".to_owned()),
    }
}

/// Formats an optional PDF point dimension rounded to 2 decimals, or `"null"`.
fn format_optional_pt(value: Option<f64>) -> String {
    match value {
        Some(number) if number.is_finite() => format!("{number:.2}"),
        _ => "null".to_owned(),
    }
}

/// Scans bounded head (`<= 256 KiB`) and tail (`<= 64 KiB`) windows without exhausting WASM fuel.
fn run_bounded_fallback_scan<F>(
    reader: &mut CachedPdfReader<F>,
) -> Result<FallbackScanResult, StreamReadError>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    let total_size = reader.total_size();
    let head = reader.read_range(0, FALLBACK_HEAD_SCAN_BYTES)?;
    let pdf_version = parse_pdf_header_version(&head);
    let mut estimated_page_count = count_page_tokens(&head);
    let mut has_trailer =
        find_subslice(&head, b"trailer").is_some() || find_subslice(&head, b"startxref").is_some();
    let mut has_eof_marker = find_subslice(&head, b"%%EOF").is_some();

    if total_size > head.len() {
        let tail_start = total_size
            .saturating_sub(FALLBACK_TAIL_SCAN_BYTES)
            .max(head.len());
        let tail = reader.read_range(tail_start, total_size - tail_start)?;
        estimated_page_count += count_page_tokens(&tail);
        has_trailer |= find_subslice(&tail, b"trailer").is_some()
            || find_subslice(&tail, b"startxref").is_some();
        has_eof_marker |= find_subslice(&tail, b"%%EOF").is_some();
    }

    Ok(FallbackScanResult {
        estimated_page_count,
        has_eof_marker,
        has_trailer,
        pdf_version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_classic_two_page_pdf() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.7\n");
        let mut offsets = Vec::new();
        let objects: &[&[u8]] = &[
            b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>\nendobj\n",
            b"2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 595.28 841.89] >>\nendobj\n",
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n",
            b"4 0 obj\n<< /Type /Page /Parent 2 0 R /Rotate 90 >>\nendobj\n",
            b"5 0 obj\n<< /Title (Annual Report) /Author (Stefan) >>\nendobj\n",
            b"6 0 obj\n<< /Type /Outlines /Count 0 >>\nendobj\n",
        ];
        for object in objects {
            offsets.push(out.len());
            out.extend_from_slice(object);
        }
        let xref_offset = out.len();
        out.extend_from_slice(b"xref\n0 7\n0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size 7 /Root 1 0 R /Info 5 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
            )
            .as_bytes(),
        );
        out
    }

    #[test]
    fn inspect_pdf_bytes_extracts_exact_pages_info_dimensions_and_flags() {
        let pdf = build_classic_two_page_pdf();
        let metadata = inspect_pdf_bytes(&pdf);
        assert!(metadata.is_valid_pdf);
        assert!(metadata.can_transform);
        assert!(metadata.page_count_exact);
        assert_eq!(metadata.page_count, 2);
        assert_eq!(metadata.estimated_page_count, 2);
        assert_eq!(metadata.pdf_version.as_deref(), Some("1.7"));
        assert!(metadata.has_outlines);
        assert!(!metadata.has_forms);
        assert!(!metadata.is_encrypted);
        assert_eq!(metadata.info.title.as_deref(), Some("Annual Report"));
        assert_eq!(metadata.info.author.as_deref(), Some("Stefan"));
        assert_eq!(metadata.pages.len(), 2);
        assert_eq!(metadata.pages[0].rotation, 0);
        assert_eq!(metadata.pages[1].rotation, 90);
        assert_eq!(metadata.pages[0].width_pt, Some(595.28));
        assert_eq!(metadata.pages[0].height_pt, Some(841.89));
    }

    #[test]
    fn inspect_pdf_bytes_handles_non_pdf_empty_and_damaged_fallback() {
        let non_pdf = inspect_pdf_bytes(b"Plain text");
        assert!(!non_pdf.is_valid_pdf);
        assert!(!non_pdf.can_transform);

        let empty = inspect_pdf_bytes(&[]);
        assert!(!empty.is_valid_pdf);
        assert_eq!(empty.byte_length, 0);

        let damaged = b"%PDF-1.6\n1 0 obj << /Type /Page >> endobj\ntrailer << >>\n%%EOF\n";
        let fallback = inspect_pdf_bytes(damaged);
        assert!(fallback.is_valid_pdf);
        assert!(!fallback.page_count_exact);
        assert_eq!(fallback.estimated_page_count, 1);
        assert!(!fallback.can_transform);
    }
}
