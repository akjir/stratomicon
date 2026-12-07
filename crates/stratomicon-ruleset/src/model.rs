// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `STRAT-RULESET 0.5.0` constants, primitive/constraint descriptors, and `field`/`any_field`/`arg`
//! rule models (`STRAT-RULESET-006` through `STRAT-RULESET-009`, `STRAT-RULESET-012`).

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::str::FromStr;

use stratomicon_library::NomUtcTimestamp;

/// Maximum active `ruleset` inputs compiled into one registry (`STRAT-RULESET-012`).
pub const MAX_ACTIVE_RULESETS: usize = 256;

/// Maximum Unicode scalar values in any `description` string inside a `ruleset` (`STRAT-RULESET-012`).
pub const MAX_DESCRIPTION_SCALARS: usize = 512;

/// Maximum diagnostics collected in one validation report or `check_ruleset` call (`STRAT-RULESET-012`).
pub const MAX_DIAGNOSTICS_PER_FILE: usize = 256;

/// Maximum values in one `enum` `values` directive (`STRAT-RULESET-012`).
pub const MAX_ENUM_VALUES: usize = 64;

/// Maximum named `field` Sub-Blocks inside one rule block (`STRAT-RULESET-012`).
pub const MAX_FIELDS_PER_RULE: usize = 128;

/// Maximum ASCII byte length of a `STRAT-RULESET` `ident` length bound (`STRAT-RULESET-009`).
pub const MAX_IDENT_LENGTH_BYTES: usize = 64;

/// Maximum ASCII byte length of a `<namespace>` identifier (`STRAT-RULESET-010`).
pub const MAX_NAMESPACE_BYTES: usize = 32;

/// Maximum total Top-Level Rule Blocks in one `ruleset` file (`STRAT-RULESET-012`).
pub const MAX_RULES_PER_RULESET: usize = 128;

/// Maximum open-brace `depth` inside any `ruleset` file (`STRAT-RULESET-012`).
pub const MAX_RULE_FILE_DEPTH: usize = 4;

/// Maximum ASCII byte length of a strict `SemVer` 2.0.0 value (`STRAT-RULESET-008`).
pub const MAX_SEMVER_BYTES: usize = 128;

/// Maximum Unicode scalar length ceiling for a `string` `length` constraint (`STRAT-RULESET-009`).
pub const MAX_STRING_LENGTH_SCALARS: usize = 65_534;

/// Maximum `allow_block` or `sub_block` entries on one rule block (`STRAT-RULESET-012`).
pub const MAX_SUB_BLOCK_REFS_PER_RULE: usize = 64;

/// Maximum decoded UTF-8 byte length of a `url` primitive value (`STRAT-RULESET-012`).
pub const MAX_URL_BYTES: usize = 2_048;

/// Exact required `ruleset_spec` version token (`STRAT-RULESET-004`).
pub const RULESET_SPEC_VERSION: &str = "0.5.0";

/// Positional or variadic tail slot identity for an `arg` Sub-Block (`STRAT-RULESET-006`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ArgSlotKind {
    /// Fixed 1-based positional slot (`1..=64`).
    Fixed(u8),
    /// Variadic tail slot `rest` with inclusive trailing argument count bounds.
    Rest {
        /// Maximum number of trailing arguments matched by `rest`.
        max_args: usize,
        /// Minimum number of trailing arguments matched by `rest`.
        min_args: usize,
    },
}

/// Compiled read-only descriptor for one `arg` slot inside a `field` or `any_field` rule.
#[derive(Clone, Debug, PartialEq)]
pub struct ArgSlotRule {
    default_value: Option<DefaultValue>,
    description: Option<String>,
    enum_values: Vec<String>,
    float_range: Option<FloatRange>,
    int_range: Option<IntRange>,
    kind: ArgSlotKind,
    length_range: Option<LengthRange>,
    optional: bool,
    primitive_type: PrimitiveType,
}

impl ArgSlotRule {
    /// Returns the optional validated default value for read-only introspection (`STRAT-RULESET-009`).
    #[must_use]
    pub const fn default_value(&self) -> Option<&DefaultValue> {
        self.default_value.as_ref()
    }

    /// Returns the optional plain-text slot description.
    #[must_use]
    pub fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }

    /// Returns the closed set of allowed `enum` values (empty for non-`enum` slots).
    #[must_use]
    pub fn enum_values(&self) -> &[String] {
        &self.enum_values
    }

    /// Returns the optional inclusive `float` numeric bounds.
    #[must_use]
    pub const fn float_range(&self) -> Option<FloatRange> {
        self.float_range
    }

    /// Returns the optional inclusive `int` numeric bounds.
    #[must_use]
    pub const fn int_range(&self) -> Option<IntRange> {
        self.int_range
    }

    /// Returns whether this slot is a fixed 1-based position or a variadic `rest` tail.
    #[must_use]
    pub const fn kind(&self) -> ArgSlotKind {
        self.kind
    }

    /// Returns the optional inclusive length bounds (`string` scalars, `ident`/`url` UTF-8 bytes).
    #[must_use]
    pub const fn length_range(&self) -> Option<LengthRange> {
        self.length_range
    }

    /// Returns true when this fixed positional slot may be omitted.
    #[must_use]
    pub const fn optional(&self) -> bool {
        self.optional
    }

    /// Returns the primitive type pinned to this argument slot.
    #[must_use]
    pub const fn primitive_type(&self) -> PrimitiveType {
        self.primitive_type
    }

    /// Constructs a validated [`ArgSlotRule`].
    #[must_use]
    pub(crate) fn from_parts(parts: ArgSlotParts) -> Self {
        Self {
            default_value: parts.default_value,
            description: parts.description,
            enum_values: parts.enum_values,
            float_range: parts.float_range,
            int_range: parts.int_range,
            kind: parts.kind,
            length_range: parts.length_range,
            optional: parts.optional,
            primitive_type: parts.primitive_type,
        }
    }
}

/// Allowed child block directive and inclusive occurrence count bounds (`allow_block` / `sub_block`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BlockRefBound {
    /// Target child block directive name.
    pub directive: String,
    /// Maximum allowed occurrences (`1..=2_048`).
    pub max: usize,
    /// Minimum required occurrences (`0..=max`).
    pub min: usize,
}

/// Child block openness policy for `entity_rule.blocks` and `block_rule`/`sub_block_rule.sub_blocks`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BlocksMode {
    /// Accepts only child directives explicitly listed in `allow_block` / `sub_block`.
    Closed,
    /// Accepts any child governed by a matching active rule (including `*`) plus explicit bounds.
    Open,
}

/// Validated typed default literal exposed exclusively via read-only Schema Introspection (`STRAT-RULESET-009`).
#[derive(Clone, Debug, PartialEq)]
pub enum DefaultValue {
    /// Validated `bool` literal.
    Bool(bool),
    /// Validated `YYYY-MM-DD` proleptic Gregorian date literal.
    Date(String),
    /// Validated `enum` bare-word member literal.
    Enum(String),
    /// Validated finite IEEE-754 `f64` literal.
    Float(f64),
    /// Validated `<directive_name>` `ident` literal.
    Ident(String),
    /// Validated signed 64-bit decimal integer literal.
    Int(i64),
    /// Validated strict `SemVer` 2.0.0 literal.
    Semver(String),
    /// Validated decoded UTF-8 string literal.
    String(String),
    /// Validated `http://` or `https://` URL literal.
    Url(String),
    /// Validated `NOM-TYPE-001` UTC timestamp literal.
    UtcTimestamp(NomUtcTimestamp),
}

/// Compiled read-only descriptor for a named `field` Sub-Block (`STRAT-RULESET-006`).
#[derive(Clone, Debug, PartialEq)]
pub struct FieldRule {
    description: Option<String>,
    fixed_args: Vec<ArgSlotRule>,
    max_args: usize,
    max_occurrences: usize,
    min_args: usize,
    min_occurrences: usize,
    name: String,
    rest_arg: Option<ArgSlotRule>,
}

impl FieldRule {
    /// Returns `(min_allowed, max_allowed)` argument counts derived from `fixed_args` and `rest_arg`.
    #[must_use]
    pub const fn argument_arity_bounds(&self) -> (usize, usize) {
        (self.min_args, self.max_args)
    }

    /// Returns the optional plain-text field description.
    #[must_use]
    pub fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }

    /// Returns contiguous fixed positional argument slots (`1..=k`) in slot order.
    #[must_use]
    pub fn fixed_args(&self) -> &[ArgSlotRule] {
        &self.fixed_args
    }

    /// Returns the maximum permitted occurrences inside one parent node.
    #[must_use]
    pub const fn max_occurrences(&self) -> usize {
        self.max_occurrences
    }

    /// Returns the minimum required occurrences inside one parent node.
    #[must_use]
    pub const fn min_occurrences(&self) -> usize {
        self.min_occurrences
    }

    /// Returns the matched `<field_name>`.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Returns the optional variadic `arg rest` slot descriptor.
    #[must_use]
    pub const fn rest_arg(&self) -> Option<&ArgSlotRule> {
        self.rest_arg.as_ref()
    }

    /// Constructs a validated [`FieldRule`] with precomputed argument arity bounds.
    #[must_use]
    pub(crate) fn from_parts(parts: FieldRuleParts) -> Self {
        let (min_args, max_args) = compute_arity_bounds(&parts.fixed_args, parts.rest_arg.as_ref());
        Self {
            description: parts.description,
            fixed_args: parts.fixed_args,
            max_args,
            max_occurrences: parts.max_occurrences,
            min_args,
            min_occurrences: parts.min_occurrences,
            name: parts.name,
            rest_arg: parts.rest_arg,
        }
    }
}

/// Inclusive finite IEEE-754 `f64` numeric range constraint (`STRAT-RULESET-009`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FloatRange {
    /// Inclusive upper bound (finite `f64`).
    pub max: f64,
    /// Inclusive lower bound (finite `f64`).
    pub min: f64,
}

/// Inclusive signed 64-bit integer range constraint (`STRAT-RULESET-009`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct IntRange {
    /// Inclusive upper bound.
    pub max: i64,
    /// Inclusive lower bound.
    pub min: i64,
}

/// Inclusive length constraint (`string` Unicode scalars; `ident`/`url` UTF-8 bytes).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LengthRange {
    /// Inclusive maximum length.
    pub max: usize,
    /// Inclusive minimum length.
    pub min: usize,
}

/// Error returned when parsing an unknown [`PrimitiveType`] token via [`FromStr`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParsePrimitiveTypeError;

impl Display for ParsePrimitiveTypeError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str("unknown STRAT-RULESET primitive type")
    }
}

impl Error for ParsePrimitiveTypeError {}

/// Fixed 13-type regex-free primitive value system (`STRAT-RULESET-008`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PrimitiveType {
    /// Any Layer-1-valid `BareWord` or `QuotedString` token.
    AnyScalar,
    /// Exact lowercase ASCII `true` or `false` (`BareWord`).
    Bool,
    /// Exact 10-byte proleptic Gregorian `YYYY-MM-DD` date (`BareWord`).
    Date,
    /// Exact 10-char Base62 `<entity_id>` (`BareWord`).
    EntityId,
    /// Case-sensitive ASCII member of declared `values` (`BareWord`).
    Enum,
    /// Finite IEEE-754 `f64` decimal literal (`BareWord`).
    Float,
    /// Valid `NOM-LEX-003` `<directive_name>` (`BareWord`).
    Ident,
    /// Signed 64-bit decimal integer (`BareWord`).
    Int,
    /// Canonical `<entity_id>[:<block_id>]*` address (`BareWord`).
    NodeAddress,
    /// Strict `SemVer` 2.0.0 string up to 128 ASCII bytes (`BareWord`).
    Semver,
    /// Decoded Layer-1-valid UTF-8 string (`QuotedString`).
    String,
    /// Safe `http://` or `https://` URL without userinfo or control bytes (`QuotedString`).
    Url,
    /// Exact 20-byte `NOM-TYPE-001` UTC timestamp (`BareWord`).
    UtcTimestamp,
}

impl PrimitiveType {
    /// Returns the exact lowercase `STRAT-RULESET 0.5.0` type token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AnyScalar => "any_scalar",
            Self::Bool => "bool",
            Self::Date => "date",
            Self::EntityId => "entity_id",
            Self::Enum => "enum",
            Self::Float => "float",
            Self::Ident => "ident",
            Self::Int => "int",
            Self::NodeAddress => "node_address",
            Self::Semver => "semver",
            Self::String => "string",
            Self::Url => "url",
            Self::UtcTimestamp => "utc_timestamp",
        }
    }

    /// Parses one of the 13 normative `type` tokens (`STRAT-RULESET-008`).
    #[must_use]
    pub fn from_token(raw: &str) -> Option<Self> {
        match raw {
            "any_scalar" => Some(Self::AnyScalar),
            "bool" => Some(Self::Bool),
            "date" => Some(Self::Date),
            "entity_id" => Some(Self::EntityId),
            "enum" => Some(Self::Enum),
            "float" => Some(Self::Float),
            "ident" => Some(Self::Ident),
            "int" => Some(Self::Int),
            "node_address" => Some(Self::NodeAddress),
            "semver" => Some(Self::Semver),
            "string" => Some(Self::String),
            "url" => Some(Self::Url),
            "utc_timestamp" => Some(Self::UtcTimestamp),
            _ => None,
        }
    }
}

impl Display for PrimitiveType {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for PrimitiveType {
    type Err = ParsePrimitiveTypeError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        Self::from_token(raw).ok_or(ParsePrimitiveTypeError)
    }
}

/// Host-verified trust origin of an active plugin ruleset (`STRAT-RULESET-003`).
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum RulesetOrigin {
    /// Verified first-party Core plugin (`verified_namespace == "core"`).
    Core,
    /// Verified active External plugin (`verified_namespace == <plugin_id>`).
    External,
}

impl RulesetOrigin {
    /// Returns the deterministic sort rank (`Core = 0`, `External = 1`) per `STRAT-RULESET-011`.
    #[must_use]
    pub const fn sort_rank(self) -> u8 {
        match self {
            Self::Core => 0,
            Self::External => 1,
        }
    }
}

/// Target directive selector for `block_rule.applies_to` and `sub_block_rule.parent`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TargetSelector {
    /// One or more unique explicit lowercase target directives.
    Explicit(Vec<String>),
    /// Universal wildcard `*`.
    Wildcard,
}

/// Policy applied to unrecognized Fields, Top-Level Blocks, or Nested Sub-Blocks.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum UnknownMemberPolicy {
    /// Silently preserve unknown members with zero diagnostics.
    #[default]
    Preserve,
    /// Reject unknown members with an `Error`-severity diagnostic.
    Reject,
    /// Report unknown members with a `Warning`-severity diagnostic.
    Warn,
}

/// Compiled read-only descriptor for a wildcard `any_field` Sub-Block (`STRAT-RULESET-006`).
#[derive(Clone, Debug, PartialEq)]
pub struct WildcardFieldRule {
    description: Option<String>,
    fixed_args: Vec<ArgSlotRule>,
    max_args: usize,
    max_occurrences: usize,
    min_args: usize,
    min_occurrences: usize,
    rest_arg: Option<ArgSlotRule>,
    unique_keys: bool,
}

impl WildcardFieldRule {
    /// Returns `(min_allowed, max_allowed)` argument counts derived from `fixed_args` and `rest_arg`.
    #[must_use]
    pub const fn argument_arity_bounds(&self) -> (usize, usize) {
        (self.min_args, self.max_args)
    }

    /// Returns the optional plain-text wildcard field description.
    #[must_use]
    pub fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }

    /// Returns contiguous fixed positional argument slots (`1..=k`) in slot order.
    #[must_use]
    pub fn fixed_args(&self) -> &[ArgSlotRule] {
        &self.fixed_args
    }

    /// Returns the maximum permitted total wildcard-matched Field statements.
    #[must_use]
    pub const fn max_occurrences(&self) -> usize {
        self.max_occurrences
    }

    /// Returns the minimum required total wildcard-matched Field statements.
    #[must_use]
    pub const fn min_occurrences(&self) -> usize {
        self.min_occurrences
    }

    /// Returns the optional variadic `arg rest` slot descriptor.
    #[must_use]
    pub const fn rest_arg(&self) -> Option<&ArgSlotRule> {
        self.rest_arg.as_ref()
    }

    /// Returns true when duplicate wildcard-matched `<field_name>`s emit `DuplicateFieldKey`.
    #[must_use]
    pub const fn unique_keys(&self) -> bool {
        self.unique_keys
    }

    /// Constructs a validated [`WildcardFieldRule`] with precomputed argument arity bounds.
    #[must_use]
    pub(crate) fn from_parts(parts: WildcardFieldRuleParts) -> Self {
        let (min_args, max_args) = compute_arity_bounds(&parts.fixed_args, parts.rest_arg.as_ref());
        Self {
            description: parts.description,
            fixed_args: parts.fixed_args,
            max_args,
            max_occurrences: parts.max_occurrences,
            min_args,
            min_occurrences: parts.min_occurrences,
            rest_arg: parts.rest_arg,
            unique_keys: parts.unique_keys,
        }
    }
}

/// Internal builder payload for [`ArgSlotRule`].
pub(crate) struct ArgSlotParts {
    pub(crate) default_value: Option<DefaultValue>,
    pub(crate) description: Option<String>,
    pub(crate) enum_values: Vec<String>,
    pub(crate) float_range: Option<FloatRange>,
    pub(crate) int_range: Option<IntRange>,
    pub(crate) kind: ArgSlotKind,
    pub(crate) length_range: Option<LengthRange>,
    pub(crate) optional: bool,
    pub(crate) primitive_type: PrimitiveType,
}

/// Internal builder payload for [`FieldRule`].
pub(crate) struct FieldRuleParts {
    pub(crate) description: Option<String>,
    pub(crate) fixed_args: Vec<ArgSlotRule>,
    pub(crate) max_occurrences: usize,
    pub(crate) min_occurrences: usize,
    pub(crate) name: String,
    pub(crate) rest_arg: Option<ArgSlotRule>,
}

/// Internal builder payload for [`WildcardFieldRule`].
pub(crate) struct WildcardFieldRuleParts {
    pub(crate) description: Option<String>,
    pub(crate) fixed_args: Vec<ArgSlotRule>,
    pub(crate) max_occurrences: usize,
    pub(crate) min_occurrences: usize,
    pub(crate) rest_arg: Option<ArgSlotRule>,
    pub(crate) unique_keys: bool,
}

/// Computes `[min_allowed, max_allowed]` argument counts per `STRAT-RULESET-014` Step 4.
fn compute_arity_bounds(
    fixed_args: &[ArgSlotRule],
    rest_arg: Option<&ArgSlotRule>,
) -> (usize, usize) {
    let fixed_count = fixed_args.len();
    if let Some(slot) = rest_arg {
        match slot.kind {
            ArgSlotKind::Rest { max_args, min_args } => (
                fixed_count.saturating_add(min_args),
                fixed_count.saturating_add(max_args),
            ),
            ArgSlotKind::Fixed(_) => (fixed_count, fixed_count),
        }
    } else {
        let required_count = fixed_args.iter().filter(|slot| !slot.optional).count();
        (required_count, fixed_count)
    }
}
