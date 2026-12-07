// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std` RFC 4648 Base64 encoding helper.

/// Standard RFC 4648 Base64 alphabet.
const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encodes raw bytes using the standard RFC 4648 Base64 alphabet with `=` padding.
#[must_use]
pub fn encode_base64(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }

    let capacity = bytes.len().div_ceil(3).saturating_mul(4);
    let mut encoded = String::with_capacity(capacity);
    let chunks = bytes.chunks_exact(3);
    let remainder = chunks.remainder();

    for chunk in chunks {
        if let Ok(&[first, second, third]) = <&[u8; 3]>::try_from(chunk) {
            append_full_base64_chunk(&mut encoded, first, second, third);
        }
    }
    append_remainder_base64_chunk(&mut encoded, remainder);
    encoded
}

/// Appends one full 3-byte chunk as four RFC 4648 Base64 characters.
fn append_full_base64_chunk(encoded: &mut String, first: u8, second: u8, third: u8) {
    let triple = (u32::from(first) << 16) | (u32::from(second) << 8) | u32::from(third);
    push_base64_sextet(encoded, (triple >> 18) & 0x3F);
    push_base64_sextet(encoded, (triple >> 12) & 0x3F);
    push_base64_sextet(encoded, (triple >> 6) & 0x3F);
    push_base64_sextet(encoded, triple & 0x3F);
}

/// Appends the trailing 1-byte or 2-byte remainder chunk with `=` padding.
fn append_remainder_base64_chunk(encoded: &mut String, remainder: &[u8]) {
    match remainder {
        [first] => {
            let triple = u32::from(*first) << 16;
            push_base64_sextet(encoded, (triple >> 18) & 0x3F);
            push_base64_sextet(encoded, (triple >> 12) & 0x3F);
            encoded.push('=');
            encoded.push('=');
        }
        [first, second] => {
            let triple = (u32::from(*first) << 16) | (u32::from(*second) << 8);
            push_base64_sextet(encoded, (triple >> 18) & 0x3F);
            push_base64_sextet(encoded, (triple >> 12) & 0x3F);
            push_base64_sextet(encoded, (triple >> 6) & 0x3F);
            encoded.push('=');
        }
        _ => {}
    }
}

/// Appends one 6-bit index (`0..=63`) from [`BASE64_ALPHABET`] without unchecked indexing.
fn push_base64_sextet(encoded: &mut String, sextet: u32) {
    if let Ok(index) = usize::try_from(sextet) {
        if let Some(&symbol) = BASE64_ALPHABET.get(index) {
            encoded.push(char::from(symbol));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_base64_matches_rfc_4648_vectors() {
        let cases = [
            (b"".as_slice(), ""),
            (b"f".as_slice(), "Zg=="),
            (b"fo".as_slice(), "Zm8="),
            (b"foo".as_slice(), "Zm9v"),
            (b"foob".as_slice(), "Zm9vYg=="),
            (b"fooba".as_slice(), "Zm9vYmE="),
            (b"foobar".as_slice(), "Zm9vYmFy"),
            (b"%PDF-1.7".as_slice(), "JVBERi0xLjc="),
        ];
        for (input, expected) in cases {
            assert_eq!(encode_base64(input), expected, "vector `{expected}`");
        }
    }
}
