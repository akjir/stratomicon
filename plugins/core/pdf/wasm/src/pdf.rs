// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Streaming `O(1)`-memory PDF header, page-count, trailer, and EOF metadata scanner.

#![forbid(unsafe_code)]

use crate::json;

/// Maximum PDF file size streamed by a single inspection invocation (`32 MiB`).
pub const MAX_INSPECTED_FILE_BYTES: usize = 32 * 1024 * 1024;

/// Fixed streaming read buffer size in bytes (`64 KiB`, matching `MAX_WASM_FILE_SLICE_BYTES`).
pub const STREAM_CHUNK_BYTES: usize = 65_536;

/// Leading bytes retained so a `%PDF-x.y` starting at offset `1023` keeps its full version.
const PDF_HEADER_CAPTURE_BYTES: usize = PDF_HEADER_SEARCH_WINDOW + PDF_HEADER_SIGNATURE_BYTES - 1;

/// Leading signature prefix for PDF file headers.
const PDF_HEADER_MARKER: &[u8] = b"%PDF-";

/// Maximum header start offset search window for `%PDF-x.y` per the PDF specification.
const PDF_HEADER_SEARCH_WINDOW: usize = 1024;

/// Full byte length of a `%PDF-x.y` header signature (`5` prefix bytes + `3` version bytes).
const PDF_HEADER_SIGNATURE_BYTES: usize = PDF_HEADER_MARKER.len() + PDF_HEADER_VERSION_BYTES;

/// Byte length of the ASCII `major.minor` version triplet following `%PDF-`.
const PDF_HEADER_VERSION_BYTES: usize = 3;

/// Maximum trailing window scanned for the `%%EOF` end-of-file marker.
const PDF_TRAILER_SEARCH_WINDOW: usize = 4096;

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
            Some(version) => format!("\"{}\"", json::escape_json_string(version)),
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

/// Failure modes encountered while streaming PDF slices from a caller-provided reader.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StreamReadError {
    /// Reader reported more bytes written than the requested slice length.
    InvalidSliceLength,
    /// Reader returned zero bytes before reaching the declared total byte length.
    PrematureEof,
    /// Reader failed to supply a requested slice.
    SliceReadFailed,
}

/// Exact streaming state machine matching `/Type <ws> /Page <delim>` across arbitrary chunk boundaries.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum PageMatcherState {
    AfterTypeWhitespace,
    AwaitingPageDelimiter,
    #[default]
    Idle,
    MatchingPage(usize),
    MatchingType(usize),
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
        self.page_state = match self.page_state {
            PageMatcherState::AfterTypeWhitespace => advance_after_type_whitespace(byte),
            PageMatcherState::AwaitingPageDelimiter => {
                if is_pdf_delimiter_or_whitespace(byte) {
                    self.estimated_page_count += 1;
                }
                start_page_state(byte)
            }
            PageMatcherState::Idle => start_page_state(byte),
            PageMatcherState::MatchingPage(matched) => advance_matching_page(matched, byte),
            PageMatcherState::MatchingType(matched) => advance_matching_type(matched, byte),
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

/// Inspects raw PDF bytes in a single streaming pass without external libraries.
#[must_use]
pub fn inspect_pdf_bytes(bytes: &[u8]) -> PdfMetadata {
    inspect_pdf_stream(bytes.len(), |offset, destination| {
        let slice = bytes.get(offset..)?;
        let count = slice.len().min(destination.len());
        let target = destination.get_mut(..count)?;
        let source = slice.get(..count)?;
        target.copy_from_slice(source);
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
pub fn inspect_pdf_stream<F>(total_size: usize, read_slice: F) -> Option<PdfMetadata>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    inspect_pdf_stream_checked(total_size, read_slice).ok()
}

/// Inspects a PDF stream of `total_size` bytes and reports distinct stream-read error variants.
pub(crate) fn inspect_pdf_stream_checked<F>(
    total_size: usize,
    mut read_slice: F,
) -> Result<PdfMetadata, StreamReadError>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    if total_size == 0 {
        return Ok(PdfMetadata {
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
    let mut header_window = [0_u8; PDF_HEADER_CAPTURE_BYTES];
    let mut header_filled: usize = 0;
    let mut tail_window = [0_u8; PDF_TRAILER_SEARCH_WINDOW];
    let mut tail_filled: usize = 0;

    let mut offset: usize = 0;
    while offset < total_size {
        let remaining = total_size - offset;
        let requested = remaining.min(buffer.len());
        let Some(destination) = buffer.get_mut(..requested) else {
            return Err(StreamReadError::InvalidSliceLength);
        };
        let Some(read_count) = read_slice(offset, destination) else {
            return Err(StreamReadError::SliceReadFailed);
        };
        if read_count > requested {
            return Err(StreamReadError::InvalidSliceLength);
        }
        if read_count == 0 {
            return Err(StreamReadError::PrematureEof);
        }
        let Some(chunk) = buffer.get(..read_count) else {
            return Err(StreamReadError::InvalidSliceLength);
        };
        append_header_window(&mut header_window, &mut header_filled, chunk);
        scanner.feed(chunk);
        update_trailing_window(&mut tail_window, &mut tail_filled, chunk);
        offset = offset.saturating_add(read_count);
    }
    scanner.finish();

    let header_slice = header_window.get(..header_filled).unwrap_or(&[]);
    let tail_slice = tail_window.get(..tail_filled).unwrap_or(&[]);
    let pdf_version = parse_pdf_header_version(header_slice);
    let has_eof_marker = find_subslice(tail_slice, b"%%EOF").is_some();
    let is_valid_pdf = pdf_version.is_some() && (has_eof_marker || scanner.has_trailer);
    Ok(PdfMetadata {
        byte_length: offset,
        estimated_page_count: scanner.estimated_page_count,
        has_eof_marker,
        has_trailer: scanner.has_trailer,
        is_valid_pdf,
        pdf_version,
    })
}

/// Advances the page matcher after `/Type` while consuming optional PDF whitespace.
const fn advance_after_type_whitespace(byte: u8) -> PageMatcherState {
    if is_pdf_whitespace(byte) {
        PageMatcherState::AfterTypeWhitespace
    } else if byte == b'/' {
        PageMatcherState::MatchingPage(1)
    } else {
        PageMatcherState::Idle
    }
}

/// Advances the page matcher while scanning `/Page`.
const fn advance_matching_page(matched: usize, byte: u8) -> PageMatcherState {
    const PAGE_TOKEN: &[u8] = b"/Page";

    if matched < PAGE_TOKEN.len() && PAGE_TOKEN[matched] == byte {
        if matched + 1 == PAGE_TOKEN.len() {
            PageMatcherState::AwaitingPageDelimiter
        } else {
            PageMatcherState::MatchingPage(matched + 1)
        }
    } else if matched == 1 && byte == b'T' {
        PageMatcherState::MatchingType(2)
    } else {
        start_page_state(byte)
    }
}

/// Advances the page matcher while scanning `/Type`.
const fn advance_matching_type(matched: usize, byte: u8) -> PageMatcherState {
    const TYPE_TOKEN: &[u8] = b"/Type";

    if matched < TYPE_TOKEN.len() && TYPE_TOKEN[matched] == byte {
        if matched + 1 == TYPE_TOKEN.len() {
            PageMatcherState::AfterTypeWhitespace
        } else {
            PageMatcherState::MatchingType(matched + 1)
        }
    } else {
        start_page_state(byte)
    }
}

/// Copies leading bytes from `chunk` into `window` until `PDF_HEADER_CAPTURE_BYTES` are filled.
fn append_header_window(
    window: &mut [u8; PDF_HEADER_CAPTURE_BYTES],
    filled: &mut usize,
    chunk: &[u8],
) {
    if *filled >= PDF_HEADER_CAPTURE_BYTES {
        return;
    }
    let take = (PDF_HEADER_CAPTURE_BYTES - *filled).min(chunk.len());
    if let (Some(target), Some(source)) =
        (window.get_mut(*filled..*filled + take), chunk.get(..take))
    {
        target.copy_from_slice(source);
        *filled += take;
    }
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

/// Locates and validates a `%PDF-x.y` header starting within the first `1024` bytes.
fn parse_pdf_header_version(bytes: &[u8]) -> Option<String> {
    let capture_end = bytes.len().min(PDF_HEADER_CAPTURE_BYTES);
    let header_slice = bytes.get(..capture_end)?;
    let marker_search_end = capture_end.min(PDF_HEADER_SEARCH_WINDOW + PDF_HEADER_MARKER.len() - 1);
    let marker_window = header_slice.get(..marker_search_end)?;
    let mut search_offset: usize = 0;

    while search_offset < PDF_HEADER_SEARCH_WINDOW {
        let remaining = marker_window.get(search_offset..)?;
        let relative_index = find_subslice(remaining, PDF_HEADER_MARKER)?;
        let marker_index = search_offset + relative_index;
        if marker_index >= PDF_HEADER_SEARCH_WINDOW {
            return None;
        }
        let version_start = marker_index + PDF_HEADER_MARKER.len();
        let version_end = version_start + PDF_HEADER_VERSION_BYTES;
        if let Some(version) = parse_version_triplet(header_slice.get(version_start..version_end)) {
            return Some(version);
        }
        search_offset = marker_index + 1;
    }
    None
}

/// Parses an ASCII `major.minor` version triplet (for example `1.7`).
fn parse_version_triplet(version_bytes: Option<&[u8]>) -> Option<String> {
    let &[major_byte, dot_byte, minor_byte] = version_bytes? else {
        return None;
    };
    if major_byte.is_ascii_digit() && dot_byte == b'.' && minor_byte.is_ascii_digit() {
        let major = char::from(major_byte);
        let minor = char::from(minor_byte);
        return Some(format!("{major}.{minor}"));
    }
    None
}

/// Returns the initial page matcher state for a newly encountered byte.
const fn start_page_state(byte: u8) -> PageMatcherState {
    if byte == b'/' {
        PageMatcherState::MatchingType(1)
    } else {
        PageMatcherState::Idle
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
        if let Some(tail) = chunk.get(start..) {
            window.copy_from_slice(tail);
            *filled = PDF_TRAILER_SEARCH_WINDOW;
        }
        return;
    }
    let current_filled = (*filled).min(PDF_TRAILER_SEARCH_WINDOW);
    let combined = current_filled.saturating_add(chunk.len());
    if combined <= PDF_TRAILER_SEARCH_WINDOW {
        if let Some(target) = window.get_mut(current_filled..combined) {
            target.copy_from_slice(chunk);
            *filled = combined;
        }
        return;
    }
    let keep_old = PDF_TRAILER_SEARCH_WINDOW - chunk.len();
    let drop_old = current_filled - keep_old;
    window.copy_within(drop_old..current_filled, 0);
    if let Some(target) = window.get_mut(keep_old..PDF_TRAILER_SEARCH_WINDOW) {
        target.copy_from_slice(chunk);
        *filled = PDF_TRAILER_SEARCH_WINDOW;
    }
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
    fn inspect_pdf_bytes_marks_non_pdf_and_empty_payloads_invalid() {
        let metadata = inspect_pdf_bytes(b"Hello plain text file");
        assert!(!metadata.is_valid_pdf);
        assert_eq!(metadata.pdf_version, None);
        assert_eq!(metadata.estimated_page_count, 0);
        assert!(!metadata.has_trailer);
        assert!(!metadata.has_eof_marker);

        let empty = inspect_pdf_bytes(&[]);
        assert!(!empty.is_valid_pdf);
        assert_eq!(empty.byte_length, 0);
        assert_eq!(empty.estimated_page_count, 0);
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
    fn inspect_pdf_stream_rejects_reader_returning_more_bytes_than_requested() {
        let oversized_beyond_buffer = inspect_pdf_stream(32, |_offset, destination| {
            destination.fill(b' ');
            Some(destination.len() + 16)
        });
        assert_eq!(
            oversized_beyond_buffer, None,
            "read_count exceeding buffer capacity must fail cleanly without panicking"
        );

        let total_size = STREAM_CHUNK_BYTES + 16;
        let oversized_tail_chunk = inspect_pdf_stream_checked(total_size, |offset, destination| {
            destination.fill(b' ');
            if offset == 0 {
                Some(destination.len())
            } else {
                Some(destination.len() + 8)
            }
        });
        assert_eq!(
            oversized_tail_chunk,
            Err(StreamReadError::InvalidSliceLength),
            "read_count exceeding requested tail slice must report InvalidSliceLength"
        );
    }

    #[test]
    fn inspect_pdf_stream_rejects_premature_eof_before_declared_size() {
        let declared_size = MINIMAL_TWO_PAGE_PDF.len() + 256;
        let truncated = inspect_pdf_stream_checked(declared_size, |offset, destination| {
            let remaining = MINIMAL_TWO_PAGE_PDF.get(offset..).unwrap_or(&[]);
            let count = remaining.len().min(destination.len());
            destination[..count].copy_from_slice(&remaining[..count]);
            Some(count)
        });
        assert_eq!(
            truncated,
            Err(StreamReadError::PrematureEof),
            "premature EOF before declared total_size must fail rather than report stale size"
        );
        assert_eq!(
            inspect_pdf_stream(128, |_offset, _destination| Some(0)),
            None,
            "immediate zero-byte read on non-empty declared stream must fail cleanly"
        );
    }

    #[test]
    fn inspect_pdf_bytes_detects_header_crossing_1024_byte_boundary_and_rejects_past_1024() {
        let body = b"%PDF-1.7\n1 0 obj << /Type /Page >> endobj\ntrailer << >>\n%%EOF\n";

        for header_offset in 1016..=1023 {
            let mut pdf = vec![b' '; header_offset];
            pdf.extend_from_slice(body);
            let metadata = inspect_pdf_bytes(&pdf);
            assert!(
                metadata.is_valid_pdf,
                "header starting at offset {header_offset} must be valid"
            );
            assert_eq!(
                metadata.pdf_version.as_deref(),
                Some("1.7"),
                "header starting at offset {header_offset} must preserve full version bytes"
            );
            assert_eq!(metadata.estimated_page_count, 1);
        }

        let mut boundary_pdf = vec![b' '; 1023];
        boundary_pdf.extend_from_slice(body);
        let streamed_one_byte = inspect_pdf_stream(boundary_pdf.len(), |offset, destination| {
            destination[0] = *boundary_pdf.get(offset)?;
            Some(1)
        })
        .expect("1-byte chunk stream at offset 1023 must succeed");
        assert!(streamed_one_byte.is_valid_pdf);
        assert_eq!(streamed_one_byte.pdf_version.as_deref(), Some("1.7"));

        let mut decoy_then_boundary = b"%PDF-bad".to_vec();
        decoy_then_boundary.resize(1023, b' ');
        decoy_then_boundary.extend_from_slice(body);
        let decoy_metadata = inspect_pdf_bytes(&decoy_then_boundary);
        assert!(decoy_metadata.is_valid_pdf);
        assert_eq!(decoy_metadata.pdf_version.as_deref(), Some("1.7"));

        let mut truncated_boundary_header = vec![b' '; 1023];
        truncated_boundary_header.extend_from_slice(b"%PDF-1.");
        let truncated_metadata = inspect_pdf_bytes(&truncated_boundary_header);
        assert!(!truncated_metadata.is_valid_pdf);
        assert_eq!(truncated_metadata.pdf_version, None);

        let mut past_window_pdf = vec![b' '; 1024];
        past_window_pdf.extend_from_slice(body);
        let past_metadata = inspect_pdf_bytes(&past_window_pdf);
        assert!(
            !past_metadata.is_valid_pdf,
            "header starting at offset 1024 lies outside the first 1024 bytes"
        );
        assert_eq!(past_metadata.pdf_version, None);
    }
}
