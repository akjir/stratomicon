// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded [`ErrorSink`] collector and shared low-level meta-field argument/error helpers.

use stratomicon_library::nom_base::model::{ArgumentToken, FieldNode, SourceSpan};

use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::MAX_DESCRIPTION_SCALARS;

/// Bounded error collector shared by fail-fast `compile` (`cap = 1`) and `check_ruleset` (`cap = 256`).
pub(crate) struct ErrorSink {
    errors: Vec<CompileError>,
    max_errors: usize,
}

impl ErrorSink {
    /// Creates an empty [`ErrorSink`] bounded to at most `max_errors` entries.
    #[must_use]
    pub(crate) fn new(max_errors: usize) -> Self {
        Self {
            errors: Vec::new(),
            max_errors,
        }
    }

    /// Returns true when at least one error was recorded.
    #[must_use]
    pub(crate) fn has_errors(&self) -> bool {
        !self.errors.is_empty()
    }

    /// Consumes the sink and returns all recorded [`CompileError`]s in order.
    #[must_use]
    pub(crate) fn into_errors(self) -> Vec<CompileError> {
        self.errors
    }

    /// Returns true when the error cap has been reached and scanning should stop.
    #[must_use]
    pub(crate) fn is_full(&self) -> bool {
        self.errors.len() >= self.max_errors
    }

    /// Appends `error` unless the cap is already reached.
    pub(crate) fn push(&mut self, error: CompileError) {
        if self.errors.len() < self.max_errors {
            self.errors.push(error);
        }
    }
}

/// Extracts a borrowed bare-word slice from an [`ArgumentToken`].
#[must_use]
pub(crate) fn bare_arg(token: &ArgumentToken) -> Option<&str> {
    match token {
        ArgumentToken::BareWord(raw) => Some(raw.as_str()),
        ArgumentToken::QuotedString(_) => None,
    }
}

/// Extracts a single bare word when `field` carries exactly one `BareWord` argument.
#[must_use]
pub(crate) fn extract_single_bare_word(field: &FieldNode) -> Option<&str> {
    let [token] = field.arguments.as_slice() else {
        return None;
    };
    bare_arg(token)
}

/// Parses `description "<text>"` (`1..=512` Unicode scalars).
pub(crate) fn parse_description_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: Option<&str>,
    sink: &mut ErrorSink,
) -> Option<String> {
    let [token] = field.arguments.as_slice() else {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidMetaArgument,
            field.location(),
            Some(entity_id.to_owned()),
            rule_id.map(str::to_owned),
            "Field description requires a single quoted string.",
        ));
        return None;
    };
    let ArgumentToken::QuotedString(text) = token else {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidMetaArgument,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            rule_id.map(str::to_owned),
            "Field description must be a quoted string.",
        ));
        return None;
    };
    if text.is_empty() {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidMetaArgument,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            rule_id.map(str::to_owned),
            "Field description must not be empty.",
        ));
        return None;
    }
    if text.len() > MAX_DESCRIPTION_SCALARS
        && text
            .chars()
            .take(MAX_DESCRIPTION_SCALARS.saturating_add(1))
            .count()
            > MAX_DESCRIPTION_SCALARS
    {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            rule_id.map(str::to_owned),
            "Field description exceeds MAX_DESCRIPTION_SCALARS (512).",
        ));
        return None;
    }
    Some(text.clone())
}

/// Records an `InvalidRuleConstraint` error on a rule block.
pub(crate) fn push_constraint_error(
    sink: &mut ErrorSink,
    span: SourceSpan,
    entity_id: &str,
    rule_id: &str,
    message: &str,
) {
    sink.push(CompileError::new(
        CompileErrorCode::InvalidRuleConstraint,
        span,
        Some(entity_id.to_owned()),
        Some(rule_id.to_owned()),
        message,
    ));
}

/// Records a `DuplicateMetaField` error.
pub(crate) fn push_duplicate_field(
    sink: &mut ErrorSink,
    field: &FieldNode,
    entity_id: &str,
    rule_id: Option<&str>,
) {
    sink.push(CompileError::new(
        CompileErrorCode::DuplicateMetaField,
        field.location(),
        Some(entity_id.to_owned()),
        rule_id.map(str::to_owned),
        format!("Duplicate singleton meta-field `{}`.", field.name),
    ));
}

/// Records an `InvalidMetaArgument` error on a rule block.
pub(crate) fn push_meta_arg_error(
    sink: &mut ErrorSink,
    span: SourceSpan,
    entity_id: &str,
    rule_id: &str,
    message: &str,
) {
    sink.push(CompileError::new(
        CompileErrorCode::InvalidMetaArgument,
        span,
        Some(entity_id.to_owned()),
        Some(rule_id.to_owned()),
        message,
    ));
}

/// Records a `MissingMetaField` error.
pub(crate) fn push_missing_field(
    sink: &mut ErrorSink,
    span: SourceSpan,
    entity_id: &str,
    rule_id: Option<&str>,
    field_name: &str,
) {
    sink.push(CompileError::new(
        CompileErrorCode::MissingMetaField,
        span,
        Some(entity_id.to_owned()),
        rule_id.map(str::to_owned),
        format!("Missing required meta-field `{field_name}`."),
    ));
}

/// Records an `UnknownMetaDirective` error for a Field statement.
pub(crate) fn push_unknown_field(
    sink: &mut ErrorSink,
    field: &FieldNode,
    entity_id: &str,
    rule_id: Option<&str>,
) {
    sink.push(CompileError::new(
        CompileErrorCode::UnknownMetaDirective,
        field.location(),
        Some(entity_id.to_owned()),
        rule_id.map(str::to_owned),
        format!("Unknown meta-field `{}`.", field.name),
    ));
}

/// Returns argument 0's span for single-argument fields, or the field span on wrong arity.
#[must_use]
pub(crate) fn single_arg_or_field_span(field: &FieldNode) -> SourceSpan {
    if field.arguments.len() == 1 {
        field.argument_location(0)
    } else {
        field.location()
    }
}
