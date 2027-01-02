// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std` FIPS 180-4 SHA-256 cryptographic digest and constant-time comparison helpers.

use std::hint;

/// Top-level development directories excluded from runtime plugin packages and package digests.
pub const PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS: &[&str] = &["node_modules", "target", "tests", "wasm"];

/// Canonical domain prefix separating Stratomicon plugin package digests from raw digests.
pub const PLUGIN_PACKAGE_HASH_DOMAIN: &str = "stratomicon-plugin-sha256-v1";

/// Byte length of a raw SHA-256 digest (256 bits).
pub const SHA256_DIGEST_BYTES: usize = 32;

/// Character length of a hexadecimal-encoded SHA-256 digest.
pub const SHA256_HEX_LEN: usize = 64;

/// Lowercase hexadecimal ASCII lookup table.
const HEX_DIGITS_LOWER: &[u8; 16] = b"0123456789abcdef";

/// FIPS 180-4 initial hash values (`H0..H7`).
const INITIAL_HASH_STATE: [u32; 8] = [
    0x6a09_e667,
    0xbb67_ae85,
    0x3c6e_f372,
    0xa54f_f53a,
    0x510e_527f,
    0x9b05_688c,
    0x1f83_d9ab,
    0x5be0_cd19,
];

/// FIPS 180-4 round constants (`K0..K63`).
const ROUND_CONSTANTS: [u32; 64] = [
    0x428a_2f98,
    0x7137_4491,
    0xb5c0_fbcf,
    0xe9b5_dba5,
    0x3956_c25b,
    0x59f1_11f1,
    0x923f_82a4,
    0xab1c_5ed5,
    0xd807_aa98,
    0x1283_5b01,
    0x2431_85be,
    0x550c_7dc3,
    0x72be_5d74,
    0x80de_b1fe,
    0x9bdc_06a7,
    0xc19b_f174,
    0xe49b_69c1,
    0xefbe_4786,
    0x0fc1_9dc6,
    0x240c_a1cc,
    0x2de9_2c6f,
    0x4a74_84aa,
    0x5cb0_a9dc,
    0x76f9_88da,
    0x983e_5152,
    0xa831_c66d,
    0xb003_27c8,
    0xbf59_7fc7,
    0xc6e0_0bf3,
    0xd5a7_9147,
    0x06ca_6351,
    0x1429_2967,
    0x27b7_0a85,
    0x2e1b_2138,
    0x4d2c_6dfc,
    0x5338_0d13,
    0x650a_7354,
    0x766a_0abb,
    0x81c2_c92e,
    0x9272_2c85,
    0xa2bf_e8a1,
    0xa81a_664b,
    0xc24b_8b70,
    0xc76c_51a3,
    0xd192_e819,
    0xd699_0624,
    0xf40e_3585,
    0x106a_a070,
    0x19a4_c116,
    0x1e37_6c08,
    0x2748_774c,
    0x34b0_bcb5,
    0x391c_0cb3,
    0x4ed8_aa4a,
    0x5b9c_ca4f,
    0x682e_6ff3,
    0x748f_82ee,
    0x78a5_636f,
    0x84c8_7814,
    0x8cc7_0208,
    0x90be_fffa,
    0xa450_6ceb,
    0xbef9_a3f7,
    0xc671_78f2,
];

/// Fixed message block length in bytes for SHA-256 (512 bits).
const SHA256_BLOCK_BYTES: usize = 64;

/// Domain-separated, length-prefixed SHA-256 accumulator for ordered `(path, bytes)` entries.
///
/// Wire format (`stratomicon-plugin-sha256-v1`):
/// `<domain_tag>\n` followed by `<relative_path>\0<u64_be_len><bytes>` per entry.
#[derive(Clone, Debug)]
pub struct CanonicalDigestHasher {
    hasher: Sha256,
}

impl CanonicalDigestHasher {
    /// Creates a new canonical digest hasher seeded with `domain_tag`.
    ///
    /// Callers must pass a `domain_tag` containing no `\n` delimiter bytes.
    #[must_use]
    pub fn new(domain_tag: &str) -> Self {
        debug_assert!(
            !domain_tag.as_bytes().contains(&b'\n'),
            "domain_tag must not contain newline delimiter"
        );
        let mut hasher = Sha256::new();
        hasher.update(domain_tag.as_bytes());
        hasher.update(b"\n");
        Self { hasher }
    }

    /// Appends one normalized relative path and its raw file bytes with length-prefixed framing.
    ///
    /// Callers must pass a `relative_path` containing no `\0` delimiter bytes.
    pub fn add_entry(&mut self, relative_path: &str, bytes: &[u8]) {
        debug_assert!(
            !relative_path.as_bytes().contains(&0),
            "relative_path must not contain NUL delimiter"
        );
        self.hasher.update(relative_path.as_bytes());
        self.hasher.update(&[0]);
        let byte_length = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        self.hasher.update(&byte_length.to_be_bytes());
        self.hasher.update(bytes);
    }

    /// Consumes this hasher and returns the 64-character lowercase hexadecimal SHA-256 digest.
    #[must_use]
    pub fn finalize_hex(self) -> String {
        self.hasher.finalize_hex()
    }
}

/// Streaming FIPS 180-4 SHA-256 hasher with `#![forbid(unsafe_code)]` and zero dependencies.
#[derive(Clone, Debug)]
pub struct Sha256 {
    buffer: [u8; SHA256_BLOCK_BYTES],
    buffer_length: usize,
    state: [u32; 8],
    total_bytes: u64,
}

impl Sha256 {
    /// Creates a new SHA-256 hasher initialized with the FIPS 180-4 initial hash values.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            buffer: [0; SHA256_BLOCK_BYTES],
            buffer_length: 0,
            state: INITIAL_HASH_STATE,
            total_bytes: 0,
        }
    }

    /// Consumes the hasher and returns the final 32-byte SHA-256 digest.
    #[must_use]
    pub fn finalize(mut self) -> [u8; SHA256_DIGEST_BYTES] {
        let total_bits = self.total_bytes.wrapping_mul(8);
        if let Some(slot) = self.buffer.get_mut(self.buffer_length) {
            *slot = 0x80;
        }
        self.buffer_length += 1;

        if self.buffer_length > 56 {
            if let Some(tail) = self.buffer.get_mut(self.buffer_length..SHA256_BLOCK_BYTES) {
                tail.fill(0);
            }
            compress_block(&mut self.state, &self.buffer);
            self.buffer.fill(0);
        } else if let Some(padding) = self.buffer.get_mut(self.buffer_length..56) {
            padding.fill(0);
        }

        if let Some(length_slot) = self.buffer.get_mut(56..SHA256_BLOCK_BYTES) {
            length_slot.copy_from_slice(&total_bits.to_be_bytes());
        }
        compress_block(&mut self.state, &self.buffer);

        let mut digest = [0_u8; SHA256_DIGEST_BYTES];
        for (chunk, word) in digest
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(self.state.iter())
        {
            *chunk = word.to_be_bytes();
        }
        digest
    }

    /// Consumes the hasher and returns the final 64-character lowercase hexadecimal digest.
    #[must_use]
    pub fn finalize_hex(self) -> String {
        encode_hex_lower(&self.finalize())
    }

    /// Feeds an arbitrary byte slice into the running SHA-256 state.
    pub fn update(&mut self, mut bytes: &[u8]) {
        self.total_bytes = self
            .total_bytes
            .wrapping_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));

        if self.buffer_length > 0 {
            let needed = SHA256_BLOCK_BYTES - self.buffer_length;
            if bytes.len() < needed {
                let end = self.buffer_length + bytes.len();
                if let Some(target) = self.buffer.get_mut(self.buffer_length..end) {
                    target.copy_from_slice(bytes);
                }
                self.buffer_length = end;
                return;
            }
            let (head, tail) = bytes.split_at(needed);
            if let Some(target) = self.buffer.get_mut(self.buffer_length..SHA256_BLOCK_BYTES) {
                target.copy_from_slice(head);
            }
            compress_block(&mut self.state, &self.buffer);
            self.buffer_length = 0;
            bytes = tail;
        }

        let (chunks, remainder) = bytes.as_chunks::<SHA256_BLOCK_BYTES>();
        for block in chunks {
            compress_block(&mut self.state, block);
        }

        if !remainder.is_empty() {
            if let Some(target) = self.buffer.get_mut(..remainder.len()) {
                target.copy_from_slice(remainder);
            }
            self.buffer_length = remainder.len();
        }
    }
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

/// Compares two byte slices in constant time with respect to their contents.
#[must_use]
pub fn constant_time_eq_bytes(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference: u8 = 0;
    for (&left_byte, &right_byte) in left.iter().zip(right.iter()) {
        difference |= hint::black_box(left_byte ^ right_byte);
    }
    hint::black_box(difference) == 0
}

/// Encodes raw bytes as a lowercase hexadecimal string.
#[must_use]
pub fn encode_hex_lower(bytes: &[u8]) -> String {
    let mut output = Vec::with_capacity(bytes.len().saturating_mul(2));
    for &byte in bytes {
        output.push(HEX_DIGITS_LOWER[usize::from(byte >> 4)]);
        output.push(HEX_DIGITS_LOWER[usize::from(byte & 0x0F)]);
    }
    String::from_utf8(output).unwrap_or_default()
}

/// Returns true when `candidate` is an exact 64-character lowercase hexadecimal SHA-256 digest.
#[must_use]
pub fn is_valid_sha256_hex(candidate: &str) -> bool {
    candidate.len() == SHA256_HEX_LEN
        && candidate
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Computes the 32-byte SHA-256 digest of `bytes` in a single pass.
#[must_use]
pub fn sha256_bytes(bytes: &[u8]) -> [u8; SHA256_DIGEST_BYTES] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize()
}

/// Computes the 64-character lowercase hexadecimal SHA-256 digest of `bytes`.
#[must_use]
pub fn sha256_hex(bytes: &[u8]) -> String {
    encode_hex_lower(&sha256_bytes(bytes))
}

/// Compresses one 64-byte block into the 8-word SHA-256 state.
fn compress_block(state: &mut [u32; 8], block: &[u8; SHA256_BLOCK_BYTES]) {
    let schedule = expand_message_schedule(block);
    let mut working = *state;

    for (&schedule_word, &round_constant) in schedule.iter().zip(ROUND_CONSTANTS.iter()) {
        execute_round(&mut working, schedule_word, round_constant);
    }

    for (state_word, &working_word) in state.iter_mut().zip(working.iter()) {
        *state_word = state_word.wrapping_add(working_word);
    }
}

/// Executes one FIPS 180-4 SHA-256 compression round over the 8 working registers.
fn execute_round(working: &mut [u32; 8], schedule_word: u32, round_constant: u32) {
    let sigma_upper_one =
        working[4].rotate_right(6) ^ working[4].rotate_right(11) ^ working[4].rotate_right(25);
    let choice = (working[4] & working[5]) ^ ((!working[4]) & working[6]);
    let temp_one = working[7]
        .wrapping_add(sigma_upper_one)
        .wrapping_add(choice)
        .wrapping_add(round_constant)
        .wrapping_add(schedule_word);

    let sigma_upper_zero =
        working[0].rotate_right(2) ^ working[0].rotate_right(13) ^ working[0].rotate_right(22);
    let majority =
        (working[0] & working[1]) ^ (working[0] & working[2]) ^ (working[1] & working[2]);
    let temp_two = sigma_upper_zero.wrapping_add(majority);

    working[7] = working[6];
    working[6] = working[5];
    working[5] = working[4];
    working[4] = working[3].wrapping_add(temp_one);
    working[3] = working[2];
    working[2] = working[1];
    working[1] = working[0];
    working[0] = temp_one.wrapping_add(temp_two);
}

/// Expands a 64-byte message block into the 64-word SHA-256 message schedule.
fn expand_message_schedule(block: &[u8; SHA256_BLOCK_BYTES]) -> [u32; 64] {
    let mut schedule = [0_u32; 64];
    for (slot, &word_bytes) in schedule.iter_mut().take(16).zip(block.as_chunks::<4>().0) {
        *slot = u32::from_be_bytes(word_bytes);
    }
    for index in 16..64 {
        let previous_fifteen = schedule[index - 15];
        let previous_two = schedule[index - 2];
        let sigma_zero = previous_fifteen.rotate_right(7)
            ^ previous_fifteen.rotate_right(18)
            ^ (previous_fifteen >> 3);
        let sigma_one =
            previous_two.rotate_right(17) ^ previous_two.rotate_right(19) ^ (previous_two >> 10);
        schedule[index] = schedule[index - 16]
            .wrapping_add(sigma_zero)
            .wrapping_add(schedule[index - 7])
            .wrapping_add(sigma_one);
    }
    schedule
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_nist_fips_180_4_test_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert_eq!(
            sha256_hex(
                b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"
            ),
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
        );
    }

    #[test]
    fn sha256_streaming_updates_and_large_input_match_known_digest() {
        let one_million_a = vec![b'a'; 1_000_000];
        let mut streaming = Sha256::new();
        for chunk in one_million_a.chunks(137) {
            streaming.update(chunk);
        }
        assert_eq!(
            streaming.finalize_hex(),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn sha256_hex_validator_and_constant_time_compare_handle_edges() {
        let valid = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert!(is_valid_sha256_hex(valid));
        assert!(!is_valid_sha256_hex(&valid.to_ascii_uppercase()));
        assert!(!is_valid_sha256_hex(&valid[..63]));
        assert!(!is_valid_sha256_hex(&format!("{valid}0")));
        assert!(!is_valid_sha256_hex(&format!("g{}", &valid[1..])));

        assert!(constant_time_eq_bytes(b"", b""));
        assert!(constant_time_eq_bytes(b"digest-a", b"digest-a"));
        assert!(!constant_time_eq_bytes(b"digest-a", b"digest-b"));
        assert!(!constant_time_eq_bytes(b"a-digest", b"b-digest"));
        assert!(!constant_time_eq_bytes(b"short", b"longer"));
    }

    #[test]
    fn encode_hex_lower_encodes_empty_and_all_byte_values_exactly() {
        assert_eq!(encode_hex_lower(b""), "");
        let all_bytes: Vec<u8> = (0_u8..=255_u8).collect();
        let encoded = encode_hex_lower(&all_bytes);
        assert_eq!(encoded.len(), 512);
        assert!(encoded.starts_with("000102030405060708090a0b0c0d0e0f"));
        assert!(encoded.ends_with("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff"));
    }

    #[test]
    fn canonical_digest_hasher_prevents_boundary_collisions() {
        let mut first = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
        first.add_entry("a", b"bc");
        let digest_one = first.finalize_hex();

        let mut second = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
        second.add_entry("ab", b"c");
        let digest_two = second.finalize_hex();

        assert!(is_valid_sha256_hex(&digest_one));
        assert_ne!(
            digest_one, digest_two,
            "length and NUL framing must separate path/body boundaries"
        );
    }
}
