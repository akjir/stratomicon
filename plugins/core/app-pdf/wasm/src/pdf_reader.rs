// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Random-access cached file slice reader over the Stratomicon WASM ABI v2 host callback.

#![forbid(unsafe_code)]

/// Maximum cumulative file bytes read through `stratomicon_host::read_file_slice` per invocation (`32 MiB`).
pub const MAX_CUMULATIVE_READ_BYTES: usize = 32 * 1024 * 1024;

/// Fixed streaming read buffer size in bytes (`64 KiB`, matching `MAX_WASM_FILE_SLICE_BYTES`).
pub const STREAM_CHUNK_BYTES: usize = 65_536;

/// Size of each cached random-access block (`16 KiB`).
const CACHE_BLOCK_BYTES: usize = 16 * 1024;

/// Number of cached `16 KiB` blocks retained in guest memory (`256 KiB` total cache).
const CACHE_SLOT_COUNT: usize = 16;

/// Failure modes encountered while reading PDF slices from a caller-provided ABI v2 reader.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StreamReadError {
    /// Cumulative host reads exceeded [`MAX_CUMULATIVE_READ_BYTES`].
    CumulativeReadLimitExceeded,
    /// Reader reported more bytes written than the requested slice length.
    InvalidSliceLength,
    /// Reader returned zero bytes before reaching the requested range.
    PrematureEof,
    /// Reader failed to supply a requested slice.
    SliceReadFailed,
}

/// One cached aligned file block inside [`CachedPdfReader`].
struct CacheSlot {
    block_start: usize,
    data: Vec<u8>,
    last_used: u64,
    valid: bool,
}

/// Bounded random-access reader over an ABI v2 host slice callback with a 16-slot LRU block cache.
pub(crate) struct CachedPdfReader<F>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    access_tick: u64,
    cumulative_read_bytes: usize,
    read_slice: F,
    slots: Vec<CacheSlot>,
    total_size: usize,
}

impl<F> CachedPdfReader<F>
where
    F: FnMut(usize, &mut [u8]) -> Option<usize>,
{
    /// Creates a new cached reader for a file of `total_size` bytes.
    pub(crate) fn new(total_size: usize, read_slice: F) -> Self {
        let mut slots = Vec::with_capacity(CACHE_SLOT_COUNT);
        for _ in 0..CACHE_SLOT_COUNT {
            slots.push(CacheSlot {
                block_start: 0,
                data: Vec::new(),
                last_used: 0,
                valid: false,
            });
        }
        Self {
            access_tick: 0,
            cumulative_read_bytes: 0,
            read_slice,
            slots,
            total_size,
        }
    }

    /// Reads up to `length` bytes starting at `offset` into a newly allocated vector, clamping at EOF.
    pub(crate) fn read_range(
        &mut self,
        offset: usize,
        length: usize,
    ) -> Result<Vec<u8>, StreamReadError> {
        if offset >= self.total_size || length == 0 {
            return Ok(Vec::new());
        }
        let available = self.total_size - offset;
        let to_read = available.min(length);
        let mut output = Vec::with_capacity(to_read);
        let mut cursor = offset;
        while output.len() < to_read {
            let block_start = (cursor / CACHE_BLOCK_BYTES) * CACHE_BLOCK_BYTES;
            let slot_index = self.ensure_block_loaded(block_start)?;
            let in_block_offset = cursor - block_start;
            let slot_data = &self.slots[slot_index].data;
            let Some(remaining_block) = slot_data.get(in_block_offset..) else {
                return Err(StreamReadError::PrematureEof);
            };
            if remaining_block.is_empty() {
                return Err(StreamReadError::PrematureEof);
            }
            let take = remaining_block.len().min(to_read - output.len());
            output.extend_from_slice(&remaining_block[..take]);
            cursor += take;
        }
        Ok(output)
    }

    /// Returns the total declared file length in bytes.
    #[must_use]
    pub(crate) const fn total_size(&self) -> usize {
        self.total_size
    }

    /// Loads the aligned block starting at `block_start` into an LRU cache slot if absent.
    fn ensure_block_loaded(&mut self, block_start: usize) -> Result<usize, StreamReadError> {
        self.access_tick = self.access_tick.saturating_add(1);
        let tick = self.access_tick;
        for (slot_index, slot) in self.slots.iter_mut().enumerate() {
            if slot.valid && slot.block_start == block_start {
                slot.last_used = tick;
                return Ok(slot_index);
            }
        }

        let victim_index = self
            .slots
            .iter()
            .enumerate()
            .min_by_key(|(_, slot)| if slot.valid { slot.last_used } else { 0 })
            .map_or(0, |(index, _)| index);

        let expected = (self.total_size - block_start).min(CACHE_BLOCK_BYTES);
        let mut buffer = vec![0_u8; expected];
        let mut filled: usize = 0;
        while filled < expected {
            let remaining = expected - filled;
            let requested = remaining.min(STREAM_CHUNK_BYTES);
            let Some(destination) = buffer.get_mut(filled..filled + requested) else {
                return Err(StreamReadError::InvalidSliceLength);
            };
            let Some(read_count) = (self.read_slice)(block_start + filled, destination) else {
                return Err(StreamReadError::SliceReadFailed);
            };
            if read_count > requested {
                return Err(StreamReadError::InvalidSliceLength);
            }
            if read_count == 0 {
                return Err(StreamReadError::PrematureEof);
            }
            self.cumulative_read_bytes = self.cumulative_read_bytes.saturating_add(read_count);
            if self.cumulative_read_bytes > MAX_CUMULATIVE_READ_BYTES {
                return Err(StreamReadError::CumulativeReadLimitExceeded);
            }
            filled += read_count;
        }

        let slot = &mut self.slots[victim_index];
        slot.block_start = block_start;
        slot.data = buffer;
        slot.last_used = tick;
        slot.valid = true;
        Ok(victim_index)
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[test]
    fn cached_pdf_reader_caches_aligned_blocks_and_handles_cross_block_ranges() {
        let payload: Vec<u8> = (0..(CACHE_BLOCK_BYTES * 2 + 128))
            .map(|index| u8::try_from(index % 251).expect("fits in u8"))
            .collect();
        let host_calls = Cell::new(0_usize);
        let mut reader = CachedPdfReader::new(payload.len(), |offset, destination| {
            host_calls.set(host_calls.get() + 1);
            let slice = payload.get(offset..)?;
            let count = slice.len().min(destination.len());
            destination[..count].copy_from_slice(&slice[..count]);
            Some(count)
        });

        let span = reader
            .read_range(CACHE_BLOCK_BYTES - 16, 48)
            .expect("cross-block range must succeed");
        assert_eq!(
            span,
            payload[CACHE_BLOCK_BYTES - 16..CACHE_BLOCK_BYTES + 32]
        );
        assert_eq!(host_calls.get(), 2);

        // Re-reading within the same two blocks hits the cache with zero host calls.
        let cached_slice = reader
            .read_range(CACHE_BLOCK_BYTES - 4, 8)
            .expect("cached range read");
        assert_eq!(
            cached_slice,
            payload[CACHE_BLOCK_BYTES - 4..CACHE_BLOCK_BYTES + 4]
        );
        assert_eq!(host_calls.get(), 2);
    }
}
