// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, deterministic, commutative, clock-free Layer 2 block-internal merge extension
//! ([`SettingsBlockMerger`]) for synced `<vault>/.stratomicon/config.nom` (`NOM-SYNC-017`).
//!
//! Merges concurrent edits to distinct scalar fields per `<field_name>`, merges `list <key>`
//! sub-blocks atomically as a unit, and merges `record <key>` sub-blocks recursively by child key
//! and entry ID so concurrent multi-device bookmark, preset, and option updates converge cleanly.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{
    format_canonical_top_level_block, BlockMember, BlockNode, FieldNode,
};

use crate::sync::nom_reconcile::{Layer2BlockMergeOutcome, Layer2BlockMerger};

use super::nom_codec::{NOM_LIST_SUB_BLOCK_DIRECTIVE, NOM_RECORD_SUB_BLOCK_DIRECTIVE};
use super::types::{
    MAX_SETTINGS_KEYS_PER_SCOPE, MAX_SYNCED_NOM_DEPTH, MAX_SYNCED_SETTINGS_FILE_BYTES,
    MAX_SYNCED_TOTAL_BLOCKS, VAULT_SHARED_ENTITY_DIRECTIVE,
};

/// Deterministic tie-break winner side (`NOM-SYNC-013` Step 4).
#[derive(Clone, Copy, Eq, PartialEq)]
enum WinnerSide {
    Local,
    Remote,
}

/// Indexed view of direct children inside one scope or `record` block keyed by member key.
struct IndexedMembers<'a> {
    by_key: BTreeMap<&'a str, &'a BlockMember>,
}

/// Pure Layer 2 block-internal 3-way merger for `config` entities (`STRAT-CONFIG-015`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct SettingsBlockMerger;

impl SettingsBlockMerger {
    /// Creates a new stateless [`SettingsBlockMerger`].
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl Layer2BlockMerger for SettingsBlockMerger {
    fn merge_block(
        &self,
        entity_directive: &str,
        baseline_block: Option<&BlockNode>,
        local_block: &BlockNode,
        remote_block: &BlockNode,
    ) -> Layer2BlockMergeOutcome {
        if entity_directive != VAULT_SHARED_ENTITY_DIRECTIVE
            || local_block.directive != remote_block.directive
        {
            return Layer2BlockMergeOutcome::Fallback;
        }
        // Idempotence fast-path (NOM-SYNC-017 #3).
        if local_block.children == remote_block.children {
            return Layer2BlockMergeOutcome::Fallback;
        }
        // Key-map eligibility check across all involved blocks (NOM-SYNC-017 #7).
        if !block_tree_has_unique_keys(local_block)
            || !block_tree_has_unique_keys(remote_block)
            || baseline_block.is_some_and(|base| !block_tree_has_unique_keys(base))
        {
            return Layer2BlockMergeOutcome::Fallback;
        }
        let winner = select_deterministic_winner(local_block, remote_block);
        let base_children = baseline_block
            .filter(|base| base.directive == local_block.directive)
            .map(|base| base.children.as_slice());
        let Some(merged_children) = merge_children_3way(
            base_children,
            &local_block.children,
            &remote_block.children,
            winner,
            2,
        ) else {
            return Layer2BlockMergeOutcome::Fallback;
        };
        let mut sub_blocks_total = 1usize;
        if !validate_merged_members(&merged_children, 2, &mut sub_blocks_total) {
            return Layer2BlockMergeOutcome::Fallback;
        }
        let merged_block = BlockNode {
            attributes: BTreeMap::new(),
            children: merged_children,
            directive: local_block.directive.clone(),
            id: local_block.id.clone(),
            modified: local_block.modified.max(remote_block.modified),
            span: None,
        };
        if format_canonical_top_level_block(&merged_block).len() > MAX_SYNCED_SETTINGS_FILE_BYTES {
            return Layer2BlockMergeOutcome::Fallback;
        }
        Layer2BlockMergeOutcome::Merged(merged_block.children)
    }
}

/// Checks recursively that every node has unique sibling keys across fields and sub-blocks.
fn block_tree_has_unique_keys(block: &BlockNode) -> bool {
    let mut seen = BTreeSet::new();
    for member in &block.children {
        let key = member_key(member);
        if !seen.insert(key) {
            return false;
        }
        if let BlockMember::SubBlock(sub_block) = member {
            if sub_block.directive == NOM_RECORD_SUB_BLOCK_DIRECTIVE
                && !block_tree_has_unique_keys(sub_block)
            {
                return false;
            }
        }
    }
    true
}

/// Indexes direct members of a scope or `record` block by unique key.
fn index_members(members: &[BlockMember]) -> IndexedMembers<'_> {
    let mut by_key = BTreeMap::new();
    for member in members {
        by_key.insert(member_key(member), member);
    }
    IndexedMembers { by_key }
}

/// Returns the canonical key identifying a direct field or sub-block member.
#[must_use]
fn member_key(member: &BlockMember) -> &str {
    match member {
        BlockMember::Field(field) => field.name.as_str(),
        BlockMember::SubBlock(sub_block) => sub_block.id.as_str(),
    }
}

/// Recursively merges child statements of a scope or `record` block against optional baseline `B`.
fn merge_children_3way(
    base_members: Option<&[BlockMember]>,
    local_members: &[BlockMember],
    remote_members: &[BlockMember],
    winner: WinnerSide,
    body_depth: usize,
) -> Option<Vec<BlockMember>> {
    if body_depth > MAX_SYNCED_NOM_DEPTH {
        return None;
    }
    let base_index = base_members.map(index_members);
    let local_index = index_members(local_members);
    let remote_index = index_members(remote_members);

    let mut all_keys: BTreeSet<&str> = BTreeSet::new();
    all_keys.extend(local_index.by_key.keys().copied());
    all_keys.extend(remote_index.by_key.keys().copied());

    let mut merged_fields: Vec<FieldNode> = Vec::new();
    let mut merged_sub_blocks: Vec<BlockNode> = Vec::new();

    for key in all_keys {
        let base_entry = base_index
            .as_ref()
            .and_then(|index| index.by_key.get(key).copied());
        let local_entry = local_index.by_key.get(key).copied();
        let remote_entry = remote_index.by_key.get(key).copied();

        let chosen = match (local_entry, remote_entry) {
            (Some(local_member), Some(remote_member)) => Some(merge_present_both(
                base_entry,
                local_member,
                remote_member,
                winner,
                body_depth,
            )?),
            (Some(local_member), None) => {
                merge_present_one_side(base_entry, local_member, WinnerSide::Local, winner)
            }
            (None, Some(remote_member)) => {
                merge_present_one_side(base_entry, remote_member, WinnerSide::Remote, winner)
            }
            (None, None) => None,
        };

        if let Some(member) = chosen {
            match member {
                BlockMember::Field(field) => merged_fields.push(field),
                BlockMember::SubBlock(sub_block) => merged_sub_blocks.push(sub_block),
            }
        }
    }

    merged_fields.sort_by(|left, right| left.name.as_bytes().cmp(right.name.as_bytes()));
    merged_sub_blocks.sort_by(|left, right| {
        left.directive
            .as_bytes()
            .cmp(right.directive.as_bytes())
            .then_with(|| left.id.as_bytes().cmp(right.id.as_bytes()))
    });

    let mut output = Vec::with_capacity(merged_fields.len() + merged_sub_blocks.len());
    output.extend(merged_fields.into_iter().map(BlockMember::Field));
    output.extend(merged_sub_blocks.into_iter().map(BlockMember::SubBlock));
    if output.len() > MAX_SETTINGS_KEYS_PER_SCOPE {
        return None;
    }
    Some(output)
}

/// Resolves a key present in BOTH `local` and `remote`.
fn merge_present_both(
    base_entry: Option<&BlockMember>,
    local_member: &BlockMember,
    remote_member: &BlockMember,
    winner: WinnerSide,
    body_depth: usize,
) -> Option<BlockMember> {
    if local_member == remote_member {
        return Some(local_member.clone());
    }
    if base_entry == Some(local_member) {
        return Some(remote_member.clone());
    }
    if base_entry == Some(remote_member) {
        return Some(local_member.clone());
    }
    // Both sides changed this key concurrently relative to baseline (or both added differently).
    // Recurse ONLY when both sides are `record` sub-blocks; `list` sub-blocks and scalars resolve atomically via `W`.
    if let (BlockMember::SubBlock(local_sub), BlockMember::SubBlock(remote_sub)) =
        (local_member, remote_member)
    {
        if local_sub.directive == NOM_RECORD_SUB_BLOCK_DIRECTIVE
            && remote_sub.directive == NOM_RECORD_SUB_BLOCK_DIRECTIVE
        {
            let base_sub_children = match base_entry {
                Some(BlockMember::SubBlock(base_sub))
                    if base_sub.directive == NOM_RECORD_SUB_BLOCK_DIRECTIVE =>
                {
                    Some(base_sub.children.as_slice())
                }
                _ => None,
            };
            let merged_children = merge_children_3way(
                base_sub_children,
                &local_sub.children,
                &remote_sub.children,
                winner,
                body_depth + 1,
            )?;
            return Some(BlockMember::SubBlock(BlockNode {
                attributes: BTreeMap::new(),
                children: merged_children,
                directive: NOM_RECORD_SUB_BLOCK_DIRECTIVE.to_owned(),
                id: local_sub.id.clone(),
                modified: None,
                span: None,
            }));
        }
        if local_sub.directive == NOM_LIST_SUB_BLOCK_DIRECTIVE
            && remote_sub.directive == NOM_LIST_SUB_BLOCK_DIRECTIVE
        {
            let picked = match winner {
                WinnerSide::Local => local_member.clone(),
                WinnerSide::Remote => remote_member.clone(),
            };
            return Some(picked);
        }
    }
    let picked = match winner {
        WinnerSide::Local => local_member.clone(),
        WinnerSide::Remote => remote_member.clone(),
    };
    Some(picked)
}

/// Resolves a key present in only one side (`side`) while absent in the opposing side.
fn merge_present_one_side(
    base_entry: Option<&BlockMember>,
    member: &BlockMember,
    side: WinnerSide,
    winner: WinnerSide,
) -> Option<BlockMember> {
    match base_entry {
        // Key did not exist in baseline -> `side` added it.
        None => Some(member.clone()),
        // Key existed in baseline and `side` did not modify it -> opposing side deleted it.
        Some(base_member) if base_member == member => None,
        // Concurrent edit on `side` vs delete on opposing side -> follow deterministic winner `W`.
        Some(_) => {
            if winner == side {
                Some(member.clone())
            } else {
                None
            }
        }
    }
}

/// Selects the deterministic winner `W` matching `NOM-SYNC-013` Step 4 (later `block.modified`,
/// tie-breaking by greater canonical `NOM-SER-002` UTF-8 bytes of the Top-Level Block alone).
fn select_deterministic_winner(local_block: &BlockNode, remote_block: &BlockNode) -> WinnerSide {
    match local_block.modified.cmp(&remote_block.modified) {
        Ordering::Greater => WinnerSide::Local,
        Ordering::Less => WinnerSide::Remote,
        Ordering::Equal => {
            let local_bytes = format_canonical_top_level_block(local_block);
            let remote_bytes = format_canonical_top_level_block(remote_block);
            if local_bytes.as_bytes() >= remote_bytes.as_bytes() {
                WinnerSide::Local
            } else {
                WinnerSide::Remote
            }
        }
    }
}

/// Enforces `NOM-SYNC-017` #5 bounds on the merged member tree before accepting the merge.
fn validate_merged_members(
    members: &[BlockMember],
    body_depth: usize,
    sub_blocks_total: &mut usize,
) -> bool {
    if body_depth > MAX_SYNCED_NOM_DEPTH || members.len() > MAX_SETTINGS_KEYS_PER_SCOPE {
        return false;
    }
    for member in members {
        if let BlockMember::SubBlock(sub_block) = member {
            *sub_blocks_total = sub_blocks_total.saturating_add(1);
            if *sub_blocks_total > MAX_SYNCED_TOTAL_BLOCKS {
                return false;
            }
            if !validate_merged_members(&sub_block.children, body_depth + 1, sub_blocks_total) {
                return false;
            }
        }
    }
    true
}
