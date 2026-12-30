// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure-Rust streaming `.tar`, `.tar.gz`, and `.tgz` extractor supporting POSIX USTAR,
//! GNU `LongName` (`'L'`), and PAX (`'x'`/`'g'`) headers with strict checksum and anti-bomb limits.

use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom, Write};

use flate2::read::MultiGzDecoder;

use crate::error::IpcError;

use super::archive_staging::ExtractionStagingSink;
use super::shared::{check_not_cancelled, MapSystemFsIo};

/// Maximum payload size accepted for TAR extended metadata headers (`'x'`, `'g'`, `'L'`, `'K'`)
/// or skipped non-regular entries (16 KiB).
const MAX_TAR_EXTENDED_HEADER_BYTES: u64 = 16 * 1024;

/// Maximum trailing decompressed bytes permitted after a TAR all-zero EOF block when verifying
/// gzip trailers (64 KiB, blocking multi-gigabyte zero-tail gzip bombs).
const MAX_TAR_TRAILER_BYTES: u64 = 64 * 1024;

/// Minimum byte length of a valid RFC 1952 gzip member (10-byte header + 8-byte trailer).
const MIN_GZIP_MEMBER_BYTES: u64 = 18;

/// Fixed 512-byte POSIX TAR header block size.
const TAR_BLOCK_BYTES: usize = 512;

/// State of optional PAX and GNU extended metadata applying to the next TAR entry only.
#[derive(Default)]
struct PendingTarMetadata {
    gnu_long_name: Option<String>,
    pax_path: Option<String>,
    pax_size: Option<u64>,
}

impl PendingTarMetadata {
    /// Returns true when any extended header was parsed without a following target entry.
    const fn has_pending(&self) -> bool {
        self.gnu_long_name.is_some() || self.pax_path.is_some() || self.pax_size.is_some()
    }
}

/// Streams a `.tar` or gzipped `.tar.gz`/`.tgz` archive from `file` into `sink`.
///
/// # Errors
///
/// Returns [`IpcError`] on corrupt headers/checksums, gzip errors, Zip-Slip paths, cap overflows,
/// cancellation, or I/O failures.
pub(super) fn extract_tar_to_staging(
    file: &mut File,
    file_length: u64,
    compressed_gzip: bool,
    sink: &mut ExtractionStagingSink<'_>,
) -> Result<(), IpcError> {
    file.seek(SeekFrom::Start(0)).map_sysfs_io()?;
    if compressed_gzip {
        if file_length < MIN_GZIP_MEMBER_BYTES {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let mut magic = [0_u8; 2];
        file.read_exact(&mut magic).map_sysfs_io()?;
        if magic != [0x1F, 0x8B] {
            return Err(IpcError::SystemFsOperationFailed);
        }
        file.seek(SeekFrom::Start(0)).map_sysfs_io()?;
    }
    let limited = BufReader::new(file.take(file_length));
    if compressed_gzip {
        let mut decoder = MultiGzDecoder::new(limited);
        extract_tar_stream(&mut decoder, true, sink)
    } else {
        let mut reader = limited;
        extract_tar_stream(&mut reader, false, sink)
    }
}

/// Decodes USTAR `prefix` + `name` fields from a 512-byte TAR header as UTF-8.
fn decode_ustar_name(header: &[u8; TAR_BLOCK_BYTES]) -> Result<String, IpcError> {
    let raw_name = trim_nul_cstr(&header[0..100]);
    let name = std::str::from_utf8(raw_name).map_err(|_| IpcError::SystemFsInvalidPath)?;
    let is_ustar = &header[257..263] == b"ustar\0" || &header[257..263] == b"ustar ";
    if is_ustar {
        let raw_prefix = trim_nul_cstr(&header[345..500]);
        if !raw_prefix.is_empty() {
            let prefix =
                std::str::from_utf8(raw_prefix).map_err(|_| IpcError::SystemFsInvalidPath)?;
            return Ok(format!("{prefix}/{name}"));
        }
    }
    Ok(name.to_owned())
}

/// Drains and verifies the trailing gzip stream after the TAR all-zero EOF block within
/// [`MAX_TAR_TRAILER_BYTES`].
fn drain_bounded_gzip_trailer<R: Read>(
    reader: &mut R,
    sink: &mut ExtractionStagingSink<'_>,
) -> Result<(), IpcError> {
    let cancel_flag = sink.cancel_flag();
    let scratch = sink.scratch_buffer_mut();
    let mut drained = 0_u64;

    loop {
        check_not_cancelled(cancel_flag)?;
        let count = reader.read(scratch).map_sysfs_io()?;
        if count == 0 {
            return Ok(());
        }
        let count_u64 = u64::try_from(count).map_err(|_| IpcError::SystemFsOperationFailed)?;
        drained = drained
            .checked_add(count_u64)
            .ok_or(IpcError::SystemFsOperationFailed)?;
        if drained > MAX_TAR_TRAILER_BYTES {
            return Err(IpcError::SystemFsOperationFailed);
        }
    }
}

/// Extracts entries sequentially from a decoded TAR byte stream into `sink`.
fn extract_tar_stream<R: Read>(
    reader: &mut R,
    verify_gzip_trailer: bool,
    sink: &mut ExtractionStagingSink<'_>,
) -> Result<(), IpcError> {
    let max_metadata_headers = sink.max_entries().saturating_mul(2);
    let mut metadata_headers_seen = 0_usize;
    let mut pending = PendingTarMetadata::default();
    let mut header = [0_u8; TAR_BLOCK_BYTES];

    loop {
        check_not_cancelled(sink.cancel_flag())?;
        if !read_tar_header_block(reader, &mut header)? {
            if pending.has_pending() {
                return Err(IpcError::SystemFsOperationFailed);
            }
            break;
        }
        if header.iter().all(|&byte| byte == 0) {
            if pending.has_pending() {
                return Err(IpcError::SystemFsOperationFailed);
            }
            if verify_gzip_trailer {
                drain_bounded_gzip_trailer(reader, sink)?;
            }
            break;
        }

        verify_tar_checksum(&header)?;
        let header_size = parse_tar_size(&header[124..136])?;
        let typeflag = header[156];

        if matches!(typeflag, b'x' | b'g' | b'L' | b'K') {
            metadata_headers_seen = metadata_headers_seen.saturating_add(1);
            if metadata_headers_seen > max_metadata_headers {
                return Err(IpcError::SystemFsOperationFailed);
            }
            process_tar_metadata_header(reader, typeflag, header_size, &mut pending)?;
            continue;
        }

        let pax_path = pending.pax_path.take();
        let gnu_name = pending.gnu_long_name.take();
        let pax_size = pending.pax_size.take();
        let entry_name = match pax_path.or(gnu_name) {
            Some(override_name) => override_name,
            None => decode_ustar_name(&header)?,
        };
        let entry_size = pax_size.unwrap_or(header_size);

        match typeflag {
            b'5' => {
                if entry_size != 0 {
                    return Err(IpcError::SystemFsOperationFailed);
                }
                sink.record_directory(&entry_name)?;
            }
            b'0' | b'\0' => {
                if entry_name.ends_with('/') && entry_size == 0 {
                    sink.record_directory(&entry_name)?;
                } else {
                    stream_tar_regular_file(reader, &entry_name, entry_size, sink)?;
                }
            }
            _ => {
                if entry_size > MAX_TAR_EXTENDED_HEADER_BYTES {
                    return Err(IpcError::SystemFsOperationFailed);
                }
                skip_tar_payload_and_padding(reader, entry_size, sink)?;
                sink.record_skipped_entry(&entry_name)?;
            }
        }
    }
    Ok(())
}

/// Parses PAX extended header records (`<len> <key>=<value>\n`) extracting `path` and `size`.
fn parse_pax_records(payload: &[u8], pending: &mut PendingTarMetadata) -> Result<(), IpcError> {
    let mut cursor = 0_usize;
    while cursor < payload.len() {
        let remaining = &payload[cursor..];
        let Some(space_rel) = remaining.iter().position(|&byte| byte == b' ') else {
            return Err(IpcError::SystemFsOperationFailed);
        };
        let len_text = std::str::from_utf8(&remaining[..space_rel])
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        let record_len: usize = len_text
            .parse()
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        let record_end = cursor
            .checked_add(record_len)
            .ok_or(IpcError::SystemFsOperationFailed)?;
        if record_len <= space_rel + 2 || record_end > payload.len() {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let record = &payload[cursor..record_end];
        if record.last().copied() != Some(b'\n') {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let body = &record[space_rel + 1..record_len - 1];
        if let Some(equals_pos) = body.iter().position(|&byte| byte == b'=') {
            let key = &body[..equals_pos];
            let value = &body[equals_pos + 1..];
            if key == b"path" {
                let path_text =
                    std::str::from_utf8(value).map_err(|_| IpcError::SystemFsInvalidPath)?;
                pending.pax_path = Some(path_text.to_owned());
            } else if key == b"size" {
                let size_text =
                    std::str::from_utf8(value).map_err(|_| IpcError::SystemFsOperationFailed)?;
                let parsed_size: u64 = size_text
                    .parse()
                    .map_err(|_| IpcError::SystemFsOperationFailed)?;
                pending.pax_size = Some(parsed_size);
            }
        }
        cursor = cursor.saturating_add(record_len);
    }
    Ok(())
}

/// Parses an ASCII octal TAR header field (`chksum` or `size`) without heap allocation.
fn parse_tar_octal(field: &[u8]) -> Result<u64, IpcError> {
    let text = std::str::from_utf8(trim_nul_cstr(field))
        .map_err(|_| IpcError::SystemFsOperationFailed)?
        .trim();
    if text.is_empty() {
        return Ok(0);
    }
    let mut value = 0_u64;
    for byte in text.bytes() {
        if !(b'0'..=b'7').contains(&byte) {
            return Err(IpcError::SystemFsOperationFailed);
        }
        value = value
            .checked_mul(8)
            .and_then(|acc| acc.checked_add(u64::from(byte - b'0')))
            .ok_or(IpcError::SystemFsOperationFailed)?;
    }
    Ok(value)
}

/// Parses the TAR 12-byte `size` field (detecting GNU base-256 `u64` overflows cleanly).
fn parse_tar_size(field: &[u8]) -> Result<u64, IpcError> {
    if let Some(&first_byte) = field.first() {
        if (first_byte & 0x80) != 0 {
            // GNU base-256 extension; reject negative or > 64-bit values cleanly.
            if (first_byte & 0x40) != 0 {
                return Err(IpcError::SystemFsOperationFailed);
            }
            let mut value = u64::from(first_byte & 0x7F);
            for &byte in &field[1..] {
                value = value
                    .checked_mul(256)
                    .and_then(|shifted| shifted.checked_add(u64::from(byte)))
                    .ok_or(IpcError::SystemFsOperationFailed)?;
            }
            return Ok(value);
        }
    }
    parse_tar_octal(field)
}

/// Reads and parses a bounded PAX (`'x'`, `'g'`) or GNU (`'L'`, `'K'`) extended metadata block.
fn process_tar_metadata_header<R: Read>(
    reader: &mut R,
    typeflag: u8,
    size: u64,
    pending: &mut PendingTarMetadata,
) -> Result<(), IpcError> {
    if size > MAX_TAR_EXTENDED_HEADER_BYTES {
        return Err(IpcError::SystemFsOperationFailed);
    }
    let payload_len = usize::try_from(size).map_err(|_| IpcError::SystemFsOperationFailed)?;
    let mut payload = vec![0_u8; payload_len];
    reader.read_exact(&mut payload).map_sysfs_io()?;
    let padding_len = tar_padding_bytes(size);
    if padding_len > 0 {
        let mut padding = [0_u8; TAR_BLOCK_BYTES];
        reader
            .read_exact(&mut padding[..padding_len])
            .map_sysfs_io()?;
    }

    match typeflag {
        b'x' => parse_pax_records(&payload, pending)?,
        b'L' => {
            let trimmed = trim_nul_cstr(&payload);
            let long_name =
                std::str::from_utf8(trimmed).map_err(|_| IpcError::SystemFsInvalidPath)?;
            pending.gnu_long_name = Some(long_name.to_owned());
        }
        _ => {}
    }
    Ok(())
}

/// Reads one 512-byte TAR header block, returning `Ok(false)` only on a clean zero-byte EOF.
fn read_tar_header_block<R: Read>(
    reader: &mut R,
    header: &mut [u8; TAR_BLOCK_BYTES],
) -> Result<bool, IpcError> {
    let mut read_total = 0_usize;
    while read_total < TAR_BLOCK_BYTES {
        let count = reader.read(&mut header[read_total..]).map_sysfs_io()?;
        if count == 0 {
            return if read_total == 0 {
                Ok(false)
            } else {
                Err(IpcError::SystemFsOperationFailed)
            };
        }
        read_total = read_total.saturating_add(count);
    }
    Ok(true)
}

/// Skips `payload_size` bytes plus trailing 512-byte alignment padding from `reader`.
fn skip_tar_payload_and_padding<R: Read>(
    reader: &mut R,
    payload_size: u64,
    sink: &mut ExtractionStagingSink<'_>,
) -> Result<(), IpcError> {
    let total_skip = payload_size
        .checked_add(u64::try_from(tar_padding_bytes(payload_size)).unwrap_or(0))
        .ok_or(IpcError::SystemFsOperationFailed)?;
    let cancel_flag = sink.cancel_flag();
    let scratch = sink.scratch_buffer_mut();
    let scratch_len = u64::try_from(scratch.len()).unwrap_or(1);
    let mut remaining = total_skip;

    while remaining > 0 {
        check_not_cancelled(cancel_flag)?;
        let chunk_len = usize::try_from(remaining.min(scratch_len)).unwrap_or(0);
        let count = reader.read(&mut scratch[..chunk_len]).map_sysfs_io()?;
        if count == 0 {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let count_u64 = u64::try_from(count).map_err(|_| IpcError::SystemFsOperationFailed)?;
        remaining = remaining.saturating_sub(count_u64);
    }
    Ok(())
}

/// Streams exactly `entry_size` bytes of a TAR regular file into `sink` and consumes 512-byte padding.
fn stream_tar_regular_file<R: Read>(
    reader: &mut R,
    entry_name: &str,
    entry_size: u64,
    sink: &mut ExtractionStagingSink<'_>,
) -> Result<(), IpcError> {
    if entry_size > sink.remaining_byte_budget() {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let mut output_file = sink.create_staged_file(entry_name)?;
    let cancel_flag = sink.cancel_flag();
    let scratch = sink.scratch_buffer_mut();
    let scratch_len = u64::try_from(scratch.len()).unwrap_or(1);
    let mut remaining = entry_size;

    while remaining > 0 {
        check_not_cancelled(cancel_flag)?;
        let chunk_len = usize::try_from(remaining.min(scratch_len)).unwrap_or(0);
        let count = reader.read(&mut scratch[..chunk_len]).map_sysfs_io()?;
        if count == 0 {
            return Err(IpcError::SystemFsOperationFailed);
        }
        output_file.write_all(&scratch[..count]).map_sysfs_io()?;
        let count_u64 = u64::try_from(count).map_err(|_| IpcError::SystemFsOperationFailed)?;
        remaining = remaining.saturating_sub(count_u64);
    }

    let padding_len = tar_padding_bytes(entry_size);
    if padding_len > 0 {
        let mut padding = [0_u8; TAR_BLOCK_BYTES];
        reader
            .read_exact(&mut padding[..padding_len])
            .map_sysfs_io()?;
    }

    output_file.flush().map_sysfs_io()?;
    drop(output_file);
    sink.commit_file_bytes(entry_size)
}

/// Returns the 512-byte TAR block alignment padding needed after `size` payload bytes.
fn tar_padding_bytes(size: u64) -> usize {
    let remainder = usize::try_from(size % 512).unwrap_or(0);
    if remainder == 0 {
        0
    } else {
        TAR_BLOCK_BYTES - remainder
    }
}

/// Slices a NUL-terminated TAR byte field up to the first NUL byte.
fn trim_nul_cstr(field: &[u8]) -> &[u8] {
    match field.iter().position(|&byte| byte == 0) {
        Some(index) => &field[..index],
        None => field,
    }
}

/// Verifies the POSIX unsigned header checksum stored in `header[148..156]`.
fn verify_tar_checksum(header: &[u8; TAR_BLOCK_BYTES]) -> Result<(), IpcError> {
    let expected = parse_tar_octal(&header[148..156])?;
    let mut computed = 0_u64;
    for (index, &byte) in header.iter().enumerate() {
        let value = if (148..156).contains(&index) {
            b' '
        } else {
            byte
        };
        computed = computed.saturating_add(u64::from(value));
    }
    if computed != expected {
        return Err(IpcError::SystemFsOperationFailed);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use flate2::write::GzEncoder;
    use flate2::Compression;

    use super::*;

    static TAR_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_tar_test_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let seq = TAR_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-tar-extract-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        root
    }

    fn run_tar_into_staging(
        archive_bytes: &[u8],
        compressed_gzip: bool,
        staging_dir: &Path,
        max_entries: usize,
        max_bytes: u64,
    ) -> Result<crate::system_fs::archive_staging::StagedExtractionSummary, IpcError> {
        let tar_path = staging_dir.with_extension("tar");
        fs::write(&tar_path, archive_bytes).expect("write tar");
        let mut file = File::open(&tar_path).expect("open tar");
        let len = file.metadata().expect("metadata").len();
        let cancel = AtomicBool::new(false);
        let mut sink = ExtractionStagingSink::new(
            staging_dir.to_path_buf(),
            staging_dir.to_string_lossy().len(),
            max_entries,
            max_bytes,
            &cancel,
        );
        extract_tar_to_staging(&mut file, len, compressed_gzip, &mut sink)?;
        Ok(sink.into_summary())
    }

    fn write_octal(field: &mut [u8], value: u64) {
        let width = field.len().saturating_sub(1);
        let formatted = format!("{value:0width$o}");
        let bytes = formatted.as_bytes();
        let start = bytes.len().saturating_sub(width);
        let slice = &bytes[start..];
        field[..slice.len()].copy_from_slice(slice);
        field[slice.len()] = 0;
    }

    fn build_tar_block(name: &str, typeflag: u8, payload: &[u8]) -> Vec<u8> {
        let mut header = [0_u8; 512];
        let name_bytes = name.as_bytes();
        let name_len = name_bytes.len().min(100);
        header[..name_len].copy_from_slice(&name_bytes[..name_len]);
        write_octal(&mut header[100..108], 0o644);
        write_octal(&mut header[108..116], 0);
        write_octal(&mut header[116..124], 0);
        write_octal(
            &mut header[124..136],
            u64::try_from(payload.len()).expect("u64 len"),
        );
        write_octal(&mut header[136..148], 0);
        header[148..156].fill(b' ');
        header[156] = typeflag;
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");
        let checksum: u64 = header.iter().map(|&byte| u64::from(byte)).sum();
        write_octal(&mut header[148..155], checksum);
        header[155] = b' ';

        let mut out = Vec::from(header);
        out.extend_from_slice(payload);
        let padding = tar_padding_bytes(u64::try_from(payload.len()).expect("u64 len"));
        out.extend(std::iter::repeat_n(0_u8, padding));
        out
    }

    fn encode_pax_record(key: &str, value: &str) -> Vec<u8> {
        let body = format!(" {key}={value}\n");
        let mut total = body.len() + 1;
        loop {
            let candidate = format!("{total}{body}");
            if candidate.len() == total {
                return candidate.into_bytes();
            }
            total = candidate.len();
        }
    }

    #[test]
    fn tar_extract_handles_leading_dot_slash_pax_gnu_longname_and_skips_links() {
        let root = unique_tar_test_dir("pax-gnu");
        let out_dir = root.join("out");
        fs::create_dir_all(&out_dir).expect("create out");

        let mut tar_bytes = Vec::new();
        // Root `./` directory no-op + global PAX comment header (like `git archive`).
        tar_bytes.extend(build_tar_block("./", b'5', b""));
        let global_pax = encode_pax_record("comment", "abcdef123456");
        tar_bytes.extend(build_tar_block("pax_global_header", b'g', &global_pax));

        // PAX extended path > 100 bytes.
        let pax_long_path = format!("pax/{}/report.txt", "p".repeat(120));
        let pax_payload = encode_pax_record("path", &pax_long_path);
        tar_bytes.extend(build_tar_block("PaxHeader/report", b'x', &pax_payload));
        tar_bytes.extend(build_tar_block("truncated", b'0', b"pax body"));

        // GNU LongName (`'L'`) > 100 bytes.
        let gnu_long_path = format!("gnu/{}/notes.txt", "g".repeat(120));
        let mut gnu_payload = gnu_long_path.as_bytes().to_vec();
        gnu_payload.push(0);
        tar_bytes.extend(build_tar_block("././@LongLink", b'L', &gnu_payload));
        tar_bytes.extend(build_tar_block("truncated", b'0', b"gnu body"));

        // Symlink and hardlink safely skipped without materializing on disk.
        tar_bytes.extend(build_tar_block("./links/sym", b'2', b""));
        tar_bytes.extend(build_tar_block("./links/hard", b'1', b""));
        tar_bytes.extend([0_u8; 1024]);

        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&tar_bytes).expect("encode tar.gz");
        let gz_bytes = encoder.finish().expect("finish gz");

        let result = run_tar_into_staging(&gz_bytes, true, &out_dir, 100, 1024 * 1024)
            .expect("extract extended tar.gz");
        assert_eq!(result.staged_files, 2);
        assert_eq!(result.skipped_entries, 2);
        assert_eq!(
            fs::read_to_string(out_dir.join(&pax_long_path)).expect("read pax file"),
            "pax body"
        );
        assert_eq!(
            fs::read_to_string(out_dir.join(&gnu_long_path)).expect("read gnu file"),
            "gnu body"
        );
        assert!(fs::symlink_metadata(out_dir.join("links/sym")).is_err());
        assert!(fs::symlink_metadata(out_dir.join("links/hard")).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn tar_extract_rejects_bad_checksum_zero_tail_bomb_and_zip_slip() {
        let root = unique_tar_test_dir("security");

        // 1. Corrupt header checksum fails cleanly.
        let bad_dir = root.join("bad");
        fs::create_dir_all(&bad_dir).expect("create bad dir");
        let mut bad_tar = build_tar_block("valid.txt", b'0', b"ok");
        bad_tar[150] = b'9';
        bad_tar.extend([0_u8; 1024]);
        assert!(matches!(
            run_tar_into_staging(&bad_tar, false, &bad_dir, 100, 1024 * 1024),
            Err(IpcError::SystemFsOperationFailed)
        ));

        // 2. Trailing zero-tail gzip bomb exceeding MAX_TAR_TRAILER_BYTES fails cleanly.
        let bomb_dir = root.join("bomb");
        fs::create_dir_all(&bomb_dir).expect("create bomb dir");
        let mut bomb_tar = build_tar_block("tiny.txt", b'0', b"hi");
        bomb_tar.extend(std::iter::repeat_n(0_u8, 128 * 1024));
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&bomb_tar).expect("encode bomb");
        let bomb_gz = encoder.finish().expect("finish bomb");
        assert!(matches!(
            run_tar_into_staging(&bomb_gz, true, &bomb_dir, 100, 1024 * 1024),
            Err(IpcError::SystemFsOperationFailed)
        ));

        // 3. Zip-Slip in TAR fails with SystemFsInvalidPath and does not escape.
        let slip_dir = root.join("slip");
        fs::create_dir_all(&slip_dir).expect("create slip dir");
        let mut slip_tar = build_tar_block("ok.txt", b'0', b"ok");
        slip_tar.extend(build_tar_block("../escape.txt", b'0', b"pwn"));
        slip_tar.extend([0_u8; 1024]);
        assert!(matches!(
            run_tar_into_staging(&slip_tar, false, &slip_dir, 100, 1024 * 1024),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(fs::symlink_metadata(root.join("escape.txt")).is_err());

        // 4. Empty 0-byte .tar.gz and oversized GNU base-256 (> u64::MAX) sizes must fail cleanly.
        let empty_gz_dir = root.join("empty-gz");
        fs::create_dir_all(&empty_gz_dir).expect("create empty-gz dir");
        assert!(matches!(
            run_tar_into_staging(b"", true, &empty_gz_dir, 100, 1024 * 1024),
            Err(IpcError::SystemFsOperationFailed)
        ));

        let mut overflowing_base256 = [0_u8; 12];
        overflowing_base256[0] = 0x80;
        overflowing_base256[3] = 0x01; // 2^64
        overflowing_base256[11] = 0x0A; // + 10
        assert!(
            matches!(
                parse_tar_size(&overflowing_base256),
                Err(IpcError::SystemFsOperationFailed)
            ),
            "GNU base-256 size >= 2^64 must reject overflow instead of wrapping"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
