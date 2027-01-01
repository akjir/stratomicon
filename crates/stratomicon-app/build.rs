// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Build script for the `stratomicon-app` Tauri v2 shell.
//!
//! Watches frontend and bundled Core plugin assets and computes exact canonical SHA-256 digests
//! for the static Core plugin ID allowlist, embedding the immutable whitelist table into the
//! compiled application binary.

#![forbid(unsafe_code)]

use std::env;
use std::fmt::Write as _;
use std::fs::{self, DirEntry, File};
use std::io::{Error as IoError, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process;
use std::time::UNIX_EPOCH;

use flate2::write::DeflateEncoder;
use flate2::Compression;
use stratomicon_library::{
    CanonicalDigestHasher, Sha256, PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS, PLUGIN_PACKAGE_HASH_DOMAIN,
};

/// Static allowlist of first-party Core plugin identifiers authorized to run with Core privileges.
const ALLOWED_CORE_PLUGIN_IDS: &[&str] = &[
    "app-docs",
    "app-gallery",
    "app-graph",
    "app-infobox",
    "app-log",
    "app-media",
    "app-pdf",
    "app-screenshot",
    "app-sync",
    "app-table",
];

/// Relative path from this crate root to the bundled Core plugins workspace directory.
const CORE_PLUGINS_DIRECTORY: &str = "../../plugins/core";

/// Relative path from this crate root to the vanilla frontend directory.
const FRONTEND_DIRECTORY: &str = "../../frontend";

/// Schema version prefix for the non-release metadata fast-path stamp.
const META_STAMP_VERSION: &str = "v1";

/// Fixed streaming read chunk size (32 KiB) for hashing and compressing Core plugin assets.
const STREAM_BUFFER_BYTES: usize = 32 * 1024;

/// One discovered Core plugin directory and its sorted runtime files.
struct CollectedCorePlugin {
    files: Vec<CollectedRuntimeFile>,
    plugin_id: &'static str,
}

/// One discovered Core plugin runtime file and its filesystem metadata stamp.
struct CollectedRuntimeFile {
    absolute_path: PathBuf,
    byte_len: u64,
    mtime_ns: u128,
    relative_path: String,
}

/// Appends one embedded Core plugin file metadata entry to the generated Rust manifest array.
fn append_embedded_file_entry(
    generated: &mut String,
    plugin_id: &str,
    relative_path: &str,
    byte_len: usize,
) -> Result<(), IoError> {
    if !is_safe_embedded_literal_path(relative_path) {
        return Err(IoError::other(format!(
            "Unsafe relative path in Core plugin `{plugin_id}`: {relative_path}"
        )));
    }
    let formatted_len = format_usize_literal(byte_len);
    let _ = writeln!(generated, "    EmbeddedCorePluginFile {{");
    let _ = writeln!(generated, "        byte_len: {formatted_len},");
    let _ = writeln!(generated, "        plugin_id: \"{plugin_id}\",");
    let _ = writeln!(generated, "        relative_path: \"{relative_path}\",");
    let _ = writeln!(generated, "    }},");
    Ok(())
}

/// Builds the deterministic `(plugin_id, relative_path, len, mtime_ns)` stamp for dev fast-path checks.
fn build_metadata_stamp(plugins: &[CollectedCorePlugin], compression_tag: &str) -> String {
    let mut stamp = String::new();
    let _ = writeln!(
        stamp,
        "{META_STAMP_VERSION}:{compression_tag}:{PLUGIN_PACKAGE_HASH_DOMAIN}"
    );
    for plugin in plugins {
        let _ = writeln!(stamp, "plugin\t{}", plugin.plugin_id);
        for file in &plugin.files {
            let _ = writeln!(
                stamp,
                "{}\t{}\t{}\t{}",
                plugin.plugin_id, file.relative_path, file.byte_len, file.mtime_ns
            );
        }
    }
    stamp
}

/// Inspects direct children of `directory`, emitting watch directives for files and queueing subdirectories.
fn collect_directory_entries(directory: &Path, pending: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };

    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let path = entry.path();
        if path.is_dir() {
            pending.push(path);
        } else {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}

/// Collects all runtime regular files inside a Core plugin directory sorted by normalized relative path.
fn collect_sorted_runtime_plugin_files(
    plugin_root: &Path,
) -> Result<Vec<CollectedRuntimeFile>, IoError> {
    let mut pending = vec![(String::new(), plugin_root.to_path_buf())];
    let mut collected = Vec::new();

    while let Some((prefix, current_directory)) = pending.pop() {
        println!("cargo:rerun-if-changed={}", current_directory.display());
        scan_runtime_plugin_level(&prefix, &current_directory, &mut pending, &mut collected)?;
    }

    collected.sort_unstable_by(|left, right| left.relative_path.cmp(&right.relative_path));
    for file in &collected {
        println!("cargo:rerun-if-changed={}", file.absolute_path.display());
    }
    Ok(collected)
}

/// Streams all Core plugin runtime files directly into one raw deflate stream without full-bundle buffering.
fn compress_plugins_streaming(
    plugins: &[CollectedCorePlugin],
    compression: Compression,
    expected_total_bytes: usize,
    stream_buffer: &mut [u8],
) -> Result<Vec<u8>, IoError> {
    let mut deflate_encoder = DeflateEncoder::new(Vec::new(), compression);
    let mut written_bytes: usize = 0;

    for plugin in plugins {
        for file in &plugin.files {
            let mut reader = File::open(&file.absolute_path)?;
            loop {
                let bytes_read = reader.read(stream_buffer)?;
                if bytes_read == 0 {
                    break;
                }
                if let Some(chunk) = stream_buffer.get(..bytes_read) {
                    deflate_encoder.write_all(chunk)?;
                }
                written_bytes = written_bytes
                    .checked_add(bytes_read)
                    .ok_or_else(|| IoError::other("Embedded Core plugin bundle size overflow"))?;
            }
        }
    }

    if written_bytes != expected_total_bytes {
        return Err(IoError::other(format!(
            "Core plugin bundle size changed during build (expected {expected_total_bytes}, compressed {written_bytes})"
        )));
    }
    deflate_encoder.finish()
}

/// Formats a non-negative integer literal with `_` thousands separators for Clippy compliance.
fn format_usize_literal(value: usize) -> String {
    let raw = value.to_string();
    let len = raw.len();
    let mut formatted = String::with_capacity(len + len / 3);
    for (index, ch) in raw.chars().enumerate() {
        if index > 0 && (len - index).is_multiple_of(3) {
            formatted.push('_');
        }
        formatted.push(ch);
    }
    formatted
}

/// Computes SHA-256 digests and embedded asset entries for all allowlisted Core plugins.
fn generate_core_plugin_artifacts() -> Result<(), IoError> {
    let output_directory = env::var("OUT_DIR").map_err(|_| IoError::other("OUT_DIR is unset"))?;
    let core_root = Path::new(CORE_PLUGINS_DIRECTORY);
    println!("cargo:rerun-if-changed={}", core_root.display());

    let mut plugins = Vec::with_capacity(ALLOWED_CORE_PLUGIN_IDS.len());
    for &plugin_id in ALLOWED_CORE_PLUGIN_IDS {
        let plugin_directory = core_root.join(plugin_id);
        let files = collect_sorted_runtime_plugin_files(&plugin_directory)?;
        plugins.push(CollectedCorePlugin { files, plugin_id });
    }

    let is_release_profile = is_release_or_dist_profile();
    let (compression_tag, compression) = select_bundle_compression(is_release_profile);
    let output_path = Path::new(&output_directory);
    let deflate_path = output_path.join("embedded_core_plugins.deflate");
    let stamp_path = output_path.join("embedded_core_plugins.digest");
    let meta_stamp_path = output_path.join("embedded_core_plugins.meta");
    let whitelist_path = output_path.join("core_plugin_whitelist.rs");
    let embedded_path = output_path.join("embedded_core_plugins.rs");
    let meta_stamp = build_metadata_stamp(&plugins, compression_tag);

    if !is_release_profile
        && deflate_path.is_file()
        && stamp_path.is_file()
        && whitelist_path.is_file()
        && embedded_path.is_file()
        && fs::read_to_string(&meta_stamp_path).is_ok_and(|existing| existing == meta_stamp)
    {
        return Ok(());
    }

    let mut whitelist_code =
        String::from("/// Compile-time allowlisted first-party Core plugin identifiers.\n");
    whitelist_code.push_str("#[cfg(test)]\n");
    whitelist_code.push_str("pub(crate) const CORE_PLUGIN_IDS: &[&str] = &[\n");
    for plugin_id in ALLOWED_CORE_PLUGIN_IDS {
        let _ = writeln!(whitelist_code, "    \"{plugin_id}\",");
    }
    whitelist_code.push_str("];\n\n");
    whitelist_code.push_str(
        "/// Compile-time pinned `(plugin_id, sha256_hex)` whitelist for verified Core plugins.\n",
    );
    whitelist_code.push_str("pub const CORE_PLUGIN_WHITELIST_ENTRIES: &[(&str, &str)] = &[\n");

    let mut embedded_entries = String::new();
    let mut bundle_hasher = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
    let mut uncompressed_bytes: usize = 0;
    let mut stream_buffer = vec![0_u8; STREAM_BUFFER_BYTES];

    for plugin in &plugins {
        let sha256 = hash_runtime_plugin_files_streaming(
            plugin.plugin_id,
            &plugin.files,
            &mut embedded_entries,
            &mut uncompressed_bytes,
            &mut stream_buffer,
        )?;
        bundle_hasher.add_entry(plugin.plugin_id, sha256.as_bytes());
        let _ = writeln!(
            whitelist_code,
            "    (\"{}\", \"{sha256}\"),",
            plugin.plugin_id
        );
    }
    whitelist_code.push_str("];\n");

    let bundle_digest = bundle_hasher.finalize_hex();
    let expected_stamp = format!("{bundle_digest}:{compression_tag}\n");
    let cache_valid = deflate_path.is_file()
        && fs::read_to_string(&stamp_path).is_ok_and(|existing| existing == expected_stamp);
    if !cache_valid {
        let compressed_bundle = compress_plugins_streaming(
            &plugins,
            compression,
            uncompressed_bytes,
            &mut stream_buffer,
        )?;
        write_bytes_if_changed(&deflate_path, &compressed_bundle)?;
        write_bytes_if_changed(&stamp_path, expected_stamp.as_bytes())?;
    }

    let mut embedded_code = String::from(
        "/// Canonical SHA-256 digest covering all compile-time embedded Core plugin packages.\n",
    );
    let _ = writeln!(
        embedded_code,
        "pub const EMBEDDED_CORE_PLUGINS_DIGEST: &str = \"{bundle_digest}\";"
    );
    embedded_code.push_str(
        "\n/// Total uncompressed byte length of the solid deflate Core plugin bundle.\n",
    );
    let formatted_total = format_usize_literal(uncompressed_bytes);
    let _ = writeln!(
        embedded_code,
        "pub const EMBEDDED_CORE_PLUGINS_UNCOMPRESSED_BYTES: usize = {formatted_total};"
    );
    embedded_code.push_str(
        "\n/// Raw deflate stream packing all verified Core plugin runtime files in manifest order.\n",
    );
    embedded_code.push_str(
        "pub const EMBEDDED_CORE_PLUGINS_DEFLATE: &[u8] = include_bytes!(concat!(env!(\"OUT_DIR\"), \"/embedded_core_plugins.deflate\"));\n",
    );
    embedded_code
        .push_str("\n/// Compile-time embedded runtime asset index for verified Core plugins.\n");
    embedded_code
        .push_str("pub const EMBEDDED_CORE_PLUGIN_FILES: &[EmbeddedCorePluginFile] = &[\n");
    embedded_code.push_str(&embedded_entries);
    embedded_code.push_str("];\n");

    write_bytes_if_changed(&whitelist_path, whitelist_code.as_bytes())?;
    write_bytes_if_changed(&embedded_path, embedded_code.as_bytes())?;
    write_bytes_if_changed(&meta_stamp_path, meta_stamp.as_bytes())
}

/// Returns true when `file_name` ends with `.nomp` (case-insensitive) and has a non-empty stem.
fn has_nomp_extension(file_name: &str) -> bool {
    let bytes = file_name.as_bytes();
    bytes.len() > 5
        && bytes
            .get(bytes.len() - 5..)
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case(b".nomp"))
}

/// Stream-hashes pre-collected runtime plugin files with canonical framing and zero full-bundle RAM buffer.
fn hash_runtime_plugin_files_streaming(
    plugin_id: &str,
    files: &[CollectedRuntimeFile],
    embedded_entries: &mut String,
    uncompressed_bytes: &mut usize,
    stream_buffer: &mut [u8],
) -> Result<String, IoError> {
    let mut hasher = Sha256::new();
    hasher.update(PLUGIN_PACKAGE_HASH_DOMAIN.as_bytes());
    hasher.update(b"\n");

    for file in files {
        let byte_len = stream_file_into_canonical_hasher(
            &file.relative_path,
            &file.absolute_path,
            &mut hasher,
            stream_buffer,
        )?;
        *uncompressed_bytes = uncompressed_bytes
            .checked_add(byte_len)
            .ok_or_else(|| IoError::other("Embedded Core plugin bundle size overflow"))?;
        append_embedded_file_entry(embedded_entries, plugin_id, &file.relative_path, byte_len)?;
    }

    Ok(hasher.finalize_hex())
}

/// Returns true when the active Cargo profile requires unconditional release-grade hashing and compression.
fn is_release_or_dist_profile() -> bool {
    matches!(env::var("PROFILE").as_deref(), Ok("release" | "dist"))
}

/// Returns true when `relative_path` is safe to interpolate into a generated Rust string literal.
fn is_safe_embedded_literal_path(relative_path: &str) -> bool {
    !relative_path.is_empty()
        && !relative_path.contains('"')
        && !relative_path.contains('\\')
        && !relative_path
            .bytes()
            .any(|byte| byte < 0x20 || byte == 0x7F)
}

/// Runs Tauri build code generation, asset watchers, and Core plugin whitelist/bundle generation.
fn main() {
    println!("cargo:rerun-if-env-changed=PROFILE");
    if env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some() {
        watch_directory_tree(Path::new(FRONTEND_DIRECTORY));
    }
    if let Err(error) = generate_core_plugin_artifacts() {
        eprintln!("Failed to generate Core plugin whitelist and embedded bundle: {error}");
        process::exit(1);
    }
    tauri_build::build();
}

/// Inspects one directory entry inside a Core plugin folder and queues subdirectories or files.
fn process_runtime_plugin_entry(
    entry: &DirEntry,
    prefix: &str,
    pending: &mut Vec<(String, PathBuf)>,
    collected: &mut Vec<CollectedRuntimeFile>,
) -> Result<(), IoError> {
    let file_type = entry.file_type()?;
    if file_type.is_symlink() {
        return Ok(());
    }
    let file_name = entry.file_name();
    let Some(entry_name) = file_name.to_str() else {
        return Ok(());
    };
    if entry_name.starts_with('.') {
        return Ok(());
    }
    if prefix.is_empty() && PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS.contains(&entry_name) {
        return Ok(());
    }
    let relative = if prefix.is_empty() {
        entry_name.to_owned()
    } else {
        format!("{prefix}/{entry_name}")
    };
    if file_type.is_dir() {
        pending.push((relative, entry.path()));
    } else if file_type.is_file() && !has_nomp_extension(entry_name) {
        let absolute_path = entry.path();
        let metadata = entry.metadata()?;
        let mtime_ns = metadata
            .modified()
            .ok()
            .and_then(|timestamp| timestamp.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |duration| duration.as_nanos());
        collected.push(CollectedRuntimeFile {
            absolute_path,
            byte_len: metadata.len(),
            mtime_ns,
            relative_path: relative,
        });
    }
    Ok(())
}

/// Scans one directory level of a Core plugin folder, excluding dev directories, hidden files, and symlinks.
fn scan_runtime_plugin_level(
    prefix: &str,
    directory: &Path,
    pending: &mut Vec<(String, PathBuf)>,
    collected: &mut Vec<CollectedRuntimeFile>,
) -> Result<(), IoError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        process_runtime_plugin_entry(&entry, prefix, pending, collected)?;
    }
    Ok(())
}

/// Selects `Compression::best()` for release/dist artifacts and `Compression::fast()` for dev/test builds.
fn select_bundle_compression(is_release_profile: bool) -> (&'static str, Compression) {
    if is_release_profile {
        ("best", Compression::best())
    } else {
        ("fast", Compression::fast())
    }
}

/// Streams one regular file into `hasher` using exact `CanonicalDigestHasher` length-prefixed framing.
fn stream_file_into_canonical_hasher(
    relative_path: &str,
    absolute_path: &Path,
    hasher: &mut Sha256,
    stream_buffer: &mut [u8],
) -> Result<usize, IoError> {
    let mut reader = File::open(absolute_path)?;
    let expected_len = reader.metadata()?.len();
    hasher.update(relative_path.as_bytes());
    hasher.update(&[0]);
    hasher.update(&expected_len.to_be_bytes());

    let mut total_read: u64 = 0;
    loop {
        let bytes_read = reader.read(stream_buffer)?;
        if bytes_read == 0 {
            break;
        }
        if let Some(chunk) = stream_buffer.get(..bytes_read) {
            hasher.update(chunk);
        }
        total_read = total_read
            .checked_add(u64::try_from(bytes_read).unwrap_or(u64::MAX))
            .ok_or_else(|| IoError::other("Core plugin file byte counter overflow"))?;
    }

    if total_read != expected_len {
        return Err(IoError::other(format!(
            "Core plugin file `{relative_path}` size changed while hashing (expected {expected_len}, read {total_read})"
        )));
    }
    usize::try_from(total_read)
        .map_err(|_| IoError::other("Core plugin file exceeds addressable usize length"))
}

/// Emits `cargo:rerun-if-changed` directives for a directory tree using an explicit stack.
fn watch_directory_tree(root: &Path) {
    let mut pending = vec![root.to_path_buf()];

    while let Some(directory) = pending.pop() {
        println!("cargo:rerun-if-changed={}", directory.display());
        collect_directory_entries(&directory, &mut pending);
    }
}

/// Writes `contents` to `target_file` only when the existing file differs or is absent.
fn write_bytes_if_changed(target_file: &Path, contents: &[u8]) -> Result<(), IoError> {
    if let Ok(existing) = fs::read(target_file) {
        if existing == contents {
            return Ok(());
        }
    }
    fs::write(target_file, contents)
}
