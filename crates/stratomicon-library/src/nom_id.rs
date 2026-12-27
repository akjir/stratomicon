// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `NOM Base 1.0.0` Base62 Entity/Vault ID, safe-ASCII Block ID, directive name, and canonical
//! node address validation and unbiased random ID generation primitives.

use std::collections::hash_map::RandomState;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::hash::{BuildHasher, Hasher};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::sha256::{Sha256, SHA256_DIGEST_BYTES};

/// Default compact length in characters for newly generated random Base62 `<block_id>` values.
pub const NOM_DEFAULT_BLOCK_ID_LEN: usize = 6;

/// Exact required ASCII byte length for `NOM Base 1.0.0` `<entity_id>` and Vault IDs.
pub const NOM_ENTITY_ID_LEN: usize = 10;

/// Maximum raw ASCII byte length of a canonical `<node-address>` (`10 + 7 * (1 + 64)`).
pub const NOM_MAX_ADDRESS_BYTES: usize = 465;

/// Maximum `<block_id>` segments following `<entity_id>` in a canonical `<node-address>`.
pub const NOM_MAX_ADDRESS_DEPTH: usize = 7;

/// Maximum raw ASCII byte length of a `<block_id>` (`1..=64`).
pub const NOM_MAX_BLOCK_ID_LEN: usize = 64;

/// Maximum raw ASCII byte length of a `<directive_name>` (`1..=64`).
pub const NOM_MAX_DIRECTIVE_LEN: usize = 64;

/// Canonical 62-character ASCII Base62 alphabet (`0-9`, `A-Z`, `a-z`).
const BASE62_ALPHABET: &[u8; 62] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// Largest multiple of `62` below `256` (`4 * 62 = 248`) for unbiased rejection sampling.
const BASE62_REJECTION_LIMIT: u8 = 248;

/// Monotonic counter diversifying entropy seeds generated within the same instant.
static ENTROPY_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// Maximum retry iterations when generating a collision-free identifier.
const MAX_ID_GENERATION_ATTEMPTS: usize = 1_024;

/// Typed validation failure returned by [`parse_node_address`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NodeAddressError {
    /// Address syntax, `<entity_id>`, or a `<block_id>` segment contains invalid characters or is empty.
    InvalidIdentifier,
    /// Address exceeds `NOM_MAX_ADDRESS_DEPTH` (`7`) block segments or `NOM_MAX_BLOCK_ID_LEN` (`64`) bytes.
    LimitExceeded,
}

impl Display for NodeAddressError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::InvalidIdentifier => formatter.write_str("invalid node address identifier"),
            Self::LimitExceeded => {
                formatter.write_str("node address depth or length limit exceeded")
            }
        }
    }
}

impl Error for NodeAddressError {}

/// Generates a random Base62 identifier of `length` characters using OS-seeded SHA-256 CTR
/// mixing and unbiased rejection sampling.
#[must_use]
pub fn generate_base62_id(length: usize) -> String {
    let seed = collect_os_entropy_seed();
    generate_base62_id_from_seed(&seed, length)
}

/// Deterministically expands `seed` into an unbiased Base62 identifier of `length` characters
/// via SHA-256 counter mode and rejection sampling (`byte < 248`).
#[must_use]
pub fn generate_base62_id_from_seed(seed: &[u8], length: usize) -> String {
    if length == 0 {
        return String::new();
    }
    let mut output = String::with_capacity(length);
    let mut counter: u64 = 0;

    while output.len() < length {
        let mut hasher = Sha256::new();
        hasher.update(b"stratomicon-base62-id-v1\n");
        hasher.update(seed);
        hasher.update(&counter.to_be_bytes());
        let digest = hasher.finalize();
        append_unbiased_base62_bytes(&digest, length, &mut output);
        counter = counter.wrapping_add(1);
    }

    output
}

/// Generates a fresh 6-character random Base62 `<block_id>` (for example `3xN9rT`).
#[must_use]
pub fn generate_block_id() -> String {
    generate_base62_id(NOM_DEFAULT_BLOCK_ID_LEN)
}

/// Generates a fresh 10-character random Base62 `<entity_id>` or Vault ID (for example `4kM9pQr2Tx`).
#[must_use]
pub fn generate_entity_id() -> String {
    generate_base62_id(NOM_ENTITY_ID_LEN)
}

/// Generates a fresh 6-character random Base62 `<block_id>` guaranteed not to satisfy `is_taken`.
#[must_use]
pub fn generate_unique_block_id<F>(mut is_taken: F) -> Option<String>
where
    F: FnMut(&str) -> bool,
{
    for _ in 0..MAX_ID_GENERATION_ATTEMPTS {
        let candidate = generate_block_id();
        if !is_taken(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// Generates a fresh 10-character random Base62 `<entity_id>` or Vault ID guaranteed not to satisfy `is_taken`.
#[must_use]
pub fn generate_unique_entity_id<F>(mut is_taken: F) -> Option<String>
where
    F: FnMut(&str) -> bool,
{
    for _ in 0..MAX_ID_GENERATION_ATTEMPTS {
        let candidate = generate_entity_id();
        if !is_taken(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// Validates a `NOM Base 1.0.0` safe-ASCII `<block_id>` (`[0-9A-Za-z_-]{1,64}`).
#[must_use]
pub fn is_valid_block_id(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    if bytes.is_empty() || bytes.len() > NOM_MAX_BLOCK_ID_LEN {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

/// Validates a `NOM Base 1.0.0` `<directive_name>` (`<ident-seg> [ "::" <ident-seg> ]`, `1..=64`
/// ASCII bytes, where `<ident-seg>` matches `[a-zA-Z_][a-zA-Z0-9_-]*`).
#[must_use]
pub fn is_valid_directive_name(candidate: &str) -> bool {
    if candidate.is_empty() || candidate.len() > NOM_MAX_DIRECTIVE_LEN {
        return false;
    }
    match candidate.split_once("::") {
        Some((namespace_part, local_part)) => {
            is_valid_directive_segment(namespace_part) && is_valid_directive_segment(local_part)
        }
        None => is_valid_directive_segment(candidate),
    }
}

/// Validates a `NOM Base 1.0.0` 10-character Base62 `<entity_id>` or Vault ID (`[0-9A-Za-z]{10}`).
#[must_use]
pub fn is_valid_entity_id(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    bytes.len() == NOM_ENTITY_ID_LEN && bytes.iter().all(u8::is_ascii_alphanumeric)
}

/// Validates a `NOM Base 1.0.0` canonical node address `<entity_id>[:<block_id>]{0..=7}`
/// without heap allocation.
#[must_use]
pub fn is_valid_node_address(address: &str) -> bool {
    if address.is_empty() {
        return false;
    }
    let mut segments = address.split(':');
    let Some(entity_id) = segments.next() else {
        return false;
    };
    if !is_valid_entity_id(entity_id) {
        return false;
    }

    let mut block_depth: usize = 0;
    for segment in segments {
        block_depth += 1;
        if block_depth > NOM_MAX_ADDRESS_DEPTH || !is_valid_block_id(segment) {
            return false;
        }
    }
    true
}

/// Validates and splits a `NOM Base 1.0.0` canonical node address `<entity_id>[:<block_id>]*`.
///
/// # Errors
///
/// Returns [`NodeAddressError::InvalidIdentifier`] on malformed segments or
/// [`NodeAddressError::LimitExceeded`] when depth exceeds `7` or any `<block_id>` exceeds `64` bytes.
pub fn parse_node_address(address: &str) -> Result<Vec<&str>, NodeAddressError> {
    if address.is_empty() {
        return Err(NodeAddressError::InvalidIdentifier);
    }

    let mut segments = address.split(':');
    let Some(entity_id) = segments.next() else {
        return Err(NodeAddressError::InvalidIdentifier);
    };
    if !is_valid_entity_id(entity_id) {
        return Err(NodeAddressError::InvalidIdentifier);
    }

    let mut parsed = Vec::with_capacity(NOM_MAX_ADDRESS_DEPTH + 1);
    parsed.push(entity_id);
    for segment in segments {
        if parsed.len() > NOM_MAX_ADDRESS_DEPTH {
            return Err(NodeAddressError::LimitExceeded);
        }
        validate_address_block_segment(segment)?;
        parsed.push(segment);
    }
    Ok(parsed)
}

/// Appends unbiased Base62 characters from `digest` into `output` until `target_length` is reached.
fn append_unbiased_base62_bytes(
    digest: &[u8; SHA256_DIGEST_BYTES],
    target_length: usize,
    output: &mut String,
) {
    for &byte in digest {
        if output.len() >= target_length {
            break;
        }
        if byte < BASE62_REJECTION_LIMIT {
            let index = usize::from(byte % 62);
            if let Some(&encoded) = BASE62_ALPHABET.get(index) {
                output.push(char::from(encoded));
            }
        }
    }
}

/// Collects a 256-bit OS-seeded entropy block from `std` `RandomState`, clock, PID, and atomic counter.
fn collect_os_entropy_seed() -> [u8; SHA256_DIGEST_BYTES] {
    let sequence = ENTROPY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let nanoseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |duration| duration.as_nanos());

    let mut hasher = Sha256::new();
    hasher.update(&sample_random_state_u64(sequence).to_be_bytes());
    hasher.update(&sample_random_state_u64(sequence.wrapping_add(1)).to_be_bytes());
    hasher.update(&sample_random_state_u64(sequence.wrapping_add(2)).to_be_bytes());
    hasher.update(&sample_random_state_u64(sequence.wrapping_add(3)).to_be_bytes());
    hasher.update(&nanoseconds.to_be_bytes());
    hasher.update(&process::id().to_be_bytes());
    hasher.update(&sequence.to_be_bytes());
    hasher.finalize()
}

/// Validates one `<ident-seg>` (`[a-zA-Z_][a-zA-Z0-9_-]*`) inside a `NOM Base 1.0.0` `<directive_name>`.
fn is_valid_directive_segment(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && rest
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

/// Draws 64 bits from a fresh OS-seeded `RandomState` instance.
fn sample_random_state_u64(salt: u64) -> u64 {
    let state = RandomState::new();
    let mut sip_hasher = state.build_hasher();
    sip_hasher.write_u64(salt);
    sip_hasher.finish()
}

/// Validates a single `<block_id>` segment of a canonical node address, distinguishing length limits.
fn validate_address_block_segment(segment: &str) -> Result<(), NodeAddressError> {
    if segment.is_empty() {
        return Err(NodeAddressError::InvalidIdentifier);
    }
    if segment.len() > NOM_MAX_BLOCK_ID_LEN {
        return Err(NodeAddressError::LimitExceeded);
    }
    if !is_valid_block_id(segment) {
        return Err(NodeAddressError::InvalidIdentifier);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    #[test]
    fn entity_id_validation_enforces_exact_10_base62_chars() {
        assert!(is_valid_entity_id("4kM9pQr2Tx"));
        assert!(is_valid_entity_id("0000000000"));
        assert!(is_valid_entity_id("zzzzZZZZ99"));

        for invalid in [
            "",
            "4kM9pQr2T",
            "4kM9pQr2Txx",
            "4kM9pQr2-x",
            "4kM9pQr2_x",
            "4kM9pQr2 x",
            "vlt-a1b2c3",
        ] {
            assert!(
                !is_valid_entity_id(invalid),
                "expected invalid entity ID `{invalid}`"
            );
        }
    }

    #[test]
    fn block_id_and_directive_name_validators_enforce_exact_nom_base_rules() {
        assert!(is_valid_block_id("3xN9rT"));
        assert!(is_valid_block_id("7z"));
        assert!(is_valid_block_id("part-1_A"));
        assert!(is_valid_block_id(&"a".repeat(NOM_MAX_BLOCK_ID_LEN)));
        assert!(!is_valid_block_id(""));
        assert!(!is_valid_block_id("bad:colon"));
        assert!(!is_valid_block_id("bad space"));
        assert!(!is_valid_block_id(&"a".repeat(NOM_MAX_BLOCK_ID_LEN + 1)));

        assert!(is_valid_directive_name("NOM"));
        assert!(is_valid_directive_name("_private"));
        assert!(is_valid_directive_name("file-handling"));
        assert!(is_valid_directive_name("app-images::image"));
        assert!(is_valid_directive_name("acme-ext::item_ref"));
        assert!(is_valid_directive_name("_ns::_priv"));
        assert!(is_valid_directive_name(&"a".repeat(NOM_MAX_DIRECTIVE_LEN)));
        assert!(is_valid_directive_name(&format!(
            "a::{}",
            "b".repeat(NOM_MAX_DIRECTIVE_LEN - 3)
        )));
        assert!(!is_valid_directive_name(""));
        assert!(!is_valid_directive_name("7z"));
        assert!(!is_valid_directive_name("-leading"));
        assert!(!is_valid_directive_name("has:colon"));
        assert!(!is_valid_directive_name("::leading"));
        assert!(!is_valid_directive_name("trailing::"));
        assert!(!is_valid_directive_name("triple:::colon"));
        assert!(!is_valid_directive_name("a::b::c"));
        assert!(!is_valid_directive_name("a:b::c"));
        assert!(!is_valid_directive_name("a::0bad"));
        assert!(!is_valid_directive_name("a::-bad"));
        assert!(!is_valid_directive_name(&format!(
            "a::{}",
            "b".repeat(NOM_MAX_DIRECTIVE_LEN - 2)
        )));
        assert!(!is_valid_directive_name(
            &"a".repeat(NOM_MAX_DIRECTIVE_LEN + 1)
        ));
    }

    #[test]
    fn generators_produce_valid_distinct_base62_entity_and_block_ids() {
        let mut entities = BTreeSet::new();
        let mut blocks = BTreeSet::new();
        for _ in 0..128 {
            let entity = generate_entity_id();
            assert!(is_valid_entity_id(&entity), "invalid entity ID `{entity}`");
            entities.insert(entity);

            let block = generate_block_id();
            assert_eq!(block.len(), NOM_DEFAULT_BLOCK_ID_LEN);
            assert!(is_valid_block_id(&block), "invalid block ID `{block}`");
            blocks.insert(block);
        }
        assert_eq!(entities.len(), 128);
        assert_eq!(blocks.len(), 128);
    }

    #[test]
    fn unique_generators_skip_taken_candidates_and_respect_retry_cap() {
        let first = generate_entity_id();
        let second = generate_unique_entity_id(|candidate| candidate == first)
            .expect("unique entity ID must succeed");
        assert_ne!(first, second);
        assert!(is_valid_entity_id(&second));

        let block = generate_unique_block_id(|candidate| candidate == "3xN9rT")
            .expect("unique block ID must succeed");
        assert_ne!(block, "3xN9rT");
        assert!(is_valid_block_id(&block));

        assert_eq!(generate_unique_entity_id(|_| true), None);
        assert_eq!(generate_unique_block_id(|_| true), None);
    }

    #[test]
    fn seeded_base62_generator_is_deterministic_and_unbiased() {
        let first = generate_base62_id_from_seed(b"deterministic-test-seed", 10);
        let second = generate_base62_id_from_seed(b"deterministic-test-seed", 10);
        assert_eq!(first, second);
        assert!(is_valid_entity_id(&first));
        assert_eq!(generate_base62_id_from_seed(b"empty", 0), "");
    }

    #[test]
    fn parse_node_address_handles_valid_depth_bounds_and_errors() {
        assert_eq!(parse_node_address("8jKaCdOkD2"), Ok(vec!["8jKaCdOkD2"]));
        assert_eq!(
            parse_node_address("8jKaCdOkD2:intro:part-1"),
            Ok(vec!["8jKaCdOkD2", "intro", "part-1"])
        );

        let max_depth_address = format!("8jKaCdOkD2:{}", ["a"; NOM_MAX_ADDRESS_DEPTH].join(":"));
        assert_eq!(
            parse_node_address(&max_depth_address)
                .expect("7 block segments valid")
                .len(),
            8
        );

        let max_bytes_segment = "z".repeat(NOM_MAX_BLOCK_ID_LEN);
        let max_bytes_address = format!(
            "8jKaCdOkD2:{}",
            [max_bytes_segment.as_str(); NOM_MAX_ADDRESS_DEPTH].join(":")
        );
        assert_eq!(max_bytes_address.len(), NOM_MAX_ADDRESS_BYTES);
        assert!(parse_node_address(&max_bytes_address).is_ok());

        let too_deep_address = format!("8jKaCdOkD2:{}", ["a"; NOM_MAX_ADDRESS_DEPTH + 1].join(":"));
        assert_eq!(
            parse_node_address(&too_deep_address),
            Err(NodeAddressError::LimitExceeded)
        );

        let overlong_segment = format!("8jKaCdOkD2:{}", "b".repeat(NOM_MAX_BLOCK_ID_LEN + 1));
        assert_eq!(
            parse_node_address(&overlong_segment),
            Err(NodeAddressError::LimitExceeded)
        );

        for invalid in [
            "",
            "bad_id",
            "8jKaCdOkD2:",
            "8jKaCdOkD2::intro",
            "8jKaCdOkD2:a b",
        ] {
            assert_eq!(
                parse_node_address(invalid),
                Err(NodeAddressError::InvalidIdentifier),
                "expected InvalidIdentifier for `{invalid}`"
            );
        }

        for candidate in [
            "",
            "8jKaCdOkD2",
            "8jKaCdOkD2:intro:part-1",
            max_depth_address.as_str(),
            max_bytes_address.as_str(),
            too_deep_address.as_str(),
            overlong_segment.as_str(),
            "bad_id",
            "8jKaCdOkD2:",
            "8jKaCdOkD2::intro",
            "8jKaCdOkD2:a b",
        ] {
            assert_eq!(
                is_valid_node_address(candidate),
                parse_node_address(candidate).is_ok(),
                "zero-alloc parity mismatch for `{candidate}`"
            );
        }

        assert_ne!(NodeAddressError::InvalidIdentifier.to_string(), "");
        assert_ne!(NodeAddressError::LimitExceeded.to_string(), "");
        let error_ref: &dyn Error = &NodeAddressError::LimitExceeded;
        assert!(error_ref.source().is_none());
    }
}
