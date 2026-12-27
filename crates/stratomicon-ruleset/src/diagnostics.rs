// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `STRAT-RULESET 0.5.0` compile errors (`STRAT-RULESET-ERR-001`) and Layer 2 validation
//! diagnostics (`STRAT-RULESET-ERR-002`, `STRAT-RULESET-015`).

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use stratomicon_library::nom_base::model::SourceSpan;

/// Deterministic `STRAT-RULESET 0.5.0` compilation or authoring error (`STRAT-RULESET-011`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompileError {
    /// Exact Appendix A.1 (`STRAT-RULESET-ERR-001`) error code.
    pub code: CompileErrorCode,
    /// One-based UTF-8 byte column (`1` for registry-level or spanless errors).
    pub column: usize,
    /// One-based physical line number (`1` for registry-level or spanless errors).
    pub line: usize,
    /// Concise factual English error description.
    pub message: String,
    /// Originating Top-Level Rule Block `<block_id>` when applicable.
    pub rule_block_id: Option<String>,
    /// Originating `ruleset` `<entity_id>` when applicable.
    pub ruleset_entity_id: Option<String>,
}

impl CompileError {
    /// Constructs a registry-level [`CompileError`] anchored at `(1, 1)`.
    #[must_use]
    pub fn at_origin(
        code: CompileErrorCode,
        ruleset_entity_id: Option<String>,
        rule_block_id: Option<String>,
        message: impl Into<String>,
    ) -> Self {
        Self::new(
            code,
            SourceSpan::ORIGIN,
            ruleset_entity_id,
            rule_block_id,
            message,
        )
    }

    /// Constructs a [`CompileError`] anchored to a [`SourceSpan`].
    #[must_use]
    pub(crate) fn new(
        code: CompileErrorCode,
        span: SourceSpan,
        ruleset_entity_id: Option<String>,
        rule_block_id: Option<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code,
            column: span.column,
            line: span.line,
            message: message.into(),
            rule_block_id,
            ruleset_entity_id,
        }
    }
}

impl Display for CompileError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        write!(
            formatter,
            "{} at {}:{}: {}",
            self.code.as_str(),
            self.line,
            self.column,
            self.message
        )
    }
}

impl Error for CompileError {}

/// Normative `STRAT-RULESET 0.5.0` Appendix A.1 compile error codes (`STRAT-RULESET-ERR-001`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CompileErrorCode {
    /// Explicit rule target attempts to extend a `blocks closed` or `sub_blocks closed` parent.
    ClosedParentExtensionForbidden,
    /// Duplicate `<directive>` in `allow_block` or `sub_block` references inside one rule.
    DuplicateBlockRef,
    /// Two `block_rule`s share a directive with overlapping `applies_to` target sets.
    DuplicateBlockRule,
    /// Two `entity_rule`s declare the same target directive.
    DuplicateEntityRule,
    /// Two sibling `field` blocks inside one parent rule declare the same `name`.
    DuplicateFieldRule,
    /// Singleton meta-Field declared more than once inside its enclosing block.
    DuplicateMetaField,
    /// Two active `ruleset` inputs declare the same `<entity_id>`.
    DuplicateRulesetId,
    /// Two `sub_block_rule`s share a directive with overlapping `(parent_owner_ns, parent_directive)`.
    DuplicateSubBlockRule,
    /// More than one `any_field` block declared inside the same rule.
    DuplicateWildcardField,
    /// `arg` `<block_id>` is neither decimal `1..=64` (no leading zeros) nor `rest`.
    InvalidArgSlot,
    /// Core rule contains `::`, or External rule violates `<verified_namespace>::` prefix or inductive plugin-private rooting.
    InvalidDirectiveNamespace,
    /// Wrong token form, arity, scalar syntax, empty `description`, or malformed directive name.
    InvalidMetaArgument,
    /// Semantically illegal or contradictory rule or slot constraint within ceilings.
    InvalidRuleConstraint,
    /// Root Entity directive is not `ruleset`.
    InvalidRulesetEntity,
    /// Compile-time `STRAT-RULESET-012` cap exceeded or rule relaxes `NOM-VAL-002` / `MAX_URL_BYTES`.
    LimitExceeded,
    /// `field` or `any_field` contains zero `arg` Sub-Blocks.
    MissingArgRule,
    /// Required meta-Field omitted.
    MissingMetaField,
    /// Missing/invalid `namespace`, invalid `verified_namespace`, origin mismatch, or mismatch.
    NamespaceMismatch,
    /// Fixed `arg` slots do not form contiguous `1..=k`.
    NonContiguousArgSlots,
    /// Rule attempts to define reserved directive `NOM`, `deleted`, or `ruleset`.
    ReservedDirective,
    /// Unrecognized Field or Sub-Block directive inside a `ruleset` file.
    UnknownMetaDirective,
    /// Missing, wrong-arity, wrong-form, or non-`0.5.0` `ruleset_spec` Field.
    UnsupportedRulesetSpec,
}

impl CompileErrorCode {
    /// Returns the exact normative Appendix A.1 error code name.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ClosedParentExtensionForbidden => "ClosedParentExtensionForbidden",
            Self::DuplicateBlockRef => "DuplicateBlockRef",
            Self::DuplicateBlockRule => "DuplicateBlockRule",
            Self::DuplicateEntityRule => "DuplicateEntityRule",
            Self::DuplicateFieldRule => "DuplicateFieldRule",
            Self::DuplicateMetaField => "DuplicateMetaField",
            Self::DuplicateRulesetId => "DuplicateRulesetId",
            Self::DuplicateSubBlockRule => "DuplicateSubBlockRule",
            Self::DuplicateWildcardField => "DuplicateWildcardField",
            Self::InvalidArgSlot => "InvalidArgSlot",
            Self::InvalidDirectiveNamespace => "InvalidDirectiveNamespace",
            Self::InvalidMetaArgument => "InvalidMetaArgument",
            Self::InvalidRuleConstraint => "InvalidRuleConstraint",
            Self::InvalidRulesetEntity => "InvalidRulesetEntity",
            Self::LimitExceeded => "LimitExceeded",
            Self::MissingArgRule => "MissingArgRule",
            Self::MissingMetaField => "MissingMetaField",
            Self::NamespaceMismatch => "NamespaceMismatch",
            Self::NonContiguousArgSlots => "NonContiguousArgSlots",
            Self::ReservedDirective => "ReservedDirective",
            Self::UnknownMetaDirective => "UnknownMetaDirective",
            Self::UnsupportedRulesetSpec => "UnsupportedRulesetSpec",
        }
    }
}

/// Normative `STRAT-RULESET 0.5.0` Appendix A.2 diagnostic codes (`STRAT-RULESET-ERR-002`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DiagnosticCode {
    /// Top-Level Block directive is not listed in `allow_block` on a `blocks closed` Entity.
    DisallowedBlock,
    /// Nested Sub-Block directive is not listed in `sub_block` on a `sub_blocks closed` parent.
    DisallowedSubBlock,
    /// Repeated `<field_name>` matched by `any_field` with `unique_keys true`.
    DuplicateFieldKey,
    /// `enum` bare word is not present in declared `values`.
    InvalidEnumValue,
    /// Argument has correct token form but fails primitive parsing.
    InvalidFieldValue,
    /// Argument uses `QuotedString` where `BareWord` is required, or vice versa.
    InvalidTokenForm,
    /// Total live blocks inside Entity exceed `entity_rule.max_blocks`.
    MaxBlocksExceeded,
    /// Direct statements inside Entity, Block, or Sub-Block exceed `max_stmts`.
    MaxStatementsExceeded,
    /// Top-Level Block directive count is below `allow_block` minimum.
    MissingRequiredBlock,
    /// Field (or `any_field`) occurrence count is below `cardinality` minimum.
    MissingRequiredField,
    /// Nested Sub-Block directive count is below `sub_block` minimum.
    MissingRequiredSubBlock,
    /// Field has fewer arguments than required by its `arg` slots.
    TooFewArguments,
    /// Field has more arguments than permitted by its `arg` slots.
    TooManyArguments,
    /// Top-Level Block directive count exceeds `allow_block` maximum.
    TooManyBlocks,
    /// Field (or `any_field`) occurrence count exceeds `cardinality` maximum.
    TooManyFields,
    /// Nested Sub-Block directive count exceeds `sub_block` maximum.
    TooManySubBlocks,
    /// Top-Level Block has no matching active `block_rule` or `allow_block` under `warn`/`reject`.
    UnknownBlock,
    /// Field matches neither a named `field` nor `any_field` under `warn`/`reject`.
    UnknownField,
    /// Nested Sub-Block has no matching active `sub_block_rule` or `sub_block` under `warn`/`reject`.
    UnknownSubBlock,
    /// `string` scalar count or `ident`/`url` byte length falls outside `length <min> <max>`.
    ValueLengthOutOfBounds,
    /// Parsed `int` or `float` falls outside inclusive `range <min> <max>`.
    ValueOutOfRange,
}

impl DiagnosticCode {
    /// Returns the exact normative Appendix A.2 diagnostic code name.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DisallowedBlock => "DisallowedBlock",
            Self::DisallowedSubBlock => "DisallowedSubBlock",
            Self::DuplicateFieldKey => "DuplicateFieldKey",
            Self::InvalidEnumValue => "InvalidEnumValue",
            Self::InvalidFieldValue => "InvalidFieldValue",
            Self::InvalidTokenForm => "InvalidTokenForm",
            Self::MaxBlocksExceeded => "MaxBlocksExceeded",
            Self::MaxStatementsExceeded => "MaxStatementsExceeded",
            Self::MissingRequiredBlock => "MissingRequiredBlock",
            Self::MissingRequiredField => "MissingRequiredField",
            Self::MissingRequiredSubBlock => "MissingRequiredSubBlock",
            Self::TooFewArguments => "TooFewArguments",
            Self::TooManyArguments => "TooManyArguments",
            Self::TooManyBlocks => "TooManyBlocks",
            Self::TooManyFields => "TooManyFields",
            Self::TooManySubBlocks => "TooManySubBlocks",
            Self::UnknownBlock => "UnknownBlock",
            Self::UnknownField => "UnknownField",
            Self::UnknownSubBlock => "UnknownSubBlock",
            Self::ValueLengthOutOfBounds => "ValueLengthOutOfBounds",
            Self::ValueOutOfRange => "ValueOutOfRange",
        }
    }
}

/// Severity of one Layer 2 [`ValidationDiagnostic`] (`STRAT-RULESET-015`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DiagnosticSeverity {
    /// Layer 2 non-conformance error (never blocks Layer 1 decoding or `NOM Sync`).
    Error,
    /// Advisory Layer 2 warning (never marks a file non-conformant).
    Warning,
}

/// Top-level Entity dispatch outcome of [`ValidationReport`] (`STRAT-RULESET-015`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EntityValidationStatus {
    /// Target Entity matched an active `entity_rule`.
    Matched {
        /// Originating `entity_rule` `<block_id>`.
        rule_id: String,
        /// Originating active `ruleset` `<entity_id>`.
        ruleset_id: String,
    },
    /// Root Entity directive is `ruleset`; check conformance via `check_ruleset` instead.
    MetaRuleset,
    /// No active `entity_rule` matched (graceful degradation per `NOM-EXT-001`).
    UnrecognizedEntity,
}

/// One structured Layer 2 validation diagnostic (`STRAT-RULESET-015`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidationDiagnostic {
    /// Canonical `NOM-ADDR-001` address `<entity_id>[:<block_id>]*`.
    pub address: String,
    /// One-based argument index (present strictly for per-argument diagnostics).
    pub arg_index: Option<usize>,
    /// Exact Appendix A.2 (`STRAT-RULESET-ERR-002`) diagnostic code.
    pub code: DiagnosticCode,
    /// One-based UTF-8 byte column (`1` for in-memory spanless models).
    pub column: usize,
    /// Target `<field_name>` (present for named field cardinality and field/arg diagnostics).
    pub field_name: Option<String>,
    /// One-based physical line number (`1` for in-memory spanless models).
    pub line: usize,
    /// Concise factual English diagnostic message.
    pub message: String,
    /// Originating rule `<block_id>`.
    pub rule_id: String,
    /// Originating active `ruleset` `<entity_id>`.
    pub ruleset_id: String,
    /// Diagnostic severity (`Error` or `Warning`).
    pub severity: DiagnosticSeverity,
}

/// Complete deterministic result of read-only Layer 2 validation (`STRAT-RULESET-015`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidationReport {
    /// Ordered Layer 2 diagnostics (`0..=MAX_DIAGNOSTICS_PER_FILE`).
    pub diagnostics: Vec<ValidationDiagnostic>,
    /// Top-level Entity lookup outcome (`Matched`, `MetaRuleset`, or `UnrecognizedEntity`).
    pub entity_status: EntityValidationStatus,
    /// True iff at least one diagnostic beyond `MAX_DIAGNOSTICS_PER_FILE` was omitted.
    pub truncated: bool,
}

impl ValidationReport {
    /// Returns true when any `Error`-severity diagnostic exists or the report was truncated.
    #[must_use]
    pub fn has_errors(&self) -> bool {
        self.truncated
            || self
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.severity == DiagnosticSeverity::Error)
    }

    /// Returns true iff `entity_status` is `Matched` with zero `Error` diagnostics and `truncated == false`.
    #[must_use]
    pub fn is_conformant(&self) -> bool {
        matches!(self.entity_status, EntityValidationStatus::Matched { .. }) && !self.has_errors()
    }
}
