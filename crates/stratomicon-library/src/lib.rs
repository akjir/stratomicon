// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, zero-dependency foundational primitives shared across Stratomicon workspace crates.
//!
//! This crate sits at the bottom of the workspace DAG and strictly contains `std`-only utilities
//! (SHA-256 hashing, UTC timestamp and calendar math, RFC 4648 Base64 encoding, and canonical
//! identifier and slug helpers) with zero domain models, zero filesystem or network I/O, and zero
//! external dependencies.

#![forbid(unsafe_code)]

pub mod base64;
pub mod identifier;
pub mod path;
pub mod sha256;
pub mod time;
pub mod uri;

pub use crate::base64::encode_base64;
pub use crate::identifier::{
    is_valid_custom_element_tag, is_valid_identifier, sanitize_slug_token, MAX_IDENTIFIER_BYTES,
};
pub use crate::path::{
    compose_moved_relative_path, compose_renamed_folder_relative_path,
    compose_renamed_relative_path, extract_relative_file_name, extract_relative_parent_folder,
    has_unsafe_relative_path_pattern, is_forbidden_control_or_bidi, is_valid_folder_name,
    is_valid_relative_path_segment, join_relative_path, mime_type_for_path,
    rewrite_relative_path_prefix, split_file_name_stem_extension, MAX_FOLDER_NAME_BYTES,
};
pub use crate::sha256::{
    constant_time_eq_bytes, encode_hex_lower, is_valid_sha256_hex, sha256_bytes, sha256_hex,
    CanonicalDigestHasher, Sha256, PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS, PLUGIN_PACKAGE_HASH_DOMAIN,
    SHA256_DIGEST_BYTES, SHA256_HEX_LEN,
};
pub use crate::time::{civil_from_days, days_from_civil, parse_utc_date_days, UtcTimestamp};
pub use crate::uri::{is_truthy_env_flag, percent_decode_utf8, truncate_utf8, PercentDecodeError};
