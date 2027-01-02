// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structural PDF loader supporting classic `xref` tables, hybrid `/XRefStm`, PDF 1.5+ compressed
//! `/Type /XRef` streams, on-demand `/Type /ObjStm` unpacking, `/Pages` tree traversal with
//! inherited attributes, `/Info` extraction, and stream byte-span resolution.

#![forbid(unsafe_code)]

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use crate::inflate::{
    apply_pdf_predictor, inflate_zlib, PdfDecodeParms, MAX_INFLATED_STREAM_BYTES,
};
use crate::pdf_reader::{CachedPdfReader, StreamReadError};
use crate::pdf_syntax::{
    decode_pdf_text_string, is_pdf_delimiter_or_whitespace, is_pdf_whitespace, PdfParser, PdfValue,
};

/// Maximum leading window searched for `%PDF-x.y` per the PDF specification.
pub(crate) const PDF_HEADER_SEARCH_WINDOW: usize = 1024;

/// Leading bytes inspected for `%PDF-x.y` and optional `/Linearized` header dictionary.
const HEADER_PROBE_BYTES: usize = 4096;

/// Initial window read when inspecting a top-level indirect object header (`4 KiB`).
const INITIAL_OBJECT_HEADER_READ_BYTES: usize = 4 * 1024;

/// Maximum total retained bytes cached across unpacked `/Type /ObjStm` streams (`2 MiB`).
const MAX_CACHED_OBJ_STM_BYTES: usize = 2 * 1024 * 1024;

/// Maximum distinct unpacked `/Type /ObjStm` streams retained simultaneously in `obj_stm_cache`.
const MAX_CACHED_OBJ_STMS: usize = 8;

/// Maximum total pages collected from `/Pages` tree traversal.
const MAX_COLLECTED_PAGES: usize = 16_384;

/// Maximum chained indirect reference hops followed when resolving dictionary entries.
const MAX_INDIRECT_VALUE_HOPS: usize = 4;

/// Maximum object dictionary bytes read when inspecting a top-level indirect object header.
const MAX_OBJECT_HEADER_READ_BYTES: usize = 128 * 1024;

/// Maximum `/Pages` tree depth permitted before aborting against cyclic or pathological trees.
const MAX_PAGES_TREE_DEPTH: usize = 32;

/// Maximum indirect entries materialized inside a document `/Info` dictionary.
const MAX_RESOLVED_INFO_ENTRIES: usize = 64;

/// Maximum cumulative metadata stream bytes (uncompressed and inflated `/XRef` and `/ObjStm`
/// payloads combined) decoded across one WASM invocation (`4 MiB`).
const MAX_TOTAL_METADATA_BYTES: usize = 4 * 1024 * 1024;

/// Maximum `/Prev` cross-reference chain hops followed.
const MAX_XREF_CHAIN_DEPTH: usize = 16;

/// Maximum indirect objects indexed in the cross-reference table.
const MAX_XREF_OBJECTS: usize = 65_536;

/// Platform-independent accounted byte cost per parsed `/ObjStm` `(obj_num, rel_offset)` index entry.
const OBJ_STM_ENTRY_ACCOUNTED_BYTES: usize = 8;

/// Maximum trailing window scanned for `startxref` and `%%EOF`.
const TAIL_SEARCH_WINDOW: usize = 32 * 1024;

/// Parsed classic ASCII `xref` section outcome: `(prev_offset, xref_stm_offset, free_ids)`.
type ClassicXrefOutcome = (Option<usize>, Option<usize>, BTreeSet<u32>);

/// One resolved indirect object location from classic `xref` or `/Type /XRef`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum XrefEntry {
    /// Object compressed inside an `/ObjStm` stream (`stream_obj_num`, `index_in_stream`).
    Compressed { index: u32, obj_stm_num: u32 },
    /// Freed or deleted object recorded by classic `f` or xref-stream type `0` (blocks `/Prev` resurrection).
    Free,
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

/// Controls which inherited `/Pages` attributes are materialized during `/Pages` tree traversal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PdfLoadMode {
    /// Inspection mode: retains only geometry (`MediaBox`) and `Rotate`; skips `CropBox`/`Resources` clones.
    Inspect,
    /// Transform mode: retains shared `Rc<InheritedPageAttrs>` for ancestor `/Pages` attributes.
    Transform,
}

/// Resolved leaf `/Page` entry from the document's `/Pages` tree.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ResolvedPageEntry {
    pub(crate) height_pt: Option<f64>,
    pub(crate) inherited: Option<Rc<InheritedPageAttrs>>,
    pub(crate) obj_num: u32,
    pub(crate) rotation: u16,
    pub(crate) width_pt: Option<f64>,
}

/// High-level parsed structural index of a PDF file ready for inspection or transform planning.
pub(crate) struct PdfDocument<F>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    active_loads: BTreeSet<u32>,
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
    loading_obj_stms: BTreeSet<u32>,
    obj_stm_access_tick: u64,
    obj_stm_cache: BTreeMap<u32, UnpackedObjStm>,
    obj_stm_retained_bytes: usize,
    pub(crate) pages: Vec<ResolvedPageEntry>,
    pub(crate) pdf_version: Option<String>,
    pub(crate) reader: CachedPdfReader<F>,
    total_metadata_bytes: usize,
    pub(crate) xref: BTreeMap<u32, XrefEntry>,
}

/// Result of parsing a top-level indirect object header within a bounded read window.
enum TopLevelHeaderParse {
    /// Definite header failure or object-number mismatch (no larger window will succeed).
    Invalid,
    /// Window ended before `endobj` or `stream\r\n`/`stream\n` could be confirmed.
    NeedLargerWindow,
    /// Complete stream object header and stream payload offset relative to the object start.
    Stream {
        dict: PdfValue,
        obj_num: u32,
        stream_rel: usize,
    },
    /// Complete non-stream indirect object value.
    Value(PdfValue),
}

/// Cached decompressed `/Type /ObjStm` stream and its parsed `(obj_num, rel_offset)` index.
struct UnpackedObjStm {
    bytes: Vec<u8>,
    entries: Vec<(u32, usize)>,
    first: usize,
    last_used: u64,
}

impl UnpackedObjStm {
    /// Returns the deterministic accounted memory footprint of this cached `/ObjStm` entry.
    fn retained_bytes(&self) -> usize {
        self.bytes.len().saturating_add(
            self.entries
                .len()
                .saturating_mul(OBJ_STM_ENTRY_ACCOUNTED_BYTES),
        )
    }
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
    /// Loads header, tail, cross-reference tables/streams, `/Catalog`, `/Pages`, and `/Info`
    /// retaining shared inherited `/Pages` attributes for transform planning.
    pub(crate) fn load(total_size: usize, read_slice: F) -> Result<Self, PdfLoadError> {
        Self::load_with_mode(total_size, read_slice, PdfLoadMode::Transform)
    }

    /// Loads header, tail, cross-reference tables/streams, `/Catalog`, `/Pages`, and `/Info`
    /// for metadata inspection without cloning `/CropBox` or `/Resources` dictionaries.
    pub(crate) fn load_for_inspect(total_size: usize, read_slice: F) -> Result<Self, PdfLoadError> {
        Self::load_with_mode(total_size, read_slice, PdfLoadMode::Inspect)
    }

    /// Shared structural loader parameterized by [`PdfLoadMode`].
    fn load_with_mode(
        total_size: usize,
        read_slice: F,
        mode: PdfLoadMode,
    ) -> Result<Self, PdfLoadError> {
        let mut doc = Self {
            active_loads: BTreeSet::new(),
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
            loading_obj_stms: BTreeSet::new(),
            obj_stm_access_tick: 0,
            obj_stm_cache: BTreeMap::new(),
            obj_stm_retained_bytes: 0,
            pages: Vec::new(),
            pdf_version: None,
            reader: CachedPdfReader::new(total_size, read_slice),
            total_metadata_bytes: 0,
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
                    let _ = doc.collect_pages_tree(pages_obj_num, None, 0, mode, &mut visited);
                }
                doc.catalog_dict = Some(catalog);
            }
        }

        if let Some(info_obj_num) = trailer_info {
            if let Some(info_value) = doc.resolve_indirect_value(&PdfValue::Ref(info_obj_num, 0))? {
                if let Some(resolved_info) = doc.resolve_info_dict_entries(&info_value)? {
                    doc.info_dict = Some(resolved_info);
                }
            }
        }

        Ok(doc)
    }

    /// Loads indirect object `obj_num` (either top-level or unpacked from an `/ObjStm`),
    /// guarding against cyclic indirect `/Length` and self-referential `/ObjStm` graphs.
    pub(crate) fn load_object(
        &mut self,
        obj_num: u32,
    ) -> Result<Option<LoadedObject>, PdfLoadError> {
        let Some(&entry) = self.xref.get(&obj_num) else {
            return Ok(None);
        };
        if !self.active_loads.insert(obj_num) {
            return Ok(None);
        }
        let result = match entry {
            XrefEntry::Free => Ok(None),
            XrefEntry::InUse { offset } => self.load_top_level_object(offset, Some(obj_num)),
            XrefEntry::Compressed { index, obj_stm_num } => {
                self.load_compressed_object(obj_stm_num, obj_num, index)
            }
        };
        self.active_loads.remove(&obj_num);
        result
    }

    /// Resolves `value` through up to [`MAX_INDIRECT_VALUE_HOPS`] indirect references, returning
    /// `Ok(None)` cleanly on missing targets, cycles, or excessive indirection depth.
    pub(crate) fn resolve_indirect_value(
        &mut self,
        value: &PdfValue,
    ) -> Result<Option<PdfValue>, PdfLoadError> {
        let mut current = value.clone();
        let mut visited = BTreeSet::new();
        for _ in 0..MAX_INDIRECT_VALUE_HOPS {
            let Some((obj_num, _)) = current.as_ref() else {
                return Ok(Some(current));
            };
            if !visited.insert(obj_num) {
                return Ok(None);
            }
            let Some(loaded) = self.load_object(obj_num)? else {
                return Ok(None);
            };
            current = match loaded {
                LoadedObject::Value(resolved) => resolved,
                LoadedObject::Stream { dict, .. } => dict,
            };
        }
        if current.as_ref().is_some() {
            return Ok(None);
        }
        Ok(Some(current))
    }

    /// Reads and decodes a metadata stream (`/XRef` or `/ObjStm`) charging both uncompressed and
    /// inflated payloads against [`MAX_TOTAL_METADATA_BYTES`].
    fn decode_metadata_stream(
        &mut self,
        dict: &PdfValue,
        stream_offset: usize,
        stream_length: usize,
    ) -> Result<Option<Vec<u8>>, PdfLoadError> {
        if stream_length > MAX_INFLATED_STREAM_BYTES {
            return Ok(None);
        }
        let filter_name = self.resolve_single_filter_name(dict)?;
        let remaining_budget = MAX_TOTAL_METADATA_BYTES.saturating_sub(self.total_metadata_bytes);
        match filter_name {
            FilterSpec::None => {
                if stream_length > remaining_budget {
                    return Ok(None);
                }
                let raw_bytes = self.reader.read_range(stream_offset, stream_length)?;
                if raw_bytes.len() != stream_length {
                    return Ok(None);
                }
                self.total_metadata_bytes =
                    self.total_metadata_bytes.saturating_add(raw_bytes.len());
                Ok(Some(raw_bytes))
            }
            FilterSpec::FlateDecode => {
                let cap = remaining_budget.min(MAX_INFLATED_STREAM_BYTES);
                if cap == 0 {
                    return Ok(None);
                }
                let raw_bytes = self.reader.read_range(stream_offset, stream_length)?;
                if raw_bytes.len() != stream_length {
                    return Ok(None);
                }
                let Ok(inflated) = inflate_zlib(&raw_bytes, cap) else {
                    return Ok(None);
                };
                let inflated_len = inflated.len();
                self.total_metadata_bytes = self.total_metadata_bytes.saturating_add(inflated_len);
                let Some(parms) = self.extract_decode_parms(dict)? else {
                    return Ok(None);
                };
                let predictor_cap = MAX_TOTAL_METADATA_BYTES
                    .saturating_sub(self.total_metadata_bytes)
                    .saturating_add(inflated_len)
                    .min(MAX_INFLATED_STREAM_BYTES);
                let Ok(unfiltered) = apply_pdf_predictor(inflated, parms, predictor_cap) else {
                    return Ok(None);
                };
                if unfiltered.len() > inflated_len {
                    let delta = unfiltered.len() - inflated_len;
                    if delta > MAX_TOTAL_METADATA_BYTES.saturating_sub(self.total_metadata_bytes) {
                        return Ok(None);
                    }
                    self.total_metadata_bytes = self.total_metadata_bytes.saturating_add(delta);
                }
                Ok(Some(unfiltered))
            }
            FilterSpec::Unsupported => Ok(None),
        }
    }

    /// Parses `/DecodeParms` predictor settings from `dict`, resolving indirect references.
    fn extract_decode_parms(
        &mut self,
        dict: &PdfValue,
    ) -> Result<Option<PdfDecodeParms>, PdfLoadError> {
        let Some(raw_parms) = dict.dict_get("DecodeParms") else {
            return Ok(Some(PdfDecodeParms::default()));
        };
        let Some(resolved_parms) = self.resolve_indirect_value(raw_parms)? else {
            return Ok(None);
        };
        let parms_value = match resolved_parms {
            PdfValue::Dict(_) => resolved_parms,
            PdfValue::Array(items) => {
                let Some(first) = items.first() else {
                    return Ok(Some(PdfDecodeParms::default()));
                };
                let Some(resolved_first) = self.resolve_indirect_value(first)? else {
                    return Ok(None);
                };
                if matches!(resolved_first, PdfValue::Null) {
                    return Ok(Some(PdfDecodeParms::default()));
                }
                resolved_first
            }
            _ => return Ok(Some(PdfDecodeParms::default())),
        };
        if parms_value.as_dict().is_none() {
            return Ok(Some(PdfDecodeParms::default()));
        }
        let bits_per_component = self
            .resolve_dict_i64(&parms_value, "BitsPerComponent")?
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(8);
        let colors = self
            .resolve_dict_i64(&parms_value, "Colors")?
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(1);
        let columns = self
            .resolve_dict_i64(&parms_value, "Columns")?
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(1);
        let predictor = self
            .resolve_dict_i64(&parms_value, "Predictor")?
            .and_then(|value| u32::try_from(value).ok())
            .unwrap_or(1);
        Ok(Some(PdfDecodeParms {
            bits_per_component,
            colors,
            columns,
            predictor,
        }))
    }

    /// Resolves a direct or indirect integer value stored under `key` in `dict`.
    fn resolve_dict_i64(
        &mut self,
        dict: &PdfValue,
        key: &str,
    ) -> Result<Option<i64>, PdfLoadError> {
        let Some(raw) = dict.dict_get(key) else {
            return Ok(None);
        };
        Ok(self
            .resolve_indirect_value(raw)?
            .and_then(|resolved| resolved.as_i64()))
    }

    /// Materializes indirect [`PdfValue::Ref`] entries inside an `/Info` dictionary up to
    /// [`MAX_RESOLVED_INFO_ENTRIES`], dropping dangling or cyclic indirect entries cleanly.
    fn resolve_info_dict_entries(
        &mut self,
        info_value: &PdfValue,
    ) -> Result<Option<PdfValue>, PdfLoadError> {
        let Some(entries) = info_value.as_dict() else {
            return Ok(None);
        };
        let mut resolved_entries = Vec::with_capacity(entries.len());
        let mut indirect_count: usize = 0;
        for (key, value) in entries {
            if value.as_ref().is_some() {
                if indirect_count >= MAX_RESOLVED_INFO_ENTRIES {
                    continue;
                }
                indirect_count += 1;
                if let Some(resolved) = self.resolve_indirect_value(value)? {
                    resolved_entries.push((key.clone(), resolved));
                }
            } else {
                resolved_entries.push((key.clone(), value.clone()));
            }
        }
        Ok(Some(PdfValue::Dict(resolved_entries)))
    }

    /// Classifies the `/Filter` entry of a metadata stream dictionary, resolving indirect refs.
    fn resolve_single_filter_name(&mut self, dict: &PdfValue) -> Result<FilterSpec, PdfLoadError> {
        let Some(raw_filter) = dict.dict_get("Filter") else {
            return Ok(FilterSpec::None);
        };
        let Some(resolved_filter) = self.resolve_indirect_value(raw_filter)? else {
            return Ok(FilterSpec::Unsupported);
        };
        match resolved_filter {
            PdfValue::Name(ref name) if name == b"FlateDecode" || name == b"Fl" => {
                Ok(FilterSpec::FlateDecode)
            }
            PdfValue::Array(ref items) if items.is_empty() => Ok(FilterSpec::None),
            PdfValue::Array(ref items) if items.len() == 1 => {
                let Some(resolved_item) = self.resolve_indirect_value(&items[0])? else {
                    return Ok(FilterSpec::Unsupported);
                };
                match resolved_item.as_name() {
                    Some("FlateDecode" | "Fl") => Ok(FilterSpec::FlateDecode),
                    _ => Ok(FilterSpec::Unsupported),
                }
            }
            _ => Ok(FilterSpec::Unsupported),
        }
    }

    /// Recursively collects leaf `/Page` entries from the `/Pages` tree with cycle detection,
    /// sharing ancestor [`InheritedPageAttrs`] via [`Rc`] and skipping leaf/inspect-only clones.
    fn collect_pages_tree(
        &mut self,
        node_obj_num: u32,
        inherited: Option<&Rc<InheritedPageAttrs>>,
        depth: usize,
        mode: PdfLoadMode,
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

        if node_type == Some("Pages") || node_dict.dict_get("Kids").is_some() {
            self.all_pages_node_ids.insert(node_obj_num);
            let media_box_override = node_dict.dict_get("MediaBox");
            let rotate_override = node_dict.dict_get("Rotate").and_then(PdfValue::as_i64);
            let (crop_box_override, resources_override) = match mode {
                PdfLoadMode::Inspect => (None, None),
                PdfLoadMode::Transform => (
                    node_dict.dict_get("CropBox"),
                    node_dict.dict_get("Resources"),
                ),
            };

            let updated_inherited = if crop_box_override.is_some()
                || media_box_override.is_some()
                || resources_override.is_some()
                || rotate_override.is_some()
            {
                let parent = inherited.map(Rc::as_ref);
                Some(Rc::new(InheritedPageAttrs {
                    crop_box: crop_box_override
                        .cloned()
                        .or_else(|| parent.and_then(|attrs| attrs.crop_box.clone())),
                    media_box: media_box_override
                        .cloned()
                        .or_else(|| parent.and_then(|attrs| attrs.media_box.clone())),
                    resources: resources_override
                        .cloned()
                        .or_else(|| parent.and_then(|attrs| attrs.resources.clone())),
                    rotate: rotate_override.or_else(|| parent.and_then(|attrs| attrs.rotate)),
                }))
            } else {
                None
            };
            let child_inherited = updated_inherited.as_ref().or(inherited);

            let kids_value = match node_dict.dict_get("Kids") {
                Some(raw_kids) => self.resolve_indirect_value(raw_kids)?,
                None => None,
            };
            if let Some(kids_array) = kids_value.as_ref().and_then(PdfValue::as_array) {
                for kid in kids_array {
                    if let Some((kid_obj_num, _)) = kid.as_ref() {
                        self.collect_pages_tree(
                            kid_obj_num,
                            child_inherited,
                            depth + 1,
                            mode,
                            visited,
                        )?;
                    }
                }
            }
            return Ok(());
        }

        if node_type == Some("Page") {
            let media_box_ref = node_dict
                .dict_get("MediaBox")
                .or_else(|| inherited.and_then(|attrs| attrs.media_box.as_ref()));
            let effective_media_box = match media_box_ref {
                Some(raw_box) => self.resolve_indirect_value(raw_box)?,
                None => None,
            };
            let (width_pt, height_pt) =
                extract_box_dimensions(effective_media_box.as_ref()).unwrap_or((None, None));
            let raw_rotate = node_dict
                .dict_get("Rotate")
                .and_then(PdfValue::as_i64)
                .or_else(|| inherited.and_then(|attrs| attrs.rotate))
                .unwrap_or(0);
            let rotation = normalize_rotation(raw_rotate);
            let stored_inherited = match mode {
                PdfLoadMode::Inspect => None,
                PdfLoadMode::Transform => inherited.map(Rc::clone),
            };
            self.pages.push(ResolvedPageEntry {
                height_pt,
                inherited: stored_inherited,
                obj_num: node_obj_num,
                rotation,
                width_pt,
            });
        }
        Ok(())
    }

    /// Deterministically evicts least-recently-used `/ObjStm` cache entries (breaking ties by
    /// lowest object number) until `incoming_bytes` fits within both entry and byte caps.
    fn evict_obj_stm_cache_for(&mut self, incoming_bytes: usize) {
        while !self.obj_stm_cache.is_empty()
            && (self.obj_stm_cache.len() >= MAX_CACHED_OBJ_STMS
                || self.obj_stm_retained_bytes.saturating_add(incoming_bytes)
                    > MAX_CACHED_OBJ_STM_BYTES)
        {
            let Some((&evict_key, _)) = self
                .obj_stm_cache
                .iter()
                .min_by_key(|(&obj_num, entry)| (entry.last_used, obj_num))
            else {
                break;
            };
            if let Some(removed) = self.obj_stm_cache.remove(&evict_key) {
                self.obj_stm_retained_bytes = self
                    .obj_stm_retained_bytes
                    .saturating_sub(removed.retained_bytes());
            }
        }
    }

    /// Loads an object stored inside a compressed `/Type /ObjStm` stream while guarding against
    /// recursive or self-referential `/ObjStm` cycles and enforcing bounded deterministic caching.
    fn load_compressed_object(
        &mut self,
        obj_stm_num: u32,
        target_obj_num: u32,
        hint_index: u32,
    ) -> Result<Option<LoadedObject>, PdfLoadError> {
        if let Some(cached) = self.obj_stm_cache.get_mut(&obj_stm_num) {
            self.obj_stm_access_tick = self.obj_stm_access_tick.saturating_add(1);
            cached.last_used = self.obj_stm_access_tick;
            return Ok(parse_object_from_unpacked_obj_stm(
                cached,
                target_obj_num,
                hint_index,
            ));
        }

        if !self.loading_obj_stms.insert(obj_stm_num) {
            return Ok(None);
        }
        let unpacked_result = self.unpack_obj_stm(obj_stm_num);
        self.loading_obj_stms.remove(&obj_stm_num);
        let Some(mut unpacked) = unpacked_result? else {
            return Ok(None);
        };

        let entry_bytes = unpacked.retained_bytes();
        if entry_bytes <= MAX_CACHED_OBJ_STM_BYTES {
            self.evict_obj_stm_cache_for(entry_bytes);
            self.obj_stm_access_tick = self.obj_stm_access_tick.saturating_add(1);
            unpacked.last_used = self.obj_stm_access_tick;
            self.obj_stm_retained_bytes = self.obj_stm_retained_bytes.saturating_add(entry_bytes);
            self.obj_stm_cache.insert(obj_stm_num, unpacked);
            let Some(cached) = self.obj_stm_cache.get(&obj_stm_num) else {
                return Ok(None);
            };
            return Ok(parse_object_from_unpacked_obj_stm(
                cached,
                target_obj_num,
                hint_index,
            ));
        }

        Ok(parse_object_from_unpacked_obj_stm(
            &unpacked,
            target_obj_num,
            hint_index,
        ))
    }

    /// Loads one top-level indirect object at `offset`, starting with a `4 KiB` header window and
    /// escalating to [`MAX_OBJECT_HEADER_READ_BYTES`] only when parsing fails or `stream` starts
    /// past the initial window.
    fn load_top_level_object(
        &mut self,
        offset: usize,
        expected_obj_num: Option<u32>,
    ) -> Result<Option<LoadedObject>, PdfLoadError> {
        let total_size = self.reader.total_size();
        if offset >= total_size {
            return Ok(None);
        }
        let remaining = total_size - offset;
        let initial_len = remaining.min(INITIAL_OBJECT_HEADER_READ_BYTES);
        let initial_window = self.reader.read_range(offset, initial_len)?;
        let has_more_bytes = remaining > initial_len && initial_len < MAX_OBJECT_HEADER_READ_BYTES;

        let parsed = match parse_top_level_object_header(
            &initial_window,
            expected_obj_num,
            has_more_bytes,
        ) {
            TopLevelHeaderParse::NeedLargerWindow => {
                let expanded_len = remaining.min(MAX_OBJECT_HEADER_READ_BYTES);
                let expanded_window = self.reader.read_range(offset, expanded_len)?;
                parse_top_level_object_header(&expanded_window, expected_obj_num, false)
            }
            other => other,
        };

        match parsed {
            TopLevelHeaderParse::Invalid | TopLevelHeaderParse::NeedLargerWindow => Ok(None),
            TopLevelHeaderParse::Value(value) => Ok(Some(LoadedObject::Value(value))),
            TopLevelHeaderParse::Stream {
                dict,
                obj_num,
                stream_rel,
            } => {
                let stream_offset = offset.saturating_add(stream_rel);
                let track_in_top_level = expected_obj_num.is_none();
                if track_in_top_level && !self.active_loads.insert(obj_num) {
                    return Ok(None);
                }
                let resolved_length = self.resolve_stream_length(&dict, stream_offset);
                if track_in_top_level {
                    self.active_loads.remove(&obj_num);
                }
                let Some(stream_length) = resolved_length? else {
                    return Ok(None);
                };
                Ok(Some(LoadedObject::Stream {
                    dict,
                    stream_length,
                    stream_offset,
                }))
            }
        }
    }

    /// Loads, decodes, and indexes one uncompressed top-level `/Type /ObjStm` stream object.
    fn unpack_obj_stm(&mut self, obj_stm_num: u32) -> Result<Option<UnpackedObjStm>, PdfLoadError> {
        if !matches!(self.xref.get(&obj_stm_num), Some(XrefEntry::InUse { .. })) {
            return Ok(None);
        }
        let Some(LoadedObject::Stream {
            dict,
            stream_length,
            stream_offset,
        }) = self.load_object(obj_stm_num)?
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
        Ok(Some(UnpackedObjStm {
            bytes: decoded_bytes,
            entries,
            first,
            last_used: 0,
        }))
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
                let (prev, xref_stm, classic_frees) = self.parse_classic_xref_section(
                    xref_offset + trimmed_start,
                    trailer_root,
                    trailer_info,
                )?;
                if let Some(stm_offset) = xref_stm {
                    if visited.len() < MAX_XREF_CHAIN_DEPTH
                        && visited.insert(stm_offset)
                        && stm_offset < self.reader.total_size()
                    {
                        let _ = self.parse_xref_stream_section(
                            stm_offset,
                            trailer_root,
                            trailer_info,
                            Some(&classic_frees),
                        )?;
                    }
                }
                if let Some(prev_offset) = prev {
                    queue.push(prev_offset);
                }
            } else {
                let prev =
                    self.parse_xref_stream_section(xref_offset, trailer_root, trailer_info, None)?;
                if let Some(prev_offset) = prev {
                    queue.push(prev_offset);
                }
            }
        }
        Ok(())
    }

    /// Parses one classic ASCII `xref` table and its accompanying `trailer << ... >>`, returning
    /// `(prev_offset, xref_stm_offset, newly_recorded_free_ids)` with bounded entry scanning.
    fn parse_classic_xref_section(
        &mut self,
        xref_offset: usize,
        trailer_root: &mut Option<u32>,
        trailer_info: &mut Option<u32>,
    ) -> Result<ClassicXrefOutcome, PdfLoadError> {
        let max_len = self
            .reader
            .total_size()
            .saturating_sub(xref_offset)
            .min(1024 * 1024);
        let bytes = self.reader.read_range(xref_offset, max_len)?;
        let mut parser = PdfParser::new(&bytes, 0);
        if !parser.consume_keyword(b"xref") {
            return Ok((None, None, BTreeSet::new()));
        }

        let mut classic_free_ids = BTreeSet::new();
        let mut scanned_entries: usize = 0;
        let mut subsection_count: usize = 0;

        loop {
            parser.skip_ws_and_comments();
            if parser.consume_keyword(b"trailer") {
                break;
            }
            subsection_count = subsection_count.saturating_add(1);
            if subsection_count > MAX_XREF_OBJECTS {
                return Ok((None, None, classic_free_ids));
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
            let count_usize = usize::try_from(count).unwrap_or(usize::MAX);
            if count_usize > MAX_XREF_OBJECTS
                || scanned_entries.saturating_add(count_usize) > MAX_XREF_OBJECTS
            {
                return Ok((None, None, classic_free_ids));
            }
            scanned_entries = scanned_entries.saturating_add(count_usize);
            for offset_index in 0..count {
                let Some(entry_offset) = parser
                    .parse_non_negative_int()
                    .and_then(|value| usize::try_from(value).ok())
                else {
                    return Ok((None, None, classic_free_ids));
                };
                let Some(_generation) = parser.parse_non_negative_int() else {
                    return Ok((None, None, classic_free_ids));
                };
                parser.skip_ws_and_comments();
                let flag = bytes.get(parser.offset()).copied();
                if matches!(flag, Some(b'n' | b'f')) {
                    let next_offset = parser.offset() + 1;
                    parser = PdfParser::new(&bytes, next_offset);
                    if self.xref.len() < MAX_XREF_OBJECTS {
                        let obj_num = start_obj.saturating_add(offset_index);
                        let entry = if flag == Some(b'n') {
                            XrefEntry::InUse {
                                offset: entry_offset,
                            }
                        } else {
                            XrefEntry::Free
                        };
                        if let Entry::Vacant(vacant) = self.xref.entry(obj_num) {
                            vacant.insert(entry);
                            if matches!(entry, XrefEntry::Free) {
                                classic_free_ids.insert(obj_num);
                            }
                        }
                    }
                } else {
                    return Ok((None, None, classic_free_ids));
                }
            }
        }

        let Some(trailer_dict) = parser.parse_value() else {
            return Ok((None, None, classic_free_ids));
        };
        let (prev, xref_stm) = self.apply_trailer_fields(&trailer_dict, trailer_root, trailer_info);
        Ok((prev, xref_stm, classic_free_ids))
    }

    /// Parses one PDF 1.5+ `/Type /XRef` cross-reference stream object, allowing hybrid-reference
    /// `/XRefStm` entries to supersede `Free` placeholders written by the same revision's classic
    /// `xref` table without resurrecting entries freed by newer revisions.
    fn parse_xref_stream_section(
        &mut self,
        xref_offset: usize,
        trailer_root: &mut Option<u32>,
        trailer_info: &mut Option<u32>,
        overridable_classic_frees: Option<&BTreeSet<u32>>,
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
                let parsed_entry = match entry_type {
                    0 => Some(XrefEntry::Free),
                    1 => usize::try_from(field1)
                        .ok()
                        .map(|offset| XrefEntry::InUse { offset }),
                    2 => match (u32::try_from(field1), u32::try_from(field2)) {
                        (Ok(obj_stm_num), Ok(index)) => {
                            Some(XrefEntry::Compressed { index, obj_stm_num })
                        }
                        _ => None,
                    },
                    _ => None,
                };
                let Some(entry) = parsed_entry else {
                    continue;
                };
                match self.xref.entry(obj_num) {
                    Entry::Vacant(vacant) => {
                        vacant.insert(entry);
                    }
                    Entry::Occupied(mut occupied) => {
                        let can_override_hybrid_free = matches!(occupied.get(), XrefEntry::Free)
                            && !matches!(entry, XrefEntry::Free)
                            && overridable_classic_frees
                                .is_some_and(|frees| frees.contains(&obj_num));
                        if can_override_hybrid_free {
                            occupied.insert(entry);
                        }
                    }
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

/// Parses `target_obj_num` from an already-unpacked [`UnpackedObjStm`].
fn parse_object_from_unpacked_obj_stm(
    unpacked: &UnpackedObjStm,
    target_obj_num: u32,
    hint_index: u32,
) -> Option<LoadedObject> {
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
        })?;
    let start = unpacked.first.saturating_add(entry_offset);
    if start >= unpacked.bytes.len() {
        return None;
    }
    let mut parser = PdfParser::new(&unpacked.bytes, start);
    parser.parse_value().map(LoadedObject::Value)
}

/// Parses one top-level indirect object header within `window`, requesting a larger window when
/// `has_more_bytes` is true and parsing fails or `stream`/`endobj` is not yet confirmed.
fn parse_top_level_object_header(
    window: &[u8],
    expected_obj_num: Option<u32>,
    has_more_bytes: bool,
) -> TopLevelHeaderParse {
    let mut parser = PdfParser::new(window, 0);
    let Some((parsed_obj_num, _)) = parser.parse_indirect_object_header() else {
        return if has_more_bytes {
            TopLevelHeaderParse::NeedLargerWindow
        } else {
            TopLevelHeaderParse::Invalid
        };
    };
    if expected_obj_num.is_some_and(|expected| parsed_obj_num != expected) {
        return TopLevelHeaderParse::Invalid;
    }
    let Some(value) = parser.parse_value() else {
        return if has_more_bytes {
            TopLevelHeaderParse::NeedLargerWindow
        } else {
            TopLevelHeaderParse::Invalid
        };
    };
    parser.skip_ws_and_comments();
    let post_value = parser.offset();
    if window.get(post_value..post_value + 6) == Some(b"stream") {
        if has_more_bytes && post_value + 8 > window.len() {
            return TopLevelHeaderParse::NeedLargerWindow;
        }
        if window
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
            return TopLevelHeaderParse::Stream {
                dict: value,
                obj_num: parsed_obj_num,
                stream_rel,
            };
        }
    }
    if has_more_bytes && window.get(post_value..post_value + 6) != Some(b"endobj") {
        return TopLevelHeaderParse::NeedLargerWindow;
    }
    TopLevelHeaderParse::Value(value)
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

/// Returns true when a raw byte slice starts with a PDF delimiter or whitespace after a keyword.
#[must_use]
pub(crate) const fn is_token_boundary(byte: u8) -> bool {
    is_pdf_delimiter_or_whitespace(byte)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load_doc_from_bytes(
        bytes: &[u8],
    ) -> PdfDocument<impl FnMut(usize, &mut [u8]) -> Option<usize> + '_> {
        PdfDocument::load(bytes.len(), |offset, destination| {
            let slice = bytes.get(offset..)?;
            let count = slice.len().min(destination.len());
            destination[..count].copy_from_slice(&slice[..count]);
            Some(count)
        })
        .expect("PdfDocument::load must not fail on in-memory buffer")
    }

    fn build_classic_xref_pdf(objects: &[(u32, &[u8])], root: u32, info: Option<u32>) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.7\n");
        let max_obj = objects.iter().map(|(id, _)| *id).max().unwrap_or(0);
        let mut offsets = vec![None; usize::try_from(max_obj + 1).expect("fits usize")];
        for &(obj_num, body) in objects {
            offsets[usize::try_from(obj_num).expect("fits usize")] = Some(out.len());
            out.extend_from_slice(body);
        }
        let xref_offset = out.len();
        let size = max_obj + 1;
        out.extend_from_slice(format!("xref\n0 {size}\n").as_bytes());
        for (index, maybe_offset) in offsets.iter().enumerate() {
            if let Some(offset) = maybe_offset {
                out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
            } else if index == 0 {
                out.extend_from_slice(b"0000000000 65535 f \n");
            } else {
                out.extend_from_slice(b"0000000000 00000 f \n");
            }
        }
        out.extend_from_slice(format!("trailer\n<< /Size {size} /Root {root} 0 R").as_bytes());
        if let Some(info_num) = info {
            out.extend_from_slice(format!(" /Info {info_num} 0 R").as_bytes());
        }
        out.extend_from_slice(format!(" >>\nstartxref\n{xref_offset}\n%%EOF\n").as_bytes());
        out
    }

    #[test]
    fn load_object_guards_direct_and_mutual_cyclic_indirect_stream_lengths() {
        let pdf = build_classic_xref_pdf(
            &[
                (1, b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"),
                (
                    2,
                    b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
                ),
                (
                    3,
                    b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>\nendobj\n",
                ),
                // Self-referential indirect /Length (4 -> 4).
                (
                    4,
                    b"4 0 obj\n<< /Length 4 0 R >>\nstream\nABC\nendstream\nendobj\n",
                ),
                // Mutual indirect /Length cycle (5 -> 6 -> 5).
                (
                    5,
                    b"5 0 obj\n<< /Length 6 0 R >>\nstream\nDEF\nendstream\nendobj\n",
                ),
                (
                    6,
                    b"6 0 obj\n<< /Length 5 0 R >>\nstream\nGHI\nendstream\nendobj\n",
                ),
            ],
            1,
            None,
        );

        let mut doc = load_doc_from_bytes(&pdf);
        assert_eq!(doc.pages.len(), 1);
        assert_eq!(
            doc.load_object(4).expect("direct /Length cycle"),
            None,
            "self-referential /Length cycle must terminate cleanly with None"
        );
        assert_eq!(
            doc.load_object(5).expect("mutual /Length cycle"),
            None,
            "mutual /Length cycle must terminate cleanly with None"
        );
        assert!(doc.active_loads.is_empty());

        // Self-referential /Type /XRef stream whose /Length points to itself must also terminate.
        let mut self_xref = b"%PDF-1.5\n".to_vec();
        let xref_offset = self_xref.len();
        self_xref.extend_from_slice(
            b"10 0 obj\n<< /Type /XRef /Size 11 /W [1 2 1] /Length 10 0 R >>\nstream\n\x00\x00\x00\x00\nendstream\nendobj\n",
        );
        self_xref.extend_from_slice(format!("startxref\n{xref_offset}\n%%EOF\n").as_bytes());
        let xref_doc = load_doc_from_bytes(&self_xref);
        assert!(xref_doc.active_loads.is_empty());
    }

    #[test]
    fn load_compressed_object_guards_self_referential_obj_stm_cycles() {
        let mut pdf = b"%PDF-1.5\n".to_vec();
        let obj1_offset = pdf.len();
        pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        let obj2_offset = pdf.len();
        pdf.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n");

        // ObjStm 7 references object 9 for its /Length, while objects 8 and 9 are compressed in ObjStm 7.
        let obj7_offset = pdf.len();
        pdf.extend_from_slice(
            b"7 0 obj\n<< /Type /ObjStm /N 2 /First 10 /Length 9 0 R >>\nstream\n8 0 9 2 \n1 2\nendstream\nendobj\n",
        );

        let xref_offset = pdf.len();
        let mut xref_rows = Vec::new();
        let push_row = |rows: &mut Vec<u8>, entry_type: u8, field1: usize, field2: u8| {
            let field1_u16 = u16::try_from(field1).expect("offset fits u16");
            rows.push(entry_type);
            rows.extend_from_slice(&field1_u16.to_be_bytes());
            rows.push(field2);
        };
        push_row(&mut xref_rows, 0, 0, 255); // 0
        push_row(&mut xref_rows, 1, obj1_offset, 0); // 1
        push_row(&mut xref_rows, 1, obj2_offset, 0); // 2
        push_row(&mut xref_rows, 0, 0, 0); // 3
        push_row(&mut xref_rows, 0, 0, 0); // 4
        push_row(&mut xref_rows, 0, 0, 0); // 5
        push_row(&mut xref_rows, 0, 0, 0); // 6
        push_row(&mut xref_rows, 1, obj7_offset, 0); // 7: ObjStm
        push_row(&mut xref_rows, 2, 7, 0); // 8: compressed in ObjStm 7
        push_row(&mut xref_rows, 2, 7, 1); // 9: compressed in ObjStm 7 (and /Length of ObjStm 7)
        push_row(&mut xref_rows, 1, xref_offset, 0); // 10: XRef stream

        pdf.extend_from_slice(
            format!(
                "10 0 obj\n<< /Type /XRef /Size 11 /W [1 2 1] /Root 1 0 R /Length {} >>\nstream\n",
                xref_rows.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&xref_rows);
        pdf.extend_from_slice(
            format!("\nendstream\nendobj\nstartxref\n{xref_offset}\n%%EOF\n").as_bytes(),
        );

        let mut doc = load_doc_from_bytes(&pdf);
        assert_eq!(
            doc.load_object(8).expect("indirect ObjStm cycle"),
            None,
            "compressed object whose ObjStm /Length loops back into itself must return None"
        );
        assert_eq!(
            doc.load_object(9).expect("direct ObjStm /Length cycle"),
            None,
            "compressed /Length object inside its own ObjStm must return None"
        );
        assert_eq!(
            doc.load_object(7).expect("direct ObjStm load"),
            None,
            "loading self-referential ObjStm directly must return None"
        );
        assert!(doc.active_loads.is_empty());
        assert!(doc.loading_obj_stms.is_empty());
    }

    #[test]
    fn incremental_updates_do_not_resurrect_freed_objects_from_prev_classic_or_xref_stream() {
        // 1. Classic incremental update freeing /Info object 4 via `f` entry.
        let mut classic = build_classic_xref_pdf(
            &[
                (1, b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"),
                (
                    2,
                    b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
                ),
                (
                    3,
                    b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
                ),
                (
                    4,
                    b"4 0 obj\n<< /Title (Deleted Classic Secret) >>\nendobj\n",
                ),
            ],
            1,
            Some(4),
        );
        let first_xref_offset =
            find_last_startxref(&classic).expect("first classic startxref must exist");
        let second_xref_offset = classic.len();
        classic.extend_from_slice(
            format!(
                concat!(
                    "xref\n",
                    "4 1\n",
                    "0000000000 00001 f \n",
                    "trailer\n",
                    "<< /Size 5 /Root 1 0 R /Info 4 0 R /Prev {first_xref_offset} >>\n",
                    "startxref\n",
                    "{second_xref_offset}\n",
                    "%%EOF\n"
                ),
                first_xref_offset = first_xref_offset,
                second_xref_offset = second_xref_offset,
            )
            .as_bytes(),
        );

        let mut classic_doc = load_doc_from_bytes(&classic);
        assert_eq!(classic_doc.xref.get(&4), Some(&XrefEntry::Free));
        assert_eq!(classic_doc.load_object(4).expect("load freed obj"), None);
        assert_eq!(
            classic_doc.info_dict, None,
            "freed classic /Info object must not be resurrected from /Prev"
        );
        assert_eq!(classic_doc.pages.len(), 1);

        // 2. XRef-stream incremental update freeing /Info object 4 via entry type `0`.
        let mut streamed = b"%PDF-1.5\n".to_vec();
        let obj1_offset = streamed.len();
        streamed.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        let obj2_offset = streamed.len();
        streamed.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
        let obj3_offset = streamed.len();
        streamed.extend_from_slice(
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
        );
        let obj4_offset = streamed.len();
        streamed.extend_from_slice(b"4 0 obj\n<< /Title (Deleted Stream Secret) >>\nendobj\n");

        let first_stream_xref = streamed.len();
        let mut rows_v1 = Vec::new();
        let push_row = |rows: &mut Vec<u8>, entry_type: u8, field1: usize, field2: u8| {
            let field1_u16 = u16::try_from(field1).expect("offset fits u16");
            rows.push(entry_type);
            rows.extend_from_slice(&field1_u16.to_be_bytes());
            rows.push(field2);
        };
        push_row(&mut rows_v1, 0, 0, 255); // 0
        push_row(&mut rows_v1, 1, obj1_offset, 0); // 1
        push_row(&mut rows_v1, 1, obj2_offset, 0); // 2
        push_row(&mut rows_v1, 1, obj3_offset, 0); // 3
        push_row(&mut rows_v1, 1, obj4_offset, 0); // 4: live in rev 1
        push_row(&mut rows_v1, 1, first_stream_xref, 0); // 5: XRef v1
        streamed.extend_from_slice(
            format!(
                "5 0 obj\n<< /Type /XRef /Size 6 /W [1 2 1] /Root 1 0 R /Info 4 0 R /Length {} >>\nstream\n",
                rows_v1.len()
            )
            .as_bytes(),
        );
        streamed.extend_from_slice(&rows_v1);
        streamed.extend_from_slice(
            format!("\nendstream\nendobj\nstartxref\n{first_stream_xref}\n%%EOF\n").as_bytes(),
        );

        let second_stream_xref = streamed.len();
        let mut rows_v2 = Vec::new();
        push_row(&mut rows_v2, 0, 0, 1); // 4: freed via type 0 in rev 2
        push_row(&mut rows_v2, 1, second_stream_xref, 0); // 6: XRef v2
        streamed.extend_from_slice(
            format!(
                "6 0 obj\n<< /Type /XRef /Size 7 /Index [4 1 6 1] /W [1 2 1] /Root 1 0 R /Info 4 0 R /Prev {first_stream_xref} /Length {} >>\nstream\n",
                rows_v2.len()
            )
            .as_bytes(),
        );
        streamed.extend_from_slice(&rows_v2);
        streamed.extend_from_slice(
            format!("\nendstream\nendobj\nstartxref\n{second_stream_xref}\n%%EOF\n").as_bytes(),
        );

        let mut streamed_doc = load_doc_from_bytes(&streamed);
        assert_eq!(streamed_doc.xref.get(&4), Some(&XrefEntry::Free));
        assert_eq!(
            streamed_doc.load_object(4).expect("load freed stream obj"),
            None
        );
        assert_eq!(
            streamed_doc.info_dict, None,
            "freed xref-stream /Info object must not be resurrected from /Prev"
        );
        assert_eq!(streamed_doc.pages.len(), 1);
    }

    #[test]
    fn load_top_level_object_escalates_past_initial_4kib_window_for_large_stream_dict() {
        let padding = "A".repeat(INITIAL_OBJECT_HEADER_READ_BYTES + 1_024);
        let large_stream_obj = format!(
            "4 0 obj\n<< /Custom ({padding}) /Length 5 >>\nstream\nHELLO\nendstream\nendobj\n"
        );
        let pdf = build_classic_xref_pdf(
            &[
                (1, b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"),
                (
                    2,
                    b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
                ),
                (
                    3,
                    b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
                ),
                (4, large_stream_obj.as_bytes()),
            ],
            1,
            None,
        );

        let mut doc = load_doc_from_bytes(&pdf);
        let loaded = doc
            .load_object(4)
            .expect("large stream header load")
            .expect("large stream object must parse after escalation");
        assert!(matches!(
            loaded,
            LoadedObject::Stream {
                stream_length: 5,
                ..
            }
        ));
    }

    fn zlib_compress_stored_for_test(raw: &[u8]) -> Vec<u8> {
        let len = u16::try_from(raw.len()).expect("fits u16");
        let mut out = Vec::with_capacity(raw.len() + 11);
        out.extend_from_slice(&[0x78, 0x01, 0x01]);
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&(!len).to_le_bytes());
        out.extend_from_slice(raw);
        let mut s1: u32 = 1;
        let mut s2: u32 = 0;
        for &byte in raw {
            s1 = (s1 + u32::from(byte)) % 65_521;
            s2 = (s2 + s1) % 65_521;
        }
        out.extend_from_slice(&((s2 << 16) | s1).to_be_bytes());
        out
    }

    fn png_up_encode_for_test(rows: &[u8], columns: usize) -> Vec<u8> {
        let mut encoded = Vec::with_capacity(rows.len() + rows.len() / columns);
        let mut previous = vec![0_u8; columns];
        for row in rows.chunks_exact(columns) {
            encoded.push(2);
            for (index, &byte) in row.iter().enumerate() {
                encoded.push(byte.wrapping_sub(previous[index]));
            }
            previous.copy_from_slice(row);
        }
        encoded
    }

    #[test]
    fn resolves_indirect_filter_decode_parms_and_info_entries_with_cycle_guard() {
        // Pack /Catalog (1), /Pages (2), and /Page (3) inside ObjStm 7 whose /Filter is an
        // indirect array [11 0 R] and whose /DecodeParms is an indirect dict 12 0 R with
        // indirect /Predictor 13 0 R. Trailer /Info (4) also has indirect /Title (14 0 R),
        // indirect /Author (15 0 R), and cyclic /Subject (16 0 R -> 16 0 R).
        let compressed_objects: [(u32, &[u8]); 3] = [
            (1, b"<< /Type /Catalog /Pages 2 0 R >>"),
            (
                2,
                b"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>",
            ),
            (3, b"<< /Type /Page /Parent 2 0 R >>"),
        ];
        let mut objstm_header = Vec::new();
        let mut objstm_body = Vec::new();
        for (obj_num, payload) in compressed_objects {
            let rel_offset = objstm_body.len();
            objstm_header.extend_from_slice(format!("{obj_num} {rel_offset} ").as_bytes());
            objstm_body.extend_from_slice(payload);
            objstm_body.push(b'\n');
        }
        let mut objstm_raw = objstm_header.clone();
        objstm_raw.extend_from_slice(&objstm_body);
        while !objstm_raw.len().is_multiple_of(4) {
            objstm_raw.push(b' ');
        }
        let objstm_filtered = png_up_encode_for_test(&objstm_raw, 4);
        let objstm_compressed = zlib_compress_stored_for_test(&objstm_filtered);

        let mut pdf = b"%PDF-1.5\n".to_vec();
        let obj4_offset = pdf.len();
        pdf.extend_from_slice(
            b"4 0 obj\n<< /Title 14 0 R /Author 15 0 R /Subject 16 0 R >>\nendobj\n",
        );
        let obj7_offset = pdf.len();
        pdf.extend_from_slice(
            format!(
                "7 0 obj\n<< /Type /ObjStm /N 3 /First {} /Filter [11 0 R] /DecodeParms 12 0 R /Length {} >>\nstream\n",
                objstm_header.len(),
                objstm_compressed.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&objstm_compressed);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");
        let obj11_offset = pdf.len();
        pdf.extend_from_slice(b"11 0 obj\n/FlateDecode\nendobj\n");
        let obj12_offset = pdf.len();
        pdf.extend_from_slice(b"12 0 obj\n<< /Predictor 13 0 R /Columns 4 >>\nendobj\n");
        let obj13_offset = pdf.len();
        pdf.extend_from_slice(b"13 0 obj\n12\nendobj\n");
        let obj14_offset = pdf.len();
        pdf.extend_from_slice(b"14 0 obj\n(Indirect Title)\nendobj\n");
        let obj15_offset = pdf.len();
        pdf.extend_from_slice(b"15 0 obj\n(Indirect Author)\nendobj\n");
        let obj16_offset = pdf.len();
        pdf.extend_from_slice(b"16 0 obj\n16 0 R\nendobj\n");

        let xref_offset = pdf.len();
        let mut xref_rows = Vec::new();
        let push_row = |rows: &mut Vec<u8>, entry_type: u8, field1: usize, field2: u8| {
            let f1 = u16::try_from(field1).expect("offset fits u16");
            rows.push(entry_type);
            rows.extend_from_slice(&f1.to_be_bytes());
            rows.push(field2);
        };
        push_row(&mut xref_rows, 0, 0, 255); // 0
        push_row(&mut xref_rows, 2, 7, 0); // 1: Catalog in ObjStm 7
        push_row(&mut xref_rows, 2, 7, 1); // 2: Pages in ObjStm 7
        push_row(&mut xref_rows, 2, 7, 2); // 3: Page in ObjStm 7
        push_row(&mut xref_rows, 1, obj4_offset, 0); // 4: Info
        push_row(&mut xref_rows, 0, 0, 0); // 5
        push_row(&mut xref_rows, 0, 0, 0); // 6
        push_row(&mut xref_rows, 1, obj7_offset, 0); // 7: ObjStm
        push_row(&mut xref_rows, 0, 0, 0); // 8
        push_row(&mut xref_rows, 0, 0, 0); // 9
        push_row(&mut xref_rows, 1, xref_offset, 0); // 10: XRef
        push_row(&mut xref_rows, 1, obj11_offset, 0); // 11: /Filter name
        push_row(&mut xref_rows, 1, obj12_offset, 0); // 12: /DecodeParms dict
        push_row(&mut xref_rows, 1, obj13_offset, 0); // 13: /Predictor int
        push_row(&mut xref_rows, 1, obj14_offset, 0); // 14: /Title string
        push_row(&mut xref_rows, 1, obj15_offset, 0); // 15: /Author string
        push_row(&mut xref_rows, 1, obj16_offset, 0); // 16: cyclic /Subject ref

        pdf.extend_from_slice(
            format!(
                "10 0 obj\n<< /Type /XRef /Size 17 /W [1 2 1] /Root 1 0 R /Info 4 0 R /Length {} >>\nstream\n",
                xref_rows.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&xref_rows);
        pdf.extend_from_slice(
            format!("\nendstream\nendobj\nstartxref\n{xref_offset}\n%%EOF\n").as_bytes(),
        );

        let doc = load_doc_from_bytes(&pdf);
        assert_eq!(doc.pages.len(), 1);
        let info = doc.info_dict.as_ref().expect("resolved /Info dictionary");
        assert_eq!(
            extract_info_string(info, "Title").as_deref(),
            Some("Indirect Title")
        );
        assert_eq!(
            extract_info_string(info, "Author").as_deref(),
            Some("Indirect Author")
        );
        assert_eq!(extract_info_string(info, "Subject"), None);
        assert!(doc.active_loads.is_empty());
    }

    fn build_multi_uncompressed_objstm_pdf(stream_count: u32, stream_body_pad: usize) -> Vec<u8> {
        let mut pdf = b"%PDF-1.5\n".to_vec();
        let obj1_offset = pdf.len();
        pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        let obj2_offset = pdf.len();
        pdf.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n");

        // ObjStm objects live at `10 .. 10 + stream_count`, compressed values at `10 + stream_count ..`.
        let first_stm_id: u32 = 10;
        let first_val_id: u32 = first_stm_id + stream_count;
        let xref_obj_id: u32 = first_val_id + stream_count;
        let mut stm_offsets =
            Vec::with_capacity(usize::try_from(stream_count).expect("fits usize"));

        for index in 0..stream_count {
            let stm_id = first_stm_id + index;
            let val_id = first_val_id + index;
            let header = format!("{val_id} 0 ");
            let value_text = format!("{}", 42 + index);
            let total_len = header.len() + value_text.len() + stream_body_pad;
            stm_offsets.push(pdf.len());
            pdf.extend_from_slice(
                format!(
                    "{stm_id} 0 obj\n<< /Type /ObjStm /N 1 /First {} /Length {total_len} >>\nstream\n",
                    header.len()
                )
                .as_bytes(),
            );
            pdf.extend_from_slice(header.as_bytes());
            pdf.extend_from_slice(value_text.as_bytes());
            pdf.resize(pdf.len() + stream_body_pad, b' ');
            pdf.extend_from_slice(b"\nendstream\nendobj\n");
        }

        let xref_offset = pdf.len();
        let mut xref_rows = Vec::new();
        let push_row = |rows: &mut Vec<u8>, entry_type: u8, field1: u32, field2: u8| {
            rows.push(entry_type);
            rows.extend_from_slice(&field1.to_be_bytes());
            rows.push(field2);
        };
        push_row(&mut xref_rows, 0, 0, 255); // 0
        push_row(
            &mut xref_rows,
            1,
            u32::try_from(obj1_offset).expect("u32"),
            0,
        ); // 1
        push_row(
            &mut xref_rows,
            1,
            u32::try_from(obj2_offset).expect("u32"),
            0,
        ); // 2
        for _ in 3..first_stm_id {
            push_row(&mut xref_rows, 0, 0, 0);
        }
        for &offset in &stm_offsets {
            push_row(&mut xref_rows, 1, u32::try_from(offset).expect("u32"), 0);
        }
        for index in 0..stream_count {
            push_row(&mut xref_rows, 2, first_stm_id + index, 0);
        }
        push_row(
            &mut xref_rows,
            1,
            u32::try_from(xref_offset).expect("u32"),
            0,
        );

        pdf.extend_from_slice(
            format!(
                "{xref_obj_id} 0 obj\n<< /Type /XRef /Size {} /W [1 4 1] /Root 1 0 R /Length {} >>\nstream\n",
                xref_obj_id + 1,
                xref_rows.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&xref_rows);
        pdf.extend_from_slice(
            format!("\nendstream\nendobj\nstartxref\n{xref_offset}\n%%EOF\n").as_bytes(),
        );
        pdf
    }

    #[test]
    fn uncompressed_obj_stms_charge_total_metadata_budget_and_evict_cache_deterministically() {
        // 1. Large multi-ObjStm PDF (16 x ~320 KiB = ~5 MiB uncompressed) exercises both
        //    MAX_CACHED_OBJ_STM_BYTES eviction and MAX_TOTAL_METADATA_BYTES (4 MiB) rejection.
        let large_pdf = build_multi_uncompressed_objstm_pdf(16, 320 * 1024);
        let mut doc = load_doc_from_bytes(&large_pdf);
        let mut loaded_count: u32 = 0;
        let mut rejected_count: u32 = 0;

        for index in 0..16_u32 {
            let val_obj_id = 26 + index;
            match doc.load_object(val_obj_id).expect("must not trap") {
                Some(LoadedObject::Value(PdfValue::Int(val))) => {
                    assert_eq!(val, i64::from(42 + index));
                    loaded_count += 1;
                }
                None => {
                    rejected_count += 1;
                }
                other => {
                    assert!(
                        other.is_none(),
                        "unexpected loaded object variant for obj {val_obj_id}: {other:?}"
                    );
                }
            }
            assert!(
                doc.obj_stm_cache.len() <= MAX_CACHED_OBJ_STMS,
                "obj_stm_cache entry count must remain bounded"
            );
            assert!(
                doc.obj_stm_retained_bytes <= MAX_CACHED_OBJ_STM_BYTES,
                "obj_stm_cache retained bytes must remain <= {MAX_CACHED_OBJ_STM_BYTES}"
            );
            assert!(
                doc.total_metadata_bytes <= MAX_TOTAL_METADATA_BYTES,
                "cumulative metadata bytes must remain <= {MAX_TOTAL_METADATA_BYTES}"
            );
            let recomputed_retained: usize = doc
                .obj_stm_cache
                .values()
                .map(UnpackedObjStm::retained_bytes)
                .sum();
            assert_eq!(doc.obj_stm_retained_bytes, recomputed_retained);
        }

        assert_eq!(
            loaded_count, 12,
            "12 x ~320 KiB uncompressed ObjStms fit within the 4 MiB total metadata budget"
        );
        assert_eq!(
            rejected_count, 4,
            "subsequent uncompressed ObjStms past 4 MiB must fail closed cleanly without trapping"
        );
        assert!(
            !doc.obj_stm_cache.contains_key(&10),
            "oldest ObjStm 10 must have been deterministically evicted"
        );
        assert!(
            doc.obj_stm_cache.contains_key(&21),
            "most recently decoded ObjStm 21 must remain cached"
        );

        // 2. Small multi-ObjStm PDF (12 small streams) exercises MAX_CACHED_OBJ_STMS entry cap.
        let small_pdf = build_multi_uncompressed_objstm_pdf(12, 16);
        let mut small_doc = load_doc_from_bytes(&small_pdf);
        for index in 0..12_u32 {
            let loaded = small_doc
                .load_object(22 + index)
                .expect("small objstm load");
            assert_eq!(
                loaded,
                Some(LoadedObject::Value(PdfValue::Int(i64::from(42 + index))))
            );
        }
        assert_eq!(small_doc.obj_stm_cache.len(), MAX_CACHED_OBJ_STMS);
        let cached_keys: Vec<u32> = small_doc.obj_stm_cache.keys().copied().collect();
        assert_eq!(
            cached_keys,
            vec![14, 15, 16, 17, 18, 19, 20, 21],
            "LRU eviction must deterministically keep the 8 most recently used ObjStm streams"
        );
    }

    #[test]
    fn hybrid_xref_stm_overrides_same_revision_classic_free_without_resurrecting_prev_free() {
        let mut pdf = b"%PDF-1.7\n".to_vec();

        // Revision 1 objects: 1=Catalog, 2=Pages, 3=ObjStm containing compressed Page 4 & Value 5.
        let off1 = pdf.len();
        pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        let off2 = pdf.len();
        pdf.extend_from_slice(
            b"2 0 obj\n<< /Type /Pages /Kids [4 0 R] /Count 1 /MediaBox [0 0 612 792] >>\nendobj\n",
        );

        let page4_body = b"<< /Type /Page /Parent 2 0 R >>";
        let val5_body = b"99";
        let objstm_header = format!("4 0 5 {} ", page4_body.len() + 1);
        let first = objstm_header.len();
        let mut objstm_bytes = objstm_header.into_bytes();
        objstm_bytes.extend_from_slice(page4_body);
        objstm_bytes.push(b' ');
        objstm_bytes.extend_from_slice(val5_body);

        let off3 = pdf.len();
        pdf.extend_from_slice(
            format!(
                "3 0 obj\n<< /Type /ObjStm /N 2 /First {first} /Length {} >>\nstream\n",
                objstm_bytes.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&objstm_bytes);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");

        // Hybrid /XRefStm (obj 6) indexing compressed objs 4 and 5 in ObjStm 3.
        let mut stm_data = Vec::new();
        // /Index [4 2], /W [1 2 1]
        stm_data.extend_from_slice(&[2, 0, 3, 0]); // obj 4: compressed in obj 3 index 0
        stm_data.extend_from_slice(&[2, 0, 3, 1]); // obj 5: compressed in obj 3 index 1
        let off6 = pdf.len();
        pdf.extend_from_slice(
            format!(
                "6 0 obj\n<< /Type /XRef /Size 7 /Index [4 2] /W [1 2 1] /Length {} >>\nstream\n",
                stm_data.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&stm_data);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");

        // Revision 1 classic xref: marks compressed objs 4 and 5 as `f`, links /XRefStm off6.
        let rev1_xref_offset = pdf.len();
        pdf.extend_from_slice(b"xref\n0 7\n0000000000 65535 f \n");
        pdf.extend_from_slice(format!("{off1:010} 00000 n \n").as_bytes());
        pdf.extend_from_slice(format!("{off2:010} 00000 n \n").as_bytes());
        pdf.extend_from_slice(format!("{off3:010} 00000 n \n").as_bytes());
        pdf.extend_from_slice(b"0000000000 65535 f \n"); // obj 4 placeholder free
        pdf.extend_from_slice(b"0000000000 65535 f \n"); // obj 5 placeholder free
        pdf.extend_from_slice(format!("{off6:010} 00000 n \n").as_bytes());
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size 7 /Root 1 0 R /XRefStm {off6} >>\nstartxref\n{rev1_xref_offset}\n%%EOF\n"
            )
            .as_bytes(),
        );

        // Single hybrid revision: both obj 4 (page) and obj 5 (value 99) must resolve cleanly!
        let mut rev1_doc = load_doc_from_bytes(&pdf);
        assert_eq!(rev1_doc.pages.len(), 1);
        assert_eq!(rev1_doc.pages[0].obj_num, 4);
        assert_eq!(
            rev1_doc.load_object(5).expect("load compressed obj 5"),
            Some(LoadedObject::Value(PdfValue::Int(99)))
        );
        drop(rev1_doc);

        // Revision 2 incremental update explicitly frees obj 5 (`5 1` -> `f`) and links /Prev rev1.
        let rev2_xref_offset = pdf.len();
        pdf.extend_from_slice(b"xref\n5 1\n0000000000 65535 f \n");
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size 7 /Root 1 0 R /Prev {rev1_xref_offset} >>\nstartxref\n{rev2_xref_offset}\n%%EOF\n"
            )
            .as_bytes(),
        );

        // Revision 2: obj 4 must still load via Revision 1's hybrid /XRefStm, while obj 5 MUST stay Free!
        let mut rev2_doc = load_doc_from_bytes(&pdf);
        assert_eq!(rev2_doc.pages.len(), 1);
        assert_eq!(rev2_doc.pages[0].obj_num, 4);
        assert_eq!(rev2_doc.xref.get(&5), Some(&XrefEntry::Free));
        assert_eq!(
            rev2_doc.load_object(5).expect("freed obj 5 stays none"),
            None,
            "older hybrid /XRefStm must not resurrect an object freed by a newer revision"
        );
    }

    #[test]
    fn pages_tree_shares_inherited_resources_via_rc_and_skips_cloning_in_inspect_mode() {
        let mut pdf = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        let objects: &[&[u8]] = &[
            b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            b"2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 612 792] /CropBox [10 10 600 780] /Resources << /Font << /F1 6 0 R >> >> >>\nendobj\n",
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n",
            b"4 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F2 6 0 R >> >> >>\nendobj\n",
            b"5 0 obj\n<< /Type /Page /Parent 2 0 R /Rotate 90 >>\nendobj\n",
            b"6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        ];
        for object in objects {
            offsets.push(pdf.len());
            pdf.extend_from_slice(object);
        }
        let xref_offset = pdf.len();
        pdf.extend_from_slice(b"xref\n0 7\n0000000000 65535 f \n");
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!("trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n")
                .as_bytes(),
        );

        let transform_doc = load_doc_from_bytes(&pdf);
        assert_eq!(transform_doc.pages.len(), 3);
        let rc0 = transform_doc.pages[0]
            .inherited
            .as_ref()
            .expect("page 1 inherits parent attrs");
        let rc1 = transform_doc.pages[1]
            .inherited
            .as_ref()
            .expect("page 2 inherits parent attrs");
        let rc2 = transform_doc.pages[2]
            .inherited
            .as_ref()
            .expect("page 3 inherits parent attrs");
        assert!(
            Rc::ptr_eq(rc0, rc1) && Rc::ptr_eq(rc0, rc2),
            "sibling leaves must share a single Rc<InheritedPageAttrs> without cloning leaf /Resources"
        );
        assert_eq!(transform_doc.pages[2].rotation, 90);
        assert!(rc0.resources.is_some());
        assert!(rc0.crop_box.is_some());

        let inspect_doc = PdfDocument::load_for_inspect(pdf.len(), |offset, dst| {
            let slice = pdf.get(offset..)?;
            let count = slice.len().min(dst.len());
            dst.get_mut(..count)?.copy_from_slice(slice.get(..count)?);
            Some(count)
        })
        .expect("inspect load");
        assert_eq!(inspect_doc.pages.len(), 3);
        assert_eq!(inspect_doc.pages[0].width_pt, Some(612.0));
        assert_eq!(inspect_doc.pages[0].height_pt, Some(792.0));
        assert_eq!(inspect_doc.pages[2].rotation, 90);
        assert!(
            inspect_doc
                .pages
                .iter()
                .all(|entry| entry.inherited.is_none()),
            "inspect mode must not retain InheritedPageAttrs clones on leaf pages"
        );
    }
}
