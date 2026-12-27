// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structural PDF loader supporting classic `xref` tables, hybrid `/XRefStm`, PDF 1.5+ compressed
//! `/Type /XRef` streams, on-demand `/Type /ObjStm` unpacking, `/Pages` tree traversal with
//! inherited attributes, `/Info` extraction, and stream byte-span resolution.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use crate::inflate::{
    apply_pdf_predictor, inflate_zlib, PdfDecodeParms, MAX_INFLATED_STREAM_BYTES,
    MAX_TOTAL_INFLATED_BYTES,
};
use crate::pdf_reader::{CachedPdfReader, StreamReadError};
use crate::pdf_syntax::{
    decode_pdf_text_string, is_pdf_delimiter_or_whitespace, is_pdf_whitespace, PdfParser, PdfValue,
};

/// Maximum leading window searched for `%PDF-x.y` per the PDF specification.
pub(crate) const PDF_HEADER_SEARCH_WINDOW: usize = 1024;

/// Leading bytes inspected for `%PDF-x.y` and optional `/Linearized` header dictionary.
const HEADER_PROBE_BYTES: usize = 4096;

/// Maximum object dictionary bytes read when inspecting a top-level indirect object header.
const MAX_OBJECT_HEADER_READ_BYTES: usize = 128 * 1024;

/// Maximum `/Pages` tree depth permitted before aborting against cyclic or pathological trees.
const MAX_PAGES_TREE_DEPTH: usize = 32;

/// Maximum total pages collected from `/Pages` tree traversal.
const MAX_COLLECTED_PAGES: usize = 16_384;

/// Maximum `/Prev` cross-reference chain hops followed.
const MAX_XREF_CHAIN_DEPTH: usize = 16;

/// Maximum indirect objects indexed in the cross-reference table.
const MAX_XREF_OBJECTS: usize = 65_536;

/// Maximum trailing window scanned for `startxref` and `%%EOF`.
const TAIL_SEARCH_WINDOW: usize = 32 * 1024;

/// One resolved indirect object location from classic `xref` or `/Type /XRef`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum XrefEntry {
    /// Object compressed inside an `/ObjStm` stream (`stream_obj_num`, `index_in_stream`).
    Compressed { index: u32, obj_stm_num: u32 },
    /// Uncompressed top-level indirect object located at `offset`.
    InUse { offset: usize },
}

/// Resolved PDF indirect object payload (either a pure value or a dictionary + raw stream span).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum LoadedObject {
    /// Stream object with parsed dictionary and verified raw stream byte range in the source PDF.
    Stream {
        dict: PdfValue,
        stream_length: usize,
        stream_offset: usize,
    },
    /// Non-stream indirect object (either top-level or unpacked from an `/ObjStm`).
    Value(PdfValue),
}

/// Attributes inherited from ancestor `/Pages` nodes down to leaf `/Page` dictionaries.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct InheritedPageAttrs {
    pub(crate) crop_box: Option<PdfValue>,
    pub(crate) media_box: Option<PdfValue>,
    pub(crate) resources: Option<PdfValue>,
    pub(crate) rotate: Option<i64>,
}

/// Resolved leaf `/Page` entry from the document's `/Pages` tree.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ResolvedPageEntry {
    pub(crate) height_pt: Option<f64>,
    pub(crate) inherited: InheritedPageAttrs,
    pub(crate) obj_num: u32,
    pub(crate) rotation: u16,
    pub(crate) width_pt: Option<f64>,
}

/// High-level parsed structural index of a PDF file ready for inspection or transform planning.
pub(crate) struct PdfDocument<F>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    pub(crate) all_pages_node_ids: BTreeSet<u32>,
    pub(crate) catalog_dict: Option<PdfValue>,
    pub(crate) catalog_obj_num: Option<u32>,
    pub(crate) has_eof_marker: bool,
    pub(crate) has_trailer: bool,
    pub(crate) has_xref_stream: bool,
    pub(crate) info_dict: Option<PdfValue>,
    pub(crate) is_encrypted: bool,
    pub(crate) is_linearized: bool,
    pub(crate) linearized_page_count: Option<usize>,
    obj_stm_cache: BTreeMap<u32, UnpackedObjStm>,
    pub(crate) pages: Vec<ResolvedPageEntry>,
    pub(crate) pdf_version: Option<String>,
    pub(crate) reader: CachedPdfReader<F>,
    total_inflated_bytes: usize,
    pub(crate) xref: BTreeMap<u32, XrefEntry>,
}

/// Cached decompressed `/Type /ObjStm` stream and its parsed `(obj_num, rel_offset)` index.
struct UnpackedObjStm {
    bytes: Vec<u8>,
    entries: Vec<(u32, usize)>,
    first: usize,
}

/// Errors encountered while loading the structural PDF index.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PdfLoadError {
    Stream(StreamReadError),
}

impl From<StreamReadError> for PdfLoadError {
    fn from(value: StreamReadError) -> Self {
        Self::Stream(value)
    }
}

impl<F> PdfDocument<F>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    /// Loads header, tail, cross-reference tables/streams, `/Catalog`, `/Pages`, and `/Info`.
    pub(crate) fn load(total_size: usize, read_slice: F) -> Result<Self, PdfLoadError> {
        let mut doc = Self {
            all_pages_node_ids: BTreeSet::new(),
            catalog_dict: None,
            catalog_obj_num: None,
            has_eof_marker: false,
            has_trailer: false,
            has_xref_stream: false,
            info_dict: None,
            is_encrypted: false,
            is_linearized: false,
            linearized_page_count: None,
            obj_stm_cache: BTreeMap::new(),
            pages: Vec::new(),
            pdf_version: None,
            reader: CachedPdfReader::new(total_size, read_slice),
            total_inflated_bytes: 0,
            xref: BTreeMap::new(),
        };

        if total_size == 0 {
            return Ok(doc);
        }

        let header_bytes = doc.reader.read_range(0, HEADER_PROBE_BYTES)?;
        doc.pdf_version = parse_pdf_header_version(&header_bytes);
        if let Some((is_linearized, linearized_pages)) = probe_linearized_header(&header_bytes) {
            doc.is_linearized = is_linearized;
            doc.linearized_page_count = linearized_pages;
        }

        let tail_start = total_size.saturating_sub(TAIL_SEARCH_WINDOW);
        let tail_bytes = doc.reader.read_range(tail_start, TAIL_SEARCH_WINDOW)?;
        doc.has_eof_marker = find_subslice_last(&tail_bytes, b"%%EOF").is_some();

        let startxref_offset = find_last_startxref(&tail_bytes);
        if startxref_offset.is_some() || find_subslice_last(&tail_bytes, b"trailer").is_some() {
            doc.has_trailer = true;
        }

        let Some(first_xref_offset) = startxref_offset else {
            return Ok(doc);
        };

        let mut trailer_root: Option<u32> = None;
        let mut trailer_info: Option<u32> = None;
        doc.load_xref_chain(first_xref_offset, &mut trailer_root, &mut trailer_info)?;

        if let Some(root_obj_num) = trailer_root {
            doc.catalog_obj_num = Some(root_obj_num);
            if let Ok(Some(LoadedObject::Value(catalog))) = doc.load_object(root_obj_num) {
                if let Some(version_override) = catalog
                    .dict_get("Version")
                    .and_then(PdfValue::as_name)
                    .and_then(parse_version_str)
                {
                    if is_newer_pdf_version(doc.pdf_version.as_deref(), &version_override) {
                        doc.pdf_version = Some(version_override);
                    }
                }
                if let Some((pages_obj_num, _)) =
                    catalog.dict_get("Pages").and_then(PdfValue::as_ref)
                {
                    let mut visited = BTreeSet::new();
                    let _ = doc.collect_pages_tree(
                        pages_obj_num,
                        &InheritedPageAttrs::default(),
                        0,
                        &mut visited,
                    );
                }
                doc.catalog_dict = Some(catalog);
            }
        }

        if let Some(info_obj_num) = trailer_info {
            if let Ok(Some(LoadedObject::Value(info_value))) = doc.load_object(info_obj_num) {
                if info_value.as_dict().is_some() {
                    doc.info_dict = Some(info_value);
                }
            }
        }

        Ok(doc)
    }

    /// Loads indirect object `obj_num` (either top-level or unpacked from an `/ObjStm`).
    pub(crate) fn load_object(
        &mut self,
        obj_num: u32,
    ) -> Result<Option<LoadedObject>, PdfLoadError> {
        let Some(&entry) = self.xref.get(&obj_num) else {
            return Ok(None);
        };
        match entry {
            XrefEntry::InUse { offset } => self.load_top_level_object(offset, Some(obj_num)),
            XrefEntry::Compressed { index, obj_stm_num } => {
                self.load_compressed_object(obj_stm_num, obj_num, index)
            }
        }
    }

    /// Resolves `value` through one indirect reference hop if it is a [`PdfValue::Ref`].
    pub(crate) fn resolve_value(
        &mut self,
        value: &PdfValue,
    ) -> Result<Option<PdfValue>, PdfLoadError> {
        if let Some((obj_num, _)) = value.as_ref() {
            return match self.load_object(obj_num)? {
                Some(LoadedObject::Value(resolved)) => Ok(Some(resolved)),
                Some(LoadedObject::Stream { dict, .. }) => Ok(Some(dict)),
                None => Ok(None),
            };
        }
        Ok(Some(value.clone()))
    }

    /// Reads and decodes a metadata stream (`/XRef` or `/ObjStm`) enforcing inflate caps.
    fn decode_metadata_stream(
        &mut self,
        dict: &PdfValue,
        stream_offset: usize,
        stream_length: usize,
    ) -> Result<Option<Vec<u8>>, PdfLoadError> {
        if stream_length > MAX_INFLATED_STREAM_BYTES {
            return Ok(None);
        }
        let raw_bytes = self.reader.read_range(stream_offset, stream_length)?;
        if raw_bytes.len() != stream_length {
            return Ok(None);
        }

        let filter_name = resolve_single_filter_name(dict);
        let decoded = match filter_name {
            FilterSpec::None => raw_bytes,
            FilterSpec::FlateDecode => {
                let remaining_budget =
                    MAX_TOTAL_INFLATED_BYTES.saturating_sub(self.total_inflated_bytes);
                let cap = remaining_budget.min(MAX_INFLATED_STREAM_BYTES);
                let Ok(inflated) = inflate_zlib(&raw_bytes, cap) else {
                    return Ok(None);
                };
                self.total_inflated_bytes =
                    self.total_inflated_bytes.saturating_add(inflated.len());
                let parms = extract_decode_parms(dict);
                let Ok(unfiltered) = apply_pdf_predictor(inflated, parms, cap) else {
                    return Ok(None);
                };
                unfiltered
            }
            FilterSpec::Unsupported => return Ok(None),
        };
        Ok(Some(decoded))
    }

    /// Recursively collects leaf `/Page` entries from the `/Pages` tree with cycle detection.
    fn collect_pages_tree(
        &mut self,
        node_obj_num: u32,
        inherited: &InheritedPageAttrs,
        depth: usize,
        visited: &mut BTreeSet<u32>,
    ) -> Result<(), PdfLoadError> {
        if depth >= MAX_PAGES_TREE_DEPTH
            || self.pages.len() >= MAX_COLLECTED_PAGES
            || !visited.insert(node_obj_num)
        {
            return Ok(());
        }
        let Some(LoadedObject::Value(node_dict)) = self.load_object(node_obj_num)? else {
            return Ok(());
        };
        let node_type = node_dict.dict_get("Type").and_then(PdfValue::as_name);

        let next_inherited = InheritedPageAttrs {
            crop_box: node_dict
                .dict_get("CropBox")
                .cloned()
                .or_else(|| inherited.crop_box.clone()),
            media_box: node_dict
                .dict_get("MediaBox")
                .cloned()
                .or_else(|| inherited.media_box.clone()),
            resources: node_dict
                .dict_get("Resources")
                .cloned()
                .or_else(|| inherited.resources.clone()),
            rotate: node_dict
                .dict_get("Rotate")
                .and_then(PdfValue::as_i64)
                .or(inherited.rotate),
        };

        if node_type == Some("Pages") || node_dict.dict_get("Kids").is_some() {
            self.all_pages_node_ids.insert(node_obj_num);
            let kids_value = match node_dict.dict_get("Kids") {
                Some(raw_kids) => self.resolve_value(raw_kids)?,
                None => None,
            };
            if let Some(kids_array) = kids_value.as_ref().and_then(PdfValue::as_array) {
                for kid in kids_array {
                    if let Some((kid_obj_num, _)) = kid.as_ref() {
                        self.collect_pages_tree(kid_obj_num, &next_inherited, depth + 1, visited)?;
                    }
                }
            }
            return Ok(());
        }

        if node_type == Some("Page") {
            let effective_media_box = match next_inherited.media_box.as_ref() {
                Some(raw_box) => self.resolve_value(raw_box)?,
                None => None,
            };
            let (width_pt, height_pt) =
                extract_box_dimensions(effective_media_box.as_ref()).unwrap_or((None, None));
            let rotation = normalize_rotation(next_inherited.rotate.unwrap_or(0));
            self.pages.push(ResolvedPageEntry {
                height_pt,
                inherited: next_inherited,
                obj_num: node_obj_num,
                rotation,
                width_pt,
            });
        }
        Ok(())
    }

    /// Loads an object stored inside a compressed `/Type /ObjStm` stream.
    fn load_compressed_object(
        &mut self,
        obj_stm_num: u32,
        target_obj_num: u32,
        hint_index: u32,
    ) -> Result<Option<LoadedObject>, PdfLoadError> {
        if !self.obj_stm_cache.contains_key(&obj_stm_num) {
            let Some(&XrefEntry::InUse { offset }) = self.xref.get(&obj_stm_num) else {
                return Ok(None);
            };
            let Some(LoadedObject::Stream {
                dict,
                stream_length,
                stream_offset,
            }) = self.load_top_level_object(offset, Some(obj_stm_num))?
            else {
                return Ok(None);
            };
            let Some(count) = dict
                .dict_get("N")
                .and_then(PdfValue::as_i64)
                .and_then(|value| usize::try_from(value).ok())
            else {
                return Ok(None);
            };
            let Some(first) = dict
                .dict_get("First")
                .and_then(PdfValue::as_i64)
                .and_then(|value| usize::try_from(value).ok())
            else {
                return Ok(None);
            };
            let Some(decoded_bytes) =
                self.decode_metadata_stream(&dict, stream_offset, stream_length)?
            else {
                return Ok(None);
            };
            if first > decoded_bytes.len() || count > MAX_XREF_OBJECTS {
                return Ok(None);
            }
            let mut header_parser = PdfParser::new(&decoded_bytes[..first], 0);
            let mut entries = Vec::with_capacity(count.min(1024));
            for _ in 0..count {
                let Some(entry_obj_num) = header_parser
                    .parse_non_negative_int()
                    .and_then(|value| u32::try_from(value).ok())
                else {
                    break;
                };
                let Some(rel_offset) = header_parser
                    .parse_non_negative_int()
                    .and_then(|value| usize::try_from(value).ok())
                else {
                    break;
                };
                entries.push((entry_obj_num, rel_offset));
            }
            self.obj_stm_cache.insert(
                obj_stm_num,
                UnpackedObjStm {
                    bytes: decoded_bytes,
                    entries,
                    first,
                },
            );
        }

        let Some(unpacked) = self.obj_stm_cache.get(&obj_stm_num) else {
            return Ok(None);
        };
        let entry_offset = usize::try_from(hint_index)
            .ok()
            .and_then(|idx| unpacked.entries.get(idx))
            .filter(|(obj_id, _)| *obj_id == target_obj_num)
            .map(|(_, rel_offset)| *rel_offset)
            .or_else(|| {
                unpacked
                    .entries
                    .iter()
                    .find(|(obj_id, _)| *obj_id == target_obj_num)
                    .map(|(_, rel_offset)| *rel_offset)
            });
        let Some(rel_offset) = entry_offset else {
            return Ok(None);
        };
        let start = unpacked.first.saturating_add(rel_offset);
        if start >= unpacked.bytes.len() {
            return Ok(None);
        }
        let mut parser = PdfParser::new(&unpacked.bytes, start);
        Ok(parser.parse_value().map(LoadedObject::Value))
    }

    /// Loads one top-level indirect object at `offset`, resolving stream span when present.
    fn load_top_level_object(
        &mut self,
        offset: usize,
        expected_obj_num: Option<u32>,
    ) -> Result<Option<LoadedObject>, PdfLoadError> {
        if offset >= self.reader.total_size() {
            return Ok(None);
        }
        let window = self
            .reader
            .read_range(offset, MAX_OBJECT_HEADER_READ_BYTES)?;
        let mut parser = PdfParser::new(&window, 0);
        let Some((parsed_obj_num, _)) = parser.parse_indirect_object_header() else {
            return Ok(None);
        };
        if expected_obj_num.is_some_and(|expected| parsed_obj_num != expected) {
            return Ok(None);
        }
        let Some(value) = parser.parse_value() else {
            return Ok(None);
        };
        parser.skip_ws_and_comments();
        let post_value = parser.offset();
        if window.get(post_value..post_value + 6) == Some(b"stream")
            && window
                .get(post_value + 6)
                .is_some_and(|&next| matches!(next, b'\r' | b'\n'))
        {
            let mut stream_rel = post_value + 6;
            if window.get(stream_rel) == Some(&b'\r') {
                stream_rel += 1;
                if window.get(stream_rel) == Some(&b'\n') {
                    stream_rel += 1;
                }
            } else if window.get(stream_rel) == Some(&b'\n') {
                stream_rel += 1;
            }
            let stream_offset = offset.saturating_add(stream_rel);
            let Some(stream_length) = self.resolve_stream_length(&value, stream_offset)? else {
                return Ok(None);
            };
            return Ok(Some(LoadedObject::Stream {
                dict: value,
                stream_length,
                stream_offset,
            }));
        }
        Ok(Some(LoadedObject::Value(value)))
    }

    /// Walks classic `xref` tables and `/Type /XRef` streams across `/Prev` and `/XRefStm`.
    fn load_xref_chain(
        &mut self,
        initial_offset: usize,
        trailer_root: &mut Option<u32>,
        trailer_info: &mut Option<u32>,
    ) -> Result<(), PdfLoadError> {
        let mut queue = vec![initial_offset];
        let mut visited = BTreeSet::new();

        while let Some(xref_offset) = queue.pop() {
            if visited.len() >= MAX_XREF_CHAIN_DEPTH
                || !visited.insert(xref_offset)
                || xref_offset >= self.reader.total_size()
            {
                continue;
            }
            let probe = self.reader.read_range(xref_offset, 16)?;
            let trimmed_start = probe
                .iter()
                .position(|&byte| !is_pdf_whitespace(byte))
                .unwrap_or(0);
            if probe.get(trimmed_start..trimmed_start + 4) == Some(b"xref") {
                let (prev, xref_stm) = self.parse_classic_xref_section(
                    xref_offset + trimmed_start,
                    trailer_root,
                    trailer_info,
                )?;
                if let Some(prev_offset) = prev {
                    queue.push(prev_offset);
                }
                if let Some(stm_offset) = xref_stm {
                    queue.push(stm_offset);
                }
            } else {
                let prev =
                    self.parse_xref_stream_section(xref_offset, trailer_root, trailer_info)?;
                if let Some(prev_offset) = prev {
                    queue.push(prev_offset);
                }
            }
        }
        Ok(())
    }

    /// Parses one classic ASCII `xref` table and its accompanying `trailer << ... >>`.
    fn parse_classic_xref_section(
        &mut self,
        xref_offset: usize,
        trailer_root: &mut Option<u32>,
        trailer_info: &mut Option<u32>,
    ) -> Result<(Option<usize>, Option<usize>), PdfLoadError> {
        let max_len = self
            .reader
            .total_size()
            .saturating_sub(xref_offset)
            .min(1024 * 1024);
        let bytes = self.reader.read_range(xref_offset, max_len)?;
        let mut parser = PdfParser::new(&bytes, 0);
        if !parser.consume_keyword(b"xref") {
            return Ok((None, None));
        }

        loop {
            parser.skip_ws_and_comments();
            if parser.consume_keyword(b"trailer") {
                break;
            }
            let Some(start_obj) = parser
                .parse_non_negative_int()
                .and_then(|value| u32::try_from(value).ok())
            else {
                break;
            };
            let Some(count) = parser
                .parse_non_negative_int()
                .and_then(|value| u32::try_from(value).ok())
            else {
                break;
            };
            if count as usize > MAX_XREF_OBJECTS {
                break;
            }
            for offset_index in 0..count {
                let Some(entry_offset) = parser
                    .parse_non_negative_int()
                    .and_then(|value| usize::try_from(value).ok())
                else {
                    return Ok((None, None));
                };
                let Some(_generation) = parser.parse_non_negative_int() else {
                    return Ok((None, None));
                };
                parser.skip_ws_and_comments();
                let flag = bytes.get(parser.offset()).copied();
                if matches!(flag, Some(b'n' | b'f')) {
                    let next_offset = parser.offset() + 1;
                    parser = PdfParser::new(&bytes, next_offset);
                    if flag == Some(b'n') && self.xref.len() < MAX_XREF_OBJECTS {
                        let obj_num = start_obj.saturating_add(offset_index);
                        self.xref.entry(obj_num).or_insert(XrefEntry::InUse {
                            offset: entry_offset,
                        });
                    }
                } else {
                    return Ok((None, None));
                }
            }
        }

        let Some(trailer_dict) = parser.parse_value() else {
            return Ok((None, None));
        };
        Ok(self.apply_trailer_fields(&trailer_dict, trailer_root, trailer_info))
    }

    /// Parses one PDF 1.5+ `/Type /XRef` cross-reference stream object.
    fn parse_xref_stream_section(
        &mut self,
        xref_offset: usize,
        trailer_root: &mut Option<u32>,
        trailer_info: &mut Option<u32>,
    ) -> Result<Option<usize>, PdfLoadError> {
        let Some(LoadedObject::Stream {
            dict,
            stream_length,
            stream_offset,
        }) = self.load_top_level_object(xref_offset, None)?
        else {
            return Ok(None);
        };
        if dict.dict_get("Type").and_then(PdfValue::as_name) != Some("XRef") {
            return Ok(None);
        }
        self.has_xref_stream = true;
        self.has_trailer = true;
        let (prev, _) = self.apply_trailer_fields(&dict, trailer_root, trailer_info);

        let Some(w_array) = dict.dict_get("W").and_then(PdfValue::as_array) else {
            return Ok(prev);
        };
        if w_array.len() != 3 {
            return Ok(prev);
        }
        let w0 = w_array[0]
            .as_i64()
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(0);
        let w1 = w_array[1]
            .as_i64()
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(0);
        let w2 = w_array[2]
            .as_i64()
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(0);
        if w0 > 8 || w1 > 8 || w2 > 8 {
            return Ok(prev);
        }
        let entry_width = w0 + w1 + w2;
        if entry_width == 0 {
            return Ok(prev);
        }

        let Some(size) = dict
            .dict_get("Size")
            .and_then(PdfValue::as_i64)
            .and_then(|value| u32::try_from(value).ok())
        else {
            return Ok(prev);
        };

        let ranges = parse_xref_index_ranges(&dict, size);
        let Some(decoded) = self.decode_metadata_stream(&dict, stream_offset, stream_length)?
        else {
            return Ok(prev);
        };

        let mut cursor: usize = 0;
        for (start_obj, count) in ranges {
            for idx in 0..count {
                if cursor + entry_width > decoded.len() || self.xref.len() >= MAX_XREF_OBJECTS {
                    return Ok(prev);
                }
                let entry_type = if w0 == 0 {
                    1
                } else {
                    read_big_endian_u64(&decoded[cursor..cursor + w0])
                };
                let field1 = read_big_endian_u64(&decoded[cursor + w0..cursor + w0 + w1]);
                let field2 = read_big_endian_u64(&decoded[cursor + w0 + w1..cursor + entry_width]);
                cursor += entry_width;

                let obj_num = start_obj.saturating_add(idx);
                match entry_type {
                    1 => {
                        if let Ok(offset) = usize::try_from(field1) {
                            self.xref
                                .entry(obj_num)
                                .or_insert(XrefEntry::InUse { offset });
                        }
                    }
                    2 => {
                        if let (Ok(obj_stm_num), Ok(index)) =
                            (u32::try_from(field1), u32::try_from(field2))
                        {
                            self.xref
                                .entry(obj_num)
                                .or_insert(XrefEntry::Compressed { index, obj_stm_num });
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(prev)
    }

    /// Extracts `/Root`, `/Info`, `/Encrypt`, `/Prev`, and `/XRefStm` from a trailer dictionary.
    fn apply_trailer_fields(
        &mut self,
        dict: &PdfValue,
        trailer_root: &mut Option<u32>,
        trailer_info: &mut Option<u32>,
    ) -> (Option<usize>, Option<usize>) {
        if trailer_root.is_none() {
            *trailer_root = dict
                .dict_get("Root")
                .and_then(PdfValue::as_ref)
                .map(|(obj, _)| obj);
        }
        if trailer_info.is_none() {
            *trailer_info = dict
                .dict_get("Info")
                .and_then(PdfValue::as_ref)
                .map(|(obj, _)| obj);
        }
        if dict.dict_get("Encrypt").is_some() {
            self.is_encrypted = true;
        }
        let prev = dict
            .dict_get("Prev")
            .and_then(PdfValue::as_i64)
            .and_then(|value| usize::try_from(value).ok());
        let xref_stm = dict
            .dict_get("XRefStm")
            .and_then(PdfValue::as_i64)
            .and_then(|value| usize::try_from(value).ok());
        (prev, xref_stm)
    }

    /// Resolves a stream's exact byte length from direct or indirect `/Length` and verifies `endstream`.
    fn resolve_stream_length(
        &mut self,
        dict: &PdfValue,
        stream_offset: usize,
    ) -> Result<Option<usize>, PdfLoadError> {
        let length_value = match dict.dict_get("Length") {
            Some(PdfValue::Int(direct)) => Some(*direct),
            Some(PdfValue::Ref(len_obj, _)) => match self.load_object(*len_obj)? {
                Some(LoadedObject::Value(PdfValue::Int(indirect))) => Some(indirect),
                _ => None,
            },
            _ => None,
        };
        let Some(raw_len) = length_value.and_then(|value| usize::try_from(value).ok()) else {
            return Ok(None);
        };
        let Some(stream_end) = stream_offset.checked_add(raw_len) else {
            return Ok(None);
        };
        if stream_end > self.reader.total_size() {
            return Ok(None);
        }
        // Verify `endstream` appears right after the declared payload bytes.
        let marker_probe = self.reader.read_range(stream_end, 32)?;
        let marker_pos = marker_probe
            .iter()
            .position(|&byte| !is_pdf_whitespace(byte))
            .unwrap_or(marker_probe.len());
        if marker_probe.get(marker_pos..marker_pos + 9) != Some(b"endstream") {
            return Ok(None);
        }
        Ok(Some(raw_len))
    }
}

/// Supported filter classification for PDF metadata streams.
enum FilterSpec {
    FlateDecode,
    None,
    Unsupported,
}

/// Extracts a decoded UTF-8 string field from an `/Info` dictionary.
#[must_use]
pub(crate) fn extract_info_string(info_dict: &PdfValue, key: &str) -> Option<String> {
    let raw = info_dict.dict_get(key)?.as_bytes()?;
    decode_pdf_text_string(raw)
}

/// Locates and validates a `%PDF-x.y` header starting within the first `1024` bytes.
#[must_use]
pub(crate) fn parse_pdf_header_version(bytes: &[u8]) -> Option<String> {
    const MARKER: &[u8] = b"%PDF-";
    let search_end = bytes.len().min(PDF_HEADER_SEARCH_WINDOW + MARKER.len() - 1);
    let mut offset: usize = 0;
    while offset < PDF_HEADER_SEARCH_WINDOW && offset + MARKER.len() <= search_end {
        let remaining = bytes.get(offset..search_end)?;
        let relative = find_subslice(remaining, MARKER)?;
        let marker_index = offset + relative;
        if marker_index >= PDF_HEADER_SEARCH_WINDOW {
            return None;
        }
        let version_slice = bytes.get(marker_index + MARKER.len()..marker_index + MARKER.len() + 3);
        if let Some(version) = version_slice
            .and_then(|slice| std::str::from_utf8(slice).ok())
            .and_then(parse_version_str)
        {
            return Some(version);
        }
        offset = marker_index + 1;
    }
    None
}

/// Extracts `(width_pt, height_pt)` from a 4-number PDF rectangle array `[llx lly urx ury]`.
fn extract_box_dimensions(box_value: Option<&PdfValue>) -> Option<(Option<f64>, Option<f64>)> {
    let items = box_value?.as_array()?;
    if items.len() != 4 {
        return None;
    }
    let llx = items[0].as_f64()?;
    let lly = items[1].as_f64()?;
    let urx = items[2].as_f64()?;
    let ury = items[3].as_f64()?;
    let width = (urx - llx).abs();
    let height = (ury - lly).abs();
    if width > 0.0 && height > 0.0 {
        Some((Some(width), Some(height)))
    } else {
        None
    }
}

/// Parses `/DecodeParms` predictor parameters from a stream dictionary.
fn extract_decode_parms(dict: &PdfValue) -> PdfDecodeParms {
    let parms_dict = match dict.dict_get("DecodeParms") {
        Some(PdfValue::Dict(_)) => dict.dict_get("DecodeParms"),
        Some(PdfValue::Array(items)) => items.first(),
        _ => None,
    };
    let Some(parms) = parms_dict else {
        return PdfDecodeParms::default();
    };
    PdfDecodeParms {
        bits_per_component: parms
            .dict_get("BitsPerComponent")
            .and_then(PdfValue::as_i64)
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(8),
        colors: parms
            .dict_get("Colors")
            .and_then(PdfValue::as_i64)
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(1),
        columns: parms
            .dict_get("Columns")
            .and_then(PdfValue::as_i64)
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(1),
        predictor: parms
            .dict_get("Predictor")
            .and_then(PdfValue::as_i64)
            .and_then(|value| u32::try_from(value).ok())
            .unwrap_or(1),
    }
}

/// Finds the last `startxref <offset>` byte offset inside `tail_bytes`.
fn find_last_startxref(tail_bytes: &[u8]) -> Option<usize> {
    let index = find_subslice_last(tail_bytes, b"startxref")?;
    let mut parser = PdfParser::new(tail_bytes, index + b"startxref".len());
    let offset = parser.parse_non_negative_int()?;
    usize::try_from(offset).ok()
}

/// Finds the first index of `needle` inside `haystack`.
#[must_use]
pub(crate) fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Finds the last index of `needle` inside `haystack`.
#[must_use]
pub(crate) fn find_subslice_last(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .rposition(|window| window == needle)
}

/// Returns true when `candidate` (`"major.minor"`) is strictly newer than `current`.
fn is_newer_pdf_version(current: Option<&str>, candidate: &str) -> bool {
    let Some(existing) = current else {
        return true;
    };
    candidate > existing
}

/// Normalizes any signed PDF rotation angle into `{0, 90, 180, 270}`.
#[must_use]
pub(crate) fn normalize_rotation(raw: i64) -> u16 {
    let normalized = raw.rem_euclid(360);
    match normalized {
        90 => 90,
        180 => 180,
        270 => 270,
        _ => 0,
    }
}

/// Parses an ASCII `major.minor` PDF version triplet (for example `"1.7"` or `"2.0"`).
fn parse_version_str(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    if bytes.len() == 3
        && bytes[0].is_ascii_digit()
        && bytes[1] == b'.'
        && bytes[2].is_ascii_digit()
    {
        Some(text.to_owned())
    } else {
        None
    }
}

/// Decodes `/Index` pairs for an `/XRef` stream (defaulting to `[(0, Size)]`).
fn parse_xref_index_ranges(dict: &PdfValue, size: u32) -> Vec<(u32, u32)> {
    let Some(index_array) = dict.dict_get("Index").and_then(PdfValue::as_array) else {
        return vec![(0, size)];
    };
    if index_array.len() < 2 || !index_array.len().is_multiple_of(2) {
        return vec![(0, size)];
    }
    let mut ranges = Vec::with_capacity(index_array.len() / 2);
    for pair in index_array.as_chunks::<2>().0 {
        if let (Some(start), Some(count)) = (
            pair[0].as_i64().and_then(|value| u32::try_from(value).ok()),
            pair[1].as_i64().and_then(|value| u32::try_from(value).ok()),
        ) {
            ranges.push((start, count));
        }
    }
    if ranges.is_empty() {
        vec![(0, size)]
    } else {
        ranges
    }
}

/// Probes the first `4 KiB` for a PDF `/Linearized` dictionary and optional exact page count `/N`.
fn probe_linearized_header(header_bytes: &[u8]) -> Option<(bool, Option<usize>)> {
    let marker = find_subslice(header_bytes, b"/Linearized")?;
    let dict_start = find_subslice_last(&header_bytes[..marker], b"<<")?;
    let mut parser = PdfParser::new(header_bytes, dict_start);
    let dict = parser.parse_value()?;
    dict.dict_get("Linearized")?;
    let page_count = dict
        .dict_get("N")
        .and_then(PdfValue::as_i64)
        .and_then(|value| usize::try_from(value).ok());
    Some((true, page_count))
}

/// Reads an unsigned big-endian integer of `0..=8` bytes.
fn read_big_endian_u64(bytes: &[u8]) -> u64 {
    let mut value: u64 = 0;
    for &byte in bytes {
        value = (value << 8) | u64::from(byte);
    }
    value
}

/// Classifies the `/Filter` entry of a metadata stream dictionary.
fn resolve_single_filter_name(dict: &PdfValue) -> FilterSpec {
    match dict.dict_get("Filter") {
        None => FilterSpec::None,
        Some(PdfValue::Name(name)) if name == "FlateDecode" || name == "Fl" => {
            FilterSpec::FlateDecode
        }
        Some(PdfValue::Array(items)) if items.is_empty() => FilterSpec::None,
        Some(PdfValue::Array(items)) if items.len() == 1 => match items[0].as_name() {
            Some("FlateDecode" | "Fl") => FilterSpec::FlateDecode,
            _ => FilterSpec::Unsupported,
        },
        _ => FilterSpec::Unsupported,
    }
}

/// Returns true when a raw byte slice starts with a PDF delimiter or whitespace after a keyword.
#[must_use]
pub(crate) const fn is_token_boundary(byte: u8) -> bool {
    is_pdf_delimiter_or_whitespace(byte)
}
