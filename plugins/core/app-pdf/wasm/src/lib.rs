// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Dependency-free Rust WebAssembly PDF inspector and page/metadata toolkit for Stratomicon's
//! optional Core `app-pdf` plugin (`0.10.0`).
//!
//! Exposes Stratomicon WASM Host-Guest ABI `v2` over linear memory, reading invocation-scoped
//! vault file slices strictly through `stratomicon_host::{file_size, read_file_slice}` with
//! bounded block caching (`256 KiB`) and zero full-file buffering.
//!
//! All parsing, decompression, inspection, transform planning, and JSON modules enforce
//! `#![forbid(unsafe_code)]`; FFI and guest linear-memory operations remain isolated in `abi`.

mod abi;
mod inflate;
mod json;
mod pdf_doc;
mod pdf_inspect;
mod pdf_reader;
mod pdf_syntax;
mod pdf_transform;

pub use crate::abi::{
    handle_invoke_with_reader, stratomicon_alloc, stratomicon_dealloc, stratomicon_invoke,
    stratomicon_plugin_info, ABI_VERSION, MAX_GUEST_JSON_BYTES,
};
pub use crate::pdf_inspect::{
    inspect_pdf_bytes, inspect_pdf_stream, PdfDocumentInfo, PdfMetadata, PdfPageSummary,
};
pub use crate::pdf_reader::{StreamReadError, MAX_CUMULATIVE_READ_BYTES, STREAM_CHUNK_BYTES};
pub use crate::pdf_transform::{
    plan_pdf_transform_bytes, plan_pdf_transform_stream, MetadataTransform, PageTransformSpec,
    PdfInfoUpdate, PdfPlanPart, PdfTransformError, PdfTransformPlan, PdfTransformRequest,
    MAX_OUTPUT_PDF_BYTES, MAX_TRANSFORM_PAGES,
};
