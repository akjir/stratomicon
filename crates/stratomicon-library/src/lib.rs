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
pub mod http;
pub mod identifier;
pub mod image_xmp;
pub mod media_probe;
pub mod nom_base;
pub mod nom_id;
pub mod path;
pub mod path_exclusion;
pub mod semver;
pub mod sha256;
pub mod tags;
pub mod thumbnail;
pub mod time;
pub mod uri;
pub mod xmp;

pub use crate::base64::{decode_base64_strict, encode_base64, Base64DecodeError};
pub use crate::http::{
    accepts_json_media_type, decode_base64_header_sentinel, format_http_imf_fixdate,
    format_weak_mtime_etag, if_none_match_matches, if_range_matches_strong,
    is_active_document_mime, is_executable_javascript_mime, is_json_content_type,
    is_valid_http_field_value, is_valid_strong_etag, parse_single_byte_range,
    safe_untrusted_file_mime, trim_http_ows, ByteRangeResult, HeaderSentinelError,
    ACTIVE_DOCUMENT_SANDBOX_CSP, MAX_HTTP_RANGE_CHUNK_BYTES,
};
pub use crate::identifier::{
    is_valid_config_section_suffix, is_valid_custom_element_tag, is_valid_identifier,
    is_valid_lowercase_directive, is_valid_lowercase_identifier, is_valid_namespace,
    is_valid_plugin_id, is_validly_prefixed_directive, sanitize_slug_token,
    MAX_CONFIG_SECTION_SUFFIX_BYTES, MAX_IDENTIFIER_BYTES, MAX_PLUGIN_ID_BYTES,
};
pub use crate::image_xmp::{
    detect_image_xmp_container, extract_embedded_xmp, fallback_xmp_sidecar_path,
    fallback_xmp_sidecar_path_for_file, inspect_asf_video_header, inspect_avi_video_header,
    inspect_ebml_video_header, inspect_moov_video_header, inspect_mpeg_video_header,
    inspect_realmedia_video_header, is_taggable_audio_path, is_taggable_image_path,
    is_taggable_media_path, is_taggable_video_path, is_xmp_sidecar_path, looks_like_isobmff,
    parse_isobmff_box_header_streaming, parse_png_itxt_xmp_chunk, preferred_xmp_sidecar_path,
    resolve_paired_file_for_xmp, resolve_paired_image_for_xmp, resolve_paired_media_for_xmp,
    splice_embedded_xmp, strip_xmp_sidecar_extension, ExtractedImageXmp, ImageXmpContainer,
    ImageXmpError, IsoBmffBoxStep, VideoHeaderMetadata, ISO_BMFF_XMP_UUID,
    MAX_EMBEDDED_IMAGE_BYTES, MAX_IMAGE_CONTAINER_SCAN_CHUNKS, MAX_JPEG_APP1_XMP_BYTES,
    PNG_XMP_ITXT_KEYWORD, TAGGABLE_AUDIO_EXTENSIONS, TAGGABLE_IMAGE_EXTENSIONS,
    TAGGABLE_MEDIA_EXTENSIONS, TAGGABLE_VIDEO_EXTENSIONS,
};
pub use crate::media_probe::{
    compute_bitrate_kbps, finalize_isobmff_media_probe, inspect_media_header_follow_up,
    is_security_or_integrity_probe_issue, looks_like_mpeg_video, mime_matches_media_container,
    probe_media_bytes, probe_media_bytes_at_offset, sniff_media_container_family,
    MediaContainerFamily, MediaProbeAudioTrack, MediaProbeFollowUp, MediaProbeImageInfo,
    MediaProbeKind, MediaProbeReport, MediaProbeVideoTrack, ASF_HEADER_OBJECT_GUID,
    MAX_MEDIA_PROBE_AUDIO_TRACKS, MAX_MEDIA_PROBE_BOXES, MAX_MEDIA_PROBE_EBML_BYTES,
    MAX_MEDIA_PROBE_HEADER_BYTES, MAX_MEDIA_PROBE_ID3V2_SKIP_BYTES, MAX_MEDIA_PROBE_ISSUES,
    MAX_MEDIA_PROBE_MOOV_BYTES, MAX_MEDIA_PROBE_VIDEO_TRACKS, MPEG_PS_PACK_START_CODE,
    MPEG_VIDEO_SEQ_START_CODE, REALMEDIA_MAGIC,
};
pub use crate::nom_base::{
    format_canonical_entity_fields_block, format_canonical_top_level_block,
    is_valid_header_attr_key, is_valid_header_attr_value, parse_header_attr_token, parse_nom_base,
    parse_nom_base_str, serialize_nom_base, serialize_nom_base_with_indent,
    validate_nom_base_in_memory, ArgumentToken, BlockMember, BlockNode, DeletedBlockRecord,
    EntityNode, FieldNode, FileNode, NomBaseError, NomBaseErrorCode, SourceSpan, MAX_HEADER_ATTRS,
    MAX_HEADER_ATTR_VALUE_LENGTH, NOM_BASE_VERSION,
};
pub use crate::nom_id::{
    generate_base62_id, generate_base62_id_from_seed, generate_block_id, generate_entity_id,
    generate_unique_block_id, generate_unique_entity_id, is_valid_block_id,
    is_valid_directive_name, is_valid_entity_id, is_valid_node_address, parse_node_address,
    NodeAddressError, NOM_DEFAULT_BLOCK_ID_LEN, NOM_ENTITY_ID_LEN, NOM_MAX_ADDRESS_BYTES,
    NOM_MAX_ADDRESS_DEPTH, NOM_MAX_BLOCK_ID_LEN, NOM_MAX_DIRECTIVE_LEN,
};
pub use crate::path::{
    compose_moved_relative_path, compose_renamed_folder_relative_path,
    compose_renamed_relative_path, extract_relative_file_name, extract_relative_parent_folder,
    has_unsafe_relative_path_pattern, is_forbidden_control_or_bidi, is_valid_folder_name,
    is_valid_relative_path_segment, is_video_container_mime, join_relative_path,
    mime_type_for_path, rewrite_relative_path_prefix, split_file_name_stem_extension,
    MAX_FOLDER_NAME_BYTES,
};
pub use crate::path_exclusion::{
    default_path_case_insensitive, is_path_excluded_by_patterns, is_valid_path_exclusion_pattern,
    PathExclusionSet, MAX_PATH_EXCLUSION_PATTERNS, MAX_PATH_EXCLUSION_PATTERN_BYTES,
};
pub use crate::semver::{
    is_valid_semver, PreReleaseIdentifier, SemVer, SemVerError, MAX_SEMVER_BYTES,
};
pub use crate::sha256::{
    constant_time_eq_bytes, encode_hex_lower, is_valid_sha256_hex, sha256_bytes, sha256_hex,
    CanonicalDigestHasher, Sha256, PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS, PLUGIN_PACKAGE_HASH_DOMAIN,
    SHA256_DIGEST_BYTES, SHA256_HEX_LEN,
};
pub use crate::tags::{
    merge_tag_sets, normalize_tag, normalize_tag_key, normalize_tag_list, normalize_tag_list_lossy,
    tag_ancestor_paths, tag_leaf_segment, TagError, MAX_TAGS_PER_FILE, MAX_TAG_DEPTH,
    MAX_TAG_LENGTH,
};
pub use crate::thumbnail::{
    compute_thumbnail_cache_key, crc32_ieee, encode_posix_file_uri_bytes, inspect_image_header,
    is_animated_image_bytes, is_potentially_animated_mime, md5_hex_lower,
    read_png_freedesktop_metadata, sanitize_png_thumbnail, FreedesktopThumbnailMeta,
    ImageHeaderInfo, SanitizedPng, ThumbnailBucket, ThumbnailFormatError,
    MAX_STANDARD_THUMBNAIL_BYTES, MAX_THUMBNAIL_BYTES, MAX_THUMBNAIL_OUTPUT_EDGE_PX,
    MAX_THUMBNAIL_PNG_CHUNKS, THUMBNAIL_CACHE_KEY_DOMAIN,
};
pub use crate::time::{
    civil_from_days, days_from_civil, is_valid_nom_date, parse_utc_date_days,
    system_time_to_unix_ms, NomUtcTimestamp, ParseTimestampError, UtcTimestamp, NOM_DATE_LEN,
    NOM_UTC_TIMESTAMP_LEN, SECONDS_PER_DAY,
};
pub use crate::uri::{
    is_truthy_env_flag, is_valid_http_url, is_valid_inline_local_path,
    normalize_file_uri_to_local_path, percent_decode_utf8, sanitize_single_line_label,
    truncate_utf8, PercentDecodeError, MAX_HTTP_URL_BYTES, MAX_INLINE_LOCAL_PATH_BYTES,
};
pub use crate::xmp::{
    extract_tags_from_xmp_bytes, has_non_tag_xmp_difference, render_canonical_xmp_packet,
    update_xmp_packet_tags, XmpError, XmpExtractedTags, MAX_XMP_PACKET_BYTES,
};
