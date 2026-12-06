// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Field matching, 3-stage slot argument validation, and field occurrence cardinality checks
//! (`STRAT-RULESET-014`).

use stratomicon_library::nom_base::model::FieldNode;

use crate::diagnostics::{DiagnosticCode, DiagnosticSeverity};
use crate::model::{ArgSlotRule, UnknownMemberPolicy};
use crate::primitives::validate_slot_argument;
use crate::validator::context::{
    build_diagnostic, DiagnosticAnchor, DiagnosticSink, FieldRuleScope, FieldSlotTarget,
    FieldTracker, RuleOriginMeta,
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
        let count = tracker.named_counts[index];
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

    if sink.is_truncated() {
        return;
    }
    if let Some(wildcard) = scope.any_field() {
        let count = tracker.wildcard_count;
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
}

/// Executes Steps 1 to 4 of the Field Matching Algorithm (`STRAT-RULESET-014`).
pub(super) fn validate_one_field<'a>(
    field: &'a FieldNode,
    addr: &str,
    scope: FieldRuleScope<'_>,
    tracker: &mut FieldTracker<'a>,
    sink: &mut DiagnosticSink,
) {
    let meta = scope.meta();
    // Step 1: Named match first.
    if let Some(index) = scope.field_index_by_name(&field.name) {
        tracker.named_counts[index] = tracker.named_counts[index].saturating_add(1);
        let rule = &scope.fields()[index];
        let (min_args, max_args) = rule.argument_arity_bounds();
        validate_field_arguments(
            field,
            addr,
            rule.fixed_args(),
            rule.rest_arg(),
            (min_args, max_args),
            meta,
            sink,
        );
        return;
    }

    // Step 2: Wildcard fallback.
    let field_anchor = DiagnosticAnchor {
        address: addr,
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
        let (min_args, max_args) = wildcard.argument_arity_bounds();
        validate_field_arguments(
            field,
            addr,
            wildcard.fixed_args(),
            wildcard.rest_arg(),
            (min_args, max_args),
            meta,
            sink,
        );
        return;
    }

    // Step 3: Unknown field policy.
    let severity = match scope.unknown_fields() {
        UnknownMemberPolicy::Preserve => return,
        UnknownMemberPolicy::Warn => DiagnosticSeverity::Warning,
        UnknownMemberPolicy::Reject => DiagnosticSeverity::Error,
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

/// Validates arity and each present argument through the 3-stage gate (`STRAT-RULESET-014` Step 4).
fn validate_field_arguments(
    field: &FieldNode,
    addr: &str,
    fixed_args: &[ArgSlotRule],
    rest_arg: Option<&ArgSlotRule>,
    arity_bounds: (usize, usize),
    meta: RuleOriginMeta<'_>,
    sink: &mut DiagnosticSink,
) {
    let (min_allowed, max_allowed) = arity_bounds;
    let actual = field.arguments.len();
    let field_anchor = DiagnosticAnchor {
        address: addr,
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

    let check_count = actual.min(max_allowed);
    for zero_index in 0..check_count {
        if sink.is_truncated() {
            return;
        }
        let slot = if zero_index < fixed_args.len() {
            &fixed_args[zero_index]
        } else if let Some(rest) = rest_arg {
            rest
        } else {
            break;
        };
        if let Err((code, message)) = validate_slot_argument(&field.arguments[zero_index], slot) {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                code,
                DiagnosticAnchor {
                    address: addr,
                    meta,
                    span: field.argument_location(zero_index),
                },
                FieldSlotTarget {
                    arg_index: Some(zero_index + 1),
                    field_name: Some(field.name.clone()),
                },
                message.to_owned(),
            ));
        }
    }
}
