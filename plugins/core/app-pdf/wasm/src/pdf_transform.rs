// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-PDF page extraction, page removal (with unreachable-object garbage collection), split,
//! rotate/reorder, and metadata edit/strip assembly planner emitting compact pure-ASCII recipes.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write;

use crate::json;
pub use crate::json::{
    MetadataTransform, PageTransformSpec, PdfInfoUpdate, PdfTransformRequest, MAX_TRANSFORM_PAGES,
};
use crate::pdf_doc::{normalize_rotation, LoadedObject, PdfDocument, PdfLoadError};
use crate::pdf_reader::StreamReadError;
use crate::pdf_syntax::{
    encode_pdf_text_string_ascii, serialize_pdf_value_ascii, write_pdf_name_ascii, PdfValue,
};

/// Maximum output PDF size permitted (`32 MiB`, matching `MAX_VAULT_BINARY_BYTES`).
pub const MAX_OUTPUT_PDF_BYTES: usize = 32 * 1024 * 1024;

/// Maximum reachable PDF indirect objects emitted into one output plan.
const MAX_EMITTED_OBJECTS: usize = 16_384;

/// Maximum JSON recipe size kept safely below `MAX_GUEST_JSON_BYTES` (`1 MiB`).
const MAX_RECIPE_JSON_BYTES: usize = 960 * 1024;

/// Static JSON fragments shared by [`PdfTransformPlan::encoded_json_len`] and [`PdfTransformPlan::write_json_into`].
const JSON_HEX_PREFIX: &str = "{\"t\":\"hex\",\"v\":\"";
const JSON_LIT_PREFIX: &str = "{\"t\":\"lit\",\"v\":\"";
const JSON_MID_OUTPUT_BYTE_LENGTH: &str = ",\"outputByteLength\":";
const JSON_MID_PAGE_COUNT: &str = ",\"pageCount\":";
const JSON_MID_PARTS: &str = ",\"parts\":[";
const JSON_PREFIX_OBJECT_COUNT: &str = "{\"objectCount\":";
const JSON_SLICE_MID_OFFSET: &str = ",\"o\":";
const JSON_SLICE_PREFIX: &str = "{\"l\":";
const JSON_SLICE_SUFFIX: &str = ",\"t\":\"slice\"}";
const JSON_STR_PART_SUFFIX: &str = "\"}";
const JSON_SUFFIX: &str = "]}";

/// Minimum JSON envelope byte overhead outside the `parts` array items (`objectCount`,
/// `outputByteLength`, `pageCount`, and `"parts":[...]`) used for incremental recipe cap checks.
const MIN_RECIPE_JSON_ENVELOPE_BYTES: usize = JSON_PREFIX_OBJECT_COUNT.len()
    + 1
    + JSON_MID_OUTPUT_BYTE_LENGTH.len()
    + 1
    + JSON_MID_PAGE_COUNT.len()
    + 1
    + JSON_MID_PARTS.len()
    + JSON_SUFFIX.len();

/// Safe `/Catalog` keys preserved on the synthesized output catalog.
const PRESERVED_CATALOG_KEYS: [&str; 4] = ["Lang", "PageLayout", "PageMode", "ViewerPreferences"];

/// One deterministic output chunk in a [`PdfTransformPlan`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PdfPlanPart {
    /// Raw hex-encoded bytes (used for the 4-byte binary PDF header comment marker).
    Hex(String),
    /// Pure 7-bit ASCII PDF syntax whose UTF-8 byte length equals `value.len()`.
    Literal(String),
    /// Verbatim byte slice `[offset..offset + length]` copied from the source PDF.
    Slice { length: usize, offset: usize },
}

/// Complete byte-accurate PDF assembly plan computed inside WASM.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PdfTransformPlan {
    pub object_count: usize,
    pub output_byte_length: usize,
    pub page_count: usize,
    pub parts: Vec<PdfPlanPart>,
}

impl PdfTransformPlan {
    /// Returns the exact UTF-8 byte length that [`Self::write_json_into`] emits without allocating.
    #[must_use]
    pub(crate) fn encoded_json_len(&self) -> usize {
        let mut total = JSON_PREFIX_OBJECT_COUNT.len()
            + decimal_usize_len(self.object_count)
            + JSON_MID_OUTPUT_BYTE_LENGTH.len()
            + decimal_usize_len(self.output_byte_length)
            + JSON_MID_PAGE_COUNT.len()
            + decimal_usize_len(self.page_count)
            + JSON_MID_PARTS.len()
            + JSON_SUFFIX.len();
        if self.parts.len() > 1 {
            total = total.saturating_add(self.parts.len() - 1);
        }
        for part in &self.parts {
            let part_len = match part {
                PdfPlanPart::Literal(text) => {
                    JSON_LIT_PREFIX.len()
                        + json::escaped_json_str_len(text)
                        + JSON_STR_PART_SUFFIX.len()
                }
                PdfPlanPart::Hex(hex) => {
                    JSON_HEX_PREFIX.len() + hex.len() + JSON_STR_PART_SUFFIX.len()
                }
                PdfPlanPart::Slice { length, offset } => {
                    JSON_SLICE_PREFIX.len()
                        + decimal_usize_len(*length)
                        + JSON_SLICE_MID_OFFSET.len()
                        + decimal_usize_len(*offset)
                        + JSON_SLICE_SUFFIX.len()
                }
            };
            total = total.saturating_add(part_len);
        }
        total
    }

    /// Encodes the assembly plan as a compact UTF-8 JSON object for `stratomicon_invoke`.
    #[must_use]
    pub fn to_json(&self) -> String {
        let mut output = String::with_capacity(self.encoded_json_len());
        self.write_json_into(&mut output);
        output
    }

    /// Appends the compact UTF-8 JSON representation of this plan directly into `output`.
    pub(crate) fn write_json_into(&self, output: &mut String) {
        let _ = write!(
            output,
            "{JSON_PREFIX_OBJECT_COUNT}{}{JSON_MID_OUTPUT_BYTE_LENGTH}{}{JSON_MID_PAGE_COUNT}{}{JSON_MID_PARTS}",
            self.object_count, self.output_byte_length, self.page_count
        );
        for (index, part) in self.parts.iter().enumerate() {
            if index > 0 {
                output.push(',');
            }
            match part {
                PdfPlanPart::Literal(text) => {
                    output.push_str(JSON_LIT_PREFIX);
                    json::push_escaped_json_str(output, text);
                    output.push_str(JSON_STR_PART_SUFFIX);
                }
                PdfPlanPart::Hex(hex) => {
                    output.push_str(JSON_HEX_PREFIX);
                    output.push_str(hex);
                    output.push_str(JSON_STR_PART_SUFFIX);
                }
                PdfPlanPart::Slice { length, offset } => {
                    let _ = write!(
                        output,
                        "{JSON_SLICE_PREFIX}{length}{JSON_SLICE_MID_OFFSET}{offset}{JSON_SLICE_SUFFIX}"
                    );
                }
            }
        }
        output.push_str(JSON_SUFFIX);
    }
}

/// Typed failures produced while planning a PDF transformation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PdfTransformError {
    DamagedPdf,
    EncryptedPdf,
    InvalidRequest(&'static str),
    OutputTooLarge,
    PlanTooLarge,
    Stream(StreamReadError),
    TooManyObjects,
}

impl PdfTransformError {
    /// Returns a concise, sanitized Sentence-case error message for the host response.
    #[must_use]
    pub const fn message(&self) -> &'static str {
        match self {
            Self::DamagedPdf => "PDF cross-reference or page tree is damaged or unsupported.",
            Self::EncryptedPdf => "Encrypted PDFs cannot be modified.",
            Self::InvalidRequest(reason) => reason,
            Self::OutputTooLarge => "Output PDF exceeds the 32 MiB vault binary limit.",
            Self::PlanTooLarge => "PDF structure exceeds the 1 MiB WASM recipe output limit.",
            Self::Stream(StreamReadError::CumulativeReadLimitExceeded) => {
                "PDF read volume exceeded the 32 MiB sandbox limit."
            }
            Self::Stream(StreamReadError::InvalidSliceLength) => {
                "Host sandbox returned an invalid PDF slice length."
            }
            Self::Stream(StreamReadError::PrematureEof) => {
                "Unexpected end of PDF stream before declared file size."
            }
            Self::Stream(StreamReadError::SliceReadFailed) => {
                "Failed to read PDF slices from host sandbox."
            }
            Self::TooManyObjects => {
                "PDF contains too many reachable objects for a single transform."
            }
        }
    }
}

/// Plans a PDF transformation over in-memory bytes.
///
/// # Errors
///
/// Returns [`PdfTransformError`] when the input PDF is encrypted, damaged, or the request is invalid.
pub fn plan_pdf_transform_bytes(
    bytes: &[u8],
    request: &PdfTransformRequest,
) -> Result<PdfTransformPlan, PdfTransformError> {
    plan_pdf_transform_stream(bytes.len(), request, |offset, destination| {
        let slice = bytes.get(offset..)?;
        let count = slice.len().min(destination.len());
        destination
            .get_mut(..count)?
            .copy_from_slice(slice.get(..count)?);
        Some(count)
    })
}

/// Plans a PDF transformation using random-access host file slices.
///
/// # Errors
///
/// Returns [`PdfTransformError`] when reading fails, the PDF is encrypted/damaged, or bounds fail.
pub fn plan_pdf_transform_stream<F>(
    total_size: usize,
    request: &PdfTransformRequest,
    read_slice: F,
) -> Result<PdfTransformPlan, PdfTransformError>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    validate_request(request)?;
    let mut doc = PdfDocument::load(total_size, read_slice).map_err(|error| match error {
        PdfLoadError::Stream(stream_error) => PdfTransformError::Stream(stream_error),
    })?;

    if doc.is_encrypted {
        return Err(PdfTransformError::EncryptedPdf);
    }
    if doc.pdf_version.is_none() || doc.pages.is_empty() || doc.xref.is_empty() {
        return Err(PdfTransformError::DamagedPdf);
    }

    let source_page_count = doc.pages.len();
    for spec in &request.pages {
        let page_index = usize::try_from(spec.page)
            .ok()
            .and_then(|value| value.checked_sub(1))
            .ok_or(PdfTransformError::InvalidRequest(
                "Page numbers must be 1-based positive integers.",
            ))?;
        if page_index >= source_page_count {
            return Err(PdfTransformError::InvalidRequest(
                "Requested page number exceeds document page count.",
            ));
        }
    }

    let all_source_page_ids: BTreeSet<u32> = doc.pages.iter().map(|entry| entry.obj_num).collect();
    let old_pages_node_ids = doc.all_pages_node_ids.clone();
    let mut kept_source_page_ids = BTreeSet::new();
    for spec in &request.pages {
        let idx = usize::try_from(spec.page - 1).unwrap_or(0);
        kept_source_page_ids.insert(doc.pages[idx].obj_num);
    }
    let blocked_object_ids: BTreeSet<u32> = all_source_page_ids
        .difference(&kept_source_page_ids)
        .copied()
        .chain(old_pages_node_ids.iter().copied())
        .collect();

    // Load kept source page dicts and build emitted page dicts (propagating inherited attrs).
    let mut source_page_dicts: BTreeMap<u32, PdfValue> = BTreeMap::new();
    for &page_obj_num in &kept_source_page_ids {
        let loaded = doc
            .load_object(page_obj_num)
            .map_err(|PdfLoadError::Stream(err)| PdfTransformError::Stream(err))?
            .ok_or(PdfTransformError::DamagedPdf)?;
        let LoadedObject::Value(dict) = loaded else {
            return Err(PdfTransformError::DamagedPdf);
        };
        source_page_dicts.insert(page_obj_num, dict);
    }

    let mut emitted_page_dicts = Vec::with_capacity(request.pages.len());
    let mut bfs_queue: VecDeque<u32> = VecDeque::new();
    for spec in &request.pages {
        let idx = usize::try_from(spec.page - 1).unwrap_or(0);
        let page_entry = &doc.pages[idx];
        let source_dict = source_page_dicts
            .get(&page_entry.obj_num)
            .ok_or(PdfTransformError::DamagedPdf)?;
        let rebuilt_page = build_emitted_page_dict(
            source_dict,
            page_entry.inherited.as_deref(),
            page_entry.rotation,
            spec.rotate_delta,
        );
        let mut refs = Vec::new();
        rebuilt_page.collect_refs(&mut refs, Some("Parent"));
        for referenced in refs {
            bfs_queue.push_back(referenced);
        }
        emitted_page_dicts.push(rebuilt_page);
    }

    // Collect safe catalog entries and optional preserved /Metadata reference.
    let mut catalog_extra_entries: Vec<(Vec<u8>, PdfValue)> = Vec::new();
    if let Some(catalog) = doc.catalog_dict.as_ref() {
        for key in PRESERVED_CATALOG_KEYS {
            if let Some(value) = catalog.dict_get(key) {
                let mut refs = Vec::new();
                value.collect_refs(&mut refs, None);
                for referenced in refs {
                    bfs_queue.push_back(referenced);
                }
                catalog_extra_entries.push((key.as_bytes().to_vec(), value.clone()));
            }
        }
        if matches!(request.metadata, MetadataTransform::Keep) {
            if let Some(meta_value) = catalog.dict_get("Metadata") {
                let mut refs = Vec::new();
                meta_value.collect_refs(&mut refs, None);
                for referenced in refs {
                    bfs_queue.push_back(referenced);
                }
                catalog_extra_entries.push((b"Metadata".to_vec(), meta_value.clone()));
            }
        }
    }

    // Reachability BFS starting from kept pages and safe catalog entries (excluding deleted pages).
    let mut reachable_objects: BTreeMap<u32, LoadedObject> = BTreeMap::new();
    let mut visited_ids: BTreeSet<u32> = BTreeSet::new();
    while let Some(obj_num) = bfs_queue.pop_front() {
        if blocked_object_ids.contains(&obj_num)
            || all_source_page_ids.contains(&obj_num)
            || !visited_ids.insert(obj_num)
        {
            continue;
        }
        if reachable_objects.len() >= MAX_EMITTED_OBJECTS {
            return Err(PdfTransformError::TooManyObjects);
        }
        let Some(loaded) = doc
            .load_object(obj_num)
            .map_err(|PdfLoadError::Stream(err)| PdfTransformError::Stream(err))?
        else {
            continue;
        };
        let mut refs = Vec::new();
        match &loaded {
            LoadedObject::Value(value) => value.collect_refs(&mut refs, None),
            LoadedObject::Stream { dict, .. } => dict.collect_refs(&mut refs, Some("Length")),
        }
        for referenced in refs {
            if !visited_ids.contains(&referenced) {
                bfs_queue.push_back(referenced);
            }
        }
        reachable_objects.insert(obj_num, loaded);
    }

    // Assign dense object IDs: 1 = Catalog, 2 = Pages, 3.. = emitted pages, then reachable objects, then optional /Info.
    let catalog_id: u32 = 1;
    let pages_id: u32 = 2;
    let first_page_id: u32 = 3;
    let page_count_u32 =
        u32::try_from(emitted_page_dicts.len()).map_err(|_| PdfTransformError::TooManyObjects)?;
    let mut next_obj_id = first_page_id
        .checked_add(page_count_u32)
        .ok_or(PdfTransformError::TooManyObjects)?;

    let mut object_remap: BTreeMap<u32, u32> = BTreeMap::new();
    // Map kept source page object IDs to their first emitted occurrence so internal intra-kept links survive.
    for (index, spec) in request.pages.iter().enumerate() {
        let source_idx = usize::try_from(spec.page - 1).unwrap_or(0);
        let source_page_obj = doc.pages[source_idx].obj_num;
        let emitted_id = first_page_id + u32::try_from(index).unwrap_or(0);
        object_remap.entry(source_page_obj).or_insert(emitted_id);
    }
    for &old_obj_num in reachable_objects.keys() {
        object_remap.insert(old_obj_num, next_obj_id);
        next_obj_id = next_obj_id
            .checked_add(1)
            .ok_or(PdfTransformError::TooManyObjects)?;
    }

    let info_object_ascii = build_output_info_dict(&request.metadata, doc.info_dict.as_ref());
    let info_id = if info_object_ascii.is_some() {
        let assigned = next_obj_id;
        next_obj_id = next_obj_id
            .checked_add(1)
            .ok_or(PdfTransformError::TooManyObjects)?;
        Some(assigned)
    } else {
        None
    };

    let total_objects = usize::try_from(next_obj_id - 1).unwrap_or(0);
    if total_objects > MAX_EMITTED_OBJECTS {
        return Err(PdfTransformError::TooManyObjects);
    }

    let mut builder = PlanBuilder::new();
    let version = doc.pdf_version.as_deref().unwrap_or("1.7");
    builder.push_literal(&format!("%PDF-{version}\n"))?;
    builder.push_hex("25E2E3CFD30A")?;

    let mut xref_offsets: Vec<usize> = Vec::with_capacity(total_objects);

    // Object 1: Catalog
    xref_offsets.push(builder.current_offset);
    let mut catalog_text = String::from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R");
    for (key, value) in catalog_extra_entries {
        catalog_text.push(' ');
        write_pdf_name_ascii(&key, &mut catalog_text);
        catalog_text.push(' ');
        serialize_pdf_value_ascii(&value, &object_remap, &mut catalog_text);
    }
    catalog_text.push_str(" >>\nendobj\n");
    builder.push_literal(&catalog_text)?;

    // Object 2: Pages root
    xref_offsets.push(builder.current_offset);
    let mut pages_text = String::from("2 0 obj\n<< /Type /Pages /Kids [");
    for idx in 0..page_count_u32 {
        if idx > 0 {
            pages_text.push(' ');
        }
        let _ = write!(pages_text, "{} 0 R", first_page_id + idx);
    }
    let _ = write!(pages_text, "] /Count {page_count_u32} >>\nendobj\n");
    builder.push_literal(&pages_text)?;

    // Objects 3..: Emitted /Page dictionaries
    for (index, page_dict) in emitted_page_dicts.iter().enumerate() {
        let new_id = first_page_id + u32::try_from(index).unwrap_or(0);
        xref_offsets.push(builder.current_offset);
        let mut text = format!("{new_id} 0 obj\n");
        serialize_page_dict_with_parent(page_dict, pages_id, &object_remap, &mut text);
        text.push_str("\nendobj\n");
        builder.push_literal(&text)?;
    }

    // Reachable resource/content/font/image objects
    for (old_obj_num, loaded) in &reachable_objects {
        let new_id = *object_remap
            .get(old_obj_num)
            .ok_or(PdfTransformError::DamagedPdf)?;
        xref_offsets.push(builder.current_offset);
        match loaded {
            LoadedObject::Value(value) => {
                let mut text = format!("{new_id} 0 obj\n");
                serialize_pdf_value_ascii(value, &object_remap, &mut text);
                text.push_str("\nendobj\n");
                builder.push_literal(&text)?;
            }
            LoadedObject::Stream {
                dict,
                stream_length,
                stream_offset,
            } => {
                let mut header = format!("{new_id} 0 obj\n");
                serialize_stream_dict_with_length(dict, *stream_length, &object_remap, &mut header);
                header.push_str("\nstream\n");
                builder.push_literal(&header)?;
                builder.push_slice(*stream_offset, *stream_length)?;
                builder.push_literal("\nendstream\nendobj\n")?;
            }
        }
    }

    // Optional /Info object
    if let (Some(assigned_info_id), Some(info_body)) = (info_id, info_object_ascii) {
        xref_offsets.push(builder.current_offset);
        builder.push_literal(&format!("{assigned_info_id} 0 obj\n{info_body}\nendobj\n"))?;
    }

    // Classic xref + trailer + startxref + %%EOF
    let xref_start = builder.current_offset;
    let size = total_objects + 1;
    let mut trailer_text = format!("xref\n0 {size}\n0000000000 65535 f \n");
    for offset in xref_offsets {
        let _ = writeln!(trailer_text, "{offset:010} 00000 n ");
    }
    let _ = write!(
        trailer_text,
        "trailer\n<< /Size {size} /Root {catalog_id} 0 R"
    );
    if let Some(assigned_info_id) = info_id {
        let _ = write!(trailer_text, " /Info {assigned_info_id} 0 R");
    }
    let _ = write!(trailer_text, " >>\nstartxref\n{xref_start}\n%%EOF\n");
    builder.push_literal(&trailer_text)?;

    if builder.current_offset > MAX_OUTPUT_PDF_BYTES {
        return Err(PdfTransformError::OutputTooLarge);
    }

    let plan = PdfTransformPlan {
        object_count: total_objects,
        output_byte_length: builder.current_offset,
        page_count: emitted_page_dicts.len(),
        parts: builder.parts,
    };
    if plan.encoded_json_len() > MAX_RECIPE_JSON_BYTES {
        return Err(PdfTransformError::PlanTooLarge);
    }
    Ok(plan)
}

/// Accumulates coalesced pure-ASCII literals, hex markers, and source byte slices while enforcing
/// [`MAX_OUTPUT_PDF_BYTES`] and [`MAX_RECIPE_JSON_BYTES`] incrementally on every push.
struct PlanBuilder {
    current_offset: usize,
    encoded_parts_json_bytes: usize,
    parts: Vec<PdfPlanPart>,
}

impl PlanBuilder {
    const fn new() -> Self {
        Self {
            current_offset: 0,
            encoded_parts_json_bytes: 0,
            parts: Vec::new(),
        }
    }

    fn push_hex(&mut self, hex: &str) -> Result<(), PdfTransformError> {
        let byte_len = hex.len() / 2;
        let next_offset = self
            .current_offset
            .checked_add(byte_len)
            .ok_or(PdfTransformError::OutputTooLarge)?;
        if next_offset > MAX_OUTPUT_PDF_BYTES {
            return Err(PdfTransformError::OutputTooLarge);
        }
        let comma_len = usize::from(!self.parts.is_empty());
        let part_json_len = comma_len
            .saturating_add(JSON_HEX_PREFIX.len())
            .saturating_add(hex.len())
            .saturating_add(JSON_STR_PART_SUFFIX.len());
        let next_json_bytes = self
            .encoded_parts_json_bytes
            .checked_add(part_json_len)
            .ok_or(PdfTransformError::PlanTooLarge)?;
        if next_json_bytes.saturating_add(MIN_RECIPE_JSON_ENVELOPE_BYTES) > MAX_RECIPE_JSON_BYTES {
            return Err(PdfTransformError::PlanTooLarge);
        }
        self.current_offset = next_offset;
        self.encoded_parts_json_bytes = next_json_bytes;
        self.parts.push(PdfPlanPart::Hex(hex.to_owned()));
        Ok(())
    }

    fn push_literal(&mut self, ascii: &str) -> Result<(), PdfTransformError> {
        let next_offset = self
            .current_offset
            .checked_add(ascii.len())
            .ok_or(PdfTransformError::OutputTooLarge)?;
        if next_offset > MAX_OUTPUT_PDF_BYTES {
            return Err(PdfTransformError::OutputTooLarge);
        }
        let escaped_len = json::escaped_json_str_len(ascii);
        let coalesces = matches!(self.parts.last(), Some(PdfPlanPart::Literal(_)));
        let delta_json_bytes = if coalesces {
            escaped_len
        } else {
            usize::from(!self.parts.is_empty())
                .saturating_add(JSON_LIT_PREFIX.len())
                .saturating_add(escaped_len)
                .saturating_add(JSON_STR_PART_SUFFIX.len())
        };
        let next_json_bytes = self
            .encoded_parts_json_bytes
            .checked_add(delta_json_bytes)
            .ok_or(PdfTransformError::PlanTooLarge)?;
        if next_json_bytes.saturating_add(MIN_RECIPE_JSON_ENVELOPE_BYTES) > MAX_RECIPE_JSON_BYTES {
            return Err(PdfTransformError::PlanTooLarge);
        }
        self.current_offset = next_offset;
        self.encoded_parts_json_bytes = next_json_bytes;
        if let Some(PdfPlanPart::Literal(existing)) = self.parts.last_mut() {
            existing.push_str(ascii);
        } else {
            self.parts.push(PdfPlanPart::Literal(ascii.to_owned()));
        }
        Ok(())
    }

    fn push_slice(&mut self, offset: usize, length: usize) -> Result<(), PdfTransformError> {
        let next_offset = self
            .current_offset
            .checked_add(length)
            .ok_or(PdfTransformError::OutputTooLarge)?;
        if next_offset > MAX_OUTPUT_PDF_BYTES {
            return Err(PdfTransformError::OutputTooLarge);
        }
        if length > 0 {
            let part_json_len = usize::from(!self.parts.is_empty())
                .saturating_add(JSON_SLICE_PREFIX.len())
                .saturating_add(decimal_usize_len(length))
                .saturating_add(JSON_SLICE_MID_OFFSET.len())
                .saturating_add(decimal_usize_len(offset))
                .saturating_add(JSON_SLICE_SUFFIX.len());
            let next_json_bytes = self
                .encoded_parts_json_bytes
                .checked_add(part_json_len)
                .ok_or(PdfTransformError::PlanTooLarge)?;
            if next_json_bytes.saturating_add(MIN_RECIPE_JSON_ENVELOPE_BYTES)
                > MAX_RECIPE_JSON_BYTES
            {
                return Err(PdfTransformError::PlanTooLarge);
            }
            self.encoded_parts_json_bytes = next_json_bytes;
            self.parts.push(PdfPlanPart::Slice { length, offset });
        }
        self.current_offset = next_offset;
        Ok(())
    }
}

/// Builds an emitted `/Page` dictionary propagating inherited attributes and applying `rotate_delta`.
fn build_emitted_page_dict(
    source_dict: &PdfValue,
    inherited: Option<&crate::pdf_doc::InheritedPageAttrs>,
    current_rotation: u16,
    rotate_delta: u16,
) -> PdfValue {
    let mut entries = Vec::new();
    let mut has_media_box = false;
    let mut has_crop_box = false;
    let mut has_resources = false;
    let mut has_type = false;

    if let Some(source_entries) = source_dict.as_dict() {
        for (key, value) in source_entries {
            if key.as_slice() == b"Parent" || key.as_slice() == b"Rotate" {
                continue;
            }
            match key.as_slice() {
                b"Type" => has_type = true,
                b"MediaBox" => has_media_box = true,
                b"CropBox" => has_crop_box = true,
                b"Resources" => has_resources = true,
                _ => {}
            }
            entries.push((key.clone(), value.clone()));
        }
    }

    if !has_type {
        entries.insert(0, (b"Type".to_vec(), PdfValue::Name(b"Page".to_vec())));
    }
    if let Some(attrs) = inherited {
        if !has_media_box {
            if let Some(media_box) = &attrs.media_box {
                entries.push((b"MediaBox".to_vec(), media_box.clone()));
            }
        }
        if !has_crop_box {
            if let Some(crop_box) = &attrs.crop_box {
                entries.push((b"CropBox".to_vec(), crop_box.clone()));
            }
        }
        if !has_resources {
            if let Some(resources) = &attrs.resources {
                entries.push((b"Resources".to_vec(), resources.clone()));
            }
        }
    }

    let final_rotation = normalize_rotation(i64::from(current_rotation) + i64::from(rotate_delta));
    if final_rotation != 0 {
        entries.push((b"Rotate".to_vec(), PdfValue::Int(i64::from(final_rotation))));
    }
    PdfValue::Dict(entries)
}

/// Builds the serialized `/Info` dictionary string according to [`MetadataTransform`].
fn build_output_info_dict(
    mode: &MetadataTransform,
    existing_info: Option<&PdfValue>,
) -> Option<String> {
    match mode {
        MetadataTransform::Strip => None,
        MetadataTransform::Keep => {
            let info_dict = existing_info?.as_dict()?;
            let mut text = String::from("<<");
            let mut count: usize = 0;
            let empty_map = BTreeMap::new();
            for (key, value) in info_dict {
                if matches!(value, PdfValue::Str(_)) {
                    text.push(' ');
                    write_pdf_name_ascii(key, &mut text);
                    text.push(' ');
                    serialize_pdf_value_ascii(value, &empty_map, &mut text);
                    count += 1;
                }
            }
            text.push_str(" >>");
            (count > 0).then_some(text)
        }
        MetadataTransform::Set(update) => {
            let fields: [(&str, Option<&str>); 5] = [
                ("Title", update.title.as_deref()),
                ("Author", update.author.as_deref()),
                ("Subject", update.subject.as_deref()),
                ("Keywords", update.keywords.as_deref()),
                ("Creator", update.creator.as_deref()),
            ];
            let mut text = String::from("<<");
            let mut count: usize = 0;
            for (key, value_option) in fields {
                if let Some(value) = value_option {
                    let _ = write!(text, " /{key} {}", encode_pdf_text_string_ascii(value));
                    count += 1;
                }
            }
            text.push_str(" >>");
            (count > 0).then_some(text)
        }
    }
}

/// Returns the exact ASCII decimal digit count of `value`.
const fn decimal_usize_len(mut value: usize) -> usize {
    let mut digits: usize = 1;
    while value >= 10 {
        value /= 10;
        digits += 1;
    }
    digits
}

/// Serializes an emitted `/Page` dictionary injecting `/Parent <pages_id> 0 R`.
fn serialize_page_dict_with_parent(
    page_dict: &PdfValue,
    pages_id: u32,
    object_remap: &BTreeMap<u32, u32>,
    output: &mut String,
) {
    output.push_str("<<");
    let _ = write!(output, " /Parent {pages_id} 0 R");
    if let Some(entries) = page_dict.as_dict() {
        for (key, value) in entries {
            if key.as_slice() == b"Parent" {
                continue;
            }
            output.push(' ');
            write_pdf_name_ascii(key, output);
            output.push(' ');
            serialize_pdf_value_ascii(value, object_remap, output);
        }
    }
    output.push_str(" >>");
}

/// Serializes a stream dictionary replacing any indirect or direct `/Length` with exact `stream_length`.
fn serialize_stream_dict_with_length(
    dict: &PdfValue,
    stream_length: usize,
    object_remap: &BTreeMap<u32, u32>,
    output: &mut String,
) {
    output.push_str("<<");
    if let Some(entries) = dict.as_dict() {
        for (key, value) in entries {
            if key.as_slice() == b"Length" {
                continue;
            }
            output.push(' ');
            write_pdf_name_ascii(key, output);
            output.push(' ');
            serialize_pdf_value_ascii(value, object_remap, output);
        }
    }
    let _ = write!(output, " /Length {stream_length} >>");
}

/// Validates transform request bounds before loading the PDF.
fn validate_request(request: &PdfTransformRequest) -> Result<(), PdfTransformError> {
    if request.pages.is_empty() {
        return Err(PdfTransformError::InvalidRequest(
            "Select at least one page to output.",
        ));
    }
    if request.pages.len() > MAX_TRANSFORM_PAGES {
        return Err(PdfTransformError::InvalidRequest(
            "Requested page list exceeds maximum supported count.",
        ));
    }
    for spec in &request.pages {
        if spec.page == 0 {
            return Err(PdfTransformError::InvalidRequest(
                "Page numbers must be 1-based positive integers.",
            ));
        }
        if !matches!(spec.rotate_delta, 0 | 90 | 180 | 270) {
            return Err(PdfTransformError::InvalidRequest(
                "Page rotation delta must be 0, 90, 180, or 270 degrees.",
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::pdf_inspect::inspect_pdf_bytes;

    use super::*;

    fn assemble_plan(source: &[u8], plan: &PdfTransformPlan) -> Vec<u8> {
        let mut output = Vec::with_capacity(plan.output_byte_length);
        for part in &plan.parts {
            match part {
                PdfPlanPart::Literal(text) => output.extend_from_slice(text.as_bytes()),
                PdfPlanPart::Hex(hex) => {
                    for pair in hex.as_bytes().as_chunks::<2>().0 {
                        let text = std::str::from_utf8(pair).expect("hex ascii");
                        output.push(u8::from_str_radix(text, 16).expect("hex byte"));
                    }
                }
                PdfPlanPart::Slice { length, offset } => {
                    output.extend_from_slice(&source[*offset..*offset + *length]);
                }
            }
        }
        assert_eq!(output.len(), plan.output_byte_length);
        output
    }

    fn build_three_page_pdf_with_streams() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.7\n");
        let mut offsets = Vec::new();

        let stream1 = b"BT (SECRET-PAGE-1-BODY) Tj ET";
        let stream2 = b"BT (SECRET-PAGE-2-DELETED) Tj ET";
        let stream3 = b"BT (SECRET-PAGE-3-KEPT) Tj ET";

        let objects: Vec<Vec<u8>> = vec![
            b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_vec(),
            b"2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 612 792] >>\nendobj\n".to_vec(),
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Annots [9 0 R] >>\nendobj\n".to_vec(),
            b"4 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>\nendobj\n".to_vec(),
            b"5 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 8 0 R /Rotate 90 >>\nendobj\n".to_vec(),
            format!("6 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n", stream1.len(), std::str::from_utf8(stream1).expect("ascii")).into_bytes(),
            format!("7 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n", stream2.len(), std::str::from_utf8(stream2).expect("ascii")).into_bytes(),
            format!("8 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n", stream3.len(), std::str::from_utf8(stream3).expect("ascii")).into_bytes(),
            // Link annotation on Page 1 targeting removed Page 2 (4 0 R) must be nullified!
            b"9 0 obj\n<< /Type /Annot /Subtype /Link /Dest [4 0 R /Fit] >>\nendobj\n".to_vec(),
            b"10 0 obj\n<< /Title (Original Title) /Author (Original Author) >>\nendobj\n".to_vec(),
        ];

        for object in objects {
            offsets.push(out.len());
            out.extend_from_slice(&object);
        }
        let xref_offset = out.len();
        out.extend_from_slice(b"xref\n0 11\n0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size 11 /Root 1 0 R /Info 10 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
            )
            .as_bytes(),
        );
        out
    }

    #[test]
    fn plan_pdf_transform_removes_page_garbage_collects_stream_rotates_and_strips_metadata() {
        let source = build_three_page_pdf_with_streams();
        let request = PdfTransformRequest {
            metadata: MetadataTransform::Strip,
            pages: vec![
                PageTransformSpec {
                    page: 3,
                    rotate_delta: 90,
                },
                PageTransformSpec {
                    page: 1,
                    rotate_delta: 180,
                },
            ],
        };
        let plan = plan_pdf_transform_bytes(&source, &request).expect("transform plan");
        let assembled = assemble_plan(&source, &plan);
        let assembled_text = String::from_utf8_lossy(&assembled);

        // Deleted page 2 content stream MUST NOT appear anywhere in the output PDF.
        assert!(!assembled_text.contains("SECRET-PAGE-2-DELETED"));
        assert!(assembled_text.contains("SECRET-PAGE-1-BODY"));
        assert!(assembled_text.contains("SECRET-PAGE-3-KEPT"));
        // Dangling link to deleted page 2 must be replaced with null.
        assert!(assembled_text.contains("/Dest [null /Fit]"));
        // Stripped metadata must not appear.
        assert!(!assembled_text.contains("Original Title"));

        // Re-inspect assembled PDF to confirm exact xref, page count, rotation, and inherited MediaBox.
        let reinspected = inspect_pdf_bytes(&assembled);
        assert!(reinspected.is_valid_pdf);
        assert!(reinspected.can_transform);
        assert!(reinspected.page_count_exact);
        assert_eq!(reinspected.page_count, 2);
        assert_eq!(reinspected.pages[0].rotation, 180); // 90 + 90
        assert_eq!(reinspected.pages[1].rotation, 180); // 0 + 180
        assert_eq!(reinspected.pages[0].width_pt, Some(612.0));
        assert_eq!(reinspected.pages[0].height_pt, Some(792.0));
        assert_eq!(reinspected.info.title, None);
        assert_eq!(reinspected.info.author, None);
    }

    #[test]
    fn plan_pdf_transform_updates_metadata_and_roundtrips_cleanly() {
        let source = build_three_page_pdf_with_streams();
        let request = PdfTransformRequest {
            metadata: MetadataTransform::Set(PdfInfoUpdate {
                author: Some("Jane Doe".to_owned()),
                creator: Some("Stratomicon".to_owned()),
                keywords: Some("pdf, rust".to_owned()),
                subject: Some("Testing".to_owned()),
                title: Some("Renamed \u{00DC}bersicht".to_owned()),
            }),
            pages: vec![PageTransformSpec {
                page: 1,
                rotate_delta: 0,
            }],
        };
        let plan = plan_pdf_transform_bytes(&source, &request).expect("metadata transform");
        let assembled = assemble_plan(&source, &plan);
        let reinspected = inspect_pdf_bytes(&assembled);
        assert!(reinspected.is_valid_pdf);
        assert_eq!(reinspected.page_count, 1);
        assert_eq!(
            reinspected.info.title.as_deref(),
            Some("Renamed \u{00DC}bersicht")
        );
        assert_eq!(reinspected.info.author.as_deref(), Some("Jane Doe"));
        assert_eq!(reinspected.info.subject.as_deref(), Some("Testing"));
        assert_eq!(reinspected.info.keywords.as_deref(), Some("pdf, rust"));
        assert_eq!(reinspected.info.creator.as_deref(), Some("Stratomicon"));
    }

    #[test]
    fn plan_pdf_transform_rejects_encrypted_pdfs() {
        let mut encrypted = build_three_page_pdf_with_streams();
        let text = String::from_utf8(encrypted.clone()).expect("utf8");
        encrypted = text
            .replace(
                "/Root 1 0 R",
                "/Root 1 0 R /Encrypt << /Filter /Standard >>",
            )
            .into_bytes();
        let request = PdfTransformRequest {
            metadata: MetadataTransform::Keep,
            pages: vec![PageTransformSpec {
                page: 1,
                rotate_delta: 0,
            }],
        };
        assert_eq!(
            plan_pdf_transform_bytes(&encrypted, &request),
            Err(PdfTransformError::EncryptedPdf)
        );
    }

    fn zlib_compress_stored(raw: &[u8]) -> Vec<u8> {
        let len = u16::try_from(raw.len()).expect("fits u16");
        let mut out = Vec::with_capacity(raw.len() + 11);
        out.extend_from_slice(&[0x78, 0x01, 0x01]);
        let nlen = !len;
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&nlen.to_le_bytes());
        out.extend_from_slice(raw);
        let mut s1: u32 = 1;
        let mut s2: u32 = 0;
        for &byte in raw {
            s1 = (s1 + u32::from(byte)) % 65_521;
            s2 = (s2 + s1) % 65_521;
        }
        let adler = (s2 << 16) | s1;
        out.extend_from_slice(&adler.to_be_bytes());
        out
    }

    fn png_up_encode(rows: &[u8], columns: usize) -> Vec<u8> {
        assert_eq!(rows.len() % columns, 0);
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

    fn build_pdf15_compressed_xref_and_objstm_fixture() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.5\n%\xE2\xE3\xCF\xD3\n");

        let stream1 = b"BT (PDF15-PAGE-1-INDIRECT-LEN) Tj ET";
        let stream2 = b"BT (PDF15-PAGE-2-REMOVED) Tj ET";

        let obj5_offset = out.len();
        out.extend_from_slice(b"5 0 obj\n<< /Length 9 0 R >>\nstream\n");
        out.extend_from_slice(stream1);
        out.extend_from_slice(b"\nendstream\nendobj\n");

        let obj6_offset = out.len();
        out.extend_from_slice(
            format!("6 0 obj\n<< /Length {} >>\nstream\n", stream2.len()).as_bytes(),
        );
        out.extend_from_slice(stream2);
        out.extend_from_slice(b"\nendstream\nendobj\n");

        let obj9_offset = out.len();
        out.extend_from_slice(format!("9 0 obj\n{}\nendobj\n", stream1.len()).as_bytes());

        // Pack objects 1 (/Catalog), 2 (/Pages), 3 (/Page 1), 4 (/Page 2), 8 (/Info) into ObjStm 7.
        let compressed_objects: [(u32, &[u8]); 5] = [
            (1, b"<< /Type /Catalog /Pages 2 0 R >>"),
            (
                2,
                b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 595 842] >>",
            ),
            (3, b"<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"),
            (4, b"<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>"),
            (8, b"<< /Title (PDF 1.5 Compressed) /Author (Tester) >>"),
        ];
        let mut objstm_header = String::new();
        let mut objstm_body = Vec::new();
        for (obj_num, payload) in compressed_objects {
            let rel_offset = objstm_body.len();
            let _ = write!(objstm_header, "{obj_num} {rel_offset} ");
            objstm_body.extend_from_slice(payload);
            objstm_body.push(b'\n');
        }
        let first_offset = objstm_header.len();
        let mut objstm_raw = objstm_header.into_bytes();
        objstm_raw.extend_from_slice(&objstm_body);
        let objstm_compressed = zlib_compress_stored(&objstm_raw);

        let obj7_offset = out.len();
        out.extend_from_slice(
            format!(
                "7 0 obj\n<< /Type /ObjStm /N 5 /First {first_offset} /Filter /FlateDecode /Length {} >>\nstream\n",
                objstm_compressed.len()
            )
            .as_bytes(),
        );
        out.extend_from_slice(&objstm_compressed);
        out.extend_from_slice(b"\nendstream\nendobj\n");

        let obj10_offset = out.len();
        let mut xref_rows = Vec::new();
        let push_row = |rows: &mut Vec<u8>, entry_type: u8, field2: usize, field3: u8| {
            let f2 = u16::try_from(field2).expect("offset fits u16");
            rows.push(entry_type);
            rows.extend_from_slice(&f2.to_be_bytes());
            rows.push(field3);
        };
        push_row(&mut xref_rows, 0, 0, 255); // 0: free
        push_row(&mut xref_rows, 2, 7, 0); // 1: Catalog in ObjStm 7[0]
        push_row(&mut xref_rows, 2, 7, 1); // 2: Pages in ObjStm 7[1]
        push_row(&mut xref_rows, 2, 7, 2); // 3: Page 1 in ObjStm 7[2]
        push_row(&mut xref_rows, 2, 7, 3); // 4: Page 2 in ObjStm 7[3]
        push_row(&mut xref_rows, 1, obj5_offset, 0); // 5: stream 1 (indirect /Length)
        push_row(&mut xref_rows, 1, obj6_offset, 0); // 6: stream 2
        push_row(&mut xref_rows, 1, obj7_offset, 0); // 7: ObjStm
        push_row(&mut xref_rows, 2, 7, 4); // 8: Info in ObjStm 7[4]
        push_row(&mut xref_rows, 1, obj9_offset, 0); // 9: indirect length int
        push_row(&mut xref_rows, 1, obj10_offset, 0); // 10: XRef stream

        let xref_filtered = png_up_encode(&xref_rows, 4);
        let xref_compressed = zlib_compress_stored(&xref_filtered);
        out.extend_from_slice(
            format!(
                "10 0 obj\n<< /Type /XRef /Size 11 /W [1 2 1] /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >> /Root 1 0 R /Info 8 0 R /Length {} >>\nstream\n",
                xref_compressed.len()
            )
            .as_bytes(),
        );
        out.extend_from_slice(&xref_compressed);
        out.extend_from_slice(
            format!("\nendstream\nendobj\nstartxref\n{obj10_offset}\n%%EOF\n").as_bytes(),
        );
        out
    }

    #[test]
    fn inspect_and_transform_support_pdf15_compressed_xref_objstm_and_indirect_length() {
        let source = build_pdf15_compressed_xref_and_objstm_fixture();
        let inspected = inspect_pdf_bytes(&source);
        assert!(inspected.is_valid_pdf);
        assert!(inspected.has_xref_stream);
        assert!(inspected.can_transform);
        assert!(inspected.page_count_exact);
        assert_eq!(inspected.page_count, 2);
        assert_eq!(inspected.info.title.as_deref(), Some("PDF 1.5 Compressed"));
        assert_eq!(inspected.info.author.as_deref(), Some("Tester"));
        assert_eq!(inspected.pages[0].width_pt, Some(595.0));
        assert_eq!(inspected.pages[0].height_pt, Some(842.0));

        let request = PdfTransformRequest {
            metadata: MetadataTransform::Keep,
            pages: vec![PageTransformSpec {
                page: 1,
                rotate_delta: 90,
            }],
        };
        let plan = plan_pdf_transform_bytes(&source, &request).expect("pdf 1.5 transform");
        let assembled = assemble_plan(&source, &plan);
        let assembled_text = String::from_utf8_lossy(&assembled);
        assert!(assembled_text.contains("PDF15-PAGE-1-INDIRECT-LEN"));
        assert!(!assembled_text.contains("PDF15-PAGE-2-REMOVED"));

        let reinspected = inspect_pdf_bytes(&assembled);
        assert!(reinspected.is_valid_pdf);
        assert!(reinspected.can_transform);
        assert_eq!(reinspected.page_count, 1);
        assert_eq!(reinspected.pages[0].rotation, 90);
        assert_eq!(
            reinspected.info.title.as_deref(),
            Some("PDF 1.5 Compressed")
        );
        assert_eq!(reinspected.info.author.as_deref(), Some("Tester"));
    }

    #[test]
    fn large_400_object_pdf_inspects_and_transforms_with_low_host_reads() {
        use std::cell::Cell;

        use crate::pdf_inspect::inspect_pdf_stream_checked;

        let page_count: u32 = 200;
        let stream_payload = format!("BT ({}) Tj ET", "STRATOMICON-PDF-CACHE-".repeat(44));
        let mut pdf = Vec::with_capacity(260 * 1024);
        pdf.extend_from_slice(b"%PDF-1.7\n");

        // Objects: 1 = Catalog, 2 = Pages, 3 = Info, 4..=203 = Pages, 204..=403 = Streams (403 objects).
        let mut offsets = Vec::with_capacity(404);
        offsets.push(0_usize); // 0: free

        offsets.push(pdf.len());
        pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

        offsets.push(pdf.len());
        let mut kids = String::with_capacity(200 * 8);
        for page_index in 0..page_count {
            if page_index > 0 {
                kids.push(' ');
            }
            let _ = write!(kids, "{} 0 R", 4 + page_index);
        }
        pdf.extend_from_slice(
            format!(
                "2 0 obj\n<< /Type /Pages /Kids [{kids}] /Count {page_count} /MediaBox [0 0 612 792] >>\nendobj\n"
            )
            .as_bytes(),
        );

        offsets.push(pdf.len());
        pdf.extend_from_slice(b"3 0 obj\n<< /Title (400-Object Cache Test) >>\nendobj\n");

        for page_index in 0..page_count {
            let page_obj = 4 + page_index;
            let content_obj = 4 + page_count + page_index;
            offsets.push(pdf.len());
            pdf.extend_from_slice(
                format!(
                    "{page_obj} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents {content_obj} 0 R >>\nendobj\n"
                )
                .as_bytes(),
            );
        }
        for page_index in 0..page_count {
            let content_obj = 4 + page_count + page_index;
            offsets.push(pdf.len());
            pdf.extend_from_slice(
                format!(
                    "{content_obj} 0 obj\n<< /Length {} >>\nstream\n{stream_payload}\nendstream\nendobj\n",
                    stream_payload.len()
                )
                .as_bytes(),
            );
        }

        let xref_offset = pdf.len();
        let total_objects = offsets.len();
        assert!(total_objects > 400);
        pdf.extend_from_slice(format!("xref\n0 {total_objects}\n0000000000 65535 f \n").as_bytes());
        for &offset in &offsets[1..] {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {total_objects} /Root 1 0 R /Info 3 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
            )
            .as_bytes(),
        );
        assert!(
            pdf.len() > 200 * 1024,
            "fixture must exceed 200 KiB, got {} bytes",
            pdf.len()
        );

        let inspect_calls = Cell::new(0_usize);
        let inspect_bytes = Cell::new(0_usize);
        let metadata = inspect_pdf_stream_checked(pdf.len(), |offset, destination| {
            inspect_calls.set(inspect_calls.get() + 1);
            let slice = pdf.get(offset..)?;
            let count = slice.len().min(destination.len());
            destination[..count].copy_from_slice(&slice[..count]);
            inspect_bytes.set(inspect_bytes.get() + count);
            Some(count)
        })
        .expect("inspect_pdf_stream_checked must succeed on >200 KiB 400-object PDF");
        assert!(metadata.is_valid_pdf);
        assert!(metadata.can_transform);
        assert!(metadata.page_count_exact);
        assert_eq!(
            metadata.page_count,
            usize::try_from(page_count).expect("fits")
        );
        assert!(
            inspect_bytes.get() <= pdf.len(),
            "inspect host read bytes ({}) must not thrash past file size ({})",
            inspect_bytes.get(),
            pdf.len()
        );
        assert!(
            inspect_calls.get() <= 20,
            "inspect host read calls ({}) must stay low",
            inspect_calls.get()
        );

        let request = PdfTransformRequest {
            metadata: MetadataTransform::Keep,
            pages: (1..=page_count)
                .map(|page| PageTransformSpec {
                    page,
                    rotate_delta: 0,
                })
                .collect(),
        };
        let plan_calls = Cell::new(0_usize);
        let plan_bytes = Cell::new(0_usize);
        let plan = plan_pdf_transform_stream(pdf.len(), &request, |offset, destination| {
            plan_calls.set(plan_calls.get() + 1);
            let slice = pdf.get(offset..)?;
            let count = slice.len().min(destination.len());
            destination[..count].copy_from_slice(&slice[..count]);
            plan_bytes.set(plan_bytes.get() + count);
            Some(count)
        })
        .expect("plan_pdf_transform_stream must succeed on >200 KiB 400-object PDF");
        assert_eq!(plan.page_count, usize::try_from(page_count).expect("fits"));
        assert!(
            plan_bytes.get() <= pdf.len(),
            "transform host read bytes ({}) must not thrash past file size ({})",
            plan_bytes.get(),
            pdf.len()
        );
        assert!(
            plan_calls.get() <= 20,
            "transform host read calls ({}) must stay low",
            plan_calls.get()
        );
    }

    #[test]
    fn encoded_json_len_matches_serialized_bytes_and_enforces_recipe_limit() {
        let plan = PdfTransformPlan {
            object_count: 10_042,
            output_byte_length: 987_654,
            page_count: 99,
            parts: vec![
                PdfPlanPart::Literal("line1\n\"quoted\"\\path\t\r\x00\x1fÜ".to_owned()),
                PdfPlanPart::Hex("25E2E3CFD30A".to_owned()),
                PdfPlanPart::Slice {
                    length: 0,
                    offset: 0,
                },
                PdfPlanPart::Slice {
                    length: 123_456,
                    offset: 654_321,
                },
            ],
        };
        let encoded = plan.to_json();
        assert_eq!(plan.encoded_json_len(), encoded.len());
        assert_eq!(encoded.capacity(), encoded.len());

        // Trigger PlanTooLarge when emitted recipe JSON exceeds MAX_RECIPE_JSON_BYTES.
        let mut big_page_pdf = Vec::new();
        big_page_pdf.extend_from_slice(b"%PDF-1.7\n");
        let padding_text = "X".repeat(260);
        let obj1 = b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_vec();
        let obj2 = b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_vec();
        let obj3 = format!(
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Note ({padding_text}) >>\nendobj\n"
        )
        .into_bytes();
        let mut offsets = Vec::new();
        for obj in [obj1, obj2, obj3] {
            offsets.push(big_page_pdf.len());
            big_page_pdf.extend_from_slice(&obj);
        }
        let xref_offset = big_page_pdf.len();
        big_page_pdf.extend_from_slice(b"xref\n0 4\n0000000000 65535 f \n");
        for offset in offsets {
            big_page_pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        big_page_pdf.extend_from_slice(
            format!("trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n")
                .as_bytes(),
        );

        let oversized_request = PdfTransformRequest {
            metadata: MetadataTransform::Strip,
            pages: vec![
                PageTransformSpec {
                    page: 1,
                    rotate_delta: 0,
                };
                MAX_TRANSFORM_PAGES
            ],
        };
        assert_eq!(
            plan_pdf_transform_bytes(&big_page_pdf, &oversized_request),
            Err(PdfTransformError::PlanTooLarge)
        );
    }

    #[test]
    fn plan_pdf_transform_preserves_non_utf8_names_and_indirect_info_entries() {
        let mut source = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        let objects: &[&[u8]] = &[
            b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>\nendobj\n",
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /Font#E9 4 0 R >> >> >>\nendobj\n",
            b"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Font#E9 >>\nendobj\n",
            b"5 0 obj\n<< /Title 6 0 R /Author 7 0 R >>\nendobj\n",
            b"6 0 obj\n(Indirect Info Title)\nendobj\n",
            b"7 0 obj\n(Indirect Info Author)\nendobj\n",
        ];
        for object in objects {
            offsets.push(source.len());
            source.extend_from_slice(object);
        }
        let xref_offset = source.len();
        source.extend_from_slice(b"xref\n0 8\n0000000000 65535 f \n");
        for offset in offsets {
            source.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        source.extend_from_slice(
            format!(
                "trailer\n<< /Size 8 /Root 1 0 R /Info 5 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
            )
            .as_bytes(),
        );

        let inspected = inspect_pdf_bytes(&source);
        assert!(inspected.is_valid_pdf);
        assert_eq!(inspected.info.title.as_deref(), Some("Indirect Info Title"));
        assert_eq!(
            inspected.info.author.as_deref(),
            Some("Indirect Info Author")
        );

        let request = PdfTransformRequest {
            metadata: MetadataTransform::Keep,
            pages: vec![PageTransformSpec {
                page: 1,
                rotate_delta: 0,
            }],
        };
        let plan = plan_pdf_transform_bytes(&source, &request).expect("transform plan");
        let assembled = assemble_plan(&source, &plan);
        let assembled_text = String::from_utf8_lossy(&assembled);
        assert!(assembled_text.contains("/Font << /Font#E9 "));
        assert!(assembled_text.contains("/BaseFont /Font#E9"));
        assert!(!assembled_text.contains("#EF#BF#BD"));

        let reinspected = inspect_pdf_bytes(&assembled);
        assert!(reinspected.is_valid_pdf);
        assert_eq!(
            reinspected.info.title.as_deref(),
            Some("Indirect Info Title")
        );
        assert_eq!(
            reinspected.info.author.as_deref(),
            Some("Indirect Info Author")
        );
    }

    #[test]
    fn plan_builder_enforces_recipe_json_and_output_pdf_caps_incrementally() {
        let mut builder = PlanBuilder::new();
        let chunk = "a".repeat(64 * 1024);
        let mut hit_plan_too_large = false;
        for _ in 0..32 {
            match builder.push_literal(&chunk) {
                Ok(()) => {}
                Err(PdfTransformError::PlanTooLarge) => {
                    hit_plan_too_large = true;
                    break;
                }
                Err(other) => {
                    assert_eq!(
                        other,
                        PdfTransformError::PlanTooLarge,
                        "unexpected builder error"
                    );
                }
            }
        }
        assert!(
            hit_plan_too_large,
            "push_literal must reject oversized recipe JSON incrementally"
        );
        assert!(
            builder.encoded_parts_json_bytes <= MAX_RECIPE_JSON_BYTES,
            "builder must stop growing before exceeding MAX_RECIPE_JSON_BYTES"
        );

        let mut slice_builder = PlanBuilder::new();
        slice_builder
            .push_slice(0, MAX_OUTPUT_PDF_BYTES)
            .expect("exact output cap slice fits");
        assert_eq!(
            slice_builder.push_literal("x"),
            Err(PdfTransformError::OutputTooLarge),
            "push_literal past MAX_OUTPUT_PDF_BYTES must fail immediately"
        );
    }
}
