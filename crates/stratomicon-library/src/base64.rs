// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std` RFC 4648 Base64 encoding and strict decoding helpers.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

/// Standard RFC 4648 Base64 alphabet.
const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Typed failure returned by [`decode_base64_strict`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Base64DecodeError {
    /// Input contained a byte outside the RFC 4648 Standard Base64 alphabet.
    InvalidCharacter,
    /// Input length was not a multiple of four ASCII bytes.
    InvalidLength,
    /// Padding `=` appeared in an invalid position or count.
    InvalidPadding,
    /// Trailing unused padding bits were non-zero (violates RFC 4648 Section 3.5).
    NonCanonicalPadding,
    /// Decoded byte length would exceed the caller-supplied maximum bound.
    OutputTooLarge,
}

impl Display for Base64DecodeError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        let message = match self {
            Self::InvalidCharacter => "Base64 input contains an invalid character.",
            Self::InvalidLength => "Base64 input length must be a multiple of four.",
            Self::InvalidPadding => "Base64 input contains misplaced or excessive padding.",
            Self::NonCanonicalPadding => "Base64 input contains non-zero trailing padding bits.",
            Self::OutputTooLarge => "Decoded Base64 payload exceeds the maximum permitted length.",
        };
        formatter.write_str(message)
    }
}

impl Error for Base64DecodeError {}

/// Decodes a strict RFC 4648 Standard Base64 string with `=` padding up to `max_decoded_bytes`.
///
/// Rejects whitespace, unpadded inputs, misplaced padding, non-alphabet bytes, and non-zero
/// trailing pad bits (RFC 4648 Section 3.5).
///
/// # Errors
///
/// Returns [`Base64DecodeError`] when input length, characters, padding, canonical trailing bits,
/// or output byte bounds are violated.
pub fn decode_base64_strict(
    encoded: &str,
    max_decoded_bytes: usize,
) -> Result<Vec<u8>, Base64DecodeError> {
    let bytes = encoded.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if !bytes.len().is_multiple_of(4) {
        return Err(Base64DecodeError::InvalidLength);
    }

    let padding_count = count_trailing_padding(bytes)?;
    let decoded_len = (bytes.len() / 4)
        .saturating_mul(3)
        .saturating_sub(padding_count);
    if decoded_len > max_decoded_bytes {
        return Err(Base64DecodeError::OutputTooLarge);
    }

    let mut output = Vec::with_capacity(decoded_len);
    let last_chunk_start = bytes.len() - 4;
    let body = bytes.get(..last_chunk_start).unwrap_or_default();
    let final_chunk = bytes.get(last_chunk_start..).unwrap_or_default();

    for chunk in body.chunks_exact(4) {
        decode_full_quantum(chunk, &mut output)?;
    }
    decode_final_quantum(final_chunk, padding_count, &mut output)?;
    Ok(output)
}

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

/// Counts valid trailing `=` padding bytes (`0`, `1`, or `2`) on a non-empty Base64 buffer.
fn count_trailing_padding(bytes: &[u8]) -> Result<usize, Base64DecodeError> {
    let len = bytes.len();
    let last = bytes.get(len - 1).copied().unwrap_or(0);
    let second_last = bytes.get(len - 2).copied().unwrap_or(0);
    let third_last = bytes.get(len - 3).copied().unwrap_or(0);
    let fourth_last = bytes.get(len - 4).copied().unwrap_or(0);

    if fourth_last == b'=' || third_last == b'=' {
        return Err(Base64DecodeError::InvalidPadding);
    }
    if last == b'=' {
        return Ok(if second_last == b'=' { 2 } else { 1 });
    }
    if second_last == b'=' {
        return Err(Base64DecodeError::InvalidPadding);
    }
    Ok(0)
}

/// Decodes one RFC 4648 Standard Base64 ASCII symbol into its 6-bit value (`0..=63`).
const fn decode_base64_sextet(byte: u8) -> Result<u8, Base64DecodeError> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        b'=' => Err(Base64DecodeError::InvalidPadding),
        _ => Err(Base64DecodeError::InvalidCharacter),
    }
}

/// Decodes the final 4-byte quantum honoring `padding_count` (`0`, `1`, or `2`) and canonical bits.
fn decode_final_quantum(
    chunk: &[u8],
    padding_count: usize,
    output: &mut Vec<u8>,
) -> Result<(), Base64DecodeError> {
    let Ok(&[raw_first, raw_second, raw_third, raw_fourth]) = <&[u8; 4]>::try_from(chunk) else {
        return Err(Base64DecodeError::InvalidLength);
    };
    let first = decode_base64_sextet(raw_first)?;
    let second = decode_base64_sextet(raw_second)?;

    match padding_count {
        0 => {
            let third = decode_base64_sextet(raw_third)?;
            let fourth = decode_base64_sextet(raw_fourth)?;
            output.push((first << 2) | (second >> 4));
            output.push((second << 4) | (third >> 2));
            output.push((third << 6) | fourth);
            Ok(())
        }
        1 => {
            let third = decode_base64_sextet(raw_third)?;
            if (third & 0x03) != 0 {
                return Err(Base64DecodeError::NonCanonicalPadding);
            }
            output.push((first << 2) | (second >> 4));
            output.push((second << 4) | (third >> 2));
            Ok(())
        }
        2 => {
            if (second & 0x0F) != 0 {
                return Err(Base64DecodeError::NonCanonicalPadding);
            }
            output.push((first << 2) | (second >> 4));
            Ok(())
        }
        _ => Err(Base64DecodeError::InvalidPadding),
    }
}

/// Decodes one non-final 4-byte Base64 quantum (rejecting any embedded `=` padding).
fn decode_full_quantum(chunk: &[u8], output: &mut Vec<u8>) -> Result<(), Base64DecodeError> {
    let Ok(&[raw_first, raw_second, raw_third, raw_fourth]) = <&[u8; 4]>::try_from(chunk) else {
        return Err(Base64DecodeError::InvalidLength);
    };
    let first = decode_base64_sextet(raw_first)?;
    let second = decode_base64_sextet(raw_second)?;
    let third = decode_base64_sextet(raw_third)?;
    let fourth = decode_base64_sextet(raw_fourth)?;

    output.push((first << 2) | (second >> 4));
    output.push((second << 4) | (third >> 2));
    output.push((third << 6) | fourth);
    Ok(())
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

    #[test]
    fn decode_base64_strict_handles_rfc_4648_vectors_and_roundtrips() {
        let cases = [
            ("", b"".as_slice()),
            ("Zg==", b"f".as_slice()),
            ("Zm8=", b"fo".as_slice()),
            ("Zm9v", b"foo".as_slice()),
            ("Zm9vYg==", b"foob".as_slice()),
            ("Zm9vYmE=", b"fooba".as_slice()),
            ("Zm9vYmFy", b"foobar".as_slice()),
            ("JVBERi0xLjc=", b"%PDF-1.7".as_slice()),
            ("SGVsbG8sIOS4lueVjA==", "Hello, 世界".as_bytes()),
        ];
        for (encoded, expected) in cases {
            let decoded = decode_base64_strict(encoded, 1024).expect("valid RFC 4648 vector");
            assert_eq!(decoded, expected, "decode vector `{encoded}`");
            assert_eq!(encode_base64(&decoded), encoded, "roundtrip `{encoded}`");
        }
    }

    #[test]
    fn decode_base64_strict_rejects_malformed_padding_non_canonical_bits_and_bounds() {
        assert_eq!(
            decode_base64_strict("abc", 64),
            Err(Base64DecodeError::InvalidLength)
        );
        assert_eq!(
            decode_base64_strict("Zm9!", 64),
            Err(Base64DecodeError::InvalidCharacter)
        );
        assert_eq!(
            decode_base64_strict("Zm 9", 64),
            Err(Base64DecodeError::InvalidCharacter)
        );
        assert_eq!(
            decode_base64_strict("====", 64),
            Err(Base64DecodeError::InvalidPadding)
        );
        assert_eq!(
            decode_base64_strict("Z===", 64),
            Err(Base64DecodeError::InvalidPadding)
        );
        assert_eq!(
            decode_base64_strict("Zm=v", 64),
            Err(Base64DecodeError::InvalidPadding)
        );
        assert_eq!(
            decode_base64_strict("Zg==Zm9v", 64),
            Err(Base64DecodeError::InvalidPadding)
        );
        assert_eq!(
            decode_base64_strict("Zh==", 64),
            Err(Base64DecodeError::NonCanonicalPadding)
        );
        assert_eq!(
            decode_base64_strict("Zm9=", 64),
            Err(Base64DecodeError::NonCanonicalPadding)
        );
        assert_eq!(
            decode_base64_strict("Zm9v", 2),
            Err(Base64DecodeError::OutputTooLarge)
        );
        assert_eq!(
            decode_base64_strict("Zm9v", 3).expect("exact bound"),
            b"foo"
        );
        assert_eq!(decode_base64_strict("", 0).expect("empty at 0"), b"");
        assert!(!Base64DecodeError::NonCanonicalPadding
            .to_string()
            .is_empty());
    }
}
