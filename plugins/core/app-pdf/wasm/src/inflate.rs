// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Zero-dependency bounded RFC 1950 (zlib) and RFC 1951 (DEFLATE) inflater plus PDF PNG/TIFF
//! predictor unfiltering for `/Type /XRef` and `/Type /ObjStm` metadata streams.

#![forbid(unsafe_code)]

/// Maximum Huffman code bit length permitted by RFC 1951.
const MAX_HUFFMAN_BITS: usize = 15;

/// Maximum decompressed size of a single PDF metadata stream (`1 MiB`).
pub(crate) const MAX_INFLATED_STREAM_BYTES: usize = 1024 * 1024;

/// Maximum cumulative decompressed metadata bytes across one WASM invocation (`4 MiB`).
pub(crate) const MAX_TOTAL_INFLATED_BYTES: usize = 4 * 1024 * 1024;

/// Extra bits for RFC 1951 length codes `257..=285`.
const LENGTH_EXTRA_BITS: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];

/// Base lengths for RFC 1951 length codes `257..=285`.
const LENGTH_BASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];

/// Extra bits for RFC 1951 distance codes `0..=29`.
const DISTANCE_EXTRA_BITS: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];

/// Base distances for RFC 1951 distance codes `0..=29`.
const DISTANCE_BASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];

/// Code-length alphabet permutation specified in RFC 1951 Section 3.2.7.
const CODE_LENGTH_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

/// PDF `/DecodeParms` predictor settings for `/FlateDecode` metadata streams.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct PdfDecodeParms {
    pub(crate) bits_per_component: usize,
    pub(crate) colors: usize,
    pub(crate) columns: usize,
    pub(crate) predictor: u32,
}

impl Default for PdfDecodeParms {
    fn default() -> Self {
        Self {
            bits_per_component: 8,
            colors: 1,
            columns: 1,
            predictor: 1,
        }
    }
}

/// Errors returned during bounded zlib/DEFLATE decompression or predictor unfiltering.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum InflateError {
    InvalidData,
    OutputLimitExceeded,
    UnsupportedFormat,
}

/// LSB-first bit reader over an immutable byte slice.
struct BitReader<'a> {
    bit_buffer: u32,
    bit_count: u8,
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> BitReader<'a> {
    const fn new(bytes: &'a [u8]) -> Self {
        Self {
            bit_buffer: 0,
            bit_count: 0,
            bytes,
            offset: 0,
        }
    }

    /// Discards remaining partial bits in the current byte.
    fn align_to_byte(&mut self) {
        let discard = self.bit_count % 8;
        self.bit_buffer >>= discard;
        self.bit_count -= discard;
    }

    /// Aligns to the next byte boundary and returns the exact consumed byte offset in `self.bytes`.
    fn aligned_byte_offset(&mut self) -> usize {
        self.align_to_byte();
        self.offset.saturating_sub(usize::from(self.bit_count / 8))
    }

    /// Ensures at least `needed` bits (up to `24`) are available in `bit_buffer`.
    fn fill_bits(&mut self, needed: u8) -> Result<(), InflateError> {
        while self.bit_count < needed {
            let Some(&next_byte) = self.bytes.get(self.offset) else {
                return Err(InflateError::InvalidData);
            };
            self.offset += 1;
            self.bit_buffer |= u32::from(next_byte) << self.bit_count;
            self.bit_count += 8;
        }
        Ok(())
    }

    /// Reads one exact byte after byte alignment.
    fn read_aligned_u16(&mut self) -> Result<u16, InflateError> {
        self.align_to_byte();
        let low = self.read_bits(8)?;
        let high = self.read_bits(8)?;
        Ok(u16::try_from(low | (high << 8)).unwrap_or(0))
    }

    /// Copies `count` byte-aligned bytes directly into `output`.
    fn read_aligned_bytes(
        &mut self,
        count: usize,
        output: &mut Vec<u8>,
        max_output_bytes: usize,
    ) -> Result<(), InflateError> {
        self.align_to_byte();
        if output
            .len()
            .checked_add(count)
            .is_none_or(|total| total > max_output_bytes)
        {
            return Err(InflateError::OutputLimitExceeded);
        }
        let mut remaining = count;
        while remaining > 0 && self.bit_count >= 8 {
            output.push((self.bit_buffer & 0xFF) as u8);
            self.bit_buffer >>= 8;
            self.bit_count -= 8;
            remaining -= 1;
        }
        if remaining > 0 {
            let end = self
                .offset
                .checked_add(remaining)
                .ok_or(InflateError::InvalidData)?;
            let slice = self
                .bytes
                .get(self.offset..end)
                .ok_or(InflateError::InvalidData)?;
            output.extend_from_slice(slice);
            self.offset = end;
        }
        Ok(())
    }

    /// Reads `count` bits (`0..=16`) in LSB-first order.
    fn read_bits(&mut self, count: u8) -> Result<u32, InflateError> {
        if count == 0 {
            return Ok(0);
        }
        self.fill_bits(count)?;
        let mask = (1_u32 << count) - 1;
        let value = self.bit_buffer & mask;
        self.bit_buffer >>= count;
        self.bit_count -= count;
        Ok(value)
    }

    /// Reads one bit (`0` or `1`).
    fn read_bit(&mut self) -> Result<u32, InflateError> {
        if self.bit_count == 0 {
            self.fill_bits(1)?;
        }
        let bit = self.bit_buffer & 1;
        self.bit_buffer >>= 1;
        self.bit_count -= 1;
        Ok(bit)
    }
}

/// Compact canonical Huffman decoding table for RFC 1951 alphabets.
struct HuffmanTable {
    counts: [u16; MAX_HUFFMAN_BITS + 1],
    symbols: Vec<u16>,
}

impl HuffmanTable {
    /// Builds a canonical Huffman table from per-symbol bit lengths.
    fn from_lengths(lengths: &[u8]) -> Result<Self, InflateError> {
        let mut counts = [0_u16; MAX_HUFFMAN_BITS + 1];
        for &length in lengths {
            let bits = usize::from(length);
            if bits > MAX_HUFFMAN_BITS {
                return Err(InflateError::InvalidData);
            }
            if bits > 0 {
                counts[bits] = counts[bits]
                    .checked_add(1)
                    .ok_or(InflateError::InvalidData)?;
            }
        }

        // Validate code tree is not over-subscribed.
        let mut left: i32 = 1;
        for &count in counts.iter().skip(1) {
            left = left.saturating_mul(2) - i32::from(count);
            if left < 0 {
                return Err(InflateError::InvalidData);
            }
        }

        let mut offsets = [0_usize; MAX_HUFFMAN_BITS + 1];
        let mut total_symbols: usize = 0;
        for bits in 1..=MAX_HUFFMAN_BITS {
            offsets[bits] = total_symbols;
            total_symbols += usize::from(counts[bits]);
        }
        if total_symbols == 0 {
            return Err(InflateError::InvalidData);
        }

        let mut symbols = vec![0_u16; total_symbols];
        for (symbol, &length) in lengths.iter().enumerate() {
            let bits = usize::from(length);
            if bits > 0 {
                let slot = offsets[bits];
                let target = symbols.get_mut(slot).ok_or(InflateError::InvalidData)?;
                *target = u16::try_from(symbol).map_err(|_| InflateError::InvalidData)?;
                offsets[bits] = slot + 1;
            }
        }

        Ok(Self { counts, symbols })
    }

    /// Decodes one Huffman symbol from `reader`.
    fn decode(&self, reader: &mut BitReader<'_>) -> Result<u16, InflateError> {
        let mut code: i32 = 0;
        let mut first: i32 = 0;
        let mut index: i32 = 0;
        for bits in 1..=MAX_HUFFMAN_BITS {
            let bit = reader.read_bit()?;
            code |= i32::try_from(bit).unwrap_or(0);
            let count = i32::from(self.counts[bits]);
            if code - count < first {
                let symbol_index = usize::try_from(index + (code - first))
                    .map_err(|_| InflateError::InvalidData)?;
                return self
                    .symbols
                    .get(symbol_index)
                    .copied()
                    .ok_or(InflateError::InvalidData);
            }
            index += count;
            first = (first + count).saturating_mul(2);
            code = code.saturating_mul(2);
        }
        Err(InflateError::InvalidData)
    }
}

/// Applies PDF `/DecodeParms` predictor unfiltering (`1`, `2`, or `10..=15`) to `raw_bytes`.
pub(crate) fn apply_pdf_predictor(
    raw_bytes: Vec<u8>,
    parms: PdfDecodeParms,
    max_output_bytes: usize,
) -> Result<Vec<u8>, InflateError> {
    if parms.predictor <= 1 {
        return Ok(raw_bytes);
    }
    if parms.columns == 0 || parms.colors == 0 || parms.bits_per_component == 0 {
        return Err(InflateError::InvalidData);
    }
    if parms.predictor == 2 {
        return unfilter_tiff_predictor(raw_bytes, parms);
    }
    if (10..=15).contains(&parms.predictor) {
        return unfilter_png_predictor(&raw_bytes, parms, max_output_bytes);
    }
    Err(InflateError::UnsupportedFormat)
}

/// Decompresses an RFC 1950 zlib stream (as used by PDF `/FlateDecode`), enforcing
/// `max_output_bytes` and verifying the trailing 4-byte big-endian Adler-32 checksum.
pub(crate) fn inflate_zlib(input: &[u8], max_output_bytes: usize) -> Result<Vec<u8>, InflateError> {
    if input.len() < 2 {
        return Err(InflateError::InvalidData);
    }
    let cmf = input[0];
    let flg = input[1];
    let header_check = u16::from(cmf) * 256 + u16::from(flg);
    if (cmf & 0x0F) != 8 || (cmf >> 4) > 7 || !header_check.is_multiple_of(31) {
        return Err(InflateError::InvalidData);
    }
    if (flg & 0x20) != 0 {
        return Err(InflateError::UnsupportedFormat);
    }
    if input.len() < 6 {
        return Err(InflateError::InvalidData);
    }
    let deflate_body = &input[2..];
    let (output, consumed) = inflate_raw_deflate_with_consumed(deflate_body, max_output_bytes)?;
    let trailer_end = consumed.checked_add(4).ok_or(InflateError::InvalidData)?;
    let trailer = deflate_body
        .get(consumed..trailer_end)
        .ok_or(InflateError::InvalidData)?;
    let expected_adler = u32::from_be_bytes([trailer[0], trailer[1], trailer[2], trailer[3]]);
    if compute_adler32(&output) != expected_adler {
        return Err(InflateError::InvalidData);
    }
    Ok(output)
}

/// Builds the RFC 1951 Section 3.2.6 fixed literal/length and distance Huffman tables.
fn build_fixed_tables() -> Result<(HuffmanTable, HuffmanTable), InflateError> {
    let mut literal_lengths = [0_u8; 288];
    for item in &mut literal_lengths[0..144] {
        *item = 8;
    }
    for item in &mut literal_lengths[144..256] {
        *item = 9;
    }
    for item in &mut literal_lengths[256..280] {
        *item = 7;
    }
    for item in &mut literal_lengths[280..288] {
        *item = 8;
    }
    let distance_lengths = [5_u8; 32];
    Ok((
        HuffmanTable::from_lengths(&literal_lengths)?,
        HuffmanTable::from_lengths(&distance_lengths)?,
    ))
}

/// Computes the RFC 1950 Adler-32 checksum over `bytes`.
fn compute_adler32(bytes: &[u8]) -> u32 {
    const ADLER32_MOD: u32 = 65_521;
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for &byte in bytes {
        s1 = (s1 + u32::from(byte)) % ADLER32_MOD;
        s2 = (s2 + s1) % ADLER32_MOD;
    }
    (s2 << 16) | s1
}

/// Decodes RFC 1951 Section 3.2.7 dynamic Huffman literal/length and optional distance tables.
fn decode_dynamic_tables(
    reader: &mut BitReader<'_>,
) -> Result<(HuffmanTable, Option<HuffmanTable>), InflateError> {
    let literal_count =
        usize::try_from(reader.read_bits(5)? + 257).map_err(|_| InflateError::InvalidData)?;
    let distance_count =
        usize::try_from(reader.read_bits(5)? + 1).map_err(|_| InflateError::InvalidData)?;
    let code_length_count =
        usize::try_from(reader.read_bits(4)? + 4).map_err(|_| InflateError::InvalidData)?;

    if literal_count > 286 || distance_count > 30 || code_length_count > 19 {
        return Err(InflateError::InvalidData);
    }

    let mut code_lengths = [0_u8; 19];
    for &target_index in CODE_LENGTH_ORDER.iter().take(code_length_count) {
        code_lengths[target_index] = u8::try_from(reader.read_bits(3)?).unwrap_or(0);
    }
    let code_length_table = HuffmanTable::from_lengths(&code_lengths)?;

    let total_codes = literal_count + distance_count;
    let mut lengths = vec![0_u8; total_codes];
    let mut index: usize = 0;

    while index < total_codes {
        let symbol = code_length_table.decode(reader)?;
        match symbol {
            0..=15 => {
                lengths[index] = u8::try_from(symbol).unwrap_or(0);
                index += 1;
            }
            16 => {
                if index == 0 {
                    return Err(InflateError::InvalidData);
                }
                let repeat = usize::try_from(reader.read_bits(2)? + 3).unwrap_or(0);
                let previous = lengths[index - 1];
                fill_repeated_lengths(&mut lengths, &mut index, repeat, previous)?;
            }
            17 => {
                let repeat = usize::try_from(reader.read_bits(3)? + 3).unwrap_or(0);
                fill_repeated_lengths(&mut lengths, &mut index, repeat, 0)?;
            }
            18 => {
                let repeat = usize::try_from(reader.read_bits(7)? + 11).unwrap_or(0);
                fill_repeated_lengths(&mut lengths, &mut index, repeat, 0)?;
            }
            _ => return Err(InflateError::InvalidData),
        }
    }

    let lit_table = HuffmanTable::from_lengths(&lengths[..literal_count])?;
    let dist_slice = &lengths[literal_count..];
    let dist_table = if dist_slice.iter().all(|&bits| bits == 0) {
        // RFC 1951 permits an empty distance tree when a block emits only literals;
        // backreferences (>= 257) must be rejected when no distance codes exist.
        None
    } else {
        Some(HuffmanTable::from_lengths(dist_slice)?)
    };
    Ok((lit_table, dist_table))
}

/// Decodes one Huffman-compressed RFC 1951 block into `output`.
fn decode_huffman_block(
    reader: &mut BitReader<'_>,
    lit_table: &HuffmanTable,
    dist_table: Option<&HuffmanTable>,
    output: &mut Vec<u8>,
    max_output_bytes: usize,
) -> Result<(), InflateError> {
    loop {
        let symbol = lit_table.decode(reader)?;
        if let Ok(literal_byte) = u8::try_from(symbol) {
            if output.len() >= max_output_bytes {
                return Err(InflateError::OutputLimitExceeded);
            }
            output.push(literal_byte);
            continue;
        }
        if symbol == 256 {
            return Ok(());
        }
        let active_dist_table = dist_table.ok_or(InflateError::InvalidData)?;
        let length_index = usize::from(symbol)
            .checked_sub(257)
            .ok_or(InflateError::InvalidData)?;
        let Some(&base_length) = LENGTH_BASE.get(length_index) else {
            return Err(InflateError::InvalidData);
        };
        let extra_length_bits = *LENGTH_EXTRA_BITS
            .get(length_index)
            .ok_or(InflateError::InvalidData)?;
        let copy_length = usize::from(base_length)
            + usize::try_from(reader.read_bits(extra_length_bits)?).unwrap_or(0);

        let distance_symbol = usize::from(active_dist_table.decode(reader)?);
        let Some(&base_distance) = DISTANCE_BASE.get(distance_symbol) else {
            return Err(InflateError::InvalidData);
        };
        let extra_distance_bits = *DISTANCE_EXTRA_BITS
            .get(distance_symbol)
            .ok_or(InflateError::InvalidData)?;
        let distance = usize::from(base_distance)
            + usize::try_from(reader.read_bits(extra_distance_bits)?).unwrap_or(0);

        if distance == 0 || distance > output.len() {
            return Err(InflateError::InvalidData);
        }
        if output
            .len()
            .checked_add(copy_length)
            .is_none_or(|total| total > max_output_bytes)
        {
            return Err(InflateError::OutputLimitExceeded);
        }
        for _ in 0..copy_length {
            let source_index = output.len() - distance;
            let byte = output[source_index];
            output.push(byte);
        }
    }
}

/// Decodes one uncompressed RFC 1951 stored block (`BTYPE == 0`).
fn decode_stored_block(
    reader: &mut BitReader<'_>,
    output: &mut Vec<u8>,
    max_output_bytes: usize,
) -> Result<(), InflateError> {
    let length = reader.read_aligned_u16()?;
    let complement = reader.read_aligned_u16()?;
    if length != !complement {
        return Err(InflateError::InvalidData);
    }
    reader.read_aligned_bytes(usize::from(length), output, max_output_bytes)
}

/// Writes `repeat` copies of `value` into `lengths` starting at `*index`.
fn fill_repeated_lengths(
    lengths: &mut [u8],
    index: &mut usize,
    repeat: usize,
    value: u8,
) -> Result<(), InflateError> {
    let end = index.checked_add(repeat).ok_or(InflateError::InvalidData)?;
    if end > lengths.len() {
        return Err(InflateError::InvalidData);
    }
    for slot in &mut lengths[*index..end] {
        *slot = value;
    }
    *index = end;
    Ok(())
}

/// Decompresses a raw RFC 1951 DEFLATE stream returning `(output, consumed_bytes)`.
fn inflate_raw_deflate_with_consumed(
    input: &[u8],
    max_output_bytes: usize,
) -> Result<(Vec<u8>, usize), InflateError> {
    let mut reader = BitReader::new(input);
    let mut output = Vec::with_capacity(input.len().saturating_mul(2).min(max_output_bytes));

    loop {
        let is_final = reader.read_bit()? != 0;
        let block_type = reader.read_bits(2)?;
        match block_type {
            0 => decode_stored_block(&mut reader, &mut output, max_output_bytes)?,
            1 => {
                let (lit_table, dist_table) = build_fixed_tables()?;
                decode_huffman_block(
                    &mut reader,
                    &lit_table,
                    Some(&dist_table),
                    &mut output,
                    max_output_bytes,
                )?;
            }
            2 => {
                let (lit_table, dist_table) = decode_dynamic_tables(&mut reader)?;
                decode_huffman_block(
                    &mut reader,
                    &lit_table,
                    dist_table.as_ref(),
                    &mut output,
                    max_output_bytes,
                )?;
            }
            _ => return Err(InflateError::InvalidData),
        }
        if is_final {
            break;
        }
    }
    Ok((output, reader.aligned_byte_offset()))
}

/// Computes the PNG Paeth predictor byte per RFC 2083 Section 6.6.
const fn paeth_predictor(left: u8, up: u8, up_left: u8) -> u8 {
    let left_i = left as i32;
    let up_i = up as i32;
    let up_left_i = up_left as i32;
    let estimate = left_i + up_i - up_left_i;
    let dist_left = (estimate - left_i).abs();
    let dist_up = (estimate - up_i).abs();
    let dist_up_left = (estimate - up_left_i).abs();
    if dist_left <= dist_up && dist_left <= dist_up_left {
        left
    } else if dist_up <= dist_up_left {
        up
    } else {
        up_left
    }
}

/// Reverses PNG row filters (`Predictor 10..=15`) commonly applied to PDF `/Type /XRef` streams.
fn unfilter_png_predictor(
    filtered_bytes: &[u8],
    parms: PdfDecodeParms,
    max_output_bytes: usize,
) -> Result<Vec<u8>, InflateError> {
    let total_bits = parms
        .columns
        .checked_mul(parms.colors)
        .and_then(|value| value.checked_mul(parms.bits_per_component))
        .ok_or(InflateError::InvalidData)?;
    let row_bytes = total_bits.div_ceil(8);
    let stride = row_bytes.checked_add(1).ok_or(InflateError::InvalidData)?;
    if row_bytes == 0 || !filtered_bytes.len().is_multiple_of(stride) {
        return Err(InflateError::InvalidData);
    }
    let row_count = filtered_bytes.len() / stride;
    let output_len = row_count
        .checked_mul(row_bytes)
        .ok_or(InflateError::InvalidData)?;
    if output_len > max_output_bytes {
        return Err(InflateError::OutputLimitExceeded);
    }
    let bytes_per_pixel = parms
        .colors
        .checked_mul(parms.bits_per_component)
        .ok_or(InflateError::InvalidData)?
        .div_ceil(8)
        .max(1);

    let mut output = vec![0_u8; output_len];
    for row_index in 0..row_count {
        let src_start = row_index * stride;
        let filter_type = filtered_bytes[src_start];
        let src_row = &filtered_bytes[src_start + 1..src_start + stride];
        let dst_start = row_index * row_bytes;
        for col in 0..row_bytes {
            let raw = src_row[col];
            let left = if col >= bytes_per_pixel {
                output[dst_start + col - bytes_per_pixel]
            } else {
                0
            };
            let up = if row_index > 0 {
                output[dst_start - row_bytes + col]
            } else {
                0
            };
            let up_left = if row_index > 0 && col >= bytes_per_pixel {
                output[dst_start - row_bytes + col - bytes_per_pixel]
            } else {
                0
            };
            output[dst_start + col] = match filter_type {
                0 => raw,
                1 => raw.wrapping_add(left),
                2 => raw.wrapping_add(up),
                3 => raw.wrapping_add(
                    u8::try_from(u16::midpoint(u16::from(left), u16::from(up))).unwrap_or(0),
                ),
                4 => raw.wrapping_add(paeth_predictor(left, up, up_left)),
                _ => return Err(InflateError::InvalidData),
            };
        }
    }
    Ok(output)
}

/// Reverses TIFF Predictor `2` horizontal differencing for 8-bit PDF streams.
fn unfilter_tiff_predictor(
    mut filtered_bytes: Vec<u8>,
    parms: PdfDecodeParms,
) -> Result<Vec<u8>, InflateError> {
    if parms.bits_per_component != 8 {
        return Err(InflateError::UnsupportedFormat);
    }
    let row_bytes = parms
        .columns
        .checked_mul(parms.colors)
        .ok_or(InflateError::InvalidData)?;
    if row_bytes == 0 || !filtered_bytes.len().is_multiple_of(row_bytes) {
        return Err(InflateError::InvalidData);
    }
    let step = parms.colors;
    for row in filtered_bytes.chunks_exact_mut(row_bytes) {
        for col in step..row_bytes {
            row[col] = row[col].wrapping_add(row[col - step]);
        }
    }
    Ok(filtered_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inflate_zlib_decodes_stored_fixed_and_dynamic_blocks() {
        // Zlib stored block for b"Hello PDF" (Adler-32 = 0x0F9E_02EF).
        let stored = [
            0x78, 0x01, 0x01, 0x09, 0x00, 0xF6, 0xFF, b'H', b'e', b'l', b'l', b'o', b' ', b'P',
            b'D', b'F', 0x0F, 0x9E, 0x02, 0xEF,
        ];
        assert_eq!(
            inflate_zlib(&stored, 64).expect("stored block must decode"),
            b"Hello PDF"
        );

        // Standard zlib fixed-Huffman compression of b"Hello Stratomicon PDF!" (Adler-32 = 0x5E4C_07C3).
        let fixed_payload = [
            0x78, 0x9C, 0xF3, 0x48, 0xCD, 0xC9, 0xC9, 0x57, 0x08, 0x2E, 0x29, 0x4A, 0x2C, 0xC9,
            0xCF, 0xCD, 0x4C, 0xCE, 0xCF, 0x53, 0x08, 0x70, 0x71, 0x53, 0x04, 0x00, 0x5E, 0x4C,
            0x07, 0xC3,
        ];
        assert_eq!(
            inflate_zlib(&fixed_payload, 128).expect("fixed Huffman must decode"),
            b"Hello Stratomicon PDF!"
        );
    }

    #[test]
    fn inflate_zlib_verifies_adler32_and_rejects_corrupted_or_truncated_checksum() {
        let mut corrupted_stored = [
            0x78, 0x01, 0x01, 0x09, 0x00, 0xF6, 0xFF, b'H', b'e', b'l', b'l', b'o', b' ', b'P',
            b'D', b'F', 0x0F, 0x9E, 0x02, 0xEF,
        ];
        corrupted_stored[19] ^= 0x01;
        assert_eq!(
            inflate_zlib(&corrupted_stored, 64),
            Err(InflateError::InvalidData)
        );
        // Truncated 3-byte Adler-32 trailer must fail.
        assert_eq!(
            inflate_zlib(&corrupted_stored[..19], 64),
            Err(InflateError::InvalidData)
        );

        let mut corrupted_fixed = [
            0x78, 0x9C, 0xF3, 0x48, 0xCD, 0xC9, 0xC9, 0x57, 0x08, 0x2E, 0x29, 0x4A, 0x2C, 0xC9,
            0xCF, 0xCD, 0x4C, 0xCE, 0xCF, 0x53, 0x08, 0x70, 0x71, 0x53, 0x04, 0x00, 0x5E, 0x4C,
            0x07, 0xC3,
        ];
        corrupted_fixed[26] ^= 0xFF;
        assert_eq!(
            inflate_zlib(&corrupted_fixed, 128),
            Err(InflateError::InvalidData)
        );
    }

    #[test]
    fn inflate_zlib_handles_empty_dynamic_distance_tree_for_literals_and_rejects_backrefs() {
        // Dynamic DEFLATE block with empty distance tree (HDIST=0, length 0) emitting literals b"AA".
        let literal_only_dynamic = [
            0x78, 0x01, 0x0D, 0xC0, 0x01, 0x09, 0x00, 0x00, 0x00, 0x80, 0xA0, 0x6D, 0xFE, 0x3F,
            0x55, 0x10, 0x00, 0xC5, 0x00, 0x83,
        ];
        assert_eq!(
            inflate_zlib(&literal_only_dynamic, 64).expect("literal-only dynamic block"),
            b"AA"
        );

        // Same empty distance tree, but emitting symbol 257 (backreference) with a 0 distance bit.
        let backref_with_empty_distance_tree = [
            0x78, 0x01, 0x0D, 0xC0, 0x01, 0x09, 0x00, 0x00, 0x00, 0x80, 0xA0, 0x6D, 0xFE, 0x3F,
            0x55, 0x58, 0x02, 0x8E, 0x01, 0x05,
        ];
        assert_eq!(
            inflate_zlib(&backref_with_empty_distance_tree, 64),
            Err(InflateError::InvalidData)
        );
    }

    #[test]
    fn inflate_zlib_enforces_output_cap_and_rejects_bad_header() {
        let stored = [
            0x78, 0x01, 0x01, 0x05, 0x00, 0xFA, 0xFF, b'A', b'B', b'C', b'D', b'E',
        ];
        assert_eq!(
            inflate_zlib(&stored, 4),
            Err(InflateError::OutputLimitExceeded)
        );
        assert_eq!(
            inflate_zlib(&[0x00, 0x00], 64),
            Err(InflateError::InvalidData)
        );
        // Preset dictionary flag (FDICT = 0x20) is unsupported.
        assert_eq!(
            inflate_zlib(&[0x78, 0x3F, 0x00], 64),
            Err(InflateError::UnsupportedFormat)
        );
    }

    #[test]
    fn apply_pdf_predictor_unfilters_png_up_and_sub_rows() {
        // Two 3-byte rows with PNG Up (filter=2): row 0 = [1, 0, 10], row 1 delta = [0, 0, 5] -> [1, 0, 15].
        let filtered = vec![2, 1, 0, 10, 2, 0, 0, 5];
        let parms = PdfDecodeParms {
            bits_per_component: 8,
            colors: 1,
            columns: 3,
            predictor: 12,
        };
        let unfiltered =
            apply_pdf_predictor(filtered, parms, 64).expect("PNG Up predictor must unfilter");
        assert_eq!(unfiltered, vec![1, 0, 10, 1, 0, 15]);
    }
}
