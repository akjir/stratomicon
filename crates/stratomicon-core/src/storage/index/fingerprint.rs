// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic SHA-256 fingerprinting of active `STRAT-RULESET 0.5.0` compiled registries
//! for incremental `SQLite` `FieldRef` link and Layer 2 validation cache invalidation.

use stratomicon_library::Sha256;
use stratomicon_ruleset::{
    ArgSlotKind, ArgSlotRule, BlockRefBound, BlockRule, BlocksMode, CompiledRegistry, EntityRule,
    FieldRule, RulesetOrigin, SubBlockRule, TargetSelector, UnknownMemberPolicy, WildcardFieldRule,
};

/// Domain separator prefix for deterministic ruleset fingerprint hashing.
const RULESET_FINGERPRINT_DOMAIN: &[u8] = b"stratomicon-index-ruleset-fingerprint-v2\0";

/// Computes a deterministic SHA-256 fingerprint of active rulesets affecting `FieldRef` link indexing.
#[must_use]
pub(super) fn compute_ruleset_fingerprint(registry: &CompiledRegistry) -> String {
    let mut hasher = Sha256::new();
    hasher.update(RULESET_FINGERPRINT_DOMAIN);

    hash_usize(&mut hasher, registry.rulesets().len());
    for meta in registry.rulesets() {
        hash_str(&mut hasher, &meta.entity_id);
        hash_str(&mut hasher, &meta.namespace);
        hash_origin(&mut hasher, meta.origin);
        hash_str(&mut hasher, &meta.ruleset_spec);
        hash_str(&mut hasher, &meta.version);
    }

    hash_usize(&mut hasher, registry.entity_rules().len());
    for rule in registry.entity_rules() {
        hash_entity_rule(&mut hasher, rule);
    }

    hash_usize(&mut hasher, registry.all_block_rules().len());
    for rule in registry.all_block_rules() {
        hash_block_rule(&mut hasher, rule);
    }

    hash_usize(&mut hasher, registry.all_sub_block_rules().len());
    for rule in registry.all_sub_block_rules() {
        hash_sub_block_rule(&mut hasher, rule);
    }

    hasher.finalize_hex()
}

/// Feeds all validation- and link-relevant metadata of an argument slot into `hasher`.
fn hash_arg_slot(hasher: &mut Sha256, slot: &ArgSlotRule) {
    hash_str(hasher, slot.primitive_type().as_str());
    hasher.update(if slot.optional() { b"\x01" } else { b"\x00" });
    match slot.kind() {
        ArgSlotKind::Fixed(position) => {
            hasher.update(b"F");
            hasher.update(&[position]);
        }
        ArgSlotKind::Rest { max_args, min_args } => {
            hasher.update(b"R");
            hash_usize(hasher, min_args);
            hash_usize(hasher, max_args);
        }
    }
    hash_usize(hasher, slot.enum_values().len());
    for member in slot.enum_values() {
        hash_str(hasher, member);
    }
    if let Some(range) = slot.int_range() {
        hasher.update(b"\x01");
        hasher.update(&range.min.to_le_bytes());
        hasher.update(&range.max.to_le_bytes());
    } else {
        hasher.update(b"\x00");
    }
    if let Some(range) = slot.float_range() {
        hasher.update(b"\x01");
        hasher.update(&range.min.to_bits().to_le_bytes());
        hasher.update(&range.max.to_bits().to_le_bytes());
    } else {
        hasher.update(b"\x00");
    }
    if let Some(range) = slot.length_range() {
        hasher.update(b"\x01");
        hash_usize(hasher, range.min);
        hash_usize(hasher, range.max);
    } else {
        hasher.update(b"\x00");
    }
}

/// Feeds explicit child block references and cardinality bounds into `hasher`.
fn hash_block_refs(hasher: &mut Sha256, refs: &[BlockRefBound]) {
    hash_usize(hasher, refs.len());
    for bound in refs {
        hash_str(hasher, &bound.directive);
        hash_usize(hasher, bound.min);
        hash_usize(hasher, bound.max);
    }
}

/// Feeds one compiled [`BlockRule`]'s schema structure into `hasher`.
fn hash_block_rule(hasher: &mut Sha256, rule: &BlockRule) {
    hash_str(hasher, rule.directive());
    hash_str(hasher, rule.namespace());
    hash_target_selector(hasher, rule.applies_to());
    hash_blocks_mode(hasher, rule.sub_blocks_mode());
    hasher.update(if rule.embed_blocks() {
        b"\x01"
    } else {
        b"\x00"
    });
    hash_unknown_policy(hasher, rule.unknown_sub_blocks());
    hash_unknown_policy(hasher, rule.unknown_fields());
    hash_opt_usize(hasher, rule.max_stmts());
    hash_block_refs(hasher, rule.sub_block_refs());
    hash_field_rules(hasher, rule.fields(), rule.any_field());
}

/// Feeds a [`BlocksMode`] discriminant into `hasher`.
fn hash_blocks_mode(hasher: &mut Sha256, mode: BlocksMode) {
    let tag = match mode {
        BlocksMode::Closed => b"closed",
        BlocksMode::Open => b"open\0\0",
    };
    hasher.update(tag);
}

/// Feeds one compiled [`EntityRule`]'s schema structure into `hasher`.
fn hash_entity_rule(hasher: &mut Sha256, rule: &EntityRule) {
    hash_str(hasher, rule.directive());
    hash_str(hasher, rule.namespace());
    hash_blocks_mode(hasher, rule.blocks_mode());
    hash_unknown_policy(hasher, rule.unknown_blocks());
    hash_unknown_policy(hasher, rule.unknown_fields());
    hash_opt_usize(hasher, rule.max_blocks());
    hash_opt_usize(hasher, rule.max_stmts());
    hash_block_refs(hasher, rule.allow_blocks());
    hash_field_rules(hasher, rule.fields(), rule.any_field());
}

/// Feeds named and wildcard field cardinality and argument slots into `hasher`.
fn hash_field_rules(
    hasher: &mut Sha256,
    fields: &[FieldRule],
    wildcard: Option<&WildcardFieldRule>,
) {
    hash_usize(hasher, fields.len());
    for field in fields {
        hash_str(hasher, field.name());
        hash_usize(hasher, field.min_occurrences());
        hash_usize(hasher, field.max_occurrences());
        hash_slot_list(hasher, field.fixed_args(), field.rest_arg());
    }
    if let Some(any) = wildcard {
        hasher.update(b"\x01");
        hash_usize(hasher, any.min_occurrences());
        hash_usize(hasher, any.max_occurrences());
        hasher.update(if any.unique_keys() { b"\x01" } else { b"\x00" });
        hash_slot_list(hasher, any.fixed_args(), any.rest_arg());
    } else {
        hasher.update(b"\x00");
    }
}

/// Feeds an optional `usize` bound into `hasher`.
fn hash_opt_usize(hasher: &mut Sha256, value: Option<usize>) {
    match value {
        Some(bound) => {
            hasher.update(b"\x01");
            hash_usize(hasher, bound);
        }
        None => hasher.update(b"\x00"),
    }
}

/// Feeds a [`RulesetOrigin`] tag into `hasher`.
fn hash_origin(hasher: &mut Sha256, origin: RulesetOrigin) {
    let tag = match origin {
        RulesetOrigin::Core => b"core\0\0\0\0",
        RulesetOrigin::External => b"external",
    };
    hasher.update(tag);
}

/// Feeds fixed and variadic argument slots into `hasher`.
fn hash_slot_list(hasher: &mut Sha256, fixed: &[ArgSlotRule], rest: Option<&ArgSlotRule>) {
    hash_usize(hasher, fixed.len());
    for slot in fixed {
        hash_arg_slot(hasher, slot);
    }
    if let Some(rest_slot) = rest {
        hasher.update(b"\x01");
        hash_arg_slot(hasher, rest_slot);
    } else {
        hasher.update(b"\x00");
    }
}

/// Feeds a length-prefixed UTF-8 string followed by a NUL separator into `hasher`.
fn hash_str(hasher: &mut Sha256, value: &str) {
    hash_usize(hasher, value.len());
    hasher.update(value.as_bytes());
    hasher.update(b"\0");
}

/// Feeds one compiled [`SubBlockRule`]'s schema structure into `hasher`.
fn hash_sub_block_rule(hasher: &mut Sha256, rule: &SubBlockRule) {
    hash_str(hasher, rule.directive());
    hash_str(hasher, rule.namespace());
    hasher.update(if rule.is_plugin_private() {
        b"\x01"
    } else {
        b"\x00"
    });
    hash_target_selector(hasher, rule.parents());
    hash_blocks_mode(hasher, rule.sub_blocks_mode());
    hasher.update(if rule.embed_blocks() {
        b"\x01"
    } else {
        b"\x00"
    });
    hash_unknown_policy(hasher, rule.unknown_sub_blocks());
    hash_unknown_policy(hasher, rule.unknown_fields());
    hash_opt_usize(hasher, rule.max_stmts());
    hash_block_refs(hasher, rule.sub_block_refs());
    hash_field_rules(hasher, rule.fields(), rule.any_field());
}

/// Feeds an [`UnknownMemberPolicy`] tag into `hasher`.
fn hash_unknown_policy(hasher: &mut Sha256, policy: UnknownMemberPolicy) {
    let tag = match policy {
        UnknownMemberPolicy::Preserve => b"P",
        UnknownMemberPolicy::Reject => b"R",
        UnknownMemberPolicy::Warn => b"W",
    };
    hasher.update(tag);
}

/// Feeds a [`TargetSelector`] into `hasher`.
fn hash_target_selector(hasher: &mut Sha256, selector: &TargetSelector) {
    match selector {
        TargetSelector::Wildcard => hasher.update(b"*\0"),
        TargetSelector::Explicit(targets) => {
            hasher.update(b"E\0");
            hash_usize(hasher, targets.len());
            for target in targets {
                hash_str(hasher, target);
            }
        }
    }
}

/// Feeds a canonical 8-byte little-endian count into `hasher`.
fn hash_usize(hasher: &mut Sha256, value: usize) {
    let encoded = u64::try_from(value).unwrap_or(u64::MAX);
    hasher.update(&encoded.to_le_bytes());
}
