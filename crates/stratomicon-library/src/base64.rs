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
    for chunk in bytes.chunks(3) {
        append_base64_chunk(&mut encoded, chunk);
    }
    encoded
}

/// Appends one 1-to-3 byte chunk as four RFC 4648 Base64 characters.
fn append_base64_chunk(encoded: &mut String, chunk: &[u8]) {
    let first = u32::from(chunk[0]);
    let second = chunk.get(1).copied().map_or(0, u32::from);
    let third = chunk.get(2).copied().map_or(0, u32::from);
    let triple = (first << 16) | (second << 8) | third;

    encoded.push(char::from(
        BASE64_ALPHABET[((triple >> 18) & 0x3F) as usize],
    ));
    encoded.push(char::from(
        BASE64_ALPHABET[((triple >> 12) & 0x3F) as usize],
    ));
    if chunk.len() > 1 {
        encoded.push(char::from(BASE64_ALPHABET[((triple >> 6) & 0x3F) as usize]));
    } else {
        encoded.push('=');
    }
    if chunk.len() > 2 {
        encoded.push(char::from(BASE64_ALPHABET[(triple & 0x3F) as usize]));
    } else {
        encoded.push('=');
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
