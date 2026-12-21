// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deferred raw `arg` Sub-Block field capture preserving source declaration order before `type`
//! constraint evaluation (`STRAT-RULESET-006`, `STRAT-RULESET-009`).

use stratomicon_library::nom_base::model::FieldNode;

use crate::arg_parser::sink::{
    extract_single_bare_word, parse_description_field, push_duplicate_field, push_meta_arg_error,
    push_unknown_field, single_arg_or_field_span, ErrorSink,
};
use crate::model::PrimitiveType;

/// Bitflag indicating `max_args` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_MAX_ARGS: u16 = 1 << 0;

/// Bitflag indicating `min_args` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_MIN_ARGS: u16 = 1 << 1;

/// Bitflag indicating `type` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_TYPE: u16 = 1 << 2;

/// Bitflag indicating `values` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_VALUES: u16 = 1 << 3;

/// Maximum number of distinct deferred singleton fields inside one `arg` Sub-Block.
const MAX_DEFERRED_ARG_FIELDS: usize = 7;

/// Bitflag indicating `default` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_DEFAULT: u16 = 1 << 4;

/// Bitflag indicating `description` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_DESCRIPTION: u16 = 1 << 5;

/// Total distinct singleton `SEEN_ARG_*` bitflags tracked in `u16`.
const SEEN_ARG_FLAG_COUNT: u32 = 9;

/// Bitflag indicating `length` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_LENGTH: u16 = 1 << 6;

/// Bitflag indicating `optional` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_OPTIONAL: u16 = 1 << 7;

/// Bitflag indicating `range` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_RANGE: u16 = 1 << 8;

const _: () = assert!(SEEN_ARG_FLAG_COUNT <= u16::BITS);

/// Deferred `arg` field category tracked in source declaration order.
#[derive(Clone, Copy, Default)]
pub(super) enum ArgFieldKind {
    /// Deferred `default` value constraint.
    #[default]
    Default,
    /// Deferred `length` bound constraint.
    Length,
    /// Deferred `max_args` variadic tail ceiling.
    MaxArgs,
    /// Deferred `min_args` variadic tail floor.
    MinArgs,
    /// Deferred `optional` fixed-slot flag.
    Optional,
    /// Deferred `range` numeric bound constraint.
    Range,
    /// Deferred `values` closed enum set.
    Values,
}

/// Raw deferred fields captured while scanning an `arg` Sub-Block before `type` is resolved.
#[derive(Default)]
pub(super) struct RawArgFields<'a> {
    /// Captured `default` constraint field, evaluated after all value constraints resolve.
    pub(super) default_field: Option<&'a FieldNode>,
    /// Optional plain-text `description` parsed during the initial field scan.
    pub(super) description: Option<String>,
    /// Captured `length` constraint field.
    pub(super) length_field: Option<&'a FieldNode>,
    /// Captured `max_args` field for `arg rest` span reporting.
    pub(super) max_args_field: Option<&'a FieldNode>,
    /// Captured `min_args` field for `arg rest` span reporting.
    pub(super) min_args_field: Option<&'a FieldNode>,
    /// Captured `optional` field for fixed positional slots.
    pub(super) optional_field: Option<&'a FieldNode>,
    /// Resolved primitive slot type from `type <primitive>`.
    pub(super) primitive_type: Option<PrimitiveType>,
    /// Captured `range` numeric constraint field.
    pub(super) range_field: Option<&'a FieldNode>,
    /// Captured `values` enum set field.
    pub(super) values_field: Option<&'a FieldNode>,
    order: [ArgFieldKind; MAX_DEFERRED_ARG_FIELDS],
    order_len: usize,
    seen_flags: u16,
}

impl RawArgFields<'_> {
    /// Returns deferred constraint field kinds in declared source order.
    #[must_use]
    pub(super) fn deferred_order(&self) -> &[ArgFieldKind] {
        self.order.get(..self.order_len).unwrap_or(&[])
    }

    /// Returns true when the given `SEEN_ARG_*` singleton bitflag was already recorded.
    #[must_use]
    pub(super) const fn has_seen(&self, flag: u16) -> bool {
        (self.seen_flags & flag) != 0
    }

    /// Marks `flag` as seen and returns `true` when it was not previously set.
    fn mark_seen(&mut self, flag: u16) -> bool {
        if (self.seen_flags & flag) != 0 {
            return false;
        }
        self.seen_flags |= flag;
        true
    }

    /// Appends one deferred constraint kind onto the fixed-capacity stack order buffer.
    fn push_deferred(&mut self, kind: ArgFieldKind) {
        if let Some(slot) = self.order.get_mut(self.order_len) {
            *slot = kind;
            self.order_len = self.order_len.saturating_add(1);
        }
    }
}

/// Captures one direct field inside an `arg` Sub-Block, checking unknown/duplicate fields immediately.
pub(super) fn record_raw_arg_field<'a>(
    field: &'a FieldNode,
    entity_id: &str,
    rule_id: &str,
    raw: &mut RawArgFields<'a>,
    sink: &mut ErrorSink,
) {
    let (flag, kind) = match field.name.as_str() {
        "type" => {
            record_type_field(field, entity_id, rule_id, raw, sink);
            return;
        }
        "description" => {
            if !raw.mark_seen(SEEN_ARG_DESCRIPTION) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            raw.description = parse_description_field(field, entity_id, Some(rule_id), sink);
            return;
        }
        "optional" => (SEEN_ARG_OPTIONAL, ArgFieldKind::Optional),
        "min_args" => (SEEN_ARG_MIN_ARGS, ArgFieldKind::MinArgs),
        "max_args" => (SEEN_ARG_MAX_ARGS, ArgFieldKind::MaxArgs),
        "range" => (SEEN_ARG_RANGE, ArgFieldKind::Range),
        "length" => (SEEN_ARG_LENGTH, ArgFieldKind::Length),
        "values" => (SEEN_ARG_VALUES, ArgFieldKind::Values),
        "default" => (SEEN_ARG_DEFAULT, ArgFieldKind::Default),
        _ => {
            push_unknown_field(sink, field, entity_id, Some(rule_id));
            return;
        }
    };
    defer_arg_field(field, flag, kind, raw, entity_id, rule_id, sink);
}

/// Records a deferred singleton constraint field inside [`RawArgFields`].
fn defer_arg_field<'a>(
    field: &'a FieldNode,
    flag: u16,
    kind: ArgFieldKind,
    raw: &mut RawArgFields<'a>,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) {
    if !raw.mark_seen(flag) {
        push_duplicate_field(sink, field, entity_id, Some(rule_id));
        return;
    }
    match kind {
        ArgFieldKind::Default => raw.default_field = Some(field),
        ArgFieldKind::Length => raw.length_field = Some(field),
        ArgFieldKind::MaxArgs => raw.max_args_field = Some(field),
        ArgFieldKind::MinArgs => raw.min_args_field = Some(field),
        ArgFieldKind::Optional => raw.optional_field = Some(field),
        ArgFieldKind::Range => raw.range_field = Some(field),
        ArgFieldKind::Values => raw.values_field = Some(field),
    }
    raw.push_deferred(kind);
}

/// Parses and deduplicates the required `type <primitive>` directive on an `arg` Sub-Block.
fn record_type_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    raw: &mut RawArgFields<'_>,
    sink: &mut ErrorSink,
) {
    if !raw.mark_seen(SEEN_ARG_TYPE) {
        push_duplicate_field(sink, field, entity_id, Some(rule_id));
        return;
    }
    match extract_single_bare_word(field).and_then(PrimitiveType::from_token) {
        Some(parsed) => raw.primitive_type = Some(parsed),
        None => push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            entity_id,
            rule_id,
            "Field type must be one of the 13 STRAT-RULESET primitive types.",
        ),
    }
}
