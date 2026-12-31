// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Field matching, 3-stage slot argument validation, and field occurrence cardinality checks
//! (`STRAT-RULESET-014`).

use stratomicon_library::nom_base::model::{ArgumentToken, FieldNode};

use crate::diagnostics::{DiagnosticCode, DiagnosticSeverity};
use crate::model::{ArgSlotRule, FieldRule, UnknownMemberPolicy, WildcardFieldRule};
use crate::primitives::validate_slot_argument;
use crate::validator::context::{
    build_diagnostic, AddressPath, DiagnosticAnchor, DiagnosticSink, FieldRuleScope,
    FieldSlotTarget, FieldTracker, RuleOriginMeta,
};

/// Executes Step 5 of the Field Matching Algorithm (named `field` cardinalities then `any_field`).
pub(super) fn check_field_cardinalities(
    anchor: DiagnosticAnchor<'_>,
    scope: FieldRuleScope<'_>,
    tracker: &FieldTracker<'_>,
    sink: &mut DiagnosticSink,
) {
    for (index, field_rule) in scope.fields().iter().enumerate() {
        if sink.is_truncated() {
            return;
        }
        check_one_named_field_cardinality(anchor, field_rule, tracker.named_count(index), sink);
    }

    if sink.is_truncated() {
        return;
    }
    if let Some(wildcard) = scope.any_field() {
        check_wildcard_field_cardinality(anchor, wildcard, tracker.wildcard_count, sink);
    }
}

/// Executes Steps 1 to 4 of the Field Matching Algorithm (`STRAT-RULESET-014`).
pub(super) fn validate_one_field<'a>(
    field: &'a FieldNode,
    address: &AddressPath<'_>,
    scope: FieldRuleScope<'_>,
    tracker: &mut FieldTracker<'a>,
    sink: &mut DiagnosticSink,
) {
    let meta = scope.meta();
    // Step 1: Named match first.
    if let Some(index) = scope.field_index_by_name(&field.name) {
        tracker.increment_named(index);
        let Some(rule) = scope.fields().get(index) else {
            return;
        };
        let arity_bounds = rule.argument_arity_bounds();
        validate_field_arguments(
            field,
            address,
            rule.fixed_args(),
            rule.rest_arg(),
            arity_bounds,
            meta,
            sink,
        );
        return;
    }

    // Step 2: Wildcard fallback.
    let field_anchor = DiagnosticAnchor {
        address,
        meta,
        span: field.location(),
    };
    if let Some(wildcard) = scope.any_field() {
        tracker.wildcard_count = tracker.wildcard_count.saturating_add(1);
        if wildcard.unique_keys()
            && !tracker.seen_wildcard_keys.insert(field.name.as_str())
            && !sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::DuplicateFieldKey,
                field_anchor,
                FieldSlotTarget {
                    arg_index: None,
                    field_name: Some(field.name.clone()),
                },
                format!("Duplicate wildcard field key `{}`.", field.name),
            ))
        {
            return;
        }
        let arity_bounds = wildcard.argument_arity_bounds();
        validate_field_arguments(
            field,
            address,
            wildcard.fixed_args(),
            wildcard.rest_arg(),
            arity_bounds,
            meta,
            sink,
        );
        return;
    }

    // Step 3: Unknown field policy.
    let severity = match scope.unknown_fields() {
        UnknownMemberPolicy::Preserve => return,
        UnknownMemberPolicy::Reject => DiagnosticSeverity::Error,
        UnknownMemberPolicy::Warn => DiagnosticSeverity::Warning,
    };
    sink.emit(build_diagnostic(
        severity,
        DiagnosticCode::UnknownField,
        field_anchor,
        FieldSlotTarget {
            arg_index: None,
            field_name: Some(field.name.clone()),
        },
        format!("Unknown field `{}`.", field.name),
    ));
}

/// Evaluates occurrence cardinality bounds for one named [`FieldRule`].
fn check_one_named_field_cardinality(
    anchor: DiagnosticAnchor<'_>,
    field_rule: &FieldRule,
    count: usize,
    sink: &mut DiagnosticSink,
) {
    if count < field_rule.min_occurrences() {
        sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::MissingRequiredField,
            anchor,
            FieldSlotTarget {
                arg_index: None,
                field_name: Some(field_rule.name().to_owned()),
            },
            format!(
                "Field `{}` occurred {count} time(s); minimum required is {}.",
                field_rule.name(),
                field_rule.min_occurrences()
            ),
        ));
    } else if count > field_rule.max_occurrences() {
        sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::TooManyFields,
            anchor,
            FieldSlotTarget {
                arg_index: None,
                field_name: Some(field_rule.name().to_owned()),
            },
            format!(
                "Field `{}` occurred {count} time(s); maximum permitted is {}.",
                field_rule.name(),
                field_rule.max_occurrences()
            ),
        ));
    }
}

/// Evaluates occurrence cardinality bounds for a wildcard [`WildcardFieldRule`].
fn check_wildcard_field_cardinality(
    anchor: DiagnosticAnchor<'_>,
    wildcard: &WildcardFieldRule,
    count: usize,
    sink: &mut DiagnosticSink,
) {
    if count < wildcard.min_occurrences() {
        sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::MissingRequiredField,
            anchor,
            FieldSlotTarget::NONE,
            format!(
                "Wildcard fields occurred {count} time(s); minimum required is {}.",
                wildcard.min_occurrences()
            ),
        ));
    } else if count > wildcard.max_occurrences() {
        sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::TooManyFields,
            anchor,
            FieldSlotTarget::NONE,
            format!(
                "Wildcard fields occurred {count} time(s); maximum permitted is {}.",
                wildcard.max_occurrences()
            ),
        ));
    }
}

/// Validates arity and each present argument through the 3-stage gate (`STRAT-RULESET-014` Step 4).
fn validate_field_arguments(
    field: &FieldNode,
    address: &AddressPath<'_>,
    fixed_args: &[ArgSlotRule],
    rest_arg: Option<&ArgSlotRule>,
    arity_bounds: (usize, usize),
    meta: RuleOriginMeta<'_>,
    sink: &mut DiagnosticSink,
) {
    let (min_allowed, max_allowed) = arity_bounds;
    let actual = field.arguments.len();
    let field_anchor = DiagnosticAnchor {
        address,
        meta,
        span: field.location(),
    };
    if actual < min_allowed {
        if !sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::TooFewArguments,
            field_anchor,
            FieldSlotTarget {
                arg_index: None,
                field_name: Some(field.name.clone()),
            },
            format!(
                "Field `{}` has {actual} argument(s); minimum required is {min_allowed}.",
                field.name
            ),
        )) {
            return;
        }
    } else if actual > max_allowed
        && !sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::TooManyArguments,
            field_anchor,
            FieldSlotTarget {
                arg_index: None,
                field_name: Some(field.name.clone()),
            },
            format!(
                "Field `{}` has {actual} argument(s); maximum permitted is {max_allowed}.",
                field.name
            ),
        ))
    {
        return;
    }

    for (zero_index, token) in field.arguments.iter().take(max_allowed).enumerate() {
        if sink.is_truncated() {
            return;
        }
        let Some(slot) = fixed_args.get(zero_index).or(rest_arg) else {
            break;
        };
        validate_one_field_argument(field, token, zero_index, slot, address, meta, sink);
    }
}

/// Evaluates one present field argument token against its matched [`ArgSlotRule`].
fn validate_one_field_argument(
    field: &FieldNode,
    token: &ArgumentToken,
    zero_index: usize,
    slot: &ArgSlotRule,
    address: &AddressPath<'_>,
    meta: RuleOriginMeta<'_>,
    sink: &mut DiagnosticSink,
) {
    if let Err((code, message)) = validate_slot_argument(token, slot) {
        sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            code,
            DiagnosticAnchor {
                address,
                meta,
                span: field.argument_location(zero_index),
            },
            FieldSlotTarget {
                arg_index: Some(zero_index.saturating_add(1)),
                field_name: Some(field.name.clone()),
            },
            message.to_owned(),
        ));
    }
}
