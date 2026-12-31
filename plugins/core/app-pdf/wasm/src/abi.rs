// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stratomicon WASM Host-Guest ABI v2 exports, linear-memory bounds, and host FFI bindings.
//!
//! All `unsafe` linear-memory pointer operations and `extern "C"` host imports for this guest
//! module are isolated in this module.

use std::ptr;
use std::slice;

use crate::json;
use crate::pdf_inspect;
use crate::pdf_reader::StreamReadError;
use crate::pdf_transform;

/// Supported Stratomicon WASM host-guest ABI version.
pub const ABI_VERSION: u32 = 2;

/// Maximum JSON request/response buffer size allocated in guest linear memory (`1 MiB`).
pub const MAX_GUEST_JSON_BYTES: usize = 1024 * 1024;

/// Static JSON wrapper prefix for successful `WasmInvocationResponse` envelopes.
const OK_RESPONSE_PREFIX: &str = "{\"ok\":true,\"data\":";

/// Static JSON wrapper suffix for successful `WasmInvocationResponse` envelopes.
const OK_RESPONSE_SUFFIX: &str = ",\"error\":null}";

/// Static JSON payload returned by `stratomicon_plugin_info` (`ABI v2`).
const PLUGIN_INFO_JSON: &str = r#"{"abiVersion":2,"pluginId":"app-pdf","version":"0.13.0","commands":["inspect_pdf","plan_pdf_transform"],"hooks":[]}"#;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "stratomicon_host")]
extern "C" {
    fn file_size() -> i64;
    fn read_file_slice(offset: i64, destination_pointer: i32, byte_length: i32) -> i32;
}

/// Processes a serialized `WasmInvocationRequest` JSON payload using an ABI v2 host slice reader.
#[must_use]
pub fn handle_invoke_with_reader<F>(
    input_bytes: &[u8],
    total_file_size: Option<usize>,
    read_slice: F,
) -> String
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    let Ok(input_text) = std::str::from_utf8(input_bytes) else {
        return json::encode_error_response("Invocation request must be valid UTF-8 JSON.");
    };

    let Some(command) = json::extract_command_name(input_text) else {
        return json::encode_error_response("Invocation request is missing a command field.");
    };

    match command.as_ref() {
        "inspect_pdf" => {
            let Some(byte_length) = total_file_size else {
                return json::encode_error_response(
                    "No input file attached to inspect_pdf invocation.",
                );
            };
            match pdf_inspect::inspect_pdf_stream_checked(byte_length, read_slice) {
                Ok(metadata) => json::encode_ok_response(&metadata.to_json()),
                Err(stream_error) => {
                    json::encode_error_response(stream_error_message(stream_error))
                }
            }
        }
        "plan_pdf_transform" => {
            let Some(byte_length) = total_file_size else {
                return json::encode_error_response(
                    "No input file attached to plan_pdf_transform invocation.",
                );
            };
            let request = match json::extract_transform_request(input_text) {
                Ok(parsed) => parsed,
                Err(reason) => return json::encode_error_response(reason),
            };
            match pdf_transform::plan_pdf_transform_stream(byte_length, &request, read_slice) {
                Ok(plan) => {
                    let mut response = String::with_capacity(
                        OK_RESPONSE_PREFIX.len()
                            + plan.encoded_json_len()
                            + OK_RESPONSE_SUFFIX.len(),
                    );
                    response.push_str(OK_RESPONSE_PREFIX);
                    plan.write_json_into(&mut response);
                    response.push_str(OK_RESPONSE_SUFFIX);
                    response
                }
                Err(error) => json::encode_error_response(error.message()),
            }
        }
        _ => json::encode_error_response("Unsupported command for core app-pdf plugin."),
    }
}

/// Allocates a guest linear-memory buffer of `length` bytes for host input writes.
#[no_mangle]
pub extern "C" fn stratomicon_alloc(length: i32) -> i32 {
    let Ok(byte_length) = usize::try_from(length) else {
        return 0;
    };
    if byte_length == 0 || byte_length > MAX_GUEST_JSON_BYTES {
        return 0;
    }
    let mut boxed = vec![0_u8; byte_length].into_boxed_slice();
    let Ok(guest_pointer) = i32::try_from(boxed.as_mut_ptr() as usize) else {
        return 0;
    };
    let _ = Box::into_raw(boxed);
    guest_pointer
}

/// Releases a guest linear-memory buffer previously allocated with `stratomicon_alloc`.
#[no_mangle]
pub extern "C" fn stratomicon_dealloc(pointer: i32, length: i32) {
    let Ok(address) = usize::try_from(pointer) else {
        return;
    };
    let Ok(byte_length) = usize::try_from(length) else {
        return;
    };
    if address == 0 || byte_length == 0 || byte_length > MAX_GUEST_JSON_BYTES {
        return;
    }
    // SAFETY: Caller passes a pointer and length previously allocated as a `Box<[u8]>` by
    // `stratomicon_alloc` or `leak_json_response`.
    unsafe {
        drop(Box::from_raw(ptr::slice_from_raw_parts_mut(
            address as *mut u8,
            byte_length,
        )));
    }
}

/// Handles a versioned ABI v2 `stratomicon_invoke` JSON request and returns packed `(ptr << 32) | len`.
#[no_mangle]
pub extern "C" fn stratomicon_invoke(pointer: i32, length: i32) -> i64 {
    let Some(input_bytes) = read_guest_bytes(pointer, length) else {
        return leak_json_response(json::encode_error_response(
            "Invalid input buffer pointer or length.",
        ));
    };
    let total_file_size = query_host_file_size();
    let response_json = handle_invoke_with_reader(input_bytes, total_file_size, read_host_slice);
    leak_json_response(response_json)
}

/// Returns packed `(ptr << 32) | len` pointing to the static ABI v2 plugin metadata JSON.
#[no_mangle]
pub extern "C" fn stratomicon_plugin_info() -> i64 {
    leak_json_response(PLUGIN_INFO_JSON.to_owned())
}

/// Leaks an owned UTF-8 response buffer into guest linear memory without duplicating its bytes
/// and returns packed `(ptr << 32) | len`.
fn leak_json_response(response_json: String) -> i64 {
    let mut boxed = response_json.into_bytes().into_boxed_slice();
    let length = boxed.len();
    if length == 0 || length > MAX_GUEST_JSON_BYTES {
        return 0;
    }
    let Some(packed) = pack_pointer_and_length(boxed.as_mut_ptr() as usize, length) else {
        return 0;
    };
    let _ = Box::into_raw(boxed);
    packed
}

/// Packs a 32-bit pointer and 32-bit byte length into a single `i64`, returning `None` on overflow.
fn pack_pointer_and_length(pointer: usize, length: usize) -> Option<i64> {
    let pointer_bits = u32::try_from(pointer).ok()?;
    let length_bits = u32::try_from(length).ok()?;
    let combined = (u64::from(pointer_bits) << 32) | u64::from(length_bits);
    Some(i64::from_ne_bytes(combined.to_ne_bytes()))
}

/// Queries the attached read-only file length from the `stratomicon_host` ABI v2 import.
#[cfg(target_arch = "wasm32")]
fn query_host_file_size() -> Option<usize> {
    // SAFETY: `stratomicon_host::file_size` is a pure host-provided import returning `-1` or `>= 0`.
    let raw_size = unsafe { file_size() };
    usize::try_from(raw_size).ok()
}

/// Stub host file-size query for non-wasm32 native compilation targets.
#[cfg(not(target_arch = "wasm32"))]
const fn query_host_file_size() -> Option<usize> {
    None
}

/// Reads an immutable byte slice from guest linear memory after validating bounds.
fn read_guest_bytes<'a>(pointer: i32, length: i32) -> Option<&'a [u8]> {
    let address = usize::try_from(pointer).ok()?;
    let byte_length = usize::try_from(length).ok()?;
    if !validate_guest_slice_bounds(address, byte_length) {
        return None;
    }
    // SAFETY: The host allocated `pointer` via `stratomicon_alloc` inside linear memory and
    // wrote `length` valid bytes before calling `stratomicon_invoke`, and `address + byte_length`
    // is verified not to overflow `usize`.
    Some(unsafe { slice::from_raw_parts(address as *const u8, byte_length) })
}

/// Reads a bounded file slice at `offset` into `destination` through `stratomicon_host::read_file_slice`.
#[cfg(target_arch = "wasm32")]
fn read_host_slice(offset: usize, destination: &mut [u8]) -> Option<usize> {
    let offset_i64 = i64::try_from(offset).ok()?;
    let destination_pointer = i32::try_from(destination.as_mut_ptr() as usize).ok()?;
    let length_i32 = i32::try_from(destination.len()).ok()?;
    // SAFETY: `destination` is a valid mutable slice inside guest linear memory of length `length_i32`.
    let read_result = unsafe { read_file_slice(offset_i64, destination_pointer, length_i32) };
    let read_count = usize::try_from(read_result).ok()?;
    (read_count <= destination.len()).then_some(read_count)
}

/// Stub host slice reader for non-wasm32 native compilation targets.
#[cfg(not(target_arch = "wasm32"))]
fn read_host_slice(_offset: usize, _destination: &mut [u8]) -> Option<usize> {
    None
}

/// Maps a [`StreamReadError`] to a sanitized Sentence-case host error message.
const fn stream_error_message(error: StreamReadError) -> &'static str {
    match error {
        StreamReadError::CumulativeReadLimitExceeded => {
            "PDF read volume exceeded the 32 MiB sandbox limit."
        }
        StreamReadError::InvalidSliceLength => "Host sandbox returned an invalid PDF slice length.",
        StreamReadError::PrematureEof => "Unexpected end of PDF stream before declared file size.",
        StreamReadError::SliceReadFailed => "Failed to read PDF slices from host sandbox.",
    }
}

/// Validates non-null address, bounded length, and non-overflowing end offset for guest slices.
const fn validate_guest_slice_bounds(address: usize, byte_length: usize) -> bool {
    address != 0
        && byte_length <= MAX_GUEST_JSON_BYTES
        && address.checked_add(byte_length).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_minimal_xref_pdf() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.7\n");
        let mut offsets = Vec::new();
        let objects: &[&[u8]] = &[
            b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            b"2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
            b"4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
        ];
        for object in objects {
            offsets.push(out.len());
            out.extend_from_slice(object);
        }
        let xref_offset = out.len();
        out.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n")
                .as_bytes(),
        );
        out
    }

    #[test]
    fn handle_invoke_with_reader_runs_inspect_pdf_and_plan_pdf_transform() {
        let pdf = build_minimal_xref_pdf();
        let inspect_input =
            r#"{"abiVersion":2,"command":"inspect_pdf","payload":{"relativePath":"a.pdf"}}"#;
        let inspect_output = handle_invoke_with_reader(
            inspect_input.as_bytes(),
            Some(pdf.len()),
            |offset, destination| {
                let slice = pdf.get(offset..)?;
                let count = slice.len().min(destination.len());
                destination[..count].copy_from_slice(&slice[..count]);
                Some(count)
            },
        );
        assert!(
            inspect_output.contains("\"ok\":true"),
            "got {inspect_output}"
        );
        assert!(
            inspect_output.contains("\"pageCount\":2"),
            "got {inspect_output}"
        );
        assert!(
            inspect_output.contains("\"canTransform\":true"),
            "got {inspect_output}"
        );

        let transform_input = concat!(
            "{\"abiVersion\":2,\"command\":\"plan_pdf_transform\",",
            "\"payload\":{\"relativePath\":\"a.pdf\",\"pages\":[{\"page\":2,\"rotateDelta\":90}]}}"
        );
        let transform_output = handle_invoke_with_reader(
            transform_input.as_bytes(),
            Some(pdf.len()),
            |offset, destination| {
                let slice = pdf.get(offset..)?;
                let count = slice.len().min(destination.len());
                destination[..count].copy_from_slice(&slice[..count]);
                Some(count)
            },
        );
        assert!(
            transform_output.contains("\"ok\":true"),
            "got {transform_output}"
        );
        assert!(
            transform_output.contains("\"pageCount\":1"),
            "got {transform_output}"
        );
        assert!(
            transform_output.contains("\"parts\":["),
            "got {transform_output}"
        );
    }

    #[test]
    fn handle_invoke_with_reader_rejects_unknown_command_missing_file_and_slice_errors() {
        let unknown = r#"{"abiVersion":2,"command":"unknown_cmd","payload":{}}"#;
        let unknown_response = handle_invoke_with_reader(unknown.as_bytes(), None, |_, _| None);
        assert!(unknown_response.contains("\"ok\":false"));
        assert!(unknown_response.contains("Unsupported command"));

        let missing_file = r#"{"abiVersion":2,"command":"inspect_pdf","payload":{}}"#;
        let missing_response =
            handle_invoke_with_reader(missing_file.as_bytes(), None, |_, _| None);
        assert!(missing_response.contains("\"ok\":false"));
        assert!(missing_response.contains("No input file attached"));

        let slice_failed =
            handle_invoke_with_reader(missing_file.as_bytes(), Some(64), |_, _| None);
        assert!(slice_failed.contains("\"ok\":false"));
        assert!(slice_failed.contains("Failed to read PDF slices"));

        let invalid_utf8 = handle_invoke_with_reader(&[0xFF, 0xFE], None, |_, _| None);
        assert!(invalid_utf8.contains("valid UTF-8"));
    }

    #[test]
    fn plugin_info_declares_app_pdf_package_version_and_both_commands() {
        assert!(PLUGIN_INFO_JSON.contains("\"abiVersion\":2"));
        assert!(PLUGIN_INFO_JSON.contains("\"pluginId\":\"app-pdf\""));
        assert!(PLUGIN_INFO_JSON.contains(concat!(
            "\"version\":\"",
            env!("CARGO_PKG_VERSION"),
            "\""
        )));
        assert!(PLUGIN_INFO_JSON.contains("\"inspect_pdf\""));
        assert!(PLUGIN_INFO_JSON.contains("\"plan_pdf_transform\""));
        assert_eq!(ABI_VERSION, 2);
    }

    #[test]
    fn alloc_and_dealloc_reject_zero_negative_and_oversized_requests() {
        assert_eq!(stratomicon_alloc(0), 0);
        assert_eq!(stratomicon_alloc(-1), 0);
        assert_eq!(stratomicon_alloc(i32::MAX), 0);
        stratomicon_dealloc(0, 16);
        stratomicon_dealloc(-1, 16);
        stratomicon_dealloc(16, 0);
        stratomicon_dealloc(16, -1);
    }

    #[test]
    fn plan_pdf_transform_invoke_response_matches_encode_ok_and_guards_leak_bounds() {
        let pdf = build_minimal_xref_pdf();
        let transform_input = concat!(
            "{\"abiVersion\":2,\"command\":\"plan_pdf_transform\",",
            "\"payload\":{\"relativePath\":\"a.pdf\",\"pages\":[{\"page\":2,\"rotateDelta\":90}]}}"
        );
        let invoke_output = handle_invoke_with_reader(
            transform_input.as_bytes(),
            Some(pdf.len()),
            |offset, destination| {
                let slice = pdf.get(offset..)?;
                let count = slice.len().min(destination.len());
                destination[..count].copy_from_slice(&slice[..count]);
                Some(count)
            },
        );
        let direct_plan = pdf_transform::plan_pdf_transform_bytes(
            &pdf,
            &pdf_transform::PdfTransformRequest {
                metadata: pdf_transform::MetadataTransform::Keep,
                pages: vec![pdf_transform::PageTransformSpec {
                    page: 2,
                    rotate_delta: 90,
                }],
            },
        )
        .expect("direct plan");
        let expected_output = json::encode_ok_response(&direct_plan.to_json());
        assert_eq!(invoke_output, expected_output);
        assert_eq!(invoke_output.capacity(), invoke_output.len());

        assert_eq!(leak_json_response(String::new()), 0);
        assert_eq!(leak_json_response("x".repeat(MAX_GUEST_JSON_BYTES + 1)), 0);
        assert_eq!(
            pack_pointer_and_length(0x0010_0000, 128),
            Some(i64::from_ne_bytes(
                ((0x0010_0000_u64 << 32) | 128_u64).to_ne_bytes()
            ))
        );
    }
}
