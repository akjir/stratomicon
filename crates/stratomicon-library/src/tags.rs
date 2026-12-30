// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only canonical hierarchical tag normalization, validation, deduplication, and
//! deterministic three-way set-union merge helpers shared across `.nom` entities and image XMP tags.

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::path::is_forbidden_control_or_bidi;

/// Maximum permitted nesting depth of slash-delimited hierarchical tags (`a/b/c/...`).
pub const MAX_TAG_DEPTH: usize = 32;

/// Maximum permitted UTF-8 byte length of a single normalized hierarchical tag string.
pub const MAX_TAG_LENGTH: usize = 256;

/// Maximum permitted number of distinct tags attached to a single file or entity.
pub const MAX_TAGS_PER_FILE: usize = 128;

/// Structured validation error returned when canonicalizing user-supplied hierarchical tags.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TagError {
    /// Candidate tag was empty after trimming whitespace and leading `#` characters.
    Empty,
    /// Candidate tag exceeded [`MAX_TAG_DEPTH`] slash-delimited hierarchy segments.
    ExceedsMaxDepth,
    /// Candidate tag exceeded [`MAX_TAG_LENGTH`] UTF-8 bytes after normalization.
    ExceedsMaxLength,
    /// Candidate tag contained a forbidden control, `BiDi`, or `BOM` character.
    ForbiddenCharacter,
    /// Tag collection exceeded [`MAX_TAGS_PER_FILE`] distinct tags.
    TooManyTags,
}

impl Display for TagError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::Empty => formatter.write_str("Tag must not be empty."),
            Self::ExceedsMaxDepth => {
                write!(
                    formatter,
                    "Tag exceeds maximum hierarchy depth of {MAX_TAG_DEPTH}."
                )
            }
            Self::ExceedsMaxLength => {
                write!(
                    formatter,
                    "Tag exceeds maximum length of {MAX_TAG_LENGTH} bytes."
                )
            }
            Self::ForbiddenCharacter => {
                formatter.write_str("Tag contains forbidden control or BiDi characters.")
            }
            Self::TooManyTags => {
                write!(
                    formatter,
                    "Tag count exceeds maximum of {MAX_TAGS_PER_FILE} per file."
                )
            }
        }
    }
}

impl Error for TagError {}

/// Deterministically merges three hierarchical tag sets (`base`, `local`, `remote`) using
/// commutative three-way set-union semantics (preserving removals relative to `base` and adding
/// concurrent additions from both sides, capped at [`MAX_TAGS_PER_FILE`]).
#[must_use]
pub fn merge_tag_sets(base: &[String], local: &[String], remote: &[String]) -> Vec<String> {
    let base_map = index_lossy_tags(base);
    let local_map = index_lossy_tags(local);
    let remote_map = index_lossy_tags(remote);

    let mut merged: BTreeMap<String, String> = BTreeMap::new();

    for (key, local_display) in &local_map {
        let kept_from_base = base_map.contains_key(key) && remote_map.contains_key(key);
        let added_locally = !base_map.contains_key(key);
        if kept_from_base || added_locally {
            let chosen = match remote_map.get(key) {
                Some(remote_display) => pick_commutative_display(local_display, remote_display),
                None => local_display.clone(),
            };
            merged.insert(key.clone(), chosen);
        }
    }

    for (key, remote_display) in &remote_map {
        let added_remotely = !base_map.contains_key(key);
        if added_remotely {
            merged
                .entry(key.clone())
                .and_modify(|existing| {
                    *existing = pick_commutative_display(existing, remote_display);
                })
                .or_insert_with(|| remote_display.clone());
        }
    }

    merged.into_values().take(MAX_TAGS_PER_FILE).collect()
}

/// Normalizes and strictly validates a single flat or hierarchical (`#tag/subtag`) tag string.
///
/// Strips leading `#` markers, normalizes `\` separators to `/`, trims segments, collapses empty
/// slash segments, rejects control/`BiDi`/`BOM` characters, and enforces [`MAX_TAG_DEPTH`] and
/// [`MAX_TAG_LENGTH`].
///
/// # Errors
///
/// Returns [`TagError`] when `raw` is empty, contains forbidden characters, or exceeds bounds.
pub fn normalize_tag(raw: &str) -> Result<String, TagError> {
    let trimmed = raw.trim();
    if trimmed.chars().any(is_forbidden_tag_char) {
        return Err(TagError::ForbiddenCharacter);
    }

    let stripped = trimmed.trim_start_matches('#').trim();
    if stripped.is_empty() {
        return Err(TagError::Empty);
    }

    let mut normalized = String::with_capacity(stripped.len().min(MAX_TAG_LENGTH));
    let mut depth: usize = 0;

    for raw_segment in stripped.split(['/', '\\']) {
        let segment = raw_segment.trim();
        if segment.is_empty() {
            continue;
        }
        depth = depth.saturating_add(1);
        if depth > MAX_TAG_DEPTH {
            return Err(TagError::ExceedsMaxDepth);
        }
        let added_len = segment.len().saturating_add(usize::from(depth > 1));
        if normalized.len().saturating_add(added_len) > MAX_TAG_LENGTH {
            return Err(TagError::ExceedsMaxLength);
        }
        if depth > 1 {
            normalized.push('/');
        }
        normalized.push_str(segment);
    }

    if depth == 0 {
        return Err(TagError::Empty);
    }
    Ok(normalized)
}

/// Returns the canonical lowercase lookup key for an already-normalized or raw tag string.
#[must_use]
pub fn normalize_tag_key(tag: &str) -> String {
    tag.to_lowercase()
}

/// Strictly validates, case-insensitively deduplicates, and canonically sorts a user-supplied tag
/// list (ordered by lowercase key), enforcing [`MAX_TAGS_PER_FILE`] before accepting the `(N+1)`th
/// distinct tag.
///
/// # Errors
///
/// Returns [`TagError`] when any tag is invalid or the deduplicated count exceeds
/// [`MAX_TAGS_PER_FILE`].
pub fn normalize_tag_list<S: AsRef<str>>(raw_tags: &[S]) -> Result<Vec<String>, TagError> {
    let mut by_key: BTreeMap<String, String> = BTreeMap::new();
    for raw in raw_tags {
        let normalized = normalize_tag(raw.as_ref())?;
        let key = normalize_tag_key(&normalized);
        if !by_key.contains_key(&key) {
            if by_key.len() >= MAX_TAGS_PER_FILE {
                return Err(TagError::TooManyTags);
            }
            by_key.insert(key, normalized);
        }
    }
    Ok(by_key.into_values().collect())
}

/// Leniently normalizes an external or third-party tag list, skipping malformed/oversized items,
/// deduplicating case-insensitively, sorting canonically by lowercase key, and capping at
/// [`MAX_TAGS_PER_FILE`].
#[must_use]
pub fn normalize_tag_list_lossy<S: AsRef<str>>(raw_tags: &[S]) -> Vec<String> {
    index_lossy_tags(raw_tags).into_values().collect()
}

/// Returns all hierarchical prefix slices from root to leaf for a normalized tag path.
///
/// For `"Travel/Europe/Italy"`, yields `["Travel", "Travel/Europe", "Travel/Europe/Italy"]`.
#[must_use]
pub fn tag_ancestor_paths(tag: &str) -> Vec<&str> {
    if tag.is_empty() {
        return Vec::new();
    }
    let mut ancestors = Vec::new();
    for (byte_index, byte) in tag.bytes().enumerate() {
        if byte == b'/' && byte_index > 0 {
            if let Some(prefix) = tag.get(..byte_index) {
                ancestors.push(prefix);
            }
        }
    }
    ancestors.push(tag);
    ancestors
}

/// Returns the terminal leaf segment of a normalized hierarchical tag path.
#[must_use]
pub fn tag_leaf_segment(tag: &str) -> &str {
    tag.rsplit('/').next().unwrap_or(tag)
}

/// Indexes leniently normalized tags into a sorted `lowercase_key -> display` map capped at
/// [`MAX_TAGS_PER_FILE`].
fn index_lossy_tags<S: AsRef<str>>(raw_tags: &[S]) -> BTreeMap<String, String> {
    let mut by_key: BTreeMap<String, String> = BTreeMap::new();
    for raw in raw_tags {
        let Ok(normalized) = normalize_tag(raw.as_ref()) else {
            continue;
        };
        let key = normalize_tag_key(&normalized);
        if !by_key.contains_key(&key) {
            if by_key.len() >= MAX_TAGS_PER_FILE {
                break;
            }
            by_key.insert(key, normalized);
        }
    }
    by_key
}

/// Returns true when `character` is forbidden inside any Stratomicon tag value.
const fn is_forbidden_tag_char(character: char) -> bool {
    is_forbidden_control_or_bidi(character) || character == '\u{FEFF}'
}

/// Selects a deterministic, commutative display casing when two sides carry the same tag key.
fn pick_commutative_display(left: &str, right: &str) -> String {
    if left <= right {
        left.to_owned()
    } else {
        right.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_tag_handles_hashes_slashes_and_whitespace() {
        assert_eq!(
            normalize_tag("  ##Travel / Europe\\Italy//Rome  "),
            Ok("Travel/Europe/Italy/Rome".to_owned())
        );
        assert_eq!(normalize_tag("#work"), Ok("work".to_owned()));
        assert_eq!(
            normalize_tag("Übersicht/Straße/München"),
            Ok("Übersicht/Straße/München".to_owned())
        );
    }

    #[test]
    fn normalize_tag_enforces_bounds_and_rejects_control_or_bidi() {
        assert_eq!(normalize_tag(""), Err(TagError::Empty));
        assert_eq!(normalize_tag("###  /// "), Err(TagError::Empty));
        assert_eq!(
            normalize_tag("ok\u{202E}spoof"),
            Err(TagError::ForbiddenCharacter)
        );
        assert_eq!(
            normalize_tag("line\nbreak"),
            Err(TagError::ForbiddenCharacter)
        );
        assert_eq!(
            normalize_tag("\u{FEFF}bom"),
            Err(TagError::ForbiddenCharacter)
        );

        let exact_depth = (0..MAX_TAG_DEPTH)
            .map(|_| "a")
            .collect::<Vec<_>>()
            .join("/");
        assert!(normalize_tag(&exact_depth).is_ok());

        let too_deep = (0..=MAX_TAG_DEPTH)
            .map(|_| "a")
            .collect::<Vec<_>>()
            .join("/");
        assert_eq!(normalize_tag(&too_deep), Err(TagError::ExceedsMaxDepth));

        let exact_len = "x".repeat(MAX_TAG_LENGTH);
        assert_eq!(normalize_tag(&exact_len), Ok(exact_len));

        let too_long = "x".repeat(MAX_TAG_LENGTH + 1);
        assert_eq!(normalize_tag(&too_long), Err(TagError::ExceedsMaxLength));
    }

    #[test]
    fn normalize_tag_list_deduplicates_sorts_and_caps() {
        let normalized = normalize_tag_list(&[
            "#Travel/Italy",
            "travel/italy",
            "Animals/Cats",
            "#animals/cats",
        ]);
        assert_eq!(
            normalized,
            Ok(vec!["Animals/Cats".to_owned(), "Travel/Italy".to_owned()])
        );

        let exact_cap: Vec<String> = (0..MAX_TAGS_PER_FILE).map(|i| format!("tag-{i}")).collect();
        assert_eq!(
            normalize_tag_list(&exact_cap).map(|list| list.len()),
            Ok(MAX_TAGS_PER_FILE)
        );

        let over_cap: Vec<String> = (0..=MAX_TAGS_PER_FILE)
            .map(|i| format!("tag-{i}"))
            .collect();
        assert_eq!(normalize_tag_list(&over_cap), Err(TagError::TooManyTags));

        let lossy = normalize_tag_list_lossy(&over_cap);
        assert_eq!(lossy.len(), MAX_TAGS_PER_FILE);
    }

    #[test]
    fn tag_ancestors_and_leaf_extract_hierarchy_cleanly() {
        assert_eq!(
            tag_ancestor_paths("Travel/Europe/Italy"),
            vec!["Travel", "Travel/Europe", "Travel/Europe/Italy"]
        );
        assert_eq!(tag_leaf_segment("Travel/Europe/Italy"), "Italy");
        assert_eq!(tag_leaf_segment("Solo"), "Solo");
        assert_eq!(tag_ancestor_paths(""), Vec::<&str>::new());
    }

    #[test]
    fn merge_tag_sets_is_commutative_and_respects_additions_and_removals() {
        let base = vec!["Shared/Old".to_owned(), "Keep".to_owned()];
        let local = vec!["Keep".to_owned(), "Local/New".to_owned()];
        let remote = vec![
            "Shared/Old".to_owned(),
            "Keep".to_owned(),
            "Remote/New".to_owned(),
        ];

        let merged_lr = merge_tag_sets(&base, &local, &remote);
        let merged_rl = merge_tag_sets(&base, &remote, &local);
        assert_eq!(merged_lr, merged_rl);
        assert_eq!(
            merged_lr,
            vec![
                "Keep".to_owned(),
                "Local/New".to_owned(),
                "Remote/New".to_owned(),
            ]
        );

        // Concurrent same-key additions with differing case resolve commutatively.
        let case_lr = merge_tag_sets(
            &[],
            &["travel/italy".to_owned()],
            &["Travel/Italy".to_owned()],
        );
        let case_rl = merge_tag_sets(
            &[],
            &["Travel/Italy".to_owned()],
            &["travel/italy".to_owned()],
        );
        assert_eq!(case_lr, case_rl);
        assert_eq!(case_lr, vec!["Travel/Italy".to_owned()]);
    }
}
