// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Dependency-free Rust WebAssembly PDF metadata inspector for Stratomicon's core `pdf` plugin.
//!
//! Exposes Stratomicon WASM Host-Guest ABI `v2` over linear memory, reading invocation-scoped
//! vault file slices strictly through `stratomicon_host::{file_size, read_file_slice}` with
//! fixed `64 KiB` guest buffer memory and zero Base64 or full-file buffering.
//!
//! Pure parsing and JSON helpers (`pdf`, `json`) enforce `#![forbid(unsafe_code)]`; all FFI and
//! guest linear-memory operations remain isolated in `abi`.

mod abi;
mod json;
mod pdf;

pub use crate::abi::{
    handle_invoke_with_reader, stratomicon_alloc, stratomicon_dealloc, stratomicon_invoke,
    stratomicon_plugin_info, ABI_VERSION, MAX_GUEST_JSON_BYTES,
};
pub use crate::pdf::{
    inspect_pdf_bytes, inspect_pdf_stream, PdfMetadata, MAX_INSPECTED_FILE_BYTES,
    STREAM_CHUNK_BYTES,
};
